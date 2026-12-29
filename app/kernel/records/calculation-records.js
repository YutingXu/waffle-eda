"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Canonical calculation block records & evaluation projection (app/kernel/records/calculation-records.js).
globalThis.WaffleCalculationRecords = (() => {
  const Host = globalThis.WaffleKernelHost, plain = Host.isPlain, projects = new WeakMap();
  const text = (s, max) => typeof s === "string" && s.length <= max, id = s => text(s, 512) && s.length > 0;
  const isBlock = i => !!i && (i.kind === "calculation" || i.kind === "textframe" && Object.hasOwn(i, "calculation"));
  const metaKeys = ["languageVersion", "bindings", "assertions", "primaryAssertionId", "name", "displayUnit", "functions", "tolerance"];
  const LABELS = {pass: "Pass", fail: "Fail", "may-violate": "May violate", disabled: "Disabled", pending: "Pending"};
  const metadata = rec => { const out = {languageVersion: 1, bindings: [], assertions: []}; for (const k of metaKeys) if (rec[k] !== undefined) out[k] = rec[k]; return out; };
  function read(i) {
    if (!isBlock(i)) return null;
    if (i.kind === "calculation") return i;
    const rec = {kind: "calculation", id: i.id, x: i.x, y: i.y, source: i.text, ...metadata(i.calculation || {})};
    if (rec.primaryAssertionId && Array.isArray(rec.assertions)) rec.assertions = [{id: rec.primaryAssertionId, source: rec.source, bindings: rec.bindings}, ...rec.assertions];
    return rec;
  }
  const references = item => { const r = read(item);
    return !r || r.languageVersion !== 1 ? [] : [{source: r.source, bindings: r.bindings || [], field: "calculation"}, ...(r.assertions || []).filter(c => c.id !== r.primaryAssertionId).map(c => ({source: c.source, bindings: c.bindings || [], field: "assertion"}))]; };
  function backing(rec, style = {}) {
    const m = metadata(rec);
    if (rec.primaryAssertionId) m.assertions = m.assertions.filter(a => a.id !== rec.primaryAssertionId);
    if (/^\s*assert\b/u.test(rec.source)) m.primaryAssertionId ||= globalThis.Waffle.id(); else delete m.primaryAssertionId;
    return {...style, kind: "textframe", id: rec.id, x: rec.x, y: rec.y, w: style.w ?? 58, h: style.h ?? (16 + 5 * (rec.assertions?.length || 0)), text: rec.source, calculation: m};
  }
  function validBindings(list, src) {
    const ids = new Set();
    return Array.isArray(list) && list.length <= 2048 && list.every(b => {
      if (!plain(b) || !id(b.id) || ids.has(b.id) || !text(b.name, 512) || !Array.isArray(b.span) || b.span.length !== 2 || !b.span.every(Number.isSafeInteger)) return false;
      const [s, e] = b.span; ids.add(b.id); return s >= 0 && e > s && e <= src.length && (b.target == null || plain(b.target));
    });
  }
  function valid(i, lenient = false) {
    if (!isBlock(i) || i.kind === "textframe" && (!plain(i.calculation) || i.role != null || i.math || ["widget", "richText", "sticky", "callout", "reviewChecklist", "ink", "sketch"].some(k => i[k] != null))) return false;
    const m = i.kind === "textframe" ? i.calculation : metadata(i), r = read(i);
    if (lenient && m.languageVersion > 1) return true;
    if (m.languageVersion !== 1 || !text(r.source, 16384) || !r.source.trim() || !validBindings(m.bindings || [], r.source) || m.name != null && !text(m.name, 256) || m.displayUnit != null && !text(m.displayUnit, 128) || !lenient && Object.keys(m).some(k => !metaKeys.includes(k))) return false;
    if (m.functions != null && (!plain(m.functions) || Object.keys(m.functions).length > 256 || !Object.entries(m.functions).every(([k, v]) => id(k) && id(v)))) return false;
    if (m.primaryAssertionId != null && (!id(m.primaryAssertionId) || !/^\s*assert\b/u.test(r.source))) return false;
    const seen = new Set(m.primaryAssertionId ? [m.primaryAssertionId] : []);
    return Array.isArray(m.assertions || []) && (m.assertions || []).length <= 256 && (m.assertions || []).every(c => plain(c) && id(c.id) && !seen.has(c.id) && text(c.source, 16384) && !!c.source.trim() && validBindings(c.bindings || [], c.source) && (seen.add(c.id), true));
  }
  function summary(rec, ev) {
    const res = ev?.result, assertions = ev?.assertions || [];
    const states = (rec.assertions || []).map(c => { const ch = assertions.find(a => a.id === c.id), out = ch?.result, status = ch?.status || out?.assertion?.status || (ch?.enabled === false ? "disabled" : "incomplete"); return {id: c.id, source: c.source, status, label: LABELS[status] || "Incomplete", warnings: out?.warnings || [], diagnostic: out?.diagnostic}; });
    return {source: rec.source, value: res?.ok ? res.display : res?.diagnostic?.message || "Loading input", warnings: res?.warnings || [], states};
  }
  const exportText = (rec, ev) => { const s = summary(rec, ev);
    return [s.source + "  =  " + s.value, ...s.warnings, ...s.states.flatMap(a => [a.label + " · " + a.source, ...a.warnings, ...(a.diagnostic ? [a.diagnostic.message] : [])])].join("\n"); };
  function indexEvaluations(snap, instanceId) {
    const grouped = new Map(), idx = new Map();
    for (const r of snap?.records || []) if (instanceId == null || r.instanceId === instanceId || r.instanceId == null && instanceId === r.documentId) (grouped.get(r.blockId) || grouped.set(r.blockId, []).get(r.blockId)).push(r);
    for (const [bid, g] of grouped) idx.set(bid, g.length === 1 ? g[0] : {blockId: bid, instances: g, result: {ok: false, diagnostic: {code: "instance", message: "Choose a sheet instance."}}});
    return idx;
  }
  const evalSnap = (p, o) => Host.get("calculationEvaluator")?.evaluateSnapshot?.(p, o);
  const frozen = (p, doc, rev, inst) => (doc?.items?.some(isBlock) ? indexEvaluations(evalSnap(p, {documentId: doc.id, revision: rev, instanceId: inst}), inst) : new Map());
  const frozenProject = (p, rev, inst) => (p?.documents?.some(d => d.kind === "schematic" && d.items?.some(isBlock)) ? indexEvaluations(evalSnap(p, {revision: rev, instanceId: inst}), inst) : new Map());
  const scopeKey = (docId, inst) => JSON.stringify([docId, inst ?? null]);
  function forOutput(project, revision, cache = new Map()) {
    const refs = new Map();
    return {
      sheet: (doc, inst) => { const k = scopeKey(doc.id, inst); return cache.has(k) ? cache.get(k) : cache.set(k, frozen(project, doc, revision, inst)).get(k); },
      lookup({documentId, blockId, instanceId}) {
        let rec = cache.get(scopeKey(documentId, instanceId))?.get(blockId) ?? cache.get(scopeKey(documentId))?.get(blockId);
        if (!rec) { const k = JSON.stringify([documentId, blockId]);
          if (!refs.has(k)) refs.set(k, indexEvaluations(evalSnap(project, {documentId, blockId, revision})).get(blockId));
          rec = refs.get(k); }
        return !rec || instanceId == null ? rec : (rec.instances || [rec]).find(r => (r.instanceId ?? r.documentId) === instanceId) || null;
      }
    };
  }
  function staticOutput(rec, ev, format) {
    ev ||= {result: {ok: false, diagnostic: {code: "unavailable", message: "Calculation unavailable"}}};
    const status = ev?.result?.ok ? "static" : "incomplete", detail = status === "incomplete" ? "; " + (ev?.result?.diagnostic?.message || "calculation unavailable") : "";
    return {text: exportText(rec, ev), fidelity: {blockId: rec.id, format, conversion: "static text", status, loss: ["live binding", ...(rec.assertions?.length ? ["live assertion"] : [])]},
      message: "Calculation " + rec.id + " exported as static text to " + format + "; live bindings lost" + detail + "."};
  }
  const projectToken = p => (projects.has(p) || projects.set(p, globalThis.Waffle.id()), projects.get(p));
  function copyBindings(item, ids, from, to, crossProject) {
    const fields = globalThis.WaffleNoteFields, docIds = new Map(from ? [[from, to]] : []), newId = () => globalThis.Waffle.id();
    const remap = b => {
      const t = b.target; if (!t) return {...b, id: newId()};
      if (!fields?.remap) throw Error("Load the calculation field resolver before copying bound inputs.");
      return {...b, id: newId(), target: fields.remap(t, {docIds: t.itemId && ids.has(t.itemId) ? docIds : new Map(), itemIds: ids, signalIds: new Map(), instanceIds: new Map()}, crossProject)};
    };
    item.calculation.bindings = (item.calculation.bindings || []).map(remap);
    if (item.calculation.primaryAssertionId) item.calculation.primaryAssertionId = newId();
    item.calculation.assertions = (item.calculation.assertions || []).map(c => ({...c, id: newId(), bindings: (c.bindings || []).map(remap)}));
  }
  function moveBindings(project, from, to, moved, instances = new Map()) {
    const ids = new Set(Array.from(moved, x => (typeof x === "string" ? x : x.id))), touched = [];
    for (const doc of project.documents) for (const item of doc.items) if (isBlock(item)) {
      const m = item.kind === "textframe" ? item.calculation : item; let changed = false;
      for (const src of [m, ...(m.assertions || [])]) for (const b of src.bindings || []) { const next = globalThis.WaffleNoteFields.rebaseTarget(b.target, from, to, ids, instances);
        if (next) { Object.assign(b.target, next); changed = true; } }
      if (changed) touched.push({doc, items: [item]});
    }
    return touched;
  }
  const evalVal = r => (!r?.ok ? r?.diagnostic || {code: "unavailable", message: "Calculation unavailable"} : {value: r.value, dimensions: r.dimensions, unit: r.unit, display: r.display, worst: r.worst, rss: r.rss, warnings: r.warnings, assertion: r.assertion?.status});
  const evaluatedValue = row => (row?.instances ? row.instances.map(r => ({instanceId: r.instanceId, value: evaluatedValue(r)})) : {value: evalVal(row?.result), assertions: (row?.assertions || []).map(a => ({id: a.id, value: evalVal(a.result), enabled: a.enabled}))});
  function compareSides(beforeItem, beforeEval, afterItem, afterEval) {
    const a = read(beforeItem), b = read(afterItem), same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    if (!a || !b) return [];
    const fields = ["source", ...metaKeys].filter(k => !same(a[k], b[k])), before = evaluatedValue(beforeEval), after = evaluatedValue(afterEval);
    return fields.length ? [{kind: "formula", text: "Calculation formula changed", before: {source: a.source, assertions: a.assertions, result: before}, after: {source: b.source, assertions: b.assertions, result: after}, fields}]
      : !same(before, after) ? [{kind: "result", text: "Calculation result changed with its inputs", before, after, fields: ["result"]}] : [];
  }
  const descriptor = {matches: isBlock, moveBindings, prepare: (p, ctx) => ({evaluations: frozenProject(p, ctx.revision, ctx.instanceId)}),
    describe(p, d, i, ctx) { const rec = read(i), ev = (ctx.evaluations || frozen(p, d, ctx.revision, ctx.instanceId)).get(i.id);
      return {label: rec.name || "Calculation", text: exportText(rec, ev), fields: rec.bindings, evaluation: ev, source: rec.source}; },
    compare: (a, ad, b, bd) => compareSides(a, ad?.evaluation, b, bd?.evaluation)};
  globalThis.WaffleNotebook?.register("calculation", descriptor);
  return Object.freeze({isBlock, read, references, backing, valid, summary, exportText, indexEvaluations, frozen, scopeKey, forOutput, frozenProject, staticOutput, projectToken, copyBindings, moveBindings, compareSides, descriptor});
})();
