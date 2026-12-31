"use strict";
// Shared Design Query Language v1 & text field-reference linter.
// Pure, DOM-free module reused by Panels > Query, Filter, Rules scope, text editors (C1.Field), and MCP query(action: "lint").
if (typeof module !== "undefined" && typeof require === "function") {
  for (const name of [
    "kernel/records/design-query-record",
    "packages/calculations/calculation-intent",
    "packages/calculations/calculation-core",
    "kernel/records/note-fields",
    "packages/query/query-fields",
    "packages/query/design-query-parser",
    "packages/query/query-exchange",
    "packages/query/design-query",
  ]) {
    try { require("../../" + name + ".js"); } catch {}
  }
}

globalThis.WaffleQueryLint = (() => {
  const G = globalThis;
  const PARTS = new Set(["part", "component", "resistor", "capacitor", "inductor", "led"]);
  const lower = s => String(s ?? "").trim().toLowerCase();
  const closeNum = (a, b) => a === b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b)));

  // Reusable scratch buffers for bounded Levenshtein distance (zero per-call allocation for typical names).
  const EDIT_BUF_SIZE = 256;
  const editBufA = new Int32Array(EDIT_BUF_SIZE);
  const editBufB = new Int32Array(EDIT_BUF_SIZE);

  function editDistance(a, b, max = 3) {
    const s = lower(a), t = lower(b);
    if (s === t) return 0;
    const sl = s.length, tl = t.length;
    if (Math.abs(sl - tl) > max) return max + 1;
    let prev = tl < EDIT_BUF_SIZE ? editBufA : new Int32Array(tl + 1);
    let curr = tl < EDIT_BUF_SIZE ? editBufB : new Int32Array(tl + 1);
    for (let j = 0; j <= tl; j++) prev[j] = j;
    for (let i = 1; i <= sl; i++) {
      curr[0] = i;
      let rowMin = i;
      const sc = s.charCodeAt(i - 1);
      for (let j = 1; j <= tl; j++) {
        const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
        const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        curr[j] = v;
        if (v < rowMin) rowMin = v;
      }
      if (rowMin > max) return max + 1;
      const tmp = prev; prev = curr; curr = tmp;
    }
    return prev[tl];
  }

  function suggestName(target, candidates, limit = 3) {
    const t = lower(target);
    if (!t || !candidates) return [];
    const maxDist = t.length <= 3 ? 1 : t.length <= 7 ? 2 : 3;
    const seen = new Set(), ranked = [];
    for (const raw of candidates) {
      const c = String(raw ?? "").trim();
      const lc = lower(c);
      if (!lc || seen.has(lc)) continue;
      seen.add(lc);
      if (lc === t) return [c];
      const lenDiff = Math.abs(lc.length - t.length);
      const prefix = lc.startsWith(t) || t.startsWith(lc);
      if (lenDiff > maxDist && !(prefix && lenDiff <= 4)) continue;
      const d = editDistance(t, lc, maxDist);
      if (d <= maxDist || (prefix && lenDiff <= 4)) {
        ranked.push({c, score: prefix ? d - 0.5 : d});
      }
    }
    ranked.sort((a, b) => a.score - b.score || a.c.localeCompare(b.c));
    return ranked.slice(0, limit).map(r => r.c);
  }

  const NON_NEGATIVE = new Set(["width", "length", "diameter", "holediameter", "height", "clearance", "pincount", "qty"]);
  const STRICTLY_POSITIVE = new Set(["width", "diameter"]);
  const SINGLE_VALUE_FIELDS = new Set(["side", "kind", "designator", "ref", "layer", "layer.name", "net", "net.name", "sheet", "sheet.name", "footprint", "polarity"]);
  const MULTI_LAYER_KINDS = new Set(["via", "pad", "hole", "part", "component", "object"]);

  // Normalize query relation family names <-> entity table keys.
  const FAMILY_TO_KEY = {
    __proto__: null,
    net: "nets", nets: "nets",
    netclass: "netClasses", netClasses: "netClasses",
    component: "components", components: "components",
    componentclass: "componentClasses", componentClasses: "componentClasses",
    layer: "layers", layers: "layers",
    room: "rooms", rooms: "rooms",
    signal: "signals", signals: "signals",
    tag: "tags", tags: "tags",
    diffpair: "diffPairs", diffPairs: "diffPairs",
    diffpairclass: "diffPairClasses", diffPairClasses: "diffPairClasses",
    sheet: "sheets", sheets: "sheets",
    polygon: "polygons", polygons: "polygons",
    footprint: "footprints", footprints: "footprints",
  };
  const ALL_ENTITY_KEYS = [
    "nets", "netClasses", "components", "componentClasses", "layers", "rooms",
    "signals", "tags", "diffPairs", "diffPairClasses", "sheets", "polygons",
  ];

  // Cached per-project lazy entity index (keyed by project + doc/authority scope + revision/store stamp).
  const projectEntityCache = new WeakMap();
  const authorityIds = new WeakMap();
  let nextAuthorityId = 1;
  function authorityKey(auth) {
    if (!auth) return "";
    let id = authorityIds.get(auth);
    if (!id) authorityIds.set(auth, id = nextAuthorityId++);
    return id + ":" + (auth.version ?? auth.revision ?? "");
  }

  function canReadDocAuth(authority, docId) {
    if (!authority) return true;
    if (authority.revoked || authority.readProject === false) return false;
    if (authority.canReadDocument && !authority.canReadDocument(docId)) return false;
    if (authority.documentIds && !(authority.documentIds.has?.(docId) ?? authority.documentIds.includes(docId))) return false;
    return true;
  }

  function scopedDocs(project, doc, opts = {}) {
    if (!project || typeof project !== "object") return [];
    const authority = opts.authority || null;
    if (authority && (authority.revoked || authority.readProject === false || (authority.projectId && authority.projectId !== project.id))) return [];
    const allowedDocs = opts.allowedDocumentIds ? new Set(opts.allowedDocumentIds) : null;
    const allowDoc = d => d && (!allowedDocs || allowedDocs.has(d.id)) && canReadDocAuth(authority, d.id);
    const allDocs = (project.documents || []).filter(allowDoc);
    return doc && allowDoc(doc) ? [doc, ...allDocs.filter(d => d !== doc)] : allDocs;
  }

  function entityStamp(project, docs, opts = {}) {
    const store = opts.store || (G.WaffleJournal?.root?.() === project ? G.WaffleJournal : null);
    let hasStore = false;
    const parts = [];
    for (const d of docs) {
      const v = store?.documentVersions?.(d, project);
      if (v) { hasStore = true; parts.push(d.id, v.seq, v.floor, v.outer, v.project, v.library); }
      else parts.push(d.id, d.items?.length || 0, d.rooms?.length || 0);
    }
    if (!hasStore && opts.revision == null) return null;
    parts.push(
      opts.revision ?? "",
      store?.libraryVersion?.() ?? (project.library?.length || 0),
      project.signals?.signals?.length || 0,
      project.signals?.tags?.length || 0,
      project.rules?.list?.length || 0,
    );
    return parts.join("|");
  }

  function buildFamily(project, docs, doc, key, opts = {}) {
    const set = new Set();
    const authority = opts.authority || null;
    const fieldOk = f => !authority || (G.WaffleDesignQueryContext?.fieldAllowed ? G.WaffleDesignQueryContext.fieldAllowed(authority, f) : true);
    const canReadItem = (id, docId) => !authority?.canReadItem || authority.canReadItem(id, docId);
    const restricted = !!(authority && (authority.documentIds || authority.canReadDocument || authority.canReadItem));
    const add = v => { if (typeof v === "string" && v) set.add(v); };

    if (key === "sheets") {
      for (const d of docs) if (d.kind === "schematic" && d.name) add(d.name);
    } else if (key === "rooms") {
      for (const d of docs) for (const r of d.rooms || []) add(r?.name);
    } else if (key === "layers") {
      for (const l of ["Top", "Bottom", "Multi", "Silk", "Bottom silk", "Keepout"]) set.add(l);
      if (fieldOk("layer")) {
        for (const d of docs) {
          for (const l of d.layers || []) add(l);
          for (const l of d.stackup?.layers || []) add(l?.key);
          for (const i of d.items || []) if (i.layer && canReadItem(i.id, d.id)) add(i.layer);
        }
      }
    } else if (key === "components") {
      if (fieldOk("component")) {
        for (const d of docs) {
          for (const i of d.items || []) if (i.kind === "part" && i.ref && canReadItem(i.id, d.id)) add(i.ref);
        }
      }
    } else if (key === "polygons") {
      for (const d of docs) {
        for (const i of d.items || []) if (i.kind === "polygon" && i.name && canReadItem(i.id, d.id)) add(i.name);
      }
    } else if (key === "nets") {
      if (fieldOk("net")) {
        for (const d of docs) {
          for (const i of d.items || []) {
            if (!canReadItem(i.id, d.id)) continue;
            if (i.net) add(i.net);
            const tag = G.Waffle.netTagName(i);
            if (tag) add(tag);
            if (i.pinNets) for (const n of Object.values(i.pinNets)) add(n);
          }
        }
      }
    } else if (key === "componentClasses") {
      set.add("All Components");
      if (fieldOk("component") && !restricted) {
        for (const d of docs) {
          for (const cls of Object.keys(d.componentClasses || {})) add(cls);
          if (d.kind === "pcb" && G.WaffleComponentClasses?.map) {
            try { for (const cls of G.WaffleComponentClasses.map(d, project).keys()) add(cls); } catch {}
          }
        }
      }
    } else if (key === "netClasses" || key === "diffPairs" || key === "diffPairClasses") {
      if (key === "netClasses") set.add("All Nets");
      if (key === "diffPairClasses") set.add("All Differential Pairs");
      if (fieldOk("net") && !restricted) {
        const board = (doc && docs.includes(doc) ? doc : docs.find(d => d.kind === "pcb")) || null;
        const rules = (board && G.WaffleRules?.effective?.(board, project)) || project.rules;
        if (rules) {
          if (key === "netClasses") for (const cls of Object.keys(rules.netClasses || {})) add(cls);
          if (key === "diffPairs") for (const dp of rules.diffPairs || []) add(dp?.name);
          if (key === "diffPairClasses") for (const dpc of Object.keys(rules.diffPairClasses || {})) add(dpc);
        }
      }
    } else if (key === "signals") {
      if (fieldOk("signal") && !restricted) {
        for (const sig of project.signals?.signals || []) add(sig?.name);
      }
    } else if (key === "tags") {
      if (fieldOk("signal") && !restricted) {
        for (const tag of project.signals?.tags || []) add(tag?.name);
      }
    } else if (key === "footprints") {
      if (fieldOk("footprint") && !restricted) {
        for (const def of project.library || []) add(def?.footprint?.name);
      }
    }

    const byLower = new Map();
    for (const v of set) {
      const k = lower(v);
      if (!byLower.has(k)) byLower.set(k, v);
    }
    return {set, byLower};
  }

  function entityFamily(project, doc, family, opts = {}) {
    const key = FAMILY_TO_KEY[family] || FAMILY_TO_KEY[lower(family)];
    if (!key || !project || typeof project !== "object") return {set: new Set(), byLower: new Map()};
    const docs = scopedDocs(project, doc, opts);
    const stamp = entityStamp(project, docs, opts);
    if (stamp != null) {
      let bucket = projectEntityCache.get(project);
      if (!bucket || bucket.stamp !== stamp) {
        bucket = {stamp, families: new Map()};
        projectEntityCache.set(project, bucket);
      }
      const authKey = authorityKey(opts.authority);
      const allowedKey = opts.allowedDocumentIds ? [...opts.allowedDocumentIds].sort().join(",") : "";
      const cacheKey = authKey + "\0" + allowedKey + "\0" + (doc?.id || "") + "\0" + key;
      let hit = bucket.families.get(cacheKey);
      if (!hit) {
        if (bucket.families.size >= 64) bucket.families.delete(bucket.families.keys().next().value);
        hit = buildFamily(project, docs, doc, key, opts);
        bucket.families.set(cacheKey, hit);
      }
      return hit;
    }
    return buildFamily(project, docs, doc, key, opts);
  }

  function collectProjectEntities(project, doc, opts = {}) {
    const out = {};
    for (const key of ALL_ENTITY_KEYS) {
      out[key] = entityFamily(project, doc, key, opts).set;
    }
    return out;
  }

  function parseScalar(raw, fieldDecl) {
    const core = G.WaffleCalculationCore;
    const text = String(raw ?? "").trim();
    if (!text) return null;
    if (core?.parseBoundValue) {
      const unit = fieldDecl?.unit || "";
      const parsed = core.parseBoundValue(text, {unit, ...(unit ? {fieldUnit: unit} : {})});
      const q = parsed?.quantity || parsed;
      if (parsed?.ok && q && Number.isFinite(q.value)) {
        return {value: q.value, dim: JSON.stringify(q.dimensions || []), tag: q.tag || ""};
      }
    }
    const num = Number(text);
    if (Number.isFinite(num)) return {value: num, dim: "", tag: ""};
    return null;
  }

  function canonicalNodeKey(node) {
    if (!node) return "";
    if (node.type === "not") return "not(" + canonicalNodeKey(node.arg) + ")";
    if (node.type === "and" || node.type === "or") return node.type + "(" + node.args.map(canonicalNodeKey).join(",") + ")";
    if (node.type === "compare") return lower(node.field || node.left?.source) + node.op + lower(node.right?.source ?? node.value);
    if (node.type === "boolean") return "bool:" + lower(node.field);
    if (node.type === "relation") return "rel:" + node.family + ":" + lower(node.name);
    if (node.type === "near") return "near:" + node.mode + ":" + lower(node.name) + ":" + lower(node.radius?.source);
    return JSON.stringify(node);
  }

  function fieldCandidates(project, doc, kind, opts = {}) {
    const F = G.WaffleQueryFields;
    if (!F?.complete) return [];
    const authority = opts.authority || null;
    const restricted = !!(authority && (authority.revoked || authority.readProject === false || authority.documentIds || authority.canReadDocument || authority.canReadItem));
    const defs = restricted ? [] : (project?.library || []);
    const allowedFields = authority?.fields || authority?.allowedFields;
    const names = new Set(F.complete(project, {kind, definitions: defs, ...(allowedFields ? {allowedFields} : {})}).map(f => f.id));
    if (doc && (!authority || canReadDocAuth(authority, doc.id))) {
      for (const it of doc.items || []) {
        if (authority?.canReadItem && !authority.canReadItem(it.id, doc.id)) continue;
        if (it.parameters) {
          for (const k of Array.isArray(it.parameters) ? it.parameters.map(p => p?.name) : Object.keys(it.parameters)) {
            if (k && (!authority || G.WaffleDesignQueryContext?.fieldAllowed?.(authority, k) !== false)) names.add(k);
          }
        }
      }
    }
    return [...names];
  }

  /**
   * Lint a Design Query Language v1 (or classic Filter) expression.
   * Returns {ok, clean, errors, warnings, infos, normalized, issues: [{severity, code, message, span, suggestions?}]}.
   */
  function lint(source, opts = {}) {
    const raw = typeof source === "string" ? source : String(source?.source ?? "");
    const issues = [];
    let classicMap = null;
    // What the lint examined (Waffle.examined): the one query, its checks so far and the documents that resolve its fields.
    const ran = new Set(["syntax"]);
    let read = [];
    const done = normalized => summarize(issues, normalized, G.Waffle.examined(read, ran, 1));
    const locateSpan = span => {
      const s = Array.isArray(span) ? span : [0, raw.length];
      return classicMap && G.WaffleQueryExchange?.originalSpan ? G.WaffleQueryExchange.originalSpan(classicMap, s) : s;
    };
    const push = (severity, code, message, span = [0, raw.length], suggestions = null, rawSpan = false) => {
      const entry = {severity, code, message, span: rawSpan ? (Array.isArray(span) ? span : [0, raw.length]) : locateSpan(span)};
      if (suggestions && suggestions.length) entry.suggestions = suggestions;
      issues.push(entry);
    };
    const trimmed = raw.trim();
    if (!trimmed) {
      push("error", "empty", "Enter a design query, such as track where width < 0.2 mm.", [0, raw.length], null, true);
      return done(null);
    }

    const parser = G.WaffleDesignQueryParser;
    if (!parser?.parse) return done(raw);

    let parseSource = raw;
    let parsed = parser.parse(raw);
    let classicNormalized = null;
    let classicDiagnostic = null;
    if (!parsed.ok && opts.allowClassic !== false && G.WaffleQueryExchange?.fromClassic) {
      const lowered = G.WaffleQueryExchange.fromClassic(raw);
      if (lowered?.ok && lowered.scope?.source && lowered.scope.source.trim() !== raw) {
        const reparsed = parser.parse(lowered.scope.source);
        if (reparsed.ok) {
          classicNormalized = lowered.scope.source;
          classicMap = lowered.map || null;
          push(
            "info",
            "classic-syntax",
            "Classic Filter syntax can be written natively as: " + classicNormalized,
            [0, raw.length],
            [classicNormalized],
            true
          );
          parseSource = classicNormalized;
          parsed = reparsed;
        }
      } else if (!lowered?.ok && lowered?.diagnostics?.[0] && !G.WaffleQueryExchange.nativeInput?.(raw)) {
        const head = (/^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(raw)?.[1] || "").toLowerCase();
        const names = G.WaffleQueryExchange.reader?.names?.();
        const isClassicHead = names && (
          names.functions.some(n => n.toLowerCase() === head) ||
          names.predicates.some(n => n.toLowerCase() === head) ||
          names.properties.some(n => n.toLowerCase() === head) ||
          head === "not"
        );
        if (isClassicHead || raw.includes("(")) classicDiagnostic = lowered.diagnostics[0];
      }
    }

    if (!parsed.ok) {
      const d = classicDiagnostic || parsed.diagnostics?.[0] || {code: "syntax", message: "Invalid query syntax.", span: [0, raw.length]};
      let sug = null;
      if (!classicDiagnostic && /Choose an object kind/i.test(d.message) && parser.kinds) {
        const firstWord = raw.slice(d.span[0], d.span[1] || raw.length).trim();
        sug = suggestName(firstWord, [...parser.kinds]);
      }
      push("error", d.code || "syntax", d.message + (sug?.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""), d.span, sug, true);
      return done(null);
    }

    const project = opts.project || null;
    const authority = opts.authority || null;
    const docs = project ? scopedDocs(project, opts.doc || null, opts) : [];
    const doc = opts.doc && (!authority || canReadDocAuth(authority, opts.doc.id))
      ? opts.doc
      : (docs.find(d => d.kind === "pcb") || docs[0] || null);
    read = docs;
    const F = G.WaffleQueryFields;
    let cachedAllFields = null;
    const getAllFields = () => (cachedAllFields ??= fieldCandidates(project, doc, parsed.kind, opts));

    // Run real compiler diagnostics & hints when project/doc is available (reuse pre-compiled plan when supplied).
    let compiledPlan = null;
    if (project && (opts.compiled || G.WaffleDesignQuery?.compile)) {
      ran.add("compile");
      const compiled = opts.compiled && !classicNormalized ? opts.compiled :
        G.WaffleDesignQuery.compile(parseSource, {
          project, doc,
          retainGeometry: false,
          ...(authority ? {authority} : {}),
          ...(opts.revision != null ? {revision: opts.revision} : {}),
          ...(opts.store ? {store: opts.store} : {}),
        });
      if (!compiled.ok) {
        for (const d of compiled.diagnostics || []) {
          let sug = null;
          if (d.code === "field" && d.span) {
            const token = parseSource.slice(d.span[0], d.span[1]).trim();
            sug = suggestName(token, getAllFields());
          }
          push("error", d.code || "compile", d.message + (sug?.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""), d.span, sug);
        }
      } else {
        compiledPlan = compiled.plan || null;
        for (const h of compiled.hints || []) {
          if (h.code === "declare-unit") {
            push("info", "declare-unit", "Parameter " + (h.field || "") + " has no declared unit; declare a unit to enable typed physical comparisons.", h.span);
          }
        }
      }
    }

    // Warn on broad unfiltered `object` in edit context.
    if (opts.context === "edit" && parsed.kind === "object" && !parsed.ast) {
      push("warning", "broad-edit-scope", "Bare \"object\" matches every item in the document; narrow the query before applying an edit.", [0, parseSource.length]);
    }

    const restricted = !!(authority && (authority.revoked || authority.readProject === false || authority.documentIds || authority.canReadDocument || authority.canReadItem));
    const describeField = name => F?.describe ? F.describe(project, {kind: parsed.kind, definitions: restricted ? undefined : project?.library, field: name}) : null;
    const comparisonBySpan = new Map();
    if (compiledPlan?.comparisons) {
      for (const c of compiledPlan.comparisons) {
        if (c.span) comparisonBySpan.set(c.span[0] + ":" + c.span[1], c);
      }
    }

    const familyCache = new Map();
    function checkEntity(family, val, span) {
      if (!project) return;
      const key = FAMILY_TO_KEY[family];
      if (!key) return;
      let fam = familyCache.get(key);
      if (!fam) {
        fam = entityFamily(project, doc, key, opts);
        familyCache.set(key, fam);
      }
      if (!fam.set.size) return;
      if (fam.set.has(val) || key === "layers" && fam.set.has(WaffleLayers.key(val))) return;
      const exactCase = fam.byLower.get(lower(val));
      if (exactCase) {
        push(
          "warning",
          "case-mismatch",
          "No " + family + " named \"" + val + "\" (exact case); did you mean \"" + exactCase + "\"?",
          span,
          [exactCase]
        );
        return;
      }
      const sug = suggestName(val, fam.set);
      push(
        "warning",
        "unknown-reference",
        "No " + family + " named \"" + val + "\" was found in this design." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
        span,
        sug
      );
    }

    function scalarForCompare(node, decl) {
      const c = node.span && comparisonBySpan.get(node.span[0] + ":" + node.span[1]);
      if (c?.quantity && Number.isFinite(c.quantity.value)) {
        return {value: c.quantity.value, dim: JSON.stringify(c.quantity.dimensions || []), tag: c.quantity.tag || ""};
      }
      return parseScalar(node.right?.source ?? node.value, decl);
    }

    function flattenAnd(nodes, out = []) {
      for (const n of nodes || []) {
        if (n?.type === "and") flattenAnd(n.args, out);
        else if (n) out.push(n);
      }
      return out;
    }

    const checkedAnds = new WeakSet();
    function markDescendantAnds(nodes) {
      for (const n of nodes || []) {
        if (n?.type === "and") {
          checkedAnds.add(n);
          markDescendantAnds(n.args);
        }
      }
    }

    function checkConjunction(args, span, negated) {
      const flat = flattenAnd(args);
      const posKeys = new Set();
      const negKeys = new Map();
      const singleRels = new Map();
      const singleEq = new Map();
      const bounds = new Map();
      const isMultiLayer = MULTI_LAYER_KINDS.has(lower(parsed.kind));

      for (const a of flat) {
        if (a.type === "not") {
          negKeys.set(canonicalNodeKey(a.arg), a.span);
        } else {
          posKeys.add(canonicalNodeKey(a));
        }
        if (negated) continue;
        if (a.type === "relation" && (a.family === "layer" || a.family === "net" || a.family === "component")) {
          if (a.family === "layer" && isMultiLayer) continue;
          const prev = singleRels.get(a.family);
          if (prev && lower(prev.name) !== lower(a.name)) {
            push("warning", "contradictory-" + a.family,
              "An object cannot be on/in two different " + a.family + "s (\"" + prev.name + "\" and \"" + a.name + "\") at once.", a.span);
          } else {
            singleRels.set(a.family, {name: a.name, span: a.span});
          }
        }
        if (a.type === "compare" && a.field) {
          const decl = describeField(a.field);
          const fk = lower(decl?.id || a.field);
          if (a.op === "=" && (SINGLE_VALUE_FIELDS.has(fk) || SINGLE_VALUE_FIELDS.has(lower(a.field)))) {
            if ((fk === "layer" || fk === "layer.name") && isMultiLayer) {
              // Multi-layer objects (vias, pads, parts) may span multiple layers.
            } else {
              const v = lower(a.value);
              const prev = singleEq.get(fk);
              if (prev && prev.val !== v) {
                push("warning", "contradictory-equality",
                  a.field + " cannot equal both \"" + prev.raw + "\" and \"" + a.value + "\".", a.span);
              } else {
                singleEq.set(fk, {val: v, raw: a.value, span: a.span});
              }
            }
          }
          if (["=", "<", "<=", ">", ">="].includes(a.op)) {
            const sv = scalarForCompare(a, decl);
            if (sv) {
              let b = bounds.get(fk);
              if (!b) { b = {min: -Infinity, minInc: true, max: Infinity, maxInc: true, dim: sv.dim, tag: sv.tag || "", span: a.span}; bounds.set(fk, b); }
              if (b.dim === sv.dim && b.tag === (sv.tag || "")) {
                if (a.op === ">" && (sv.value > b.min || (closeNum(sv.value, b.min) && b.minInc))) { b.min = sv.value; b.minInc = false; }
                else if (a.op === ">=" && sv.value > b.min && !closeNum(sv.value, b.min)) { b.min = sv.value; b.minInc = true; }
                else if (a.op === "<" && (sv.value < b.max || (closeNum(sv.value, b.max) && b.maxInc))) { b.max = sv.value; b.maxInc = false; }
                else if (a.op === "<=" && sv.value < b.max && !closeNum(sv.value, b.max)) { b.max = sv.value; b.maxInc = true; }
                else if (a.op === "=") {
                  if (sv.value > b.min && !closeNum(sv.value, b.min)) { b.min = sv.value; b.minInc = true; }
                  if (sv.value < b.max && !closeNum(sv.value, b.max)) { b.max = sv.value; b.maxInc = true; }
                }
                const equalBounds = closeNum(b.min, b.max);
                if ((!equalBounds && b.min > b.max) || (equalBounds && (!b.minInc || !b.maxInc))) {
                  push("warning", "contradictory-bounds", "Contradictory numeric bounds on " + a.field + "; no value can satisfy both conditions.", span);
                  b.min = -Infinity; b.max = Infinity;
                }
              }
            }
          }
        }
      }
      if (!negated) {
        for (const [k, nSpan] of negKeys) {
          if (posKeys.has(k)) {
            push("warning", "contradiction", "Expression requires a condition and its negation simultaneously.", nSpan);
          }
        }
      }
    }

    const onNet = (node, net, negated) => { if (!negated && PARTS.has(parsed.kind)) push("warning", "part-net", "A part is on no net itself, its pads are. Ask for pad in net " + net + " instead.", node.span); };
    function walk(node, negated = false) {
      if (!node) return;
      if (node.type === "not") {
        if (node.arg?.type === "not") {
          push("info", "redundant-not", "Double negation \"not not ...\" can be simplified.", node.span);
        }
        walk(node.arg, !negated);
        return;
      }
      if (node.type === "compare") {
        const decl = node.field ? describeField(node.field) : null;
        const fKey = lower(decl?.id || node.field);
        if (node.field && node.right?.type === "word" && lower(node.right.value) === lower(node.field) && (node.op === "=" || node.op === "!=")) {
          const isTrue = (node.op === "=") !== negated;
          push("warning", isTrue ? "tautology" : "always-false", "Comparing " + node.field + " with itself is always " + (isTrue ? "true." : "false."), node.span);
        }
        if ((node.op === "like" || node.op === "like case") && String(node.value) === "*") {
          push("info", "redundant-wildcard", "Pattern \"*\" matches every non-empty value.", node.span);
        }
        if (!negated && fKey && (NON_NEGATIVE.has(fKey) || NON_NEGATIVE.has(lower(node.field)))) {
          const sv = scalarForCompare(node, decl);
          if (sv) {
            if ((node.op === "<" && sv.value <= 0) || (node.op === "<=" && sv.value < 0) || (node.op === "=" && sv.value < 0)) {
              push("warning", "always-false", node.field + " cannot be negative; this condition is always false.", node.span);
            } else if ((STRICTLY_POSITIVE.has(fKey) || STRICTLY_POSITIVE.has(lower(node.field))) && ((node.op === "<=" && sv.value <= 0) || (node.op === "=" && sv.value <= 0))) {
              push("warning", "always-false", node.field + " is always positive; this condition is always false.", node.span);
            }
          }
        }
        if (node.op === "=" && fKey.split(".")[0] === "net") onNet(node, node.value, negated);
        if ((node.op === "=" || node.op === "!=") && typeof node.value === "string" && ["layer", "net"].includes(fKey.split(".")[0]))
          checkEntity(fKey.split(".")[0], node.value, node.right?.span || node.span);
        if (node.field && !project && F?.describe) {
          if (decl && (decl.type === "unavailable" || decl.type === "invalid" || decl.type === "undeclared")) {
            const sug = suggestName(node.field, getAllFields());
            push("warning", "unknown-field", "Unknown field \"" + node.field + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""), node.left?.span || node.span, sug);
          }
        }
        return;
      }
      if (node.type === "relation") {
        if (node.family === "net") onNet(node, node.name, negated);
        checkEntity(node.family, node.name, node.nameSpan || node.span);
        return;
      }
      if (node.type === "near") {
        // Anchor can be a component, room, polygon, board-edge, cutout, or item ID (validated by WaffleDesignQuery.compile).
        const rad = parseScalar(node.radius?.source ?? node.radius?.value, {unit: "mm"});
        if (!negated && rad && rad.value < 0) {
          push("warning", "always-false", "near radius must be nonnegative; this condition is always false.", node.radius?.span || node.span);
        }
        return;
      }
      if (node.type === "and" || node.type === "or") {
        // Top-down: check outer conjunction once and mark nested `and` nodes before recursing.
        if (node.type === "and" && !checkedAnds.has(node)) {
          markDescendantAnds(node.args);
          checkConjunction(node.args, node.span, negated);
        }
        const seenClauses = new Set();
        for (const child of node.args) {
          walk(child, negated);
          const ck = canonicalNodeKey(child);
          if (ck && seenClauses.has(ck)) {
            push("info", "duplicate-clause", "Duplicate clause in \"" + node.type + "\" expression.", child.span);
          }
          seenClauses.add(ck);
        }
      }
    }

    if (parsed.ast) walk(parsed.ast, false);
    ran.add("fields").add("logic");
    return done(classicNormalized || raw);
  }

  function summarize(issues, normalized, examined) {
    let errors = 0, warnings = 0, infos = 0;
    for (const i of issues) {
      if (i.severity === "error") errors++;
      else if (i.severity === "warning") warnings++;
      else infos++;
    }
    return {ok: errors === 0, clean: errors === 0 && warnings === 0, errors, warnings, infos, examined, normalized, issues};
  }

  /**
   * Lint a single text field reference such as `C1.Voltage_Rating`, `{C1.Value}`, `Sheet::R1.Power`, or `net "VCC".voltage`.
   * Reuses WaffleNoteFields resolution + WaffleQueryFields declarations and generates did-you-mean suggestions.
   */
  function lintFieldRef(expression, project, doc, opts = {}) {
    const NF = G.WaffleNoteFields, QF = G.WaffleQueryFields;
    const raw = String(expression ?? "").trim();
    const span = opts.span || [0, raw.length];
    const issues = [];
    if (!raw || !NF) return {ok: true, resolved: null, issues};

    const parsed = NF.parse(raw);
    const resolved = NF.resolve(project, doc, raw, opts.binding || null, {
      ...opts,
      describeField: QF?.describe,
    });

    if (resolved && !resolved.broken) {
      const decl = resolved.declaration;
      if (decl?.type === "invalid" && decl.diagnostic) {
        issues.push({severity: "warning", code: decl.diagnostic.code || "unit", message: decl.diagnostic.message, span});
      }
      return {ok: true, resolved, issues};
    }

    // Diagnose WHY the reference failed: ambiguous, invalid sheet prefix, unknown target, or unknown field.
    const rawHead = parsed.head || "";
    const head = rawHead.startsWith("@") ? rawHead.slice(1) : rawHead;
    const field = parsed.field || "";
    if (resolved?.code === "ambiguous") {
      const sheets = [...new Set((resolved.candidates || []).map(c => c.sheet).filter(Boolean))];
      issues.push({
        severity: "warning",
        code: "ambiguous",
        message: "Field reference \"" + raw + "\" matches multiple objects" + (sheets.length ? " (" + sheets.join(", ") + "); qualify with Sheet::" + head + "." + field + "." : "."),
        span,
        ...(sheets.length ? {suggestions: sheets.slice(0, 3).map(s => s + "::" + head + "." + field)} : {}),
      });
      return {ok: false, resolved, issues};
    }
    if (project) {
      const docs = project.documents || [];
      let sheetDoc = null;
      if (parsed.sheet) {
        sheetDoc = docs.find(d => d.id === parsed.sheet || lower(d.name) === lower(parsed.sheet)) || null;
        if (!sheetDoc) {
          const sheetNames = docs.map(d => d.name).filter(Boolean);
          const sug = suggestName(parsed.sheet, sheetNames);
          issues.push({
            severity: "warning",
            code: "unknown-sheet",
            message: "Unknown sheet \"" + parsed.sheet + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
            span,
            ...(sug.length ? {suggestions: sug.map(s => s + "::" + head + "." + (field || "Value"))} : {}),
          });
          return {ok: false, resolved, issues};
        }
      }
      if (/^net\s+/i.test(head)) {
        const sigName = parsed.signal ?? head.slice(4);
        const sigs = project.signals?.signals || [];
        const ln = lower(sigName);
        const sigMatch = sigs.find(s => s.id === sigName || lower(s.name) === ln || s.legs?.some(l => l.nets?.some(v => lower(v) === ln)));
        if (sigMatch) {
          const avail = NF.ownerFields ? NF.ownerFields(project, doc, head, opts) : ["voltage", "Name"];
          const sug = suggestName(field, avail);
          issues.push({
            severity: "warning",
            code: "unknown-field",
            message: head + " has no field \"" + field + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
            span,
            ...(sug.length ? {suggestions: sug.map(s => head + "." + s)} : {}),
          });
        } else {
          const sug = suggestName(sigName, sigs.map(s => s.name).filter(Boolean));
          issues.push({
            severity: "warning",
            code: "unknown-target",
            message: "Unknown signal \"" + sigName + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
            span,
            ...(sug.length ? {suggestions: sug.map(s => 'net "' + s + '".' + (field || "voltage"))} : {}),
          });
        }
        return {ok: false, resolved, issues};
      }
      const compFam = entityFamily(project, sheetDoc || doc, "components", sheetDoc ? {...opts, allowedDocumentIds: [sheetDoc.id]} : opts);
      const exists = compFam.byLower.has(lower(head)) || lower(head) === "sheet" || lower(head) === "project";
      if (exists) {
        const avail = NF.ownerFields ? NF.ownerFields(project, sheetDoc || doc, head, opts) : [];
        const sug = suggestName(field, avail);
        issues.push({
          severity: "warning",
          code: "unknown-field",
          message: head + " has no field \"" + field + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
          span,
          ...(sug.length ? {suggestions: sug.map(s => (parsed.sheet ? parsed.sheet + "::" : "") + head + "." + s)} : {}),
        });
      } else {
        const refs = [...compFam.set, "sheet", "project"];
        const sug = suggestName(head, refs);
        issues.push({
          severity: "warning",
          code: "unknown-target",
          message: "Unknown component or reference \"" + head + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
          span,
          ...(sug.length ? {suggestions: sug.map(s => (parsed.sheet ? parsed.sheet + "::" : "") + s + "." + (field || "Value"))} : {}),
        });
      }
    }
    return {ok: false, resolved, issues};
  }

  /**
   * Scan a text string containing `{C1.Field}` runs and/or bare `C1.Field` references (matching real project designators)
   * and lint every field reference with exact [start, end] spans, reusing WaffleNoteFields.scanInlineRefs.
   */
  function lintInlineText(text, project, doc, opts = {}) {
    const s = String(text ?? "");
    const issues = [];
    if (!s || !project || !G.WaffleNoteFields?.scanInlineRefs) return {ok: true, issues};
    for (const ref of G.WaffleNoteFields.scanInlineRefs(s, project)) {
      const r = lintFieldRef(ref.expr, project, doc, {
        ...opts,
        span: [ref.start, ref.end],
        ...(ref.braced ? {} : {bareOnlyAuthored: true}),
      });
      issues.push(...r.issues);
    }
    return {ok: issues.every(i => i.severity !== "error" && i.severity !== "warning"), issues};
  }

  return Object.freeze({lint, lintFieldRef, lintInlineText, suggestName, collectProjectEntities, entityFamily});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleQueryLint;
