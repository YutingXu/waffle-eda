"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Project rules (docs/design/unified-rules-and-checks.md §1.2–1.6): the one rule store of a project, for the
// schematic and the layout (format 1.4, docs/format-versioning.md).
//
//   project.rules = {format: "atrium-rules", version: 3, units: "mm", list: [RULE...],
//     keys?: {ruleSets, netCurrents, classCurrents}, boardKeys?: {[boardId]: {...the same keys for one board}}}
//   RULE = a version 2 rule (rules.js) plus, optionally:
//     severity: fatal | error | warning | hint | off   where: schematic | layout | both
//     boards: [docId] (layout: only these boards)    sheets: [docId] (schematic)   origin: {kind, ...}
//   and the schematic rule types (ERC): one per ERC check, erc<Check> (ercFloatingInputs, ...), with a
//   severity; ercPinMatrix {matrix: {"a,b": level}}; ercNetScope {netScope}. WaffleERC.CHECKS names them.
//
// Nothing else stores rules: boards have no rules of their own in a file, and net classes, pairs and their
// classes are the signal model's (signals.js). A project without project.rules has the default book. Rule ids
// are unique in the book, rule names on each board as it reads them.
//
//   WaffleProjectRules.validate(book, invalid?, lenient?)
//   WaffleProjectRules.book(project)        the stored book, else the default one (the same object until an edit)
//   WaffleProjectRules.forBoard(project, board, book?)  the version 2 set the rule engine reads for a board
//                                            (memoised until the board's rule inputs change)
//   WaffleProjectRules.erc(project, book?)  the ERC settings the unscoped ERC rules give (WaffleERC.stored shape)
//   WaffleProjectRules.edit(project, fn)    fn(book) on a copy, validated, stored (the caller's edit step)
//   WaffleProjectRules.store(project, board, set, extras?, {alone}?)  a board's rules become `set` (setBoard + edit);
//                                            alone: for this board only, whichever rules it shares with others
//   WaffleProjectRules.dropBoards(project, ids)  boards left the project: their own rules go with them
//   WaffleProjectRules.absorb(project, docs) imported boards' rules (doc.rules) and net scope hints join the book
//   WaffleProjectRules.types / ercType(id)  rule type metadata: domains, where, defaultSeverity
// Lazy (loaded with WaffleRules).
globalThis.WaffleProjectRules = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, VERSION = 3;
  const R = () => Host.get("rulesEngine") || fail("Design rules are not loaded.");
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const clone = v => v == null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v) ? v : JSON.parse(JSON.stringify(v));
  const fail = m => { throw Object.assign(Error(m), {quiet:true}); }; // a refusal: the caller shows the reason
  const SEVERITIES = ["fatal", "error", "warning", "hint", "off"], WHERE = ["schematic", "layout", "both"];
  const V3_FIELDS = ["severity", "where", "boards", "exceptBoards", "sheets", "origin"];
  const KEY_FIELDS = ["ruleSets", "netCurrents", "classCurrents"];
  // Class and pair keys a version 2 set may carry in memory (an importer's set, an editor's working copy):
  // they belong to the signal model, never to the book.
  const CLASS_KEYS = ["netClasses", "diffPairs", "diffPairClasses"];
  const BOOK_KEYS = new Set(["format", "version", "units", "list", "keys", "boardKeys", "calculationTolerances"]);
  const CALCULATION = "ercCalculationAssertion";
  const TOLERANCE_TYPES = new Set(["resistor", "capacitor", "inductor"]);
  const boardsOf = project => (project?.documents || []).filter(d => d?.kind === "pcb");

  // ------------------------------------------------------------------ rule type metadata
  const LEVEL_SEVERITY = {"No Report": "off", Warning: "warning", Error: "error", Fatal: "fatal"};
  const SEVERITY_LEVEL = {off: "No Report", hint: "Warning", warning: "Warning", error: "Error", fatal: "Fatal"};
  const pascal = id => id.charAt(0).toUpperCase() + id.slice(1);
  const ercType = id => "erc" + pascal(id);
  function ercChecks() { return Host.get("erc")?.CHECKS || []; }
  // {type: {title, category, domains, where, defaultSeverity, check?}}; layout types come from rules.js TYPES.
  function types() {
    const out = {};
    for (const [k, t] of Object.entries(R().types)) out[k] = {title: t.title, category: t.category, domains: ["layout"], where: "layout", defaultSeverity: "error"};
    for (const c of ercChecks()) out[ercType(c.id)] = {title: c.name, category: c.authored ? c.group : "Schematic", domains: c.id === "boardMismatch" ? ["schematic", "layout"] : ["schematic"], where: "schematic", defaultSeverity: LEVEL_SEVERITY[c.level] || "warning", check: c.id};
    out[CALCULATION] ||= {title: "Calculation assertion", category: "Calculations", domains: ["schematic"], where: "schematic", defaultSeverity: "error", check: "calculationAssertion"};
    out.ercPinMatrix = {title: "Connection Matrix", category: "Schematic", domains: ["schematic"], where: "schematic", defaultSeverity: "error"};
    out.ercNetScope = {title: "Net Identifier Scope", category: "Schematic", domains: ["schematic"], where: "schematic", defaultSeverity: "error"};
    return out;
  }
  const isErc = type => /^erc[A-Z]/.test(String(type || ""));
  const appliesToBoard = (r, id) => (!r.boards || r.boards.includes(id)) && !r.exceptBoards?.includes(id);
  const layoutRule = board => r => !isErc(r.type) && r.where !== "schematic" && (board ? appliesToBoard(r, board.id) : !r.boards?.length);
  const boardGroup = r => JSON.stringify([r.boards || null, r.exceptBoards || null]);

  // ------------------------------------------------------------------ validation
  function validate(book, invalid, lenient = false, {allowUnknownScopes = lenient} = {}) {
    const bad = typeof invalid === "function" ? m => { invalid(m); throw Error(m); } : m => fail(m || "Invalid project rules.");
    if (!plain(book) || book.format !== "atrium-rules" || book.units !== "mm") bad("Project rules must be a Waffle rules book in millimetres.");
    if (book.version !== VERSION && !(lenient && book.version > VERSION)) bad("Unsupported project rules version " + book.version + (book.version < VERSION ? " (a pre-release Waffle format, which is not supported: re-import the design)." : "."));
    if (!lenient) for (const k of Object.keys(book)) if (!BOOK_KEYS.has(k)) bad("Project rules contain the unsupported setting " + k + ".");
    if (!Array.isArray(book.list) || book.list.length > 20000) bad("Project rules need a list of rules.");
    if (book.calculationTolerances !== undefined && (!plain(book.calculationTolerances) ||
        Object.entries(book.calculationTolerances).some(([type, fraction]) => !TOLERANCE_TYPES.has(type) || !Number.isFinite(fraction) || fraction < 0))) {
      bad("Default calculation tolerances need a component type and a non-negative fraction.");
    }
    const ercIds = new Set(ercChecks().map(c => ercType(c.id)));
    const layout = [], seen = new Set(), assertionIds = new Set(), assertionTargets = new Set();
    for (const r of book.list) {
      if (!plain(r) || typeof r.type !== "string") bad("A rule needs a type.");
      if (r.severity !== undefined && !SEVERITIES.includes(r.severity)) bad((r.name || r.type) + ": severity is fatal, error, warning, hint or off.");
      if (r.where !== undefined && !WHERE.includes(r.where)) bad((r.name || r.type) + ": where is schematic, layout or both.");
      for (const k of ["boards", "exceptBoards", "sheets"]) if (r[k] !== undefined && !(Array.isArray(r[k]) && r[k].length && r[k].length <= 1000 && r[k].every(x => typeof x === "string" && x.length <= 128))) bad((r.name || r.type) + ": " + k + " lists document ids.");
      if (r.exceptBoards && (r.boards || isErc(r.type))) bad("Excluded boards apply only to project-wide layout rules.");
      if (r.origin !== undefined && !(plain(r.origin) && typeof r.origin.kind === "string")) bad((r.name || r.type) + ": origin needs a kind.");
      const records = G.WaffleDesignQueryRecord;
      if (!records.valid(r.scope, {allowUnknown:allowUnknownScopes}) && !records.isFuture(r.scope)) bad((r.name || r.type) + " has an invalid native scope.");
      if (isErc(r.type)) {
        const okType = r.type === "ercPinMatrix" || r.type === "ercNetScope" || r.type === CALCULATION || ercIds.has(r.type) || !ercIds.size;
        if (!okType && !lenient) bad("Unknown schematic rule type " + r.type + ".");
        const allowed = new Set(["id", "type", "name", "comment", "enabled", "priority", "scope", ...V3_FIELDS, "matrix", "netScope"]);
        if (!lenient) for (const k of Object.keys(r)) if (!allowed.has(k)) bad(r.type + " contains the unsupported setting " + k + ".");
        if (typeof r.id !== "string" || !r.id || r.id.length > 128) bad("Each rule needs an identifier.");
        if (r.type === CALCULATION) {
          const o = r.origin, stableId = id => typeof id === "string" && id.length > 0 && id.length <= 128;
          if (o?.kind !== "calculation" || ![o.sheet, o.object, o.assertion].every(stableId) ||
              r.where !== "schematic" || r.sheets?.length !== 1 || r.sheets[0] !== o.sheet ||
              !(records.isAll(r.scope) || records.isFuture(r.scope)) || r.boards || r.matrix || r.netScope) bad("A calculation rule must point to one schematic assertion.");
          const target = JSON.stringify([o.object, o.assertion]);
          if (assertionIds.has(r.id) || assertionTargets.has(target)) bad("Each calculation assertion needs one rule with a unique ID.");
          assertionIds.add(r.id); assertionTargets.add(target);
        }
        if (r.matrix !== undefined && !(plain(r.matrix) && Object.entries(r.matrix).every(([k, v]) => { const m = /^(\d+),(\d+)$/.exec(k); return !!m && +m[1] <= 31 && +m[2] <= 31 && SEVERITY_LEVEL[v] !== undefined; }))) bad("ercPinMatrix maps pin, port and sheet-entry type pairs to severities.");
        if (r.netScope !== undefined && typeof r.netScope !== "string") bad("ercNetScope needs a scope.");
        continue;
      }
      layout.push(r);
      const k = r.id + "\u0001" + boardGroup(r);
      if (seen.has(k)) bad("Each rule needs a unique identifier (" + r.id + ").");
      seen.add(k);
    }
    for (const [k, v] of [["keys", book.keys], ...Object.entries(book.boardKeys || {}).map(([id, x]) => ["boardKeys." + id, x])]) {
      if (v === undefined) continue;
      if (!plain(v) || !lenient && Object.keys(v).some(x => !KEY_FIELDS.includes(x))) bad("Project rules " + k + " hold rule sets and currents only.");
    }
    if (book.boardKeys !== undefined && !plain(book.boardKeys)) bad("Project rules boardKeys map boards to keys.");
    // Every layout rule is a valid version 2 rule; ids and names are unique on each board.
    const groups = new Map();
    for (const r of layout) { const g = boardGroup(r); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }
    const Rr = R();
    for (const [, list] of groups) {
      const keys = {...(book.keys || {})};
      for (const x of Object.values(book.boardKeys || {})) if (x.ruleSets) keys.ruleSets = [...(keys.ruleSets || []), ...x.ruleSets.filter(s => !(keys.ruleSets || []).some(y => y.name.toLowerCase() === s.name.toLowerCase()))];
      try { Rr.validate({format: "atrium-rules", version: 2, units: "mm", list: list.map(strip), ...(keys.ruleSets ? {ruleSets: keys.ruleSets} : {})},
        {allowFuture:true, allowUnknown:allowUnknownScopes}); }
      catch (e) { if (!lenient) bad(e.message); }
    }
    return book;
  }
  // Forward compatibility (compat.js, docs/format-versioning.md): in a file of a newer minor format, takes out
  // in place what this build can't read and returns it for WaffleCompat.forSave to put back (the record
  // WaffleRules.setAside returns): unknown book keys {keys, order}; whole rules of an unknown type, or that don't
  // validate here, as [index, rule]; unknown settings of the rules kept, by rule id {keys, order}.
  function setAside(b) {
    if (!plain(b) || b.format !== "atrium-rules" || b.version !== VERSION) return null;
    const rec = {}, split = (o, allowed) => { const keys = {}; let n = 0; for (const k of Object.keys(o)) if (!allowed.has(k)) { keys[k] = o[k]; n++; } if (!n) return null; const order = Object.keys(o); for (const k in keys) delete o[k]; return {keys, order}; };
    const top = split(b, BOOK_KEYS); if (top) Object.assign(rec, top);
    if (Array.isArray(b.keys?.ruleSets)) for (const e of b.keys.ruleSets) { const x = plain(e) && split(e, new Set(["name", "enabled", "description"])); if (x) ((rec.entries ||= {})["keys.ruleSets"] ||= {})[String(e.name).toLowerCase()] = x; }
    const ercIds = new Set([...ercChecks().map(c => ercType(c.id)), "ercPinMatrix", "ercNetScope", CALCULATION]);
    const ercKeys = new Set(["id", "type", "name", "comment", "enabled", "priority", "scope", ...V3_FIELDS, "matrix", "netScope"]);
    if (Array.isArray(b.list)) {
      const kept = [];
      b.list.forEach((r, i) => {
        if (!plain(r) || typeof r.type !== "string") { (rec.rules ||= []).push([i, r]); return; }
        if (isErc(r.type)) {
          if (!ercIds.has(r.type)) { (rec.rules ||= []).push([i, r]); return; }
          const x = split(r, ercKeys); if (x) (rec.fields ||= {})[r.id] = x;
          kept.push(r); return;
        }
        const copy = {...r}; for (const k of V3_FIELDS) delete copy[k];
        const got = R().setAside({format: "atrium-rules", version: 2, units: "mm", list: [copy]});
        if (got?.rules?.length) { (rec.rules ||= []).push([i, r]); return; }
        const x = got?.fields?.[r.id];
        if (x) { for (const k in x.keys) delete r[k]; (rec.fields ||= {})[r.id] = x; }
        kept.push(r);
      });
      if (rec.rules) b.list = kept;
    }
    return Object.keys(rec).length ? rec : null;
  }
  // A version 2 rule: the v3 fields go; severity "off" is a disabled rule.
  function strip(r) {
    const out = {};
    for (const [k, v] of Object.entries(r)) if (!V3_FIELDS.includes(k)) out[k] = clone(v);
    if (r.severity === "off") out.enabled = false;
    return out;
  }
  const pickKeys = set => { const k = {}; for (const f of KEY_FIELDS) if (set?.[f] !== undefined) k[f] = clone(set[f]); return k; };

  // ------------------------------------------------------------------ reading
  // The default book (rules.js defaults()) stands in until the first edit; one object per project, so
  // memos keyed by the book hold.
  const defaultBooks = new WeakMap();
  function book(project) {
    if (plain(project?.rules)) return project.rules;
    if (!project || typeof project !== "object") return fresh();
    let b = defaultBooks.get(project);
    if (!b) defaultBooks.set(project, b = fresh());
    return b;
  }
  function fresh() {
    const d = R().migrate(R().defaults());
    return {format: "atrium-rules", version: VERSION, units: "mm", list: d.list, ...(Object.keys(pickKeys(d)).length ? {keys: pickKeys(d)} : {})};
  }
  // The version 2 set a board reads. Undo can replay an edit into the same book and rule objects.
  const views = new WeakMap();
  function forBoard(project, board, b = book(project)) {
    let per = views.get(b);
    if (!per) views.set(b, per = new Map());
    const key = board?.id || "__project__";
    const hit = per.get(key);
    const undo = G.WaffleJournal;
    const recorded = board && b === project?.rules && typeof undo?.outer === "function" && undo?.documentVersions?.(board, project);
    const version = recorded ? undo.outer() : null;
    if (hit && version != null && hit.undo === undo && hit.version === version) return hit.set;
    const overrides = board ? b.boardKeys?.[board.id] : null;
    const inputs = JSON.stringify([b.list, b.keys, overrides]);
    const set = hit?.inputs === inputs ? hit.set : R().normalize({format: "atrium-rules", version: 2, units: "mm",
      list: b.list.filter(layoutRule(board)).map(strip), ...clone(b.keys || {}), ...clone(overrides || {})});
    per.set(key, {set, inputs, undo, version});
    return set;
  }
  function ercFallbacks(project, b = book(project)) {
    const all = b.list.filter(r => isErc(r.type) && r.enabled !== false && G.WaffleDesignQueryRecord.isAll(r.scope) && !r.sheets).sort((x, y) => (x.priority || 1) - (y.priority || 1));
    const first = new Map();
    for (const r of all) if (!first.has(r.type)) first.set(r.type,r);
    return first;
  }
  // The ERC settings in WaffleERC.stored's shape, from the unscoped ERC rules (scoped ones apply per finding).
  function erc(project, b = book(project)) {
    const E = Host.get("erc"); if (!E) return null;
    const cfg = E.defaults();
    for (const r of ercFallbacks(project,b).values()) {
      if (r.type === "ercPinMatrix") for (const [k, v] of Object.entries(r.matrix || {})) cfg.matrix[k] = SEVERITY_LEVEL[v];
      else if (r.type === "ercNetScope") cfg.scope = r.netScope;
      else { const id = types()[r.type]?.check; if (id) cfg.checks[id] = SEVERITY_LEVEL[r.severity || "error"]; }
    }
    return E.stored(cfg);
  }

  // Explicit source-rule reads may receive either an imported 1.x board or a
  // clean editor board whose original fields belong to its import report.
  function sourceDocument(doc) {
    return !doc || doc.sourceRules !== undefined ? doc : Host.get("importReports")?.sourceDocument(doc) || doc;
  }
  // A board imported before origin.record was introduced can still be linked
  // by its original name and kind when exactly one such source record exists.
  function originRecords(doc, list) {
    const result = new Map(), sources = sourceDocument(doc)?.sourceRules, AR = Host.get("altiumRules");
    let names;
    for (const r of list) {
      const o = r.origin;
      if (o?.kind !== "import" || o.tool !== "Altium" || o.board !== doc.id) continue;
      let n = o.record;
      if (n == null && sources && AR) {
        if (!names) {
          names = new Map();
          sources.forEach((line,i) => {
            const {kind,name} = AR.describe(line), key = kind.toLowerCase()+"\0"+name.toLowerCase();
            names.set(key,names.has(key)?null:i+1);
          });
        }
        n = names.get((R().types[r.type]?.altium || "").toLowerCase()+"\0"+r.name.toLowerCase());
      }
      if (Number.isInteger(n) && n>=1 && n<=(sources?.length??10000)) result.set(r.id,n);
    }
    return result;
  }
  // ------------------------------------------------------------------ writing
  // A rule may outlive the last definition of its rule set (its board left, or dropped the set): each board that
  // reads the rule takes the set as it reads it, and a rule no board reads leaves the set.
  function defineSets(project, b) {
    const known = new Set([b.keys, ...Object.values(b.boardKeys || {})].flatMap(k => k?.ruleSets || []).map(s => String(s.name).toLowerCase()));
    const lost = b.list.filter(r => r.set && !isErc(r.type) && !known.has(r.set.toLowerCase()));
    for (const d of lost.length ? boardsOf(project) : []) if (lost.some(layoutRule(d))) b.boardKeys = {...b.boardKeys, [d.id]:pickKeys(forBoard(project, d, b))};
    for (const r of lost) if (!boardsOf(project).some(d => layoutRule(d)(r))) delete r.set;
  }
  // fn(book) on a copy; the result is validated and becomes project.rules. The caller wraps it in its edit
  // step (editor) or mutation (MCP), so it is one undo step.
  function edit(project, fn) {
    if (!project) fail("Open a project first.");
    if (project.atriumCompat?.top?.rules) fail("The project rules in this file were saved by a newer Waffle. Edit them there; this version keeps them unchanged.");
    const previous = book(project), implicit = project.rules == null, b = clone(previous), result = fn(b);
    b.version = VERSION;
    views.delete(b); // fn may have read a board's view of the copy before it changed
    defineSets(project, b);
    const records = G.WaffleDesignQueryRecord, newer = !!project.atriumCompat?.newer;
    for (const r of b.list) for (const key of ["scope", "scope2"]) {
      const scope = r[key];
      if (!scope || records.valid(scope)) continue;
      if (scope.kind && scope.languageVersion === undefined) { r[key] = R().scopeCopy(scope); continue; }
      const saved = previous.list.some(q => q.id === r.id && JSON.stringify(q[key]) === JSON.stringify(scope));
      if (!saved || !(records.isFuture(scope) || newer && records.valid(scope, {allowUnknown:true})))
        fail((r.name || r.type) + " has an invalid or unsupported native " + key + ".");
    }
    validate(b, undefined, false, {allowUnknownScopes:newer});
    // The defaults stored for the first time and a board's own copy of a rule get ids of their own, and waivers follow.
    const defaults = new Map(implicit ? previous.list.map(rule => [rule.id, rule.type]) : []), holders = new Map();
    for (const rule of b.list) {
      if (isErc(rule.type)) continue;
      const id = rule.id, same = holders.get(id);
      if (same) same.push(rule); else holders.set(id, [rule]);
      if (!same && !defaults.has(id)) continue;
      if (!rule.origin && defaults.get(id) === rule.type) rule.origin = {kind:"default", key:id};
      rule.id = G.Waffle.id();
    }
    for (const doc of boardsOf(project)) for (const waiver of Array.isArray(doc.drcWaivers) ? doc.drcWaivers : []) {
      const matching = holders.get(waiver?.ruleId)?.filter(rule => appliesToBoard(rule, doc.id) && (!waiver.rule || rule.name === waiver.rule));
      if (matching?.length === 1 && matching[0].id !== waiver.ruleId) waiver.ruleId = matching[0].id;
    }
    views.delete(b);
    project.rules = b;
    // Remember which source rows became editable. A later deletion or board-scope
    // change must survive export even when the final imported rule was removed.
    const boards = new Set([...previous.list,...b.list].filter(r=>r.origin?.kind==="import"&&r.origin.tool==="Altium").map(r=>r.origin.board));
    for (const doc of project.documents || []) {
      if (!boards.has(doc.id) || doc.kind!=="pcb") continue;
      const old=originRecords(doc,previous.list), current=originRecords(doc,b.list);
      for(const r of b.list){
        const n=old.get(r.id)||current.get(r.id);
        if(n&&r.origin?.board===doc.id&&r.origin.record==null)r.origin.record=n;
      }
      const records=new Set([...old.values(),...current.values()]);
      const saved = doc.appliedSourceRuleRecords || [];
      if ([...records].some(n => !saved.includes(n)))
        doc.appliedSourceRuleRecords = [...new Set([...saved,...records])].sort((a,b) => a-b);
    }
    // The book and, on each board, the waivers that follow a rule's new id and the record of the source rules made editable.
    G.WaffleJournal?.wrote?.([{fields: ["rules"]}, ...boardsOf(project).map(doc => ({doc, fields: ["drcWaivers", "appliedSourceRuleRecords"]}))], project);
    return result;
  }
  // A working view groups types and fills defaults for controls. Keep saved records in their authored
  // slots, including shared or ERC rules between them. New records join at the end; priority is explicit.
  function replaceRules(list, applies, updates) {
    const positions = new Map(), used = new Set(), result = [];
    for (let n = updates.length - 1; n >= 0; n--) {
      const id = updates[n].id;
      if (!positions.has(id)) positions.set(id, []);
      positions.get(id).push(n);
    }
    for (const original of list) {
      if (!applies(original)) { result.push(original); continue; }
      const index = positions.get(original.id)?.pop();
      if (index !== undefined) { result.push(updates[index]); used.add(index); }
    }
    for (const [index, rule] of updates.entries()) if (!used.has(index)) result.push(rule);
    return result;
  }
  const ranked = list => list.slice().sort((x, y) => (x.priority ?? 1) - (y.priority ?? 1));
  const byType = list => { const m = new Map(); for (const r of list) if (m.has(r.type)) m.get(r.type).push(r); else m.set(r.type, [r]); return m; };
  // One order of `rules` that keeps each of `orders`, or null when they contradict each other.
  function ordered(rules, orders) {
    const before = new Map(rules.map(r => [r, []])), state = new Map(), out = [];
    for (const order of orders) order.forEach((r, i) => { if (i) before.get(r).push(order[i - 1]); });
    const visit = r => {
      if (state.has(r)) return state.get(r);
      state.set(r, false);
      for (const first of before.get(r)) if (!visit(first)) return false;
      out.push(r); state.set(r, true);
      return true;
    };
    return rules.every(visit) ? out : null;
  }
  // Rule `r` as the other boards keep it when board `id` leaves it, and that board's own copy (edit() gives it an id).
  const withoutBoard = (r, id) => r.boards ? {...r, boards:r.boards.filter(x => x !== id)} : {...r, exceptBoards:[...(r.exceptBoards || []), id]};
  const ownCopy = ({exceptBoards, ...r}, id) => ({...r, boards:[id]});
  // The rules that apply to `board` become `set` (a version 2 set as the editor keeps it); `extras` maps a rule
  // id to its v3 fields {severity, where, boards, origin}. ERC rules and what other boards read stay, but for the
  // edits of a shared rule: it is the project's, and editing it here edits it for every board it applies to.
  // alone: a shared rule the set changes or leaves out stays the others', and this board gets its own instead.
  // The types a set imports for its board are always replaced that way. migrated: `set` is what migrate() returned.
  function setBoard(b, project, board, set, extras = new Map(), {alone = false, migrated = false} = {}) {
    const applies = layoutRule(board), boards = boardsOf(project), others = boards.filter(d => d.id !== board?.id);
    const baseline = forBoard(project, board, b), prior = new Map(baseline.list.map(r => [r.id, r]));
    const mine = new Map(b.list.filter(applies).map(r => [r.id, r])), edited = (migrated ? set : R().migrate(set)).list, ids = new Set(edited.map(r => r.id));
    const same = (x, y) => x === y || typeof x === "object" && typeof y === "object" && JSON.stringify(x) === JSON.stringify(y), shared = r => others.some(d => appliesToBoard(r, d.id));
    const imported = new Set(board ? edited.filter(r => !mine.has(r.id) && extras.get(r.id)?.origin?.board === board.id).map(r => r.type) : []);
    const apart = type => !!board && (alone || imported.has(type));
    // A board added later reads the project-wide rules: a type keeps one set of them. The last board to read them changes
    // them; while another board reads some, what this board changes becomes its own.
    const elsewhere = type => b.list.some(r => r.type === type && !r.boards && (!applies(r) || shared(r)));
    // What other boards read, in order, before the edit; what comes in the place of a rule; this board's rules in order.
    const read = others.map(d => ranked(b.list.filter(layoutRule(d)))), place = new Map(), fresh = new Set(), late = new Set(), next = [];
    for (const r of edited) {
      const was = mine.get(r.id), view = prior.get(r.id), x = extras.get(r.id) || {};
      let rec = {...(was?.type === r.type ? was : r)}; // migrate() returned copies
      if (view?.type === r.type) for (const k of new Set([...Object.keys(view), ...Object.keys(r)])) {
        if (k === "priority" || same(r[k], view[k])) continue;
        if (r[k] === undefined) delete rec[k]; else rec[k] = clone(r[k]);
      }
      for (const k of V3_FIELDS) {
        const v = Object.hasOwn(x, k) ? x[k] : was?.[k];
        if (same(rec[k], v)) continue;
        if (v == null || Array.isArray(v) && !v.length) delete rec[k];
        else rec[k] = clone(v);
      }
      if (board && !rec.origin?.board && rec.boards && !same(rec.boards, was?.boards) && boards.every(d => rec.boards.includes(d.id))) delete rec.boards;
      if (!was) {
        if (alone && others.length && !rec.boards) {
          const last = !elsewhere(r.type) && [...mine.values()].find(q => q.type === r.type && !q.boards && !shared(q));
          if (last) rec.exceptBoards = [...last.exceptBoards]; else rec = ownCopy(rec, board.id);
        }
        fresh.add(rec);
      } else {
        const theirs = shared(was), copy = apart(r.type) && !same(rec, was) && (theirs || alone && others.length && !was.boards && elsewhere(r.type));
        if (copy) rec = ownCopy(rec, board.id);
        place.set(was, copy && theirs ? [withoutBoard(was, board.id), rec] : [rec]);
      }
      if (others.some(d => layoutRule(d)(rec) && !(was && layoutRule(d)(was)))) late.add(rec);
      next.push(rec);
    }
    // What the set leaves out goes, but for what other boards read, and a project-wide rule only this board's own replace:
    // a board added later reads it.
    const wants = byType(next), owned = type => !!wants.get(type)?.every(r => r.boards) && !elsewhere(type);
    for (const r of mine.values()) if (!ids.has(r.id)) place.set(r, apart(r.type) && (shared(r) || !r.boards && owned(r.type)) ? [withoutBoard(r, board.id)] : []);
    b.list = b.list.flatMap(r => place.get(r) || [r]).concat([...fresh]);
    const rows = byType(ranked(b.list.filter(r => r.where !== "schematic")));
    for (const [type, want] of wants) arrange(type, want, rows.get(type));
    // A rule this edit brings to another board, or to one added later, keeps its name there; one the board already has
    // under that name is numbered.
    const given = new Set(next);
    for (const d of [...others, {id:null}]) {
      const names = new Set(next.filter(layoutRule(d)).map(r => r.name.toLowerCase()));
      for (const r of b.list) if (names.has(r.name?.toLowerCase()) && layoutRule(d)(r) && !given.has(r)) {
        const base = r.name.slice(0, 120).trimEnd(), taken = new Set(b.list.map(q => q.name?.toLowerCase()));
        for (let n = 2; taken.has(r.name.toLowerCase()); n++) r.name = base + " " + n;
      }
    }
    const keys = pickKeys(set);
    if (same(keys, pickKeys(baseline))) return b;
    if (!board || !others.length) { if (Object.keys(keys).length) b.keys = keys; else delete b.keys; if (!others.length) delete b.boardKeys; return b; }
    // What the project has and this board does not is stored empty: an absent key reads the project's.
    for (const k of KEY_FIELDS) if (b.keys?.[k] && !keys[k]) keys[k] = k === "ruleSets" ? [] : {};
    b.boardKeys = {...b.boardKeys, [board.id]: keys};
    if (!Object.keys(keys).length || same(keys, b.keys)) delete b.boardKeys[board.id];
    if (!Object.keys(b.boardKeys).length) delete b.boardKeys;
    return b;

    // The priorities of a type's rules (`rows`, in order), so that this board reads them as the set has them (`want`)
    // and each other board as before. Saved priorities stay when they already say so.
    function arrange(type, want, rows) {
      const wanted = new Set(want), now = rows.filter(r => wanted.has(r));
      if (!want.some(r => fresh.has(r) || late.has(r)) && now.every((r, i) => r === want[i])) return;
      if (!others.length) { want.forEach((r, i) => { r.priority = i + 1; }); return; }
      let orders = others.map((d, i) => read[i].flatMap(r => (place.get(r) || [r]).filter(q => q.type === type && layoutRule(d)(q))));
      // A new rule put first is first on every board. Any other rule new to a board comes after what that board reads,
      // unless a rule it comes before here is among them.
      const kept = want.findIndex(r => !fresh.has(r)), top = new Set(kept < 0 ? want : want.slice(0, kept)), base = [...top, ...rows.filter(r => !top.has(r))];
      if (want.some(r => late.has(r))) others.forEach((d, i) => {
        const held = new Set(orders[i]), longer = orders.slice();
        longer[i] = [...orders[i], ...want.filter(r => late.has(r) && !top.has(r) && !held.has(r) && layoutRule(d)(r))];
        if (ordered(base, [want, ...longer])) orders = longer;
      });
      const tries = [orders];
      if (!board) tries.push([]);
      else if (!apart(type)) {
        // Shared rules changed places: they do so on every board, around the rules that are not this board's.
        const rank = new Map(want.map((r, i) => [r, i]));
        tries.push(orders.map(list => {
          const moved = list.filter(r => rank.has(r)).sort((x, y) => rank.get(x) - rank.get(y));
          return list.map(r => rank.has(r) ? moved.shift() : r);
        }));
      }
      for (const orders of tries) {
        const order = ordered(base, [want, ...orders]);
        if (order) { order.forEach((r, i) => { r.priority = i + 1; }); return; }
      }
      // No one order gives every board its own: this board keeps the type for itself.
      want.forEach((r, i) => {
        const own = shared(r) ? ownCopy(r, board.id) : r;
        if (own !== r) { b.list.splice(b.list.indexOf(r), 1, withoutBoard(r, board.id), own); next[next.indexOf(r)] = own; }
        own.priority = i + 1;
      });
    }
  }
  // Boards `ids` left the project: their own rules and keys go with them, the project's rules stay.
  function dropBoards(project, ids) {
    const gone = new Set(ids), rules = project?.rules, names = r => [...(r.boards || []), ...(r.exceptBoards || [])];
    if (!plain(rules) || project.atriumCompat?.top?.rules || !rules.list.some(r => names(r).some(id => gone.has(id))) && !ids.some(id => rules.boardKeys?.[id])) return;
    edit(project, b => {
      b.list = b.list.flatMap(r => {
        const out = {...r};
        for (const k of ["boards", "exceptBoards"]) if (r[k]) {
          out[k] = r[k].filter(id => !gone.has(id));
          if (!out[k].length) delete out[k];
        }
        return r.boards && !out.boards ? [] : [out];
      });
      for (const id of ids) delete b.boardKeys?.[id];
      if (b.boardKeys && !Object.keys(b.boardKeys).length) delete b.boardKeys;
    });
  }
  function setNetScope(project, value, origin = null) {
    const H = G.WaffleHierarchy;
    if (!H?.SCOPES.includes(value)) fail("Unknown net identifier scope.");
    edit(project, b => {
      let current = H.scopeRule(b);
      if (!current) {
        current = {id:G.Waffle.id(), type:"ercNetScope", name:"NetIdentifierScope", enabled:true, priority:1, scope:G.WaffleDesignQueryRecord.selector("all"), where:"schematic"};
        b.list.push(current);
      }
      current.netScope = value;
      if (origin) current.origin = origin;
      else if (current.origin?.kind === "import") delete current.origin;
    });
  }
  // The ERC rules of the book become `rules` (the editor's Schematic view).
  function setErc(b, rules) { b.list = replaceRules(b.list, r => isErc(r.type), clone(rules)); return b; }
  function setCalculationOptions(b, rules, before, defaults, beforeDefaults) {
    const changed = new Map(), was = new Map(before.map(r => [r.id, r]));
    for (const r of rules) {
      const old = was.get(r.id);
      if (!old) continue;
      const options = {};
      if (old.enabled !== r.enabled) options.enabled = r.enabled;
      if (old.severity !== r.severity) options.severity = r.severity;
      if (Object.keys(options).length) changed.set(r.id, options);
    }
    if (changed.size) b.list = b.list.map(r => r.type === CALCULATION && changed.has(r.id) ? {...r, ...changed.get(r.id)} : r);
    const current = {...b.calculationTolerances};
    for (const type of TOLERANCE_TYPES) {
      if (defaults[type] === beforeDefaults[type]) continue;
      if (defaults[type] === undefined) delete current[type];
      else current[type] = defaults[type];
    }
    if (Object.keys(current).length) b.calculationTolerances = current;
    else delete b.calculationTolerances;
  }
  // A board's rules become `set`, as one edit. Class and pair keys the set carries go to the signal model.
  // alone: rules it shares with other boards change for this board only.
  function store(project, board, set, extras, options) {
    if (board != null && (!project || G.Waffle.findDocument(project, board, "pcb") !== board)) fail("Choose a board layout in this project.");
    edit(project, b => setBoard(b, project, board, set, extras, options));
    classes(project, board, set);
  }
  function classes(project, board, set) {
    const S = G.WaffleSignals, keys = {};
    for (const k of CLASS_KEYS) if (set?.[k] !== undefined) keys[k] = set[k];
    if (!Object.keys(keys).length) return;
    if (!S?.applyClasses) fail("Signals are not loaded: net classes and pairs can't be changed.");
    S.applyClasses(project, board, keys);
  }
  // Imported documents (WaffleImportLink.reconcile): each board's rules (an importer writes doc.rules on the
  // documents it returns) become that board's rules in the book, its class keys the signal model's; a source
  // tool's net identifier scope hint (doc.netScope) becomes the ercNetScope rule when the project has none.
  function absorb(project, docs) {
    const boards = docs.filter(d => d?.kind === "pcb" && d.rules != null);
    const rebind = [];
    if (boards.length) edit(project, b => {
      for (const d of boards) {
        const set = R().migrate(d.rules), ids = new Map(), legacyClassRules = d.rules.version === 1;
        const inheritedDefaults = new Set(d.rules.list?.filter(rule => rule.origin?.kind === "default" && rule.origin.key === rule.id).map(rule => rule.id));
        for (const rule of set.list) if (!G.WaffleUUID.isV7(rule.id)) {
          // A foreign class can derive a scoped fallback from a default template.
          if (inheritedDefaults.has(rule.id) || (legacyClassRules && G.WaffleDesignQueryRecord.isAll(rule.scope)))
            rule.origin = {kind:"default",key:rule.id};
          const id = G.Waffle.id();
          ids.set(rule.id, id); rule.id = id;
        }
        if (Array.isArray(d.drcWaivers)) for (const waiver of d.drcWaivers) {
          if (ids.has(waiver?.ruleId)) rebind.push([waiver, ids.get(waiver.ruleId)]);
        }
        setBoard(b, project, d, set, new Map(set.list.map(r => [r.id, {origin:r.origin}])), {alone:true, migrated:true});
      }
    });
    for (const [waiver, id] of rebind) waiver.ruleId = id;
    for (const d of boards) { classes(project, d, d.rules); delete d.rules; }
    const hints = docs.filter(d => typeof d?.netScope === "string").map(d => d.netScope);
    if (hints.length && !hints.includes("global") && ["automatic", "flat", "hierarchical", "strict-hierarchical"].includes(hints[0]) && !book(project).list.some(r => r.type === "ercNetScope"))
      edit(project, b => { b.list.push({id: G.Waffle.id(), type: "ercNetScope", name: "NetIdentifierScope", enabled: true, priority: 1, scope: G.WaffleDesignQueryRecord.selector("all"), where: "schematic", netScope: hints[0]}); });
    return boards.length;
  }

  const CLEARANCE_KEY = /^assembly\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
  // Board-to-board clearance for product assemblies, stored on a 1-line assembly row so editing it never
  // materializes PCB rules or rewrites .wpcb waivers. Defaults to 1 mm warning.
  function betweenBoards(project) {
    if (plain(project)) {
      for (const key of Object.keys(project).filter(k => CLEARANCE_KEY.test(k)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
        const r = project[key];
        if (!plain(r) || r.format !== "waffle-assembly-1" || r.type !== "clearance") continue;
        if (typeof r.gap === "number" && Number.isFinite(r.gap) && r.gap >= 0 && r.gap <= 1e6 && SEVERITIES.includes(r.severity))
          return {gap: r.gap, severity: r.severity, id: CLEARANCE_KEY.exec(key)[1]};
      }
    }
    return {gap: 1, severity: "warning", id: null};
  }

  const registerWithModel = W => {
    W.registerValidator?.("rules", {
      project(p, {invalid, lenient}) {
        if (p.rules != null) validate(p.rules, invalid, lenient);
      }
    });
  };
  Host.when("model", registerWithModel, "validator:rules");

  return Object.freeze({VERSION, SEVERITIES, WHERE, CLASS_KEYS, CALCULATION, types, ercType, isErc, appliesToBoard, layoutRule, validate, setAside, strip, book, forBoard, erc, ercFallbacks, betweenBoards, sourceDocument, originRecords, edit, setBoard, setErc, setNetScope, setCalculationOptions, store, dropBoards, absorb,
    LEVEL_SEVERITY, SEVERITY_LEVEL});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleProjectRules;
