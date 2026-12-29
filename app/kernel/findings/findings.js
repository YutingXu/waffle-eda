"use strict";
// WaffleFindings: what a finding is, who may report one, and how those of different engines become one list.
// No UI and no engine by name: a package registers its engine with provide(), and hosts read what it found.
// The live list and Problems are the shell's (shell/problems-diagnostics/checks.js); accepted
// findings are waivers.js, beside this file. docs/design/unified-rules-and-checks.md §2.1, §2.2, §2.5.
//
// A finding, made by its engine's finding() from the engine's own shape (kept as the non-enumerable `raw`):
//   {key, check, source, ruleId?, ruleName?, ruleSet?, origin?, severity: fatal|error|warning|hint,
//    domain: schematic|layout, doc, objects: [{doc, id, role?}], at: [{doc, point}], subject?,
//    measure?: {actual, required, limit: min|max, unit}, text, hint?, waiver?: {id, state}}; text(v, unit) for a reader in mil
//   key = check + ":" + hash(rule name | sorted object ids | meaning signature). Keys are saved in projects
//   (waivers): the same finding must always give the same key. `keys`: others it had before.
//
// A check is {id, source (its engine), title?, netWide? (about whole nets, so live checking reports it apart)} and, when
// it asks the same physical question as another engine's check:
//   into   the check it merges into (its own id stays valid in filters and MCP)
//   spot   on the check merged into: (finding) → which spot of the objects it is about, when they can have several (it
//          also says which hints a reported finding hides; hides: "object": all those on its objects, at any spot)
//
// provide({id, finding, checks, ...}): one engine, taken whole or refused. It registers as its file loads, before the
// first findings are published: a check that merges changes how those already counted are. The file calls it last, so
// one that stops on the way can run again.
//   checks    its checks, or a function that lists them
//   grows     (pattern) the ids that function may add later: it is asked again for one nobody has yet
//   finding   (raw, doc, result) → finding or null; doc: the document or its id, null from an engine that reads them all
//   run       ({project, defs, request, env}, document or documents) → {raw, notes?, diagnostics?, ...}, or null when it did
//             not check, or the request does not ask for it ({notes} alone says why it did not). order (also which of two
//             equal findings a merge keeps), reads (document kinds) and per ("document" | "project") say when run() calls it on what
//   label     names it in the note and diagnostic a failed run leaves; without one its error ends the whole run
//   title     (check id without its domain) → display title
//   merge     (out, finding, others, {title}) → suffix to append to text/said, and any engine-specific fields on out
//   waive     (project, finding, {note, date}) → id, when the engine keeps its own store of accepted findings, which
//             waivers.js must read too (records())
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
  const DOMAIN_OF = Object.freeze({schematic: "schematic", pcb: "layout"}), EMPTY = Object.freeze([]);

  // ---------------------------------------------------------------- one finding
  const hash = s => { const [a, b] = WaffleGeometry.fnvDjb2(s); return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0"); };
  const keyRaw = (check, rule, idStr, sig = "") => check + ":" + hash(String(rule ?? "") + "|" + idStr + "|" + String(sig ?? ""));
  const pairIds = (a, b) => {
    const sa = typeof a === "string" ? a : "", sb = typeof b === "string" ? b : "";
    return !sa ? sb : !sb || sa === sb ? sa : sa < sb ? sa + "," + sb : sb + "," + sa;
  };
  const idsJoin = list => {
    if (!list || !list.length) return "";
    if (list.length === 1) return typeof list[0] === "string" ? list[0] : "";
    if (list.length === 2) return pairIds(list[0], list[1]);
    return [...new Set(list.filter(x => typeof x === "string" && x))].sort().join(",");
  };
  // The identity of a finding: check, rule name, the objects and a meaning signature (no positions).
  const keyOf = (check, rule, ids, sig = "") => keyRaw(check, rule, idsJoin(ids), sig);
  // The keys a finding had before its signature named one pad of the object: a pad's earlier name, then none.
  const padKeys = (check, rule, idStr, subject) => [...(subject.padFallback ? [keyRaw(check, rule, idStr, subject.padFallback)] : []), keyRaw(check, rule, idStr)];
  const r3 = v => Math.round(v * 1000) / 1000 + 0;
  const point = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [r3(p[0]), r3(p[1])] : null;
  const OPT_FIELDS = ["ruleId", "ruleName", "ruleSet", "origin", "subject", "measure", "hint", "detail", "waiver", "places", "meaning", "final", "carried", "owner"];
  function make(fields, raw) {
    const v = {key: fields.key, check: fields.check, source: fields.source, severity: fields.severity, domain: fields.domain, doc: fields.doc ?? null,
      objects: fields.objects || [], at: fields.at || [], text: globalThis.Waffle.units.sentence(fields.text)};
    for (let i = 0; i < OPT_FIELDS.length; i++) { const k = OPT_FIELDS[i], val = fields[k]; if (val != null && val !== "") v[k] = val; }
    // Other keys the same finding had (a waiver made under one of them still finds it).
    if (fields.keys?.length) Object.defineProperty(v, "keys", {value: fields.keys, enumerable: false});
    if (Array.isArray(fields.text)) Object.defineProperty(v, "said", {value: fields.text, enumerable: false});
    Object.defineProperty(v, "raw", {value: raw, enumerable: false});
    return v;
  }
  // A finding's text for a reader in `unit` (made from parts, it is kept in mm: Waffle.units.sentence).
  const text = (v, unit) => v.said ? globalThis.Waffle.units.sentence(v.said, unit) : v.text;

  // ---------------------------------------------------------------- engines and their checks
  const ENGINES = new Map(), CHECKS = new Map(), ID = /^(?:schematic|layout|cross|assembly)\.[A-Za-z][\w.-]{0,60}$/;
  const DOMAINS = new Set(["schematic", "layout", "assembly"]);
  const MERGES = new Map(), INTO = new Map(); // a check → the ids merged into it; one of those → the check
  let ordered = [];
  function own(engine, spec) {
    CHECKS.set(spec.id, Object.freeze({...spec, source: engine.id}));
    if (spec.into) { INTO.set(spec.id, spec.into); MERGES.set(spec.into, [...(MERGES.get(spec.into) || []), spec.id]); }
  }
  function provide(spec) {
    if (!spec?.id || typeof spec.finding !== "function") throw Error("A check engine needs an id and finding().");
    if (ENGINES.has(spec.id)) throw Error("Two check engines are called " + spec.id + ".");
    const engine = Object.freeze({order: 0, reads: EMPTY, per: "document", ...spec}), list = (typeof engine.checks === "function" ? engine.checks() : engine.checks) || [], ids = new Set();
    const byReads = engine.reads?.length && engine.reads.every(kind => Object.hasOwn(DOMAIN_OF, kind)) && ["document", "project"].includes(engine.per);
    const byApplies = engine.per === "project" && typeof engine.applies === "function" && Array.isArray(engine.domains) && engine.domains.length > 0 && engine.domains.every(d => DOMAINS.has(d)) &&
      (!engine.reads?.length || engine.reads.every(kind => Object.hasOwn(DOMAIN_OF, kind)));
    if (engine.run && !(byReads || byApplies))
      throw Error("The check engine " + engine.id + " needs the kinds of document it reads (schematic, pcb), and per document or project.");
    for (const c of list) {
      if (!ID.test(c?.id || "")) throw Error("A check needs a namespaced id (schematic.*, layout.*, cross.* or assembly.*).");
      if (CHECKS.has(c.id) || ids.has(c.id)) throw Error("Two engines report the check " + c.id + ": " + (CHECKS.get(c.id)?.source || engine.id) + " and " + engine.id + ".");
      ids.add(c.id);
    }
    for (const c of list) own(engine, c);
    ENGINES.set(engine.id, engine);
    ordered = [...ENGINES.values()].sort((a, b) => a.order - b.order);
    return engine;
  }
  // The checks an engine learned of after it registered (another module's insight ...).
  function late(id) {
    for (const e of ordered) if (e.grows && (id === undefined || e.grows.test(id))) for (const c of e.checks()) if (!CHECKS.has(c.id) && ID.test(c.id)) own(e, c);
  }
  const check = id => CHECKS.get(id) || (late(id), CHECKS.get(id)) || null;
  const checks = f => (late(), [...CHECKS.values()]).filter(e => !f?.source || e.source === f.source);
  // The engine a check belongs to. For an id no engine has (another version's, or a kind of a check, cross.intent.<what>),
  // the first in order with a check in the nearest namespace; null when none has.
  function engineOf(id) {
    const known = check(id);
    if (known) return known.source;
    for (let ns = id; ns.includes(".");) {
      ns = ns.slice(0, ns.lastIndexOf("."));
      const e = ordered.find(e => checks({source: e.id}).some(c => c.id === ns || c.id.startsWith(ns + ".")));
      if (e) return e.id;
    }
    return null;
  }
  // Display title of a check: the engine's own when it is loaded.
  function title(id) {
    const e = check(id), rest = id.slice(id.indexOf(".") + 1);
    return !e ? id : e.title || ENGINES.get(e.source).title?.(rest) || rest;
  }
  const mergedId = id => INTO.get(id) || id;
  // The ids merged into a check; undefined for one that merges with no other.
  const mergesOf = id => MERGES.get(id);
  // Whether a list of check ids takes a check (or its alias): an id, a merged check's old id, or a namespace of ids
  // (layout, layout.fab ...). No list takes every check. mayTake: whether it can take one under a namespace.
  const takes = (ids, id, alias) => !ids?.length || ids.some(c => c === id || c === alias || mergedId(c) === id || id.startsWith(c + "."));
  const mayTake = (ids, prefix) => !ids?.length || ids.some(c => c.startsWith(prefix) || prefix.startsWith(c.split(".").slice(0, 2).join(".")) || mergedId(c).startsWith(prefix));

  // ---------------------------------------------------------------- one finding per physical question (§0.2)
  // The same question answered by several engines is one check (into): per object the strictest finding is
  // kept (error over warning over hint; between a rule and the fab's limit, the larger requirement), its
  // message says which limit applied, and a hint is dropped where a rule or the fab already reports the object.
  const placeId = o => o.path ? o.path + "\u0002" + o.id : o.id;
  function groupOf(v, check) {
    const objs = v.objects, n = objs.length;
    let ids;
    if (n === 0) ids = v.key;
    else if (n === 1) ids = placeId(objs[0]);
    else if (n === 2) { const a = placeId(objs[0]), b = placeId(objs[1]); ids = a <= b ? a + "," + b : b + "," + a; }
    else { const arr = new Array(n); for (let i = 0; i < n; i++) arr[i] = placeId(objs[i]); ids = arr.sort().join(","); }
    const spot = CHECKS.get(check)?.spot;
    return check + "\u0001" + (v.doc ?? "") + "\u0001" + ids + "\u0001" + (spot ? spot(v) : v.domain === "schematic" ? placeOf(v) : "");
  }
  // Where a finding is, to 10 µm: for checks that can report one object at several places.
  function placeOf(v) { const p = v.at[0]?.point; return p ? Math.round(p[0] * 100) + "," + Math.round(p[1] * 100) : ""; }
  // violations → the merged list (others pass through unchanged, in order).
  // A publication keeps the violation objects its check did not replace, so each one's group is worked out once.
  const mergeGroups = new WeakMap();
  function groupKeyOf(v, check) {
    let k = mergeGroups.get(v);
    if (k === undefined) mergeGroups.set(v, k = groupOf(v, check));
    return k;
  }
  function merge(list) {
    const groups = new Map(), out = [];
    let hasMulti = false;
    for (let i = 0; i < list.length; i++) {
      const v = list[i], m = mergedId(v.check);
      if (!MERGES.has(m)) { out.push(v); continue; }
      const k = groupKeyOf(v, m), slot = groups.get(k);
      if (slot === undefined) {
        groups.set(k, out.length);
        out.push(v);
      } else {
        const cur = out[slot];
        if (Array.isArray(cur)) cur.push(v);
        else { out[slot] = [cur, v]; hasMulti = true; }
      }
    }
    if (!hasMulti) {
      for (let i = 0; i < out.length; i++) {
        const v = out[i];
        if (INTO.has(v.check)) out[i] = mergedView(v, [v]);
      }
      return out;
    }
    const res = [];
    for (let i = 0; i < out.length; i++) {
      const x = out[i];
      if (!Array.isArray(x)) {
        res.push(INTO.has(x.check) ? mergedView(x, [x]) : x);
      } else {
        for (const g of rowsOf(x)) {
          let best = g[0];
          for (const v of g) if (cmpPick(v, best) < 0) best = v;
          res.push(mergedView(best, g));
        }
      }
    }
    return res;
  }
  const cmpPick = (a, b) => RANK[a.severity] - RANK[b.severity] ||
    ((b.measure?.required ?? -Infinity) - (a.measure?.required ?? -Infinity)) * (a.measure?.limit === "max" ? -1 : 1);
  // The rows a group makes, each the findings it stands for. Findings of different engines about the same objects merge;
  // two of one engine (two acid traps on one track) are separate findings and stay apart, as are findings at different
  // pads of a part (within, Waffle.about). One that names no pad goes with the first.
  function rowsOf(g) {
    const pads = new Map();
    for (const v of g) { const p = v.raw?.within || "", row = pads.get(p); if (row) row.push(v); else pads.set(p, [v]); }
    const loose = pads.get("");
    if (loose && pads.size > 1) { pads.delete(""); pads.values().next().value.push(...loose); }
    return [...pads.values()].flatMap(row => new Set(row.map(v => v.source)).size < row.length ? row.map(v => [v]) : [row]);
  }
  // The kept finding under the merged check id; which limit bound it, and the others it stands for. The same
  // object while its findings are the same ones (each report merges again; its readers keep their rows).
  const mergedViews = new WeakMap();
  function mergedView(v, g) {
    const m = mergedId(v.check), single = g.length === 1;
    const others = single ? EMPTY : g.filter(x => x !== v && x.severity !== "hint");
    if (m === v.check && !others.length) return v;
    const held = mergedViews.get(v);
    if (held && held.g.length === g.length && held.g.every((x, k) => x === g[k])) return held.out;
    const out = {...v};
    Object.defineProperty(out, "raw", {value: v.raw, enumerable: false});
    let keys;
    if (single) {
      keys = v.keys?.length ? v.keys.filter(k => k !== v.key) : [];
    } else {
      const ks = new Set();
      for (let i = 0; i < g.length; i++) {
        const x = g[i];
        if (x.key !== v.key) ks.add(x.key);
        if (x.keys) for (let j = 0; j < x.keys.length; j++) if (x.keys[j] !== v.key) ks.add(x.keys[j]);
      }
      keys = [...ks];
    }
    // The merged finding answers to every member's key, so a waiver holds whichever engine is stricter.
    Object.defineProperty(out, "keys", {value: keys, enumerable: false});
    Object.defineProperty(out, "member", {value: v, enumerable: false});
    Object.defineProperty(out, "members", {value: g, enumerable: false});
    out.check = m;
    if (v.check !== m) out.alias = v.check;
    if (others.length) out.merged = others.map(x => x.check);
    const hook = ENGINES.get(v.source)?.merge || others.map(x => ENGINES.get(x.source)?.merge).find(Boolean);
    const note = hook ? hook(out, v, others, {title}) || "" : "";
    if (note) out.text = v.text + note;
    if (v.said) Object.defineProperty(out, "said", {value: note ? [v.said, note] : v.said, enumerable: false});
    mergedViews.set(v, {g, out});
    return out;
  }

  // ---------------------------------------------------------------- one run of every engine
  // request: {documents (those to read), whole (they are the whole project), domains, checks?, ...}: the rest is for the
  // engines' run(). env: what the host lends them. Returns the findings unmerged, in the engines' order:
  // neighbours that read the same documents one by one take turns on each, so a document's findings stay together.
  function run(project, request, env = {}) {
    const context = {project, defs: new Map((project.library || []).map(d => [d.id, d])), request, env};
    const out = {list: [], notes: [], diagnostics: [], documents: new Set(), engines: new Set()};
    const one = (engine, target, docs) => {
      try {
        const result = engine.run(context, target);
        if (!result) return;
        out.notes.push(...result.notes || EMPTY);
        if (!result.raw) return;
        out.engines.add(engine.id);
        for (const d of docs) out.documents.add(d);
        for (const raw of result.raw) { const v = engine.finding(raw, engine.per === "document" ? target : null, result); if (v) out.list.push(v); }
        out.diagnostics.push(...result.diagnostics || EMPTY);
        if (result.notChecked?.length) (out.notChecked ||= []).push(...result.notChecked);
      } catch (e) {
        if (!engine.label) throw e;
        const message = (engine.per === "document" ? target.name + ": " : "") + engine.label + ": " + (e?.message ?? String(e));
        out.notes.push(message);
        out.diagnostics.push({code: "engine-failed", engine: engine.id, message, ...(engine.per === "document" && target?.id ? {document_id: target.id} : {})});
      }
    };
    const docsOf = engine => engine.reads.filter(kind => request.domains.includes(DOMAIN_OF[kind])).flatMap(kind => request.documents.filter(d => d.kind === kind));
    const turns = ordered.filter(e => e.run);
    for (let i = 0; i < turns.length;) {
      const first = turns[i++], round = [first], docs = docsOf(first);
      if (first.per === "project") {
        if (typeof first.applies === "function") {
          if (!first.domains.some(d => request.domains.includes(d)) || !first.applies(project)) continue;
        }
        one(first, docs, docs);
        continue;
      }
      while (turns[i]?.per === "document" && turns[i].reads.join() === first.reads.join()) round.push(turns[i++]);
      for (const d of docs) for (const engine of round) one(engine, d, [d]);
    }
    return out;
  }

  return Object.freeze({TIERS, RANK, SEVERITY, hash, keyRaw, keyOf, pairIds, padKeys, point, make, text,
    provide, engine: id => ENGINES.get(id) || null, engineOf, check, checks, title, takes, mayTake, mergedId, mergesOf, groupKeyOf, rowsOf, placeOf, merge, run});
})();
