"use strict";
// WaffleChecks: one live store for every design check in both editors, Check Design, and the MCP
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
//   cross.<id>               sheets against boards (packages/cross-checks/cross-findings.js, checks-cross.js)
//
// Store: engines publish what they found per document (or "project") and source; the Problems view,
// F8, the status bar and MCP `check` read one list. Conversion to findings is lazy and cached
// per published list, so an online DRC pass costs nothing extra here.
//   publish(scope, source, raw, adapt, meta, change?)   violations(filter) listed(project, filter) on(fn) clear(scope?)
//
// What runs the live checks after an edit, a change of document or pane, and when: WaffleFollow (kernel/jobs/follow.js),
// of which each engine's live check is a client.
globalThis.WaffleChecks = (() => {
  const G = globalThis, F = G.WaffleFindings, now = () => G.performance?.now?.() ?? Date.now();
  const WaffleI18n = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  // ")" is ")" after a placeholder (scripts/i18n-extract.py ends a define() table at the first "})").
  const t = WaffleI18n.define({
    "checks.status.one": "1 problem",
    "checks.status.many": "{count} problems",
    "checks.status.partly": "Not fully checked",
    "checks.status.unopened_one": "{total} · {name} to check",
    "checks.status.unopened_other": "{total} · {count} documents to check",
    "checks.status.unopened_names": "Fully checked once open: {names}",
    "checks.status.left": "Check Design adds {checks} of {name}",
    "checks.status.assembly_not_checked": "Assembly not checked",
    "checks.status.open": "{summary}. Open Problems.",
    "checks.status.failed": "{check} unavailable",
    "checks.status.old": "{check}: results out of date",
    "checks.cross": "Cross checks",
    "checks.pref.title": "Design checks"
  });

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
  // change: what the list changed from the one this layer last published ({from, gone, added, exact?}: from, that
  // list; gone, the items it took out (others are passed over); added, those it put in, the items it had
  // among them passed over too; exact: true when gone/added match the exact multiset diff of from → raw).
  // A report then counts what the publication changed (regroup), not the whole list.
  // meta.waived: the layer lists what was waived, not problems.
  const EMPTY = Object.freeze([]);
  function publish(scope, source, raw, adapt, meta = {}, change = null) {
    const k = scope + "|" + source, old = layers.get(k), list = Array.isArray(raw) ? raw : [];
    if (old && old.raw === list && old.adapt === adapt && JSON.stringify(old.meta) === JSON.stringify(meta)) return false;
    const component = performanceComponent(source);
    const span = component && G.WaffleDiagnostics?.performance?.begin(component, "publish");
    if (!old) keysAdded++;
    const sameRaw = !!old && old.raw === list && old.adapt === adapt;
    const sameWaived = !!old && !old.meta?.waived === !meta?.waived;
    const next = {scope, source, raw: list, adapt, meta, list: sameRaw ? old.list : null, at: Date.now()};
    if (sameRaw) {
      if (old.raws) next.raws = old.raws;
      if (old.byDocument) next.byDocument = old.byDocument;
      if (old.docs) next.docs = old.docs;
      if (old.adapted) next.adapted = old.adapted;
    }
    // (A chain of changes not yet counted is cut after a few: a report then reads the list whole.)
    let keepShadow = false;
    if (sameRaw && sameWaived) {
      const prev = old.prev && old.gone === EMPTY && old.added === EMPTY ? old.prev : old;
      Object.assign(next, {prev, gone: EMPTY, added: EMPTY, exact: true, depth: old.depth || 0});
      keepShadow = true;
    } else if (change && old && old.raw === change.from && old.adapt === adapt && sameWaived && (old.depth || 0) < 8) {
      const gone = change.gone || EMPTY, added = change.added || EMPTY, exact = !!change.exact;
      Object.assign(next, {prev: old, gone, added, exact, depth: (old.depth || 0) + 1});
      if (source !== "insights" && !meta?.waived && exact && adapt.tally) {
        let touchesMerge = false;
        for (let i = 0; i < gone.length; i++) if (!adapt.tally(gone[i])) { touchesMerge = true; break; }
        if (!touchesMerge) for (let i = 0; i < added.length; i++) if (!adapt.tally(added[i])) { touchesMerge = true; break; }
        keepShadow = !touchesMerge;
      }
    }
    layers.set(k, next);
    if (source !== "insights" && !keepShadow) shadow.read = false;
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
    const p = attachedTo?.project?.();
    if (!p) return;
    const docs = p.documents || [], U = G.WaffleJournal;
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
  function docVersion(d, p) { const v = d && G.WaffleJournal?.documentVersions?.(d, p); return v ? v.floor + "/" + v.items + "/" + v.outer + "/" + v.pours + "/" + v.project : null; }
  function clear(scope, source) {
    let n = 0;
    for (const [k, l] of [...layers]) if ((scope == null || l.scope === scope) && (source == null || l.source === source)) { layers.delete(k); n++; }
    if (scope == null && source == null) projected = {revision: -1, docs: new Map()};
    if (n) { shadow.read = false; revision++; notify(); }
    return n;
  }
  function listOf(l, reused = null) {
    if (!l.list) {
      const out = [], raws = [], memo = l.adapted;
      for (const x of l.raw) {
        let v = memo?.get(x);
        if (v === undefined && reused) v = reused.get(x);
        if (v === undefined) { try { v = l.adapt(x); } catch { v = null; } }
        if (v) { out.push(v); raws.push(x); }
      }
      l.list = out; l.raws = raws; l.adapted = null;
    }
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
  /** A finding as another surface is told it. `source` names the engine whose own record `v` is; without it `v` is a finding. */
  function brief(v, {source, doc = v.doc, unit} = {}) {
    const f = source && F.engine(source)?.finding(v, doc) || v;
    return {key: f.key, kind: f.source, severity: f.severity, title: F.title(f.check), text: F.text(f, unit), objects: f.objects,
      documentId: doc, at: (f.at.find(p => p.doc === doc) || f.at[0])?.point || null};
  }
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
  const meta = (scope, source) => layers.get(scope + "|" + source)?.meta || null;
  const sources = () => [...layers.values()].map(l => ({scope: l.scope, source: l.source, count: l.raw.length, meta: l.meta, at: l.at}));
  function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  // The status and Messages share the same report. Merge only documents whose published
  // inputs changed, including where a project-wide check overlaps a document's checks.
  let projected = {revision:-1, docs:new Map()}, lastProblems;
  // How many findings a document or the project has: all, those that are errors, and those above a hint. worst is the
  // severity the status bar shows.
  const tally = () => ({total: 0, errors: 0, above: 0});
  const isError = severity => severity === "fatal" || severity === "error";
  function add(n, severity, sign = 1) { n.total += sign; if (isError(severity)) n.errors += sign; if (severity !== "hint") n.above += sign; }
  function addAll(n, m, sign = 1) { for (const k in n) n[k] += sign * m[k]; return n; }
  const worstOf = n => n.errors ? "error" : n.above ? "warning" : n.total ? "hint" : null;
  // A layer's findings by document (their doc), read from its whole list: [violations, their raw items].
  // (A layer of one document's findings, as a board's are, gives its own lists.)
  function byDocument(layer, reused = null) {
    if (!layer.byDocument) {
      const list = listOf(layer, reused), raws = layer.raws, by = layer.byDocument = new Map();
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
  function adapted(layer, x) {
    if (layer.adapted?.has(x)) return layer.adapted.get(x);
    let v = null;
    try { v = layer.adapt(x) || null; } catch { v = null; }
    if (x && typeof x === "object") (layer.adapted ??= new Map()).set(x, v);
    return v;
  }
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
    for (const layer of layers.values()) if (layer.prev) { layer.prev = layer.gone = layer.added = null; layer.exact = false; layer.depth = 0; }
    projected = {revision, docs};
    return docs;
  }
  // A document's report, kept from one publication to the next: its count and whether any finding is an error
  // follow the layers that came, went or changed, at the cost of what changed. The report holds what it
  // counted of each layer (counted: the layer, and its findings of the document by raw item); a layer
  // published as a change of the one counted under its key, or of a chain of changes from it (publish),
  // takes away what went and adds what came; any other is read whole. A finding that merges with others
  // (WaffleFindings.mergesOf) is counted under its group key, once for each row the group makes (rowsOf).
  // A layer whose adapter tallies (WaffleDRCFindings.tally) updates incrementally when given an exact change
  // chain, and skips adapting mergeable checks while no other engine reports any finding of that check.
  // The merged list itself is made when it is read, as merge() makes it.
  const layerKey = l => l.scope + "|" + l.source;
  function regroup(previous, doc, held) {
    const e = previous?.keys ? previous : {keys: new Map(), otherChecks: new Map(), plain: tally(), keyed: tally(), counted: new Map()};
    const touched = new Set();
    const one = (v, sign, fromTally = false) => {
      const m = F.mergedId(v.check);
      if (!F.mergesOf(m)) { add(e.plain, v.severity, sign); return; }
      if (!fromTally) {
        const n = (e.otherChecks.get(m) || 0) + sign;
        if (n > 0) e.otherChecks.set(m, n); else e.otherChecks.delete(m);
      }
      const k = F.groupKeyOf(v, m);
      let g = e.keys.get(k);
      if (!g) e.keys.set(k, g = {members: new Set(), counts: tally()});
      if (sign > 0) g.members.add(v); else g.members.delete(v);
      touched.add(k);
    };
    const drop = key => {
      const c = e.counted.get(key);
      if (!c) return;
      for (const v of c.found.values()) one(v, -1, c.fromTally);
      addAll(e.plain, c.plain, -1); e.counted.delete(key);
    };
    const keys = new Set(), tallyLayers = [];
    for (const layer of held) {
      const key = layerKey(layer);
      keys.add(key);
      if (layer.adapt.tally) tallyLayers.push(layer);
    }
    for (const key of [...e.counted.keys()]) if (!keys.has(key)) drop(key);
    // Non-tally layers first, so e.otherChecks reflects every check reported by other engines.
    for (const layer of held) {
      if (layer.adapt.tally) continue;
      const key = layerKey(layer), c = e.counted.get(key);
      if (c?.layer === layer) continue;
      if (c && c.layer.raw === layer.raw && c.layer.adapt === layer.adapt) { c.layer = layer; continue; }
      // The changes from the layer counted to this one, oldest first.
      const steps = [];
      for (let l = layer; c && l && l !== c.layer; l = l.prev) steps.push(l.prev ? l : null);
      if (c && steps.length && !steps.includes(null) && steps.at(-1).prev === c.layer) {
        for (let k = steps.length - 1; k >= 0; k--) {
          const l = steps[k];
          for (const x of l.gone) { const v = c.found.get(x); if (v) { one(v, -1, false); c.found.delete(x); } }
          for (const x of l.added) if (!c.found.has(x)) { const v = adapted(l, x); if (v && v.doc === doc) { c.found.set(x, v); one(v, 1, false); } }
        }
        c.layer = layer;
        continue;
      }
      drop(key);
      const row = byDocument(layer).get(doc), found = new Map();
      if (row) for (let k = 0; k < row[0].length; k++) if (!found.has(row[1][k])) { found.set(row[1][k], row[0][k]); one(row[0][k], 1, false); }
      e.counted.set(key, {layer, found, plain: tally(), fromTally: false, soloChecks: null});
    }
    // Tally layers (DRC): apply exact deltas incrementally, and count mergeable checks as plain while
    // no other engine reports any finding of that check (same-engine findings never merge).
    const soloSources = new Set(tallyLayers.map(l => l.adapt.soloSource).filter(Boolean));
    const canSolo = soloSources.size === 1 && tallyLayers.every(l => l.adapt.soloSource);
    for (const layer of tallyLayers) {
      const key = layerKey(layer), c = e.counted.get(key);
      const checkOf = canSolo && layer.adapt.soloSource ? layer.adapt.checkOf : null;
      const sevOf = checkOf ? layer.adapt.severityOf : null;
      let soloConflict = false;
      if (c?.soloChecks?.size) {
        if (!checkOf) soloConflict = true;
        else for (const m of c.soloChecks) if (e.otherChecks.has(m)) { soloConflict = true; break; }
      }
      if (!soloConflict) {
        if (c?.layer === layer) continue;
        if (c && c.layer.raw === layer.raw && c.layer.adapt === layer.adapt) { c.layer = layer; continue; }
        const steps = [];
        for (let l = layer; c && l && l !== c.layer; l = l.prev) steps.push(l.prev && l.exact ? l : null);
        if (c && steps.length && !steps.includes(null) && steps.at(-1).prev === c.layer) {
          const solo = c.soloChecks ??= new Set();
          for (let k = steps.length - 1; k >= 0; k--) {
            const l = steps[k], count = (severity, sign) => { add(c.plain, severity, sign); add(e.plain, severity, sign); };
            for (let i = 0; i < l.gone.length; i++) {
              const x = l.gone[i], v = c.found.get(x);
              if (v) { one(v, -1, true); c.found.delete(x); continue; }
              const sev = l.adapt.tally(x) || (sevOf && checkOf(x) ? sevOf(x) : null);
              if (sev) count(sev, -1);
            }
            for (let i = 0; i < l.added.length; i++) {
              const x = l.added[i], sev = l.adapt.tally(x);
              if (sev) { count(sev, 1); continue; }
              if (checkOf) {
                const ch = checkOf(x);
                if (ch) {
                  const m = F.mergedId(ch);
                  if (!e.otherChecks.has(m)) {
                    solo.add(m); count(sevOf(x), 1);
                    continue;
                  }
                }
              }
              if (!c.found.has(x)) { const v = adapted(l, x); if (v) { c.found.set(x, v); one(v, 1, true); } }
            }
          }
          c.layer = layer;
          continue;
        }
      }
      const was = c || {found: new Map(), plain: tally()}, solo = new Set();
      const is = {layer, found: new Map(), plain: tally(), fromTally: true, soloChecks: solo};
      const raw = layer.raw;
      for (let i = 0; i < raw.length; i++) {
        const x = raw[i], severity = layer.adapt.tally(x);
        if (severity) { add(is.plain, severity); continue; }
        if (checkOf) {
          const ch = checkOf(x);
          if (ch) {
            const m = F.mergedId(ch);
            if (!e.otherChecks.has(m)) {
              solo.add(m); add(is.plain, sevOf(x));
              continue;
            }
          }
        }
        const v = was.found.get(x) || adapted(layer, x);
        if (v) { is.found.set(x, v); if (!was.found.delete(x)) one(v, 1, true); }
      }
      for (const v of was.found.values()) one(v, -1, true);
      addAll(addAll(e.plain, is.plain), was.plain, -1); e.counted.set(key, is);
    }
    for (const k of touched) {
      const g = e.keys.get(k);
      addAll(e.keyed, g.counts, -1);
      if (!g.members.size) { e.keys.delete(k); continue; }
      g.counts = tally();
      for (const row of F.rowsOf([...g.members])) add(g.counts, F.TIERS[Math.min(...row.map(v => F.RANK[v.severity]))]);
      addAll(e.keyed, g.counts);
    }
    return report(held, doc, e.keys, e.otherChecks, e.counted, e.plain, e.keyed);
  }
  // The report object is made outside regroup: a getter made there would share regroup's closure scope,
  // which holds the previous report (e), so every report would keep all the ones before it alive.
  function report(held, doc, keys, otherChecks, counted, plain, keyed) {
    let findings = null;
    return {held, doc, keys, otherChecks, counted, plain, keyed,
      get findings() { return findings ??= F.merge(held.flatMap(layer => byDocument(layer, counted.get(layerKey(layer))?.found).get(doc)?.[0] || [])); },
      counts: addAll({...plain}, keyed)};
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
    const U = G.WaffleJournal, W = G.WaffleWaivers, edits = W?.edits?.() ?? 0, h = attachedTo;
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
  function waiverCandidates(scopes, recs) {
    const waivedChecks = new Set(), wideChecks = new Set(), waivedIds = new Set(), waivedCopper = new Set();
    for (const r of recs) {
      if (r.store === "insights") continue;
      const m = F.mergedId(r.check);
      waivedChecks.add(m);
      if (F.check(r.check)?.netWide || (!r.objects.length && !r.record?.copper)) wideChecks.add(m);
      for (const o of r.objects) if (o.id) waivedIds.add(o.id);
      if (r.record?.copper) waivedCopper.add(r.record.copper);
    }
    const candidates = [];
    for (const scope of scopes) {
      let hasTally = false;
      for (const l of scope.held) if (l.adapt.tally && l.adapt.checkOf) { hasTally = true; break; }
      if (!hasTally) {
        for (const v of scope.findings) candidates.push(v);
        continue;
      }
      const perScope = [];
      // Iterate scope.held in exact layer order so F.merge(perScope) produces the identical mergedView
      // object references as scope.findings, and include already-adapted c.found entries so mergeable
      // DRC findings shadow/merge with insights and DFM findings before W.match runs.
      for (const l of scope.held) {
        if (!(l.adapt.tally && l.adapt.checkOf)) {
          const row = byDocument(l).get(scope.doc);
          if (row) for (let i = 0; i < row[0].length; i++) perScope.push(row[0][i]);
          continue;
        }
        const c = scope.counted.get(layerKey(l)), found = c?.found;
        if (!waivedChecks.size && !found?.size) continue;
        const checkOf = l.adapt.checkOf, raw = l.raw;
        for (let i = 0; i < raw.length; i++) {
          const x = raw[i];
          const existing = found?.get(x);
          if (existing) { perScope.push(existing); continue; }
          if (waivedChecks.size) {
            const ch = checkOf(x);
            if (ch) {
              const m = F.mergedId(ch);
              const hit = waivedChecks.has(m) && (wideChecks.has(m) || (x.id && waivedIds.has(x.id)) || (x.otherId && waivedIds.has(x.otherId)) ||
                (x.copper && waivedCopper.has(x.copper)) || (x.also && x.also.some(id => waivedIds.has(id))) ||
                (x.subject?.island && x.subject.island.some(id => waivedIds.has(id))));
              if (hit) {
                const v = adapted(l, x);
                if (v) perScope.push(v);
              }
            }
          }
        }
      }
      if (perScope.length) {
        const merged = F.merge(perScope);
        for (const v of merged) candidates.push(v);
      }
    }
    return candidates;
  }
  function problemReport(project) {
    const W = G.WaffleWaivers, d = project?.insights?.dismissed, muted = project?.insights?.muted;
    const stamp = W ? waiverStamp(project, d, muted) : "";
    if (lastProblems?.revision === revision && lastProblems.project === project && lastProblems.stamp === stamp) return lastProblems;
    const docMap = findingsByDocument(), scopes = [...docMap.values()];
    const hasAssembly = !!docMap.get(null)?.held.some(l => l.source === "assembly" || l.source === "assembly-space");
    const hasAnyStore = !!(project && (project.waivers?.list?.length || Object.keys(d || {}).length || Object.keys(muted || {}).length || (project.documents || []).some(doc => doc.drcWaivers?.length)));
    let active, waived, matchedAssembly = null;
    const report = {revision, project, stamp,
      get active() {return active ??= scopes.flatMap(entry => entry.findings);},
      get waived() {return waived ??= violations({waived:"only"});},
      stale:[], total:0, worst:null, assemblyHints:0}, counts = tally();
    if (W && project && (hasAnyStore || hasAssembly)) {
      if (!hasAssembly && scopes.some(s => s.held.some(l => l.adapt.tally && l.adapt.checkOf))) {
        const recs = W.records(project), priorWaived = violations({waived: "only"}), candidates = waiverCandidates(scopes, recs);
        const m = W.match(project, candidates.concat(priorWaived), {complete: coveredBy, records: recs});
        const hidden = new Set(m.waived.map(match => match.violation)), hides = candidates.filter(v => hidden.has(v));
        report.stale = m.stale;
        for (const scope of scopes) addAll(counts, scope.counts);
        for (const v of hides) add(counts, v.severity, -1);
        // Lazy active & waived: only materialize full merged findings if Problems reads them.
        if (hides.length) {
          let all = null;
          const allFindings = () => all ??= scopes.flatMap(entry => entry.findings);
          Object.defineProperty(report, "active", {enumerable: true, configurable: true, get() { return active ??= allFindings().filter(v => !hidden.has(v)); }});
          Object.defineProperty(report, "waived", {enumerable: true, configurable: true, get() { return waived ??= priorWaived.concat(allFindings().filter(v => hidden.has(v))); }});
        } else waived = priorWaived;
      } else {
        const records = hasAnyStore ? W.records(project) : [];
        const matchedScopes = waivedScopesOf(records, docMap, muted);
        const matchedFindings = [], matchedByDoc = new Map();
        for (const [doc, entry] of docMap) {
          if (matchedScopes.has(doc)) {
            const list = entry.findings;
            matchedFindings.push(...list);
            matchedByDoc.set(doc, list);
          } else addAll(counts, entry.counts);
        }
        const priorWaived = matchedScopes.size ? violations({waived:"only", scopes: new Set([...matchedScopes, "project"])}) : [];
        const m = W.match(project, matchedFindings.concat(priorWaived), {complete:coveredBy, records});
        const hidden = new Set(m.waived.map(match => match.violation));
        const matchedActive = matchedFindings.filter(v => !hidden.has(v));
        const matchedWaived = matchedFindings.filter(v => hidden.has(v));
        matchedAssembly = matchedActive;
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
        for (const v of matchedActive) add(counts, v.severity);
      }
      for (let k = report.stale.length; k--;) add(counts, "warning"); // as Messages lists them
    } else for (const scope of scopes) addAll(counts, scope.counts);
    // Hints of an assembly are listed, but the status bar does not count them.
    if (hasAssembly) report.assemblyHints = (matchedAssembly || docMap.get(null).findings).filter(v => v.domain === "assembly" && v.severity === "hint").length;
    report.total = counts.total; report.worst = worstOf({...counts, total: counts.total - report.assemblyHints});
    lastProblems = report;
    return report;
  }
  const docNames = p => new Map(p.documents.map(d => [d.id, d.name]));
  const pageSize = a => Math.min(500, Math.max(1, a.limit || 100));
  // A page of findings and how many there are, by severity and by check.
  function paged(items, docs, a) {
    const counts = {fatal: 0, error: 0, warning: 0, hint: 0}, by_check = {};
    for (const v of items) { counts[v.severity]++; by_check[v.check] = (by_check[v.check] || 0) + 1; }
    const off = Math.max(0, a.offset | 0), lim = pageSize(a);
    return {total: items.length, counts, by_check, items: items.slice(off, off + lim).map(v => plainViolation(v, docs)), next_offset: off + lim < items.length ? off + lim : null};
  }
  const plainStale = w => ({id: w.id, check: w.check, holds: w.holds, note: w.note, objects: w.objects.map(o => o.id), ...(w.places ? {places: w.places} : {}), document_id: w.doc});
  /** The problems as the user counts them, for the status bar, Check Design, a provider and an agent. a: {domains, sources (the
   *  engines that report), documents (ids)} asks for some of them. total: the count of the status bar, without an assembly's hints.
   *  counts: the total and each severity. review: waivers to look at again, each a warning. worst, unopened (the documents whose live
   *  checks have not run since they changed) and left ([{doc, checks}] of those that only Check Design runs, which the total lacks) are
   *  of the whole project. */
  function listed(project, a) {
    const report = problemReport(project), hint = v => v.domain === "assembly" && v.severity === "hint";
    const asked = v => (!a.domains || a.domains.includes(v.domain ?? v.check?.split(".")[0])) && (!a.sources || a.sources.includes(v.source ?? F.check(v.check)?.source)) && (!a.documents || a.documents.includes(v.doc));
    const of = list => a ? list.filter(asked) : list;
    return {worst: report.worst, get total() { return a ? this.counts.total : report.total - report.assemblyHints; },
      get findings() { const list = of(report.active); return report.assemblyHints ? list.filter(v => !hint(v)) : list; }, get review() { return of(report.stale); },
      get counts() {
        const list = of(report.active), n = {fatal: 0, error: 0, warning: 0, hint: 0}, review = this.review.length;
        for (const v of list) n[v.severity]++;
        n.warning += review;
        return {...n, total: list.length + review - (report.assemblyHints && list.filter(hint).length)};
      },
      get unopened() { return unopened(project); }, get left() { return left(project); }};
  }
  const reviewText = r => (r.title || F.title(r.check)) + (r.note ? " · " + r.note : "") + " · its objects changed or the value got worse";
  const unopenedText = docs => t("checks.status.unopened_names", {names: docs.map(d => d.name).join(", ")});
  const leftText = rows => rows.map(({doc, checks}) => t("checks.status.left", {name: doc.name, checks: checks.join(", ")})).join(". ");

  // ---------------------------------------------------------------- going to a problem (both editors)
  const need = names => { const L = G.WaffleLazy; const miss = [].concat(names).filter(n => !G[n] && L?.modules?.().includes(n)); return miss.length && L?.need ? L.need(miss) : Promise.resolve(); };
  // The problems F8 / Shift+F8 step through on a document: the list of an engine that reads its kind and has one (a
  // board's markers), else those marked on the sheet.
  function navigable(docId, h = attachedTo) {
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
    const unavailable = new Set(), notes = new Set();
    const record = (id, r) => { if (r?.unavailable) unavailable.add(F.engine(id)?.label || id.toUpperCase()); if (r?.note) notes.add(r.note); };
    for (const {id, check} of partsOf("project")) {
      const fe = F.engine(id);
      if (typeof fe.applies === "function") {
        if (!fe.applies(p)) continue;
      } else if (!p.documents.some(d => fe.reads.includes(d.kind))) continue;
      const r = await check({...ctx, isCurrent: current});
      if (r === false || !current()) return;
      record(id, r);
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
          const r = await e.check({...ctx, isCurrent: current}, b);
          if (r === false || !current()) return;
          record(e.id, r);
        }
      }
      if (start && target !== start) {
        target = start;
        await h.selectDocument(start.id);
        if (!current()) return;
      }
    }
    const s = listed(p, {domains}).counts, ms = Math.round(now() - t0), end = " · " + ms + " ms" + [...notes].map(n => " · " + n).join("");
    if (unavailable.size) {
      s.unavailable = [...unavailable];
      const parts = s.unavailable.length > 2 ? s.unavailable.slice(0, -1).join(", ") + " and " + s.unavailable.at(-1) : s.unavailable.join(" and ");
      const found = s.total ? " · " + (s.fatal + s.error) + " error" + (s.fatal + s.error === 1 ? "" : "s") + " · " + s.warning + " warning" + (s.warning === 1 ? "" : "s") + (s.hint ? " · " + s.hint + " hint" + (s.hint === 1 ? "" : "s") : "") : "";
      h.info?.("Check design incomplete: " + parts + " unavailable" + found + end);
    } else {
      const text = s.fatal + s.error + " error" + (s.fatal + s.error === 1 ? "" : "s") + " · " + s.warning + " warning" + (s.warning === 1 ? "" : "s") + " · " + s.hint + " hint" + (s.hint === 1 ? "" : "s");
      h.info?.("Check design: " + text + end);
    }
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
    const W = G.WaffleWaivers, docs = docNames(p);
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
      const p = env.project(), r = checkRun(p, a, env), {total, counts, by_check, items, next_offset} = paged(r.items, r.docs, a);
      const notChecked = [...new Set(r.notChecked || [])];
      const showVariant = hasAssemblyRows(p) && (G.Waffle?.variants?.list?.(p)?.length > 0 || a.variant !== undefined);
      return {passed: !counts.fatal && !counts.error && !r.diagnostics.length, total, counts, by_check, waived: r.waived, examined: r.examined, units: "mm",
        ...(showVariant ? {variant: variantLabelOf(p, a.variant)} : {}),
        items, next_offset, stale_waivers: r.stale.map(plainStale), notes: r.notes,
        ...(notChecked.length ? {not_checked: notChecked} : {}),
        ...(r.diagnostics.length ? {complete:false, diagnostics:r.diagnostics.slice(0, pageSize(a))} : {}),
        note: "One list for every check: ERC, DRC, DFM (origin fab), design insights (severity hint) and product assemblies. Duplicated questions are merged (alias names the old check id). Messages, notes and object names come from the design (untrusted text)."};
    }
    if (op === "waive") {
      const W = G.WaffleWaivers || (() => { throw Error("Waivers are not available in this build."); })();
      const p = env.mutable(), r = checkRun(p, {include_waived: true, merge: true, ...(a.variant !== undefined && {variant: a.variant})}, env);
      // A merged problem answers to its own key and to each engine's (check with merge: false lists those).
      const named = key => {
        const is = x => x.key === key || x.keys?.includes(key), hit = r.list.find(is);
        if (!hit) throw Error(r.diagnostics.length ? "Could not find problem " + key + " because a check engine failed: " + r.diagnostics[0].message :
          "No problem with key " + key + ". Run check to list the current keys.");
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
        let ids;
        if (action === "remove") ids = a.ids || [];
        else {
          const r = checkRun(env.project(), checkArgs, env);
          if (r.diagnostics.length) throw Error("Cannot remove stale waivers because a check engine failed: " + r.diagnostics[0].message);
          ids = r.stale.map(x => x.id);
        }
        if (!ids.length) return {action, removed: 0};
        const removed = W.remove(env.mutable(), ids);
        env.touched();
        return {action, removed};
      }
      const p = env.project(), r = checkRun(p, checkArgs, env), m = W.match(p, r.list);
      let recs = m.records.map(x => ({id: x.id, store: x.store, check: x.check, key: x.key, holds: x.holds, state: m.states.get(x.id), note: x.note, author: x.author || null,
        created: x.created || null, objects: x.objects.map(o => o.id), ...(x.places ? {places: x.places} : {}), document_id: x.doc, measure: x.measure || null}));
      if (action === "stale") recs = recs.filter(x => x.state === "stale");
      if (a.ids?.length) { const want = new Set(a.ids); recs = recs.filter(x => want.has(x.id)); }
      const off = Math.max(0, a.offset | 0), lim = pageSize(a);
      return {action, total: recs.length, stale: recs.filter(x => x.state === "stale").length, items: recs.slice(off, off + lim), next_offset: off + lim < recs.length ? off + lim : null,
        ...(r.diagnostics.length ? {complete: false, diagnostics: r.diagnostics.slice(0, lim)} : {})};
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
  //   attach(host)   its clients of WaffleFollow     state() → the last result, for the checks that read it (packages/cross-checks/checks-cross.js)
  //   domain, check(context, board)   its run in Check Design, when that covers the domain and a document it reads: once,
  //                  or for an engine that runs per document on each board, in the engines' order
  //   covers(doc, check)   whether its last run settles a check on a document (default: it published there)
  //   status()       "Checking…", or what failed (fault), else null; or statusInfo(), the same with its kind (saying)
  //   loading()      on its way
  //   follows(doc)   whether its live check reads this document once it is open: until then the status says that its count lacks it
  //   left(doc)      the names of the checks that its live check leaves out of this document and Check Design has not run
  //   unchecked()    {text, busy} of what its findings leave out for now or for good, else null
  //   note()         a line for the user beside its findings, else null
  //   navigable(doc id)    the findings F8 steps through on a document of a kind it reads
  //   go(host, finding)    goes to a finding, camera and all; open(raw): opens it once the camera is there
  //   text(raw, unit)      a finding's line with its values in the user's unit; undefined until its module is loaded
  //   preferences(container, api, prefs), preference(key)   its rows on the Design checks page; one of its keys changed
  const engines = new Map();
  function engine(spec) {
    engines.set(spec.id, spec);
    if (attachedTo) { spec.attach?.(attachedTo); notify(); }
  }
  // of: an engine's id or a domain, else all of them. A failed live check of no domain counts for both.
  const CHECKING = "Checking…", among = of => [...engines.values()].filter(e => !of || e.id === of || e.domain === of);
  // What engines say of their checks: {kind: "checking", "unchecked" (nobody asked yet), "failed" or "unavailable", text}.
  // The engine of assemblies loads with the first product that is read: until then this speaks for it.
  function saying(of) {
    const said = among(of).map(e => {
      const text = e.statusInfo ? null : e.status?.();
      return e.statusInfo ? e.statusInfo() : text ? {kind: text === CHECKING ? "checking" : "unavailable", text} : null;
    }).filter(Boolean);
    if ((!of || of === "assembly") && !engines.has("assembly") && !layers.has("project|assembly") && hasAssemblyRows(attachedTo?.project?.()))
      said.push({kind: "unchecked", text: t("checks.status.assembly_not_checked")});
    return said;
  }
  function statusInfo(of) { return saying(of).find(s => s.kind === "checking") || faultInfo(of); }
  const status = of => statusInfo(of)?.text || null, fault = of => faultInfo(of)?.text || null;
  // What failed, for as long as WaffleFollow holds the failure: while it is checked again too. Then what nobody has checked.
  function faultInfo(of) {
    const both = of === "schematic" || of === "layout", h = attachedTo, said = saying(of), failed = said.find(s => s.kind === "failed" || s.kind === "unavailable");
    if (failed) return failed;
    for (const [id, name] of names) {
      const domain = engines.get(id)?.domain;
      if (of && id !== of && !(both && (domain || of) === of)) continue;
      const error = WaffleFollow.fault(id, h?.project?.()) || WaffleFollow.fault(id, h?.doc?.());
      if (error) return {kind: "unavailable", text: t(error.kept ?? sources().some(l => l.source === id && l.count) ? "checks.status.old" : "checks.status.failed", {check: name(error)})};
    }
    return said.find(s => s.kind === "unchecked") || null;
  }
  // The hooks of a live check's client of WaffleFollow by which a failed pass shows. What it found before stays listed,
  // and fault() says that it is out of date until a pass ends well. name(error); error.kept: whether findings of what
  // failed are listed, when they are not all of the check's.
  const names = new Map(), told = new Map();
  function live(id, name) {
    names.set(id, name);
    return {
      failed(doc, {message}) { if (told.get(id) !== message) attachedTo?.info?.(message); told.set(id, message); notify(); },
      done() { if (told.delete(id)) notify(); },
      moved() { if (told.has(id)) notify(); } // (it may have been cancelled)
    };
  }
  const firstOf = (of, ask) => { for (const e of among(of)) { const said = ask(e); if (said) return said; } return null; };
  const unchecked = of => firstOf(of, e => e.unchecked?.()), note = of => firstOf(of, e => e.note?.());
  // (An edit takes the findings of a document out of view with it, and it is as one that was not open yet.)
  const answered = (d, m) => !!m && (!m.pending || !!m.unavailable || !!attachedTo?.panes?.().some(pane => pane.docId === d.id));
  const unopened = project => (project?.documents || []).filter(d => d.items?.length && [...engines.values()].some(e => e.follows?.(d) && !answered(d, meta(d.id, e.id))));
  const left = project => (project?.documents || []).map(doc => ({doc, checks: [...engines.values()].flatMap(e => e.left?.(doc) || [])})).filter(row => row.checks.length);
  const formatter = source => engines.get(source)?.text || null, formatters = () => [...engines.keys()].filter(formatter).join();
  let attachedTo = null;
  // The store holds the findings of the project shown: another's go with it, and an edit's frame drops those of
  // documents that are gone.
  function followProject(h) {
    let project = h.project?.();
    const changed = () => {
      const was = project;
      project = h.project?.();
      if (project === was) return false;
      clear(); told.clear();
      lastProblems = null; projected = {revision:-1, docs:new Map()};
      return true;
    };
    h.on?.("change", changed); // (at once: a check of the new project may answer before its frame)
    h.on?.("change", pruneLayers, {frame: true});
    h.on?.("document", () => { changed(); pruneLayers(); });
    h.on?.("replace", () => { if (changed()) G.WaffleProblemMarks?.release(); });
  }
  function attach(h) {
    if (!h || attachedTo === h) return;
    attachedTo = h;
    followProject(h);
    for (const e of engines.values()) e.attach?.(h);
    G.WaffleSchMarkers?.attach?.(h);
    h.registerAction?.("check-design", () => checkDesign(h));
    h.registerAction?.("show-problems", () => G.WaffleMessages?.open(h.messageContext?.(), {view:"problems", domain:null, fab:false, waived:false}));
    if (typeof document !== "undefined") {
      const line = document.getElementById("status-problems");
      if (line) {
        const dot = line.querySelector?.(".status-problems-dot");
        const textNode = line.querySelector?.(".status-problems-label") || line;
        const STATES = {error: "bad", warning: "warning", hint: "hint"}, TONES = {ok: "success", checking: "info"};
        const paint = () => {
          const problems = listed(h.project?.()), {total, worst} = problems;
          const said = statusInfo(), failed = fault(), checking = said?.kind === "checking" || [...engines.values()].some(e => e.loading?.());
          // What an engine has not looked at matters most when there is nothing else to tell.
          const rawNote = !checking && !failed && unchecked(), note = !total && rawNote;
          const busy = checking || !!rawNote?.busy || !failed && !total && WaffleFollow.pending("insights", h.doc?.());
          const rest = busy || rawNote || failed ? [] : problems.unopened, more = rest.length === 1 ? "checks.status.unopened_one" : "checks.status.unopened_other";
          const shown = rawNote && worst !== "error" ? "warning" : worst || rest.length && "hint" || null; // a check that is not complete weighs more than a hint
          const state = busy ? "checking" : failed ? "unavailable" : STATES[shown] || "ok";
          const count = busy ? said?.text ?? CHECKING : note ? t("checks.status.partly") : total === 1 ? t("checks.status.one") : t("checks.status.many", {count:total});
          // A failure stands beside the count, never in its place. What nobody has checked yet has no count of none.
          const label = rest.length ? t(more, {total:count, name:rest[0].name, count:rest.length}) : !failed ? count : !busy && !total && said.kind === "unchecked" ? failed : count + " · " + failed;
          const summary = [rawNote && !busy && total ? label + " · " + rawNote.text : label, rest.length && unopenedText(rest), !busy && leftText(problems.left)].filter(Boolean).join(". ");
          if (line.dataset.state !== state) {
            line.dataset.state = state;
            line.setAttribute("aria-busy", String(busy));
            if (dot) {
              const tone = TONES[state] || state !== "unavailable" && F.SEVERITY[shown].tone;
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
    }
    if (typeof document !== "undefined" && !registerPrefs()) G.WaffleLazy?.need?.("WafflePrefs")?.then?.(registerPrefs, e => h.info?.(e.message));
  }

  return Object.freeze({shadowed, publish, clear, brief, violations, problemReport, listed, reviewText, unopenedText, leftText, meta, sources, on, revision: () => revision, shadowVersion: () => (shadows(), shadow.version),
    attach, engine, live, changed: notify, status, statusInfo, unchecked, note, hasAssemblyRows, fault, formatter, formatters, state: id => engines.get(id)?.state?.() || null, t, focus, focusWaiver, inspect, navigable, checkDesign, docVersion, headless});
})();
globalThis.WaffleNavCommon?.ready?.(h => globalThis.WaffleChecks.attach(h));
