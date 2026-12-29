"use strict";
// Waivers (docs/design/unified-rules-and-checks.md §2.5): one model for the problems a reviewer has
// accepted, in both editors. Lazy (app/lazy.js "WaffleWaivers"); drc-waivers.js keeps its API as an
// alias over this one.
//
// Identity. A waiver is keyed by the violation key (findings.js keyOf: check, rule name, object IDs and
// a meaning signature, never a position), so it survives moves. How it holds:
//   while-not-worse  (default for a measured violation) holds while the measured value is no worse
//                    than the waived one (plus a small tolerance): a 0.186 mm clearance waived against
//                    0.2 mm still holds at 0.19 mm after a nudge, and turns stale at 0.15 mm.
//   until-changed    (default for an unmeasured one) holds while its objects keep their signature (what
//                    the check reads of them).
//   always           an accepted design decision: holds while its objects exist.
// A waiver whose objects were deleted, changed (until-changed) or got worse (while-not-worse) is never
// deleted behind the user's back: it is "stale", the violation shows again, and Problems lists it under
// "Waivers to review" with Keep (re-baseline at today's value), Re-waive and Remove. Only the user, or
// the explicit Remove Stale Waivers, removes one. A waiver whose violation is gone is "unused".
//
// A finding can carry a key that several findings shared in earlier versions (finding.shared: {key, title, at}). A waiver
// saved under it holds for one present finding only: the one with its title and place, when no other has that key. Else it is
// stale and hides nothing.
//
// Storage is where the objects live (docs/format-versioning.md):
//   board waivers   doc.drcWaivers = [{id, key, check, holds, objects: [id], geometry, note, created, title,
//                   rule?, ruleId?, at?, measure?: {actual, required, limit, unit}, author?, copper?}]
//                   (copper: what names poured copper without a polygon, drc-pours.js, where there is no object)
//   schematic       project.waivers = {version: 1, list: [{id, key, check, holds, objects: [{doc, id}],
//                   geometry, note, created, title?, author?, measure?}]} (ERC, cross-domain)
//   hints           project.insights (insights.js dismissals and muted checks), read through records().
// Readers take well-formed records only.
//
// API (pure; no DOM); a violation is a finding (findings.js), drc-waivers.js takes DRC's own:
//   records(project, doc?)                   every waiver as {id, store, doc, key, check, holds, note, ...}
//   waive(project, violation, {note, holds, author, date})   one record (call inside edit() for undo)
//   remove(project, ids)  keep(project, id, violation?)  removeStale(project, violations?)
//   match(project, violations)               {active, waived: [{violation, waiver}], stale: [record], states}
//   state(record, project, violation?)       "holds" | "stale" | "unused"
//   named(record, violations)                the violation a waiver is about, whatever its state, or undefined
//   signature(item)  signatures(doc, id)  diff(before, after)
if (!globalThis.WaffleFindings && typeof require === "function") require("./findings.js");
globalThis.WaffleWaivers = (() => {
  const G = globalThis, {hash, engine} = G.WaffleFindings;
  const HOLDS = Object.freeze(["while-not-worse", "until-changed", "always"]), STORE_VERSION = 1, MAX = 5000, NOTE = 500;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  const stamp = () => new Date().toISOString().slice(0, 19) + "Z";
  const newId = () => G.Waffle.id();
  // What DRC reads of a board object (drc-waivers.js FIELDS), and what ERC reads of a schematic one
  // (not its position: a moved symbol keeps its waiver).
  const PCB_FIELDS = ["kind", "x", "y", "angle", "points", "width", "diameter", "drill", "slotLength", "slotAngle", "holeOnly", "w", "h", "shape", "layer", "fromLayer", "toLayer", "net", "pinNets", "def",
    "side", "mirror", "closed", "fill", "keepout", "keepoutRestrictions", "plated", "stackMode", "padStack", "template", "backdrill", "text", "size"];
  // The same of the objects a board keeps in its layer stack.
  const STACK_FIELDS = {regions: ["stack", "points"], bends: ["a", "b", "angle", "radius", "width", "dynamic"], stiffeners: ["side", "material", "thickness", "points"]};
  const SCH_FIELDS = ["kind", "def", "ref", "unit", "part", "text", "net", "pinNets", "noConnect", "hidden"];
  // Waiver signatures are saved: the digest must not change.
  const digest = (item, fields) => hash(JSON.stringify(fields.map(k => item[k] ?? null)));
  function signature(item, kind = "pcb") { return item ? digest(item, kind === "schematic" ? SCH_FIELDS : PCB_FIELDS) : null; }
  // The signatures an object's waiver may hold: its own, and that of its layer names as the file has them, for a waiver
  // made before they were read as keys.
  function itemSignatures(doc, item) {
    const kind = doc.kind === "schematic" ? "schematic" : "pcb", written = WaffleLayers.itemAsWritten(doc, item);
    return [signature(item, kind), ...(written !== item ? [signature(written, kind)] : [])];
  }
  // An object of a document by its id: an item, or a row of the layer stack ([fields, row]). Both can have one id, as
  // imports number their bends and regions: they are signed together, and a waiver of the item alone still holds.
  const stackRows = (doc, id) => !plain(doc.stackup) ? [] : Object.entries(STACK_FIELDS).flatMap(([list, fields]) =>
    (Array.isArray(doc.stackup[list]) ? doc.stackup[list] : []).filter(r => plain(r) && r.id === id).map(r => [fields, r]));
  const exists = (doc, id) => byId(doc).has(id) || stackRows(doc, id).length > 0;
  // The signatures a waiver may hold of the object, the present one first; none when it is gone.
  function signatures(doc, id) {
    const item = byId(doc).get(id), own = item ? itemSignatures(doc, item) : [], stack = stackRows(doc, id).map(([fields, r]) => digest(r, fields));
    return stack.length ? [[...own.slice(0, 1), ...stack].join("+"), ...own] : own;
  }
  const idsOf = v => [...new Set((v.objects || []).map(o => o.id).filter(str))].sort();
  // What names the copper of a finding of poured copper that has no polygon, so no id. It is in the finding's key.
  const copperOf = v => str(v?.raw?.copper) && v.raw.copper ? v.raw.copper : null;
  const holdsFor = v => v?.measure && Number.isFinite(v.measure.actual) && Number.isFinite(v.measure.required) ? "while-not-worse" : "until-changed";

  // ---------------------------------------------------------------- stores
  const validPlace = p => plain(p) && str(p.path) && str(p.id) && p.id.length > 0;
  const validBoard = w => plain(w) && str(w.id) && str(w.key) && str(w.check) && Array.isArray(w.objects) && (w.objects.length > 0 || str(w.copper)) && w.objects.every(str) && plain(w.geometry);
  const validProject = w => plain(w) && str(w.id) && str(w.key) && str(w.check) && Array.isArray(w.objects) && w.objects.every(o => plain(o) && str(o.id)) &&
    (w.places === undefined || Array.isArray(w.places) && w.places.every(validPlace));
  function placed(project, p) {
    if (!plain(project) || !validPlace(p)) return false;
    if (p.path) {
      const top = p.path.split("/")[0];
      return Object.hasOwn(project, "assembly." + top) || Object.hasOwn(project, "interface." + top);
    }
    return Object.hasOwn(project, "assembly." + p.id) || Object.hasOwn(project, "interface." + p.id) ||
      (Array.isArray(project.variants) && project.variants.some(v => v?.id === p.id));
  }
  const placeKey = p => p.path + "\u0000" + p.id;
  function placesCover(waiverPlaces, findingPlaces) {
    if (!Array.isArray(findingPlaces) || !findingPlaces.length) return true;
    if (!Array.isArray(waiverPlaces)) return false;
    const have = new Set(waiverPlaces.map(placeKey));
    return findingPlaces.every(p => have.has(placeKey(p)));
  }
  function projectStore(project) {
    const s = project?.waivers;
    if (!plain(s) || !Array.isArray(s.list)) return [];
    return s.list.filter(validProject);
  }
  function writableProject(project) {
    if (!plain(project)) throw Error("No project to keep the waiver in.");
    let s = project.waivers;
    if (s == null) s = project.waivers = {version: STORE_VERSION, list: []};
    if (!plain(s) || (s.list != null && !Array.isArray(s.list))) throw Error("The project's waivers are not readable by this version; nothing was changed.");
    if (!Number.isInteger(s.version)) s.version = STORE_VERSION;
    if (!s.list) s.list = [];
    return s;
  }
  const boards = (project, doc) => doc ? [doc] : (project?.documents || []).filter(d => d.kind === "pcb");
  const holdsOf = w => HOLDS.includes(w.holds) ? w.holds : holdsFor(w);
  // Every waiver, one shape: {id, store: board|project|insights, doc, key, check, holds, objects, note, created, author?, measure?, record}.
  function records(project, doc = null) {
    const out = [];
    for (const d of boards(project, doc?.kind === "pcb" ? doc : doc ? null : null)) {
      if (doc && d !== doc) continue;
      for (const w of Array.isArray(d.drcWaivers) ? d.drcWaivers : []) if (validBoard(w))
        out.push({id: w.id, store: "board", doc: d.id, key: w.key, check: w.check, rule: w.rule, holds: holdsOf(w), objects: w.objects.map(id => ({doc: d.id, id})),
          note: str(w.note) ? w.note : "", created: w.created || null, author: w.author || null, title: w.title || "", measure: plain(w.measure) ? w.measure : null, record: w});
    }
    if (!doc || doc.kind === "schematic") for (const w of projectStore(project)) {
      if (doc && !w.objects.some(o => o.doc === doc.id)) continue;
      out.push({id: w.id, store: "project", doc: w.objects[0]?.doc ?? null, key: w.key, check: w.check, holds: holdsOf(w), objects: w.objects.map(o => ({doc: o.doc ?? null, id: o.id})),
        ...(Array.isArray(w.places) ? {places: w.places.map(p => ({path: p.path, id: p.id}))} : {}),
        note: str(w.note) ? w.note : "", created: w.created || null, author: w.author || null, title: w.title || "", measure: plain(w.measure) ? w.measure : null, record: w});
    }
    const ins = project?.insights;
    if (plain(ins) && plain(ins.dismissed)) for (const [k, r] of Object.entries(ins.dismissed)) {
      if (!plain(r) || (doc && r.doc !== doc.id)) continue;
      const domain = (project?.documents || []).find(d => d.id === r.doc)?.kind === "pcb" ? "layout" : "schematic";
      out.push({id: k, store: "insights", doc: r.doc || null, key: domain + ".hint." + k.replace(/:/, ":"), insightKey: k, check: domain + ".hint." + String(r.check || k.split(":")[0]), holds: "always",
        objects: (Array.isArray(r.objects) ? r.objects : []).map(id => ({doc: r.doc || null, id})), note: str(r.note) ? r.note : "", created: r.date || null, title: r.title || "", record: r});
    }
    return out;
  }

  // ---------------------------------------------------------------- holding
  const itemIndex = new WeakMap();
  let activeMaps = null;
  function withDocMaps(fn) {
    const prev = activeMaps;
    activeMaps = prev || new WeakMap();
    try { return fn(); } finally { activeMaps = prev; }
  }
  function byId(d) {
    if (activeMaps?.has(d)) return activeMaps.get(d);
    const J = globalThis.WaffleJournal, dv = J && !J.unrecorded?.() ? J.documentVersions?.(d) : null;
    if (dv == null) {
      const map = new Map(d.items.map(i => [i.id, i]));
      if (activeMaps) activeMaps.set(d, map);
      return map;
    }
    let m = itemIndex.get(d);
    if (!m || m.J !== J || m.floor !== dv.floor || m.ver !== dv.items || m.items !== d.items || m.n !== d.items.length) {
      m = {J, floor: dv.floor, ver: dv.items, items: d.items, n: d.items.length, map: new Map(d.items.map(i => [i.id, i]))};
      itemIndex.set(d, m);
    }
    if (activeMaps) activeMaps.set(d, m.map);
    return m.map;
  }
  const docOf = (project, id) => (project?.documents || []).find(d => d.id === id) || null;
  // Every object (and assembly place anchor) of the waiver still exists (and, for until-changed, keeps its signature).
  function objectsHold(rec, project, exact) {
    if (Array.isArray(rec.record?.places) && !rec.record.places.every(p => placed(project, p))) return false;
    for (const o of rec.objects) {
      const d = docOf(project, o.doc);
      if (!d || !exists(d, o.id)) return false;
      if (exact) {
        const g = rec.record?.geometry;
        if (plain(g) && g[o.id] != null && !signatures(d, o.id).includes(g[o.id])) return false;
      }
    }
    return true;
  }
  // No worse than waived: for a minimum, the actual may not fall below the waived actual; for a maximum,
  // it may not rise above it. The tolerance is 0.5 µm or 0.1 %, whichever is larger.
  // No worse: the shortfall (how far the value misses the requirement) is no larger than when waived, and
  // the requirement itself has not tightened (a stricter rule or a longer match target needs a new look).
  function noWorse(rec, v) {
    const was = rec.measure, now = v?.measure;
    if (!was || !Number.isFinite(was.actual) || !now || !Number.isFinite(now.actual)) return true;
    const max = (now.limit || was.limit) === "max", tol = Math.max(0.0005, Math.abs(was.actual) * 0.001);
    const req = Number.isFinite(now.required) ? now.required : was.required, wreq = Number.isFinite(was.required) ? was.required : req;
    if (Number.isFinite(req) && Number.isFinite(wreq) && (max ? req < wreq - tol : req > wreq + tol)) return false;
    const short = x => max ? x.actual - (x.required ?? wreq) : (x.required ?? wreq) - x.actual;
    return Number.isFinite(wreq) ? short(now) <= short(was) + tol : max ? now.actual <= was.actual + tol : now.actual >= was.actual - tol;
  }
  // A measure DRC clipped at zero (an annular ring or an edge distance that is already gone) cannot show
  // that it got worse: such a waiver also needs its objects unchanged.
  const clipped = m => !!m && m.limit !== "max" && m.unit !== "ps" && !(Number.isFinite(m.required) && m.required < 0) && Number.isFinite(m.actual) && m.actual <= 0;
  const meaningOf = v => str(v?.meaning) && v.meaning ? v.meaning : v?.origin?.kind === "calculation" ? v.raw?.meaning : null;
  // holds | stale | unused, for one record and the violation with its key (if any).
  // gone: the caller checked every problem of the waiver's document and found none with its key while its
  // objects are still there (a fixed problem, or one whose identity changed): stale, to review.
  function state(rec, project, v, gone = false) {
    if (rec.store === "insights") return v ? "holds" : "unused";
    const holds = rec.holds;
    if (!objectsHold(rec, project, holds === "until-changed" || (holds === "while-not-worse" && clipped(rec.measure)))) return "stale";
    if (!v) return gone ? "stale" : "unused";
    if (Array.isArray(v.places) && v.places.length && !placesCover(rec.record?.places, v.places)) return "stale";
    const meaning = meaningOf(v), had = str(rec.record?.meaning) && rec.record.meaning ? rec.record.meaning : null;
    if ((holds !== "always" || v.origin?.kind === "calculation") && (meaning || had) && meaning !== had) return "stale";
    if (holds === "while-not-worse" && !noWorse(rec, v)) return "stale";
    return "holds";
  }
  // The findings by a key they shared in earlier versions, and the one of them a waiver under it was made for, or null.
  function sharing(violations) {
    const by = new Map();
    for (const v of violations) if (v?.shared) {
      const list = by.get(v.shared.key) || by.set(v.shared.key, []).get(v.shared.key);
      if (!list.some(o => o.key === v.key)) list.push(v);
    }
    return by;
  }
  function meant(w, list) {
    const [v] = list || [], at = v?.shared.at;
    return list?.length === 1 && v.shared.title === w.title && Array.isArray(w.at) && at && Math.hypot(w.at[0] - at[0], w.at[1] - at[1]) < 0.01 ? v : null;
  }
  function named(w, violations) {
    const v = violations.find(x => x.key === w.key || x.keys?.includes(w.key));
    if (v) return v;
    const list = sharing(violations).get(w.key);
    if (list && (list.length > 1 || list[0].shared.title !== w.title)) throw Error("This waiver is from an earlier version and does not tell which problem it is for. Remove it, and waive the problems you accept.");
    return list?.[0];
  }
  // Waivers applied to findings; o.doc: only those of one document.
  function match(project, violations, o = {}) {
    return withDocMaps(() => {
    const recs = o.records || records(project, o.doc || null), byKey = new Map();
    for (const r of recs) if (r.store !== "insights") {
      const list = byKey.get(r.key);
      if (list) list.push(r); else byKey.set(r.key, [r]);
    }
    const muted = plain(project?.insights?.muted) ? project.insights.muted : {};
    const insightKeys = new Map(recs.filter(r => r.store === "insights").map(r => [r.insightKey, r]));
    const active = [], waived = [], seen = new Map(), shared = sharing(violations);
    for (const v of violations) {
      let cands = v ? byKey.get(v.key) : null;
      if (!cands && v?.keys) for (const k of v.keys) if ((cands = byKey.get(k))) break;
      if (!cands && v?.shared && (cands = byKey.get(v.shared.key))) {
        const hit = cands.filter(r => meant(r.record, shared.get(v.shared.key))?.key === v.key);
        if (!hit.length) { for (const r of cands) seen.set(r.id, "stale"); cands = null; }
        else cands = hit;
      }
      if (!cands && v?.source === "insights") {
        const raw = v.raw, fallback = raw?.dismissalKeys?.find(key => insightKeys.has(key));
        const ins = insightKeys.get(raw?.key) || insightKeys.get(fallback) ||
          (Object.hasOwn(muted, raw?.check) ? {id: "muted:" + raw.check, store: "insights", holds: "always", check: v.check, note: "", muted: true} : null);
        if (ins) cands = [ins];
      }
      let held = null;
      if (cands) {
        for (const r of cands) {
          const st = r.muted ? "holds" : state(r, project, v);
          if (st === "holds") { held = r; if (seen.get(r.id) !== "stale") seen.set(r.id, "holds"); break; }
        }
        if (!held) {
          // A saved component-wide waiver can cover several drills. Any stale match takes precedence.
          // When multiple meanings share a key, prefer the entry whose meaning matches; else mark all candidates stale.
          const m = meaningOf(v), sameM = m ? cands.filter(r => r.record?.meaning === m) : [];
          for (const r of (sameM.length ? sameM : cands)) seen.set(r.id, "stale");
        }
      }
      if (held) waived.push({violation: v, waiver: held.record || held, record: held});
      else if (plain(v?.carried)) {
        const c = {id: str(v.carried.id) && v.carried.id ? v.carried.id : "child:" + v.key, store: "child", doc: null, key: v.key, check: v.check,
          holds: HOLDS.includes(v.carried.holds) ? v.carried.holds : "until-changed", objects: [], note: str(v.carried.note) ? v.carried.note : "",
          from: str(v.carried.from) ? v.carried.from : "", carried: true, title: String(v.text || "").slice(0, 300)};
        waived.push({violation: v, waiver: c, record: c});
      } else active.push(v);
    }
    // o.complete(docId): true when `violations` holds every problem of that document (Problems, MCP check).
    const states = new Map();
    for (const r of recs) states.set(r.id, seen.get(r.id) || state(r, project, null, !!o.complete && r.store !== "insights" && !!r.doc && !!o.complete(r.doc, r)));
    return {active, waived, stale: recs.filter(r => states.get(r.id) === "stale"), states, records: recs};
    });
  }

  let editCount = 0;
  // ---------------------------------------------------------------- editing (inside edit() for undo)
  function waive(project, finding, o = {}) {
    // A merged problem (findings.js merge) is waived as the engine's own finding: its check, type and key.
    const v = finding?.member || finding;
    if (!v?.key) throw Error("This problem cannot be waived.");
    if (v.final) throw Error("This problem cannot be waived. Correct it.");
    const holds = HOLDS.includes(o.holds) ? o.holds : holdsFor(v), note = String(o.note || "").slice(0, NOTE), date = o.date || stamp();
    if (v.domain === "assembly" && !note.trim()) throw Error("Enter a reason to waive an assembly problem.");
    const own = engine(v.source)?.waive;
    if (own) return {id: own(project, v, {note, date}), store: v.source};
    const ids = idsOf(v), copper = ids.length ? null : copperOf(v);
    const isAssembly = v.domain === "assembly";
    const places = isAssembly && Array.isArray(v.places) ? v.places.filter(validPlace).map(p => ({path: p.path, id: p.id})) : null;
    if (isAssembly) {
      if (!places?.length) throw Error("This problem cannot be waived.");
      if (!places.every(p => placed(project, p))) throw Error("Some of this problem's boards or connections are no longer in the product. Check the assembly again.");
    } else if (!ids.length && !copper) throw Error("This violation names no object, so it cannot be waived. Ignore until next check hides it for this session.");
    const measure = v.measure && Number.isFinite(v.measure.actual) ? {actual: v.measure.actual, required: v.measure.required ?? null, limit: v.measure.limit || "min", unit: v.measure.unit || "mm"} : null;
    if (v.domain === "layout" && v.objects.every(ob => ob.doc === v.doc)) {
      const d = docOf(project, v.doc) || (o.doc?.id === v.doc ? o.doc : null);
      if (!d || d.kind !== "pcb") throw Error("Waivers belong to a PCB layout.");
      const geometry = Object.fromEntries(ids.map(id => [id, signatures(d, id)[0]]));
      for (const id of ids) if (!geometry[id]) throw Error("The violation's objects are no longer on the board. Run the design rule check again.");
      const list = Array.isArray(d.drcWaivers) ? d.drcWaivers : (d.drcWaivers = []);
      const raw = v.raw || {}, rule = String(raw.ruleName ?? v.ruleName ?? "");
      const old = list.find(w => validBoard(w) && w.key === v.key);
      if (old) {
        // Waiving again re-baselines it; how it holds changes only when asked.
        old.note = note; old.geometry = geometry;
        old.holds = HOLDS.includes(o.holds) ? o.holds : holdsOf(old);
        if (measure) old.measure = measure;
        if (o.author) old.author = String(o.author).slice(0, 80);
        editCount++;
        return old;
      }
      if (list.length >= MAX) throw Error("This board already has " + MAX + " waivers.");
      const at = v.at?.[0]?.point;
      const w = {id: newId(), key: v.key, check: v.check, holds, ...(rule ? {rule} : {}), objects: ids, ...(copper ? {copper} : {}), geometry, note, created: date, title: String(raw.title || v.text || "").slice(0, 300), ...(at ? {at: [+at[0], +at[1]]} : {}),
        ...(measure ? {measure} : {}), ...(o.author ? {author: String(o.author).slice(0, 80)} : {})};
      if (raw.ruleId || v.ruleId) w.ruleId = String(raw.ruleId || v.ruleId);
      list.push(w);
      editCount++;
      return w;
    }
    // Schematic, cross-document, and assembly waivers: project.waivers.
    // Assembly waivers store objects: [] + places so Waffle 0.8.9 treats them as unused and never removes them.
    const s = writableProject(project), objects = isAssembly ? [] : v.objects.filter(ob => str(ob.id)).map(ob => ({doc: ob.doc ?? v.doc ?? null, id: ob.id}));
    const geometry = {};
    for (const ob of objects) { const d = docOf(project, ob.doc), now = d ? signatures(d, ob.id) : []; if (now.length) geometry[ob.id] = now[0]; }
    const meaning = meaningOf(v);
    const old = s.list.find(w => validProject(w) && w.key === v.key && (!isAssembly || !meaning || w.meaning === meaning));
    if (old) {
      old.note = note; old.geometry = geometry; old.holds = holds;
      if (places) {
        const merged = new Map();
        for (const p of [...(Array.isArray(old.places) ? old.places.filter(x => placed(project, x)) : []), ...places]) merged.set(placeKey(p), p);
        old.places = [...merged.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      }
      if (meaning) old.meaning = meaning; else delete old.meaning;
      if (measure) old.measure = measure; else delete old.measure;
      if (o.author) old.author = String(o.author).slice(0, 80);
      editCount++;
      return old;
    }
    if (s.list.length >= MAX) throw Error("This project already has " + MAX + " waivers.");
    const w = {id: newId(), key: v.key, check: v.check, objects, geometry, note, created: date, holds, title: String(v.text || "").slice(0, 300),
      ...(places ? {places} : {}), ...(meaning ? {meaning} : {}), ...(measure ? {measure} : {}), ...(o.author ? {author: String(o.author).slice(0, 80)} : {})};
    s.list.push(w);
    editCount++;
    return w;
  }
  // Remove waivers by id (any store). Returns the number removed.
  function remove(project, which) {
    const set = new Set([].concat(which).filter(str));
    let n = 0;
    for (const d of boards(project)) {
      if (!Array.isArray(d.drcWaivers)) continue;
      const before = d.drcWaivers.length;
      d.drcWaivers = d.drcWaivers.filter(w => !set.has(w?.id));
      n += before - d.drcWaivers.length;
      if (!d.drcWaivers.length) delete d.drcWaivers;
    }
    if (plain(project?.waivers) && Array.isArray(project.waivers.list)) {
      const before = project.waivers.list.length;
      project.waivers.list = project.waivers.list.filter(w => !set.has(w?.id));
      n += before - project.waivers.list.length;
      if (!project.waivers.list.length && Object.keys(project.waivers).every(k => k === "version" || k === "list" || k === "format"))
        delete project.waivers;
    }
    if (plain(project?.insights?.dismissed)) for (const k of Object.keys(project.insights.dismissed)) if (set.has(k)) { delete project.insights.dismissed[k]; n++; }
    if (n) editCount++;
    return n;
  }
  // Keep a stale waiver: re-baseline it at today's objects (and today's value when the violation is given).
  function keep(project, id, v) {
    const rec = records(project).find(r => r.id === id);
    if (!rec || rec.store === "insights") return null;
    const w = rec.record;
    // One saved under a key that findings shared takes the key and the objects of the finding it is kept for.
    if (v?.shared && v.shared.key === rec.key) { w.key = v.key; w.objects = idsOf(v); rec.objects = w.objects.map(id => ({doc: rec.doc, id})); }
    if (Array.isArray(w.places) && !w.places.every(p => placed(project, p)))
      throw Error("Some of this waiver's boards or connections were removed. Remove the waiver, or waive the problem again.");
    if (Array.isArray(v?.places) && v.places.length) {
      if (!v.places.every(p => placed(project, p)))
        throw Error("Some of this waiver's boards or connections were removed. Remove the waiver, or waive the problem again.");
      w.places = v.places.map(p => ({path: p.path, id: p.id}));
    }
    const geometry = {};
    for (const o of rec.objects) { const d = docOf(project, o.doc), now = d ? signatures(d, o.id) : []; if (now.length) geometry[o.id] = now[0]; }
    if (rec.objects.some(o => geometry[o.id] == null)) throw Error("Some of this waiver's objects were deleted. Remove the waiver, or waive the problem again.");
    w.geometry = geometry;
    const meaning = meaningOf(v);
    if (meaning) w.meaning = meaning;
    if (v?.measure && Number.isFinite(v.measure.actual)) w.measure = {actual: v.measure.actual, required: v.measure.required ?? null, limit: v.measure.limit || "min", unit: v.measure.unit || "mm"};
    w.kept = stamp();
    editCount++;
    return w;
  }
  function removeStale(project, violations = []) { const m = match(project, violations); return m.stale.length ? remove(project, m.stale.map(r => r.id)) : 0; }

  // ---------------------------------------------------------------- diffs (diff.js "waivers" category)
  // Waivers added, removed, changed (note, holds) and stale (their objects changed since they were waived:
  // until-changed signatures or deleted objects; while-not-worse needs a check run and is not decided here).
  function diff(before, after) {
    return withDocMaps(() => {
    const a = new Map(records(before).map(r => [r.store + ":" + r.id, r])), b = new Map(records(after).map(r => [r.store + ":" + r.id, r])), out = [];
    for (const [k, r] of b) {
      const p = a.get(k);
      if (!p) { out.push({kind: "added", waiver: r}); continue; }
      const fields = ["note", "holds", "author"].filter(f => (p[f] ?? null) !== (r[f] ?? null));
      if (JSON.stringify(p.measure ?? null) !== JSON.stringify(r.measure ?? null) ||
          JSON.stringify(p.record?.geometry ?? null) !== JSON.stringify(r.record?.geometry ?? null) ||
          (p.record?.meaning ?? null) !== (r.record?.meaning ?? null) ||
          JSON.stringify(p.record?.places ?? null) !== JSON.stringify(r.record?.places ?? null)) fields.push("baseline");
      if (fields.length) out.push({kind: "changed", waiver: r, before: p, fields});
    }
    for (const [k, r] of a) if (!b.has(k)) out.push({kind: "removed", waiver: r});
    // Muted hint checks (Dismiss all of this kind): a waiver of a whole check.
    const mutedOf = p => plain(p?.insights?.muted) ? p.insights.muted : {}, ma = mutedOf(before), mb = mutedOf(after);
    const mutedRec = (c, r) => ({id: "muted:" + c, store: "insights", doc: null, key: "muted:" + c, check: c, holds: "always", objects: [], note: "", created: r?.date || null, title: "All “" + c + "” hints"});
    for (const c of Object.keys(mb)) if (!Object.hasOwn(ma, c)) out.push({kind: "added", waiver: mutedRec(c, mb[c])});
    for (const c of Object.keys(ma)) if (!Object.hasOwn(mb, c)) out.push({kind: "removed", waiver: mutedRec(c, ma[c])});
    for (const r of b.values()) if (r.store !== "insights" && !objectsHold(r, after, r.holds === "until-changed") && (!a.has(r.store + ":" + r.id) || objectsHold(a.get(r.store + ":" + r.id), before, r.holds === "until-changed")))
      out.push({kind: "stale", waiver: r});
    return out;
    });
  }

  // What waive(), remove() and keep() write, as the undo journal's hints: each board's waivers, the project's
  // and the dismissed insights. No object's content. doc: the one board a board-side call is scoped to.
  const touched = (project, doc) => [...(doc ? [] : [{fields: ["waivers", "insights"]}]), ...boards(project, doc).map(d => ({doc: d, items: [], fields: ["drcWaivers"]}))];

  return Object.freeze({HOLDS, STORE_VERSION, records, waive, remove, keep, removeStale, match, named, state, placed, signature, signatures, diff, validBoard, touched, edits: () => editCount});
})();
