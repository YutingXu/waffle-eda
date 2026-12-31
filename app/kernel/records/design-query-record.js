"use strict";
// Native query scope & saved query records (app/kernel/records/design-query-record.js).
if (!globalThis.WaffleLayers && typeof require === "function") require("../model/layers.js");
globalThis.WaffleDesignQueryRecord = (() => {
  const languageVersion = 1;
  const sourceLimit = 2000;
  const labels = Object.freeze({
    net: "where net.name =", component: "where component.designator =", netclass: "in class",
    componentclass: "in component class", diffpair: "in pair", diffpairclass: "in pair class",
    layer: "on layer", signal: "in signal", tag: "in tag", xsignal: "in xsignal", xsignalclass: "in xsignal class"
  });
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 512;
  const targetIds = new Set(["projectId","docId","itemId","signalId","entityId","pinId","definitionId","instanceId","parameterId","field","kind"]);
  const requiredIds = {project:[], sheet:["docId"], item:["docId","itemId"], signal:["signalId"],
    entity:["entityId"], terminal:["docId","itemId","pinId"]};
  function validTarget(target, allowUnknown) {
    if (!plain(target) || !own(requiredIds, target.scope)) return false;
    for (const [key,value] of Object.entries(target)) {
      if (key === "scope") continue;
      if (targetIds.has(key)) { if (!identifier(value)) return false; }
      else if (key === "detached" || key === "needsRebind") { if (typeof value !== "boolean") return false; }
      else if (!allowUnknown) return false;
    }
    return requiredIds[target.scope].every(key => identifier(target[key]));
  }
  function retiredToken(source) {
    const words = source.replace(/"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)/gs, " ");
    return /\blegacy\s*\.|\bwaffle-filter\s*\/\s*1\b/i.test(words);
  }
  function valid(record, {allowUnknown = false} = {}) {
    if (!plain(record) || record.languageVersion !== languageVersion || typeof record.source !== "string" ||
        !record.source.trim() || record.source.length > sourceLimit || retiredToken(record.source)) return false;
    if (!allowUnknown && Object.keys(record).some(key => !["source", "languageVersion", "bindings"].includes(key))) return false;
    if (!own(record, "bindings")) return true;
    if (!Array.isArray(record.bindings) || record.bindings.length > 600) return false;
    const occurrences = new Set();
    const spans = new Set();
    return record.bindings.every(binding => {
      if (!plain(binding) || !identifier(binding.id) || occurrences.has(binding.id) || !identifier(binding.name) ||
          !Array.isArray(binding.span) || binding.span.length !== 2 || !binding.span.every(Number.isSafeInteger)) return false;
      if (!allowUnknown && Object.keys(binding).some(key => !["id","name","span","target"].includes(key))) return false;
      const [start, end] = binding.span;
      if (start < 0 || end <= start || end > record.source.length || spans.has(start + "/" + end)) return false;
      occurrences.add(binding.id);
      spans.add(start + "/" + end);
      return binding.target == null || validTarget(binding.target, allowUnknown);
    });
  }
  function create(source, bindings) {
    const record = {languageVersion, source};
    if (bindings !== undefined && (!Array.isArray(bindings) || bindings.length)) record.bindings = bindings;
    if (!valid(record)) throw new RangeError("Invalid native query scope.");
    if (record.bindings) record.bindings = JSON.parse(JSON.stringify(record.bindings));
    return record;
  }
  const copy = record => JSON.parse(JSON.stringify(record));
  const quote = value => '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  const savedLimit = 128, id = identifier;
  const selector = (kind, value) => { if (kind === "all") return create("object"); if (!own(labels, kind) || !id(value)) throw new RangeError("Unknown or incomplete rule selector."); return create("object " + labels[kind] + " " + quote(value)); };
  const fromSelector = v => (v ? selector(v.kind, v.value) : selector("all"));
  const isAll = s => valid(s) && !s.bindings?.length && /^\s*object\s*$/i.test(s.source);
  const isFuture = s => plain(s) && Number.isSafeInteger(s.languageVersion) && s.languageVersion > languageVersion && typeof s.source === "string" && !!s.source.trim() && !own(s, "kind") && !own(s, "sourceDialect") && !retiredToken(s.source);
  const savedId = v => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
  function validSaved(rec, {allowUnknown = false} = {}) {
    const ok = (val, ks) => Object.keys(val).every(k => ks.includes(k) || allowUnknown);
    if (!plain(rec) || !savedId(rec.id) || !id(rec.name) || !rec.name.trim() || /[\u0000-\u001f\ud800-\udfff]/u.test(rec.name) || !plain(rec.scope) || !ok(rec, ["id", "name", "query", "scope", "columns"]) || !ok(rec.scope, ["documentId", "instanceId"])) return false;
    if (own(rec.scope, "documentId") && !id(rec.scope.documentId) || own(rec.scope, "instanceId") && (!rec.scope.documentId || !id(rec.scope.instanceId))) return false;
    if (own(rec, "columns") && (!Array.isArray(rec.columns) || rec.columns.length > 48 || !rec.columns.every(id) || new Set(rec.columns).size !== rec.columns.length)) return false;
    return valid(rec.query, {allowUnknown}) || allowUnknown && isFuture(rec.query);
  }
  function references(rec, projectId) {
    const q = rec?.query ?? rec, source = rec?.query && {objectId: rec.id, kind: "savedQuery"}, refs = [];
    for (const b of valid(q, {allowUnknown: true}) ? q.bindings ?? [] : []) {
      const t = b.target; if (!t) continue;
      const objectId = t.itemId ?? t.signalId ?? t.entityId ?? t.definitionId ?? t.docId ?? t.projectId ?? (t.scope === "project" ? projectId : undefined);
      if (objectId) refs.push({...(source && {source}), target: {projectId: t.projectId ?? projectId, objectId, ...(t.docId ? {documentId: t.docId} : {}), ...(t.instanceId ? {instanceId: t.instanceId} : {}), ...(t.field ? {field: t.field} : {})}, bindingId: b.id});
    }
    const {documentId, instanceId} = source ? rec.scope ?? {} : {};
    if (documentId) refs.push({source, target: {projectId, objectId: documentId, documentId, ...(instanceId ? {instanceId} : {})}});
    return refs;
  }
  function layerNames(scope) {
    const names = [], text = typeof scope?.source === "string" ? scope.source : "";
    for (const [, layer, ...name] of text.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(\bon\s+layer|\blayer(?:\.name)?\s*(?:=|!=|<>|like\b))\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s()"',;]+))/gis)) if (layer) names.push(name.find(n => n !== undefined));
    return names;
  }
  function toSelector(scope) {
    if (!valid(scope) || scope.bindings?.length) return null;
    if (isAll(scope)) return {kind: "all"};
    const text = scope.source.trim();
    for (const [kind, label] of Object.entries(labels)) {
      const p = "object " + label + " "; if (text.slice(0, p.length).toLowerCase() !== p) continue;
      const q = text.slice(p.length); if (!/^"(?:[^"\\]|\\["\\])*"$/su.test(q)) continue;
      const val = q.slice(1, -1).replace(/\\(["\\])/g, "$1"); if (id(val)) return {kind, value: kind === "layer" ? globalThis.WaffleLayers.keyed(val) : val};
    }
    return null;
  }
  const ercUsesBoardScopes = p => !!p?.rules?.list?.some(({type, enabled, scope}) => /^erc[A-Z]/.test(type) && enabled !== false && !!scope && (k => !k || k === "query" || k === "netclass" || k === "componentclass")(scope.kind ?? toSelector(scope)?.kind));
  return Object.freeze({languageVersion, sourceLimit, create, valid, copy, quote, selector, fromSelector, toSelector, layerNames, isAll, isFuture, ercUsesBoardScopes, savedLimit, savedId, validSaved, references});
})();
