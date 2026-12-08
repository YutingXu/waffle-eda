"use strict";
if (!globalThis.WaffleDesignQueryParser && typeof require === "function") require("./design-query-parser.js");
// Visual Query Builder over Waffle's native design query language
// (WaffleDesignQueryParser). Mounted in the Query panel (query-ui.js) and the
// Rules Editor custom scope field (query.js scopeField).
//
// Scope: non-geometric clauses (object kind, field comparisons with units,
// boolean predicates, and membership relations: in net/class/component/pair/
// signal/tag/xsignal, on layer). Geometric predicates ("inside a polygon",
// "touches a room") wait for #292 and are intentionally excluded from presets.
//
// Pure DOM-free API:
//   WaffleQueryBuilder.KINDS, OPERATORS, RELATIONS, UNITS
//   WaffleQueryBuilder.fieldsForKind(kind, project)
//   WaffleQueryBuilder.entitiesOf(project, doc)
//   WaffleQueryBuilder.parse(source) -> {ok, kind, combinator, clauses, diagnostics?}
//   WaffleQueryBuilder.serialize(model, opts?) -> string
//   WaffleQueryBuilder.mount(container, options) -> {root, syncFromText, setEntities, refresh, model, dispose}
globalThis.WaffleQueryBuilder = (() => {
  const G = globalThis;

  const KIND_LABELS = {object: "Any object", part: "Component / Part", led: "LED", netlabel: "Net label", power: "Power port"};
  const KIND_IDS = [
    "object", "part", "resistor", "capacitor", "inductor", "led",
    "track", "arc", "via", "pad", "pin", "hole", "net", "polygon",
    "region", "fill", "text", "label", "wire", "bus", "netlabel",
    "port", "power", "keepout", "signal", "tag"
  ];
  const kindLabelOf = k => KIND_LABELS[k] || (k ? k[0].toUpperCase() + k.slice(1) : "Object");
  const KINDS = Object.freeze(KIND_IDS.map(k => Object.freeze([k, kindLabelOf(k)])));

  const OPERATORS = Object.freeze([
    ["=", "="], ["!=", "!="], ["<", "<"], ["<=", "<="],
    [">", ">"], [">=", ">="], ["like", "like"], ["like case", "like (case)"]
  ]);

  // Membership relations supported without geometric predicates (#292).
  const RELATIONS = Object.freeze([
    ["net", "In net", "in net", "nets"],
    ["netclass", "In net class", "in class", "netClasses"],
    ["layer", "On layer", "on layer", "layers"],
    ["component", "In component", "in component", "components"],
    ["componentclass", "In component class", "in component class", "componentClasses"],
    ["diffpair", "In diff pair", "in pair", "diffPairs"],
    ["diffpairclass", "In diff pair class", "in pair class", "diffPairClasses"],
    ["signal", "In signal", "in signal", "signals"],
    ["tag", "In tag", "in tag", "tags"],
    ["xsignal", "In xSignal", "in xsignal", "xsignals"],
    ["xsignalclass", "In xSignal class", "in xsignal class", "xsignalClasses"]
  ].map(([family, label, keyword, entityKey]) => Object.freeze({family, label, keyword, entityKey})));
  const RELATION_BY_FAMILY = new Map(RELATIONS.map(r => [r.family, r]));

  const UNITS = Object.freeze([
    "", "mm", "mil", "µm", "in", "cm", "mΩ", "Ω", "kΩ", "MΩ",
    "pF", "nF", "µF", "mF", "F", "nH", "µH", "mH", "H",
    "V", "mV", "A", "mA", "W", "mW", "Hz", "kHz", "MHz", "GHz", "ps", "ns", "deg", "%", "ppm/K", "ea"
  ]);
  const UNIT_ALIASES = {um: "µm", "μm": "µm", uF: "µF", "μF": "µF", uH: "µH", "μH": "µH", mohm: "mΩ", ohm: "Ω", kohm: "kΩ", Mohm: "MΩ", "°": "deg"};
  const FALLBACK_FIELDS = ["name", "designator", "value", "layer", "net.name", "width", "length", "x", "y"];
  const RESERVED = /^(and|or|not|where|in|on|near|like|true|false|case|inside|touches|within|from|to|net|class|layer|component|pair|signal|tag|xsignal|room|polygon)$/i;
  const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
  const SCALAR_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([A-Za-zΩµμ°%/]+)?$/i;

  function fieldsForKind(kind, project) {
    const seen = new Set(), out = [];
    const add = id => { if (id && typeof id === "string" && !seen.has(id)) { seen.add(id); out.push(id); } };
    try {
      const QF = G.WaffleQueryFields;
      if (QF?.complete) {
        for (const entry of QF.complete(project, {kind, prefix: "", definitions: project?.library}) || [])
          add(typeof entry === "string" ? entry : entry?.id);
      }
    } catch { /* optional field index */ }
    if (!out.length) for (const f of FALLBACK_FIELDS) add(f);
    return out;
  }

  function fieldTypeOf(field, kind, project) {
    try {
      const QF = G.WaffleQueryFields;
      if (QF?.describe && field) return QF.describe(project, {kind, field, definitions: project?.library})?.type || null;
    } catch { /* optional */ }
    return null;
  }

  function entitiesOf(project, doc) {
    const merge = (...lists) => {
      const seen = new Set(), out = [];
      for (const list of lists) for (const raw of list || []) {
        if (typeof raw !== "string") continue;
        const v = raw.trim(), k = v.toLowerCase();
        if (!v || seen.has(k)) continue;
        seen.add(k); out.push(v);
      }
      return out.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    };
    const board = doc?.kind === "pcb" ? doc : (project?.documents || []).find(d => d?.kind === "pcb");
    const activeDoc = doc || board;
    const nets = [], components = [], layers = new Set(["Top", "Bottom"]);
    const scanDoc = d => {
      for (const i of d?.items || []) {
        if (i.net) nets.push(i.net);
        if ((i.kind === "netlabel" || i.kind === "power" || i.kind === "port" || i.kind === "offsheet") && (i.text || i.name)) {
          nets.push(i.text || i.name);
        }
        if (i.layer) layers.add(i.layer);
        if (i.kind === "part") {
          if (i.ref) components.push(i.ref);
          for (const n of Object.values(i.pinNets || {})) if (n) nets.push(n);
        }
      }
    };
    if (board) scanDoc(board);
    if (activeDoc && activeDoc !== board) scanDoc(activeDoc);
    let rules = null, compClasses = [], signals = [], tags = [], xsignals = [], xsignalClasses = [];
    try { rules = board && G.WaffleRules?.effective ? G.WaffleRules.effective(board, project) : null; } catch { rules = null; }
    try { compClasses = board && G.WaffleComponentClasses?.names ? G.WaffleComponentClasses.names(board) : []; } catch { compClasses = []; }
    try {
      const sm = G.WaffleSignals?.model?.(project, board);
      if (sm) {
        signals = (sm.signals || []).map(s => s.name);
        tags = (sm.store?.tags || []).map(t => t.name);
      }
    } catch { /* optional */ }
    try {
      const xs = (board && G.WaffleSignals?.xsView ? G.WaffleSignals.xsView(board, project) : null) || board?.lengthTuning;
      if (xs) {
        xsignals = (xs.xSignals || []).map(x => x?.name);
        xsignalClasses = [...Object.keys(xs.xSignalClasses || {}), ...(xs.xSignals || []).map(x => x?.class)];
      } else if (board && G.WaffleXSignals?.list) {
        const list = G.WaffleXSignals.list(board, null, project) || [];
        xsignals = list.map(x => x?.name);
        xsignalClasses = list.flatMap(x => x?.classes || []);
      }
    } catch { /* optional */ }
    return {
      nets: merge(nets, Object.values(rules?.netClasses || {}).flat()),
      netClasses: merge(Object.keys(rules?.netClasses || {})),
      layers: merge([...layers]),
      components: merge(components),
      componentClasses: merge(compClasses),
      diffPairs: merge((rules?.diffPairs || []).map(p => p?.name)),
      diffPairClasses: merge(Object.keys(rules?.diffPairClasses || {})),
      signals: merge(signals),
      tags: merge(tags),
      xsignals: merge(xsignals),
      xsignalClasses: merge(xsignalClasses)
    };
  }

  const quoteString = s => '"' + String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

  // Bare identifier for relation names: strict alphanumeric/underscore only (no '-' or '.').
  function formatName(name) {
    const s = String(name ?? "").trim();
    if (!s) return '""';
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !RESERVED.test(s) ? s : quoteString(s);
  }

  function normUnit(u) {
    if (!u) return "";
    if (UNITS.includes(u)) return u;
    return UNIT_ALIASES[u] || UNIT_ALIASES[u.toLowerCase()] || "";
  }

  function splitValueUnit(raw) {
    const s = String(raw ?? "").trim();
    const m = SCALAR_RE.exec(s);
    if (m) {
      const u = m[2] ? normUnit(m[2]) : "";
      if (!m[2] || u) return {ok: true, value: m[1], unit: u};
    }
    return {ok: false, value: s, unit: ""};
  }

  function formatCompareValue(value, unit, op, opts) {
    const v = String(value ?? "").trim();
    const u = String(unit ?? "").trim();
    if (!v) return '""';
    if (op === "like" || op === "like case") return quoteString(v);
    if (opts?.fieldType === "text") return quoteString(v);
    if (u) return v + " " + u;
    if (opts?.quoted && opts?.fieldType !== "quantity" && opts?.fieldType !== "boolean") return quoteString(v);
    if (NUM_RE.test(v)) return v;
    const sc = SCALAR_RE.exec(v);
    if (sc && (!sc[2] || normUnit(sc[2]))) return sc[2] ? sc[1] + " " + normUnit(sc[2]) : sc[1];
    if (/^(true|false)$/i.test(v)) return v.toLowerCase();
    return quoteString(v);
  }

  function sliceBalanced(source, start, end) {
    let s = source.slice(start, end), depth = 0, quote = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
    }
    let pos = end;
    while (depth > 0 && pos < source.length) {
      const ch = source[pos++];
      s += ch;
      if (ch === ")") depth--;
      else if (ch === "(") depth++;
    }
    return s;
  }

  function isOuterParens(s) {
    if (s.length < 2 || s[0] !== "(" || s[s.length - 1] !== ")") return false;
    let depth = 0, quote = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") { depth--; if (depth === 0 && i < s.length - 1) return false; }
    }
    return depth === 0;
  }

  function astNodeToClause(node, source) {
    if (!node) return null;
    if (node.type === "not") {
      const inner = astNodeToClause(node.arg, source);
      if (inner && !inner.negated) return {...inner, negated: true};
      return {type: "raw", negated: false, source: sliceBalanced(source, node.span[0], node.span[1])};
    }
    if (node.type === "compare" && node.field) {
      const rt = node.right?.type;
      if (rt === "text") {
        return {type: "compare", negated: false, field: node.field, op: node.op, value: String(node.value ?? ""), unit: "", quoted: true};
      }
      if (rt === "word" && /^(true|false)$/i.test(String(node.right.value ?? ""))) {
        return {type: "compare", negated: false, field: node.field, op: node.op, value: String(node.right.value).toLowerCase(), unit: "", quoted: false};
      }
      if (rt === "scalar") {
        const parsed = splitValueUnit(node.right.source ?? node.value);
        if (parsed.ok) {
          return {type: "compare", negated: false, field: node.field, op: node.op, value: parsed.value, unit: parsed.unit, quoted: false};
        }
      }
      // Complex RHS (field ref, arithmetic, rule(), unrecognized unit): keep verbatim as raw.
      return {type: "raw", negated: false, source: sliceBalanced(source, node.span[0], node.span[1])};
    }
    if (node.type === "relation" && RELATION_BY_FAMILY.has(node.family)) {
      return {type: "relation", negated: false, family: node.family, name: String(node.name ?? "")};
    }
    if (node.type === "boolean") {
      return {type: "boolean", negated: false, field: node.field};
    }
    return {type: "raw", negated: false, source: sliceBalanced(source, node.span[0], node.span[1])};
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
    const combinator = res.ast.type === "or" ? "or" : "and";
    const nodes = res.ast.type === "and" || res.ast.type === "or" ? res.ast.args : [res.ast];
    return {ok: true, kind, combinator, clauses: nodes.map(n => astNodeToClause(n, trimmed)).filter(Boolean)};
  }

  function serializeClause(clause, ctx) {
    if (!clause) return "";
    let body = "";
    if (clause.type === "compare") {
      if (!clause.field || !String(clause.value ?? "").trim()) return "";
      const fType = fieldTypeOf(clause.field, ctx?.kind, ctx?.project);
      body = clause.field + " " + (clause.op || "=") + " " + formatCompareValue(clause.value, clause.unit, clause.op, {quoted: clause.quoted, fieldType: fType});
    } else if (clause.type === "relation") {
      const rel = RELATION_BY_FAMILY.get(clause.family);
      if (!rel || !String(clause.name ?? "").trim()) return "";
      body = rel.keyword + " " + formatName(clause.name);
    } else if (clause.type === "boolean") {
      if (!clause.field) return "";
      body = clause.field;
    } else if (clause.type === "raw") {
      body = String(clause.source ?? "").trim();
      if (body && (clause.negated || ctx?.multi) && !isOuterParens(body)) body = "(" + body + ")";
    }
    if (!body) return "";
    return clause.negated ? "not " + (clause.type === "compare" ? "(" + body + ")" : body) : body;
  }

  function serialize(model, opts = {}) {
    const kind = model?.kind || "object";
    const entries = [];
    for (const clause of model?.clauses || []) {
      const text = serializeClause(clause, {kind, project: opts.project, multi: false});
      if (text) entries.push({clause, text});
    }
    if (!entries.length) return kind;
    const multi = entries.length > 1;
    const parts = multi
      ? entries.map(({clause, text}) => clause.type === "raw" && !clause.negated && !isOuterParens(text) ? "(" + text + ")" : text)
      : [entries[0].text];
    const comb = model?.combinator === "or" ? " or " : " and ";
    const bareRel = !multi && entries[0].clause.type === "relation" && !entries[0].clause.negated;
    return kind + (bareRel ? " " : " where ") + parts.join(comb);
  }

  // ------------------------------------------------------------------ UI Component
  function mount(container, options = {}) {
    const doc = container.ownerDocument || document;
    const el = (tag, cls, text) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    const addOpt = (sel, lbl, val) => { const o = el("option", null, lbl); o.value = val; sel.append(o); return o; };
    const getProject = () => typeof options.project === "function" ? options.project() : options.project;
    const getDoc = () => typeof options.doc === "function" ? options.doc() : options.doc;

    let state = {kind: "object", combinator: "and", clauses: []};
    let customEntities = null, entities = {};
    let syncing = false;

    function loadEntities() {
      if (customEntities) { entities = customEntities; return; }
      if (typeof options.entities === "function") entities = options.entities() || {};
      else if (options.entities) entities = options.entities;
      else entities = entitiesOf(getProject(), getDoc());
    }
    loadEntities();

    const root = el("div", "qb-root");
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Visual query builder");

    const top = el("div", "qb-top");
    const kindLabel = el("label", "qb-inline-label");
    kindLabel.append(el("span", "qb-caption", "Find"));
    const kindSel = el("select", "ui-field qb-kind");
    kindSel.setAttribute("aria-label", "Object kind");
    for (const [k, lbl] of KINDS) addOpt(kindSel, lbl, k);
    kindLabel.append(kindSel);

    const combGroup = el("div", "ui-segmented qb-comb");
    combGroup.dataset.size = "sm";
    combGroup.setAttribute("role", "group");
    combGroup.setAttribute("aria-label", "Combine conditions");
    const andBtn = el("button", "ui-segment", "All (AND)");
    const orBtn = el("button", "ui-segment", "Any (OR)");
    andBtn.type = orBtn.type = "button";
    combGroup.append(andBtn, orBtn);

    const addBtn = el("button", "ui-button", "Add condition");
    addBtn.type = "button";
    addBtn.dataset.variant = "secondary";
    addBtn.dataset.size = "sm";

    top.append(kindLabel, combGroup, addBtn);

    const clausesEl = el("div", "qb-clauses");
    const previewEl = options.showPreview ? el("code", "ui-code qb-preview") : null;

    root.append(top, clausesEl);
    if (previewEl) root.append(previewEl);
    container.replaceChildren(root);

    function emit() {
      const text = serialize(state, {project: getProject()});
      if (previewEl) previewEl.textContent = text;
      if (!syncing) options.onChange?.(text, state);
    }

    function ensureKindOption(kind) {
      if ([...kindSel.options].some(o => o.value === kind)) return;
      addOpt(kindSel, kindLabelOf(kind), kind);
    }

    function paintClauses(focusTarget = null) {
      ensureKindOption(state.kind);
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

      state.clauses.forEach((clause, idx) => {
        const row = el("div", "qb-row");

        const notBtn = el("button", "ui-chip qb-not", "Not");
        notBtn.type = "button";
        notBtn.setAttribute("aria-pressed", String(!!clause.negated));
        notBtn.title = "Negate this condition";
        notBtn.onclick = () => { clause.negated = !clause.negated; notBtn.setAttribute("aria-pressed", String(clause.negated)); emit(); };

        const modeSel = el("select", "ui-field qb-mode");
        modeSel.setAttribute("aria-label", "Condition type");
        addOpt(modeSel, "Field", "compare");
        addOpt(modeSel, "Flag", "boolean");
        for (const r of RELATIONS) addOpt(modeSel, r.label, "rel:" + r.family);
        if (clause.type === "raw") addOpt(modeSel, "Expression", "raw");
        modeSel.value = clause.type === "relation" ? "rel:" + clause.family : clause.type === "boolean" ? "boolean" : clause.type === "raw" ? "raw" : "compare";

        modeSel.onchange = () => {
          const val = modeSel.value;
          if (val === "compare") {
            state.clauses[idx] = {type: "compare", negated: !!clause.negated, field: fields[0] || "name", op: "=", value: "", unit: ""};
          } else if (val === "boolean") {
            state.clauses[idx] = {type: "boolean", negated: !!clause.negated, field: boolFields[0] || fields[0] || "locked"};
          } else if (val.startsWith("rel:")) {
            const fam = val.slice(4), rel = RELATION_BY_FAMILY.get(fam);
            const list = entities?.[rel?.entityKey] || [];
            state.clauses[idx] = {type: "relation", negated: !!clause.negated, family: fam, name: list[0] || ""};
          }
          paintClauses({row: idx, sel: ".qb-mode"});
          emit();
        };

        row.append(notBtn, modeSel);

        if (clause.type === "compare") {
          const fieldSel = el("select", "ui-field qb-field");
          fieldSel.setAttribute("aria-label", "Field");
          const opts = fields.includes(clause.field) ? fields : [clause.field, ...fields];
          for (const f of opts) if (f) addOpt(fieldSel, f, f);
          fieldSel.value = clause.field || opts[0] || "";

          const opSel = el("select", "ui-field qb-op");
          opSel.setAttribute("aria-label", "Operator");
          for (const [op, lbl] of OPERATORS) addOpt(opSel, lbl, op);
          opSel.value = OPERATORS.some(([op]) => op === clause.op) ? clause.op : "=";
          opSel.onchange = () => { clause.op = opSel.value; emit(); };

          const valInp = el("input", "ui-field qb-val");
          valInp.type = "text"; valInp.autocomplete = "off"; valInp.placeholder = "Value";
          valInp.setAttribute("aria-label", "Comparison value");
          valInp.value = clause.value ?? "";
          valInp.oninput = () => { clause.value = valInp.value; clause.quoted = false; emit(); };

          const unitSel = el("select", "ui-field qb-unit");
          unitSel.setAttribute("aria-label", "Unit");
          for (const u of UNITS) addOpt(unitSel, u || "—", u);
          unitSel.value = UNITS.includes(clause.unit || "") ? (clause.unit || "") : "";
          unitSel.onchange = () => { clause.unit = unitSel.value; emit(); };

          fieldSel.onchange = () => {
            clause.field = fieldSel.value;
            clause.quoted = false;
            const ft = fieldTypeOf(clause.field, state.kind, getProject());
            if (ft === "text" || ft === "boolean") { clause.unit = ""; unitSel.value = ""; }
            emit();
          };

          row.append(fieldSel, opSel, valInp, unitSel);
        } else if (clause.type === "relation") {
          const rel = RELATION_BY_FAMILY.get(clause.family);
          const list = entities?.[rel?.entityKey] || [];
          if (list.length) {
            const valSel = el("select", "ui-field qb-rel-val");
            valSel.setAttribute("aria-label", rel.label + " value");
            if (clause.name && !list.includes(clause.name)) addOpt(valSel, clause.name, clause.name);
            for (const item of list) addOpt(valSel, item, item);
            valSel.value = clause.name || list[0];
            if (!clause.name) clause.name = valSel.value;
            valSel.onchange = () => { clause.name = valSel.value; emit(); };
            row.append(valSel);
          } else {
            const valInp = el("input", "ui-field qb-rel-val");
            valInp.type = "text"; valInp.autocomplete = "off";
            valInp.placeholder = rel?.label || "Name";
            valInp.setAttribute("aria-label", (rel?.label || "Relation") + " value");
            valInp.value = clause.name ?? "";
            valInp.oninput = () => { clause.name = valInp.value; emit(); };
            row.append(valInp);
          }
        } else if (clause.type === "boolean") {
          const fieldSel = el("select", "ui-field qb-field");
          fieldSel.setAttribute("aria-label", "Flag field");
          const pool = boolFields.length ? boolFields : fields;
          const opts = pool.includes(clause.field) ? pool : [clause.field, ...pool];
          for (const f of opts) if (f) addOpt(fieldSel, f, f);
          fieldSel.value = clause.field || opts[0] || "";
          fieldSel.onchange = () => { clause.field = fieldSel.value; emit(); };
          row.append(fieldSel);
        } else {
          const rawInp = el("input", "ui-field qb-raw");
          rawInp.type = "text"; rawInp.autocomplete = "off";
          rawInp.setAttribute("aria-label", "Raw condition");
          rawInp.value = clause.source ?? "";
          rawInp.oninput = () => { clause.source = rawInp.value; emit(); };
          row.append(rawInp);
        }

        const rmBtn = el("button", "ui-button ui-close qb-remove", "×");
        rmBtn.type = "button";
        rmBtn.dataset.variant = "quiet";
        rmBtn.dataset.size = "sm";
        rmBtn.title = "Remove condition";
        rmBtn.setAttribute("aria-label", "Remove condition");
        rmBtn.onclick = () => {
          state.clauses.splice(idx, 1);
          paintClauses(state.clauses.length ? {row: Math.min(idx, state.clauses.length - 1), sel: ".qb-remove"} : {el: addBtn});
          emit();
        };
        row.append(rmBtn);
        clausesEl.append(row);
      });
      if (previewEl) previewEl.textContent = serialize(state, {project});

      if (focusTarget) {
        const target = focusTarget.el || clausesEl.children[focusTarget.row]?.querySelector(focusTarget.sel);
        target?.focus?.();
      }
    }

    const setComb = c => {
      state.combinator = c;
      andBtn.setAttribute("aria-pressed", String(c !== "or"));
      orBtn.setAttribute("aria-pressed", String(c === "or"));
      emit();
    };
    kindSel.onchange = () => { state.kind = kindSel.value; paintClauses(); emit(); };
    andBtn.onclick = () => setComb("and");
    orBtn.onclick = () => setComb("or");
    addBtn.onclick = () => {
      const fields = fieldsForKind(state.kind, getProject());
      state.clauses.push({type: "compare", negated: false, field: fields[0] || "name", op: "=", value: "", unit: ""});
      paintClauses({row: state.clauses.length - 1, sel: ".qb-val"});
      emit();
    };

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
      root,
      syncFromText,
      setEntities(next) { customEntities = next || null; loadEntities(); paintClauses(); },
      refresh() { loadEntities(); paintClauses(); },
      model: () => ({kind: state.kind, combinator: state.combinator, clauses: state.clauses.map(c => ({...c}))}),
      dispose() { root.remove(); }
    };
  }

  return Object.freeze({KINDS, OPERATORS, RELATIONS, UNITS, fieldsForKind, entitiesOf, parse, serialize, mount});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleQueryBuilder;
