"use strict";
// WaffleChecks: one live store and one scheduler for every design check in both editors, Check Design, and the MCP
// check commands (docs/design/unified-rules-and-checks.md §2). Lazy (app/lazy.js): the online DRC view and Design
// Insights load it as a dependency; nothing here is eager. What a finding and a check are, how engines register and
// how their findings merge: kernel/findings/findings.js; what an engine brings to the page: engine(), below.
//
// The ids of the checks (§2.1), never renamed:
//   layout.<rule type>       a DRC rule type (rules.js TYPES), plus layout.netAntennae, layout.courtyard (off by default)
//   layout.fab.<id>          a DFM check against the board's fab limits (dfm.js; origin fab)
//   schematic.<id>           an ERC check (erc.js CHECKS), schematic.pinMatrix the connection matrix
//   layout.hint.<id>         a Design Insight on a board (insights-pcb.js), always the hint tier
//   schematic.hint.<id>      a Design Insight on a sheet (insights-sch.js)
//   cross.<id>               sheets against boards (checks-cross.js)
//
// Store: engines publish what they found per document (or "project") and source; the Problems view,
// F8, the status bar and MCP `check` read one list. Conversion to findings is lazy and cached
// per published list, so an online DRC pass costs nothing extra here.
//   publish(scope, source, raw, adapt, meta, change?)   violations(filter) summary(filter) on(fn) clear(scope?)
//
// Scheduler (§2.3): one for every live check, replacing the online-DRC and Design Insights runners.
// An edit commit (the editor's "change"), a document or pane change, visibility and Efficiency mode
// re-plan it; nothing runs while the documents are unchanged (each client reads the undo journal
// from its own cursor, WaffleUndoStore.changed(doc, since)). Work runs in the edit pipeline's phases
// (host.stageEdit): layout rules first, right after the edit's first frame (first markers within
// about 30 ms), then hints and live ERC at idle. Each client's task is an iterator: every next() is a
// checkpoint where a slice ends (8 ms in idle time, 6 ms when forced) and where a newer edit abandons
// it (the finished parts stay with the client).
//   scheduler.attach(host)   scheduler.client({id, key(doc), phase(doc), delay(), enabled(), docs(),
//     due(doc), start(doc, slice) -> iterator, unrecorded: "idle"|"sync", heavy?, owes?(doc), manual?})
//     heavy: in Efficiency mode a pass with o.heavy follows 8 s after a plan, when due(doc, {heavy})
//     (owes(doc): heavy work an Efficiency-mode pass skipped); with nothing owed no timer stays armed.
//     manual: only queue(id, doc) runs it (an edit neither re-plans nor abandons it); a task that
//     yields scheduler.WAIT ends its slice early (polygon-pour.js: a pour solve without a worker).
//     An iterator that yields a promise resumes when its background result is ready.
//     delay(options, quiet): the debounce in ms; quiet, how long ago the last edit was (a landed refill is none).
//     dispatch(phase): start in a microtask after the edit, ahead of its frame (a request to a worker);
//     yields(doc): not this time, the task keeps its place in the edit pipeline's phase.
//     reads(doc): the versions of what a pass reads (null: not known), for a client that reads no poured
//     copper: a refill that lands and leaves them as they were neither drops nor plans its work again.
//   scheduler.plan(id?, o)   scheduler.cancel(id?)   scheduler.stats()
globalThis.WaffleChecks = (() => {
  const G = globalThis, F = G.WaffleFindings, now = () => G.performance?.now?.() ?? Date.now(), r3 = ms => Math.round(ms * 1000) / 1000;
  const WaffleI18n = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  // ")" is ")" after a placeholder (scripts/i18n-extract.py ends a define() table at the first "})").
  const t = WaffleI18n.define({
    "checks.status.one": "1 problem",
    "checks.status.many": "{count} problems",
    "checks.status.partly": "Not fully checked",
    "checks.status.checking": "Checking…",
    "checks.status.assembly_not_checked": "Assembly not checked",
    "checks.status.open": "{summary}. Open Problems.",
    "checks.pref.title": "Design checks"
  });
  const efficient = () => { try { return !!G.WafflePower?.efficient?.(); } catch { return false; } };

  // ---------------------------------------------------------------- the live store
  const layers = new Map(), listeners = new Set();
  let revision = 0, notifying = false, shadow = {read: false, set: null, version: 0};
  const performanceComponent = source => {
    switch (source) {
      case "drc": case "drc-waived": case "drc-net": case "pour-drc": case "drc-certs": return "drc";
      case "erc": case "cross": return "erc";
      case "dfm": return "dfm";
      case "insights": return "insights";
      case "pour-solve": return "pours";
      default: return null;
    }
  };
  function notify() {
    if (notifying) return;
    notifying = true;
    const fire = () => { notifying = false; for (const f of [...listeners]) try { f(revision); } catch (e) { G.console?.error?.(e); } };
    if (typeof queueMicrotask === "function") queueMicrotask(fire); else Promise.resolve().then(fire);
  }
  // raw: the engine's own list; adapt(raw item) → violation (lazy, cached until the next publish).
  // change: what the list changed from the one this layer last published ({from, gone, added}: from, that
  // list; gone, the items it took out (others are passed over); added, those it put in, the items it had
  // among them passed over too). A report then counts what the publication changed (regroup), not the
  // whole list. meta.waived: the layer lists what was waived, not problems.
  function publish(scope, source, raw, adapt, meta = {}, change = null) {
    const k = scope + "|" + source, old = layers.get(k), list = Array.isArray(raw) ? raw : [];
    if (old && old.raw === list && old.adapt === adapt && JSON.stringify(old.meta) === JSON.stringify(meta)) return false;
    const component = performanceComponent(source);
    const span = component && G.WaffleDiagnostics?.performance?.begin(component, "publish");
    if (!old) keysAdded++;
    const next = {scope, source, raw: list, adapt, meta, list: null, at: Date.now()};
    // (A chain of changes not yet counted is cut after a few: a report then reads the list whole.)
    if (change && old && old.raw === change.from && old.adapt === adapt && (old.depth || 0) < 8)
      Object.assign(next, {prev: old, gone: change.gone || [], added: change.added || [], depth: (old.depth || 0) + 1});
    layers.set(k, next);
    if (source !== "insights") shadow.read = false;
    revision++; notify();
    span?.end("completed");
    return true;
  }
  // After an edit: layers of documents that are gone, and those published for one version of a document that changed
  // since (meta.version, docVersion: a check that is not run again live, as DFM).
  // (Nothing to look at while the document list is the one last looked at (by the journal), no layer came under a new
  // key, and no layer is of one version: a layer published again under its key is of the same document.)
  let prunedAt = null, keysAdded = 0;
  function pruneLayers() {
    const p = scheduler.host?.()?.project?.();
    if (!p) return;
    const docs = p.documents || [], U = G.WaffleUndoStore;
    // (The journal's count of changes outside the objects moves with any change of the document list.)
    const outer = U?.outer && U.root?.() === p && !U.unrecorded?.() ? U.outer() : NaN;
    if (prunedAt && prunedAt.docs === docs && prunedAt.outer === outer && prunedAt.keys === keysAdded && !prunedAt.versioned) return;
    const ids = new Set(docs.map(d => d.id));
    let n = 0;
    for (const [k, l] of [...layers]) {
      if (l.scope !== "project" && !ids.has(l.scope)) { layers.delete(k); n++; continue; }
      if (l.meta?.version != null) { const d = p.documents.find(x => x.id === l.scope); if (docVersion(d, p) !== l.meta.version) { layers.delete(k); n++; } }
    }
    if (n) { shadow.read = false; revision++; notify(); }
    prunedAt = {docs, outer, keys: keysAdded, versioned: [...layers.values()].some(l => l.meta?.version != null)};
  }
  function docVersion(d, p) { const v = d && G.WaffleUndoStore?.documentVersions?.(d, p); return v ? v.floor + "/" + v.items + "/" + v.outer : null; }
  function clear(scope, source) {
    let n = 0;
    for (const [k, l] of [...layers]) if ((scope == null || l.scope === scope) && (source == null || l.source === source)) { layers.delete(k); n++; }
    if (n) { shadow.read = false; revision++; notify(); }
    return n;
  }
  function listOf(l) {
    if (!l.list) { const out = [], raws = []; for (const x of l.raw) { let v = null; try { v = l.adapt(x); } catch { v = null; } if (v) { out.push(v); raws.push(x); } } l.list = out; l.raws = raws; }
    return l.list;
  }
  // filter: {doc?, docs?, scope?, scopes? (a Set), source?, sources?, domain?, severity? (one or a list), check?, checks?}
  function match(v, f) {
    if (f.domain && v.domain !== f.domain) return false;
    if (f.severity && ![].concat(f.severity).includes(v.severity)) return false;
    if (f.check && v.check !== f.check && v.alias !== f.check && F.mergedId(f.check) !== v.check) return false;
    if (f.checks && !f.checks.some(c => v.check === c || v.alias === c || F.mergedId(c) === v.check || v.check.startsWith(c + "."))) return false;
    if (f.doc && v.doc !== f.doc && !v.objects.some(o => o.doc === f.doc)) return false;
    if (f.docs && !f.docs.includes(v.doc)) return false;
    return true;
  }
  // f.merge: one finding per object for the questions DRC, DFM and the insights share (Problems, MCP check).
  // Waived findings (meta.waived) are left out unless f.waived or f.source asks for them; f.waived "only": those alone.
  function violations(f = {}) {
    let out = [];
    const pre = f.merge ? {...f, check: undefined, checks: undefined} : f;
    for (const l of layers.values()) {
      if (f.scope != null && l.scope !== f.scope) continue;
      if (f.scopes && !f.scopes.has(l.scope)) continue;
      if (l.meta?.waived ? !f.waived && f.source !== l.source : f.waived === "only") continue;
      if (f.source && l.source !== f.source) continue;
      if (f.sources && !f.sources.includes(l.source)) continue;
      for (const v of listOf(l)) if (match(v, pre)) out.push(v);
    }
    if (f.merge) out = F.merge(out).filter(v => match(v, f));
    return out;
  }
  // A hint that a stricter finding of the same question already reports (insights-ui leaves its marker out).
  // What shadows a hint is read from every layer but the insights' own, and read again only after
  // one of those layers was published or cleared (shadow.read). shadowVersion() changes when what
  // was read differs from before: a reader of hints (insights-ui.js) keeps its list until then, so
  // neither the insights' own publication nor a check that reports the same findings again costs it.
  const bySpot = check => { const c = F.check(check); return !!c?.spot && c.hides !== "object"; };
  function shadows() {
    if (shadow.read) return shadow.set;
    const set = new Set();
    for (const l of layers.values()) {
      // (Waived findings shadow nothing, as violations() leaves them out.)
      if (l.source === "insights" || l.meta?.waived) continue;
      for (const x of merging(l)) {
        const check = F.mergedId(x.check);
        if (x.source === "insights" || !F.mergesOf(check)) continue;
        if (bySpot(check)) set.add(F.groupKeyOf(x, check));
        else for (const o of x.objects) set.add(check + "|" + o.id);
      }
    }
    const old = shadow.set;
    let same = !!old && old.size === set.size;
    if (same) for (const k of set) if (!old.has(k)) { same = false; break; }
    if (same) shadow.read = true; else shadow = {read: true, set, version: shadow.version + 1};
    return shadow.set;
  }
  function shadowed(v) {
    const m = v && F.mergedId(v.check);
    if (!v || m === v.check) return false;
    const set = shadows();
    return bySpot(m) ? set.has(F.groupKeyOf(v, m)) : v.objects.some(o => set.has(m + "|" + o.id));
  }
  function summary(f = {}) {
    const c = {fatal: 0, error: 0, warning: 0, hint: 0, total: 0, revision};
    for (const v of violations(f)) { c[v.severity]++; c.total++; }
    return c;
  }
  const meta = (scope, source) => layers.get(scope + "|" + source)?.meta || null;
  const sources = () => [...layers.values()].map(l => ({scope: l.scope, source: l.source, count: l.raw.length, meta: l.meta, at: l.at}));
  function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  // The status and Messages share the same report. Merge only documents whose published
  // inputs changed, including where a project-wide check overlaps a document's checks.
  let projected = {revision:-1, docs:new Map()}, lastProblems;
  function severityCounts(list, stale = []) {
    return {total:list.length + stale.length, bad:list.some(v => v.severity === "fatal" || v.severity === "error")};
  }
  // A layer's findings by document (their doc), read from its whole list: [violations, their raw items].
  // (A layer of one document's findings, as a board's are, gives its own lists.)
  function byDocument(layer) {
    if (!layer.byDocument) {
      const list = listOf(layer), raws = layer.raws, by = layer.byDocument = new Map();
      let one = 0;
      while (one < list.length && list[one].doc === list[0].doc) one++;
      if (one === list.length) { if (list.length) by.set(list[0].doc, [list, raws]); return by; }
      for (let k = 0; k < list.length; k++) {
        const v = list[k];
        let row = by.get(v.doc);
        if (!row) by.set(v.doc, row = [[], []]);
        row[0].push(v); row[1].push(raws[k]);
      }
    }
    return layer.byDocument;
  }
  function adapted(layer, x) { try { return layer.adapt(x) || null; } catch { return null; } }
  // The findings of a layer that can merge with other engines' (all of them, where their rows must say).
  const merging = l => l.list || !l.adapt.tally ? listOf(l) : l.raw.filter(x => !l.adapt.tally(x)).map(x => adapted(l, x)).filter(Boolean);
  // The documents a layer has findings of, or had (a document it has none of now counts none): those of the
  // layer before it and of what came, for a layer published as a change of the one before.
  function docsOf(layer) {
    if (layer.docs) return layer.docs;
    if (layer.adapt.tally) return layer.docs = new Set(layer.raw.length ? [layer.adapt.doc] : []);
    if (layer.prev && !layer.byDocument) {
      const docs = new Set(docsOf(layer.prev));
      for (const x of layer.added) { const v = adapted(layer, x); if (v) docs.add(v.doc); }
      return layer.docs = docs;
    }
    return layer.docs = new Set(byDocument(layer).keys());
  }
  function findingsByDocument() {
    if (projected.revision === revision) return projected.docs;
    const inputs = new Map();
    for (const layer of layers.values()) {
      if (layer.meta?.waived) continue;
      for (const doc of docsOf(layer)) {
        if (!inputs.has(doc)) inputs.set(doc, []);
        inputs.get(doc).push(layer);
      }
    }
    const docs = new Map();
    for (const [doc, held] of inputs) {
      const previous = projected.docs.get(doc);
      if (previous?.held.length === held.length && held.every((layer, i) => layer === previous.held[i])) docs.set(doc, previous);
      else docs.set(doc, regroup(previous, doc, held));
    }
    // Every layer is counted now: what came before it is let go.
    for (const layer of layers.values()) if (layer.prev) { layer.prev = layer.gone = layer.added = null; layer.depth = 0; }
    projected = {revision, docs};
    return docs;
  }
  // A document's report, kept from one publication to the next: its count and whether any finding is an error
  // follow the layers that came, went or changed, at the cost of what changed. The report holds what it
  // counted of each layer (counted: the layer, and its findings of the document by raw item); a layer
  // published as a change of the one counted under its key, or of a chain of changes from it (publish),
  // takes away what went and adds what came; any other is read whole. A finding that merges with others
  // (WaffleFindings.mergesOf) is counted under its group key, once for each row the group makes (rowsOf). A layer whose adapter tallies (WaffleDRCFindings.tally) is read whole, but holds and compares only the findings that
  // merge: the others are two numbers. The merged list itself is made when it is read, as merge() makes it.
  const badRank = v => v.severity === "fatal" || v.severity === "error";
  const layerKey = l => l.scope + "|" + l.source;
  function regroup(previous, doc, held) {
    const e = previous?.keys ? previous : {keys: new Map(), plain: 0, plainBad: 0, keyed: 0, keyedBad: 0, counted: new Map()};
    const touched = new Set();
    const one = (v, sign) => {
      const m = F.mergedId(v.check);
      if (!F.mergesOf(m)) { e.plain += sign; if (badRank(v)) e.plainBad += sign; return; }
      const k = F.groupKeyOf(v, m);
      let g = e.keys.get(k);
      if (!g) e.keys.set(k, g = {members: new Set(), count: 0, bad: false});
      if (sign > 0) g.members.add(v); else g.members.delete(v);
      touched.add(k);
    };
    const drop = key => { const c = e.counted.get(key); if (!c) return; for (const v of c.found.values()) one(v, -1); e.plain -= c.plain; e.plainBad -= c.plainBad; e.counted.delete(key); };
    const keys = new Set();
    for (const layer of held) {
      const key = layerKey(layer), c = e.counted.get(key);
      keys.add(key);
      if (c?.layer === layer) continue;
      if (layer.adapt.tally) {
        const was = c || {found: new Map(), plain: 0, plainBad: 0}, is = {layer, found: new Map(), plain: 0, plainBad: 0};
        for (const x of layer.raw) {
          const severity = layer.adapt.tally(x), v = severity ? null : was.found.get(x) || adapted(layer, x);
          if (severity) { is.plain++; if (badRank({severity})) is.plainBad++; }
          else if (v) { is.found.set(x, v); if (!was.found.delete(x)) one(v, 1); }
        }
        for (const v of was.found.values()) one(v, -1);
        e.plain += is.plain - was.plain; e.plainBad += is.plainBad - was.plainBad; e.counted.set(key, is);
        continue;
      }
      // The changes from the layer counted to this one, oldest first.
      const steps = [];
      for (let l = layer; c && l && l !== c.layer; l = l.prev) steps.push(l.prev ? l : null);
      if (c && steps.length && !steps.includes(null) && steps.at(-1).prev === c.layer) {
        for (let k = steps.length - 1; k >= 0; k--) {
          const l = steps[k];
          for (const x of l.gone) { const v = c.found.get(x); if (v) { one(v, -1); c.found.delete(x); } }
          for (const x of l.added) if (!c.found.has(x)) { const v = adapted(l, x); if (v && v.doc === doc) { c.found.set(x, v); one(v, 1); } }
        }
        c.layer = layer;
        continue;
      }
      drop(key);
      const row = byDocument(layer).get(doc), found = new Map();
      if (row) for (let k = 0; k < row[0].length; k++) if (!found.has(row[1][k])) { found.set(row[1][k], row[0][k]); one(row[0][k], 1); }
      e.counted.set(key, {layer, found, plain: 0, plainBad: 0});
    }
    for (const key of [...e.counted.keys()]) if (!keys.has(key)) drop(key);
    for (const k of touched) {
      const g = e.keys.get(k);
      e.keyed -= g.count; if (g.bad) e.keyedBad--;
      if (!g.members.size) { e.keys.delete(k); continue; }
      const members = [...g.members], bad = members.some(badRank);
      g.count = F.rowsOf(members).length; g.bad = bad;
      e.keyed += g.count; if (bad) e.keyedBad++;
    }
    return report(held, doc, e.keys, e.counted, e.plain, e.plainBad, e.keyed, e.keyedBad);
  }
  // The report object is made outside regroup: a getter made there would share regroup's closure scope,
  // which holds the previous report (e), so every report would keep all the ones before it alive.
  function report(held, doc, keys, counted, plain, plainBad, keyed, keyedBad) {
    let findings = null;
    return {held, keys, counted, plain, plainBad, keyed, keyedBad,
      get findings() { return findings ??= F.merge(held.flatMap(layer => byDocument(layer).get(doc)?.[0] || [])); },
      total: plain + keyed, bad: plainBad > 0 || keyedBad > 0};
  }
  const hasAssemblyRows = p => !!p && typeof p === "object" && Object.keys(p).some(k => k.startsWith("assembly."));
  // Whether what is published settles a waiver's check on its document, so one with no finding is stale.
  function coveredBy(doc, rule) {
    const id = rule.check || "", source = F.engineOf(id), covers = engines.get(source)?.covers;
    return covers ? covers(doc, F.check(id)) : layers.has("project|" + source) || layers.has(doc + "|" + source);
  }
  // What the waivers and dismissals are read from: the journal's count of changes outside the
  // objects where it holds this project and nothing is unrecorded (or during a canvas drag gesture),
  // combined with the waiver edit counter so dragging never triggers JSON.stringify.
  let lastWaiverStamp = null;
  function waiverStamp(project, d, muted) {
    const U = G.WaffleUndoStore, W = G.WaffleWaivers, edits = W?.edits?.() ?? 0, h = scheduler.host();
    if (U?.outer && U.root?.() === project && (!U.unrecorded?.() || U.dragging?.(null, h) || h?.drag?.()?.before))
      return "o" + U.outer() + ":" + edits;
    if (h?.drag?.()?.before && lastWaiverStamp && lastWaiverStamp.project === project && lastWaiverStamp.edits === edits)
      return lastWaiverStamp.stamp;
    const stamp = "j" + edits + ":" + JSON.stringify([project?.waivers, d, muted, (project?.documents || []).map(doc => doc.drcWaivers).filter(list => list?.length)]);
    lastWaiverStamp = {project, edits, stamp};
    return stamp;
  }
  // Which document scopes (doc id or null) have waivers/dismissals or assembly findings that need W.match.
  // Partitioning keeps PCB boards with 0 board waivers on the WaffleDRCFindings.tally fast path during drag.
  function waivedScopesOf(records, docMap, muted) {
    const scopes = new Set(), hasMuted = Object.keys(muted || {}).length > 0;
    for (const r of records) {
      if (r.store === "board") { scopes.add(r.doc); continue; }
      if (r.store === "insights") {
        if (r.doc) scopes.add(r.doc);
        else for (const [doc, entry] of docMap) if (entry.held.some(l => l.source === "insights")) scopes.add(doc);
        continue;
      }
      if (r.objects.length) {
        for (const o of r.objects) scopes.add(o.doc ?? null);
        if ((r.check || "").startsWith("cross.")) scopes.add(null);
      } else scopes.add(null);
    }
    if (hasMuted) for (const [doc, entry] of docMap) if (entry.held.some(l => l.source === "insights")) scopes.add(doc);
    if (docMap.get(null)?.held.some(l => l.source === "assembly" || l.source === "assembly-space")) scopes.add(null);
    return scopes;
  }
  function problemReport(project) {
    const W = G.WaffleWaivers, d = project?.insights?.dismissed, muted = project?.insights?.muted;
    const stamp = W ? waiverStamp(project, d, muted) : "";
    if (lastProblems?.revision === revision && lastProblems.project === project && lastProblems.stamp === stamp) return lastProblems;
    const docMap = findingsByDocument(), scopes = [...docMap.values()];
    const hasAssembly = !!docMap.get(null)?.held.some(l => l.source === "assembly" || l.source === "assembly-space");
    const hasAnyStore = !!(project && (project.waivers?.list?.length || Object.keys(d || {}).length || Object.keys(muted || {}).length || (project.documents || []).some(doc => doc.drcWaivers?.length)));
    let active, waived;
    const report = {revision, project, stamp,
      get active() {return active ??= scopes.flatMap(entry => entry.findings);},
      get waived() {return waived ??= violations({waived:"only"});},
      stale:[], total:0, bad:false, assemblyHints:0};
    if (W && project && (hasAnyStore || hasAssembly)) {
      const records = hasAnyStore ? W.records(project) : [];
      const matchedScopes = waivedScopesOf(records, docMap, muted);
      const matchedFindings = [], matchedByDoc = new Map();
      let fastTotal = 0, fastBad = false;
      for (const [doc, entry] of docMap) {
        if (matchedScopes.has(doc)) {
          const list = entry.findings;
          matchedFindings.push(...list);
          matchedByDoc.set(doc, list);
        } else { fastTotal += entry.total; fastBad ||= entry.bad; }
      }
      const priorWaived = matchedScopes.size ? violations({waived:"only", scopes: new Set([...matchedScopes, "project"])}) : [];
      const m = W.match(project, matchedFindings.concat(priorWaived), {complete:coveredBy, records});
      const hidden = new Set(m.waived.map(match => match.violation));
      const matchedActive = matchedFindings.filter(v => !hidden.has(v));
      const matchedWaived = matchedFindings.filter(v => hidden.has(v));
      const activeByDoc = new Map();
      for (const [doc, list] of matchedByDoc) activeByDoc.set(doc, list.filter(v => !hidden.has(v)));
      Object.defineProperty(report, "active", {enumerable: true, configurable: true, get() {
        if (!active) {
          const out = [];
          for (const [doc, entry] of docMap) out.push(...(activeByDoc.has(doc) ? activeByDoc.get(doc) : entry.findings));
          active = out;
        }
        return active;
      }});
      Object.defineProperty(report, "waived", {enumerable: true, configurable: true, get() {
        return waived ??= violations({waived:"only"}).concat(matchedWaived);
      }});
      report.stale = m.stale;
      report.total = fastTotal + matchedActive.length + m.stale.length;
      report.bad = fastBad || matchedActive.some(badRank);
      report.assemblyHints = matchedActive.filter(v => v.domain === "assembly" && v.severity === "hint").length;
    } else {
      for (const scope of scopes) {report.total += scope.total; report.bad ||= scope.bad;}
      if (hasAssembly) report.assemblyHints = docMap.get(null).findings.filter(v => v.domain === "assembly" && v.severity === "hint").length;
    }
    lastProblems = report;
    return report;
  }

  // ---------------------------------------------------------------- the scheduler
  const scheduler = (() => {
    const clients = new Map();
    // edits: the number of edits seen (each task and timer notes it when it is made).
    let host = null, project = null, attached = false, edits = 0, editedAt = -Infinity;
    // In the trace a check belongs to the edit it is for: byEdit runs what the last edit's plan asks for, until it is planned.
    const carry = fn => G.WaffleDiagnostics?.performance?.carry(fn) ?? fn, call = (fn, ...a) => fn(...a);
    let byEdit = call;
    const visible = () => { try { return G.WafflePower?.visible?.() !== false; } catch { return true; } };
    const U = () => G.WaffleUndoStore;
    const stats = {runs: 0, slices: 0, abandoned: 0, last: {}};
    // A task that yields WAIT ends its slice at once (it is waiting for something, e.g. the end of a
    // drag); the rest runs in the next idle slice.
    const WAIT = Object.freeze({wait: true});
    // A slice: an idle deadline gives its remaining time (at most 8 ms); a forced slice (the idle
    // timeout fired, or a phase before idle) takes 6 ms. The first piece of work always runs.
    function sliceOf(deadline, phase) {
      const t0 = now();
      const cap = !deadline || deadline.didTimeout || phase !== "idle" ? (phase === "rules" ? 8 : 6) : Math.min(8, Math.max(2, (deadline.timeRemaining?.() ?? 8) - 1));
      return {t0, cap, timeRemaining: () => Math.max(0, cap - (now() - t0)), expired: () => now() - t0 >= cap};
    }
    const workChanged = c => { if (c.id === "insights") notify(); };
    function removeTask(c, key, task = c.tasks.get(key)) {
      if (!task || c.tasks.get(key) !== task) return;
      c.tasks.delete(key);
      workChanged(c);
      return task;
    }
    function cancelTask(c, key) {
      const k = removeTask(c, key);
      if (!k) return;
      k.cancel?.();
      if (k.it && !k.done) { stats.abandoned++; try { k.it.return?.(); } catch { /* finished */ } }
      k.span?.end("cancelled");
    }
    function cancel(id) {
      for (const c of id ? [clients.get(id)].filter(Boolean) : clients.values()) {
        if (c.timer) { clearTimeout(c.timer.id); workChanged(c); }
        clearTimeout(c.heavyTimer); c.timer = null; c.heavyTimer = 0; c.gen++;
        for (const key of [...c.tasks.keys()]) cancelTask(c, key);
        c.deferred.clear();
      }
    }
    // What a client reads, as its pass was planned or began. A refill can land with an edit nobody announced yet
    // (a folder records it first), so the versions decide, not the refill's word.
    const noteReads = (c, d) => { if (c.reads) c.noted.set(d, c.reads(d)); };
    function unmoved(c, o) {
      if (!c.reads) return false;
      try {
        return (c.docs?.() || []).every(d => {
          const was = c.noted.get(d);
          return was != null && was === c.reads(d) && (c.timer?.docs.includes(d) || c.tasks.get(c.key(d))?.d === d || !c.due(d, o));
        });
      } catch { return false; } // silent: probe (the plan that follows asks the same, and reports it)
    }
    // Plan a client's work after an edit: drop what is in flight (a newer edit abandons it), then queue
    // each document that is due after the client's debounce.
    // o.since (an edit's number, edits): a client given work since that edit (a forced pass asked for after it,
    // before the frame that plans it) keeps that work and is not planned again.
    function plan(id, o = {}) {
      if (!host) return;
      for (const c of id ? [clients.get(id)].filter(Boolean) : [...clients.values()]) {
        if (c.manual) continue; // queued by its owner (queue()), never re-planned or dropped by an edit
        if (o.since != null && (c.timer?.edit >= o.since || [...c.tasks.values()].some(t => t.edit >= o.since))) continue;
        if (o.navigation && c.keepOnNavigation?.()) continue;
        if (o.refill && unmoved(c, o)) continue;
        cancel(c.id);
        if (c.enabled && !c.enabled()) continue;
        if (!visible()) { c.waiting = true; continue; }
        let docs;
        try { docs = (c.docs?.() || []).filter(d => { noteReads(c, d); return c.due(d, o); }); } catch (e) { G.console?.warn?.("Checks", c.id, e); continue; }
        if (!docs.length) continue;
        const gen = c.gen, wait = o.now ? 0 : Math.max(0, +c.delay?.(o, now() - editedAt) || 0);
        const fire = () => {
          if (c.gen !== gen) return;
          c.timer = null; workChanged(c);
          for (const d of docs) if (!wait || c.due(d, o)) queue(c, d, c.phase?.(d) || "idle", o);
        };
        if (wait) { c.timer = {id:setTimeout(carry(fire), wait), docs, edit:edits}; workChanged(c); } else fire();
        // Efficiency mode: the heavy pass after a quiet while, for a document still being checked or
        // one the client owes heavy work (c.owes); the timer goes once no document owes any (run()).
        if (c.heavy && efficient()) c.heavyTimer = setTimeout(() => {
          c.heavyTimer = 0;
          if (c.gen !== gen) return;
          const heavy = {...o, heavy: true, now: true, restart: true};
          for (const d of docs) if (c.tasks.has(c.key(d)) || c.due(d, heavy)) queue(c, d, "idle", heavy);
        }, c.heavyDelay || 8000);
      }
    }
    // Queue (or continue) one document's task in an edit-pipeline phase, or at idle without a pipeline.
    // o.restart replaces a task in flight once: its later slices (and a deferred resume) continue it.
    function queue(c, d, phase, o = {}) {
      const key = c.key(d), prev = c.tasks.get(key), more = o.restart ? {...o, restart: false} : o;
      if (prev?.awaiting && !o.restart) return;
      const task = prev && prev.it && !prev.done && !o.restart ? prev : {d, it: null, done: false, o: more, edit: edits};
      if (prev && prev !== task) cancelTask(c, key);
      prev?.cancel?.();
      const token = task.token = (task.token || 0) + 1;
      c.tasks.set(key, task);
      if (task !== prev) {
        const component = performanceComponent(c.id);
        if (component) task.span = G.WaffleDiagnostics?.performance?.queue(component, component === "pours" ? "compute" : "check", c.id);
        workChanged(c);
      }
      const run = deadline => task.span ? task.span.turn(slice, deadline) : slice(deadline);
      const slice = deadline => {
        if (c.tasks.get(key) !== task || task.token !== token) return; // superseded
        task.cancel = null;
        if (!visible()) { c.deferred.set(key, {task, phase}); return; }
        if (!task.it) {
          const store = G.WaffleUndoStore;
          if (store?.unrecorded?.()) {
            const unrecorded = typeof c.unrecorded === "function" ? c.unrecorded(d) : c.unrecorded;
            if (unrecorded === "sync" && phase === "idle") { store.sync?.(); queue(c, d, "idle", more); return; }
            if (phase !== "idle") { queue(c, d, "idle", more); return; }
          }
        }
        const s = task.slice = sliceOf(deadline, phase);
        stats.slices++;
        if (!task.it) {
          // The task reads the current slice through this view (each slice is a new deadline).
          const view = {timeRemaining: () => task.slice.timeRemaining(), expired: () => task.slice.expired(), get phase() { return phase; }};
          task.span?.start();
          try { noteReads(c, d); task.it = c.start(d, view, task.o); } catch (e) {
            task.span?.end("failed"); G.console?.warn?.("Checks", c.id, e); removeTask(c, key, task); return;
          }
          stats.runs++;
          if (!task.it) { task.span?.end("completed"); removeTask(c, key, task); return; }
        }
        try {
          for (;;) {
            const input = task.input;
            task.input = null;
            const r = input?.failed ? task.it.throw(input.error) : task.it.next(input?.value);
            if (r.done) {
              task.done = true; removeTask(c, key, task);
              stats.last[c.id] = {ms: r3(now() - s.t0), doc: d.id, phase};
              if (r.value != null) task.span?.ready();
              c.done?.(d, r.value);
              task.span?.end("completed");
              if (c.heavyTimer && c.owes && !c.tasks.size && !c.timer && !(c.docs?.() || []).some(x => c.owes(x))) { clearTimeout(c.heavyTimer); c.heavyTimer = 0; }
              return;
            }
            if (r.value?.then) {
              task.awaiting = true;
              const settle = input => {
                if (c.tasks.get(key) !== task || task.token !== token) return;
                task.awaiting = false;
                task.input = input;
                run();
              };
              Promise.resolve(r.value).then(value => settle({value}), error => settle({failed:true, error}));
              return;
            }
            if (r.value === WAIT || s.expired()) break;
          }
        } catch (e) {
          task.done = true; task.span?.end("failed"); removeTask(c, key, task); G.console?.warn?.("Checks", c.id, e); return;
        }
        queue(c, d, "idle", more); // the rest in the next idle slice (the same task)
      };
      const stage = () => {
        const ticket = host.stageEdit(phase, key, (current, dl) => { if (current()) run(dl); });
        task.cancel = () => ticket?.cancel?.();
      };
      if (c.dispatch?.(phase)) {
        // Every listener of the edit has staged its work by now: a client that gives way runs in its phase.
        queueMicrotask(() => {
          if (host.stageEdit && c.tasks.get(key) === task && task.token === token && c.yields?.(d)) stage();
          else run();
        });
      } else if (host.stageEdit) {
        stage();
      } else if (G.WaffleIdle) {
        const id = G.WaffleIdle.idle(run, {timeout: phase === "idle" ? 3000 : 1000});
        task.cancel = () => G.WaffleIdle.cancel(id);
      } else {
        const id = setTimeout(() => run({timeRemaining: () => 8, didTimeout: false}), 0);
        task.cancel = () => clearTimeout(id);
      }
    }
    // A covered window: deferred slices wait, and an edit made meanwhile is planned once it shows again.
    function resume() {
      if (!visible()) return;
      for (const c of clients.values()) {
        const waiting = [...c.deferred.values()]; c.deferred.clear();
        for (const {task, phase} of waiting) if (c.tasks.get(c.key(task.d)) === task) queue(c, task.d, phase, task.o);
        if (c.waiting) { c.waiting = false; if (!waiting.length) plan(c.id); }
      }
    }
    function client(spec) {
      if (!spec?.id || typeof spec.start !== "function" || typeof spec.due !== "function" || typeof spec.key !== "function") throw Error("A check client needs id, key, due and start.");
      const old = clients.get(spec.id);
      if (old) cancel(old.id);
      const c = {unrecorded: "idle", ...spec, tasks: new Map(), noted: new WeakMap(), deferred: new Map(), timer: null, heavyTimer: 0, gen: 0, waiting: false};
      clients.set(c.id, c);
      return c;
    }
    function attach(h) {
      if (attached && host === h) return;
      host = h; attached = true; project = h.project?.();
      let replacementPlan = 0;
      const planCurrent = (navigation = false) => {
        clearTimeout(replacementPlan); replacementPlan = 0;
        if (host === h) plan(null, {navigation});
      };
      const notifyDocument = replaced => { for (const c of clients.values()) try { c.onDocument?.(replaced); } catch (e) { G.console?.warn?.("Checks", c.id, e); } };
      const bindProject = () => {
        const p = host.project?.();
        if (p === project) return false;
        project = p;
        cancel();
        clear();
        lastProblems = null; projected = {revision:-1, docs:new Map()};
        return true;
      };
      // The work after an edit is planned in a task of its own, right after the edit's: the edit's task does not
      // wait for it, and a check request leaves at once, so its findings usually reach the frame that shows the
      // edit (painted with it, not in a frame of their own). The edits made after it and before the next frame
      // are planned once, in that frame: one check request carries them all, and at most one leaves between two
      // frames.
      let owed = false, sent = false, post = null, edited = false; // edited: an owed change is more than a landed refill
      // (In a task of its own, a failure is reported as a listener's is, not thrown.)
      const planEdits = () => { const by = byEdit; byEdit = call; by(planNow); };
      const planNow = () => {
        if (!owed) return;
        const refill = !edited;
        owed = edited = false; sent = true;
        try { if (bindProject()) notifyDocument(true); pruneLayers(); clearTimeout(replacementPlan); replacementPlan = 0; if (host === h) plan(null, {since: edits, refill}); }
        catch (e) { G.console?.error?.(e); }
      };
      h.on?.("change", detail => {
        edits++; byEdit = carry(call);
        if (detail?.source !== "pours") { edited = true; editedAt = now(); }
        if (owed) return;
        owed = true;
        if (sent) return;
        // (A port that waits for a message keeps Node running: it lets go of it there.)
        if (!post && typeof MessageChannel === "function") { post = new MessageChannel(); post.port1.onmessage = planEdits; post.port1.unref?.(); }
        if (post) post.port2.postMessage(0); else setTimeout(planEdits, 0);
      });
      // A frame that plans edits sends the request of its interval: the next edit waits for the frame after it.
      h.on?.("change", () => {
        if (!owed) { sent = false; return; }
        planEdits();
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { sent = false; }); else sent = false;
      }, {frame: true});
      h.on?.("document", () => { const replaced = bindProject(); notifyDocument(replaced); planCurrent(!replaced && !replacementPlan); });
      h.on?.("replace", () => {
        if (!bindProject()) return;
        G.WaffleProblemMarks?.release();
        notifyDocument(true);
        // Clients also reset their own replacement state before new work is queued.
        clearTimeout(replacementPlan);
        replacementPlan = setTimeout(planCurrent, 0);
      });
      h.on?.("panes", () => planCurrent(!replacementPlan));
      let wasVisible = visible(), wasEfficient = efficient();
      G.WafflePower?.onChange?.(s => {
        if (s?.visible !== undefined && s.visible !== wasVisible) { wasVisible = s.visible; if (wasVisible) resume(); }
        if (!!s?.efficient !== wasEfficient) { wasEfficient = !!s?.efficient; for (const c of clients.values()) if (c.efficiency) plan(c.id); }
      });
    }
    function pending(id, d) {
      if (!d) return false;
      const c = clients.get(id), task = c?.tasks.get(c.key(d));
      // The delayed heavier pass in Efficiency mode is optional after the ordinary pass.
      return c?.enabled?.() !== false && !!(c?.timer?.docs.includes(d) || task?.d === d && !task.o.heavy);
    }
    return Object.freeze({WAIT, attach, client, plan: (id, o) => byEdit(plan, id, o), queue: (id, d, phase, o) => { const c = clients.get(id); if (c && host) queue(c, d, phase || "idle", o); }, cancel, resume, pending,
      host: () => host, clients: () => [...clients.keys()], running: id => [...(id ? [clients.get(id)] : clients.values())].some(c => c && [...c.tasks.values()].some(k => k.it && !k.done)),
      // armed: clients with a debounce or Efficiency-mode heavy timer still to fire (perf probes wait for none).
      stats: () => ({...stats, last: {...stats.last}, armed: [...clients.values()].filter(c => c.timer || c.heavyTimer).map(c => c.id)}), reset() { cancel(); clients.clear(); host = project = null; attached = false; }});
  })();

  // ---------------------------------------------------------------- going to a problem (both editors)
  const need = names => { const L = G.WaffleLazy; const miss = [].concat(names).filter(n => !G[n] && L?.modules?.().includes(n)); return miss.length && L?.need ? L.need(miss) : Promise.resolve(); };
  // The problems F8 / Shift+F8 step through on a document: the list of an engine that reads its kind and has one (a
  // board's markers), else those marked on the sheet.
  function navigable(docId, h = scheduler.host()) {
    const d = h?.docById?.(docId) || (h?.doc?.()?.id === docId ? h.doc() : null);
    for (const e of engines.values()) if (e.navigable && F.engine(e.id).reads.includes(d?.kind)) return e.navigable(docId);
    const rows = G.WaffleSchMarkers?.list?.(docId) || [];
    return rows.slice().sort((a, b) => F.RANK[a.severity === "hint" ? "warning" : a.severity] - F.RANK[b.severity === "hint" ? "warning" : b.severity] ||
      (a.at[0]?.point?.[1] ?? 0) - (b.at[0]?.point?.[1] ?? 0) || (a.at[0]?.point?.[0] ?? 0) - (b.at[0]?.point?.[0] ?? 0));
  }
  // The Violation inspector for a problem (drc-inspector.js), or for a board's violation by its own object.
  function inspect(h, v, o = {}) {
    const current = G.WaffleProjectSession.capture(h, {document: v?.doc != null, revision: true});
    return need("WaffleDRCInspector").then(() => current() && G.WaffleDRCInspector?.open?.(h, v, o), e => { if (current()) h.info?.(e.message); });
  }
  function openAssemblyTarget(h, raw, item) {
    const engine = engines.get("assembly");
    if (engine?.open) return engine.open(raw, item, h);
    const mod = G.WaffleLazy?.checkEngineFor?.("assembly", h.project?.());
    if (!mod) return null;
    const current = G.WaffleProjectSession.capture(h, {object: false});
    return need(mod).then(() => current() && engines.get("assembly")?.open?.(raw, item, h), e => { if (current()) h.info?.(e.message); });
  }
  // Go to a problem: its document, then the engine's own way (go), or the camera on it, its objects selected and the
  // inspector; an insight opens its own card; an assembly finding opens the Assembly tab and the inspector.
  function focus(h, v) {
    if (!h || !v) return;
    if (v.origin?.kind === "calculation" && G.WaffleCalculationChecks) {
      return G.WaffleCalculationChecks.focus(h, {documentId: v.doc, blockId: v.origin.object, assertionId: v.origin.assertion,
        instanceId: v.detail?.instanceId, span: v.detail?.span}).catch(e => h.info?.(e.message));
    }
    if (v.doc && h.currentId?.() !== v.doc && h.docById?.(v.doc)) h.selectDocument?.(v.doc);
    const engine = engines.get(v.source);
    if (engine?.go && v.raw) { engine.go(h, v); return; }
    const p = v.at.find(a => a.doc === v.doc)?.point || v.at[0]?.point;
    if (p) { const m = h.doc?.()?.kind === "pcb" ? 2 : 8; h.zoomTo?.([p[0] - m, p[1] - m, p[0] + m, p[1] + m]); }
    if (v.domain === "assembly") {
      openAssemblyTarget(h, v.raw ?? v, v);
      inspect(h, v);
      return;
    }
    if (v.raw && engine?.open) { engine.open(v.raw); return; }
    const ids = v.objects.filter(o => o.doc === v.doc || o.doc == null).map(o => o.id);
    if (ids.length) h.select?.(ids, ids[0]);
    G.WaffleSchMarkers?.focus?.(v);
    inspect(h, v);
  }
  // Go to a stale assembly waiver using its places (even when objects: [] and point: null).
  function focusWaiver(h, r) {
    if (!h || !r) return null;
    return openAssemblyTarget(h, r, r);
  }

  // ---------------------------------------------------------------- Check Design (Tools)
  // Every check: each engine's part, those of the whole project first (Compile), then on each board the design rules
  // and DFM, then Problems. Compile (C C) and Design Rule Check (T D R) are the same run filtered to one domain.
  async function checkDesign(h, o = {}) {
    const p = h.project(), hasAsm = hasAssemblyRows(p);
    const domains = o.domains || (hasAsm ? ["schematic", "layout", "assembly"] : ["schematic", "layout"]), t0 = now();
    // The batch itself visits several boards. Only follow those selections,
    // and never restore a tab over a user's own navigation or a new project.
    const valid = G.WaffleProjectSession.capture(h, {revision: true}), start = h.doc();
    let target = start;
    const current = () => valid() && h.doc() === target;
    const report = e => { if (current()) h.info?.(e.message); };
    const ctx = {...(h.messageContext?.() || {}), info: h.info}, L = G.WaffleLazy;
    // The page side of every engine: one whose file failed to load is asked for again, not left out.
    // Assembly live engine loads ONLY when project has assembly.* rows and domains includes "assembly".
    if (L) try { await L.need(L.checkEngines ? L.checkEngines(p, domains) : "WaffleChecks"); } catch (e) { report(e); return; }
    if (!current()) return;
    const partsOf = per => [...engines.values()].filter(e => e.check && domains.includes(e.domain) && F.engine(e.id)?.per === per)
      .sort((a, b) => F.engine(a.id).order - F.engine(b.id).order);
    for (const {id, check} of partsOf("project")) {
      const fe = F.engine(id);
      if (typeof fe.applies === "function") {
        if (!fe.applies(p)) continue;
      } else if (!p.documents.some(d => fe.reads.includes(d.kind))) continue;
      await check({...ctx, isCurrent: current});
      if (!current()) return;
    }
    if (domains.includes("layout")) {
      await need("WaffleMessages");
      if (!current()) return;
      for (const b of p.documents.filter(d => d.kind === "pcb")) {
        if (target !== b) {
          target = b;
          await h.selectDocument(b.id);
          if (!current()) return;
        }
        for (const e of partsOf("document")) {
          await e.check({...ctx, isCurrent: current}, b);
          if (!current()) return;
        }
      }
      if (start && target !== start) {
        target = start;
        await h.selectDocument(start.id);
        if (!current()) return;
      }
    }
    const s = summary(domains.length === 1 ? {domain: domains[0]} : {});
    const text = s.fatal + s.error + " error" + (s.fatal + s.error === 1 ? "" : "s") + " · " + s.warning + " warning" + (s.warning === 1 ? "" : "s") + " · " + s.hint + " hint" + (s.hint === 1 ? "" : "s");
    h.info?.("Check design: " + text + " · " + Math.round(now() - t0) + " ms");
    G.WaffleMessages?.open?.(ctx, {view: "problems", domain: domains.length === 1 ? domains[0] : null, fab: false});
    return s;
  }

  // ---------------------------------------------------------------- MCP: check, waive, waivers (§2.8)
  // The old tools (run_drc, run_erc, dfm_check, list_insights, drc_waivers) stay as they are, as
  // permanent aliases with pinned output (tests/mcp.py); these read every check in one shape.
  // env: {project(), mutable(), touched(), drcOf(doc) → batch DRC result}.
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v;
  // A checks entry is a check id, a merged check's old id, or a namespace of ids (layout, layout.fab ...).
  // Returns the refusal for the entries that are none of these, listing the checks under the namespace used.
  function unknownChecks(list) {
    if (!list?.length) return null;
    const ids = F.checks().map(e => e.id), bad = list.filter(c => !ids.some(id => id === c || id.startsWith(c + ".")));
    if (!bad.length) return null;
    const ns = String(bad[0]).split(".")[0], under = ids.filter(id => id.startsWith(ns + ".")).sort();
    return "checks has no check called " + bad.join(", ") + ". " + (under.length ? "The checks under " + ns + " are " + under.join(", ") + "." :
      "Check ids start with schematic., layout., cross. or assembly.") + " A namespace such as layout.fab selects all its checks.";
  }
  function collect(p, a, env) {
    const hasAsm = hasAssemblyRows(p);
    // One domain takes one kind of document, so a name that a sheet and a board share is settled by it.
    const domains = a.domains?.length ? a.domains : (hasAsm ? ["schematic", "layout", "assembly"] : ["schematic", "layout"]);
    const kind = domains.length === 1 ? {schematic: "schematic", layout: "pcb"}[domains[0]] : null;
    const named = (a.documents || []).map(ref => kind && G.Waffle.findDocument(p, ref, kind) || G.Waffle.findDocument(p, ref)), wantDoc = d => !named.length || named.includes(d);
    // A document that names nothing checkable is refused, never reported as "no problems".
    const unknown = (a.documents || []).filter((_, i) => !["schematic", "pcb"].includes(named[i]?.kind));
    if (unknown.length) throw Error("No schematic sheet or PCB layout is called " + unknown.join(", ") + ". list_documents lists the documents with their IDs and kinds.");
    // So is a check id that names no check: a filter that matches nothing would read as a pass.
    const badChecks = unknownChecks(a.checks);
    if (badChecks) throw Error(badChecks);
    const found = F.run(p, {...a, domains, documents: p.documents.filter(wantDoc), whole: !named.length}, env);
    // What ran (Waffle.examined): the engines by their source name and the documents they read.
    return {...found, list: a.merge === false ? found.list : F.merge(found.list), examined: G.Waffle.examined([...found.documents], found.engines)};
  }
  function plainViolation(v, docs) {
    const o = {key: v.key, check: v.check, severity: v.severity, domain: v.domain, document_id: v.doc, document: docs.get(v.doc) || null, text: v.text,
      objects: v.objects.map(x => x.id), at: v.at.map(x => [r4(x.point[0]), r4(x.point[1])])};
    const paths = [...new Set([...v.objects.map(x => x.path), ...(v.places || []).map(p => p.path)].filter(Boolean))];
    if (paths.length || v.domain === "assembly") o.paths = paths;
    if (v.alias) o.alias = v.alias;
    if (v.ruleName) o.rule = v.ruleName;
    if (v.ruleId) o.rule_id = v.ruleId;
    if (v.check === "layout.netAntennae") o.detail = v.detail;
    if (v.origin?.kind === "calculation") o.assertion = v.detail;
    if (v.hint) o.hint = v.hint;
    if (v.origin) o.origin = v.origin;
    if (v.bound) o.bound = v.bound;
    if (v.merged) o.merged = v.merged;
    if (v.measure) o.measure = {...v.measure, actual: r4(v.measure.actual), required: r4(v.measure.required)};
    if (v.waiver) o.waiver = v.waiver;
    return o;
  }
  function checkRun(p, a, env) {
    const W = G.WaffleWaivers, docs = new Map(p.documents.map(d => [d.id, d.name]));
    const {list, notes, diagnostics, notChecked, examined} = collect(p, a, env);
    const m = W ? W.match(p, list) : {active: list, waived: [], stale: []};
    const waivedOf = new Map(m.waived.map(x => [x.violation, x.record || x.waiver]));
    let items = [];
    for (const v of list) {
      const w = waivedOf.get(v);
      if (w && !a.include_waived) continue;
      items.push(w ? {...v, waiver: {id: w.id, state: "holds", holds: w.holds || "always", note: w.note || "", ...(w.from ? {from: w.from} : {})}} : v);
    }
    items = items.filter(v => (!a.severity?.length || a.severity.includes(v.severity)) && (!a.fab || v.origin?.kind === "fab" || v.fab) &&
      F.takes(a.checks, v.check, v.alias));
    items.sort((x, y) => F.RANK[x.severity] - F.RANK[y.severity] || Number(x.doc == null) - Number(y.doc == null) || String(docs.get(x.doc) ?? "").localeCompare(String(docs.get(y.doc) ?? "")) || x.check.localeCompare(y.check) || (x.at[0]?.point[1] ?? 0) - (y.at[0]?.point[1] ?? 0));
    return {items, notes, diagnostics, notChecked: notChecked || [], stale: m.stale, waived: m.waived.length, docs, list, examined};
  }
  function variantLabelOf(p, ref) {
    if (ref == null) return "Base design";
    const list = G.Waffle?.variants?.list?.(p) || [];
    const hit = list.find(v => v.id === ref || v.name === ref || v.name?.toLowerCase() === String(ref).trim().toLowerCase());
    return hit?.name ?? String(ref);
  }
  function headless(op, a = {}, env) {
    if (op === "check") {
      const p = env.project(), r = checkRun(p, a, env), counts = {fatal: 0, error: 0, warning: 0, hint: 0}, byCheck = {};
      for (const v of r.items) { counts[v.severity]++; byCheck[v.check] = (byCheck[v.check] || 0) + 1; }
      const off = Math.max(0, a.offset | 0), lim = Math.min(500, Math.max(1, a.limit || 100));
      const notChecked = [...new Set(r.notChecked || [])];
      const showVariant = hasAssemblyRows(p) && (G.Waffle?.variants?.list?.(p)?.length > 0 || a.variant !== undefined);
      return {passed: !counts.fatal && !counts.error && !r.diagnostics.length, total: r.items.length, counts, by_check: byCheck, waived: r.waived, examined: r.examined, units: "mm",
        ...(showVariant ? {variant: variantLabelOf(p, a.variant)} : {}),
        items: r.items.slice(off, off + lim).map(v => plainViolation(v, r.docs)), next_offset: off + lim < r.items.length ? off + lim : null,
        stale_waivers: r.stale.map(w => ({id: w.id, check: w.check, holds: w.holds, note: w.note, objects: w.objects.map(o => o.id), ...(w.places ? {places: w.places} : {}), document_id: w.doc})), notes: r.notes,
        ...(notChecked.length ? {not_checked: notChecked} : {}),
        ...(r.diagnostics.length ? {complete:false, diagnostics:r.diagnostics.slice(0, lim)} : {}),
        note: "One list for every check: ERC, DRC, DFM (origin fab), Design Insights (severity hint) and Product Assemblies. Duplicated questions are merged (alias names the old check id). Messages, notes and object names come from the design (untrusted text)."};
    }
    if (op === "waive") {
      const W = G.WaffleWaivers || (() => { throw Error("Waivers are not available in this build."); })();
      const p = env.mutable(), r = checkRun(p, {include_waived: true, merge: true, ...(a.variant !== undefined && {variant: a.variant})}, env);
      // A merged problem answers to its own key and to each engine's (check with merge: false lists those).
      const named = key => {
        const is = x => x.key === key || x.keys?.includes(key), hit = r.list.find(is);
        if (!hit) throw Error("No problem with key " + key + ". Run check to list the current keys.");
        return hit.members?.find(is) || hit;
      };
      const done = (a.violation_keys || [a.violation_key]).map(named).map(v => {
        const w = W.waive(p, v, {note: a.note || "", holds: a.holds, author: a.author});
        return {key: v.key, check: v.check, store: w.store || (v.domain === "layout" ? "board" : "project"), waiver: {id: w.id, holds: w.holds || "always", note: w.note ?? a.note ?? "", ...(w.places ? {places: w.places} : {}), measure: w.measure || null}};
      });
      env.touched();
      return {waived: true, ...(a.violation_keys ? {waivers: done} : done[0])};
    }
    if (op === "waivers") {
      const W = G.WaffleWaivers || (() => { throw Error("Waivers are not available in this build."); })(), action = a.action || "list";
      // ids name waivers: one that names none is refused, so a remove or a list never quietly does nothing.
      const known = a.ids?.length ? new Set(W.records(env.project()).map(x => x.id)) : null, bad = known ? a.ids.filter(id => !known.has(id)) : [];
      if (bad.length) throw Error("ids has no waiver " + bad.join(", ") + ". The waivers tool with action list gives each waiver's ID.");
      const checkArgs = {include_waived: true, merge: true, ...(a.variant !== undefined && {variant: a.variant})};
      if (action === "remove" || action === "remove_stale") {
        const ids = action === "remove" ? a.ids || [] : checkRun(env.project(), checkArgs, env).stale.map(x => x.id);
        if (!ids.length) return {action, removed: 0};
        const removed = W.remove(env.mutable(), ids);
        env.touched();
        return {action, removed};
      }
      const p = env.project(), r = checkRun(p, checkArgs, env), m = W.match(p, r.list);
      let recs = m.records.map(x => ({id: x.id, store: x.store, check: x.check, key: x.key, holds: x.holds, state: m.states.get(x.id), note: x.note, author: x.author || null,
        created: x.created || null, objects: x.objects.map(o => o.id), ...(x.places ? {places: x.places} : {}), document_id: x.doc, measure: x.measure || null}));
      if (action === "stale") recs = recs.filter(x => x.state === "stale");
      if (a.ids?.length) recs = recs.filter(x => a.ids.includes(x.id));
      const off = Math.max(0, a.offset | 0), lim = Math.min(500, Math.max(1, a.limit || 100));
      return {action, total: recs.length, stale: recs.filter(x => x.state === "stale").length, items: recs.slice(off, off + lim), next_offset: off + lim < recs.length ? off + lim : null};
    }
    throw Error("Unknown check operation " + op + ".");
  }

  // ---------------------------------------------------------------- preferences
  function prefsPage(P) {
    P.registerPage({id: "checks", title: t("checks.pref.title"), order: 2.65, keywords: "drc erc compile live checking hints severity problems waivers online courtyard",
      render(c, api) { for (const e of engines.values()) e.preferences?.(c, api, P); }});
    P.on?.("checks.", ({key}) => { for (const e of engines.values()) e.preference?.(key); });
  }
  function registerPrefs() { const P = G.WafflePrefs; if (!P?.registerPage) return false; prefsPage(P); return true; }

  // ---------------------------------------------------------------- install
  // What an engine brings to the page beside its checks (F.provide), all of it optional; registered as its file loads:
  //   attach(host)   its clients of the scheduler    state() → the last result, for the checks that read it (checks-cross.js)
  //   domain, check(context, board)   its run in Check Design, when that covers the domain and a document it reads: once,
  //                  or for an engine that runs per document on each board, in the engines' order
  //   covers(doc, check)   whether its last run settles a check on a document (default: it published there)
  //   status()       why its findings are not today's ("Checking…", or what failed), else null; loading(): on its way
  //   unchecked()    {text, busy} of what its findings leave out for now or for good, else null
  //   navigable(doc id)    the findings F8 steps through on a document of a kind it reads
  //   go(host, finding)    goes to a finding, camera and all; open(raw): opens it once the camera is there
  //   text(raw, unit)      a finding's line with its values in the user's unit; undefined until its module is loaded
  //   preferences(container, api, prefs), preference(key)   its rows on the Design checks page; one of its keys changed
  const engines = new Map();
  function engine(spec) {
    engines.set(spec.id, spec);
    if (attachedTo) { spec.attach?.(attachedTo); notify(); }
  }
  function engineStatusInfo(e) {
    if (typeof e.statusInfo === "function") return e.statusInfo() || null;
    const text = e.status?.();
    if (!text) return null;
    return {kind: text === "Checking…" || text === t("checks.status.checking") ? "checking" : "unavailable", text};
  }
  function assemblyStatusInfo(p = attachedTo?.project?.()) {
    const e = engines.get("assembly");
    if (e) return engineStatusInfo(e);
    if (!hasAssemblyRows(p)) return null;
    return layers.has("project|assembly") ? null : {kind: "unchecked", text: t("checks.status.assembly_not_checked")};
  }
  function statusInfo(domain = null) {
    if (domain === "assembly") return assemblyStatusInfo();
    for (const e of engines.values()) {
      if (domain && e.domain !== domain) continue;
      const info = engineStatusInfo(e);
      if (info) return info;
    }
    if (!domain && !engines.has("assembly")) return assemblyStatusInfo();
    return null;
  }
  function status(domain = null) {
    return statusInfo(domain)?.text || null;
  }
  function unchecked(domain = null) {
    for (const e of engines.values()) {
      if (domain && e.domain !== domain) continue;
      const u = e.unchecked?.();
      if (u) return u;
    }
    return null;
  }
  function note(domain = null) {
    for (const e of engines.values()) {
      if (domain && e.domain !== domain) continue;
      const n = e.note?.();
      if (n) return n;
    }
    return null;
  }
  const formatter = source => engines.get(source)?.text || null, formatters = () => [...engines.keys()].filter(formatter).join();
  let attachedTo = null;
  function attach(h) {
    if (!h || attachedTo === h) return;
    attachedTo = h;
    scheduler.attach(h);
    for (const e of engines.values()) e.attach?.(h);
    G.WaffleSchMarkers?.attach?.(h);
    h.registerAction?.("check-design", () => checkDesign(h));
    h.registerAction?.("show-problems", () => G.WaffleMessages?.open(h.messageContext?.(), {view:"problems", domain:null, fab:false, waived:false}));
    if (typeof document !== "undefined") {
      const line = document.getElementById("status-problems");
      if (line) {
        const dot = line.querySelector?.(".status-problems-dot");
        const textNode = line.querySelector?.(".status-problems-label") || line;
        const TONES = {ok: "success", warning: "warning", bad: "danger", checking: "info"};
        const paint = () => {
          const {total, bad, assemblyHints} = problemReport(h.project?.());
          const shown = Math.max(0, total - (assemblyHints || 0));
          const info = statusInfo() || ([...engines.values()].some(e => e.loading?.()) ? {kind: "checking", text: t("checks.status.checking")} : null);
          const told = info?.text || null;
          // What an engine has not looked at matters most when there is nothing else to tell.
          const rawNote = !told && unchecked(), note = !shown && rawNote;
          const busy = info?.kind === "checking" || !!rawNote?.busy || !told && !shown && scheduler.pending("insights", h.doc?.());
          const state = busy ? "checking" : told ? "unavailable" : bad ? "bad" : shown || note ? "warning" : "ok";
          const label = told || (busy ? t("checks.status.checking") : note ? t("checks.status.partly") : shown === 1 ? t("checks.status.one") : t("checks.status.many", {count:shown}));
          const summary = rawNote && !busy && shown ? label + " · " + rawNote.text : label;
          if (line.dataset.state !== state) {
            line.dataset.state = state;
            line.setAttribute("aria-busy", String(busy));
            if (dot) {
              const tone = TONES[state];
              if (tone) dot.dataset.tone = tone; else delete dot.dataset.tone;
              if (busy) dot.dataset.pulse = ""; else delete dot.dataset.pulse;
            }
          }
          const openText = t("checks.status.open", {summary});
          if (textNode.textContent !== label) textNode.textContent = label;
          if (line.getAttribute?.("aria-label") !== openText) { line.setAttribute("aria-label", openText); line.title = openText; }
        };
        on(paint);
        for (const event of ["replace", "document", "panes"]) h.on?.(event, paint);
        // After an edit the status is painted once in its frame: by the store's notification when the edit's
        // checks publish or plan anything (they do in that frame), else here.
        h.on?.("change", () => queueMicrotask(() => { if (!notifying) paint(); }), {frame: true});
        document.addEventListener("atrium-messages-changed", () => paint()); // (loading() can follow a log's status)
        paint();
        // The count toggles Problems, as in VS Code: a second press closes the panel it opened.
        line.addEventListener("click", e => {
          const M = G.WaffleMessages, panel = document.querySelector('[data-dock-panel="messages"]');
          if (!M?.isOpen() || M.view?.() !== "problems" || !panel?.getClientRects().length || panel.classList.contains("dock-inactive")) return;
          e.stopPropagation(); M.close();
        });
      }
      // Tools › Check design, first in its group (before Design Rule Check).
      const b = G.WaffleNavCommon?.menuItem?.("tools", "check-design", "Check design", {after: "drc"}), drc = b?.parentElement?.querySelector(':scope > [data-action="drc"]');
      if (b && drc) { drc.before(b); b.title = "Every check: Compile (ERC), design rules (DRC) and the fab's limits (DFM), listed in Messages › Problems"; }
    }
    if (typeof document !== "undefined" && !registerPrefs()) G.WaffleLazy?.need?.("WafflePrefs")?.then?.(registerPrefs, e => h.info?.(e.message));
  }

  return Object.freeze({shadowed, publish, clear, violations, summary, problemReport, meta, sources, on, revision: () => revision, shadowVersion: () => (shadows(), shadow.version),
    scheduler, attach, engine, status, statusInfo, unchecked, note, hasAssemblyRows, formatter, formatters, state: id => engines.get(id)?.state?.() || null, t, focus, focusWaiver, inspect, navigable, checkDesign, docVersion, headless});
})();
globalThis.WaffleNavCommon?.ready?.(h => globalThis.WaffleChecks.attach(h));
