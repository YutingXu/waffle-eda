"use strict";
// Shared authored field addresses, resolution, completion & inline scanners (app/kernel/records/note-fields.js).
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WafflePackedBoard && typeof require === "function") require("../model/packed-board.js");
globalThis.WaffleNoteFields = (() => {
  const Host = globalThis.WaffleKernelHost, lower = s => String(s ?? "").trim().toLowerCase(), scalar = v => typeof v === "string" || typeof v === "number" && Number.isFinite(v);
  const own = (o, k) => !!o && globalThis.WafflePackedBoard.has(o, k), nameOf = i => String(i.ref || i.name || i.text || i.id), docsOf = p => p.documents || [];
  const units = {resistor: "Ω", capacitor: "F", inductor: "H", voltage: "V"}, fieldName = k => ({value: "Value", description: "Description", revision: "Revision", title: "Title", currentdate: "CurrentDate", name: "Name", designator: "Designator"})[lower(k)] || k;
  const prefix = b => b?.scope || (b?.itemId ? "item" : b?.signalId ? "signal" : b?.docId ? "sheet" : "project");
  const key = b => (b ? JSON.stringify([prefix(b), b.docId || "", b.itemId || b.signalId || "", b.instanceId || "", b.parameterId ? "@" + b.parameterId : lower(b.field), ...(b.pin != null ? [String(b.pin)] : [])]) : "");
  const parameters = src => (Array.isArray(src) ? src.filter(v => typeof v?.name === "string").map(v => [v.name, v.value, v.unit, v.id]) : Object.entries(src || {}).map(([k, v]) => [k, v?.value ?? v, v?.unit, v?.id]));
  const property = (src, field, prov) => { const p = parameters(src).find(v => lower(v[0]) === field);
    return p && scalar(p[1]) ? {raw: p[1], unit: p[2] || "", name: p[0], parameterId: p[3], provenance: prov} : null; };
  const direct = (o, k, prov, name) => (own(o, k) && scalar(o[k]) ? {raw: o[k], name, provenance: prov} : null);
  const brokenResult = (label, field, extra) => ({binding: null, sourceId: "", label, field, kind: "parameter", defaultUnit: "", authoredUnit: "", raw: null, text: "⟦" + label + "⟧", broken: true, code: "missing", tolerance: null, toleranceSource: null, provenance: null, ...extra});
  const orderedDocs = (p, d) => { const all = [d, ...docsOf(p).filter(v => v !== d)].filter(Boolean);
    return [...all.filter(x => x.kind === "schematic"), ...all.filter(x => x.kind !== "schematic")]; };
  const sheetFieldNames = d => ["Title", "Name", "CurrentDate", ...parameters(d.sheet?.params).map(v => v[0]), ...parameters(d.parameters).map(v => v[0])];
  const projectFieldNames = p => ["Name", "Revision", ...parameters(p.parameters).map(v => v[0])];
  const sheets = new WeakMap(), libraries = new WeakMap(), trees = new WeakMap();
  const remove = (ix, id) => { const item = ix.byId.get(id), n = ix.names.get(id); if (!item) return;
    if (n !== undefined) { const set = ix.byName.get(n); set.delete(item); if (!set.size) ix.byName.delete(n);
      ix.names.delete(id); } ix.byId.delete(id); };
  const add = (ix, item) => { if (ix.byId.has(item.id)) remove(ix, item.id); ix.byId.set(item.id, item);
    if (!(item.ref || item.name || item.text)) return; const n = lower(nameOf(item)); ix.names.set(item.id, n);
    (ix.byName.get(n) || ix.byName.set(n, new Set()).get(n)).add(item); };
  const versionsOf = (doc, p) => { const U = globalThis.WaffleJournal; return U?.documentVersions?.(doc, p) ?? U?.verifiedDocumentVersions?.(doc, p) ?? null; };
  function sheetIndex(project, doc) {
    const v = versionsOf(doc, project), fixed = !v && Object.isFrozen(doc.items); let ix = (v || fixed) && sheets.get(doc);
    if (fixed && ix?.list === doc.items || ix && v && ix.rev === v.items && ix.floor === v.floor) return ix;
    if (v && ix?.floor === v.floor) { const delta = globalThis.WaffleJournal?.recordedChanges?.(doc, ix.seq);
      if (delta?.ids) { for (const id of delta.ids) remove(ix, id); for (const item of delta.items.values()) add(ix, item); } else ix = null; } else ix = null;
    if (!ix) { ix = {byId: new Map(), byName: new Map(), names: new Map()}; for (const item of doc.items || []) add(ix, item); }
    if (v) { ix.rev = v.items; ix.seq = v.seq; ix.floor = v.floor; sheets.set(doc, ix); } else if (fixed) { ix.list = doc.items; sheets.set(doc, ix); }
    return ix;
  }
  function definition(project, doc, id) {
    if (!id) return null; const v = versionsOf(doc, project); if (!v) return project.library?.find(d => d.id === id);
    let e = libraries.get(project);
    if (!e || e.version !== v.library || e.floor !== v.floor || e.list !== project.library) libraries.set(project, e = {version: v.library, floor: v.floor, list: project.library, defs: new Map((project.library || []).map(d => [d.id, d]))});
    return e.defs.get(id);
  }
  function occurrences(project, doc, opts) {
    const H = globalThis.Waffle?.sheetInstances?.(), prep = opts.instances || H?.peek?.(project)?.instances;
    if (prep) return prep.filter(i => i.doc.id === doc.id); if (!H) return [];
    const U = globalThis.WaffleJournal, v = U?.hierarchyVersion?.(project) ?? (U?.isCleanFolder?.(project) ? "clean" : null); let c = v != null && trees.get(project);
    if (!c || c.version !== v) { c = {version: v, instances: docsOf(project).some(d => d.kind === "schematic" && d.items?.some(i => i.kind === "sheetsymbol")) ? H.instances(project).instances : []};
      if (v != null) trees.set(project, c); }
    return c.instances.filter(i => i.doc.id === doc.id);
  }
  function boundParameter(tables, id) {
    for (let i = 0; i < tables.length; i++) {
      const [src, prov] = tables[i], row = parameters(src).find(p => p[3] === id);
      if (row && scalar(row[1])) { for (let j = 0; j < i; j++) { const ov = property(tables[j][0], lower(row[0]), tables[j][1]);
          if (ov) return {...ov, parameterId: id, unit: ov.unit || row[2] || ""}; } return {raw: row[1], name: row[0], unit: row[2] || "", parameterId: id, provenance: prov}; }
    }
    return null;
  }
  const partType = (item, def) => { const fam = lower(item.generic?.family || def?.generic?.family || def?.genericPart?.family);
    return ["resistor", "capacitor", "inductor"].includes(fam) ? fam : ({r: "resistor", c: "capacitor", l: "inductor"})[lower(def?.prefix || String(item.ref || "").replace(/[\d?].*$/, ""))] || "parameter"; };
  function itemValue(item, def, field, project, doc, opts = {}) {
    const placed = property(item.parameters, field, "placement"), lib = property(def?.parameters, field, "library");
    if (field === "value" && item.kind === "part") return direct(item, "value", "placement", "Value") || placed || direct(def, "value", "library", "Value") || lib;
    if (field === "description") return placed || direct(item, "description", "placement", "Description") || direct(def, "description", "library", "Description") || lib;
    if (field === "designator" || field === "ref") return direct(item, "ref", "placement", "Designator");
    if (field === "footprint" && item.kind === "part") { const fp = item.footprintName || def?.footprint?.name;
      if (fp && scalar(fp)) return {raw: fp, name: "Footprint", provenance: "footprint"}; }
    if (field === "net") return direct(item, "net", "placement", "Net") || direct(item, "text", "placement", "Net") || direct(item, "name", "placement", "Net");
    if (field === "name") return direct(item, "name", "placement", "Name") || direct(item, "text", "placement", "Name");
    const dp = placed || lib || property(item.schPaint?.parameters && Object.fromEntries(Object.entries(item.schPaint.parameters).map(([k, v]) => [k, v?.text])), field, "placement");
    if (dp || opts?.bareOnlyAuthored) return dp;
    const QF = Host.get("queryFields");
    if (QF?.fieldValue) for (const k of [field, field.replace(/_/g, " ")]) { const r = QF.fieldValue({project, doc, item, definition: def, kind: item.kind}, k, null, {rawText: true});
      if (r?.ok && r.value != null && scalar(r.value)) return {raw: r.value, unit: r.field?.unit || "", name: r.field?.label || r.field?.id || field, provenance: "query-field"}; }
    return null;
  }
  const sheetValue = (p, doc, field, opts) => property(doc?.sheet?.params, field, "sheet") || property(doc?.parameters, field, "sheet") || (field === "title" || field === "name" ? direct(doc, "name", "sheet", fieldName(field)) : field === "currentdate" ? {raw: (now => (typeof now === "string" ? now.slice(0, 10) : new Date(now).toISOString().slice(0, 10)))(opts.now ?? new Date()), name: "CurrentDate", provenance: "date"} : null);
  const projectValue = (p, field) => (field === "name" ? direct(p, "name", "project", "Name") : field === "revision" && (direct(p.revision, "letter", "project", "Revision") || direct(p, "revision", "project", "Revision")) || property(p.parameters, field, "project"));
  const signalValue = (p, sig, field) => property(sig.params, field, "signal") || (field === "voltage" && sig.intent?.confirmed && scalar(sig.intent.voltage) ? {raw: sig.intent.voltage, unit: "V", name: "voltage", provenance: "confirmed signal"} : field === "name" ? direct(sig, "name", "signal", "Name") : (c => (c.length && c.every(v => v.raw === c[0].raw && v.unit === c[0].unit) ? c[0] : null))((p.signals?.tags || []).filter(t => sig.tags?.includes(t.name)).map(t => property(t.params, field, "signal tag")).filter(Boolean)));
  function read(project, doc, b, label, opts) {
    const field = lower(b.field), s = prefix(b), res = brokenResult(label, field, {binding: b, sourceId: key(b)});
    for (const k of ["docId", "itemId", "signalId", "instanceId"]) if (b[k]) res[k] = b[k];
    if (b.detached || !field) return res;
    let val, owner, kind = "parameter", tables = [], fieldCtx;
    if (s === "item" || s === "sheet") {
      const scope = docsOf(project).find(d => d.id === b.docId); if (!scope || b.instanceId && !occurrences(project, scope, opts).some(i => i.id === b.instanceId)) return res;
      if (s === "sheet") { val = sheetValue(project, scope, field, opts); owner = "sheet"; tables = [[scope.sheet?.params, "sheet"], [scope.parameters, "sheet"]]; }
      else {
        const item = sheetIndex(project, scope).byId.get(b.itemId); if (!item) return res;
        const def = definition(project, scope, item.def); owner = nameOf(item);
        if (field === "pin") {
          const pinRef = String(b.pin ?? "").trim(), pins = pinRef && (globalThis.Waffle?.pins?.(item, def, scope.kind) || def?.symbol?.pins || def?.footprint?.pads || []) || [];
          const pin = pins.find(p => String(p.number) === pinRef) || pins.find(p => lower(p.name) === lower(pinRef));
          if (pin) { const num = pin.number ?? pinRef;
            val = {raw: (item.ref || owner) + "." + num, name: "Pin " + (pin.name && pin.name !== String(num) ? num + " " + pin.name : num), provenance: "pin"}; }
        } else {
          val = itemValue(item, def, field, project, scope, opts); tables = [[item.parameters, "placement"], [def?.parameters, "library"]];
          const describeFn = opts.describeField || Host.get("queryFields")?.describe; if (describeFn) fieldCtx = {kind: item.kind, item, definition: def, documentId: scope.id, describeFn};
          if (field === "value" && item.kind === "part") { kind = partType(item, def); const tol = itemValue(item, def, "tolerance", project, scope);
            res.tolerance = tol?.raw ?? null; res.toleranceSource = tol?.provenance || null; }
        }
      }
    } else if (s === "signal") {
      const sig = project.signals?.signals?.find(r => r.id === b.signalId); if (!sig) return res;
      owner = formatSignal(sig.name); val = signalValue(project, sig, field); tables = [[sig.params, "signal"]]; if (field === "voltage") kind = "voltage";
    } else if (s === "project") { owner = "project"; val = projectValue(project, field); tables = [[project.parameters, "project"]]; }
    if (b.parameterId) val = boundParameter(tables, b.parameterId);
    if (!val) return res;
    if (val.parameterId && !b.parameterId) { res.binding = {...b, parameterId: val.parameterId}; res.sourceId = key(res.binding); }
    const norm = val.name || fieldName(field);
    if (["description", "title", "name", "ref", "designator", "currentdate", "net", "pin", "footprint"].includes(field)) kind = "text";
    const decl = fieldCtx && fieldCtx.describeFn(project, {...fieldCtx, field: norm, parameterId: b.parameterId});
    const text = String(label || "").startsWith("@") && !String(val.raw).startsWith("@") ? "@" + String(val.raw) : String(val.raw);
    return {...res, raw: val.raw, kind, authoredUnit: val.unit || "", defaultUnit: val.unit || (kind === "voltage" ? "" : units[kind]) || "", text, label: owner + "." + norm, broken: false, code: null, provenance: val.provenance, ...(decl ? {declaration: decl} : {})};
  }
  const formatSignal = name => { const s = String(name); return "net " + (/^[\p{L}\p{N}_]+$/u.test(s) ? s : '"' + s.replace(/[\\"]/g, c => "\\" + c) + '"'); };
  function parse(expr) {
    const text = String(expr ?? "").trim().replace(/^\{([\s\S]*)\}$/, "$1").trim(), quoted = /^net\s+(["'])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*\.\s*([^.]+)$/i.exec(text);
    if (quoted) { const n = quoted[2].replace(/\\(.)/gs, (all, c) => (c === quoted[1] || c === "\\" ? c : all)); return {text, head: "net " + n, signal: n, sheet: "", field: lower(quoted[3])}; }
    const i = text.lastIndexOf("."), head = i < 0 ? text : text.slice(0, i), q = head.lastIndexOf("::");
    return {text, head: (q < 0 ? head : head.slice(q + 2)).trim(), sheet: q < 0 ? "" : head.slice(0, q).trim(), field: lower(i < 0 ? "Value" : text.slice(i + 1))};
  }
  function matches(project, doc, query, opts) {
    const h = lower(query.head), field = query.field, id = opts.instanceId;
    if (h === "project") return [{scope: "project", field}];
    if (h === "sheet") return (query.sheet ? docsOf(project).filter(d=>d.id===query.sheet||lower(d.name)===lower(query.sheet)) : [doc]).filter(Boolean).map(d => ({scope: "sheet", docId: d.id, field}));
    if (h.startsWith("net ")) { const n = lower(query.signal ?? query.head.slice(4));
      return (project.signals?.signals || []).filter(s => s.id === query.head.slice(4) || lower(s.name) === n || s.legs?.some(l => l.nets?.some(v => lower(v) === n))).map(s => ({scope: "signal", signalId: s.id, field})); }
    const found = [];
    for (const d of docsOf(project)) {
      if (query.sheet && d.id !== query.sheet && lower(d.name)!==lower(query.sheet)) continue;
      const ix = sheetIndex(project, d), cands = ix.byId.has(query.head) ? [ix.byId.get(query.head)] : ix.byName.get(h) || [];
      for (const item of cands) {
        if (item.kind !== "part" && !itemValue(item, null, field)) continue;
        const insts = d.kind === "schematic" ? occurrences(project, d, opts) : [], scoped = id && insts.some(i => i.id === id) ? insts.filter(i => i.id === id) : insts, base = {scope: "item", docId: d.id, itemId: item.id, field};
        if (scoped.length > 1 || id && scoped.some(i => i.id === id)) for (const i of scoped) found.push({...base, instanceId: i.id}); else found.push(base);
      }
    }
    const sch = found.filter(b => docsOf(project).some(d => d.id === b.docId && d.kind === "schematic"));
    return doc?.kind === "pcb" && found.some(b => b.docId === doc.id) && !sch.some(b => !read(project, doc, b, query.text, opts).broken) ? found.filter(b => b.docId === doc.id) : sch.length ? sch : found;
  }
  function resolve(project, doc, expr, prior, opts = {}) {
    const q = parse(expr); if (prior) return read(project, doc, prior, q.text, opts);
    const mapCands = list => list.map(b => ({...read(project, doc, b, q.text, opts), sheet: docsOf(project).find(d => d.id === b.docId)?.name || ""}));
    const mSvc = opts.mentions !== false ? Host.get("mentions") : null;
    if (mSvc?.resolveTarget && (q.text.startsWith("@") || q.head.startsWith("@"))) {
      const targetDoc = q.sheet ? docsOf(project).find(d=>d.id===q.sheet || lower(d.name)===lower(q.sheet)) : doc;
      if (q.sheet && !targetDoc) return brokenResult(q.text, q.field, {candidates: []});
      const hit = mSvc.resolveTarget(project, targetDoc, q.sheet ? q.head + (/\.[^.]+$/.exec(q.text)?.[0] || "") : q.text);
      if (hit?.binding && (!q.sheet || !hit.docId || hit.docId === targetDoc.id)) {
        if (!q.sheet && (hit.kind === "part" || hit.kind === "pin") && hit.ref) {
          const refKey = lower(hit.ref), all = [];
          for (const d of docsOf(project)) for (const it of refKey ? sheetIndex(project, d).byName.get(refKey) || [] : d.items || []) if (it.kind === "part" && lower(it.ref) === refKey) all.push({scope: "item", docId: d.id, itemId: it.id, field: hit.binding.field, ...(hit.binding.pin != null ? {pin: hit.binding.pin} : {})});
          const sch = all.filter(b => docsOf(project).some(d => d.id === b.docId && d.kind === "schematic")), dup = sch.length ? sch : all;
          if (dup.length > 1) return brokenResult(q.text, q.field, {code: "ambiguous", candidates: mapCands(dup)});
        }
        return read(project, doc, hit.binding, q.text, opts);
      }
    }
    const cands = matches(project, doc, q, opts);
    return cands.length === 1 ? read(project, doc, cands[0], q.text, opts) : brokenResult(q.text, q.field, {code: cands.length ? "ambiguous" : "missing", candidates: mapCands(cands)});
  }
  const dotTrigger = before => { const m = /(?:^|[^\w.{@/])([A-Za-z][A-Za-z0-9_]{0,31})\.([A-Za-z0-9_]*)$/.exec(String(before ?? ""));
    return m ? {owner: m[1], fieldPrefix: m[2], length: m[1].length + 1 + m[2].length} : null; };
  function fieldsForPart(project, doc, item, def) {
    const out = [], seen = new Set(), addF = f => { const k = lower(f); if (k && !seen.has(k)) { seen.add(k); out.push(f); } };
    if (item.kind === "part") for (const k of ["Value", "Description", "Designator", "Footprint"]) addF(k);
    for (const v of [...parameters(item.parameters), ...parameters(def?.parameters)]) addF(v[0]);
    if (item.schPaint?.parameters) for (const k of Object.keys(item.schPaint.parameters)) addF(k);
    for (const f of Host.get("queryFields")?.complete?.(project, {kind: item.kind, item, definition: def}) || []) if (f.id && !f.id.includes(".")) addF(f.id);
    return out;
  }
  function completeForOwner(project, doc, ownerRef, fieldPrefix = "", limit = 16, opts = {}) {
    if (!project || !ownerRef) return [];
    const h = lower(ownerRef), fp = lower(fieldPrefix), rows = [], seen = new Set();
    const push = (expr, binding, label) => {
      if (rows.length >= limit || fp && !lower(label).startsWith(fp) && !lower(label).includes(fp) || seen.has(key(binding))) return;
      const r = read(project, doc, binding, expr, opts);
      if (!r.broken) { const u = r.authoredUnit && !String(r.text).endsWith(r.authoredUnit) ? " " + r.authoredUnit : "";
        rows.push({expression: expr, label: expr, insert: expr, detail: r.text + u, binding: r.binding, kind: "field"});
        seen.add(key(binding)); }
    };
    if (h === "sheet") { const t = doc || docsOf(project)[0]; if (t) for (const f of sheetFieldNames(t)) push("sheet." + f, {scope: "sheet", docId: t.id, field: lower(f)}, f); return rows; }
    if (h === "project") { for (const f of projectFieldNames(project)) push("project." + f, {scope: "project", field: lower(f)}, f); return rows; }
    for (const d of orderedDocs(project, doc)) for (const item of sheetIndex(project, d).byName.get(h) || []) if (item.kind === "part") {
      const name = nameOf(item);
      for (const f of fieldsForPart(project, d, item, definition(project, d, item.def))) push(name + "." + f, {scope: "item", docId: d.id, itemId: item.id, field: lower(f)}, f);
      if (rows.length) return rows;
    }
    return rows;
  }
  const hasKnownRef = (p, ref, cache) => { const k = lower(ref); if (k === "sheet" || k === "project") return true;
    for (const d of docsOf(p)) { const ix = cache?.get(d) || (x => (cache?.set(d, x), x))(sheetIndex(p, d));
      for (const it of ix.byName.get(k) || []) if (it.kind === "part") return true; } return false; };
  function scanInlineRefs(text, project) {
    const s = String(text ?? ""); if (!s || !s.includes(".")) return [];
    const out = [], math = [], braced = [], cache = project ? new Map() : null;
    for (const mm of s.matchAll(/\$(?:\\.|[^$\r\n])+\$/g)) math.push([mm.index, mm.index + mm[0].length]);
    if (s.includes("{")) {
      let mi = 0;
      for (const m of s.matchAll(/\{([^{}\r\n]{1,512})\}/g)) {
        const a = m.index, b = a + m[0].length;
        while (mi < math.length && math[mi][1] <= a) mi++;
        if (a > 0 && s[a - 1] === "$" || mi < math.length && math[mi][0] < b) continue;
        const inner = m[1].trim(); if (inner.includes(".")) { out.push({start: a, end: b, expr: inner, braced: true, lead: ""}); braced.push([a, b]); }
      }
    }
    const occ = [];
    for (let i = 0, j = 0; i < math.length || j < braced.length;) occ.push(j >= braced.length || i < math.length && math[i][0] <= braced[j][0] ? math[i++] : braced[j++]);
    let oi = 0;
    for (const bm of s.matchAll(/(^|[^\w.{@/:])([A-Za-z][A-Za-z0-9_]{0,31})\.([A-Za-z_][A-Za-z0-9_]{0,63})(?![.\w@/:-])/g)) {
      const start = bm.index + bm[1].length, end = bm.index + bm[0].length;
      while (oi < occ.length && occ[oi][1] <= start) oi++;
      if ((oi >= occ.length || occ[oi][0] >= end) && (!project || hasKnownRef(project, bm[2], cache))) out.push({start, end, expr: bm[2] + "." + bm[3], braced: false, lead: bm[1]});
    }
    return out.sort((a, b) => a.start - b.start);
  }
  function ownerFields(project, doc, ownerRef, opts = {}) {
    if (!project || !ownerRef) return [];
    const h = lower(ownerRef), out = [], seen = new Set(), push = f => { const k = lower(f); if (k && !seen.has(k)) { seen.add(k); out.push(f); } };
    if (h === "sheet") { const t = doc || docsOf(project)[0]; if (t) for (const f of sheetFieldNames(t)) if (sheetValue(project, t, lower(f), opts)) push(f); return out; }
    if (h === "project") { for (const f of projectFieldNames(project)) if (projectValue(project, lower(f))) push(f); return out; }
    if (h.startsWith("net ")) { const n = lower(ownerRef.slice(4).replace(/^["']|["']$/g, "")), sig = (project.signals?.signals || []).find(s => s.id === ownerRef.slice(4) || lower(s.name) === n);
      if (sig) for (const f of ["voltage", "Name", ...parameters(sig.params).map(v => v[0])]) if (signalValue(project, sig, lower(f))) push(f);
      return out; }
    for (const d of orderedDocs(project, doc)) for (const item of sheetIndex(project, d).byName.get(h) || []) if (item.kind === "part") {
      const def = definition(project, d, item.def);
      for (const f of fieldsForPart(project, d, item, def)) { if (itemValue(item, def, lower(f), project, d, opts)) push(f);
        if (out.length >= 64) return out; }
      if (out.length) return out;
    }
    return out;
  }
  function resolveInlineText(text, project, doc, opts = {}) {
    const s = String(text ?? ""); if (!s || !project || !s.includes(".")) return s;
    const refs = scanInlineRefs(s, project); if (!refs.length) return s;
    let out = "", pos = 0;
    for (const ref of refs) { out += s.slice(pos, ref.start); const r = resolve(project, doc, ref.expr, null, ref.braced ? opts : {...opts, bareOnlyAuthored: true});
      out += r && !r.broken ? r.text : s.slice(ref.start, ref.end); pos = ref.end; }
    return out + s.slice(pos);
  }
  const referencedNames = text => { const out = new Set(); for (const ref of scanInlineRefs(text)) { const p = parse(ref.expr), h = lower(p.head);
      if (h && h !== "sheet" && h !== "project" && !h.startsWith("net ")) out.add(h);
      else if (h === "sheet" && p.sheet) out.add("sheet:" + lower(p.sheet)); } return out; };
  const namesOf = item => [lower(nameOf(item)), lower(item.id)], noNames = Object.freeze(new Set());
  function shownNames(item, defs, doc) {
    if (item.kind === "label") return referencedNames(item.text); if (item.kind !== "part") return noNames;
    const out = referencedNames(item.value);
    for (const s of globalThis.Waffle?.placedFootprint?.(defs, item, doc)?.shapes || []) if (s.kind === "text") for (const n of referencedNames(s.text)) out.add(n);
    return out;
  }
  function shownIndex() {
    const byName = new Map(), byId = new Map(), drop = id => { const f = byId.get(id); if (!f) return;
      byId.delete(id); for (const n of f.names) { const ids = byName.get(n); if (ids?.delete(id) && !ids.size) byName.delete(n); } };
    return {
      file(item, defs, doc) { drop(item.id); const names = shownNames(item, defs, doc); if (!names.size) return;
        byId.set(item.id, {item, names}); for (const n of names) (byName.get(n) || byName.set(n, new Set()).get(n)).add(item.id); },
      drop, clear() { byName.clear(); byId.clear(); }, get size() { return byId.size; },
      dependents(items, every = false) { const out = new Map(); if (every) { for (const [id, {item}] of byId) out.set(id, item);
          return out; } for (const item of items) if (item) for (const n of namesOf(item)) for (const id of byName.get(n) || []) out.set(id, byId.get(id).item);
        return out; }
    };
  }
  function complete(project, doc, prefixText = "", limit = 24, opts = {}) {
    const p = lower(String(prefixText).replace(/^\{/, "")), rows = [], seen = new Set(), dot = p.indexOf(".");
    if (dot > 0) { const dr = completeForOwner(project, doc, p.slice(0, dot), p.slice(dot + 1), limit, opts); if (dr.length) return dr; }
    const list = (owner, fields, base) => { for (const f of fields) { const expr = owner + "." + f, b = {...base, field: lower(f)};
        if (rows.length >= limit || !lower(expr).includes(p) || seen.has(key(b))) continue;
        const r = read(project, doc, b, expr, opts); if (!r.broken) { rows.push({expression: expr, label: expr, detail: r.text, binding: r.binding});
        seen.add(key(b)); } } };
    list("sheet", ["Title", "CurrentDate", ...parameters(doc?.sheet?.params).map(v => v[0]), ...parameters(doc?.parameters).map(v => v[0])], {scope: "sheet", docId: doc?.id});
    list("project", projectFieldNames(project), {scope: "project"});
    for (const s of project.signals?.signals || []) list(formatSignal(s.name), ["voltage", ...parameters(s.params).map(v => v[0])], {scope: "signal", signalId: s.id});
    for (const d of [doc, ...docsOf(project).filter(v => v !== doc)]) if (d && (d.kind === "schematic" || d.kind === "pcb")) for (const item of d.items || []) {
      if (rows.length >= limit) return rows; if (item.kind !== "part" && !item.parameters) continue;
      const name = nameOf(item), fs = fieldsForPart(project, d, item, definition(project, d, item.def)), base = {scope: "item", docId: d.id, itemId: item.id};
      if (!fs.some(f => lower(name + "." + f).includes(p))) continue;
      const insts = occurrences(project, d, opts), ch = opts.instanceId && insts.some(i => i.id === opts.instanceId) ? insts.filter(i => i.id === opts.instanceId) : insts;
      if (ch.length > 1 || opts.instanceId && ch.length) for (const i of ch) list(name, fs, {...base, instanceId: i.id}); else list(name, fs, base);
    }
    return rows;
  }
  function remap(binding, maps = {}, crossProject = false) {
    if (!binding) return null;
    const b = {...binding}, ch = (k, m) => { if (!b[k]) return false; const v = m instanceof Map ? m.get(b[k]) : m?.[b[k]]; if (v == null) return false; b[k] = v; return true; };
    const d = ch("docId", maps.docIds), i = ch("itemId", maps.itemIds), s = ch("signalId", maps.signalIds); ch("instanceId", maps.instanceIds); ch("parameterId", maps.parameterIds);
    if (crossProject && !(prefix(b) === "item" ? i : prefix(b) === "sheet" ? d : prefix(b) === "signal" ? s : false)) b.detached = true;
    return b;
  }
  function rebaseTarget(target, from, to, moved, instances, {fallback = false, richText = false, docKey = "docId", itemKey = "itemId"} = {}) {
    if (!target || target.detached && !richText) return null;
    const docId = target[docKey], itemId = target[itemKey], id = target.instanceId, local = docId === from && (!richText || itemId) && moved.has(itemId);
    const next = id ? (fallback ? instances?.forTarget?.(id, docId, itemId) ?? instances?.get?.(id) : instances.forTarget ? instances.forTarget(id, docId, itemId) : instances.get(id)) : undefined;
    const shifted = (fallback ? !!next : next !== undefined) && next !== id;
    return local || shifted ? {...(local ? {[docKey]: to} : {}), ...(shifted ? {instanceId: next} : {})} : null;
  }
  const altium = text => { const m = typeof text === "string" && /^\s*=(Title|CurrentDate|Revision|ProjectName)\s*$/i.exec(text);
    return m ? ({title: "sheet.Title", currentdate: "sheet.CurrentDate", revision: "project.Revision", projectname: "project.Name"})[lower(m[1])] : null; };
  return Object.freeze({parse, resolve, complete, completeForOwner, ownerFields, dotTrigger, scanInlineRefs, resolveInlineText, namesOf, shownNames, shownIndex, remap, rebaseTarget, key, altium, formatSignal, partType});
})();
