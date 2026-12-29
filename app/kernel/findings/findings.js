"use strict";
// Unified findings registry, merge, and runner (app/kernel/findings/findings.js): no UI, no engine names.
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
globalThis.WaffleFindings = (() => {
  const TIERS = Object.freeze(["fatal", "error", "warning", "hint"]), RANK = Object.freeze({fatal: 0, error: 1, warning: 2, hint: 3});
  // How a severity is told, the same on every surface that shows one: its word, the word for several, the tone of the
  // library part or token that colours it, its symbol, and its colour on the board's canvas (dark in every theme).
  const SEVERITY = Object.freeze({
    fatal: Object.freeze({word: "Fatal error", many: "fatal errors", tone: "danger", symbol: "octagon", canvas: "#ff5a52"}),
    error: Object.freeze({word: "Error", many: "errors", tone: "danger", symbol: "cross", canvas: "#ff5a52"}),
    warning: Object.freeze({word: "Warning", many: "warnings", tone: "warning", symbol: "triangle", canvas: "#ffb22e"}),
    hint: Object.freeze({word: "Hint", many: "hints", tone: "insight", symbol: "diamond", canvas: "#b7a2ff"})
  });
  const DOMAIN_OF = Object.freeze({schematic: "schematic", pcb: "layout"}), DOMAINS = new Set(["schematic", "layout", "assembly"]), EMPTY = Object.freeze([]);
  const OPT_FIELDS = ["ruleId", "ruleName", "ruleSet", "origin", "subject", "measure", "hint", "detail", "waiver", "places", "meaning", "final", "carried", "owner"];
  const hash = s => { const [a, b] = WaffleGeometry.fnvDjb2(s); return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0"); };
  const keyRaw = (check, rule, idStr, sig = "") => check + ":" + hash(String(rule ?? "") + "|" + idStr + "|" + String(sig ?? ""));
  const pairIds = (a, b) => { const sa = typeof a === "string" ? a : "", sb = typeof b === "string" ? b : ""; return !sa ? sb : !sb || sa === sb ? sa : sa < sb ? sa + "," + sb : sb + "," + sa; };
  const idsJoin = list => !list?.length ? "" : list.length === 1 ? (typeof list[0] === "string" ? list[0] : "") : list.length === 2 ? pairIds(list[0], list[1]) : [...new Set(list.filter(x => typeof x === "string" && x))].sort().join(",");
  const keyOf = (check, rule, ids, sig = "") => keyRaw(check, rule, idsJoin(ids), sig);
  const padKeys = (check, rule, idStr, s) => [...(s.padFallback ? [keyRaw(check, rule, idStr, s.padFallback)] : []), keyRaw(check, rule, idStr)];
  const r3 = v => Math.round(v * 1000) / 1000 + 0, point = p => (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [r3(p[0]), r3(p[1])] : null);
  const hidden = (o, k, value) => Object.defineProperty(o, k, {value, enumerable: false});
  function make(fields, raw) {
    const v = {key: fields.key, check: fields.check, source: fields.source, severity: fields.severity, domain: fields.domain, doc: fields.doc ?? null, objects: fields.objects || [], at: fields.at || [], text: globalThis.Waffle.units.sentence(fields.text)};
    for (const k of OPT_FIELDS) if (fields[k] != null && fields[k] !== "") v[k] = fields[k];
    if (fields.keys?.length) hidden(v, "keys", fields.keys);
    if (Array.isArray(fields.text)) hidden(v, "said", fields.text);
    hidden(v, "raw", raw); return v;
  }
  const text = (v, unit) => (v.said ? globalThis.Waffle.units.sentence(v.said, unit) : v.text);
  const ENGINES = new Map(), CHECKS = new Map(), MERGES = new Map(), INTO = new Map(), ID = /^(?:schematic|layout|cross|assembly)\.[A-Za-z][\w.-]{0,60}$/;
  let ordered = [];
  const own = (engine, spec) => { CHECKS.set(spec.id, Object.freeze({...spec, source: engine.id})); if (spec.into) { INTO.set(spec.id, spec.into); MERGES.set(spec.into, [...(MERGES.get(spec.into) || []), spec.id]); } };
  function provide(spec) {
    if (!spec?.id || typeof spec.finding !== "function") throw Error("A check engine needs an id and finding().");
    if (ENGINES.has(spec.id)) throw Error("Two check engines are called " + spec.id + ".");
    const engine = Object.freeze({order: 0, reads: EMPTY, per: "document", ...spec}), list = (typeof engine.checks === "function" ? engine.checks() : engine.checks) || [], ids = new Set();
    const byReads = engine.reads?.length && engine.reads.every(k => Object.hasOwn(DOMAIN_OF, k)) && ["document", "project"].includes(engine.per);
    const byApplies = engine.per === "project" && typeof engine.applies === "function" && Array.isArray(engine.domains) && engine.domains.length > 0 && engine.domains.every(d => DOMAINS.has(d)) &&
      (!engine.reads?.length || engine.reads.every(k => Object.hasOwn(DOMAIN_OF, k)));
    if (engine.run && !(byReads || byApplies))
      throw Error("The check engine " + engine.id + " needs the kinds of document it reads (schematic, pcb), and per document or project.");
    for (const c of list) {
      if (!ID.test(c?.id || "")) throw Error("A check needs a namespaced id (schematic.*, layout.*, cross.* or assembly.*).");
      if (CHECKS.has(c.id) || ids.has(c.id)) throw Error("Two engines report the check " + c.id + ": " + (CHECKS.get(c.id)?.source || engine.id) + " and " + engine.id + ".");
      ids.add(c.id);
    }
    for (const c of list) own(engine, c);
    ENGINES.set(engine.id, engine); ordered = [...ENGINES.values()].sort((a, b) => a.order - b.order); return engine;
  }
  const late = id => { for (const e of ordered) if (e.grows && (id === undefined || e.grows.test(id))) for (const c of e.checks()) if (!CHECKS.has(c.id) && ID.test(c.id)) own(e, c); };
  const check = id => CHECKS.get(id) || (late(id), CHECKS.get(id)) || null;
  const checks = f => (late(), [...CHECKS.values()]).filter(e => !f?.source || e.source === f.source);
  function engineOf(id) {
    const known = check(id); if (known) return known.source;
    for (let ns = id; ns.includes(".");) { ns = ns.slice(0, ns.lastIndexOf(".")); const e = ordered.find(e => checks({source: e.id}).some(c => c.id === ns || c.id.startsWith(ns + "."))); if (e) return e.id; }
    return null;
  }
  const title = id => { const e = check(id), rest = id.slice(id.indexOf(".") + 1); return !e ? id : e.title || ENGINES.get(e.source).title?.(rest) || rest; };
  const mergedId = id => INTO.get(id) || id, mergesOf = id => MERGES.get(id);
  const takes = (ids, id, alias) => !ids?.length || ids.some(c => c === id || c === alias || mergedId(c) === id || id.startsWith(c + "."));
  const mayTake = (ids, prefix) => !ids?.length || ids.some(c => c.startsWith(prefix) || prefix.startsWith(c.split(".").slice(0, 2).join(".")) || mergedId(c).startsWith(prefix));
  const placeOf = v => { const p = v.at[0]?.point; return p ? Math.round(p[0] * 100) + "," + Math.round(p[1] * 100) : ""; };
  const placeId = o => (o.path ? o.path + "\u0002" + o.id : o.id);
  const mergeGroups = new WeakMap(), mergedViews = new WeakMap();
  function groupKeyOf(v, check) {
    let k = mergeGroups.get(v); if (k !== undefined) return k;
    const objs = v.objects, n = objs.length;
    let ids;
    if (n === 0) ids = v.key;
    else if (n === 1) ids = placeId(objs[0]);
    else if (n === 2) { const a = placeId(objs[0]), b = placeId(objs[1]); ids = a <= b ? a + "," + b : b + "," + a; }
    else ids = objs.map(placeId).sort().join(",");
    const spot = CHECKS.get(check)?.spot;
    mergeGroups.set(v, k = check + "\u0001" + (v.doc ?? "") + "\u0001" + ids + "\u0001" + (spot ? spot(v) : v.domain === "schematic" ? placeOf(v) : "")); return k;
  }
  const cmpPick = (a, b) => RANK[a.severity] - RANK[b.severity] || ((b.measure?.required ?? -Infinity) - (a.measure?.required ?? -Infinity)) * (a.measure?.limit === "max" ? -1 : 1);
  function rowsOf(g) {
    const pads = new Map();
    for (const v of g) { const p = v.raw?.within || ""; (pads.get(p) || pads.set(p, []).get(p)).push(v); }
    const loose = pads.get(""); if (loose && pads.size > 1) { pads.delete(""); pads.values().next().value.push(...loose); }
    return [...pads.values()].flatMap(r => (new Set(r.map(v => v.source)).size < r.length ? r.map(v => [v]) : [r]));
  }
  function mergedView(v, g) {
    const m = mergedId(v.check), single = g.length === 1, others = single ? EMPTY : g.filter(x => x !== v && x.severity !== "hint");
    if (m === v.check && !others.length) return v;
    const held = mergedViews.get(v); if (held && held.g.length === g.length && held.g.every((x, k) => x === g[k])) return held.out;
    const out = {...v}, keys = single ? (v.keys?.length ? v.keys.filter(k => k !== v.key) : []) : [...new Set(g.flatMap(x => [x.key, ...(x.keys || [])]).filter(k => k !== v.key))];
    hidden(out, "raw", v.raw); hidden(out, "keys", keys); hidden(out, "member", v); hidden(out, "members", g);
    out.check = m; if (v.check !== m) out.alias = v.check; if (others.length) out.merged = others.map(x => x.check);
    const hook = ENGINES.get(v.source)?.merge || others.map(x => ENGINES.get(x.source)?.merge).find(Boolean), note = hook ? hook(out, v, others, {title}) || "" : "";
    if (note) out.text = v.text + note;
    if (v.said) hidden(out, "said", note ? [v.said, note] : v.said);
    mergedViews.set(v, {g, out}); return out;
  }
  function merge(list) {
    const groups = new Map(), out = []; let hasMulti = false;
    for (const v of list) {
      const m = mergedId(v.check); if (!MERGES.has(m)) { out.push(v); continue; }
      const k = groupKeyOf(v, m), slot = groups.get(k);
      if (slot === undefined) { groups.set(k, out.length); out.push(v); }
      else { const cur = out[slot]; if (Array.isArray(cur)) cur.push(v); else { out[slot] = [cur, v]; hasMulti = true; } }
    }
    if (!hasMulti) { for (let i = 0; i < out.length; i++) if (INTO.has(out[i].check)) out[i] = mergedView(out[i], [out[i]]); return out; }
    const res = [];
    for (const x of out) {
      if (!Array.isArray(x)) res.push(INTO.has(x.check) ? mergedView(x, [x]) : x);
      else for (const g of rowsOf(x)) { let best = g[0]; for (const v of g) if (cmpPick(v, best) < 0) best = v; res.push(mergedView(best, g)); }
    }
    return res;
  }
  function run(project, request, env = {}) {
    const ctx = {project, defs: new Map((project.library || []).map(d => [d.id, d])), request, env};
    const out = {list: [], notes: [], diagnostics: [], documents: new Set(), engines: new Set()};
    const one = (engine, target, docs) => {
      try {
        const res = engine.run(ctx, target); if (!res) return;
        out.notes.push(...res.notes || EMPTY); if (!res.raw) return; // {notes} alone says why it did not check
        out.engines.add(engine.id); for (const d of docs) out.documents.add(d);
        for (const raw of res.raw) { const v = engine.finding(raw, engine.per === "document" ? target : null, res); if (v) out.list.push(v); }
        out.diagnostics.push(...res.diagnostics || EMPTY);
        if (res.notChecked?.length) (out.notChecked ||= []).push(...res.notChecked);
      } catch (e) {
        if (!engine.label) throw e;
        const message = (engine.per === "document" ? target.name + ": " : "") + engine.label + ": " + (e?.message ?? String(e));
        out.notes.push(message); out.diagnostics.push({code: "engine-failed", engine: engine.id, message, ...(engine.per === "document" && target?.id ? {document_id: target.id} : {})});
      }
    };
    const docsOf = e => e.reads.filter(k => request.domains.includes(DOMAIN_OF[k])).flatMap(k => request.documents.filter(d => d.kind === k)), turns = ordered.filter(e => e.run);
    for (let i = 0; i < turns.length;) {
      const first = turns[i++], round = [first], docs = docsOf(first);
      if (first.per === "project") {
        if (typeof first.applies === "function" && (!first.domains.some(d => request.domains.includes(d)) || !first.applies(project))) continue;
        one(first, docs, docs); continue;
      }
      while (turns[i]?.per === "document" && turns[i].reads.join() === first.reads.join()) round.push(turns[i++]);
      for (const d of docs) for (const engine of round) one(engine, d, [d]);
    }
    return out;
  }
  return Object.freeze({TIERS, RANK, SEVERITY, hash, keyRaw, keyOf, pairIds, padKeys, point, make, text, provide, engine: id => ENGINES.get(id) || null, engineOf, check, checks, title, takes, mayTake, mergedId, mergesOf, groupKeyOf, rowsOf, placeOf, merge, run});
})();
