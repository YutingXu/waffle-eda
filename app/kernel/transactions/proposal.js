"use strict";
// Guarded AI/agent proposals (.waffle-ai v1 & v2): diff, inspect, check, stage, fork, apply.
if (!globalThis.WaffleRevisionStore && typeof require === "function") require("../model/revision-store.js");
if (!globalThis.WaffleLayers && typeof require === "function") require("../model/layers.js");
globalThis.WaffleProposal = (() => {
  const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]), TARGETS = new Set(["project", "document", "item", "library"]);
  const CODE_FIELDS = new Set(["extensions", "scripts", "macros", "plugins", "hooks"]);
  const V1_FIELDS = Object.freeze(["value", "ref", "x", "y", "angle"]);
  const LAYER_FIELDS = new Set(["layer", "fromLayer", "toLayer"]), V1_TEXT = new Set(["value", "ref"]), PATTERNS = new Set(["footprint", "footprints"]);
  const PROTECTED = new Set(["documents", "library", "atriumCompat", "layerSpellings", ...globalThis.WaffleRevisionRecord.windowData]);
  const PART_KEYS = new Set(["kind", "ref", "unit", "part", "def", "link"]), GATE_KEYS = new Set(["kind", "unit", "part", "def"]), DOC_KEYS = new Set(["kind"]), LIB_KEYS = new Set(["symbol", "unitCount"]);
  const MAX_OPS = 500000, DEPTH = 3, plain = v => v !== null && typeof v === "object" && !Array.isArray(v), own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const fail = m => { throw Error(m); }, clone = v => (v == null || typeof v !== "object" ? v : JSON.parse(JSON.stringify(v)));
  const short = v => { const s = v === undefined ? "(none)" : JSON.stringify(v); return s.length > 80 ? s.slice(0, 77) + "…" : s; };
  const nameOf = i => i.ref || i.name || i.text || i.net || i.id, bare = ({layerSpellings, ...v}) => v, listIn = (m, k) => m.get(k) || m.set(k, []).get(k);
  const hintsOf = (p, byDoc, fs, lib) => [...[...byDoc].map(([doc, its]) => (fs.has(doc) ? {doc, items: [...its], fields: [...fs.get(doc)]} : {doc, items: [...its]})), ...(lib ? [{library: lib}] : []), {fields: [...fs.get(p)]}];
  const equal = (a, b) => a === b || a !== null && b !== null && typeof a === "object" && typeof b === "object" && (Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i])) : !Array.isArray(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => own(b, k) && equal(a[k], b[k])));
  const changedDocuments = (was, now) => { const before = new Map(was.documents.map(d => [d.id, d])); return now.documents.filter(d => !equal(before.get(d.id) ?? null, d)); };
  function fields(ops, base, x, y, path, depth, skip) {
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (skip?.has(k)) continue; const hx = own(x, k), hy = own(y, k); if (hx && hy && equal(x[k], y[k])) continue;
      if (hx && hy && plain(x[k]) && plain(y[k]) && depth < DEPTH) { fields(ops, base, x[k], y[k], [...path, k], depth + 1); continue; }
      const op = {op: "set", ...base, path: [...path, k]}; if (hx) op.before = clone(x[k]); if (hy) op.after = clone(y[k]); ops.push(op);
    }
  }
  function keyed(ops, target, base, a, b, skip, inner) {
    const old = new Map(a.map(v => [v.id, v])), next = new Set(b.map(v => v.id)); let prev = null;
    for (const v of a) if (!next.has(v.id)) ops.push({op: "remove", target, ...base, id: v.id, before: clone(v)});
    for (const v of b) { const was = old.get(v.id); if (!was) ops.push({op: "add", target, ...base, after_id: prev, value: clone(v)});
      else if (was !== v) { fields(ops, {target, ...base, id: v.id}, was, v, [], 0, skip);
        inner?.(was, v); } prev = v.id; }
  }
  function diff(a, b) {
    const ops = []; fields(ops, {target: "project"}, a, b, [], 0, PROTECTED);
    keyed(ops, "library", {}, a.library || [], b.library || [], new Set(["layerSpellings"]));
    keyed(ops, "document", {}, a.documents, b.documents, new Set(["items", "layerSpellings"]), (da, db) => keyed(ops, "item", {document: db.id}, da.items || [], db.items || []));
    return ops;
  }
  const diffItemPairs = (pairs, ops = []) => { for (const [old, {d, item}] of pairs) fields(ops, {target: "item", document: d.id, id: old.id}, old, item, [], 0); return ops; };
  function summarize(ops) {
    const out = {operations: ops.length, project_fields: 0, library: {added: 0, removed: 0, changed: 0}, documents: {}}, changedLib = new Set(), changedItems = new Map();
    const doc = id => (out.documents[id] ||= {items_added: 0, items_removed: 0, items_changed: 0, fields_changed: 0});
    for (const o of ops) {
      if (o.target === "project") out.project_fields++;
      else if (o.target === "library") { if (o.op === "add") out.library.added++; else if (o.op === "remove") out.library.removed++; else changedLib.add(o.id); }
      else if (o.target === "document") { if (o.op === "set") doc(o.id).fields_changed++; else doc(o.op === "add" ? o.value.id : o.id)[o.op === "add" ? "added" : "removed"] = true; }
      else if (o.op === "add") doc(o.document).items_added++; else if (o.op === "remove") doc(o.document).items_removed++;
      else (changedItems.get(o.document) || changedItems.set(o.document, new Set()).get(o.document)).add(o.id);
    }
    out.library.changed = changedLib.size; for (const [d, ids] of changedItems) doc(d).items_changed = ids.size; return out;
  }
  function build(before, after, meta = {}) {
    const ops = meta.ops ?? (meta.itemPairs ? [] : diff(before, after)); if (meta.itemPairs) diffItemPairs(meta.itemPairs, ops);
    const head = {format: "atrium-ai", project: before.name, source_sha256: meta.source_sha256 || null, document_ids: before.documents.map(d => d.id).sort()};
    if (!ops.length) return {proposal: null, ops: 0, summary: summarize(ops)};
    const entry = after.revisionAssets && revisionStore().unsavedCopy(before, after);
    if (entry) fail("Rev " + entry.letter + " keeps an image or a 3D model that is not saved yet. Save the project before proposing this revision.");
    const items = new Map(); if (meta.allowV1 !== false && ops.length <= 100) for (const d of before.documents) for (const i of d.items) items.set(i.id, i);
    const v1 = meta.allowV1 !== false && ops.length <= 100 && ops.every(o => o.op === "set" && o.target === "item" && o.path.length === 1 && V1_TEXT.has(o.path[0]) && items.get(o.id)?.kind === "part" && typeof o.after === "string" && (o.path[0] !== "ref" || o.after.trim()) && o.after.length <= 512);
    const summary = summarize(ops);
    return {proposal: v1 ? {...head, version: 1, tool: meta.tool, changes: ops.map(o => ({document: o.document, id: o.id, ref: items.get(o.id).ref, field: o.path[0], before: o.before ?? 0, after: o.after}))} : {...head, version: 2, tool: meta.tool, summary: meta.summary ?? null, ops}, ops: ops.length, summary};
  }
  function index(p, proposal) {
    const docs = new Map(), items = new Map(), lib = new Map(), needed = new Map(), library = new Set(), scoped = Array.isArray(proposal?.ops) && proposal.ops.every(o => o?.op === "set" || o?.op === "remove");
    if (scoped) for (const o of proposal.ops) { if (o.target === "library") library.add(o.id);
      if (o.target === "item") (needed.get(o.document) || needed.set(o.document, new Set()).get(o.document)).add(o.id); }
    for (const d of p.documents) { docs.set(d.id, d); const ids = needed.get(d.id); if (scoped && !ids) continue;
      for (let at = 0; at < d.items.length; at++) { const i = d.items[at]; if (!scoped || ids.delete(i.id)) items.set(i.id, {d, i, at});
        if (scoped && !ids.size) break; } }
    if (!scoped || library.size) for (const def of p.library) { if (!scoped || library.delete(def.id)) lib.set(def.id, def); if (scoped && !library.size) break; }
    return {docs, items, lib};
  }
  const checkPath = path => { if (!Array.isArray(path) || !path.length || path.length > 16 || path.some(k => typeof k !== "string" || !k || FORBIDDEN.has(k) || k === "length")) fail("The proposal has an invalid field path."); };
  const read = (o, path) => { for (const k of path.slice(0, -1)) { if (!own(o, k)) return {has: false};
      o = o[k]; if (!plain(o)) fail("The proposal edits inside a list, which is not allowed."); } const k = path[path.length - 1];
    return plain(o) && own(o, k) ? {has: true, value: o[k]} : {has: false}; };
  const write = (o, path, op) => { for (const k of path.slice(0, -1)) { if (!own(o, k)) { if (!own(op, "after")) return;
      o[k] = {}; } if (!plain(o[k])) fail("The proposal edits inside a list, which is not allowed.");
      if (k === "boardShape") o[k] = {...o[k]}; o = o[k]; } const k = path[path.length - 1];
    if (own(op, "after")) o[k] = clone(op.after); else delete o[k]; };
  const checkPartField = (f, after) => { if (V1_TEXT.has(f)) { if (typeof after !== "string" || after.length > 512 || f === "ref" && !after.trim()) fail("Invalid proposed text."); } else if (!Number.isFinite(after) || Math.abs(after) > 1e7) fail("Invalid proposed geometry."); };
  const checkAddedPart = v => { if (typeof v.ref !== "string" || v.ref.length > 512) fail("Invalid proposed text."); };
  const finalView = (owner, ops, keys) => { if (!owner || !ops?.some(op => keys.has(op.path[0]))) return owner;
    const view = {...owner}, copied = new Set(); for (const op of ops) { const k = op.path[0];
      if (!keys.has(k)) continue; if (op.path.length > 1 && !copied.has(k)) { copied.add(k);
      view[k] = clone(view[k]); } write(view, op.path, op); } return view; };
  // The form in which two designators are the same one, or null where a part has none yet.
  const unannotated = ref => typeof ref !== "string" || !ref.trim() || ref.includes("?"), designator = i => (i?.kind !== "part" || unannotated(i.ref) ? null : i.ref.trim().toUpperCase());
  const gateCount = def => globalThis.Waffle?.unitCount?.(def) || (Number.isInteger(def?.symbol?.parts) && def.symbol.parts > 1 ? def.symbol.parts : 1);
  const gateOf = i => globalThis.Waffle?.unitOf?.(i) ?? (i.unit == null && i.part == null ? 1 : (i.unit ?? i.part)), inRange = (u, n) => Number.isInteger(u) && u >= 1 && u <= n;
  function checkDesignators(p, f, elsewhere = false) {
    const edits = f.edits || new Map(), gone = f.gone || new Set(), rel = op => (op.target === "item" ? PART_KEYS : op.target === "document" ? DOC_KEYS : op.target === "library" ? LIB_KEYS : null)?.has(op.path[0]);
    if (!f.items?.size && !f.docs?.length && ![...edits.values()].some(ops => ops.some(rel))) return;
    const added = new Map((f.lib || []).map(d => [d.id, d])), defs = new Map(), live = new Map((p.library || []).map(d => [d.id, d])), libTouched = new Set();
    for (const def of p.library || []) if (edits.get(def)?.some(op => LIB_KEYS.has(op.path[0]))) libTouched.add(def.id);
    const defOf = id => (defs.has(id) ? defs.get(id) : defs.set(id, added.get(id) || (gone.has("library\0" + id) ? null : finalView(live.get(id), edits.get(live.get(id)), LIB_KEYS))).get(id));
    const parts = [], byKey = new Map();
    const take = (i, d, sch, group, isNew, moved) => {
      if (!isNew && gone.has("item\0" + i?.id)) return; const ops = isNew ? null : edits.get(i), iv = finalView(i, ops, PART_KEYS); if (iv?.kind !== "part") return;
      const dc = libTouched.has(iv.def), entry = {i: iv, was: isNew || moved ? null : i, d, sch, touched: isNew || moved || dc || !!ops?.some(op => PART_KEYS.has(op.path[0])), gate: isNew || moved || dc || !!ops?.some(op => GATE_KEYS.has(op.path[0])), key: null};
      if (entry.touched) parts.push(entry); if (designator(iv) !== null) listIn(byKey, entry.key = group + "\0" + designator(iv)).push(entry);
    };
    const visit = (d, isNew) => { const kind = isNew ? d.kind : finalView(d, edits.get(d), DOC_KEYS).kind, sch = kind === "schematic", group = sch ? "\0schematic" : "\0" + d.id, moved = !isNew && kind !== d.kind;
      for (const i of d.items) take(i, d, sch, group, isNew, moved); for (const i of f.items?.get(d) || []) take(i, d, sch, group, true, false); };
    for (const d of p.documents) if (!gone.has("document\0" + d.id)) visit(d, false); for (const d of f.docs || []) visit(d, true);
    const gates = (a, b, def) => { if (a.def !== b.def) return false; const n = gateCount(def(a.def)), ua = gateOf(a), ub = gateOf(b);
      return n > 1 && inRange(ua, n) && inRange(ub, n) && ua !== ub && (!a.link || !b.link || a.link === b.link); };
    const share = (a, b) => a.sch && b.sch && gates(a.i, b.i, defOf), before = (a, b) => designator(a.was) !== null && designator(a.was) === designator(b.was) && !(a.sch && b.sch && gates(a.was, b.was, id => live.get(id)));
    for (const a of parts) {
      if (a.sch && a.gate && !elsewhere) { const n = gateCount(defOf(a.i.def)), u = gateOf(a.i);
        if (!inRange(u, n)) fail((unannotated(a.i.ref) ? "A part" : a.i.ref.trim()) + " is gate " + u + ", but its symbol has " + n + " gate" + (n === 1 ? "" : "s") + "."); }
      const clash = a.key && byKey.get(a.key).find(b => b !== a && !(elsewhere && b.d === a.d) && !share(a, b) && !before(a, b));
      if (clash) fail("Designator " + a.i.ref.trim() + " is already used on " + clash.d.name + ".");
    }
  }
  function inLayerKeys(proposal, p) {
    const L = globalThis.WaffleLayers, kinds = new Map(); if (proposal?.version !== 2 || !Array.isArray(proposal.ops)) return proposal;
    for (const d of p.documents) kinds.set(d.id, d.kind); for (const o of proposal.ops) if (o?.op === "add" && o.target === "document") kinds.set(o.value?.id, o.value?.kind);
    const row = v => (plain(v) ? L.withLayers(v, L.keyed) : v), board = v => { const names = {}, next = L.readSettings({...clone(v), items: v.items.map(i => (plain(i) ? L.read(i, i.id, names) : i))});
      L.keep(next, names); return next; };
    const owner = {document: v => (plain(v) && v.kind === "pcb" && Array.isArray(v.items) ? board(v) : v), library: v => (plain(v) ? L.readDefinition(clone(v)) : v)};
    let changed = false;
    const ops = proposal.ops.map(o => {
      if (!plain(o)) return o; const out = {...o};
      if (o.op !== "set") {
        for (const k of ["value", "before"]) if (own(o, k)) out[k] = o.target !== "item" ? owner[o.target]?.(o[k]) ?? o[k] : kinds.get(o.document) === "pcb" ? row(o[k]) : o[k];
        if (o.target === "item" && out.value === o.value && out.before === o.before) return o;
      } else {
        if (!Array.isArray(o.path) || !(o.target === "item" ? kinds.get(o.document) === "pcb" : o.target === "project" ? L.BOOKS.includes(o.path[0]) : o.target === "library" ? PATTERNS.has(o.path[0]) : kinds.get(o.id) === "pcb" && L.SETTINGS.includes(o.path[0]))) return o;
        const rd = o.target === "item" ? row : o.target === "library" ? v => bare(owner.library(v)) : v => L[o.target === "project" ? "readRules" : "readSettings"](clone(v));
        let path = o.path, same = true;
        for (const k of ["before", "after"]) if (own(o, k)) {
          const whole = o.path.reduceRight((v, key) => ({[key]: v}), o[k]); let value = rd(whole); if (o.target === "item" && value === whole) continue;
          same = false; path = []; for (let n = 0; n < o.path.length; n++) { const key = Object.keys(value)[0]; path.push(key); value = value[key]; } out[k] = value;
        }
        if (same) return o; out.path = path;
      }
      changed = true; return out;
    });
    return changed ? {...proposal, ops} : proposal;
  }
  const checkHeader = (proposal, p, ver, list, max, hasDoc) => {
    if (proposal?.format !== "atrium-ai" || proposal.version !== ver || !Array.isArray(list) || !list.length || list.length > max) fail("Choose a valid Waffle AI proposal.");
    if (proposal.project !== p.name) fail("This proposal belongs to another project.");
    if (proposal.document_ids && (!Array.isArray(proposal.document_ids) || proposal.document_ids.some(id => !hasDoc(id)))) fail("This proposal belongs to another document set.");
  };
  /** @param {boolean | "elsewhere"} [designators] */
  function check(proposal, p, limit, lookup, offset = 0, chosen = null, designators = true) {
    checkHeader(proposal, p, 2, proposal?.ops, MAX_OPS, id => lookup.docs.has(id));
    const {docs, items, lib} = lookup, taken = n => !chosen || chosen.has(n), added = new Set(), seen = new Set(), removed = new Set(), parents = new Set(), rows = [];
    const final = {edits: new Map(), items: new Map(), docs: [], lib: [], gone: new Set()}, carried = new Map(), orderChanges = new Map();
    for (const o of proposal.ops) if (o?.op === "remove") { const k = o.target + "\0" + o.id; if (removed.has(k)) fail("The proposal removes the same object twice."); removed.add(k); }
    const checkLayers = (d, r) => {
      if (d.kind === "pcb" && r.kind === "part" && !["Top", "Bottom"].includes(r.layer ?? "Top")) fail(nameOf(r) + " must be on Top or Bottom.");
      const name = d.kind === "pcb" && [r.layer, r.fromLayer, r.toLayer].find(l => l != null && !globalThis.WaffleLayers.key(l));
      if (name && !(carried.get(d) || carried.set(d, new Set(d.items.map(i => i.layer))).get(d)).has(name)) fail(short(name) + " is not a layer.");
    };
    // An addition that is left out still says where the one after it goes (writeOps), if its own place is there.
    const checkOrder = (o, n, list, has) => { const ch = orderChanges.get(list) || orderChanges.set(list, new Map()).get(list);
      if (o.op === "remove") { if (taken(n)) ch.set(o.id, false); }
      else if (o.after_id == null || (ch.get(o.after_id) ?? has(o.after_id))) ch.set(o.value.id, true);
      else if (taken(n)) fail("Operation " + (n + 1) + " has an insertion predecessor missing from its destination."); };
    proposal.ops.forEach((o, n) => {
      const show = n >= offset && n < offset + limit, stale = w => fail(w + " has changed since this proposal was drafted. Generate a fresh proposal.");
      if (!plain(o) || !TARGETS.has(o.target) || !["set", "add", "remove"].includes(o.op)) fail("Operation " + (n + 1) + " is not supported.");
      if (o.target === "project" && o.op !== "set") fail("Operation " + (n + 1) + " cannot add or remove the project.");
      if (o.target === "item" && removed.has("document\0" + o.document) || o.op === "set" && removed.has(o.target + "\0" + o.id)) fail("The proposal edits an object that it also removes.");
      if (o.op === "set") {
        checkPath(o.path); const checkCur = taken(n), hit = o.target === "item" ? items.get(o.id) : null;
        const owner = o.target === "project" ? p : o.target === "document" ? docs.get(o.id) : o.target === "library" ? lib.get(o.id) : hit?.d.id === o.document ? hit.i : null;
        const label = o.target === "project" ? "Project" : o.target === "document" ? owner?.name : o.target === "library" ? owner && "Library " + (owner.name || owner.id) : owner && nameOf(owner);
        if (checkCur && !owner) fail("Operation " + (n + 1) + " refers to " + (o.target === "item" ? "object" : o.target) + " " + o.id + ", which is not in this project.");
        if ((o.target === "project" || o.target === "document") && CODE_FIELDS.has(o.path[0])) fail("Operation " + (n + 1) + " edits " + o.path[0] + ", which holds code. Proposals cannot change it.");
        if (o.target === "project" && PROTECTED.has(o.path[0]) || o.target === "document" && o.path[0] === "items" || o.target !== "project" && o.path[0] === "id") fail("Operation " + (n + 1) + " edits a protected field.");
        const key = o.target + "\0" + (o.id || "") + "\0" + o.path.join("\0");
        if (seen.has(key)) fail("The proposal repeats a field."); if (parents.has(key)) fail("The proposal contains overlapping fields.");
        for (let i = 1; i < o.path.length; i++) { const par = o.target + "\0" + (o.id || "") + "\0" + o.path.slice(0, i).join("\0");
          if (seen.has(par)) fail("The proposal contains overlapping fields."); parents.add(par); }
        seen.add(key);
        if (checkCur) {
          const cur = read(owner, o.path); if (cur.has !== own(o, "before") || cur.has && !equal(cur.value, o.before)) stale(label + " · " + o.path.join("."));
          if (o.target === "item" && owner.kind === "part" && o.path.length === 1 && V1_FIELDS.includes(o.path[0]) && (own(o, "after") || o.path[0] === "ref")) checkPartField(o.path[0], o.after);
          if (o.target === "item" && designators === true && LAYER_FIELDS.has(o.path[0])) checkLayers(hit.d, {kind: owner.kind, ref: owner.ref, [o.path[0]]: o.after});
          if (o.target !== "project") listIn(final.edits, owner).push(o);
        }
        if (show) rows.push({index: n, op: o, label: label + " · " + o.path.join("."), detail: short(o.before) + " → " + short(o.after)}); return;
      }
      const v = o.op === "add" ? o.value : o.before;
      if (!plain(v) || typeof v.id !== "string" || !v.id || o.op === "remove" && o.id !== v.id) fail("Operation " + (n + 1) + " is malformed.");
      if (o.target === "item") {
        const d = docs.get(o.document); if (!d) fail("Operation " + (n + 1) + " refers to a document that is not in this project.");
        checkOrder(o, n, d.items, id => items.get(id)?.d === d);
        if (o.op === "add") {
          if (taken(n) && items.has(v.id) || added.has(v.id)) fail("Item " + v.id + " already exists."); added.add(v.id);
          if (designators === true && taken(n)) checkLayers(d, v);
          if (v.kind === "part" && taken(n)) { checkAddedPart(v); listIn(final.items, d).push(v); }
        } else if (taken(n)) { const hit = items.get(o.id); if (!hit || hit.d !== d || !equal(hit.i, v)) stale(d.name + " · " + nameOf(v)); final.gone.add("item\0" + o.id); }
        if (show) rows.push({index: n, op: o, label: (o.op === "add" ? "Add " : "Remove ") + v.kind + " " + nameOf(v), detail: d.name}); return;
      }
      const map = o.target === "document" ? docs : lib, what = o.target === "document" ? "document" : "library entry";
      checkOrder(o, n, map, id => map.has(id));
      if (o.op === "add") {
        if (taken(n) && map.has(v.id) || added.has(v.id)) fail("The " + what + " " + v.id + " already exists.");
        if (o.target === "document") {
          if (!Array.isArray(v.items)) fail("Operation " + (n + 1) + " is malformed.");
          const docIds = new Set();
          for (const i of v.items) { if (!plain(i) || typeof i.id !== "string" || !i.id || items.has(i.id) || added.has(i.id) || docIds.has(i.id)) fail("Operation " + (n + 1) + " is malformed.");
            docIds.add(i.id); }
          for (const id of docIds) added.add(id); if (Object.keys(v).some(k => CODE_FIELDS.has(k))) fail("Operation " + (n + 1) + " adds code to a document. Proposals cannot do that.");
        }
        added.add(v.id);
        if (taken(n)) { if (o.target === "document") { const parts = v.items.filter(i => i?.kind === "part");
            for (const i of parts) checkAddedPart(i); if (parts.length) final.docs.push(v); } else final.lib.push(v); }
      } else if (taken(n)) { if (!map.has(o.id) || !equal(bare(map.get(o.id)), bare(v))) stale("The " + what + " " + (v.name || v.id)); final.gone.add(o.target + "\0" + o.id); }
      if (show) rows.push({index: n, op: o, label: (o.op === "add" ? "Add " : "Remove ") + what + " " + (v.name || v.id), detail: ""});
    });
    if (designators) checkDesignators(p, final, designators === "elsewhere"); checkRevisions(p, proposal, chosen, designators === true); return rows;
  }
  const inspect = (proposal, p, limit = MAX_OPS, offset = 0, options = {}) => { proposal = inLayerKeys(proposal, p);
    return check(proposal, p, limit, index(p, proposal), offset, options.select ? new Set(options.select) : null, options.designators ?? true); };
  /** The same check for one part of a proposal after another, on one reading of the project: the answer takes operation numbers, and throws. */
  const inspector = (proposal, p) => { proposal = inLayerKeys(proposal, p); const lookup = index(p, proposal);
    return select => { check(proposal, p, 0, lookup, 0, new Set(select)); }; };
  const memberOwner = op => (op.target === "item" ? op.document : op.target === "document" || op.target === "library" ? (op.op === "add" ? op.value.id : op.id) : undefined);
  const memberOwners = proposal => [...new Set((proposal.version === 1 ? proposal.changes.map(r => r.document) : proposal.ops.map(memberOwner)).filter(id => id !== undefined))];
  /** An operation that leaves an object in its place and on its net: its value, its width, a text. What meets it stays as it was. */
  const inPlace = op => op.op === "set" && op.target === "item" && ["value", "parameters", "dnp", "width", "diameter", "drill", "name", "text", "size"].includes(op.path[0]);
  /** What a board notes down of its last update from the sheets: no change that anyone chooses, it goes with those of the update. */
  const isRecord = op => op.target === "document" && op.path?.[0] === "sync";
  /** An operation on the texts beside a part, which the app puts right when the part changes. */
  const isBeside = op => op.op === "set" && op.target === "item" && /^(designator\w*|comment|refAt|valueAt|boardLabels|hiddenBoardLabels|show(Ref|Value))$/.test(op.path[0]);
  function footprint(proposal, select) {
    const documents = new Set(), items = new Set(), chosen = select && new Set(select); let project = false, library = false, unknownItems = false;
    if (proposal.version === 1) { for (const r of proposal.changes) { documents.add(r.document); items.add(r.id); if (!V1_TEXT.has(r.field)) unknownItems = true; } }
    else for (const [n, o] of proposal.ops.entries()) {
      if (chosen && !chosen.has(n)) continue;
      if (o.target === "item") { documents.add(o.document); items.add(o.op === "add" ? o.value.id : o.id); }
      else if (o.target === "document") { documents.add(o.op === "add" ? o.value.id : o.id); for (const i of (o.op === "add" ? o.value : o.before)?.items || []) items.add(i.id); }
      else if (o.target === "library") library = true; else project = true;
    }
    return {documents: [...documents], items: unknownItems ? null : [...items], project, library};
  }
  const revisionEdit = o => o?.op === "set" && o.target === "project" && ["id", "revision", "revisions", "revisionStore"].includes(o.path?.[0]);
  const revisionEdits = proposal => (proposal.version === 1 ? [] : proposal.ops.filter(revisionEdit));
  const revisionStore = () => globalThis.WaffleRevisionStore || fail("The proposal changes the board revisions, which needs the revisions model.");
  function brought(project, ops) {
    const documents = new Map(), library = [], on = id => documents.get(id) || documents.set(id, {kind: project.documents.find(d => d.id === id)?.kind, items: []}).get(id);
    for (const o of ops) { const c = o.op === "add" ? o.value : o.op === "set" && o.path?.length === 1 ? {[o.path[0]]: o.after} : null;
      if (!c) continue; if (o.target === "item") on(o.document).items.push(c); else if (o.target === "library") library.push({id: o.id, ...c});
      else if (o.target === "document") { if (o.op === "add") documents.set(c.id, {...c, items: [...(c.items || [])]});
        else Object.assign(on(o.id), c); } }
    return {documents: [...documents.values()], library};
  }
  const ready = (proposal, project) => { const loader = globalThis.WaffleLazy; if (!loader || !Array.isArray(proposal?.ops)) return;
    const code = [!globalThis.WaffleRevisionStore && proposal.ops.some(revisionEdit) && loader.need("WaffleRevisionStore"), loader.forContent(project, brought(project, proposal.ops))].filter(Boolean);
    if (code.length) return Promise.all(code); };
  const committed = (p, proposal, fn) => globalThis.WaffleRevisionRecord.commit(p, fn, revisionEdits(proposal).length ? revisionStore().markChunks(p) : undefined);
  const revisionsAfter = (p, proposal) => { const ops = revisionEdits(proposal); if (!ops.length) return null;
    const R = revisionStore(), copy = {...p, revision: clone(p.revision), revisions: clone(p.revisions), revisionStore: {...p.revisionStore}};
    for (const o of ops) write(copy, o.path, o); return {R, copy}; };
  const releasesAdded = (p, proposal) => { if (!Array.isArray(proposal?.ops)) return []; const a = revisionsAfter(p, proposal);
    return a ? a.R.releasesAdded(p.revisions, a.copy.revisions) : []; };
  const editsRelease = (before, after, ops) => { const {working, locked, snapshotData} = globalThis.WaffleRevisionRecord, key = p => working(p).id ?? working(p).letter;
    return locked(before) && locked(after) && key(before) === key(after) && !(ops ?? diff(before, after)).every(o => revisionEdit(o) || o.target === "project" && ["activeVariant", "releases", ...snapshotData].includes(o.path[0])); };
  function checkRevisions(p, proposal, chosen, automated) {
    if (!proposal.ops.some(revisionEdit)) return;
    if (chosen && proposal.ops.some((_, n) => !chosen.has(n))) fail("This proposal changes the board revisions. Apply it as one change, so that each revision agrees with its design.");
    const {R, copy} = revisionsAfter(p, proposal), records = globalThis.WaffleRevisionRecord;
    if (copy.id !== p.id && (p.id || p.revisions?.length)) fail("A proposal cannot change the project ID.");
    if (copy.revisions?.length && !copy.id) fail("Apply the project ID with its revision history.");
    R.checkHistory(p.revisions, copy.revisions); R.checkChunks(Object.fromEntries(Object.entries(copy.revisionStore || {}).filter(([h, text]) => p.revisionStore?.[h] !== text)));
    const w = R.working(copy), before = R.working(p), entries = R.list(copy), locked = records.locked(copy), added = new Set(records.newReleases(records.releasedIds(p.revisions), entries).map(r => r.id));
    if (locked) { const existing = records.locked(p) && before.letter === w.letter && before.id === w.id;
      if (!existing && (!w.id || !added.has(w.id))) fail("Rev " + w.letter + " needs its frozen copy. Apply the complete release or use Release revision.");
      R.checkWorkingRecord(copy); }
    else if (records.locked(p) && (!R.isDraft(w) || entries.some(r => !R.isDraft(r) && R.normalizeLetter(r.letter) === R.normalizeLetter(w.letter)))) fail(records.message(p));
    const prev = new Map(R.list(p).map(r => [r.id, r.root])), pruned = Object.keys(p.revisionStore || {}).some(h => !Object.hasOwn(copy.revisionStore || {}, h)), reached = new Set();
    for (const r of entries) {
      if (added.has(r.id) || R.isDraft(r) && prev.get(r.id) !== r.root) {
        let frozen; try { frozen = R.readSnapshot(copy.revisionStore, r.root, copy.id, r); } catch (e) { fail("Rev " + r.letter + " has an unreadable frozen copy. " + e.message); }
        if (R.isDraft(r)) continue;
        if (locked && w.id === r.id) { const trial = fork(p, proposal); writeOps(trial, proposal, null, index(trial, proposal)); R.checkWorkingRelease(trial, frozen); }
        if (w && !locked && R.normalizeLetter(w.letter) === R.normalizeLetter(r.letter)) fail("Rev " + w.letter + " is still a draft. Apply the complete release or use Release revision.");
        if (automated && !R.recordsChecks(r)) fail("Rev " + r.letter + " has no complete record of its release checks, with a reason for each that failed. Use Release revision, which runs them.");
      } else if (pruned && !R.unavailable(p).some(u => u.id === r.id)) R.reach(copy.revisionStore, r.root, reached, true);
    }
    records.checkDraftId(copy); if (automated) R.checkLabels(p, copy);
  }
  const apply = (p, proposal, options = {}) => { proposal = inLayerKeys(proposal, p);
    const lookup = index(p, proposal), chosen = options.select ? new Set(options.select) : null;
    check(proposal, p, 0, lookup, 0, chosen, options.designators ?? true); return writeOps(p, proposal, chosen, lookup, options); };
  function openList(list) {
    const head = {prev: null, next: null, value: null};
    const tail = {prev: head, next: null, value: null};
    head.next = tail;
    const byId = new Map();
    let prev = head;
    for (let i = 0; i < list.length; i++) {
      const value = list[i], id = value?.id;
      if (id != null && byId.has(id)) return null;
      const node = {prev, next: tail, value};
      prev.next = node; tail.prev = node; prev = node;
      if (id != null) byId.set(id, node);
    }
    return {
      size: list.length,
      add(afterId, value) {
        const anchor = afterId == null ? head : (byId.get(afterId) ?? tail.prev);
        const node = {prev: anchor, next: anchor.next, value};
        anchor.next.prev = node; anchor.next = node;
        if (value?.id != null) byId.set(value.id, node);
        this.size++;
      },
      remove(id) {
        const node = byId.get(id);
        if (!node) return [];
        node.prev.next = node.next; node.next.prev = node.prev;
        byId.delete(id);
        this.size--;
        return [node.value];
      },
      flush() {
        list.length = this.size;
        let i = 0;
        for (let cur = head.next; cur !== tail; cur = cur.next) list[i++] = cur.value;
      }
    };
  }
  function writeOps(p, proposal, chosen, {docs, items, lib}, options = {}) {
    const after = (list, id, val) => { const at = id == null ? 0 : list.findIndex(x => x.id === id) + 1; list.splice(at > 0 || id == null ? at : list.length, 0, val); };
    const keyOf = o => (o.target === "item" ? "i\0" + o.document : o.target), listOf = o => (o.target === "item" ? docs.get(o.document).items : o.target === "document" ? p.documents : p.library);
    // Additions that are left out stand in their list until the others are in, so that those go where the whole proposal has them.
    const known = {item: items, document: docs, library: lib}, leftOut = n => chosen && !chosen.has(n), holds = (o, n) => o.op === "add" && leftOut(n) && !known[o.target].has(o.value.id), held = [];
    const counts = new Map();
    for (const [n, o] of proposal.ops.entries()) if (o.op !== "set" && (!leftOut(n) || holds(o, n))) counts.set(keyOf(o), (counts.get(keyOf(o)) || 0) + 1);
    const editors = new Map();
    const editorFor = (key, list) => {
      if ((counts.get(key) || 0) <= 8) return null;
      if (!editors.has(list)) editors.set(list, openList(list));
      return editors.get(list);
    };
    const put = (o, v) => { const list = listOf(o), ed = editorFor(keyOf(o), list); if (ed) ed.add(o.after_id, v); else after(list, o.after_id, v); return v; };
    const take = (o, id) => { const list = listOf(o), ed = editorFor(keyOf(o), list); return ed ? ed.remove(id) : list.splice(list.findIndex(x => x.id === id), 1); };
    let count = 0;
    try {
      for (const [n, o] of proposal.ops.entries()) {
        if (leftOut(n)) { if (holds(o, n)) { put(o, {id: o.value.id}); held.push(o); } continue; }
        count++;
        if (o.op === "set") {
          const owner = o.target === "project" ? p : o.target === "document" ? docs.get(o.id) : o.target === "library" ? lib.get(o.id) : items.get(o.id).i; write(owner, o.path, o);
          if (o.target === "item") options.touch?.(items.get(o.id).d, [owner]); else if (o.target === "library") options.touch?.(null, [owner]);
          else options.touch?.(owner, [], [String(o.path[0])]);
        } else {
          const rows = o.op === "add" ? [put(o, clone(o.value))] : take(o, o.id);
          if (o.op === "add" && o.target !== "item") known[o.target].set(o.value.id, rows[0]);
          if (o.target !== "document") options.touch?.(o.target === "item" ? docs.get(o.document) : null, rows);
        }
      }
    } finally {
      for (const o of held) take(o, o.value.id);
      for (const ed of editors.values()) ed?.flush();
    }
    return count;
  }
  const copyPath = (owner, path, copies) => { for (const k of path.slice(0, -1)) { if (!own(owner, k) || !plain(owner[k])) break;
      if (!copies.has(owner[k])) copies.add(owner[k] = {...owner[k]}); owner = owner[k]; } };
  function stageSets(p, proposal) {
    const indep = new Set(["x", "y", "angle", "width", "value", "ref", "locked"]);
    if (!proposal.ops.every(o => o?.op === "set" && o.target !== "library" && (o.target !== "item" || o.path?.length === 1 && indep.has(o.path[0])))) return null;
    const lookup = index(p, proposal); check(proposal, p, 0, lookup);
    const documents = p.documents, draft = {...p}, docs = new Map(), items = new Map(), copies = new WeakSet(), validate = new Map();
    const ownerOf = op => (op.target === "project" ? p : op.target === "document" ? lookup.docs.get(op.id) : lookup.items.get(op.id).i);
    for (const op of proposal.ops) {
      let owner = draft;
      if (op.target !== "project") {
        const hit = op.target === "item" ? lookup.items.get(op.id) : null, src = hit?.d ?? lookup.docs.get(op.id);
        let d = docs.get(src); if (!d) { docs.set(src, d = {...src}); validate.set(d, []); } owner = d;
        if (hit) { if (!items.has(hit.i)) { const cp = {...hit.i}; if (d.items === src.items) d.items = src.items.slice();
            d.items[hit.at] = cp; items.set(hit.i, cp); validate.get(d)?.push(cp); } owner = items.get(hit.i); } else validate.set(d, null);
      }
      copyPath(owner, op.path, copies); write(owner, op.path, op);
    }
    if (docs.size) draft.documents = p.documents.map(d => docs.get(d) ?? d);
    return {project: draft, validate, itemPositions: new Map(Array.from(lookup.items, ([id, {at}]) => [id, at])), apply(edit) {
      if (p.documents !== documents || [...docs.keys()].some(d => !p.documents.includes(d)) || [...lookup.items.values()].some(({d, i, at}) => d.items[at] !== i)) fail("This project changed since the edit was prepared.");
      check(proposal, p, 0, lookup); const byDoc = new Map(), fs = new Map([[p, new Set()]]);
      for (const {d, i} of lookup.items.values()) listIn(byDoc, d).push(i);
      for (const op of proposal.ops) if (op.target !== "item") { const ow = ownerOf(op); (fs.get(ow) || fs.set(ow, new Set()).get(ow)).add(String(op.path[0]));
        if (ow !== p && !byDoc.has(ow)) byDoc.set(ow, []); }
      return edit(() => committed(p, proposal, () => { for (const op of proposal.ops) write(ownerOf(op), op.path, op); }), hintsOf(p, byDoc, fs), footprint(proposal));
    }};
  }
  function fork(p, plan) {
    const root = {...p}, docs = new Map(), libs = new Map(), items = new Map(), copies = new WeakSet(), listIndex = new WeakMap();
    function indexOfId(list, id) {
      const idx = listIndex.get(list);
      if (idx instanceof Map) return idx.get(id) ?? -1;
      const calls = (idx || 0) + 1;
      if (calls <= 8) { listIndex.set(list, calls); return list.findIndex(r => r.id === id); }
      const map = new Map();
      for (let i = 0; i < list.length; i++) {
        const rid = list[i]?.id;
        if (rid !== undefined && !map.has(rid)) map.set(rid, i);
      }
      listIndex.set(list, map);
      return map.get(id) ?? -1;
    }
    const forkAt = (list, cache, id) => { if (cache.has(id)) return cache.get(id); const i = indexOfId(list, id);
      return i < 0 ? undefined : cache.set(id, list[i] = {...list[i]}).get(id); };
    for (const op of plan.ops) {
      let owner = root;
      if (op.target === "library") { if (root.library === p.library) root.library = [...p.library]; if (op.op === "set") owner = forkAt(root.library, libs, op.id); }
      else if (op.target !== "project") {
        if (root.documents === p.documents) root.documents = [...p.documents];
        if (op.target === "item" || op.op === "set") owner = forkAt(root.documents, docs, op.target === "item" ? op.document : op.id);
        if (op.target === "item") { if (!copies.has(owner.items)) copies.add(owner.items = [...owner.items]); if (op.op === "set") owner = forkAt(owner.items, items, op.id); }
      }
      if (op.op === "set") copyPath(owner, op.path, copies);
    }
    return root;
  }
  /** One list of operations for several made one after another, each on the result of those before it. The changes of one object are joined, and
   *  what came and went again is not in it. The additions stand in the order of their place and the removals last, so that each predecessor is there. */
  function compose(lists) {
    const all = lists.flat(), idOf = o => (o.op === "add" ? o.value.id : o.id), keyOf = o => [o.target, o.document, idOf(o)].join("\0"), objects = new Map(), order = new Map(), out = [], removed = [];
    const at = o => ({target: o.target, ...(o.target === "item" && {document: o.document})});
    // Back from the last to the first: what each object was, as far as the operations tell.
    for (const o of [...all].reverse()) {
      const key = keyOf(o), s = objects.get(key) || objects.set(key, {o, id: idOf(o), was: null}).get(key);
      if (o.op !== "set") { s.was = o.op === "add" ? null : clone(o.before); continue; }
      checkPath(o.path); let owner = s.was ??= {};
      for (const k of o.path.slice(0, -1)) owner = plain(owner[k]) ? owner[k] : owner[k] = {};
      const last = o.path.at(-1); if (own(o, "before")) owner[last] = clone(o.before); else delete owner[last];
    }
    for (const s of objects.values()) s.now = clone(s.was);
    for (const o of all) {
      const s = objects.get(keyOf(o)); if (o.op === "set") { write(s.now, o.path, o); continue; }
      s.now = o.op === "add" ? clone(o.value) : null; if (s.was) continue;
      // The new objects of a list, each after its predecessor; one that the design has stands for itself.
      const key = o.target + "\0" + o.document, l = order.get(key) || order.set(key, {ids: new Set(), rows: []}).get(key); l.list ??= openList(l.rows);
      if (o.op === "remove") { l.list.remove(s.id); l.ids.delete(s.id); continue; }
      if (o.after_id != null && !l.ids.has(o.after_id)) { l.ids.add(o.after_id); l.list.add("", {id: o.after_id}); }
      l.ids.add(s.id); l.list.add(o.after_id, {id: s.id, s});
    }
    for (const {o, id, was, now} of objects.values()) if (was && now) fields(out, {...at(o), ...(id != null && {id})}, was, now, [], 0); else if (was) removed.push({op: "remove", ...at(o), id, before: was});
    for (const l of order.values()) { l.list.flush(); l.rows.forEach(({s}, i) => { if (s) out.push({op: "add", ...at(s.o), after_id: l.rows[i - 1]?.id ?? null, value: s.now}); }); }
    return out.concat(removed);
  }
  const guarded = (p, command, ops) => ({format: "atrium-ai", version: 2, project: p.name, source_sha256: null, document_ids: p.documents.map(d => d.id).sort(), tool: command, ops});
  function prepare(p, proposal, validate) {
    if (proposal?.version !== 2 || !Array.isArray(proposal.ops)) fail("Choose a valid Waffle AI proposal.");
    proposal = inLayerKeys(proposal, p); const stage = stageSets(p, proposal); if (stage) { validate(stage.project, {normalize: false, scoped: stage.validate}); return stage; }
    inspect(proposal, p, 0); const project = fork(p, proposal);
    globalThis.WaffleRevisionRecord.allow(() => applyChecked(project, proposal, {validate: q => validate(q, {normalize: false}), trial: false}), project);
    return {project, apply: edit => applyChecked(p, proposal, {edit: (change, _, touched, scope) => edit(change, touched, scope)})};
  }
  function inspectV1(proposal, p) {
    checkHeader(proposal, p, 1, proposal?.changes, 100, id => p.documents.some(d => d.id === id));
    const parts = new Map(), seen = new Set(); for (const d of p.documents) for (const i of d.items) if (i.kind === "part") parts.set(i.id, [d, i]);
    const checked = proposal.changes.map(row => {
      if (!plain(row)) fail("The proposal refers to an unknown or repeated field.");
      const [d, i] = parts.get(row.id) || [], {field, after} = row, key = row.id + "/" + field;
      if (!i || d.id !== row.document || !V1_FIELDS.includes(field) || seen.has(key)) fail("The proposal refers to an unknown or repeated field.");
      seen.add(key); checkPartField(field, after); if ((i[field] ?? 0) !== row.before) fail(i.ref + " has changed since this proposal was drafted. Generate a fresh proposal.");
      return {d, i, row};
    });
    const edits = new Map(), refs = new Map();
    for (const {d, i, row} of checked) if (row.field === "ref") { edits.set(i, [{target: "item", path: ["ref"], after: row.after}]);
      (refs.get(d) || refs.set(d, new Map()).get(d)).set(i, row.after); }
    checkDesignators(p, {edits});
    for (const [d, changed] of refs) for (const [i, ref] of changed) if (unannotated(ref) && d.items.some(j => j.kind === "part" && j !== i && (changed.has(j) ? changed.get(j) : j.ref) === ref)) fail("Designator " + ref + " is already used on " + d.name + ".");
    return checked;
  }
  function applyV1(p, proposal, transform, touch) {
    const checked = inspectV1(proposal, p), poses = new Map();
    for (const {d, i, row: {field, after}} of checked) { if (!["x", "y", "angle"].includes(field)) { i[field] = after;
        touch?.(d, [i]); continue; } const list = poses.get(d) || poses.set(d, new Map()).get(d);
      list.set(i.id, {...list.get(i.id), [field]: after}); }
    if (poses.size && !transform) fail("This host cannot apply proposed geometry.");
    for (const [d, list] of poses) { const moved = transform(d, list); touch?.(d, moved); }
    return checked.length;
  }
  function crossesLock(p, proposal, select) {
    if (proposal.version !== 2) return false;
    if (!globalThis.WaffleRevisionRecord.locked(p)) return releasesAdded(p, proposal).length > 0;
    const chosen = select ? new Set(select) : null;
    return !editsRelease(p, revisionsAfter(p, proposal)?.copy ?? p, chosen ? proposal.ops.filter((_, n) => chosen.has(n)) : proposal.ops);
  }
  const applyReviewed = (p, proposal, {edit, currentProject, ...options}) => applyChecked(p, proposal, {...options, edit(fn, label, touched, scope) { const run = () => edit(globalThis.Waffle.locks.declared("checked", fn), label, touched, scope); const res = crossesLock(p, proposal, options.select) ? globalThis.WaffleRevisionRecord.allow(run, p) : run(); return currentProject && currentProject() !== p ? false : res; }});
  function applyChecked(p, proposal, options = {}) {
    const {select, validate, edit = fn => fn(), transform} = options, chosen = select ? new Set(select) : null, v1 = proposal?.version === 1;
    if (!v1) { proposal = inLayerKeys(proposal, p);
      for (const o of Array.isArray(proposal?.ops) ? proposal.ops : []) if ((o?.target === "project" || o?.target === "document") && Array.isArray(o.path) && CODE_FIELDS.has(String(o.path[0]))) fail("Proposals cannot change " + o.path[0] + ": it holds code the editor runs."); }
    const once = (q, touch) => (v1 ? applyV1(q, proposal, transform, touch) : apply(q, proposal, {select, touch, designators: options.designators})); let trialItems;
    if (validate && options.trial !== false) {
      const trial = typeof options.trial === "function" ? options.trial(p) : JSON.parse(JSON.stringify(p));
      if (v1) { trialItems = new Set(); let known = true; once(trial, (_, its) => { if (its) for (const i of its) trialItems.add(i.id); else known = false; });
        if (!known) trialItems = null; } else once(trial, undefined);
      try { validate(trial); } catch (e) { fail("The proposal would leave the project invalid: " + e.message); }
    }
    if (options.validateOnly) return 0;
    if (!v1 && globalThis.WaffleRevisionRecord.blocked(p)) check(proposal, p, 0, index(p, proposal), 0, chosen, options.designators ?? true);
    let count = 0, library = null, unknown = false; const byDoc = new Map(), fs = new Map([[p, new Set()]]);
    function touch(doc, its, names) {
      if (!doc) { if (!its) library = true; else if (library !== true) (library ??= []).push(...its); return; }
      if (!its) { unknown = true; return; }
      if (names) { const s = fs.get(doc) || fs.set(doc, new Set()).get(doc); for (const k of names) s.add(k); }
      if (doc !== p) { const s = byDoc.get(doc) || byDoc.set(doc, new Set()).get(doc); for (const item of its) s.add(item); }
    }
    const scope = footprint(proposal, select); if (trialItems) scope.items = [...trialItems];
    const accepted = edit(() => committed(p, proposal, () => { count = once(p, touch); if (validate) validate(p); }), undefined, () => (unknown ? undefined : hintsOf(p, byDoc, fs, library)), scope);
    return accepted === false ? 0 : count;
  }
  const WHOLE_ONLY_FIELDS = Object.freeze(new Set(["x", "y", "angle", "points", "mirror", "layer", "refAt", "valueAt", "boardLabels"]));
  /** Whether the operations of a proposal can only be chosen together. */
  function isWholeOnly(proposal) {
    if (proposal?.editor_source) return true;
    const ops = proposal?.ops || [];
    if (ops.some(op => op.op !== "set" || op.path?.[0] === "points")) return true;
    return ops.length > 1 && ops.some(op => WHOLE_ONLY_FIELDS.has(op.path?.[0]));
  }
  /** Whether these operations may go in without the others: of a suggestion in steps (WaffleAgentSteps) whole rows with all that they
   *  need, and of any other proposal a part only where nothing in it belongs together. select: undefined for all of them. */
  function mayChoose(proposal, select) {
    const on = new Set(select);
    if (!select || (proposal.ops || []).every((_, n) => on.has(n))) return true;
    if (!proposal.steps || proposal.editor_source) return !isWholeOnly(proposal);
    const taken = row => row.ops.every(n => on.has(n)), rows = proposal.steps.filter(taken), held = new Set(rows.flatMap(row => row.ops));
    return [...on].every(n => held.has(n)) && rows.every(row => row.needs.every(n => taken(proposal.steps[n])));
  }
  return Object.freeze({diff, changedDocuments, diffItemPairs, build, summarize, memberOwner, memberOwners, footprint, inPlace, isRecord, isBeside, designator, inspect, inspector, compose, apply, inspectV1, applyChecked, applyReviewed, ready, revisionEdit, releasesAdded, editsRelease, guarded, prepare, stageSets, equal, isWholeOnly, mayChoose, CODE_FIELDS, V1_FIELDS});
})();
