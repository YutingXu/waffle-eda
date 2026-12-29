"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Design rule sets (Design › Rule sets…): named, reusable sets of design rules.
// A rule set is a complete version 2 rule set (rules.js) with a name. Sets are
// kept in the project (project.ruleSets) and move between projects as JSON
// files; the active set of a board is copied into board.rules, so the rule
// engine, routers and exporters keep reading the board rules as before.
//
// project.ruleSets = {version:1, sets:[SET...], active?:{[boardId]: name}}
// SET  = {name, description?, approximate?, source?, rules:{format:"atrium-rules", version:2, ...}}
// File = {format:"atrium-rule-set", version:1, ...SET}   (a .waffle-rules.json file)
//
// Import is data only: the file is parsed as JSON (nothing is evaluated), every
// key is checked against this schema, prototype keys are refused, and the rules
// must pass WaffleRules.validate. A plain rules file (format "atrium-rules") is
// accepted too and named after the file.
//
// Starter sets come from the fab profiles (fab-profiles.js) and are marked
// approximate, like the profiles they summarise.
globalThis.WaffleRuleSets = (() => {
  const FORMAT = "atrium-rule-set", VERSION = 1, MAX_TEXT = 8 * 1024 * 1024, MAX_SETS = 200;
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const fail = m => { throw Object.assign(Error(m), {quiet:true}); }; // a refusal: the caller shows the reason
  const R = () => globalThis.WaffleRules || fail("Design rules are unavailable in this build.");
  const validName = s => typeof s === "string" && !!s.trim() && s === s.trim() && s.length <= 128 && !/[\u0000-\u001f]/.test(s);
  const clone = v => JSON.parse(JSON.stringify(v));
  const APPROX = "Approximate values derived from a fab profile. Verify with the fab's current capability page before ordering.";
  // Starter sets: [set name, fab profile id, extra rules].
  // JLC starters are the sourced fab presets (fab-profiles.js reads app/packages/fab-outputs/presets/jlcpcb.json).
  const STARTERS = [["JLC 2-layer", "jlcpcb-2l"], ["JLC 4-layer", "jlcpcb-4l"], ["PCBWay standard", "pcbway-standard"]];
  const SET_KEYS = ["name", "description", "approximate", "source", "rules"];

  // ---------------------------------------------------------------- schema
  function checkSet(set, where = "The rule set") {
    if (!plain(set)) fail(where + " must be an object.");
    for (const k of Object.keys(set)) if (!SET_KEYS.includes(k)) fail(where + " contains the unsupported setting " + k + ".");
    if (!validName(set.name)) fail(where + " needs a name of up to 128 characters.");
    if (set.description != null && (typeof set.description !== "string" || set.description.length > 4000)) fail(set.name + ": the description must be text of up to 4000 characters.");
    if (set.approximate != null && typeof set.approximate !== "boolean") fail(set.name + ": approximate must be true or false.");
    if (set.source != null && (typeof set.source !== "string" || set.source.length > 256)) fail(set.name + ": the source must be text of up to 256 characters.");
    if (!plain(set.rules)) fail(set.name + " has no rules.");
    try { R().validate(set.rules); } catch (e) { throw Waffle.units.refusal([set.name + ": ", ...[e.said?.message ?? e.message].flat(1)], {quiet: true}); }
    return set;
  }
  // A clean, normalised copy of a set.
  function cleanSet(input) {
    const {builtin, ...set} = plain(input) ? input : {name: null};
    checkSet(set);
    const out = {name: set.name, rules: R().migrate(clone(set.rules))};
    if (set.description) out.description = set.description;
    if (set.approximate) out.approximate = true;
    if (set.source) out.source = set.source;
    return out;
  }
  // project.ruleSets, checked by model.validate when this module is loaded.
  function validateStore(store) {
    if (!plain(store) || store.version !== VERSION) fail("Rule sets must be stored as version 1.");
    for (const k of Object.keys(store)) if (!["version", "sets", "active"].includes(k)) fail("The rule set store contains the unsupported setting " + k + ".");
    if (!Array.isArray(store.sets) || store.sets.length > MAX_SETS) fail("Rule sets must be a list of up to " + MAX_SETS + ".");
    const names = new Set();
    for (const s of store.sets) {
      checkSet(s);
      const k = s.name.toLowerCase();
      if (names.has(k)) fail("Rule set names must be unique. " + s.name + " is used twice.");
      names.add(k);
    }
    if (store.active != null) {
      if (!plain(store.active)) fail("Active rule sets must map boards to set names.");
      for (const [id, name] of Object.entries(store.active)) if (typeof id !== "string" || !validName(name)) fail("Active rule sets must map boards to set names.");
    }
    return store;
  }
  // Forward compatibility (app/compat.js): only for project.ruleSets in a file that claims a newer minor
  // format. In place, takes out store and set keys this build doesn't know, and what WaffleRules.setAside
  // takes out of each set's rules; returns {keys, order, sets: {lower-case name: {keys, order, rules}}} or null.
  function setAside(store) {
    if (!plain(store) || store.version !== VERSION) return null;
    const split = (o, allowed) => { const keys = {}; let n = 0; for (const k of Object.keys(o)) if (!allowed.includes(k)) { keys[k] = o[k]; n++; }
      if (!n) return null; const order = Object.keys(o); for (const k in keys) delete o[k]; return {keys, order}; };
    const rec = /** @type {any} */(split(store, ["version", "sets", "active"]) || {});
    if (Array.isArray(store.sets)) for (const set of store.sets) {
      if (!plain(set) || typeof set.name !== "string") continue;
      const x = /** @type {any} */(split(set, SET_KEYS) || {}), rules = plain(set.rules) && typeof R()?.setAside === "function" ? R().setAside(set.rules) : null;
      if (rules) x.rules = rules;
      if (Object.keys(x).length) (rec.sets ||= {})[set.name.toLowerCase()] = x;
    }
    return Object.keys(rec).length ? rec : null;
  }
  // JSON.parse that refuses prototype keys and deep nesting.
  function parse(text) {
    if (typeof text !== "string") fail("Choose a rule set file.");
    if (text.length > MAX_TEXT) fail("The rule set file is too large.");
    let depth = 0, max = 0;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); if (c === 123 || c === 91) { depth++; if (depth > max) max = depth; } else if (c === 125 || c === 93) depth--; }
    if (max > 32) fail("The rule set file is nested too deeply.");
    return globalThis.Waffle.readJSON(text, "rule set file", (k, v) => { if (k === "__proto__" || k === "constructor" || k === "prototype") throw Error("forbidden key " + k); return v; });
  }
  // Sets with the model's layer keys, whatever names the file has.
  const inKeys = sets => WaffleLayers.readRules({ruleSets: {sets}}).ruleSets.sets;
  // importText(text, fileName?) -> [cleaned sets]
  function importText(text, fileName = "") {
    const data = parse(text);
    if (plain(data) && data.format === "atrium-rules") {
      const base = String(fileName).replace(/^.*[\\/]/, "").replace(/(\.waffle-rules)?\.json$|\.waffle-rules$/i, "").trim().slice(0, 128) || "Imported rules";
      return inKeys([cleanSet({name: base, rules: data})]);
    }
    if (!plain(data) || data.format !== FORMAT) fail("Choose a Waffle rule set file (format " + FORMAT + ").");
    if (data.version !== VERSION) fail("This rule set file is version " + data.version + "; this build reads version " + VERSION + ".");
    if (Array.isArray(data.sets)) {
      for (const k of Object.keys(data)) if (!["format", "version", "sets"].includes(k)) fail("The rule set file contains the unsupported setting " + k + ".");
      if (!data.sets.length || data.sets.length > MAX_SETS) fail("The rule set file has no sets.");
      return inKeys(data.sets.map((s, n) => cleanSet(s, "Set " + (n + 1))));
    }
    const {format, version, ...set} = data;
    return inKeys([cleanSet(set)]);
  }
  function exportText(sets) {
    const list = (Array.isArray(sets) ? sets : [sets]).map(cleanSet);
    const head = {format: FORMAT, version: VERSION};
    return JSON.stringify(list.length === 1 ? {...head, ...list[0]} : {...head, sets: list}, null, 2) + "\n";
  }

  // ---------------------------------------------------------------- starter sets
  let starterCache = null;
  function starters() {
    const F = globalThis.WaffleFabProfiles;
    if (!F || !globalThis.WaffleRules) return [];
    if (starterCache) return starterCache.map(clone);
    const out = [];
    for (const [name, id] of STARTERS) {
      const p = F.get(id);
      if (!p) continue;
      const res = F.applyProfile(null, id, {rules: R().create(), templates: false});
      const rules = res.rules;
      if (p.edgeClearance > 0 && R().types.boardOutlineClearance && !rules.list.some(r => r.type === "boardOutlineClearance"))
        rules.list.push({id: "fab-" + p.id + "-boardOutlineClearance", type: "boardOutlineClearance", name: ((p.short || p.name) + " – Board Outline Clearance").slice(0, 128),
          comment: "From fab profile " + p.name + ". " + F.APPROX, enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), gap: p.edgeClearance});
      const dfa = R().types.dfaSpacing;
      if (dfa) { const r = {id: "fab-" + p.id + "-dfaSpacing", type: "dfaSpacing", name: "DFA Spacing", comment: "Starter assembly spacing matrix (package type pairs).", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all")};
        for (const f of dfa.fields) r[f.key] = clone(f.def); rules.list.push(r); }
      for (const rule of rules.list) rule.presetKey ??= R().presetRuleKey(rule) ?? "ruleset-" + id + "-" + rule.id;
      out.push({name, description: p.name + ": " + APPROX, approximate: true, source: "fab-profile:" + p.id, rules: R().normalize(rules), builtin: true});
    }
    starterCache = out;
    return out.map(clone);
  }

  // ---------------------------------------------------------------- project store
  // What save() and remove() write, as the undo journal's hint: the project's rule sets. Making a set
  // active also stores the board's rules.
  const SETS = [{fields: ["ruleSets"]}], RULES = [{fields: ["rules"]}];
  const store = (project, create) => {
    if (!project.ruleSets && create) project.ruleSets = {version: VERSION, sets: []};
    return project.ruleSets || null;
  };
  const presetSlot = (rule, key) => JSON.stringify([rule.set ?? "Default", rule.type, key]);
  const templateKey = rule => R().presetRuleKey(rule) ?? "ruleset-" + rule.id + "-";
  function rulesByPreset(rules) {
    const slots = new Map();
    for (const r of rules?.list ?? []) {
      const key = R().presetRuleKey(r);
      if (!key) continue;
      const slot = presetSlot(r, key);
      if (!slots.has(slot)) slots.set(slot, []);
      slots.get(slot).push(r);
    }
    return slots;
  }
  // User sets first, then starter sets not shadowed by a user set of the same name.
  function list(project) {
    const user = (project?.ruleSets?.sets || []).map(s => ({...clone(s), builtin: false}));
    const names = new Set(user.map(s => s.name.toLowerCase()));
    return [...user, ...starters().filter(s => !names.has(s.name.toLowerCase()))];
  }
  const get = (project, name) => list(project).find(s => s.name.toLowerCase() === String(name || "").toLowerCase()) || null;
  // Save (add or replace) a user set; returns the stored set.
  function save(project, set) {
    const clean = cleanSet(set), previous = store(project, false)?.sets ?? [];
    const i = previous.findIndex(x => x.name.toLowerCase() === clean.name.toLowerCase());
    if (i < 0 && previous.length >= MAX_SETS) fail("A project holds at most " + MAX_SETS + " rule sets.");
    const prior = previous[i]?.rules, ids = new Set(prior?.list.map(r => r.id)), slots = rulesByPreset(prior);
    const retain = r => ids.has(r.id) || globalThis.WaffleUUID.isV7(r.id);
    const used = new Set(clean.rules.list.filter(retain).map(r => r.id));
    for (const r of clean.rules.list) {
      if (retain(r)) continue;
      const key = templateKey(r);
      const old = slots.get(presetSlot(r, key))?.find(r => !used.has(r.id));
      r.id = old?.id ?? globalThis.Waffle.id();
      r.presetKey = old ? old.presetKey : key;
      used.add(r.id);
    }
    const s = store(project, true);
    if (i >= 0) s.sets[i] = clean; else s.sets.push(clean);
    return clean;
  }
  function remove(project, name) {
    const s = store(project, false);
    if (!s) return false;
    const before = s.sets.length, lower = String(name).toLowerCase();
    const sets = s.sets.filter(x => x.name.toLowerCase() !== lower);
    const active = Object.fromEntries(Object.entries(s.active || {}).filter(([, n]) => n.toLowerCase() !== lower));
    // The store that goes with its last set is taken off the project as it was: undo puts that object back.
    if (!sets.length && !Object.keys(active).length) { delete project.ruleSets; return before > 0; }
    s.sets = sets;
    if (Object.keys(active).length) s.active = active; else delete s.active;
    return sets.length !== before;
  }
  // The board's current rules as a set.
  function fromBoard(project, doc, name, meta = {}) {
    return cleanSet({...meta, name, rules: R().effective(doc, project)});
  }
  // Rules for running a set on a board. Net classes, differential pairs and
  // currents belong to the design: a set without them keeps the board's own.
  const DESIGN_KEYS = ["netClasses", "diffPairs", "diffPairClasses", "netCurrents", "classCurrents"];
  function rulesFor(project, doc, name) {
    const set = typeof name === "object" && name ? name : get(project, name);
    if (!set) fail("No rule set is named " + name + ".");
    const current = R().effective(doc, project), rules = clone(set.rules);
    for (const k of DESIGN_KEYS) if (rules[k] == null && current[k] != null) rules[k] = clone(current[k]);
    // Scopes may name classes the set does not define; keep the rules valid.
    const out = R().normalize(rules);
    R().validate(out);
    return out;
  }
  // Make a set the board's rules and remember it as active.
  function activate(project, doc, name) {
    const set = get(project, name);
    if (!set) fail("No rule set is named " + name + ".");
    const current = R().effective(doc, project), slots = rulesByPreset(current);
    const ids = new Map(current.list.map(r => [r.id, r])), used = new Set();
    const rules = rulesFor(project, doc, set);
    for (const r of rules.list) {
      const key = templateKey(r), sameId = ids.get(r.id);
      const old = sameId?.type === r.type && sameId.set === r.set && !used.has(sameId.id) ? sameId :
        slots.get(presetSlot(r, key))?.find(r => !used.has(r.id));
      r.id = old?.id ?? globalThis.Waffle.id();
      r.presetKey = old && project.rules ? old.presetKey : key;
      used.add(r.id);
    }
    R().store(doc, project, rules, undefined, {alone:true}); // the active set is this board's
    const s = store(project, true);
    s.active = {...(s.active || {}), [doc.id]: set.name};
    return set;
  }
  // Compare constraint content and order independently of template and board identities.
  const fingerprint = rules => {
    try {
      const m = R().migrate(clone(rules));
      return JSON.stringify(m.list.map(({id, presetKey, ...r}) => r).sort((a, b) => (a.type + a.name < b.type + b.name ? -1 : 1)));
    } catch { return null; }
  };
  // {name, modified, approximate} for the board's active set, or null.
  function active(project, doc) {
    const name = project?.ruleSets?.active?.[doc?.id];
    if (!name) return null;
    const set = get(project, name);
    if (!set) return {name, modified: true, missing: true, approximate: false};
    return {name: set.name, modified: fingerprint(set.rules) !== fingerprint(R().effective(doc, project)), approximate: !!set.approximate};
  }
  // "JLC 2-layer (approximate)", "Mine (modified)" or "" for reports.
  function label(project, doc) {
    let a = null;
    try { a = active(project, doc); } catch { a = null; }
    if (!a) return "";
    return a.name + (a.modified ? " (modified)" : a.approximate ? " (approximate)" : "");
  }

  // ---------------------------------------------------------------- dialog
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  function button(text, act, cls, title) { const b = el("button", text, cls); b.classList.add("ui-button"); b.type = "button"; b.onclick = act; if (title) b.title = title; return b; }
  // Design rule sets: a banded manager at one fixed size for both tabs. Board sets (rule-groups.js) and Fab and library
  // presets each hold a side list and the selected set's rules; the active set is the head's meta.
  async function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") { ctx.info?.("Open a board layout to choose a rule set."); return null; }
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return null;
    document.querySelectorAll("dialog.rset-dialog").forEach(x => x.close());
    const project = () => ctx.project, board = () => ctx.doc;
    let selected = active(project(), board())?.name || list(project())[0]?.name || null, d = null;
    const hasGroups = !!globalThis.WaffleRuleGroups, F = globalThis.WaffleRuleGroups;
    let activeTab = hasGroups ? "board" : "library";

    const STATUS = "Disabled sets are ignored by DRC and interactive routing";
    const say = t => d?.update({status: t});
    const safe = fn => async () => { try { await fn(); } catch (e) { say(Waffle.units.told(e, "message", WaffleRules.units.initial(ctx))); } };
    const activeText = () => "Active: " + (active(project(), board()) ? label(project(), board()) : "Board rules");
    const setCount = (tab, n) => { const c = d?.querySelector('.ui-tabs [role=tab][value="' + tab + '"] .ui-count'); if (c) c.textContent = String(n); };

    // Board sets tab pane
    const boardPane = hasGroups ? F.section({ctx, kit: K, project, board, say, onCount: n => setCount("board", n), onChange: () => paint()}) : null;

    // Library presets tab pane: the presets under their heading and ⋯ menu, Save board rules… as the list's one commit.
    const libSplit = el("div", null, "ui-split-manager");
    const libSide = el("div", null, "ui-manager-side");
    const libMore = K.iconButton("more", "Library preset actions", {size: "sm"});
    const items = K.list([], {label: "Rule sets"});
    const saveBtn = K.button("Save board rules…", {size: "sm", title: "Store the board's current rules as a named set in this project", run: safe(async () => {
      // The new set is named in its place in the list.
      const row = K.row({title: ""}); items.append(row);
      const name = await K.nameRow(row, {value: (board().name || "Board") + " rules", label: "Rule set name"}); row.remove();
      if (ctx.isCurrent?.() === false || !name) { saveBtn.focus(); return; }
      Waffle.editOrThrow(ctx, () => save(project(), fromBoard(project(), board(), name)), undefined, SETS);
      selected = name; paint(true); say("Saved rule set " + selected + ".");
    })});
    const libFoot = el("div", null, "ui-manager-side-foot"); libFoot.append(saveBtn);
    libSide.append(K.section("Presets", {quiet: true, actions: [libMore]}, items), libFoot);
    const detail = el("div", null, "ui-manager-main");
    libSplit.append(libSide, detail);

    WaffleNavCommon.actionMenu(libMore, () => {
      const s = get(project(), selected);
      return [
        {label: "Import…", run: safe(async () => {
          const f = ctx.pickFile ? await ctx.pickFile([".json", ".waffle-rules"]) : null;
          if (!f) return;
          const text = f.text ? await f.text() : new TextDecoder().decode(await f.arrayBuffer());
          const got = importText(text, f.name || "");
          Waffle.editOrThrow(ctx, () => { for (const x of got) save(project(), x); }, undefined, SETS);
          selected = got[0].name; paint(); say(got.length + " rule set" + (got.length === 1 ? "" : "s") + " imported.");
        })},
        {label: "Export…", enabled: !!s, run: safe(async () => {
          if (!s) return;
          const {builtin, ...plainSet} = s;
          await ctx.exportFile?.(s.name.replace(/[\\/:*?"<>|]/g, "-") + ".waffle-rules.json", exportText(plainSet));
        })},
        "-",
        {label: "Delete", enabled: !!s && !s.builtin, run: safe(() => {
          if (!s || s.builtin) { say("Starter sets cannot be deleted."); return; }
          Waffle.editOrThrow(ctx, () => remove(project(), s.name), undefined, SETS);
          selected = list(project())[0]?.name || null; paint(); say("Deleted " + s.name + ".");
        })}
      ];
    });

    // The footer follows the tab: Close alone on Board sets; Close, Add to board and Make active on the presets. Both
    // apply and keep the dialog open, as on main; neither is an Enter default (main's dialog had none).
    const keepOpen = fn => () => { safe(fn)(); return false; };
    const close = {label: "Close", role: "dismiss", default: false};
    const presetActions = [close,
      ...(hasGroups ? [{label: "Add to board", title: "Add the selected set's rules to this board as a separate rule set", run: keepOpen(() => {
        const s = selected && get(project(), selected);
        if (!s) return;
        let x = null;
        Waffle.editOrThrow(ctx, () => { x = F.edit(board(), project(), r => F.addSet(r, s)); }, undefined, RULES);
        paint(); say(x.set.name + " added to the board as a rule set (" + x.rules + (x.rules === 1 ? " rule" : " rules") + ").");
      })}] : []),
      {label: "Make active", role: "primary", default: false, title: "Copy the selected set into the board rules", run: keepOpen(() => {
        if (!selected) return;
        Waffle.editOrThrow(ctx, () => activate(project(), board(), selected), undefined, [...RULES, ...SETS]);
        paint(); say(selected + " is now the active rule set of " + (board().name || "the board") + ". Run the design rule check to see its violations.");
      })}];
    const pane = tab => tab === "board" ? boardPane : libSplit;
    const actionsOf = tab => tab === "board" ? [close] : presetActions;

    // Arrows choose as they move, as on main (the list keeps its own keys).
    items.addEventListener("keydown", e => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const rows = [...items.querySelectorAll('[role="option"]')];
      const at = rows.indexOf(e.target.closest('[role="option"]'));
      if (at < 0) return;
      const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, at + 1) :
        e.key === "ArrowUp" ? Math.max(0, at - 1) : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : -1;
      if (next < 0) return;
      e.preventDefault();
      rows[next].click();
    });

    function paint(refocus = items.contains(document.activeElement)) {
      boardPane?.refresh?.();
      const sets = list(project()), act = active(project(), board());
      setCount("library", sets.length);
      d?.update({meta: activeText()});
      items.replaceChildren();
      let group = null;
      for (const s of sets) {
        const g = s.builtin ? "Starter sets (approximate)" : "Project sets";
        if (g !== group) { items.append(el("div", g, "rset-group")); group = g; }
        const row = K.row({title: s.name, selected: s.name === selected,
          meta: act?.name === s.name ? K.badge(act.modified ? "Modified" : "Active", "accent") : String(s.rules.list.length)});
        row.onclick = () => { selected = s.name; paint(); };
        items.append(row);
      }
      if (refocus) queueMicrotask(() => (items.querySelector('[aria-selected="true"]') || items.querySelector("[role=option]"))?.focus());
      detail.replaceChildren();
      const s = sets.find(x => x.name === selected);
      if (!s) {
        detail.append(K.empty({title: "No rule sets yet", text: "Save the board rules or import a rule set file.", centred: true}));
        return;
      }
      const bar = el("div", null, "ui-manager-bar");
      const left = el("div", null, "rset-detail-left");
      left.append(el("h3", s.name, "rset-detail-title"), el("span", s.rules.list.length + (s.rules.list.length === 1 ? " rule" : " rules"), "ui-badge"));
      if (s.approximate) left.append(el("span", "Approximate", "ui-badge", {"data-tone": "warning"}));
      bar.append(left);
      detail.append(bar);
      // A starter's description only names its fab profile: the one notice says it.
      const profile = s.description?.endsWith(": " + APPROX) ? s.description.slice(0, -(APPROX.length + 2)) : null;
      if (s.approximate) detail.append(K.notice({tone: "warning", title: "Approximate:", text: "derived from " + (profile ? "the " + profile : "a") + " fab profile. Check the fab's current capabilities before ordering."}));
      if (s.description && !profile) detail.append(el("p", s.description, "rset-detail-desc"));
      const table = el("table", null, "ui-table rset-table", {"data-flush": ""}), tbody = el("tbody"), hr = el("tr");
      WaffleUI.labelBy(left.firstElementChild, table);
      for (const h of ["Rule", "Type", "Constraint"]) hr.append(el("th", h, null, {scope: "col"}));
      const thead = el("thead"); thead.append(hr); table.append(thead, tbody);
      for (const r of s.rules.list) {
        const tr = el("tr"), cTd = el("td"); cTd.append(F.formatConstraint(r, WaffleRules.units.initial(ctx)));
        tr.append(el("td", r.name), el("td", R().sentence(R().types[r.type]?.title || r.type), "rset-type"), cTd);
        tbody.append(tr);
      }
      const wrap = el("div", null, "ui-manager-table-wrap"); wrap.append(table); detail.append(wrap);
    }
    paint();
    d = globalThis.WaffleShell.dialog({title: "Design rule sets", className: "rset-dialog", size: "large", height: 600, meta: activeText(),
      tabs: {items: [...(hasGroups ? [["board", "Board sets", F.list(R().effective(board(), project())).length]] : []), ["library", "Fab and library presets", list(project()).length]],
        value: activeTab, onChange: tab => { activeTab = tab; d.update({body: [pane(tab)], actions: actionsOf(tab)}); }},
      body: [pane(activeTab)], status: STATUS, actions: actionsOf(activeTab),
      initialFocus: dialog => dialog.querySelector('.ui-list [role="option"][aria-selected="true"]')});
    paint();
    return d;
  }

  WaffleKernelHost.when("model", W => W.registerValidator("ruleSets", {
    project(p) { if (p.ruleSets != null) validateStore(p.ruleSets); }
  }), "validator:ruleSets");
  return Object.freeze({FORMAT, VERSION, APPROX, checkSet, cleanSet, validateStore, setAside, importText, exportText, starters, list, get, save, remove,
    fromBoard, rulesFor, activate, active, label, open});
})();
