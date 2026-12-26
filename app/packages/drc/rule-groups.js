"use strict";
// Board rule sets (Altium 26 "Design Rule Sets"): the rules of one board are grouped into
// named sets that can be created, duplicated, renamed, enabled or disabled, deleted, imported
// and exported. Disabled sets are not checked (batch and online DRC) and routers do not use
// them; priorities stay global, so the rule that wins among the enabled sets is the same one
// that would win with every set enabled. DRC violations, the DRC report, the Messages panel
// and MCP name the set a rule came from.
//
// Stored in the board rules (rules.js, format 1.3):
//   rules.ruleSets = [{name, enabled, description?}]   ("Default" holds rules without a set)
//   rule.set       = set name (omitted for the Default set)
// A board without rules.ruleSets has every rule in the enabled Default set, exactly as before.
//
// Library sets (project.ruleSets, rule-sets.js) are reusable templates; "Add to board" turns
// one into a board set. Files use the rule-set file format of rule-sets.js
// ({format:"atrium-rule-set", version:1, name, rules}), so one export can be imported either
// as a board set or as a library set.
//
//   WaffleRuleGroups.list(rules)                       -> [{name, enabled, description, count, isDefault}]
//   create / duplicate / setEnabled / rename / remove / assign / addSet / importText / exportText
//   WaffleRuleGroups.edit(doc, project, fn)            -> runs fn(rules) on the board rules, stores them normalised
//   WaffleRuleGroups.headless(project, doc, a)         -> MCP command board_rule_sets
//   WaffleRuleGroups.section(o)                        -> the "Sets on this board" part of Design › Rule sets…
globalThis.WaffleRuleGroups = (() => {
  const DEFAULT = "Default", MAX = 200;
  const fail = m => { throw Object.assign(Error(m), {quiet:true}); }; // a refusal: the caller shows the reason
  const R = () => globalThis.WaffleRules || fail("Design rules are unavailable in this build.");
  const lower = s => String(s || "").toLowerCase();
  const setOf = r => r?.set || DEFAULT;
  const clone = v => JSON.parse(JSON.stringify(v));
  const validName = s => typeof s === "string" && !!s.trim() && s === s.trim() && s.length <= 128 && !/[\u0000-\u001f]/.test(s);
  const newId = () => globalThis.Waffle.id();

  function ensure(rules) {
    if (!Array.isArray(rules.ruleSets) || !rules.ruleSets.length) rules.ruleSets = [{name: DEFAULT, enabled: true}];
    if (!rules.ruleSets.some(s => lower(s.name) === lower(DEFAULT))) rules.ruleSets.unshift({name: DEFAULT, enabled: true});
    return rules.ruleSets;
  }
  const find = (rules, name) => (rules.ruleSets || []).find(s => lower(s.name) === lower(name)) || null;
  function need(rules, name) {
    if (lower(name) === lower(DEFAULT) && !find(rules, DEFAULT)) ensure(rules);
    return find(rules, name) || fail("The board has no rule set named " + name + ".");
  }
  function list(rules) {
    const counts = new Map();
    for (const r of rules.list || []) counts.set(lower(setOf(r)), (counts.get(lower(setOf(r))) || 0) + 1);
    const sets = rules.ruleSets?.length ? rules.ruleSets : [{name: DEFAULT, enabled: true}];
    return sets.map(s => ({name: s.name, enabled: s.enabled !== false, description: s.description || "", count: counts.get(lower(s.name)) || 0, isDefault: lower(s.name) === lower(DEFAULT)}));
  }
  function checkNew(rules, name) {
    if (!validName(name)) fail("A rule set needs a name of up to 128 characters without leading or trailing spaces.");
    if (find(rules, name) || (!rules.ruleSets?.length && lower(name) === lower(DEFAULT))) fail("A rule set named " + name + " already exists.");
    if ((rules.ruleSets?.length || 1) >= MAX) fail("A board holds at most " + MAX + " rule sets.");
  }
  function create(rules, name, o = {}) {
    checkNew(rules, name);
    ensure(rules);
    const s = {name, enabled: o.enabled !== false};
    if (o.description) s.description = String(o.description).slice(0, 4000);
    rules.ruleSets.push(s);
    return s;
  }
  // A rule name not used yet: "Clearance (Copy)", "Clearance (Copy) 2", …
  function uniqueName(rules, base, taken) {
    const used = taken || new Set((rules.list || []).map(r => lower(r.name)));
    let n = base.slice(0, 128), k = 2;
    while (used.has(lower(n))) n = (base.slice(0, 120) + " " + k++).slice(0, 128);
    used.add(lower(n));
    return n;
  }
  // Copies of rules join the end of each type's priority order, so existing rules keep
  // their precedence over them.
  function addRules(rules, incoming, setName, suffix) {
    const taken = new Set((rules.list || []).map(r => lower(r.name)));
    const lowest = new Map();
    for (const r of rules.list) lowest.set(r.type, Math.max(lowest.get(r.type) || 0, r.priority || 0));
    const added = [];
    for (const src of incoming.slice().sort((a, b) => (a.priority || 0) - (b.priority || 0))) {
      if (!R().types[src.type]) continue;
      const {label, m1, m2, set, ...plainRule} = src;
      const r = {...clone(plainRule), id: newId(), name: uniqueName(rules, src.name, taken)};
      if (suffix && lower(r.name) !== lower(src.name)) r.name = uniqueName(rules, (src.name + " (" + suffix + ")").slice(0, 128), taken);
      r.priority = (lowest.get(r.type) || 0) + 1; lowest.set(r.type, r.priority);
      if (lower(setName) !== lower(DEFAULT)) r.set = setName; else delete r.set;
      rules.list.push(r); added.push(r);
    }
    return added;
  }
  function freeName(rules, base) {
    let n = base.slice(0, 128), k = 2;
    while (find(rules, n) || (!rules.ruleSets?.length && lower(n) === lower(DEFAULT))) n = (base.slice(0, 120) + " " + k++).slice(0, 128);
    return n;
  }
  // The copy starts disabled (both enabled would report every violation twice); enable it to switch.
  function duplicate(rules, name, newName, o = {}) {
    const from = need(rules, name), to = newName ? newName : freeName(rules, from.name + " copy");
    const copy = create(rules, to, {enabled: o.enabled === true, description: from.description});
    addRules(rules, rules.list.filter(r => lower(setOf(r)) === lower(from.name)), copy.name, copy.name);
    return copy;
  }
  function setEnabled(rules, name, on) { const s = need(rules, name); s.enabled = !!on; return s; }
  function rename(rules, name, next) {
    const s = need(rules, name);
    if (lower(s.name) === lower(DEFAULT)) fail("The Default set holds rules without a set and keeps its name.");
    if (lower(next) !== lower(s.name)) checkNew(rules, next);
    else if (!validName(next)) fail("A rule set needs a name.");
    for (const r of rules.list) if (lower(r.set) === lower(s.name)) r.set = next;
    s.name = next;
    return s;
  }
  // keepRules: the set's rules move to Default; otherwise they are deleted with it.
  function remove(rules, name, o = {}) {
    const s = need(rules, name);
    if (lower(s.name) === lower(DEFAULT)) fail("The Default set cannot be deleted. Disable it instead.");
    const mine = r => lower(r.set) === lower(s.name);
    const n = rules.list.filter(mine).length;
    if (o.keepRules) { for (const r of rules.list) if (mine(r)) delete r.set; }
    else rules.list = rules.list.filter(r => !mine(r));
    rules.ruleSets = rules.ruleSets.filter(x => x !== s);
    return {removed: s.name, rules: n, kept: !!o.keepRules};
  }
  function assign(rules, ids, name) {
    const s = need(rules, name), want = new Set(ids);
    let n = 0;
    for (const r of rules.list) if (want.has(r.id) || want.has(r.name)) { if (lower(s.name) === lower(DEFAULT)) delete r.set; else r.set = s.name; n++; }
    if (!n) fail("None of the given rules are on this board.");
    return n;
  }
  // Classes the incoming rules may scope that the board does not define yet.
  function mergeDesign(rules, src) {
    for (const key of ["netClasses", "diffPairClasses"]) for (const [k, v] of Object.entries(src?.[key] || {})) {
      rules[key] ||= {};
      if (!Object.prototype.hasOwnProperty.call(rules[key], k)) rules[key][k] = [...v];
    }
  }
  // A library set ({name, rules}) as a new board set.
  function addSet(rules, set, o = {}) {
    const name = freeName(rules, o.name || set.name);
    const s = create(rules, name, {enabled: o.enabled !== false, description: set.description});
    const src = R().migrate(clone(set.rules));
    mergeDesign(rules, src);
    const added = addRules(rules, src.list, s.name, s.name);
    return {set: s, rules: added.length};
  }
  function importText(rules, text, fileName = "", o = {}) {
    const RS = globalThis.WaffleRuleSets || fail("Rule set files need rule-sets.js.");
    return RS.importText(text, fileName).map(set => addSet(rules, set, o));
  }
  // One set (its rules, with the classes their scopes name) in the rule-set file format.
  function exportSet(rules, name) {
    const s = need(rules, name);
    const list = rules.list.filter(r => lower(setOf(r)) === lower(s.name)).map(({set, ...r}) => clone(r));
    const out = {format: "atrium-rules", version: 2, units: "mm", list};
    for (const key of ["netClasses", "diffPairClasses"]) if (rules[key] && Object.keys(rules[key]).length) out[key] = clone(rules[key]);
    return {name: s.name, ...(s.description ? {description: s.description} : {}), source: "board-rule-set", rules: R().normalize(out)};
  }
  function exportText(rules, names) {
    const RS = globalThis.WaffleRuleSets || fail("Rule set files need rule-sets.js.");
    return RS.exportText((Array.isArray(names) ? names : [names]).map(n => exportSet(rules, n)));
  }
  // Run fn on a working copy of the board rules; store the result normalised and checked.
  function edit(doc, project, fn) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to edit its rule sets.");
    const rules = clone(R().effective(doc, project)), out = fn(rules);
    R().store(doc, project, rules, undefined, {alone:true}); // the sets of one board: the others keep the rules they share with it
    return out;
  }

  // ---------------------------------------------------------------- MCP (board_rule_sets)
  function headless(project, doc, a = {}) {
    const op = a.op || "list", rules = () => R().effective(doc, project);
    const summary = () => ({document_id: doc.id, sets: list(rules()).map(s => ({name: s.name, enabled: s.enabled, rules: s.count, default: s.isDefault, ...(s.description ? {description: s.description} : {})}))});
    if (op === "list") {
      const r = rules(), out = summary();
      if (a.name) out.rules = r.list.filter(x => lower(setOf(x)) === lower(need(r, a.name).name)).map(x => ({id: x.id, name: x.name, type: x.type, priority: x.priority, enabled: x.enabled}));
      return out;
    }
    if (op === "export") return {document_id: doc.id, text: exportText(rules(), a.names || (a.name ? [a.name] : list(rules()).map(s => s.name)))};
    const res = edit(doc, project, r => {
      switch (op) {
        case "create": return {created: create(r, a.name, {enabled: a.enabled, description: a.description}).name};
        case "duplicate": return {created: duplicate(r, a.name, a.new_name, {enabled: a.enabled}).name};
        case "enable": return {enabled: setEnabled(r, a.name, true).name};
        case "disable": return {disabled: setEnabled(r, a.name, false).name};
        case "rename": return {renamed: rename(r, a.name, a.new_name).name};
        case "delete": return remove(r, a.name, {keepRules: !!a.keep_rules});
        case "assign": return {moved: assign(r, a.rules || [], a.name), to: a.name};
        case "import": return {imported: importText(r, a.text, a.file_name || "", {enabled: a.enabled}).map(x => ({name: x.set.name, rules: x.rules}))};
        case "add_library": {
          const RS = globalThis.WaffleRuleSets || fail("Library rule sets need rule-sets.js."), set = RS.get(project, a.name) || fail("No library rule set is named " + a.name + ".");
          const x = addSet(r, set, {name: a.new_name, enabled: a.enabled}); return {added: x.set.name, rules: x.rules};
        }
        default: fail("Unknown operation " + op + ".");
      }
      return null;
    });
    return {...summary(), op, ...res};
  }

  // ---------------------------------------------------------------- dialog section
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  // A rule's constraints in the rule sets' tables: R().constraintLabel's "key value · key value" with the sets' short
  // words (Min, Max, Pref, Disallowed), two lines at most with the whole text as the tooltip (rule-sets.css).
  function formatConstraint(r, unit) {
    const raw = R().constraintLabel(r, unit);
    if (raw === "No attributes") return el("span", "All nets routed", "rset-type");
    const clean = raw
      .replace(/\bMinimum\s+\w+\s+(?=[\d.-])/gi, "Min ")
      .replace(/\bMaximum\s+\w+\s+(?=[\d.-])/gi, "Max ")
      .replace(/\bPreferred\s+\w+\s+(?=[\d.-])/gi, "Pref ")
      .replace(/\bAllow short circuit No\b/gi, "Disallowed")
      .replace(/\bAllow short circuit Yes\b/gi, "Allowed")
      .replace(/\bTopology /gi, "");
    return el("span", clean, "rset-constraint", {title: clean});
  }
  // o: {ctx, kit, project(), board(), say(text), onChange(), onCount(n)}; o.ctx.edit wraps each change in one undo step;
  // kit is WaffleUIKit, which the dialog loaded.
  function section(o) {
    // The manager's side list (Variant management's shape): its heading with + (a new set named in place) and the ⋯
    // menu; each set's row has its enabled box, its count and its commands in its context menu.
    const K = o.kit, unit = R().units.initial(o.ctx);
    // The split is the section itself, so the dialog's body takes it edge to edge.
    const root = el("section", null, "ui-split-manager rgrp", {"aria-label": "Rule sets on this board"}), split = root;
    const side = el("div", null, "ui-manager-side");
    const moreBtn = K.iconButton("more", "Board set actions", {size: "sm"});
    moreBtn.dataset.menuIndicator = "custom";
    const items = K.list([], {label: "Board rule sets"});
    const addBtn = K.iconButton("plus", "New rule set", {size: "sm", run: () => addSet()});
    side.append(K.section("Sets on board", {quiet: true, actions: [addBtn, moreBtn]}, items));

    const detail = el("div", null, "ui-manager-main");
    split.append(side, detail);

    let selected = null, filterQuery = "";
    const rules = () => R().effective(o.board(), o.project());
    const run = (fn, done) => { try { let out; Waffle.editOrThrow(o.ctx, () => { out = edit(o.board(), o.project(), fn); }, undefined, [{fields: ["rules"]}]); if (done) o.say(done(out)); paint(); o.onChange?.(); } catch (e) { o.say(e.message); } };
    // A name for a new or renamed set: why it is refused, or nothing (rule-groups' own checks, as create and rename make).
    const refused = (name, except) => {
      if (!validName(name)) return "A rule set needs a name of up to 128 characters without leading or trailing spaces.";
      if (lower(name) !== lower(except || "") && (find(rules(), name) || lower(name) === lower(DEFAULT))) return "A rule set named " + name + " already exists.";
      return null;
    };
    const rowOf = name => [...items.children].find(r => r.dataset.set === name);
    async function addSet() {
      const sets = list(rules());
      if ((rules().ruleSets?.length || 1) >= MAX) { o.say("A board holds at most " + MAX + " rule sets."); return; }
      let n = sets.length + 1; while (sets.some(x => lower(x.name) === lower("Set " + n))) n++;
      const row = K.row({title: "Set " + n}); items.append(row);
      const name = await K.nameRow(row, {label: "Rule set name", validate: refused});
      row.remove();
      if (name == null) { addBtn.focus(); return; }
      run(r => create(r, name).name, x => { selected = x; return "Created rule set " + x + "."; });
      rowOf(selected)?.focus();
    }
    async function renameSet(s) {
      const row = rowOf(s.name); if (!row || s.isDefault) return;
      const name = await K.nameRow(row, {label: "Rule set name", validate: n => refused(n, s.name)});
      if (name == null || name === s.name) return;
      run(r => rename(r, s.name, name).name, x => { selected = x; return "Renamed to " + x + "."; });
      rowOf(selected)?.focus();
    }
    const duplicateSet = s => run(r => duplicate(r, s.name).name, x => { selected = x; return "Duplicated as " + x + " (disabled; enable it to use it)."; });
    const deleteSet = s => {
      if (s.isDefault) { o.say("The Default set cannot be deleted. Disable it instead."); return; }
      run(r => remove(r, s.name, {keepRules: true}), x => { selected = DEFAULT; return "Deleted " + x.removed + "; its " + x.rules + " rule" + (x.rules === 1 ? "" : "s") + " moved to Default."; });
    };

    WaffleNavCommon.actionMenu(moreBtn, () => {
      const s = list(rules()).find(x => lower(x.name) === lower(selected));
      return [
        {label: "Duplicate", enabled: !!s, run: () => s && duplicateSet(s)},
        {label: "Rename…", enabled: !!s && !s.isDefault, run: () => s && renameSet(s)},
        "-",
        {label: "Import…", run: async () => {
          try {
            const f = o.ctx.pickFile ? await o.ctx.pickFile([".json", ".waffle-rules"]) : null;
            if (!f) return;
            const text = f.text ? await f.text() : new TextDecoder().decode(await f.arrayBuffer());
            run(r => importText(r, text, f.name || ""), got => { selected = got[0]?.set.name || selected; return got.map(g => g.set.name + " (" + g.rules + (g.rules === 1 ? " rule" : " rules") + ")").join(", ") + " added to the board."; });
          } catch (e) { o.say(e.message); }
        }},
        {label: "Export…", enabled: !!s, run: async () => {
          if (!s) return;
          try { await o.ctx.exportFile?.(s.name.replace(/[\\/:*?"<>|]/g, "-") + ".waffle-rules.json", exportText(rules(), [s.name])); } catch (e) { o.say(e.message); }
        }},
        "-",
        {label: "Delete", enabled: !!s && !s.isDefault, run: () => s && deleteSet(s)}
      ];
    });

    function paint() {
      const r = rules(), sets = list(r);
      o.onCount?.(sets.length);
      if (!sets.some(s => lower(s.name) === lower(selected))) selected = sets[0]?.name || null;
      const refocus = items.contains(document.activeElement);
      items.replaceChildren(...sets.map(s => {
        const on = el("input", null, "ui-checkbox", {type: "checkbox", "aria-label": (s.enabled ? "Disable " : "Enable ") + s.name});
        on.checked = s.enabled;
        on.onclick = e => e.stopPropagation();
        on.onchange = () => run(x => setEnabled(x, s.name, on.checked).name, n => n + (on.checked ? " enabled." : " disabled: its rules are not checked or used for routing."));
        const meta = el("span", String(s.count), "ui-row-meta", {title: s.count + " rule" + (s.count === 1 ? "" : "s")});
        const row = K.row({title: s.name, lead: on, meta, selected: s.name === selected, menu: () => [
          {label: "Rename…", enabled: !s.isDefault, run: () => renameSet(s)}, {label: "Duplicate", run: () => duplicateSet(s)}, "-",
          {label: "Delete", enabled: !s.isDefault, run: () => deleteSet(s)}]});
        row.classList.add("rgrp-row"); row.dataset.set = s.name; row.dataset.enabled = String(s.enabled);
        row.querySelector(".ui-row-title").classList.add("rgrp-label");
        row.onclick = () => { selected = s.name; paint(); };
        return row;
      }));
      const cur = items.querySelector('[aria-selected="true"]');
      if (refocus) queueMicrotask(() => cur?.focus());

      detail.replaceChildren();
      const s = sets.find(x => x.name === selected);
      if (!s) return;
      const mine = r.list.filter(x => lower(setOf(x)) === lower(s.name));
      const bar = el("div", null, "ui-manager-bar");
      const left = el("div", null, "rset-detail-left");
      const stateBadge = el("span", s.enabled ? "Enabled" : "Disabled", "ui-badge");
      if (s.enabled) stateBadge.dataset.tone = "success";
      left.append(el("h3", s.name, "rset-detail-title"), el("span", mine.length + " rule" + (mine.length === 1 ? "" : "s"), "ui-badge"), stateBadge);

      const right = el("div", null, "rset-detail-right");
      const searchIn = el("input", null, "ui-field", {type: "search", placeholder: "Filter rules", "aria-label": "Filter rules"});
      searchIn.value = filterQuery;
      const searchWrap = globalThis.WaffleUI?.searchField ? WaffleUI.searchField(searchIn) : (() => { const w = el("label", null, "ui-search"); w.append(WaffleNavCommon.icon("search"), searchIn); return w; })();
      globalThis.WaffleUIKit?.adoptSearch?.(searchIn);
      const move = el("select", null, "ui-field rgrp-move", {"aria-label": "Move selected rules to"});
      move.add(new Option("Move selected…", ""));
      for (const t of sets) if (t.name !== s.name) move.add(new Option(t.name, t.name));
      move.disabled = sets.length <= 1;
      right.append(searchWrap, move);
      bar.append(left, right);
      detail.append(bar);

      const wrap = el("div", null, "ui-manager-table-wrap");
      detail.append(wrap);
      const picks = [];

      function paintTable() {
        wrap.replaceChildren();
        picks.length = 0;
        const q = filterQuery.trim().toLowerCase();
        const shown = q ? mine.filter(x => (x.name + " " + (R().types[x.type]?.title || x.type) + " " + R().constraintLabel(x, unit)).toLowerCase().includes(q)) : mine;
        if (!shown.length) {
          const emp = el("div", null, "ui-empty", {"data-centred": ""});
          emp.append(el("p", mine.length ? "No rules match \"" + filterQuery + "\"" : "No rules in this set yet", "ui-empty-title"),
            el("p", mine.length ? "Clear the filter to see all rules." : "Move rules here from another set, or import a rule set file."));
          wrap.append(emp);
          return;
        }
        const table = el("table", null, "ui-table rset-table", {"data-flush": ""}), thead = el("thead"), hr = el("tr"), tbody = el("tbody");
        WaffleUI.labelBy(left.firstElementChild, table);
        const allCb = el("input", null, "ui-checkbox", {type: "checkbox", "aria-label": "Select all rules"});
        const thCb = el("th", null, null, {scope: "col"}); thCb.append(allCb);
        hr.append(thCb);
        for (const h of ["Rule", "Type", "Priority", "Constraint"]) hr.append(el("th", h, h === "Priority" ? "is-number" : null, {scope: "col"}));
        thead.append(hr); table.append(thead, tbody);
        for (const x of shown) {
          const tr = el("tr", null, x.enabled ? "" : "is-muted"), c = el("input", null, "ui-checkbox", {type: "checkbox", "aria-label": "Select " + x.name});
          picks.push([c, x.id]);
          const td = el("td"); td.append(c);
          const cTd = el("td"); cTd.append(formatConstraint(x, unit));
          tr.append(td, el("td", x.name), el("td", R().sentence(R().types[x.type]?.title || x.type), "rset-type"), el("td", String(x.priority), "rset-num is-number"), cTd);
          tbody.append(tr);
        }
        allCb.onchange = () => { for (const [c] of picks) c.checked = allCb.checked; };
        wrap.append(table);
      }
      searchIn.oninput = () => { filterQuery = searchIn.value; paintTable(); };
      move.onchange = () => {
        const ids = picks.filter(([c]) => c.checked).map(([, id]) => id), to = move.value;
        move.value = "";
        if (!to) return;
        if (!ids.length) { o.say("Tick the rules to move first."); return; }
        run(x => assign(x, ids, to), n => n + " rule" + (n === 1 ? "" : "s") + " moved to " + to + ".");
      };
      paintTable();
    }
    paint();
    root.refresh = paint;
    return root;
  }

  return Object.freeze({DEFAULT, list, create, duplicate, setEnabled, rename, remove, assign, addSet, importText, exportText, exportSet, edit, headless, section, setOf, formatConstraint});
})();
