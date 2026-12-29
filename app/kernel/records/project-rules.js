"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Unified project rules store (app/kernel/records/project-rules.js, version 3): layout + ERC rules.
globalThis.WaffleProjectRules = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, VERSION = 3, plain = Host.isPlain, fail = m => { throw Object.assign(Error(m), {quiet: true}); };
  const R = () => Host.get("rulesEngine") || fail("Design rules are not loaded."), clone = v => (v == null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v) ? v : JSON.parse(JSON.stringify(v)));
  const SEVERITIES = ["fatal", "error", "warning", "hint", "off"], WHERE = ["schematic", "layout", "both"], V3_FIELDS = ["severity", "where", "boards", "exceptBoards", "sheets", "origin"];
  const KEY_FIELDS = ["ruleSets", "netCurrents", "classCurrents"], CLASS_KEYS = ["netClasses", "diffPairs", "diffPairClasses"], CALCULATION = "ercCalculationAssertion";
  const BOOK_KEYS = new Set(["format", "version", "units", "list", "keys", "boardKeys", "calculationTolerances"]), TOLERANCE_TYPES = new Set(["resistor", "capacitor", "inductor"]);
  const LEVEL_SEVERITY = {"No Report": "off", Warning: "warning", Error: "error", Fatal: "fatal"}, SEVERITY_LEVEL = {off: "No Report", hint: "Warning", warning: "Warning", error: "Error", fatal: "Fatal"};
  const ERC_ALLOWED = new Set(["id", "type", "name", "comment", "enabled", "priority", "scope", ...V3_FIELDS, "matrix", "netScope"]);
  const boardsOf = p => (p?.documents || []).filter(d => d?.kind === "pcb"), ercType = id => "erc" + id.charAt(0).toUpperCase() + id.slice(1), ercChecks = () => Host.get("erc")?.CHECKS || [];
  const isErc = t => /^erc[A-Z]/.test(String(t || "")), appliesToBoard = (r, id) => (!r.boards || r.boards.includes(id)) && !r.exceptBoards?.includes(id);
  const layoutRule = board => r => !isErc(r.type) && r.where !== "schematic" && (board ? appliesToBoard(r, board.id) : !r.boards?.length);
  const boardGroup = r => JSON.stringify([r.boards || null, r.exceptBoards || null]), same = (x, y) => x === y || typeof x === "object" && typeof y === "object" && JSON.stringify(x) === JSON.stringify(y);

  function types() {
    const out = {};
    for (const [k, t] of Object.entries(R().types)) out[k] = {title: t.title, category: t.category, domains: ["layout"], where: "layout", defaultSeverity: "error"};
    for (const c of ercChecks()) out[ercType(c.id)] = {title: c.name, category: c.authored ? c.group : "Schematic", domains: c.id === "boardMismatch" ? ["schematic", "layout"] : ["schematic"], where: "schematic", defaultSeverity: LEVEL_SEVERITY[c.level] || "warning", check: c.id};
    out[CALCULATION] ||= {title: "Calculation assertion", category: "Calculations", domains: ["schematic"], where: "schematic", defaultSeverity: "error", check: "calculationAssertion"};
    out.ercPinMatrix = {title: "Connection Matrix", category: "Schematic", domains: ["schematic"], where: "schematic", defaultSeverity: "error"};
    out.ercNetScope = {title: "Net Identifier Scope", category: "Schematic", domains: ["schematic"], where: "schematic", defaultSeverity: "error"};
    return out;
  }
  function validate(book, invalid, lenient = false, {allowUnknownScopes = lenient} = {}) {
    const bad = typeof invalid === "function" ? m => { invalid(m); throw Error(m); } : m => fail(m || "Invalid project rules."), chk = (ok, m) => { if (!ok) bad(m); };
    chk(plain(book) && book.format === "atrium-rules" && book.units === "mm", "Project rules must be a Waffle rules book in millimetres.");
    chk(book.version === VERSION || lenient && book.version > VERSION, "Unsupported project rules version " + book.version + (book.version < VERSION ? " (a pre-release Waffle format, which is not supported: re-import the design)." : "."));
    if (!lenient) for (const k of Object.keys(book)) chk(BOOK_KEYS.has(k), "Project rules contain the unsupported setting " + k + ".");
    chk(Array.isArray(book.list) && book.list.length <= 20000, "Project rules need a list of rules.");
    chk(book.calculationTolerances === undefined || plain(book.calculationTolerances) && Object.entries(book.calculationTolerances).every(([t, f]) => TOLERANCE_TYPES.has(t) && Number.isFinite(f) && f >= 0), "Default calculation tolerances need a component type and a non-negative fraction.");
    const ercIds = new Set(ercChecks().map(c => ercType(c.id))), layout = [], seen = new Set(), aIds = new Set(), aTargets = new Set(), recs = G.WaffleDesignQueryRecord;
    for (const r of book.list) {
      chk(plain(r) && typeof r.type === "string", "A rule needs a type.");
      chk(r.severity === undefined || SEVERITIES.includes(r.severity), (r.name || r.type) + ": severity is fatal, error, warning, hint or off.");
      chk(r.where === undefined || WHERE.includes(r.where), (r.name || r.type) + ": where is schematic, layout or both.");
      for (const k of ["boards", "exceptBoards", "sheets"]) chk(r[k] === undefined || Array.isArray(r[k]) && r[k].length && r[k].length <= 1000 && r[k].every(x => typeof x === "string" && x.length <= 128), (r.name || r.type) + ": " + k + " lists document ids.");
      chk(!(r.exceptBoards && (r.boards || isErc(r.type))), "Excluded boards apply only to project-wide layout rules.");
      chk(r.origin === undefined || plain(r.origin) && typeof r.origin.kind === "string", (r.name || r.type) + ": origin needs a kind.");
      chk(recs.valid(r.scope, {allowUnknown: allowUnknownScopes}) || recs.isFuture(r.scope), (r.name || r.type) + " has an invalid native scope.");
      if (isErc(r.type)) {
        chk(lenient || r.type === "ercPinMatrix" || r.type === "ercNetScope" || r.type === CALCULATION || ercIds.has(r.type) || !ercIds.size, "Unknown schematic rule type " + r.type + ".");
        if (!lenient) for (const k of Object.keys(r)) chk(ERC_ALLOWED.has(k), r.type + " contains the unsupported setting " + k + ".");
        chk(typeof r.id === "string" && !!r.id && r.id.length <= 128, "Each rule needs an identifier.");
        if (r.type === CALCULATION) {
          const o = r.origin, sid = x => typeof x === "string" && x.length > 0 && x.length <= 128;
          chk(o?.kind === "calculation" && [o.sheet, o.object, o.assertion].every(sid) && r.where === "schematic" && r.sheets?.length === 1 && r.sheets[0] === o.sheet && (recs.isAll(r.scope) || recs.isFuture(r.scope)) && !r.boards && !r.matrix && !r.netScope, "A calculation rule must point to one schematic assertion.");
          const target = JSON.stringify([o.object, o.assertion]);
          chk(!aIds.has(r.id) && !aTargets.has(target), "Each calculation assertion needs one rule with a unique ID.");
          aIds.add(r.id); aTargets.add(target);
        }
        chk(r.matrix === undefined || plain(r.matrix) && Object.entries(r.matrix).every(([k, v]) => { const m = /^(\d+),(\d+)$/.exec(k); return !!m && +m[1] <= 31 && +m[2] <= 31 && SEVERITY_LEVEL[v] !== undefined; }), "ercPinMatrix maps pin, port and sheet-entry type pairs to severities.");
        chk(r.netScope === undefined || typeof r.netScope === "string", "ercNetScope needs a scope."); continue;
      }
      layout.push(r); const k = r.id + "\u0001" + boardGroup(r); chk(!seen.has(k), "Each rule needs a unique identifier (" + r.id + ")."); seen.add(k);
    }
    for (const [k, v] of [["keys", book.keys], ...Object.entries(book.boardKeys || {}).map(([id, x]) => ["boardKeys." + id, x])]) chk(v === undefined || plain(v) && (lenient || Object.keys(v).every(x => KEY_FIELDS.includes(x))), "Project rules " + k + " hold rule sets and currents only.");
    chk(book.boardKeys === undefined || plain(book.boardKeys), "Project rules boardKeys map boards to keys.");
    const groups = new Map(), Rr = R();
    for (const r of layout) { const g = boardGroup(r); (groups.get(g) || groups.set(g, []).get(g)).push(r); }
    let mergedRuleSets = book.keys?.ruleSets;
    const boardRuleSets = groups.size ? Object.values(book.boardKeys || {}).map(x => x?.ruleSets).filter(Boolean) : [];
    if (boardRuleSets.length) {
      const validList = a => Array.isArray(a) && a.every(s => typeof s?.name === "string");
      if ((mergedRuleSets === undefined || validList(mergedRuleSets)) && boardRuleSets.every(validList)) {
        const merged = mergedRuleSets ? [...mergedRuleSets] : [], seenNames = new Set(merged.map(y => y.name.toLowerCase()));
        for (const list of boardRuleSets) {
          const add = list.filter(s => !seenNames.has(s.name.toLowerCase()));
          if (!add.length) continue;
          merged.push(...add); for (const s of add) seenNames.add(s.name.toLowerCase());
        }
        mergedRuleSets = merged;
      } else mergedRuleSets = boardRuleSets.find(a => !validList(a)) ?? mergedRuleSets;
    }
    for (const [, list] of groups) {
      try { Rr.validate({format: "atrium-rules", version: 2, units: "mm", list: list.map(strip), ...(mergedRuleSets ? {ruleSets: mergedRuleSets} : {})}, {allowFuture: true, allowUnknown: allowUnknownScopes}); }
      catch (e) { if (!lenient) bad(e.message); /* silent: probe (lenient validation tolerates future rule formats) */ }
    }
    return book;
  }
  function setAside(b) {
    if (!plain(b) || b.format !== "atrium-rules" || b.version !== VERSION) return null;
    const rec = {}, split = (o, allowed) => { const ks = {}; let n = 0; for (const k of Object.keys(o)) if (!allowed.has(k)) { ks[k] = o[k];
        n++; } if (!n) return null; const order = Object.keys(o); for (const k in ks) delete o[k];
      return {keys: ks, order}; };
    const top = split(b, BOOK_KEYS); if (top) Object.assign(rec, top);
    if (Array.isArray(b.keys?.ruleSets)) for (const e of b.keys.ruleSets) { const x = plain(e) && split(e, new Set(["name", "enabled", "description"]));
      if (x) ((rec.entries ||= {})["keys.ruleSets"] ||= {})[String(e.name).toLowerCase()] = x; }
    const ercIds = new Set([...ercChecks().map(c => ercType(c.id)), "ercPinMatrix", "ercNetScope", CALCULATION]);
    if (Array.isArray(b.list)) {
      const kept = [];
      b.list.forEach((r, i) => {
        if (!plain(r) || typeof r.type !== "string") { (rec.rules ||= []).push([i, r]); return; }
        if (isErc(r.type)) { if (!ercIds.has(r.type)) { (rec.rules ||= []).push([i, r]); return; } const x = split(r, ERC_ALLOWED); if (x) (rec.fields ||= {})[r.id] = x; kept.push(r); return; }
        const c = {...r}; for (const k of V3_FIELDS) delete c[k];
        const got = R().setAside({format: "atrium-rules", version: 2, units: "mm", list: [c]}); if (got?.rules?.length) { (rec.rules ||= []).push([i, r]); return; }
        const x = got?.fields?.[r.id]; if (x) { for (const k in x.keys) delete r[k]; (rec.fields ||= {})[r.id] = x; }
        kept.push(r);
      });
      if (rec.rules) b.list = kept;
    }
    return Object.keys(rec).length ? rec : null;
  }
  const strip = r => { const o = {}; for (const [k, v] of Object.entries(r)) if (!V3_FIELDS.includes(k)) o[k] = clone(v); if (r.severity === "off") o.enabled = false; return o; };
  const pickKeys = set => { const k = {}; for (const f of KEY_FIELDS) if (set?.[f] !== undefined) k[f] = clone(set[f]); return k; };
  const defaultBooks = new WeakMap(), views = new WeakMap(), fresh = () => { const d = R().migrate(R().defaults()), ks = pickKeys(d);
    return {format: "atrium-rules", version: VERSION, units: "mm", list: d.list, ...(Object.keys(ks).length ? {keys: ks} : {})}; };
  const book = p => (plain(p?.rules) ? p.rules : !p || typeof p !== "object" ? fresh() : defaultBooks.get(p) || defaultBooks.set(p, fresh()).get(p));
  function forBoard(project, board, b = book(project)) {
    const per = views.get(b) || views.set(b, new Map()).get(b), key = board?.id || "__project__", hit = per.get(key), undo = G.WaffleJournal;
    const version = board && b === project?.rules && typeof undo?.outer === "function" && undo?.documentVersions?.(board, project) ? undo.outer() : null;
    if (hit && version != null && hit.undo === undo && hit.version === version) return hit.set;
    const overrides = board ? b.boardKeys?.[board.id] : null, inputs = JSON.stringify([b.list, b.keys, overrides]);
    const set = hit?.inputs === inputs ? hit.set : R().normalize({format: "atrium-rules", version: 2, units: "mm", list: b.list.filter(layoutRule(board)).map(strip), ...clone(b.keys || {}), ...clone(overrides || {})});
    per.set(key, {set, inputs, undo, version}); return set;
  }
  const ercFallbacks = (project, b = book(project)) => { const first = new Map();
    for (const r of b.list.filter(r => isErc(r.type) && r.enabled !== false && G.WaffleDesignQueryRecord.isAll(r.scope) && !r.sheets).sort((x, y) => (x.priority || 1) - (y.priority || 1))) if (!first.has(r.type)) first.set(r.type, r);
    return first; };
  function erc(project, b = book(project)) {
    const E = Host.get("erc"); if (!E) return null; const cfg = E.defaults();
    for (const r of ercFallbacks(project, b).values()) {
      if (r.type === "ercPinMatrix") for (const [k, v] of Object.entries(r.matrix || {})) cfg.matrix[k] = SEVERITY_LEVEL[v];
      else if (r.type === "ercNetScope") cfg.scope = r.netScope;
      else { const id = types()[r.type]?.check; if (id) cfg.checks[id] = SEVERITY_LEVEL[r.severity || "error"]; }
    }
    return E.stored(cfg);
  }
  const sourceDocument = doc => (!doc || doc.sourceRules !== undefined ? doc : Host.get("importReports")?.sourceDocument(doc) || doc);
  function originRecords(doc, list) {
    const res = new Map(), sources = sourceDocument(doc)?.sourceRules, AR = Host.get("altiumRules"); let names;
    for (const r of list) {
      const o = r.origin; if (o?.kind !== "import" || o.tool !== "Altium" || o.board !== doc.id) continue;
      let n = o.record;
      if (n == null && sources && AR) {
        if (!names) { names = new Map();
          sources.forEach((line, i) => { const {kind, name} = AR.describe(line), k = kind.toLowerCase() + "\0" + name.toLowerCase(); names.set(k, names.has(k) ? null : i + 1); }); }
        n = names.get((R().types[r.type]?.altium || "").toLowerCase() + "\0" + r.name.toLowerCase());
      }
      if (Number.isInteger(n) && n >= 1 && n <= (sources?.length ?? 10000)) res.set(r.id, n);
    }
    return res;
  }
  function defineSets(project, b) {
    const known = new Set([b.keys, ...Object.values(b.boardKeys || {})].flatMap(k => k?.ruleSets || []).map(s => String(s.name).toLowerCase())), lost = b.list.filter(r => r.set && !isErc(r.type) && !known.has(r.set.toLowerCase()));
    for (const d of lost.length ? boardsOf(project) : []) if (lost.some(layoutRule(d))) b.boardKeys = {...b.boardKeys, [d.id]: pickKeys(forBoard(project, d, b))};
    for (const r of lost) if (!boardsOf(project).some(d => layoutRule(d)(r))) delete r.set;
  }
  function edit(project, fn) {
    if (!project) fail("Open a project first.");
    if (project.atriumCompat?.top?.rules) fail("The project rules in this file were saved by a newer Waffle. Edit them there; this version keeps them unchanged.");
    const prev = book(project), implicit = project.rules == null, b = clone(prev), res = fn(b), recs = G.WaffleDesignQueryRecord, newer = !!project.atriumCompat?.newer;
    b.version = VERSION; views.delete(b); defineSets(project, b);
    let prevById = null;
    for (const r of b.list) for (const key of ["scope", "scope2"]) {
      const sc = r[key]; if (!sc || recs.valid(sc)) continue;
      if (sc.kind && sc.languageVersion === undefined) { r[key] = R().scopeCopy(sc); continue; }
      if (!prevById) { prevById = new Map(); for (const q of prev.list) { let l = prevById.get(q.id); if (!l) prevById.set(q.id, l = []); l.push(q); } }
      const scJson = JSON.stringify(sc), saved = (prevById.get(r.id) || []).some(q => JSON.stringify(q[key]) === scJson);
      if (!saved || !(recs.isFuture(sc) || newer && recs.valid(sc, {allowUnknown: true}))) fail((r.name || r.type) + " has an invalid or unsupported native " + key + ".");
    }
    validate(b, undefined, false, {allowUnknownScopes: newer});
    const defaults = new Map(implicit ? prev.list.map(r => [r.id, r.type]) : []), holders = new Map();
    for (const rule of b.list) if (!isErc(rule.type)) {
      const id = rule.id, sameId = holders.get(id); if (sameId) sameId.push(rule); else holders.set(id, [rule]);
      if (!sameId && !defaults.has(id)) continue;
      if (!rule.origin && defaults.get(id) === rule.type) rule.origin = {kind: "default", key: id}; rule.id = G.Waffle.id();
    }
    for (const doc of boardsOf(project)) for (const w of Array.isArray(doc.drcWaivers) ? doc.drcWaivers : []) { const ms = holders.get(w?.ruleId)?.filter(r => appliesToBoard(r, doc.id) && (!w.rule || r.name === w.rule));
      if (ms?.length === 1 && ms[0].id !== w.ruleId) w.ruleId = ms[0].id; }
    views.delete(b); project.rules = b;
    const impBoards = new Set([...prev.list, ...b.list].filter(r => r.origin?.kind === "import" && r.origin.tool === "Altium").map(r => r.origin.board));
    for (const doc of project.documents || []) if (impBoards.has(doc.id) && doc.kind === "pcb") {
      const old = originRecords(doc, prev.list), cur = originRecords(doc, b.list);
      for (const r of b.list) { const n = old.get(r.id) || cur.get(r.id); if (n && r.origin?.board === doc.id && r.origin.record == null) r.origin.record = n; }
      const all = new Set([...old.values(), ...cur.values()]), saved = doc.appliedSourceRuleRecords || [], savedSet = new Set(saved);
      if ([...all].some(n => !savedSet.has(n))) doc.appliedSourceRuleRecords = [...new Set([...saved, ...all])].sort((a, b) => a - b);
    }
    G.WaffleJournal?.wrote?.([{fields: ["rules"]}, ...boardsOf(project).map(doc => ({doc, fields: ["drcWaivers", "appliedSourceRuleRecords"]}))], project); return res;
  }
  const replaceRules = (list, applies, updates) => { const pos = new Map(), used = new Set(), out = [];
    for (let n = updates.length - 1; n >= 0; n--) (pos.get(updates[n].id) || pos.set(updates[n].id, []).get(updates[n].id)).push(n);
    for (const r of list) { if (!applies(r)) { out.push(r); continue; } const i = pos.get(r.id)?.pop();
      if (i !== undefined) { out.push(updates[i]); used.add(i); } } updates.forEach((r, i) => { if (!used.has(i)) out.push(r); });
    return out; };
  const ranked = list => list.slice().sort((x, y) => (x.priority ?? 1) - (y.priority ?? 1)), byType = list => { const m = new Map();
    for (const r of list) (m.get(r.type) || m.set(r.type, []).get(r.type)).push(r); return m; };
  const ordered = (rules, orders) => {
    const before = new Map(rules.map(r => [r, []])), st = new Map(), out = [];
    for (const o of orders) o.forEach((r, i) => { if (i) before.get(r).push(o[i - 1]); });
    for (const start of rules) {
      if (st.has(start)) continue;
      const stack = [[start, 0]];
      st.set(start, false);
      while (stack.length) {
        const top = stack[stack.length - 1], r = top[0], deps = before.get(r);
        if (top[1] < deps.length) {
          const f = deps[top[1]++];
          if (st.has(f)) { if (!st.get(f)) return null; continue; }
          st.set(f, false); stack.push([f, 0]);
        } else { st.set(r, true); out.push(r); stack.pop(); }
      }
    }
    return out;
  };
  const withoutBoard = (r, id) => (r.boards ? {...r, boards: r.boards.filter(x => x !== id)} : {...r, exceptBoards: [...(r.exceptBoards || []), id]}), ownCopy = ({exceptBoards, ...r}, id) => ({...r, boards: [id]});
  function setBoard(b, project, board, set, extras = new Map(), {alone = false, migrated = false} = {}) {
    const applies = layoutRule(board), boards = boardsOf(project), others = boards.filter(d => d.id !== board?.id), baseline = forBoard(project, board, b);
    const prior = new Map(baseline.list.map(r => [r.id, r])), mine = new Map(b.list.filter(applies).map(r => [r.id, r])), edited = (migrated ? set : R().migrate(set)).list, ids = new Set(edited.map(r => r.id));
    const shared = r => others.some(d => appliesToBoard(r, d.id)), imported = new Set(board ? edited.filter(r => !mine.has(r.id) && extras.get(r.id)?.origin?.board === board.id).map(r => r.type) : []);
    const apart = t => !!board && (alone || imported.has(t)), elsewhereTypes = new Set();
    for (const r of b.list) if (!r.boards && (!applies(r) || shared(r))) elsewhereTypes.add(r.type);
    const elsewhere = t => elsewhereTypes.has(t), lastOwn = new Map();
    if (alone && others.length) for (const q of mine.values()) if (!q.boards && !shared(q) && !lastOwn.has(q.type)) lastOwn.set(q.type, q);
    const read = others.map(d => ranked(b.list.filter(layoutRule(d)))), place = new Map(), freshSet = new Set(), late = new Set(), next = [];
    for (const r of edited) {
      const was = mine.get(r.id), view = prior.get(r.id), x = extras.get(r.id) || {}; let rec = {...(was?.type === r.type ? was : r)};
      if (view?.type === r.type) for (const k of new Set([...Object.keys(view), ...Object.keys(r)])) if (k !== "priority" && !same(r[k], view[k])) { if (r[k] === undefined) delete rec[k];
        else rec[k] = clone(r[k]); }
      for (const k of V3_FIELDS) { const v = Object.hasOwn(x, k) ? x[k] : was?.[k];
        if (!same(rec[k], v)) { if (v == null || Array.isArray(v) && !v.length) delete rec[k];
          else rec[k] = clone(v); } }
      if (board && !rec.origin?.board && rec.boards && !same(rec.boards, was?.boards) && boards.every(d => rec.boards.includes(d.id))) delete rec.boards;
      if (!was) { if (alone && others.length && !rec.boards) { const last = !elsewhere(r.type) && lastOwn.get(r.type);
          if (last) rec.exceptBoards = [...last.exceptBoards]; else rec = ownCopy(rec, board.id); } freshSet.add(rec); }
      else { const theirs = shared(was), cp = apart(r.type) && !same(rec, was) && (theirs || alone && others.length && !was.boards && elsewhere(r.type));
        if (cp) rec = ownCopy(rec, board.id); place.set(was, cp && theirs ? [withoutBoard(was, board.id), rec] : [rec]); }
      if (others.some(d => layoutRule(d)(rec) && !(was && layoutRule(d)(was)))) late.add(rec); next.push(rec);
    }
    const wants = byType(next), owned = t => !!wants.get(t)?.every(r => r.boards) && !elsewhere(t);
    for (const r of mine.values()) if (!ids.has(r.id)) place.set(r, apart(r.type) && (shared(r) || !r.boards && owned(r.type)) ? [withoutBoard(r, board.id)] : []);
    b.list = b.list.flatMap(r => place.get(r) || [r]).concat([...freshSet]);
    const readByType = others.map((d, i) => {
      const ap = layoutRule(d), map = new Map();
      for (const r of read[i]) for (const q of place.get(r) || [r]) if (ap(q)) { let l = map.get(q.type); if (!l) map.set(q.type, l = []); l.push(q); }
      return map;
    });
    const rows = byType(ranked(b.list.filter(r => r.where !== "schematic"))), split = new Map();
    for (const [type, want] of wants) {
      const rs = rows.get(type), wanted = new Set(want);
      if (!want.some(r => freshSet.has(r) || late.has(r)) && rs.filter(r => wanted.has(r)).every((r, i) => r === want[i])) continue;
      if (!others.length) { want.forEach((r, i) => { r.priority = i + 1; }); continue; }
      let orders = readByType.map(m => m.get(type) || []);
      const kept = want.findIndex(r => !freshSet.has(r)), top = new Set(kept < 0 ? want : want.slice(0, kept)), base = [...top, ...rs.filter(r => !top.has(r))];
      if (want.some(r => late.has(r))) others.forEach((d, i) => { const held = new Set(orders[i]), longer = orders.slice(); longer[i] = [...orders[i], ...want.filter(r => late.has(r) && !top.has(r) && !held.has(r) && layoutRule(d)(r))]; if (ordered(base, [want, ...longer])) orders = longer; });
      const tries = [orders]; if (!board) tries.push([]); else if (!apart(type)) { const rk = new Map(want.map((r, i) => [r, i]));
        tries.push(orders.map(l => { const mv = l.filter(r => rk.has(r)).sort((x, y) => rk.get(x) - rk.get(y)); let mi = 0; return l.map(r => (rk.has(r) ? mv[mi++] : r)); })); }
      const hit = tries.map(o => ordered(base, [want, ...o])).find(Boolean);
      if (hit) { hit.forEach((r, i) => { r.priority = i + 1; }); continue; }
      want.forEach((r, i) => { const own = shared(r) ? ownCopy(r, board.id) : r; if (own !== r) split.set(r, own); own.priority = i + 1; });
    }
    if (split.size) {
      b.list = b.list.flatMap(r => split.has(r) ? [withoutBoard(r, board.id), split.get(r)] : [r]);
      for (let k = 0; k < next.length; k++) if (split.has(next[k])) next[k] = split.get(next[k]);
    }
    const given = new Set(next); let taken = null;
    for (const d of [...others, {id: null}]) {
      const ap = layoutRule(d), names = new Set(next.filter(ap).map(r => r.name.toLowerCase()));
      if (!names.size) continue;
      for (const r of b.list) if (names.has(r.name?.toLowerCase()) && ap(r) && !given.has(r)) {
        if (!taken) { taken = new Map(); for (const q of b.list) { const k = q.name?.toLowerCase(); if (k != null) taken.set(k, (taken.get(k) || 0) + 1); } }
        const oldKey = r.name.toLowerCase(), base = r.name.slice(0, 120).trimEnd();
        let cand = r.name, key = oldKey;
        for (let n = 2; taken.get(key) > 0; n++) { cand = base + " " + n; key = cand.toLowerCase(); }
        taken.set(oldKey, taken.get(oldKey) - 1); taken.set(key, (taken.get(key) || 0) + 1); r.name = cand;
      }
    }
    const keys = pickKeys(set); if (same(keys, pickKeys(baseline))) return b;
    if (!board || !others.length) { if (Object.keys(keys).length) b.keys = keys; else delete b.keys; if (!others.length) delete b.boardKeys; return b; }
    for (const k of KEY_FIELDS) if (b.keys?.[k] && !keys[k]) keys[k] = k === "ruleSets" ? [] : {};
    b.boardKeys = {...b.boardKeys, [board.id]: keys};
    if (!Object.keys(keys).length || same(keys, b.keys)) delete b.boardKeys[board.id];
    if (!Object.keys(b.boardKeys).length) delete b.boardKeys; return b;
  }
  function dropBoards(project, ids) {
    const gone = new Set(ids), rules = project?.rules, names = r => [...(r.boards || []), ...(r.exceptBoards || [])];
    if (!plain(rules) || project.atriumCompat?.top?.rules || !rules.list.some(r => names(r).some(id => gone.has(id))) && !ids.some(id => rules.boardKeys?.[id])) return;
    edit(project, b => {
      b.list = b.list.flatMap(r => { const out = {...r}; for (const k of ["boards", "exceptBoards"]) if (r[k]) { out[k] = r[k].filter(id => !gone.has(id)); if (!out[k].length) delete out[k]; } return r.boards && !out.boards ? [] : [out]; });
      for (const id of ids) delete b.boardKeys?.[id]; if (b.boardKeys && !Object.keys(b.boardKeys).length) delete b.boardKeys;
    });
  }
  const setNetScope = (project, value, origin = null) => { const H = G.WaffleHierarchy; if (!H?.SCOPES.includes(value)) fail("Unknown net identifier scope.");
    edit(project, b => { let cur = H.scopeRule(b); if (!cur) b.list.push(cur = {id: G.Waffle.id(), type: "ercNetScope", name: "NetIdentifierScope", enabled: true, priority: 1, scope: G.WaffleDesignQueryRecord.selector("all"), where: "schematic"}); cur.netScope = value; if (origin) cur.origin = origin; else if (cur.origin?.kind === "import") delete cur.origin; }); };
  const setErc = (b, rules) => { b.list = replaceRules(b.list, r => isErc(r.type), clone(rules)); return b; };
  function setCalculationOptions(b, rules, before, defaults, beforeDefaults) {
    const changed = new Map(), was = new Map(before.map(r => [r.id, r]));
    for (const r of rules) { const o = was.get(r.id); if (!o) continue; const opts = {}; if (o.enabled !== r.enabled) opts.enabled = r.enabled;
      if (o.severity !== r.severity) opts.severity = r.severity; if (Object.keys(opts).length) changed.set(r.id, opts); }
    if (changed.size) b.list = b.list.map(r => (r.type === CALCULATION && changed.has(r.id) ? {...r, ...changed.get(r.id)} : r));
    const cur = {...b.calculationTolerances}; for (const t of TOLERANCE_TYPES) if (defaults[t] !== beforeDefaults[t]) { if (defaults[t] === undefined) delete cur[t]; else cur[t] = defaults[t]; }
    if (Object.keys(cur).length) b.calculationTolerances = cur; else delete b.calculationTolerances;
  }
  const classes = (project, board, set) => { const S = G.WaffleSignals, ks = {}; for (const k of CLASS_KEYS) if (set?.[k] !== undefined) ks[k] = set[k];
    if (!Object.keys(ks).length) return; if (!S?.applyClasses) fail("Signals are not loaded: net classes and pairs can't be changed.");
    S.applyClasses(project, board, ks); };
  const store = (project, board, set, extras, options) => { if (board != null && (!project || G.Waffle.findDocument(project, board, "pcb") !== board)) fail("Choose a board layout in this project.");
    edit(project, b => setBoard(b, project, board, set, extras, options)); classes(project, board, set); };
  function absorb(project, docs) {
    const boards = docs.filter(d => d?.kind === "pcb" && d.rules != null), rebind = [];
    if (boards.length) edit(project, b => {
      for (const d of boards) {
        const set = R().migrate(d.rules), ids = new Map(), legacy = d.rules.version === 1, inherited = new Set(d.rules.list?.filter(r => r.origin?.kind === "default" && r.origin.key === r.id).map(r => r.id));
        for (const r of set.list) if (!G.WaffleUUID.isV7(r.id)) { if (inherited.has(r.id) || legacy && G.WaffleDesignQueryRecord.isAll(r.scope)) r.origin = {kind: "default", key: r.id};
          const id = G.Waffle.id(); ids.set(r.id, id); r.id = id; }
        for (const w of Array.isArray(d.drcWaivers) ? d.drcWaivers : []) if (ids.has(w?.ruleId)) rebind.push([w, ids.get(w.ruleId)]);
        setBoard(b, project, d, set, new Map(set.list.map(r => [r.id, {origin: r.origin}])), {alone: true, migrated: true});
      }
    });
    for (const [w, id] of rebind) w.ruleId = id; for (const d of boards) { classes(project, d, d.rules); delete d.rules; }
    const hints = docs.filter(d => typeof d?.netScope === "string").map(d => d.netScope);
    if (hints.length && !hints.includes("global") && ["automatic", "flat", "hierarchical", "strict-hierarchical"].includes(hints[0]) && !book(project).list.some(r => r.type === "ercNetScope"))
      edit(project, b => { b.list.push({id: G.Waffle.id(), type: "ercNetScope", name: "NetIdentifierScope", enabled: true, priority: 1, scope: G.WaffleDesignQueryRecord.selector("all"), where: "schematic", netScope: hints[0]}); });
    return boards.length;
  }
  const CLEARANCE_KEY = /^assembly\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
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
  Host.when("model", W => W.registerValidator?.("rules", {project(p, {invalid, lenient}) { if (p.rules != null) validate(p.rules, invalid, lenient); }}), "validator:rules");
  return Object.freeze({VERSION, SEVERITIES, WHERE, CLASS_KEYS, CALCULATION, types, ercType, isErc, appliesToBoard, layoutRule, validate, setAside, strip, book, forBoard, erc, ercFallbacks, betweenBoards, sourceDocument, originRecords, edit, setBoard, setErc, setNetScope, setCalculationOptions, store, dropBoards, absorb, LEVEL_SEVERITY, SEVERITY_LEVEL});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleProjectRules;
