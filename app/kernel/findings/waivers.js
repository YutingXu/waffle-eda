"use strict";
// Unified finding waivers (app/kernel/findings/waivers.js): pure model, no DOM.
if (!globalThis.WaffleFindings && typeof require === "function") require("./findings.js");
globalThis.WaffleWaivers = (() => {
  const G = globalThis, {hash, engine} = G.WaffleFindings, HOLDS = Object.freeze(["while-not-worse", "until-changed", "always"]), STORE_VERSION = 1, MAX = 5000, NOTE = 500;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v), str = v => typeof v === "string", stamp = () => new Date().toISOString().slice(0, 19) + "Z", newId = () => G.Waffle.id();
  const PCB_FIELDS = ["kind", "x", "y", "angle", "points", "width", "diameter", "drill", "slotLength", "slotAngle", "holeOnly", "w", "h", "shape", "layer", "fromLayer", "toLayer", "net", "pinNets", "def", "side", "mirror", "closed", "fill", "keepout", "keepoutRestrictions", "plated", "stackMode", "padStack", "template", "backdrill", "text", "size"];
  const STACK_FIELDS = {regions: ["stack", "points"], bends: ["a", "b", "angle", "radius", "width", "dynamic"], stiffeners: ["side", "material", "thickness", "points"]};
  const SCH_FIELDS = ["kind", "def", "ref", "unit", "part", "text", "net", "pinNets", "noConnect", "hidden"];
  const digest = (item, fields) => hash(JSON.stringify(fields.map(k => item[k] ?? null))), signature = (item, kind = "pcb") => (item ? digest(item, kind === "schematic" ? SCH_FIELDS : PCB_FIELDS) : null);
  const itemSignatures = (doc, item) => { const k = doc.kind === "schematic" ? "schematic" : "pcb", w = WaffleLayers.itemAsWritten(doc, item);
    return [signature(item, k), ...(w !== item ? [signature(w, k)] : [])]; };
  const STACK_ENTRIES = Object.entries(STACK_FIELDS), EMPTY_ROWS = Object.freeze([]);
  function stackRows(doc, id) {
    if (!plain(doc.stackup)) return EMPTY_ROWS;
    if (!activeCtx) {
      let out = null;
      for (let i = 0; i < STACK_ENTRIES.length; i++) {
        const [list, fields] = STACK_ENTRIES[i], arr = doc.stackup[list];
        if (!Array.isArray(arr)) continue;
        for (let j = 0; j < arr.length; j++) {
          const r = arr[j];
          if (plain(r) && r.id === id) (out ||= []).push([fields, r]);
        }
      }
      return out || EMPTY_ROWS;
    }
    let map = activeCtx.stack.get(doc);
    if (!map) {
      map = new Map();
      for (let i = 0; i < STACK_ENTRIES.length; i++) {
        const [list, fields] = STACK_ENTRIES[i], arr = doc.stackup[list];
        if (!Array.isArray(arr)) continue;
        for (let j = 0; j < arr.length; j++) {
          const r = arr[j];
          if (!plain(r) || r.id == null) continue;
          let rows = map.get(r.id);
          if (!rows) map.set(r.id, rows = []);
          rows.push([fields, r]);
        }
      }
      activeCtx.stack.set(doc, map);
    }
    return map.get(id) || EMPTY_ROWS;
  }
  const exists = (doc, id) => byId(doc).has(id) || stackRows(doc, id).length > 0;
  function signatures(doc, id) {
    if (activeCtx) {
      let cache = activeCtx.sigs.get(doc);
      if (cache?.has(id)) return cache.get(id);
      const item = byId(doc).get(id), own = item ? itemSignatures(doc, item) : [], rows = stackRows(doc, id);
      const res = rows.length ? [[...own.slice(0, 1), ...rows.map(([fields, r]) => digest(r, fields))].join("+"), ...own] : own;
      if (!cache) activeCtx.sigs.set(doc, cache = new Map());
      cache.set(id, res);
      return res;
    }
    const item = byId(doc).get(id), own = item ? itemSignatures(doc, item) : [], rows = stackRows(doc, id);
    return rows.length ? [[...own.slice(0, 1), ...rows.map(([fields, r]) => digest(r, fields))].join("+"), ...own] : own;
  }
  const idsOf = v => [...new Set((v.objects || []).map(o => o.id).filter(str))].sort(), copperOf = v => (str(v?.raw?.copper) && v.raw.copper ? v.raw.copper : null);
  const holdsFor = v => (v?.measure && Number.isFinite(v.measure.actual) && Number.isFinite(v.measure.required) ? "while-not-worse" : "until-changed"), holdsOf = w => (HOLDS.includes(w.holds) ? w.holds : holdsFor(w));
  const normMeasure = v => (v?.measure && Number.isFinite(v.measure.actual) ? {actual: v.measure.actual, required: v.measure.required ?? null, limit: v.measure.limit || "min", unit: v.measure.unit || "mm"} : null);
  const validPlace = p => plain(p) && str(p.path) && str(p.id) && p.id.length > 0;
  const validBoard = w => plain(w) && str(w.id) && str(w.key) && str(w.check) && Array.isArray(w.objects) && (w.objects.length > 0 || str(w.copper)) && w.objects.every(str) && plain(w.geometry);
  const validProject = w => plain(w) && str(w.id) && str(w.key) && str(w.check) && Array.isArray(w.objects) && w.objects.every(o => plain(o) && str(o.id)) &&
    (w.places === undefined || Array.isArray(w.places) && w.places.every(validPlace));
  function placed(project, p) {
    if (!plain(project) || !validPlace(p)) return false;
    if (p.path) { const top = p.path.split("/")[0]; return Object.hasOwn(project, "assembly." + top) || Object.hasOwn(project, "interface." + top); }
    if (Object.hasOwn(project, "assembly." + p.id) || Object.hasOwn(project, "interface." + p.id)) return true;
    if (!Array.isArray(project.variants)) return false;
    if (!activeCtx) return project.variants.some(v => v?.id === p.id);
    let set = activeCtx.variants.get(project);
    if (!set) {
      set = new Set();
      for (const v of project.variants) if (v?.id != null) set.add(v.id);
      activeCtx.variants.set(project, set);
    }
    return set.has(p.id);
  }
  const placeKey = p => p.path + "\u0000" + p.id;
  function placesCover(waiverPlaces, findingPlaces) {
    if (!Array.isArray(findingPlaces) || !findingPlaces.length) return true;
    if (!Array.isArray(waiverPlaces)) return false;
    const have = new Set(waiverPlaces.map(placeKey));
    return findingPlaces.every(p => have.has(placeKey(p)));
  }
  const projectStore = p => (plain(p?.waivers) && Array.isArray(p.waivers.list) ? p.waivers.list.filter(validProject) : []);
  function writableProject(project) {
    if (!plain(project)) throw Error("No project to keep the waiver in.");
    const s = project.waivers ?? (project.waivers = {version: STORE_VERSION, list: []});
    if (!plain(s) || (s.list != null && !Array.isArray(s.list))) throw Error("The project's waivers are not readable by this version; nothing was changed.");
    if (!Number.isInteger(s.version)) s.version = STORE_VERSION;
    return (s.list ||= [], s);
  }
  const boards = (p, doc) => (doc ? [doc] : (p?.documents || []).filter(d => d.kind === "pcb"));
  const baseRec = (w, store, doc, objects, extra) => ({id: w.id, store, doc, key: w.key, check: w.check, holds: holdsOf(w), objects, note: str(w.note) ? w.note : "", created: w.created || null, author: w.author || null, title: w.title || "", measure: plain(w.measure) ? w.measure : null, record: w, ...extra});
  function records(project, doc = null) {
    const out = [];
    for (const d of boards(project, doc?.kind === "pcb" ? doc : null)) if (!doc || d === doc) for (const w of Array.isArray(d.drcWaivers) ? d.drcWaivers : []) if (validBoard(w)) out.push(baseRec(w, "board", d.id, w.objects.map(id => ({doc: d.id, id})), {rule: w.rule}));
    if (!doc || doc.kind === "schematic") for (const w of projectStore(project)) if (!doc || w.objects.some(o => o.doc === doc.id)) out.push(baseRec(w, "project", w.objects[0]?.doc ?? null, w.objects.map(o => ({doc: o.doc ?? null, id: o.id})), Array.isArray(w.places) ? {places: w.places.map(p => ({path: p.path, id: p.id}))} : undefined));
    const ins = project?.insights;
    if (plain(ins) && plain(ins.dismissed)) {
      const entries = Object.entries(ins.dismissed);
      let docKinds = null;
      if (!activeCtx && entries.length > 4 && Array.isArray(project?.documents)) {
        docKinds = new Map();
        for (const d of project.documents) if (d && !docKinds.has(d.id)) docKinds.set(d.id, d.kind);
      }
      for (const [k, r] of entries) {
        if (!plain(r) || doc && r.doc !== doc.id) continue;
        const kind = docKinds ? docKinds.get(r.doc) : docOf(project, r.doc)?.kind;
        const dom = kind === "pcb" ? "layout" : "schematic";
        out.push({id: k, store: "insights", doc: r.doc || null, key: dom + ".hint." + k.replace(/:/, ":"), insightKey: k, check: dom + ".hint." + String(r.check || k.split(":")[0]), holds: "always", objects: (Array.isArray(r.objects) ? r.objects : []).map(id => ({doc: r.doc || null, id})), note: str(r.note) ? r.note : "", created: r.date || null, title: r.title || "", record: r});
      }
    }
    return out;
  }
  const itemIndex = new WeakMap(); let activeCtx = null;
  function withDocMaps(fn) {
    const prev = activeCtx;
    activeCtx = prev || {items: new WeakMap(), docs: new WeakMap(), stack: new WeakMap(), sigs: new WeakMap(), variants: new WeakMap()};
    try { return fn(); } finally { activeCtx = prev; }
  }
  function byId(d) {
    if (activeCtx?.items.has(d)) return activeCtx.items.get(d);
    const J = globalThis.WaffleJournal, dv = J && !J.unrecorded?.() ? J.documentVersions?.(d) : null;
    if (dv == null) { const map = new Map(d.items.map(i => [i.id, i])); if (activeCtx) activeCtx.items.set(d, map); return map; }
    let m = itemIndex.get(d);
    if (!m || m.J !== J || m.floor !== dv.floor || m.ver !== dv.items || m.items !== d.items || m.n !== d.items.length) itemIndex.set(d, m = {J, floor: dv.floor, ver: dv.items, items: d.items, n: d.items.length, map: new Map(d.items.map(i => [i.id, i]))});
    if (activeCtx) activeCtx.items.set(d, m.map); return m.map;
  }
  function docOf(project, id) {
    if (!project || !Array.isArray(project.documents)) return null;
    if (!activeCtx) return project.documents.find(d => d.id === id) || null;
    let map = activeCtx.docs.get(project);
    if (!map) {
      map = new Map();
      for (const d of project.documents) if (d && !map.has(d.id)) map.set(d.id, d);
      activeCtx.docs.set(project, map);
    }
    return map.get(id) || null;
  }
  const objectsHold = (rec, project, exact) => (!Array.isArray(rec.record?.places) || rec.record.places.every(p => placed(project, p))) &&
    rec.objects.every(o => { const d = docOf(project, o.doc); if (!d || !exists(d, o.id)) return false; if (!exact) return true; const g = rec.record?.geometry; return !plain(g) || g[o.id] == null || signatures(d, o.id).includes(g[o.id]); });
  function noWorse(rec, v) {
    const was = rec.measure, now = v?.measure; if (!was || !Number.isFinite(was.actual) || !now || !Number.isFinite(now.actual)) return true;
    const max = (now.limit || was.limit) === "max", tol = Math.max(0.0005, Math.abs(was.actual) * 0.001), req = Number.isFinite(now.required) ? now.required : was.required, wreq = Number.isFinite(was.required) ? was.required : req;
    if (Number.isFinite(req) && Number.isFinite(wreq) && (max ? req < wreq - tol : req > wreq + tol)) return false;
    const short = x => (max ? x.actual - (x.required ?? wreq) : (x.required ?? wreq) - x.actual);
    return Number.isFinite(wreq) ? short(now) <= short(was) + tol : max ? now.actual <= was.actual + tol : now.actual >= was.actual - tol;
  }
  const clipped = m => !!m && m.limit !== "max" && m.unit !== "ps" && !(Number.isFinite(m.required) && m.required < 0) && Number.isFinite(m.actual) && m.actual <= 0;
  const meaningOf = v => (str(v?.meaning) && v.meaning ? v.meaning : v?.origin?.kind === "calculation" ? v.raw?.meaning : null);
  function state(rec, project, v, gone = false) {
    if (rec.store === "insights") return v ? "holds" : "unused";
    const h = rec.holds;
    if (!objectsHold(rec, project, h === "until-changed" || h === "while-not-worse" && clipped(rec.measure))) return "stale";
    if (!v) return gone ? "stale" : "unused";
    if (Array.isArray(v.places) && v.places.length && !placesCover(rec.record?.places, v.places)) return "stale";
    const m = meaningOf(v), had = str(rec.record?.meaning) && rec.record.meaning ? rec.record.meaning : null;
    if ((h !== "always" || v.origin?.kind === "calculation") && (m || had) && m !== had) return "stale";
    return h === "while-not-worse" && !noWorse(rec, v) ? "stale" : "holds";
  }
  function sharing(vs) {
    const by = new Map(), seen = new Map();
    for (const v of vs) if (v?.shared) {
      const sk = v.shared.key;
      let list = by.get(sk), keys = seen.get(sk);
      if (!list) { by.set(sk, list = []); seen.set(sk, keys = new Set()); }
      if (!keys.has(v.key)) { keys.add(v.key); list.push(v); }
    }
    return by;
  }
  const meant = (w, l) => { const [v] = l || [], at = v?.shared.at;
    return l?.length === 1 && v.shared.title === w.title && Array.isArray(w.at) && at && Math.hypot(w.at[0] - at[0], w.at[1] - at[1]) < 0.01 ? v : null; };
  function named(w, violations) {
    const v = violations.find(x => x.key === w.key || x.keys?.includes(w.key)); if (v) return v;
    const l = sharing(violations).get(w.key);
    if (l && (l.length > 1 || l[0].shared.title !== w.title)) throw Error("This waiver is from an earlier version and does not tell which problem it is for. Remove it, and waive the problems you accept.");
    return l?.[0];
  }
  const match = (project, violations, o = {}) => withDocMaps(() => {
    const recs = o.records || records(project, o.doc || null), byKey = new Map();
    for (const r of recs) if (r.store !== "insights") { const list = byKey.get(r.key); if (list) list.push(r); else byKey.set(r.key, [r]); }
    const muted = plain(project?.insights?.muted) ? project.insights.muted : {}, insightKeys = new Map(recs.filter(r => r.store === "insights").map(r => [r.insightKey, r]));
    const active = [], waived = [], seen = new Map(), shared = sharing(violations);
    for (const v of violations) {
      let cands = v ? byKey.get(v.key) : null;
      if (!cands && v?.keys) for (const k of v.keys) if ((cands = byKey.get(k))) break;
      if (!cands && v?.shared && (cands = byKey.get(v.shared.key))) {
        const hit = cands.filter(r => meant(r.record, shared.get(v.shared.key))?.key === v.key);
        if (!hit.length) { for (const r of cands) seen.set(r.id, "stale"); cands = null; } else cands = hit;
      }
      if (!cands && v?.source === "insights") { const raw = v.raw, fb = raw?.dismissalKeys?.find(k => insightKeys.has(k));
        const ins = insightKeys.get(raw?.key) || insightKeys.get(fb) || (Object.hasOwn(muted, raw?.check) ? {id: "muted:" + raw.check, store: "insights", holds: "always", check: v.check, note: "", muted: true} : null);
        if (ins) cands = [ins]; }
      let held = null;
      if (cands) {
        for (const r of cands) if ((r.muted ? "holds" : state(r, project, v)) === "holds") { held = r; if (seen.get(r.id) !== "stale") seen.set(r.id, "holds"); break; }
        if (!held) { const m = meaningOf(v), sameM = m ? cands.filter(r => r.record?.meaning === m) : []; for (const r of (sameM.length ? sameM : cands)) seen.set(r.id, "stale"); }
      }
      if (held) waived.push({violation: v, waiver: held.record || held, record: held});
      else if (plain(v?.carried)) {
        const c = {id: str(v.carried.id) && v.carried.id ? v.carried.id : "child:" + v.key, store: "child", doc: null, key: v.key, check: v.check,
          holds: HOLDS.includes(v.carried.holds) ? v.carried.holds : "until-changed", objects: [], note: str(v.carried.note) ? v.carried.note : "",
          from: str(v.carried.from) ? v.carried.from : "", carried: true, title: String(v.text || "").slice(0, 300)};
        waived.push({violation: v, waiver: c, record: c});
      } else active.push(v);
    }
    const states = new Map(); for (const r of recs) states.set(r.id, seen.get(r.id) || state(r, project, null, !!o.complete && r.store !== "insights" && !!r.doc && !!o.complete(r.doc, r)));
    return {active, waived, stale: recs.filter(r => states.get(r.id) === "stale"), states, records: recs};
  });
  let editCount = 0;
  const geomFor = (p, objs) => { const g = {}; for (const ob of objs) { const d = docOf(p, ob.doc), s = d ? signatures(d, ob.id) : []; if (s.length) g[ob.id] = s[0]; } return g; };
  function waive(project, finding, o = {}) {
    const v = finding?.member || finding; if (!v?.key) throw Error("This problem cannot be waived.");
    if (v.final) throw Error("This problem cannot be waived. Correct it.");
    const holds = HOLDS.includes(o.holds) ? o.holds : holdsFor(v), note = String(o.note || "").slice(0, NOTE), date = o.date || stamp();
    if (v.domain === "assembly" && !note.trim()) throw Error("Enter a reason to waive an assembly problem.");
    const own = engine(v.source)?.waive; if (own) return {id: own(project, v, {note, date}), store: v.source};
    const ids = idsOf(v), copper = ids.length ? null : copperOf(v), isAssembly = v.domain === "assembly";
    const places = isAssembly && Array.isArray(v.places) ? v.places.filter(validPlace).map(p => ({path: p.path, id: p.id})) : null;
    if (isAssembly) {
      if (!places?.length) throw Error("This problem cannot be waived.");
      if (!places.every(p => placed(project, p))) throw Error("Some of this problem's boards or connections are no longer in the product. Check the assembly again.");
    } else if (!ids.length && !copper) throw Error("This violation names no object, so it cannot be waived. Ignore until next check hides it for this session.");
    const measure = normMeasure(v), author = o.author ? String(o.author).slice(0, 80) : null;
    if (v.domain === "layout" && v.objects.every(ob => ob.doc === v.doc)) {
      const d = docOf(project, v.doc) || (o.doc?.id === v.doc ? o.doc : null); if (!d || d.kind !== "pcb") throw Error("Waivers belong to a PCB layout.");
      const geometry = Object.fromEntries(ids.map(id => [id, signatures(d, id)[0]]));
      for (const id of ids) if (!geometry[id]) throw Error("The violation's objects are no longer on the board. Run the design rule check again.");
      const raw = v.raw || {}, rule = String(raw.ruleName ?? v.ruleName ?? ""), at = v.at?.[0]?.point, ruleId = raw.ruleId || v.ruleId;
      const list = Array.isArray(d.drcWaivers) ? d.drcWaivers : (d.drcWaivers = []), old = list.find(w => validBoard(w) && w.key === v.key);
      if (old) { old.note = note; old.geometry = geometry; old.holds = HOLDS.includes(o.holds) ? o.holds : holdsOf(old); if (measure) old.measure = measure; if (author) old.author = author; editCount++; return old; }
      if (list.length >= MAX) throw Error("This board already has " + MAX + " waivers.");
      const w = {id: newId(), key: v.key, check: v.check, ...(rule ? {rule} : {}), ...(copper ? {copper} : {}), objects: ids, geometry, note, created: date, holds, title: String(raw.title || v.text || "").slice(0, 300), ...(at ? {at: [+at[0], +at[1]]} : {}), ...(measure ? {measure} : {}), ...(author ? {author} : {}), ...(ruleId ? {ruleId: String(ruleId)} : {})};
      list.push(w); editCount++; return w;
    }
    const s = writableProject(project), objects = isAssembly ? [] : v.objects.filter(ob => str(ob.id)).map(ob => ({doc: ob.doc ?? v.doc ?? null, id: ob.id})), geometry = geomFor(project, objects), m = meaningOf(v);
    const old = s.list.find(w => validProject(w) && w.key === v.key && (!isAssembly || !m || w.meaning === m));
    if (old) {
      old.note = note; old.geometry = geometry; old.holds = holds;
      if (places) { const merged = new Map(); for (const p of [...(Array.isArray(old.places) ? old.places.filter(x => placed(project, x)) : []), ...places]) merged.set(placeKey(p), p);
        old.places = [...merged.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }
      if (m) old.meaning = m; else delete old.meaning;
      if (measure) old.measure = measure; else delete old.measure;
      if (author) old.author = author; editCount++; return old;
    }
    if (s.list.length >= MAX) throw Error("This project already has " + MAX + " waivers.");
    const w = {id: newId(), key: v.key, check: v.check, objects, geometry, note, created: date, holds, title: String(v.text || "").slice(0, 300), ...(places ? {places} : {}), ...(m ? {meaning: m} : {}), ...(measure ? {measure} : {}), ...(author ? {author} : {})};
    s.list.push(w); editCount++; return w;
  }
  function remove(project, which) {
    const set = new Set([].concat(which).filter(str)); let n = 0;
    for (const d of boards(project)) if (Array.isArray(d.drcWaivers)) { const b = d.drcWaivers.length;
      d.drcWaivers = d.drcWaivers.filter(w => !set.has(w?.id)); n += b - d.drcWaivers.length;
      if (!d.drcWaivers.length) delete d.drcWaivers; }
    if (plain(project?.waivers) && Array.isArray(project.waivers.list)) { const b = project.waivers.list.length;
      project.waivers.list = project.waivers.list.filter(w => !set.has(w?.id)); n += b - project.waivers.list.length;
      if (!project.waivers.list.length && Object.keys(project.waivers).every(k => k === "version" || k === "list" || k === "format")) delete project.waivers; }
    if (plain(project?.insights?.dismissed)) for (const k of Object.keys(project.insights.dismissed)) if (set.has(k)) { delete project.insights.dismissed[k]; n++; }
    if (n) editCount++; return n;
  }
  function keep(project, id, v) {
    const rec = records(project).find(r => r.id === id); if (!rec || rec.store === "insights") return null; const w = rec.record;
    if (v?.shared && v.shared.key === rec.key) { w.key = v.key; w.objects = idsOf(v); rec.objects = w.objects.map(i => ({doc: rec.doc, id: i})); }
    if (Array.isArray(w.places) && !w.places.every(p => placed(project, p))) throw Error("Some of this waiver's boards or connections were removed. Remove the waiver, or waive the problem again.");
    if (Array.isArray(v?.places) && v.places.length) {
      if (!v.places.every(p => placed(project, p))) throw Error("Some of this waiver's boards or connections were removed. Remove the waiver, or waive the problem again.");
      w.places = v.places.map(p => ({path: p.path, id: p.id}));
    }
    const geometry = geomFor(project, rec.objects);
    if (rec.objects.some(o => geometry[o.id] == null)) throw Error("Some of this waiver's objects were deleted. Remove the waiver, or waive the problem again.");
    w.geometry = geometry; const m = meaningOf(v), meas = normMeasure(v); if (m) w.meaning = m; if (meas) w.measure = meas; w.kept = stamp(); editCount++; return w;
  }
  const removeStale = (p, vs = []) => { const m = match(p, vs); return m.stale.length ? remove(p, m.stale.map(r => r.id)) : 0; };
  const diff = (before, after) => withDocMaps(() => {
    const a = new Map(records(before).map(r => [r.store + ":" + r.id, r])), b = new Map(records(after).map(r => [r.store + ":" + r.id, r])), out = [];
    for (const [k, r] of b) {
      const p = a.get(k); if (!p) { out.push({kind: "added", waiver: r}); continue; }
      const fs = ["note", "holds", "author"].filter(f => (p[f] ?? null) !== (r[f] ?? null));
      if (JSON.stringify(p.measure ?? null) !== JSON.stringify(r.measure ?? null) || JSON.stringify(p.record?.geometry ?? null) !== JSON.stringify(r.record?.geometry ?? null) ||
          (p.record?.meaning ?? null) !== (r.record?.meaning ?? null) || JSON.stringify(p.record?.places ?? null) !== JSON.stringify(r.record?.places ?? null)) fs.push("baseline");
      if (fs.length) out.push({kind: "changed", waiver: r, before: p, fields: fs});
    }
    for (const [k, r] of a) if (!b.has(k)) out.push({kind: "removed", waiver: r});
    const mOf = p => (plain(p?.insights?.muted) ? p.insights.muted : {}), ma = mOf(before), mb = mOf(after);
    const mRec = (c, r) => ({id: "muted:" + c, store: "insights", doc: null, key: "muted:" + c, check: c, holds: "always", objects: [], note: "", created: r?.date || null, title: "All “" + c + "” hints"});
    for (const c of Object.keys(mb)) if (!Object.hasOwn(ma, c)) out.push({kind: "added", waiver: mRec(c, mb[c])});
    for (const c of Object.keys(ma)) if (!Object.hasOwn(mb, c)) out.push({kind: "removed", waiver: mRec(c, ma[c])});
    for (const r of b.values()) if (r.store !== "insights" && !objectsHold(r, after, r.holds === "until-changed") && (!a.has(r.store + ":" + r.id) || objectsHold(a.get(r.store + ":" + r.id), before, r.holds === "until-changed"))) out.push({kind: "stale", waiver: r});
    return out;
  });
  const touched = (p, doc) => [...(doc ? [] : [{fields: ["waivers", "insights"]}]), ...boards(p, doc).map(d => ({doc: d, items: [], fields: ["drcWaivers"]}))];
  return Object.freeze({HOLDS, STORE_VERSION, records, waive, remove, keep, removeStale, match, named, state, placed, signature, signatures, diff, validBoard, touched, edits: () => editCount});
})();
