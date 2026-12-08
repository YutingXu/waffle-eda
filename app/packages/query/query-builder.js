"use strict";
if (!globalThis.WaffleDesignQueryParser && typeof require === "function") require("./design-query-parser.js");
// Visual Query Builder over WaffleDesignQueryParser, mounted in the Query panel
// (query-ui.js) and Rules Editor custom scope field (query.js scopeField).
// Scope: non-geometric clauses only (geometric predicates wait for #292).
globalThis.WaffleQueryBuilder = (() => {
  const G = globalThis;
  const KIND_LABELS = {object: "Any object", part: "Component / Part", led: "LED", netlabel: "Net label", power: "Power port"};
  const KIND_IDS = [
    "object", "part", "resistor", "capacitor", "inductor", "led", "track", "arc", "via", "pad", "pin",
    "hole", "net", "polygon", "region", "fill", "text", "label", "wire", "bus", "netlabel", "port", "power", "keepout", "signal", "tag"
  ];
  const kindLabelOf = k => KIND_LABELS[k] || (k ? k[0].toUpperCase() + k.slice(1) : "Object");
  const KINDS = Object.freeze(KIND_IDS.map(k => Object.freeze([k, kindLabelOf(k)])));
  const OPERATORS = Object.freeze([["=", "="], ["!=", "!="], ["<", "<"], ["<=", "<="], [">", ">"], [">=", ">="], ["like", "like"], ["like case", "like (case)"]]);
  const RELATIONS = Object.freeze([
    ["net", "In net", "in net", "nets"], ["netclass", "In net class", "in class", "netClasses"],
    ["layer", "On layer", "on layer", "layers"], ["component", "In component", "in component", "components"],
    ["componentclass", "In component class", "in component class", "componentClasses"],
    ["diffpair", "In diff pair", "in pair", "diffPairs"], ["diffpairclass", "In diff pair class", "in pair class", "diffPairClasses"],
    ["signal", "In signal", "in signal", "signals"], ["tag", "In tag", "in tag", "tags"],
    ["xsignal", "In xSignal", "in xsignal", "xsignals"], ["xsignalclass", "In xSignal class", "in xsignal class", "xsignalClasses"]
  ].map(([family, label, keyword, entityKey]) => Object.freeze({family, label, keyword, entityKey})));
  const RELATION_BY_FAMILY = new Map(RELATIONS.map(r => [r.family, r]));
  const UNITS = Object.freeze([
    "", "mm", "mil", "µm", "in", "cm", "mΩ", "Ω", "kΩ", "MΩ", "pF", "nF", "µF", "mF", "F",
    "nH", "µH", "mH", "H", "V", "mV", "A", "mA", "W", "mW", "Hz", "kHz", "MHz", "GHz", "ps", "ns", "deg", "%", "ppm/K", "ea"
  ]);
  const UNIT_ALIASES = {um: "µm", "μm": "µm", uF: "µF", "μF": "µF", uH: "µH", "μH": "µH", mohm: "mΩ", ohm: "Ω", kohm: "kΩ", Mohm: "MΩ", "°": "deg"};
  const FALLBACK_FIELDS = ["name", "designator", "value", "layer", "net.name", "width", "length", "x", "y"];
  const RESERVED = /^(and|or|not|where|in|on|near|like|true|false|case|inside|touches|within|from|to|net|class|layer|component|pair|signal|tag|xsignal|room|polygon)$/i;
  const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
  const SCALAR_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([A-Za-zΩµμ°%/]+)?$/i;
  const SCH_NET_KINDS = new Set(["netlabel", "power", "port", "offsheet"]);
  const safe = (fn, def) => { try { return fn(); } catch { return def; } };

  function fieldsForKind(kind, project) {
    const seen = new Set(), out = [];
    const add = id => { if (id && typeof id === "string" && !seen.has(id)) { seen.add(id); out.push(id); } };
    for (const entry of safe(() => G.WaffleQueryFields?.complete?.(project, {kind, prefix: "", definitions: project?.library}), null) || [])
      add(typeof entry === "string" ? entry : entry?.id);
    if (!out.length) for (const f of FALLBACK_FIELDS) add(f);
    return out;
  }

  const fieldTypeOf = (field, kind, project) =>
    field ? safe(() => G.WaffleQueryFields?.describe?.(project, {kind, field, definitions: project?.library})?.type || null, null) : null;

  function entitiesOf(project, doc) {
    const merge = (...lists) => {
      const seen = new Set(), out = [];
      for (const list of lists) for (const raw of list || []) {
        if (typeof raw !== "string") continue;
        const v = raw.trim(), k = v.toLowerCase();
        if (v && !seen.has(k)) { seen.add(k); out.push(v); }
      }
      return out.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    };
    const board = doc?.kind === "pcb" ? doc : (project?.documents || []).find(d => d?.kind === "pcb");
    const nets = [], components = [], layers = new Set(["Top", "Bottom"]);
    for (const d of new Set([board, doc].filter(Boolean))) {
      for (const i of d.items || []) {
        if (i.net) nets.push(i.net);
        if (SCH_NET_KINDS.has(i.kind) && (i.text || i.name)) nets.push(i.text || i.name);
        if (i.layer) layers.add(i.layer);
        if (i.kind === "part") {
          if (i.ref) components.push(i.ref);
          for (const n of Object.values(i.pinNets || {})) if (n) nets.push(n);
        }
      }
    }
    const rules = safe(() => board && G.WaffleRules?.effective?.(board, project), null);
    const compClasses = safe(() => board && G.WaffleComponentClasses?.names?.(board), []) || [];
    const sm = safe(() => G.WaffleSignals?.model?.(project, board), null);
    const xs = safe(() => (board && G.WaffleSignals?.xsView?.(board, project)) || board?.lengthTuning, null);
    const xsList = !xs ? (safe(() => board && G.WaffleXSignals?.list?.(board, null, project), []) || []) : null;
    return {
      nets: merge(nets, Object.values(rules?.netClasses || {}).flat()),
      netClasses: merge(Object.keys(rules?.netClasses || {})),
      layers: merge([...layers]),
      components: merge(components),
      componentClasses: merge(compClasses),
      diffPairs: merge((rules?.diffPairs || []).map(p => p?.name)),
      diffPairClasses: merge(Object.keys(rules?.diffPairClasses || {})),
      signals: merge((sm?.signals || []).map(s => s.name)),
      tags: merge((sm?.store?.tags || []).map(t => t.name)),
      xsignals: merge(xs ? (xs.xSignals || []).map(x => x?.name) : xsList.map(x => x?.name)),
      xsignalClasses: merge(xs ? [...Object.keys(xs.xSignalClasses || {}), ...(xs.xSignals || []).map(x => x?.class)] : xsList.flatMap(x => x?.classes || []))
    };
  }

  const quoteString = s => '"' + String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  const formatName = name => {
    const s = String(name ?? "").trim();
    return !s ? '""' : (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !RESERVED.test(s) ? s : quoteString(s));
  };
  const normUnit = u => !u ? "" : UNITS.includes(u) ? u : (UNIT_ALIASES[u] || UNIT_ALIASES[u.toLowerCase()] || "");

  function splitValueUnit(raw) {
    const s = String(raw ?? "").trim(), m = SCALAR_RE.exec(s);
    const u = m?.[2] ? normUnit(m[2]) : "";
    return m && (!m[2] || u) ? {ok: true, value: m[1], unit: u} : {ok: false, value: s, unit: ""};
  }

  function formatCompareValue(value, unit, op, opts) {
    const v = String(value ?? "").trim(), u = String(unit ?? "").trim();
    if (!v) return '""';
    if (op === "like" || op === "like case" || opts?.fieldType === "text") return quoteString(v);
    if (u) return v + " " + u;
    if (opts?.quoted && opts?.fieldType !== "quantity" && opts?.fieldType !== "boolean") return quoteString(v);
    if (NUM_RE.test(v)) return v;
    const sc = splitValueUnit(v);
    if (sc.ok) return sc.unit ? sc.value + " " + sc.unit : sc.value;
    return /^(true|false)$/i.test(v) ? v.toLowerCase() : quoteString(v);
  }

  // Single quote-aware parenthesis scanner backing both sliceBalanced and isOuterParens.
  function scanParens(s, stopOnZero) {
    let depth = 0, quote = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (stopOnZero) { if (--depth === 0 && i < s.length - 1) return -1; }
        else depth = Math.max(0, depth - 1);
      }
    }
    return depth;
  }

  function sliceBalanced(source, start, end) {
    let s = source.slice(start, end), depth = scanParens(s, false), pos = end;
    while (depth > 0 && pos < source.length) {
      const ch = source[pos++];
      s += ch;
      if (ch === ")") depth--;
      else if (ch === "(") depth++;
    }
    return s;
  }

  const isOuterParens = s => s.length >= 2 && s[0] === "(" && s[s.length - 1] === ")" && scanParens(s, true) === 0;

  function astNodeToClause(node, source) {
    if (!node) return null;
    const raw = () => ({type: "raw", negated: false, source: sliceBalanced(source, node.span[0], node.span[1])});
    if (node.type === "not") {
      const inner = astNodeToClause(node.arg, source);
      return inner && !inner.negated ? {...inner, negated: true} : raw();
    }
    if (node.type === "compare" && node.field) {
      const rt = node.right?.type;
      if (rt === "text") return {type: "compare", negated: false, field: node.field, op: node.op, value: String(node.value ?? ""), unit: "", quoted: true};
      if (rt === "word" && /^(true|false)$/i.test(String(node.right.value ?? "")))
        return {type: "compare", negated: false, field: node.field, op: node.op, value: String(node.right.value).toLowerCase(), unit: "", quoted: false};
      if (rt === "scalar") {
        const parsed = splitValueUnit(node.right.source ?? node.value);
        if (parsed.ok) return {type: "compare", negated: false, field: node.field, op: node.op, value: parsed.value, unit: parsed.unit, quoted: false};
      }
      return raw();
    }
    if (node.type === "relation" && RELATION_BY_FAMILY.has(node.family))
      return {type: "relation", negated: false, family: node.family, name: String(node.name ?? "")};
    if (node.type === "boolean") return {type: "boolean", negated: false, field: node.field};
    return raw();
  }

  function parse(source) {
    const trimmed = String(source ?? "").trim();
    if (!trimmed) return {ok: true, kind: "object", combinator: "and", clauses: []};
    const P = G.WaffleDesignQueryParser;
    if (!P?.parse) return {ok: false, diagnostics: [{code: "unavailable", message: "Query parser is unavailable.", span: [0, trimmed.length]}]};
    const res = P.parse(trimmed);
    if (!res.ok) return {ok: false, diagnostics: res.diagnostics};
    const kind = res.kind || "object";
    if (!res.ast) return {ok: true, kind, combinator: "and", clauses: []};
    const nodes = res.ast.type === "and" || res.ast.type === "or" ? res.ast.args : [res.ast];
    return {ok: true, kind, combinator: res.ast.type === "or" ? "or" : "and", clauses: nodes.map(n => astNodeToClause(n, trimmed)).filter(Boolean)};
  }

  function serializeClause(clause, ctx) {
    if (!clause) return "";
    let body = "";
    if (clause.type === "compare") {
      if (!clause.field || !String(clause.value ?? "").trim()) return "";
      body = clause.field + " " + (clause.op || "=") + " " + formatCompareValue(clause.value, clause.unit, clause.op, {quoted: clause.quoted, fieldType: fieldTypeOf(clause.field, ctx?.kind, ctx?.project)});
    } else if (clause.type === "relation") {
      const rel = RELATION_BY_FAMILY.get(clause.family);
      if (!rel || !String(clause.name ?? "").trim()) return "";
      body = rel.keyword + " " + formatName(clause.name);
    } else if (clause.type === "boolean") {
      body = clause.field || "";
    } else if (clause.type === "raw") {
      body = String(clause.source ?? "").trim();
      if (body && clause.negated && !isOuterParens(body)) body = "(" + body + ")";
    }
    if (!body) return "";
    return clause.negated ? "not " + (clause.type === "compare" ? "(" + body + ")" : body) : body;
  }

  function serialize(model, opts = {}) {
    const kind = model?.kind || "object", entries = [];
    for (const clause of model?.clauses || []) {
      const text = serializeClause(clause, {kind, project: opts.project});
      if (text) entries.push({clause, text});
    }
    if (!entries.length) return kind;
    const multi = entries.length > 1;
    const parts = multi
      ? entries.map(({clause, text}) => clause.type === "raw" && !clause.negated && !isOuterParens(text) ? "(" + text + ")" : text)
      : [entries[0].text];
    const bareRel = !multi && entries[0].clause.type === "relation" && !entries[0].clause.negated;
    return kind + (bareRel ? " " : " where ") + parts.join(model?.combinator === "or" ? " or " : " and ");
  }

  // ------------------------------------------------------------------ UI Component
  function mount(container, options = {}) {
    const doc = container.ownerDocument || document;
    const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const addOpt = (sel, lbl, val) => { const o = el("option", null, lbl); o.value = val; sel.append(o); };
    const makeSel = (cls, label, opts, val, onChange) => {
      const s = el("select", "ui-field " + cls);
      s.setAttribute("aria-label", label);
      for (const item of opts) Array.isArray(item) ? addOpt(s, item[1], item[0]) : addOpt(s, item, item);
      if (val != null) s.value = val;
      if (onChange) s.onchange = () => onChange(s.value, s);
      return s;
    };
    const makeInp = (cls, label, val, placeholder, onInput) => {
      const i = el("input", "ui-field " + cls);
      i.type = "text"; i.autocomplete = "off"; i.value = val ?? "";
      if (placeholder) i.placeholder = placeholder;
      i.setAttribute("aria-label", label);
      i.oninput = () => onInput(i.value);
      return i;
    };
    const getProject = () => typeof options.project === "function" ? options.project() : options.project;
    const getDoc = () => typeof options.doc === "function" ? options.doc() : options.doc;

    let state = {kind: "object", combinator: "and", clauses: []}, customEntities = null, entities = {}, syncing = false;
    function loadEntities() {
      entities = customEntities ?? (typeof options.entities === "function" ? options.entities() : options.entities) ?? entitiesOf(getProject(), getDoc()) ?? {};
    }
    loadEntities();

    const root = el("div", "qb-root");
    root.setAttribute("role", "region"); root.setAttribute("aria-label", "Visual query builder");
    const top = el("div", "qb-top"), kindLabel = el("label", "qb-inline-label");
    const kindSel = makeSel("qb-kind", "Object kind", KINDS, "object", v => { state.kind = v; paintClauses(); emit(); });
    kindLabel.append(el("span", "qb-caption", "Find"), kindSel);

    const combGroup = el("div", "ui-segmented qb-comb");
    combGroup.dataset.size = "sm"; combGroup.setAttribute("role", "group"); combGroup.setAttribute("aria-label", "Combine conditions");
    const andBtn = el("button", "ui-segment", "All (AND)"), orBtn = el("button", "ui-segment", "Any (OR)");
    andBtn.type = orBtn.type = "button";
    const setComb = c => { state.combinator = c; andBtn.setAttribute("aria-pressed", String(c !== "or")); orBtn.setAttribute("aria-pressed", String(c === "or")); emit(); };
    andBtn.onclick = () => setComb("and"); orBtn.onclick = () => setComb("or");
    combGroup.append(andBtn, orBtn);

    const addBtn = el("button", "ui-button", "Add condition");
    addBtn.type = "button"; addBtn.dataset.variant = "secondary"; addBtn.dataset.size = "sm";
    addBtn.onclick = () => {
      state.clauses.push({type: "compare", negated: false, field: fieldsForKind(state.kind, getProject())[0] || "name", op: "=", value: "", unit: ""});
      paintClauses({row: state.clauses.length - 1, sel: ".qb-val"});
      emit();
    };
    top.append(kindLabel, combGroup, addBtn);

    const clausesEl = el("div", "qb-clauses");
    const previewEl = options.showPreview ? el("code", "ui-code qb-preview") : null;
    root.append(top, clausesEl, ...(previewEl ? [previewEl] : []));
    container.replaceChildren(root);

    function emit() {
      const text = serialize(state, {project: getProject()});
      if (previewEl) previewEl.textContent = text;
      if (!syncing) options.onChange?.(text, state);
    }

    function paintClauses(focusTarget = null) {
      if (![...kindSel.options].some(o => o.value === state.kind)) addOpt(kindSel, kindLabelOf(state.kind), state.kind);
      kindSel.value = state.kind;
      combGroup.hidden = state.clauses.length < 2;
      andBtn.setAttribute("aria-pressed", String(state.combinator !== "or"));
      orBtn.setAttribute("aria-pressed", String(state.combinator === "or"));
      clausesEl.replaceChildren();

      const project = getProject();
      if (!state.clauses.length) {
        clausesEl.append(el("p", "qb-empty", "No conditions yet — matches every " + kindLabelOf(state.kind).toLowerCase() + ". Click Add condition to narrow."));
        if (previewEl) previewEl.textContent = serialize(state, {project});
        return;
      }

      const fields = fieldsForKind(state.kind, project);
      const boolFields = fields.filter(f => fieldTypeOf(f, state.kind, project) === "boolean");
      const modeOpts = [["compare", "Field"], ["boolean", "Flag"], ...RELATIONS.map(r => ["rel:" + r.family, r.label])];

      state.clauses.forEach((clause, idx) => {
        const row = el("div", "qb-row");
        const notBtn = el("button", "ui-chip qb-not", "Not");
        notBtn.type = "button"; notBtn.title = "Negate this condition";
        notBtn.setAttribute("aria-pressed", String(!!clause.negated));
        notBtn.onclick = () => { clause.negated = !clause.negated; notBtn.setAttribute("aria-pressed", String(clause.negated)); emit(); };

        const curMode = clause.type === "relation" ? "rel:" + clause.family : clause.type;
        const modeSel = makeSel("qb-mode", "Condition type", clause.type === "raw" ? [...modeOpts, ["raw", "Expression"]] : modeOpts, curMode, val => {
          if (val === "compare") state.clauses[idx] = {type: "compare", negated: !!clause.negated, field: fields[0] || "name", op: "=", value: "", unit: ""};
          else if (val === "boolean") state.clauses[idx] = {type: "boolean", negated: !!clause.negated, field: boolFields[0] || fields[0] || "locked"};
          else if (val.startsWith("rel:")) {
            const fam = val.slice(4), list = entities?.[RELATION_BY_FAMILY.get(fam)?.entityKey] || [];
            state.clauses[idx] = {type: "relation", negated: !!clause.negated, family: fam, name: list[0] || ""};
          }
          paintClauses({row: idx, sel: ".qb-mode"}); emit();
        });
        row.append(notBtn, modeSel);

        if (clause.type === "compare") {
          const fOpts = (fields.includes(clause.field) ? fields : [clause.field, ...fields]).filter(Boolean);
          const unitSel = makeSel("qb-unit", "Unit", UNITS.map(u => [u, u || "—"]), UNITS.includes(clause.unit || "") ? (clause.unit || "") : "", v => { clause.unit = v; emit(); });
          const fieldSel = makeSel("qb-field", "Field", fOpts, clause.field || fOpts[0] || "", v => {
            clause.field = v; clause.quoted = false;
            const ft = fieldTypeOf(v, state.kind, getProject());
            if (ft === "text" || ft === "boolean") { clause.unit = ""; unitSel.value = ""; }
            emit();
          });
          const opSel = makeSel("qb-op", "Operator", OPERATORS, OPERATORS.some(([op]) => op === clause.op) ? clause.op : "=", v => { clause.op = v; emit(); });
          const valInp = makeInp("qb-val", "Comparison value", clause.value, "Value", v => { clause.value = v; clause.quoted = false; emit(); });
          row.append(fieldSel, opSel, valInp, unitSel);
        } else if (clause.type === "relation") {
          const rel = RELATION_BY_FAMILY.get(clause.family), list = entities?.[rel?.entityKey] || [];
          if (list.length) {
            const opts = clause.name && !list.includes(clause.name) ? [clause.name, ...list] : list;
            const valSel = makeSel("qb-rel-val", rel.label + " value", opts, clause.name || list[0], v => { clause.name = v; emit(); });
            if (!clause.name) clause.name = valSel.value;
            row.append(valSel);
          } else {
            row.append(makeInp("qb-rel-val", (rel?.label || "Relation") + " value", clause.name, rel?.label || "Name", v => { clause.name = v; emit(); }));
          }
        } else if (clause.type === "boolean") {
          const pool = boolFields.length ? boolFields : fields;
          const opts = (pool.includes(clause.field) ? pool : [clause.field, ...pool]).filter(Boolean);
          row.append(makeSel("qb-field", "Flag field", opts, clause.field || opts[0] || "", v => { clause.field = v; emit(); }));
        } else {
          row.append(makeInp("qb-raw", "Raw condition", clause.source, "", v => { clause.source = v; emit(); }));
        }

        const rmBtn = el("button", "ui-button ui-close qb-remove", "×");
        rmBtn.type = "button"; rmBtn.dataset.variant = "quiet"; rmBtn.dataset.size = "sm";
        rmBtn.title = "Remove condition"; rmBtn.setAttribute("aria-label", "Remove condition");
        rmBtn.onclick = () => {
          state.clauses.splice(idx, 1);
          paintClauses(state.clauses.length ? {row: Math.min(idx, state.clauses.length - 1), sel: ".qb-remove"} : {el: addBtn});
          emit();
        };
        row.append(rmBtn);
        clausesEl.append(row);
      });
      if (previewEl) previewEl.textContent = serialize(state, {project});
      if (focusTarget) (focusTarget.el || clausesEl.children[focusTarget.row]?.querySelector(focusTarget.sel))?.focus?.();
    }

    function syncFromText(text) {
      loadEntities();
      const parsed = parse(text);
      if (!parsed.ok) return false;
      syncing = true;
      state = {kind: parsed.kind, combinator: parsed.combinator, clauses: parsed.clauses};
      paintClauses();
      syncing = false;
      return true;
    }

    if (!(options.initialSource && syncFromText(options.initialSource))) paintClauses();
    return {
      root, syncFromText,
      setEntities(next) { customEntities = next || null; loadEntities(); paintClauses(); },
      refresh() { loadEntities(); paintClauses(); },
      model: () => ({kind: state.kind, combinator: state.combinator, clauses: state.clauses.map(c => ({...c}))}),
      dispose() { root.remove(); }
    };
  }

  return Object.freeze({KINDS, OPERATORS, RELATIONS, UNITS, fieldsForKind, entitiesOf, parse, serialize, mount});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleQueryBuilder;
