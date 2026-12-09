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
  const lower = s => String(s ?? "").trim().toLowerCase();

  // Bounded Levenshtein distance for concise did-you-mean suggestions.
  function editDistance(a, b, max = 3) {
    const s = lower(a), t = lower(b);
    if (s === t) return 0;
    if (Math.abs(s.length - t.length) > max) return max + 1;
    const prev = new Array(t.length + 1);
    const curr = new Array(t.length + 1);
    for (let j = 0; j <= t.length; j++) prev[j] = j;
    for (let i = 1; i <= s.length; i++) {
      curr[0] = i;
      let rowMin = curr[0];
      for (let j = 1; j <= t.length; j++) {
        const cost = s[i - 1] === t[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        if (curr[j] < rowMin) rowMin = curr[j];
      }
      if (rowMin > max) return max + 1;
      for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
    }
    return prev[t.length];
  }

  function suggestName(target, candidates, limit = 3) {
    const t = lower(target);
    if (!t || !candidates || !candidates.length) return [];
    const maxDist = t.length <= 3 ? 1 : t.length <= 7 ? 2 : 3;
    const seen = new Set(), ranked = [];
    for (const raw of candidates) {
      const c = String(raw ?? "").trim();
      const lc = lower(c);
      if (!lc || seen.has(lc)) continue;
      seen.add(lc);
      if (lc === t) return [c];
      const prefix = lc.startsWith(t) || t.startsWith(lc);
      const d = editDistance(t, lc, maxDist);
      if (d <= maxDist || (prefix && Math.abs(lc.length - t.length) <= 4)) {
        ranked.push({c, score: prefix ? d - 0.5 : d});
      }
    }
    ranked.sort((a, b) => a.score - b.score || a.c.localeCompare(b.c));
    return ranked.slice(0, limit).map(r => r.c);
  }

  const NON_NEGATIVE = new Set(["width", "length", "diameter", "holediameter", "height", "clearance", "pincount", "qty"]);
  const STRICTLY_POSITIVE = new Set(["width", "diameter", "holediameter"]);
  const SINGLE_VALUE_FIELDS = new Set(["side", "kind", "designator", "ref", "layer", "layer.name", "net", "net.name", "sheet", "sheet.name", "footprint", "polarity"]);

  function collectProjectEntities(project, doc, opts = {}) {
    const out = {
      nets: new Set(), netClasses: new Set(["All Nets"]), components: new Set(),
      componentClasses: new Set(["All Components"]), layers: new Set(["Top", "Bottom", "Multi", "Silk", "Bottom silk", "Keepout"]),
      rooms: new Set(), signals: new Set(), tags: new Set(), diffPairs: new Set(), diffPairClasses: new Set(["All Differential Pairs"]),
      sheets: new Set(), polygons: new Set(),
    };
    if (!project || typeof project !== "object") return out;
    const allowedDocs = opts.allowedDocumentIds ? new Set(opts.allowedDocumentIds) : null;
    const allDocs = (project.documents || []).filter(d => !allowedDocs || allowedDocs.has(d.id));
    const docs = doc && (!allowedDocs || allowedDocs.has(doc.id)) ? [doc, ...allDocs.filter(d => d !== doc)] : allDocs;
    for (const d of docs) {
      if (d.kind === "schematic" && d.name) out.sheets.add(d.name);
      for (const r of d.rooms || []) if (r?.name) out.rooms.add(r.name);
      for (const cls of Object.keys(d.componentClasses || {})) out.componentClasses.add(cls);
      if (d.kind === "pcb" && G.WaffleComponentClasses?.map) {
        try { for (const cls of G.WaffleComponentClasses.map(d, project).keys()) out.componentClasses.add(cls); } catch {}
      }
      for (const l of d.layers || []) if (typeof l === "string" && l) out.layers.add(l);
      for (const l of d.stackup?.layers || []) if (l?.key) out.layers.add(l.key);
      for (const i of d.items || []) {
        if (i.kind === "part" && i.ref) out.components.add(i.ref);
        if (i.net) out.nets.add(i.net);
        if ((i.kind === "netlabel" || i.kind === "power" || i.kind === "port" || i.kind === "offsheet") && (i.text || i.name)) {
          out.nets.add(i.text || i.name);
        }
        if (i.pinNets) for (const n of Object.values(i.pinNets)) if (n) out.nets.add(n);
        if (i.layer) out.layers.add(i.layer);
        if (i.kind === "polygon" && i.name) out.polygons.add(i.name);
      }
    }
    const rules = (doc && G.WaffleRules?.effective?.(doc, project)) || project.rules;
    if (rules) {
      for (const cls of Object.keys(rules.netClasses || {})) out.netClasses.add(cls);
      for (const dp of rules.diffPairs || []) if (dp?.name) out.diffPairs.add(dp.name);
      for (const dpc of Object.keys(rules.diffPairClasses || {})) out.diffPairClasses.add(dpc);
    }
    for (const sig of project.signals?.signals || []) if (sig?.name) out.signals.add(sig.name);
    for (const tag of project.signals?.tags || []) if (tag?.name) out.tags.add(tag.name);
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

  function fieldCandidates(project, doc, kind) {
    const F = G.WaffleQueryFields;
    if (!F?.complete) return [];
    const defs = project?.library || [];
    const items = doc?.items || [];
    const names = new Set(F.complete(project, {kind, definitions: defs}).map(f => f.id));
    for (const it of items) {
      if (it.parameters) for (const k of Array.isArray(it.parameters) ? it.parameters.map(p => p?.name) : Object.keys(it.parameters)) if (k) names.add(k);
    }
    return [...names];
  }

  /**
   * Lint a Design Query Language v1 (or classic Filter) expression.
   * Returns {ok, normalized, issues: [{severity, code, message, span, suggestions?}], errors, warnings, infos}.
   */
  function lint(source, opts = {}) {
    const raw = typeof source === "string" ? source : String(source?.source ?? "");
    const issues = [];
    const push = (severity, code, message, span = [0, raw.length], suggestions = null) => {
      const entry = {severity, code, message, span: Array.isArray(span) ? span : [0, raw.length]};
      if (suggestions && suggestions.length) entry.suggestions = suggestions;
      issues.push(entry);
    };
    const trimmed = raw.trim();
    if (!trimmed) {
      push("error", "empty", "Enter a design query, such as track where width < 0.2 mm.", [0, raw.length]);
      return summarize(issues, null);
    }

    const parser = G.WaffleDesignQueryParser;
    if (!parser?.parse) return summarize(issues, raw);

    let parseSource = raw;
    let parsed = parser.parse(raw);
    let classicNormalized = null;
    if (!parsed.ok && opts.allowClassic !== false && G.WaffleQueryExchange?.fromClassic) {
      const lowered = G.WaffleQueryExchange.fromClassic(raw);
      if (lowered?.ok && lowered.scope?.source && lowered.scope.source.trim() !== raw) {
        const reparsed = parser.parse(lowered.scope.source);
        if (reparsed.ok) {
          classicNormalized = lowered.scope.source;
          push(
            "info",
            "classic-syntax",
            "Classic Filter syntax can be written natively as: " + classicNormalized,
            [0, raw.length],
            [classicNormalized]
          );
          parseSource = classicNormalized;
          parsed = reparsed;
        }
      }
    }

    if (!parsed.ok) {
      const d = parsed.diagnostics?.[0] || {code: "syntax", message: "Invalid query syntax.", span: [0, raw.length]};
      let sug = null;
      if (/Choose an object kind/i.test(d.message) && parser.kinds) {
        const firstWord = raw.slice(d.span[0], d.span[1] || raw.length).trim();
        sug = suggestName(firstWord, [...parser.kinds]);
      }
      push("error", d.code || "syntax", d.message + (sug?.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""), d.span, sug);
      return summarize(issues, null);
    }

    const project = opts.project || null;
    const doc = opts.doc || (project?.documents || []).find(d => d.kind === "pcb") || project?.documents?.[0] || null;
    const entities = project ? collectProjectEntities(project, doc, {allowedDocumentIds: opts.allowedDocumentIds}) : null;
    const F = G.WaffleQueryFields;
    const allFields = fieldCandidates(project, doc, parsed.kind);

    // Run real compiler diagnostics & hints when project/doc is available.
    if (project && G.WaffleDesignQuery?.compile) {
      const compiled = G.WaffleDesignQuery.compile(parseSource, {project, doc});
      if (!compiled.ok) {
        for (const d of compiled.diagnostics || []) {
          let sug = null;
          if (d.code === "field" && d.span) {
            const token = parseSource.slice(d.span[0], d.span[1]).trim();
            sug = suggestName(token, allFields);
          }
          push("error", d.code || "compile", d.message + (sug?.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""), d.span, sug);
        }
      } else {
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

    const entitySetForFamily = family => {
      if (!entities) return null;
      return ({
        net: entities.nets, netclass: entities.netClasses, component: entities.components,
        componentclass: entities.componentClasses, layer: entities.layers, room: entities.rooms,
        signal: entities.signals, tag: entities.tags, diffpair: entities.diffPairs,
        diffpairclass: entities.diffPairClasses, sheet: entities.sheets, polygon: entities.polygons,
      })[family] || null;
    };

    const describeField = name => F?.describe ? F.describe(project, {kind: parsed.kind, definitions: project?.library, field: name}) : null;

    function checkEntity(family, val, span) {
      if (!entities) return;
      const set = entitySetForFamily(family);
      if (!set || !set.size) return;
      const want = lower(val);
      for (const existing of set) if (lower(existing) === want) return;
      const sug = suggestName(val, [...set]);
      push(
        "warning",
        "unknown-reference",
        "No " + family + " named \"" + val + "\" was found in this design." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
        span,
        sug
      );
    }

    function walk(node) {
      if (!node) return;
      if (node.type === "not") {
        if (node.arg?.type === "not") {
          push("info", "redundant-not", "Double negation \"not not ...\" can be simplified.", node.span);
        }
        walk(node.arg);
        return;
      }
      if (node.type === "compare") {
        const decl = node.field ? describeField(node.field) : null;
        const fKey = lower(decl?.id || node.field);
        if (node.field && node.right?.type === "word" && lower(node.right.value) === lower(node.field) && (node.op === "=" || node.op === "!=")) {
          push("warning", node.op === "=" ? "tautology" : "always-false", "Comparing " + node.field + " with itself is always " + (node.op === "=" ? "true." : "false."), node.span);
        }
        if ((node.op === "like" || node.op === "like case") && String(node.value) === "*") {
          push("info", "redundant-wildcard", "Pattern \"*\" matches every non-empty value.", node.span);
        }
        if (fKey && (NON_NEGATIVE.has(fKey) || NON_NEGATIVE.has(lower(node.field)))) {
          const sv = parseScalar(node.right?.source ?? node.value, decl);
          if (sv) {
            if ((node.op === "<" && sv.value <= 0) || (node.op === "<=" && sv.value < 0) || (node.op === "=" && sv.value < 0)) {
              push("warning", "always-false", node.field + " cannot be negative; this condition is always false.", node.span);
            } else if ((STRICTLY_POSITIVE.has(fKey) || STRICTLY_POSITIVE.has(lower(node.field))) && ((node.op === "<=" && sv.value <= 0) || (node.op === "=" && sv.value <= 0))) {
              push("warning", "always-false", node.field + " is always positive; this condition is always false.", node.span);
            }
          }
        }
        if (node.field && !project && F?.describe) {
          if (decl && (decl.type === "unavailable" || decl.type === "invalid" || decl.type === "undeclared")) {
            const sug = suggestName(node.field, allFields);
            push("warning", "unknown-field", "Unknown field \"" + node.field + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""), node.left?.span || node.span, sug);
          }
        }
        return;
      }
      if (node.type === "relation") {
        checkEntity(node.family, node.name, node.nameSpan || node.span);
        return;
      }
      if (node.type === "near") {
        checkEntity("component", node.name, node.nameSpan || node.span);
        const rad = parseScalar(node.radius?.source ?? node.radius?.value, {unit: "mm"});
        if (rad && rad.value <= 0) {
          push("warning", "always-false", "near radius must be positive; this condition is always false.", node.radius?.span || node.span);
        }
        return;
      }
      if (node.type === "and" || node.type === "or") {
        const seenClauses = new Set();
        for (const child of node.args) {
          walk(child);
          const ck = canonicalNodeKey(child);
          if (ck && seenClauses.has(ck)) {
            push("info", "duplicate-clause", "Duplicate clause in \"" + node.type + "\" expression.", child.span);
          }
          seenClauses.add(ck);
        }
        if (node.type === "and" && !checkedAnds.has(node)) {
          for (const c of node.args) if (c?.type === "and") checkedAnds.add(c);
          checkConjunction(node.args, node.span);
        }
      }
    }

    const MULTI_LAYER_KINDS = new Set(["via", "pad", "hole", "part", "component", "object"]);
    function flattenAnd(nodes, out = []) {
      for (const n of nodes || []) {
        if (n?.type === "and") flattenAnd(n.args, out);
        else if (n) out.push(n);
      }
      return out;
    }
    const checkedAnds = new WeakSet();
    function checkConjunction(args, span) {
      const flat = flattenAnd(args);
      const posKeys = new Set();
      const negKeys = new Map();
      const singleRels = new Map(); // family -> {name, span}
      const singleEq = new Map();   // field -> {val, span}
      const bounds = new Map();     // field -> {min, minInc, max, maxInc, dim, tag, span}

      for (const a of flat) {
        if (a.type === "not") {
          negKeys.set(canonicalNodeKey(a.arg), a.span);
        } else {
          posKeys.add(canonicalNodeKey(a));
        }
        if (a.type === "relation" && (a.family === "layer" || a.family === "net" || a.family === "component")) {
          if (a.family === "layer" && MULTI_LAYER_KINDS.has(lower(parsed.kind))) continue;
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
            const v = lower(a.value);
            const prev = singleEq.get(fk);
            if (prev && prev.val !== v) {
              push("warning", "contradictory-equality",
                a.field + " cannot equal both \"" + prev.raw + "\" and \"" + a.value + "\".", a.span);
            } else {
              singleEq.set(fk, {val: v, raw: a.value, span: a.span});
            }
          }
          if (["=", "<", "<=", ">", ">="].includes(a.op)) {
            const sv = parseScalar(a.right?.source ?? a.value, decl);
            if (sv) {
              let b = bounds.get(fk);
              if (!b) { b = {min: -Infinity, minInc: true, max: Infinity, maxInc: true, dim: sv.dim, tag: sv.tag || "", span: a.span}; bounds.set(fk, b); }
              if (b.dim === sv.dim && b.tag === (sv.tag || "")) {
                if (a.op === ">" && (sv.value > b.min || (sv.value === b.min && b.minInc))) { b.min = sv.value; b.minInc = false; }
                else if (a.op === ">=" && sv.value > b.min) { b.min = sv.value; b.minInc = true; }
                else if (a.op === "<" && (sv.value < b.max || (sv.value === b.max && b.maxInc))) { b.max = sv.value; b.maxInc = false; }
                else if (a.op === "<=" && sv.value < b.max) { b.max = sv.value; b.maxInc = true; }
                else if (a.op === "=") {
                  if (sv.value > b.min) { b.min = sv.value; b.minInc = true; }
                  if (sv.value < b.max) { b.max = sv.value; b.maxInc = true; }
                }
                if (b.min > b.max || (b.min === b.max && (!b.minInc || !b.maxInc))) {
                  push("warning", "contradictory-bounds", "Contradictory numeric bounds on " + a.field + "; no value can satisfy both conditions.", span);
                  b.min = -Infinity; b.max = Infinity; // report once per field
                }
              }
            }
          }
        }
      }
      for (const [k, nSpan] of negKeys) {
        if (posKeys.has(k)) {
          push("warning", "contradiction", "Expression requires a condition and its negation simultaneously.", nSpan);
        }
      }
    }

    if (parsed.ast) walk(parsed.ast);
    return summarize(issues, classicNormalized || raw);
  }

  function summarize(issues, normalized) {
    let errors = 0, warnings = 0, infos = 0;
    for (const i of issues) {
      if (i.severity === "error") errors++;
      else if (i.severity === "warning") warnings++;
      else infos++;
    }
    return {ok: errors === 0, clean: errors === 0 && warnings === 0, errors, warnings, infos, normalized, issues};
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
    const head = parsed.head || "";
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
      if (parsed.sheet) {
        const sheetDoc = docs.find(d => d.id === parsed.sheet || lower(d.name) === lower(parsed.sheet));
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
      const targetDocs = parsed.sheet ? docs.filter(d => d.id === parsed.sheet || lower(d.name) === lower(parsed.sheet)) : docs;
      const allParts = [];
      for (const d of targetDocs) {
        for (const it of d.items || []) if (it.kind === "part" && it.ref) allParts.push({doc: d, item: it});
      }
      const matched = allParts.filter(p => lower(p.item.ref) === lower(head));
      if (matched.length || lower(head) === "sheet" || lower(head) === "project") {
        // Target exists, so the field name itself is missing or misspelled; reuse WaffleNoteFields.ownerFields so only resolvable fields are suggested.
        const avail = NF.ownerFields ? NF.ownerFields(project, matched[0]?.doc || doc, head) : [];
        const sug = suggestName(field, avail);
        issues.push({
          severity: "warning",
          code: "unknown-field",
          message: head + " has no field \"" + field + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
          span,
          ...(sug.length ? {suggestions: sug.map(s => (parsed.sheet ? parsed.sheet + "::" : "") + head + "." + s)} : {}),
        });
      } else if (!/^net\s+/i.test(head)) {
        const refs = [...new Set(allParts.map(p => p.item.ref)), "sheet", "project"];
        const sug = suggestName(head, refs);
        issues.push({
          severity: "warning",
          code: "unknown-target",
          message: "Unknown component or reference \"" + head + "\"." + (sug.length ? " Did you mean " + sug.map(s => '"' + s + '"').join(" or ") + "?" : ""),
          span,
          ...(sug.length ? {suggestions: sug.map(s => s + "." + (field || "Value"))} : {}),
        });
      } else {
        issues.push({
          severity: "warning",
          code: resolved?.code || "missing",
          message: "Unresolved field reference \"" + raw + "\".",
          span,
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

  return Object.freeze({lint, lintFieldRef, lintInlineText, suggestName, collectProjectEntities});
})();
