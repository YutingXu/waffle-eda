"use strict";
if (!globalThis.WaffleDesignQueryParser && typeof require === "function") require("./design-query-parser.js");
// Visual Query Builder over Waffle's native design query language
// (WaffleDesignQueryParser). Mounted in the Query panel (query-ui.js) and the
// Rules Editor custom scope field (query.js scopeField).
//
// Scope: non-geometric clauses (object kind, field comparisons with units,
// boolean predicates, and membership relations: in net/class/component/pair/
// signal/tag, on layer). Geometric predicates ("inside a polygon", "touches a
// room") wait for #292 and are intentionally excluded from builder presets.
//
// Pure DOM-free API:
//   WaffleQueryBuilder.KINDS
//   WaffleQueryBuilder.OPERATORS
//   WaffleQueryBuilder.RELATIONS
//   WaffleQueryBuilder.UNITS
//   WaffleQueryBuilder.fieldsForKind(kind, project)
//   WaffleQueryBuilder.entitiesOf(project, doc)
//   WaffleQueryBuilder.parse(source) -> {ok, kind, combinator, clauses, diagnostics?}
//   WaffleQueryBuilder.serialize(model) -> string
//   WaffleQueryBuilder.mount(container, options) -> {syncFromText, setEntities, model, dispose}
globalThis.WaffleQueryBuilder = (() => {
  const G = globalThis;

  const KINDS = Object.freeze([
    ["object", "Any object"],
    ["part", "Component / Part"],
    ["resistor", "Resistor"],
    ["capacitor", "Capacitor"],
    ["inductor", "Inductor"],
    ["led", "LED"],
    ["track", "Track"],
    ["arc", "Arc"],
    ["via", "Via"],
    ["pad", "Pad"],
    ["pin", "Pin"],
    ["hole", "Hole"],
    ["net", "Net"],
    ["polygon", "Polygon"],
    ["region", "Region"],
    ["fill", "Fill"],
    ["text", "Text"],
    ["label", "Label"],
    ["wire", "Wire"],
    ["bus", "Bus"],
    ["netlabel", "Net label"],
    ["port", "Port"],
    ["power", "Power port"],
    ["keepout", "Keepout"],
    ["signal", "Signal"],
    ["tag", "Tag"]
  ]);

  const OPERATORS = Object.freeze([
    ["=", "equals (=)"],
    ["!=", "does not equal (!=)"],
    ["<", "less than (<)"],
    ["<=", "at most (<=)"],
    [">", "greater than (>)"],
    [">=", "at least (>=)"],
    ["like", "matches pattern (like)"]
  ]);

  // Membership relations supported without geometric predicates (#292).
  const RELATIONS = Object.freeze([
    {family: "net", label: "In net", keyword: "in net", entityKey: "nets"},
    {family: "netclass", label: "In net class", keyword: "in class", entityKey: "netClasses"},
    {family: "layer", label: "On layer", keyword: "on layer", entityKey: "layers"},
    {family: "component", label: "In component", keyword: "in component", entityKey: "components"},
    {family: "componentclass", label: "In component class", keyword: "in component class", entityKey: "componentClasses"},
    {family: "diffpair", label: "In diff pair", keyword: "in pair", entityKey: "diffPairs"},
    {family: "diffpairclass", label: "In diff pair class", keyword: "in pair class", entityKey: "diffPairClasses"},
    {family: "signal", label: "In signal", keyword: "in signal", entityKey: "signals"},
    {family: "tag", label: "In tag", keyword: "in tag", entityKey: "tags"},
    {family: "xsignal", label: "In xSignal", keyword: "in xsignal", entityKey: "xsignals"},
    {family: "xsignalclass", label: "In xSignal class", keyword: "in xsignal class", entityKey: "xsignalClasses"}
  ]);
  const RELATION_BY_FAMILY = new Map(RELATIONS.map(r => [r.family, r]));

  const UNITS = Object.freeze(["", "mm", "mil", "um", "Ω", "kΩ", "MΩ", "pF", "nF", "µF", "mF", "nH", "µH", "mH", "V", "mV", "A", "mA", "Hz", "kHz", "MHz", "GHz", "ps", "ns"]);

  const DEFAULT_FIELDS = {
    track: ["width", "length", "layer", "net.name", "locked"],
    arc: ["width", "radius", "layer", "net.name", "locked"],
    via: ["diameter", "drill", "net.name", "locked"],
    pad: ["width", "height", "drill", "layer", "net.name", "number", "shape"],
    hole: ["drill", "x", "y"],
    part: ["designator", "value", "footprint", "layer", "x", "y", "rotation", "height"],
    resistor: ["designator", "value", "footprint", "layer"],
    capacitor: ["designator", "value", "footprint", "layer"],
    inductor: ["designator", "value", "footprint", "layer"],
    led: ["designator", "value", "footprint", "layer"],
    net: ["name", "length"],
    polygon: ["name", "net.name", "layer", "shelved"],
    text: ["text", "layer", "height"],
    label: ["text", "layer"],
    wire: ["net.name"],
    object: ["name", "designator", "value", "layer", "net.name", "width", "length", "x", "y"]
  };

  function fieldsForKind(kind, project) {
    const seen = new Set();
    const out = [];
    const add = id => {
      if (!id || typeof id !== "string" || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    };
    for (const f of DEFAULT_FIELDS[kind] || DEFAULT_FIELDS.object) add(f);
    try {
      const QF = G.WaffleQueryFields;
      if (QF?.complete && project) {
        for (const entry of QF.complete(project, {kind, prefix: ""}) || []) {
          add(typeof entry === "string" ? entry : entry?.id);
        }
      }
    } catch { /* optional field index */ }
    return out;
  }

  function entitiesOf(project, doc) {
    const merge = (...lists) => {
      const seen = new Set(), out = [];
      for (const list of lists) {
        for (const raw of list || []) {
          if (typeof raw !== "string") continue;
          const v = raw.trim();
          if (!v || seen.has(v.toLowerCase())) continue;
          seen.add(v.toLowerCase());
          out.push(v);
        }
      }
      return out.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    };
    const board = doc?.kind === "pcb" ? doc : (project?.documents || []).find(d => d?.kind === "pcb");
    const items = board?.items || [];
    const nets = [], components = [], layers = new Set(["Top", "Bottom"]);
    for (const i of items) {
      if (i.net) nets.push(i.net);
      if (i.layer) layers.add(i.layer);
      if (i.kind === "part") {
        if (i.ref) components.push(i.ref);
        for (const n of Object.values(i.pinNets || {})) if (n) nets.push(n);
      }
    }
    let rules = null;
    try { rules = board && G.WaffleRules?.effective ? G.WaffleRules.effective(board, project) : null; } catch { rules = null; }
    let compClasses = [];
    try { compClasses = board && G.WaffleComponentClasses?.names ? G.WaffleComponentClasses.names(board) : []; } catch { compClasses = []; }
    let signals = [], tags = [];
    try {
      const sm = G.WaffleSignals?.model?.(project, board);
      if (sm) {
        signals = (sm.signals || []).map(s => s.name);
        tags = (sm.store?.tags || []).map(t => t.name);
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
      xsignals: [],
      xsignalClasses: []
    };
  }

  // Quote an identifier/name if it contains spaces, punctuation, or starts with a digit.
  function formatName(name) {
    const s = String(name ?? "").trim();
    if (!s) return '""';
    if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(s) && !/^(and|or|not|where|in|on|near|like)$/i.test(s)) return s;
    return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }

  function splitValueUnit(raw) {
    const s = String(raw ?? "").trim();
    const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([A-Za-zΩµμ]+)?$/i.exec(s);
    if (m) {
      const unit = m[2] || "";
      if (!unit || UNITS.includes(unit)) return {value: m[1], unit};
    }
    return {value: s, unit: ""};
  }

  function formatCompareValue(value, unit, op) {
    const v = String(value ?? "").trim();
    const u = String(unit ?? "").trim();
    if (!v) return '""';
    if (op === "like") return formatName(v);
    if (u) return v + " " + u;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(v)) return v;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)\s*[A-Za-zΩµμ]+$/.test(v)) return v;
    if (/^(true|false)$/i.test(v)) return v.toLowerCase();
    return formatName(v);
  }

  function astNodeToClause(node, source) {
    if (!node) return null;
    if (node.type === "not") {
      const inner = astNodeToClause(node.arg, source);
      if (inner && !inner.negated) return {...inner, negated: true};
      return {type: "raw", negated: false, source: source.slice(node.span[0], node.span[1])};
    }
    if (node.type === "compare" && node.field) {
      const isQuotedText = node.right?.type === "text";
      const parsed = isQuotedText ? {value: String(node.value ?? ""), unit: ""} : splitValueUnit(node.right?.source ?? node.value);
      return {
        type: "compare",
        negated: false,
        field: node.field,
        op: node.op === "like case" ? "like" : node.op,
        value: parsed.value,
        unit: parsed.unit
      };
    }
    if (node.type === "relation" && RELATION_BY_FAMILY.has(node.family)) {
      return {
        type: "relation",
        negated: false,
        family: node.family,
        name: String(node.name ?? "")
      };
    }
    if (node.type === "boolean") {
      return {type: "boolean", negated: false, field: node.field};
    }
    return {type: "raw", negated: false, source: source.slice(node.span[0], node.span[1])};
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
    let combinator = "and";
    let nodes = [res.ast];
    if (res.ast.type === "and" || res.ast.type === "or") {
      combinator = res.ast.type;
      nodes = res.ast.args;
    }
    const clauses = nodes.map(n => astNodeToClause(n, trimmed)).filter(Boolean);
    return {ok: true, kind, combinator, clauses};
  }

  function serializeClause(clause) {
    if (!clause) return "";
    let body = "";
    if (clause.type === "compare") {
      if (!clause.field) return "";
      body = clause.field + " " + (clause.op || "=") + " " + formatCompareValue(clause.value, clause.unit, clause.op);
    } else if (clause.type === "relation") {
      const rel = RELATION_BY_FAMILY.get(clause.family);
      if (!rel || !String(clause.name ?? "").trim()) return "";
      body = rel.keyword + " " + formatName(clause.name);
    } else if (clause.type === "boolean") {
      if (!clause.field) return "";
      body = clause.field;
    } else if (clause.type === "raw") {
      body = String(clause.source ?? "").trim();
    }
    if (!body) return "";
    return clause.negated ? "not " + (body.includes(" ") && clause.type === "compare" ? "(" + body + ")" : body) : body;
  }

  function serialize(model) {
    const kind = model?.kind || "object";
    const parts = (model?.clauses || []).map(serializeClause).filter(Boolean);
    if (!parts.length) return kind;
    const comb = model?.combinator === "or" ? " or " : " and ";
    const firstIsRel = model.clauses.find(c => serializeClause(c))?.type === "relation" && !model.clauses.find(c => serializeClause(c))?.negated;
    return kind + (firstIsRel && parts.length === 1 ? " " : " where ") + parts.join(comb);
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

    let state = {kind: "object", combinator: "and", clauses: []};
    let entities = options.entities ? (typeof options.entities === "function" ? options.entities() : options.entities) : entitiesOf(options.project, options.doc);
    let syncing = false;

    const root = el("div", "qb-root");
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Visual query builder");

    const top = el("div", "qb-top");
    const kindLabel = el("label", "qb-inline-label");
    kindLabel.append(el("span", "qb-caption", "Find"));
    const kindSel = el("select", "ui-field qb-kind");
    kindSel.setAttribute("aria-label", "Object kind");
    for (const [k, lbl] of KINDS) kindSel.add(new Option(lbl, k));
    kindLabel.append(kindSel);

    const combGroup = el("div", "ui-segmented qb-comb");
    combGroup.setAttribute("role", "group");
    combGroup.setAttribute("aria-label", "Combine conditions");
    const andBtn = el("button", "ui-button", "All (AND)");
    const orBtn = el("button", "ui-button", "Any (OR)");
    andBtn.type = orBtn.type = "button";
    andBtn.dataset.size = orBtn.dataset.size = "sm";
    combGroup.append(andBtn, orBtn);

    const addBtn = el("button", "ui-button", "Add condition");
    addBtn.type = "button";
    addBtn.dataset.variant = "secondary";
    addBtn.dataset.size = "sm";

    top.append(kindLabel, combGroup, addBtn);

    const clausesEl = el("div", "qb-clauses");
    const previewEl = el("code", "ui-code qb-preview");

    root.append(top, clausesEl, previewEl);
    container.replaceChildren(root);

    function emit() {
      const text = serialize(state);
      previewEl.textContent = text;
      if (!syncing) options.onChange?.(text, state);
    }

    function refreshEntities() {
      if (typeof options.entities === "function") entities = options.entities();
      else if (options.project || options.doc) entities = entitiesOf(options.project, options.doc);
    }

    function defaultClause() {
      const fields = fieldsForKind(state.kind, options.project);
      return {type: "compare", negated: false, field: fields[0] || "name", op: "=", value: "", unit: ""};
    }

    function paintClauses() {
      refreshEntities();
      kindSel.value = KINDS.some(([k]) => k === state.kind) ? state.kind : "object";
      andBtn.setAttribute("aria-pressed", String(state.combinator !== "or"));
      orBtn.setAttribute("aria-pressed", String(state.combinator === "or"));
      clausesEl.replaceChildren();

      if (!state.clauses.length) {
        clausesEl.append(el("p", "qb-empty", "No conditions yet — matches every " + state.kind + ". Click Add condition to narrow the scope."));
        previewEl.textContent = serialize(state);
        return;
      }

      const fields = fieldsForKind(state.kind, options.project);

      state.clauses.forEach((clause, idx) => {
        const row = el("div", "qb-row");

        const notBtn = el("button", "ui-button qb-not", "Not");
        notBtn.type = "button";
        notBtn.dataset.variant = "quiet";
        notBtn.dataset.size = "sm";
        notBtn.setAttribute("aria-pressed", String(!!clause.negated));
        notBtn.title = "Negate this condition";
        notBtn.onclick = () => { clause.negated = !clause.negated; notBtn.setAttribute("aria-pressed", String(clause.negated)); emit(); };

        const modeSel = el("select", "ui-field qb-mode");
        modeSel.setAttribute("aria-label", "Condition type");
        modeSel.add(new Option("Field", "compare"));
        for (const r of RELATIONS) modeSel.add(new Option(r.label, "rel:" + r.family));
        if (clause.type === "raw") modeSel.add(new Option("Expression", "raw"));
        modeSel.value = clause.type === "relation" ? "rel:" + clause.family : clause.type === "raw" ? "raw" : "compare";

        modeSel.onchange = () => {
          const val = modeSel.value;
          if (val === "compare") {
            state.clauses[idx] = {type: "compare", negated: !!clause.negated, field: fields[0] || "name", op: "=", value: "", unit: ""};
          } else if (val.startsWith("rel:")) {
            const fam = val.slice(4);
            const rel = RELATION_BY_FAMILY.get(fam);
            const list = entities?.[rel?.entityKey] || [];
            state.clauses[idx] = {type: "relation", negated: !!clause.negated, family: fam, name: list[0] || ""};
          }
          paintClauses();
          emit();
        };

        row.append(notBtn, modeSel);

        if (clause.type === "compare") {
          const fieldSel = el("select", "ui-field qb-field");
          fieldSel.setAttribute("aria-label", "Field");
          const opts = fields.includes(clause.field) ? fields : [clause.field, ...fields];
          for (const f of opts) if (f) fieldSel.add(new Option(f, f));
          fieldSel.value = clause.field || opts[0] || "";
          fieldSel.onchange = () => { clause.field = fieldSel.value; emit(); };

          const opSel = el("select", "ui-field qb-op");
          opSel.setAttribute("aria-label", "Operator");
          for (const [op, lbl] of OPERATORS) opSel.add(new Option(lbl, op));
          opSel.value = OPERATORS.some(([op]) => op === clause.op) ? clause.op : "=";
          opSel.onchange = () => { clause.op = opSel.value; emit(); };

          const valInp = el("input", "ui-field qb-val");
          valInp.type = "text";
          valInp.autocomplete = "off";
          valInp.placeholder = "Value";
          valInp.setAttribute("aria-label", "Comparison value");
          valInp.value = clause.value ?? "";
          valInp.oninput = () => { clause.value = valInp.value; emit(); };

          const unitSel = el("select", "ui-field qb-unit");
          unitSel.setAttribute("aria-label", "Unit");
          for (const u of UNITS) unitSel.add(new Option(u || "—", u));
          unitSel.value = UNITS.includes(clause.unit || "") ? (clause.unit || "") : "";
          unitSel.onchange = () => { clause.unit = unitSel.value; emit(); };

          row.append(fieldSel, opSel, valInp, unitSel);
        } else if (clause.type === "relation") {
          const rel = RELATION_BY_FAMILY.get(clause.family);
          const list = entities?.[rel?.entityKey] || [];
          if (list.length) {
            const valSel = el("select", "ui-field qb-rel-val");
            valSel.setAttribute("aria-label", rel.label + " value");
            if (clause.name && !list.includes(clause.name)) valSel.add(new Option(clause.name, clause.name));
            for (const item of list) valSel.add(new Option(item, item));
            valSel.value = clause.name || list[0];
            if (!clause.name) clause.name = valSel.value;
            valSel.onchange = () => { clause.name = valSel.value; emit(); };
            row.append(valSel);
          } else {
            const valInp = el("input", "ui-field qb-rel-val");
            valInp.type = "text";
            valInp.autocomplete = "off";
            valInp.placeholder = rel?.label || "Name";
            valInp.setAttribute("aria-label", (rel?.label || "Relation") + " value");
            valInp.value = clause.name ?? "";
            valInp.oninput = () => { clause.name = valInp.value; emit(); };
            row.append(valInp);
          }
        } else if (clause.type === "boolean") {
          const fieldSel = el("select", "ui-field qb-field");
          fieldSel.setAttribute("aria-label", "Boolean field");
          const opts = fields.includes(clause.field) ? fields : [clause.field, ...fields];
          for (const f of opts) if (f) fieldSel.add(new Option(f, f));
          fieldSel.value = clause.field || "";
          fieldSel.onchange = () => { clause.field = fieldSel.value; emit(); };
          row.append(fieldSel);
        } else {
          const rawInp = el("input", "ui-field qb-raw");
          rawInp.type = "text";
          rawInp.autocomplete = "off";
          rawInp.setAttribute("aria-label", "Raw condition");
          rawInp.value = clause.source ?? "";
          rawInp.oninput = () => { clause.source = rawInp.value; emit(); };
          row.append(rawInp);
        }

        const rmBtn = el("button", "ui-close qb-remove", "×");
        rmBtn.type = "button";
        rmBtn.setAttribute("aria-label", "Remove condition");
        rmBtn.onclick = () => {
          state.clauses.splice(idx, 1);
          paintClauses();
          emit();
        };
        row.append(rmBtn);
        clausesEl.append(row);
      });
      previewEl.textContent = serialize(state);
    }

    kindSel.onchange = () => {
      state.kind = kindSel.value;
      paintClauses();
      emit();
    };
    andBtn.onclick = () => { state.combinator = "and"; paintClauses(); emit(); };
    orBtn.onclick = () => { state.combinator = "or"; paintClauses(); emit(); };
    addBtn.onclick = () => {
      state.clauses.push(defaultClause());
      paintClauses();
      emit();
    };

    function syncFromText(text) {
      const parsed = parse(text);
      if (!parsed.ok) return false;
      syncing = true;
      state = {kind: parsed.kind, combinator: parsed.combinator, clauses: parsed.clauses};
      paintClauses();
      syncing = false;
      return true;
    }

    if (options.initialSource) syncFromText(options.initialSource);
    else paintClauses();

    return {
      root,
      syncFromText,
      setEntities(next) { entities = next; paintClauses(); },
      model: () => ({kind: state.kind, combinator: state.combinator, clauses: state.clauses.map(c => ({...c}))}),
      dispose() { root.remove(); }
    };
  }

  return Object.freeze({KINDS, OPERATORS, RELATIONS, UNITS, fieldsForKind, entitiesOf, parse, serialize, mount});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleQueryBuilder;
