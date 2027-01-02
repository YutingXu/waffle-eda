"use strict";
// Single-pass copy-on-write Format 2 quantizer (equivalent to asRead(live, reopen(fromEditor(live)))).
globalThis.WaffleFormat2Quantize = (() => {
  const G = globalThis, F = G.WaffleFormat2, V = G.WaffleFormat2Values, U = G.WaffleFormat2Units;
  const ABSENT = Symbol("absent");
  const MODEL_3D_OMIT = new Set(["model3d"]);
  const INFINITE_OMIT = new Set(["infinite"]);

  const isComposite = v => v !== null && typeof v === "object";
  function asRead(live, read) {
    const lc = isComposite(live), rc = isComposite(read);
    if (!lc || !rc) return !lc && !rc && typeof live === typeof read ? read : live;
    if (Array.isArray(live) || Array.isArray(read)) {
      if (!Array.isArray(live) || !Array.isArray(read)) return live;
      const n = live.length;
      if (n === read.length) {
        let nums = true;
        for (let i = 0; i < n; i++) if (typeof live[i] !== "number" || typeof read[i] !== "number") { nums = false; break; }
        if (nums) return read;
      }
      const out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = asRead(live[i], read[i]);
      return out;
    }
    const out = {}, rKeys = Object.keys(read), lKeys = Object.keys(live);
    for (let i = 0; i < rKeys.length; i++) {
      const k = rKeys[i];
      if (Object.hasOwn(live, k)) out[k] = asRead(live[k], read[k]);
      else if (k === "nativeId" || k === "nativeIdOwner" || k === "copperBasis") out[k] = read[k];
    }
    for (let i = 0; i < lKeys.length; i++) {
      const k = lKeys[i];
      if (!Object.hasOwn(out, k)) out[k] = live[k];
    }
    return out;
  }

  function cowMap(list, fn, orig = list) {
    let out = list;
    for (let i = 0; i < list.length; i++) {
      const v = fn(list[i], i);
      if (!Object.is(v, list[i])) {
        if (out === orig) out = list.slice();
        out[i] = v;
      }
    }
    return out;
  }

  function setProp(obj, k, v) {
    if (k === "__proto__") Object.defineProperty(obj, k, {value: v, writable: true, enumerable: true, configurable: true});
    else obj[k] = v;
  }

  function stripUndefined(v) {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return cowMap(v, stripUndefined);
    const keys = Object.keys(v);
    let out = null;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i], val = v[k];
      if (val === undefined) {
        if (!out) { out = {}; for (let j = 0; j < i; j++) setProp(out, keys[j], v[keys[j]]); }
        continue;
      }
      const q = stripUndefined(val);
      if (!out && q !== val) { out = {}; for (let j = 0; j < i; j++) setProp(out, keys[j], v[keys[j]]); }
      if (out) setProp(out, k, q);
    }
    return out || v;
  }

  function quantizeMasked(src, shallow, run) {
    const keys = Object.keys(shallow);
    if (!keys.length) return run(src);
    const input = {};
    for (const k of Object.keys(src)) {
      if (Object.hasOwn(shallow, k)) { if (shallow[k] !== ABSENT) setProp(input, k, shallow[k]); }
      else setProp(input, k, src[k]);
    }
    for (const k of keys) if (!Object.hasOwn(src, k) && shallow[k] !== ABSENT) setProp(input, k, shallow[k]);
    const q = run(input);
    if (q === input) return src;
    for (const k of keys) {
      if (shallow[k] === ABSENT) { if (Object.hasOwn(src, k)) setProp(q, k, src[k]); }
      else if (q[k] === shallow[k]) setProp(q, k, src[k]);
    }
    return q;
  }

  const stripPourSignatures = (doc, A) => A.hasLivePourCache(doc.pcbDrawing) ? {...doc, pcbDrawing: A.stripPourCache(doc.pcbDrawing)} : doc;

  function syncRegionShape(q, before, A) {
    if (!before?.regionShape || q.points === before.points && q.regionShape?.cutouts === before.regionShape?.cutouts) return q;
    const rs = A.refreshShapeSig(before.regionShape, q.regionShape, before.points, q.points, false);
    return rs !== q.regionShape ? A.cowSet(q, before, "regionShape", rs) : q;
  }

  function clearSourceFillLinks(doc, orig, A) {
    if (doc.pcbDrawing?.sourceFill !== true || !Array.isArray(doc.pcbDrawing.pours)) return doc;
    const pours = cowMap(doc.pcbDrawing.pours, r => Array.isArray(r?.links) && r.links.length ? {...r, links: []} : r);
    return pours === doc.pcbDrawing.pours ? doc : A.cowSet(doc, orig, "pcbDrawing", A.cowSet(doc.pcbDrawing, orig.pcbDrawing, "pours", pours));
  }

  function quantizeAttribution(src, repair, A, nested = false) {
    if (!A.object(src)) return src;
    let out = src;
    for (const k of A.ATTRIBUTION_TEXT) if (typeof src[k] === "string") { const r = repair(src[k]); if (r !== src[k]) out = A.cowSet(out, src, k, r); }
    for (const k of A.ATTRIBUTION_URLS) if (typeof src[k] === "string" && A.ATTRIBUTION_URL.test(src[k])) { const r = repair(src[k]); if (r !== src[k]) out = A.cowSet(out, src, k, r); }
    if (nested && A.object(src.attribution)) { const r = quantizeAttribution(src.attribution, repair, A, false); if (r !== src.attribution) out = A.cowSet(out, src, "attribution", r); }
    return out;
  }

  function quantizeModelFile(q, src, ctx, path, report, depth = 0) {
    if (typeof src.file === "string") { const f = ctx.opts.repair(ctx.A.modelFile(src.file)); return f !== q.file ? ctx.A.cowSet(q, src, "file", f) : q; }
    if (src.file === undefined) return q;
    path.push("file");
    const f = V.quantize(src.file, "file", path, report, ctx.opts.coerce, true, false, false, 0, depth + 1, false);
    path.pop();
    return Object.is(f, q.file) ? q : ctx.A.cowSet(q, src, "file", f);
  }

  function quantizeModelLink(v, ctx, path, depth) {
    if (!ctx.A.object(v)) return v;
    if (v.model) ctx.A.modelRef(v.model);
    const q = V.quantize(v, "", path, undefined, ctx.opts.modelLink, true, false, true, 0, depth, false);
    return quantizeModelFile(q, v, ctx, path, undefined, depth);
  }

  function syncSpellings(qObj, origObj, fileSpellings, A) {
    if (Object.hasOwn(origObj, "layerSpellings")) {
      const merged = fileSpellings ? asRead(origObj.layerSpellings, fileSpellings) : origObj.layerSpellings;
      return merged !== qObj.layerSpellings ? A.cowSet(qObj, origObj, "layerSpellings", merged) : qObj;
    }
    if (!Object.hasOwn(qObj, "layerSpellings")) return qObj;
    const out = qObj === origObj ? {...origObj} : qObj;
    delete out.layerSpellings;
    return out;
  }

  function restoreSubLists(qObj, srcObj, results, A) {
    for (const {keys, qList, origList} of results) {
      if (keys.length === 1) {
        if (qObj[keys[0]] !== qList) qObj = A.cowSet(qObj, srcObj, keys[0], qList);
      } else {
        const k0 = keys[0], curP = qObj[k0];
        if (curP === srcObj[k0] && qList === origList) continue;
        const nextP = A.cowSet(curP, srcObj[k0], keys[1], qList);
        if (nextP !== qObj[k0]) qObj = A.cowSet(qObj, srcObj, k0, nextP);
      }
    }
    return qObj;
  }

  function quantizeMemberList(list, keys, kind, terminalIdentity, owner, allocate, ctx, path) {
    const {A, opts, state, flag, bindExact} = ctx, dupes = new Map();
    return cowMap(list, item => {
      let id;
      if (terminalIdentity) {
        id = allocate(A.ownedTerminalId(item, owner));
        F.recordIdentity({kind, id});
      }
      if (kind === "modelAlias" && item.model) A.modelRef(item.model);
      const authored = typeof item.id === "string" && item.id ? item.id : null, exact = !authored ? [] : null;
      const report = authored ? bindExact(owner, authored, kind) : (p, quantity, unit, native, number, physical) => exact.push({path: p, quantity, unit, native, number, physical});
      const prevNative = flag.needsNativeCertify;
      flag.needsNativeCertify = false;
      let q = V.quantize(item, "", path, report, kind === "modelAlias" ? opts.modelLink : terminalIdentity ? opts.terminal : opts.coerce);
      if (kind === "modelAlias") q = quantizeModelFile(q, item, ctx, path, report);
      const itemCoerced = flag.needsNativeCertify;
      flag.needsNativeCertify = prevNative || itemCoerced;
      if (exact?.length) {
        const src = kind === "modelAlias" ? A.fields(item, A.MODEL_OMIT) : terminalIdentity ? A.fields(item, A.terminalProjection) : item;
        if (kind === "modelAlias") {
          if (item.model) src.model = A.modelRef(item.model);
          if (typeof src.file === "string") src.file = A.modelFile(src.file);
        }
        A.emitMemberExact(state, owner, kind, keys, item, V.encode(itemCoerced ? A.clone(src) : src), exact, dupes);
      }
      q = syncRegionShape(q, item, A);
      if (terminalIdentity && (q.nativeId !== id || q.nativeIdOwner !== owner)) {
        q = A.cowSet(q, item, "nativeId", id);
        q.nativeIdOwner = owner;
      }
      return q;
    });
  }

  function quantizeSubMembers(src, defs, owner, allocate, ctx, path, shallow) {
    const results = [];
    for (const {keys, kind, terminalIdentity} of defs) {
      const parent = ctx.A.parentAt(src, keys), field = keys.at(-1);
      if (!Array.isArray(parent?.[field]) || !parent[field].length) continue;
      results.push({keys, qList: quantizeMemberList(parent[field], keys, kind, !!terminalIdentity, owner, allocate, ctx, path), origList: parent[field]});
      if (keys.length === 1) shallow[field] = [];
      else shallow[keys[0]] = {...(shallow[keys[0]] || src[keys[0]]), [field]: []};
    }
    return results;
  }

  function quantizeTableDocument(doc, name, allocate, blobs, ctx) {
    const {A, state} = ctx;
    const file = A.createDocument(doc, {state, blobs, allocate}), back = A.document(file, {name, nativeAssets: true});
    const live = doc.items.slice(), backItems = back.items;
    let itemsMap = null;
    back.items = null;
    for (let i = 0; i < live.length; i++) {
      const item = live[i];
      let backItem = !itemsMap && backItems[i]?.id === item.id ? backItems[i] : undefined;
      if (backItem === undefined) {
        if (!itemsMap) { itemsMap = new Map(); for (let j = i; j < backItems.length; j++) if (backItems[j]) itemsMap.set(backItems[j].id, backItems[j]); }
        backItem = itemsMap.get(item.id);
        itemsMap.delete(item.id);
      } else backItems[i] = null;
      live[i] = asRead(item, backItem);
    }
    const q = asRead({...doc, items: null}, back);
    q.items = live;
    return {doc: clearSourceFillLinks(stripPourSignatures(q, A), doc, A), memberName: name, hasTable: true, unverified: new Set(G.WaffleCopper.unverified(doc.pcbDrawing)), fileSpellings: back.layerSpellings, settingsSawUndefined: false, settingsNeedsNative: true, nativeItems: null, undefinedIndices: null};
  }

  function quantizeDocument(doc, name, allocate, blobs, ctx) {
    const {A, opts, state, flag, resetFlag, bindExact, hasSurr} = ctx, {Layers, cowSet} = A;
    if (!Object.hasOwn(F.documentSuffix, doc.kind) || typeof doc.id !== "string" || !doc.id || !Array.isArray(doc.items)) A.fail("Invalid editor document.");
    if (doc.rules != null) A.fail("Board rules belong to the project rule book. Re-import this design.");
    F.checkFileId(doc.kind, doc.id);
    if (doc.items.some(A.tableItem)) return quantizeTableDocument(doc, name, allocate, blobs, ctx);
    resetFlag();
    const board = doc.kind === "pcb", srcDoc = doc.layerSpellings ? Layers.settingsAsWritten(doc) : doc, shallow = {}, path = [];
    const subResults = quantizeSubMembers(srcDoc, A.subdocuments, doc.id, allocate, ctx, path, shallow);
    const hadCache = A.hasPourCache(srcDoc.pcbDrawing), liveCache = A.hasLivePourCache(srcDoc.pcbDrawing);
    if (hadCache) shallow.pcbDrawing = A.stripPourCache(shallow.pcbDrawing || srcDoc.pcbDrawing);
    let qDoc = quantizeMasked(srcDoc, shallow, s => V.quantize(s, "", path, bindExact(doc.id, doc.id, "documentSettings"), doc.kind === "schematic" ? opts.schSettings : opts.docSettings));
    if (hadCache && !liveCache && qDoc.pcbDrawing && qDoc.pcbDrawing !== srcDoc.pcbDrawing) {
      for (const k of A.POUR_CACHE_KEYS) if (Object.hasOwn(srcDoc.pcbDrawing, k)) qDoc.pcbDrawing[k] = srcDoc.pcbDrawing[k];
    }
    if (srcDoc.boardShape && (qDoc.outline !== srcDoc.outline || qDoc.boardShape?.cutouts !== srcDoc.boardShape?.cutouts)) {
      const bs = A.refreshShapeSig(srcDoc.boardShape, qDoc.boardShape, srcDoc.outline, qDoc.outline, false);
      if (bs !== qDoc.boardShape) qDoc = cowSet(qDoc, srcDoc, "boardShape", bs);
    }
    if (doc.kind === "schematic" && A.object(srcDoc.sheet)) {
      const sSrc = srcDoc.sheet.infinite === false ? A.fields(srcDoc.sheet, INFINITE_OMIT) : srcDoc.sheet;
      const qSheet = Object.keys(sSrc).length ? V.quantize(sSrc, "", path, undefined, opts.strict) : sSrc;
      const finalSheet = qSheet === sSrc ? srcDoc.sheet : (srcDoc.sheet.infinite === false ? {...qSheet, infinite: false} : qSheet);
      if (finalSheet !== qDoc.sheet) qDoc = cowSet(qDoc, srcDoc, "sheet", finalSheet);
    }
    qDoc = stripPourSignatures(restoreSubLists(qDoc, srcDoc, subResults, A), A);
    if (typeof doc.name === "string" && qDoc.name !== name) qDoc = cowSet(qDoc, srcDoc, "name", name);
    const settingsSawUndefined = flag.sawUndefined, settingsNeedsNative = flag.needsNativeCertify;
    const unverified = new Set(G.WaffleCopper.unverified(doc.pcbDrawing)), spellings = {};
    let nativeItems = null, undefinedIndices = null;
    const qItems = cowMap(doc.items, (orig, idx) => {
      if (!orig || typeof orig.id !== "string" || !orig.id || !A.ITEM_KINDS.has(orig.kind)) A.fail("Invalid editor item identity.");
      if (hasSurr(orig.id)) F.recordIdentity({kind: orig.kind, id: orig.id});
      const item = doc.layerSpellings ? Layers.itemAsWritten(doc, orig) : orig;
      const special = A.SPECIAL_ITEM_KINDS.has(item.kind) || (item.kind === "part" && A.hasModelPayload(item.model3d)) || (item.kind === "polygon" && unverified.has(item.id)) || Object.hasOwn(item, "at");
      if (special) {
        const row = A.itemRecord(item, doc.id, undefined, state, undefined, blobs);
        if (row.kind === "polygon" && unverified.has(row.id)) delete row.copperBasis;
        const proj = A.itemProjection(F.written(row), {nativeAssets: true});
        const readProj = board ? Layers.read(proj, orig.id, spellings) : proj;
        (nativeItems ||= new Map()).set(idx, readProj);
        return asRead(orig, readProj);
      }
      const hasPoint = Number.isFinite(item.x) && Number.isFinite(item.y), onResidual = bindExact(doc.id, item.id, item.kind);
      resetFlag();
      let q = syncRegionShape(V.quantize(item, "", path, onResidual, hasPoint ? opts.placed : opts.item), item, A);
      if (flag.needsNativeCertify) (nativeItems ||= new Map()).set(idx, null);
      else if (flag.sawUndefined) (undefinedIndices ||= new Set()).add(idx);
      if (hasPoint) {
        const qx = V.quantizePointLength(item.x, 0, onResidual), qy = V.quantizePointLength(item.y, 1, onResidual);
        if (!Object.is(qx, q.x) || !Object.is(qy, q.y)) { q = cowSet(q, item, "x", qx); q.y = qy; }
      }
      return board ? Layers.read(q, orig.id, spellings) : q;
    });
    let fileSpellings;
    if (board) {
      const probe = {...qDoc};
      delete probe.layerSpellings;
      Layers.readSettings(probe);
      Layers.keep(probe, spellings);
      for (const f of Layers.SETTINGS) if (probe[f] !== qDoc[f]) qDoc = cowSet(qDoc, doc, f, probe[f]);
      qDoc = syncSpellings(qDoc, doc, fileSpellings = probe.layerSpellings, A);
    }
    if (qItems !== qDoc.items) qDoc = cowSet(qDoc, doc, "items", qItems);
    return {doc: clearSourceFillLinks(qDoc, doc, A), memberName: name, hasTable: false, unverified, fileSpellings, settingsSawUndefined, settingsNeedsNative, nativeItems, undefinedIndices};
  }

  function quantizeFootprints(list, ctx, path) {
    const {A, opts} = ctx, {cowSet} = A;
    return cowMap(list, (fp, i) => {
      path.push("footprints", i);
      let qfp;
      if (!A.object(fp)) qfp = V.quantizeChild(fp, path, opts.coerce, 2);
      else {
        const fpShallow = {};
        if (fp.model3d) fpShallow.model3d = ABSENT;
        if (Array.isArray(fp.bodyModels)) fpShallow.bodyModels = ABSENT;
        qfp = quantizeMasked(fp, fpShallow, s => V.quantizeChild(s, path, opts.coerce, 2));
        if (fp.model3d) { const m = quantizeModelLink(fp.model3d, ctx, path, 3); if (m !== qfp.model3d) qfp = cowSet(qfp, fp, "model3d", m); }
        if (Array.isArray(fp.bodyModels)) { const bms = cowMap(fp.bodyModels, bm => quantizeModelLink(bm, ctx, path, 4)); if (bms !== qfp.bodyModels) qfp = cowSet(qfp, fp, "bodyModels", bms); }
        if (Array.isArray(fp.shapes) && Array.isArray(qfp.shapes)) {
          const shapes = cowMap(qfp.shapes, (as, j) => syncRegionShape(as, fp.shapes[j], A), fp.shapes);
          if (shapes !== qfp.shapes) qfp = cowSet(qfp, fp, "shapes", shapes);
        }
      }
      path.length -= 2;
      return qfp;
    });
  }

  function quantizeLibrary(def, allocate, ctx) {
    const {A, opts, flag, resetFlag, hasSurr} = ctx, {Layers, cowSet} = A, id = def.id;
    if (typeof id !== "string" || !id) A.fail("The component definition needs an ID.");
    F.checkFileId("library", id);
    const qName = V.quantizeRaw(def.name, opts.repair, false, 0, "name", hasSurr);
    resetFlag();
    const srcDef = def.layerSpellings ? Layers.definitionAsWritten(def) : def, shallow = {}, path = [];
    const memResults = quantizeSubMembers(srcDef, A.libraryMembers, id, allocate, ctx, path, shallow);
    if (srcDef.model3d) shallow.model3d = ABSENT;
    if (srcDef.footprint?.model3d) shallow.footprint = A.fields(shallow.footprint || srcDef.footprint, MODEL_3D_OMIT);
    if (Array.isArray(srcDef.footprints)) shallow.footprints = ABSENT;
    let qDef = quantizeMasked(srcDef, shallow, s => V.quantize(s, "", path, undefined, opts.libSettings));
    if (qName !== qDef.name) qDef = cowSet(qDef, srcDef, "name", qName);
    if (A.object(def.source)) { const s = quantizeAttribution(def.source, opts.repair, A, true); if (s !== qDef.source) qDef = cowSet(qDef, srcDef, "source", s); }
    if (A.object(def.attribution)) { const a = quantizeAttribution(def.attribution, opts.repair, A, false); if (a !== qDef.attribution) qDef = cowSet(qDef, srcDef, "attribution", a); }
    if (srcDef.model3d) { const m = quantizeModelLink(srcDef.model3d, ctx, path, 1); if (m !== qDef.model3d) qDef = cowSet(qDef, srcDef, "model3d", m); }
    if (srcDef.footprint?.model3d) {
      const m = quantizeModelLink(srcDef.footprint.model3d, ctx, path, 2);
      if (m !== qDef.footprint.model3d) qDef = cowSet(qDef, srcDef, "footprint", cowSet(qDef.footprint, srcDef.footprint, "model3d", m));
    }
    if (Array.isArray(srcDef.footprints)) { const fps = quantizeFootprints(srcDef.footprints, ctx, path); if (fps !== qDef.footprints) qDef = cowSet(qDef, srcDef, "footprints", fps); }
    const {def: readDef, layerSpellings: fileSpellings} = Layers.readDefinitionCopy(restoreSubLists(qDef, srcDef, memResults, A));
    return {def: syncSpellings(readDef, def, fileSpellings, A), fileSpellings, sawUndefined: flag.sawUndefined, needsNativeCertify: flag.needsNativeCertify};
  }

  function stripCertifyItem(x, dropBasis, A) {
    let dirty = dropBasis && x.copperBasis !== undefined;
    if (!dirty) for (let j = 0; j < A.CERTIFY_ITEM_KEYS.length; j++) if (Object.hasOwn(x, A.CERTIFY_ITEM_KEYS[j])) { dirty = true; break; }
    return dirty ? A.fields(x, dropBasis ? A.CERTIFY_UNV_OMIT : A.CERTIFY_ITEM_OMIT) : x;
  }

  function projectBoardForCertify(r, origDoc, checkCustom, blobs, silent, A) {
    if (r.settingsNeedsNative) return silent(st => A.document(A.createDocument(origDoc, {state: st, blobs}), {name: r.memberName}));
    const {Layers, validOrder, ordered, initialOrder} = A, d = r.doc, srcItems = d.items, n = srcItems.length, unv = r.unverified;
    let raw = A.fields(d, A.DOC_SETTINGS_SKIP);
    if (r.settingsSawUndefined) raw = stripUndefined(raw);
    let anyOrder = false, allOrder = true;
    for (let i = 0; i < n; i++) {
      if (validOrder(srcItems[i].order)) anyOrder = true;
      else allOrder = false;
    }
    let items = cowMap(srcItems, (x, i) => {
      if (r.nativeItems?.has(i)) {
        let nat = r.nativeItems.get(i);
        if (nat === null) {
          nat = silent(st => {
            const src = origDoc.layerSpellings ? Layers.itemAsWritten(origDoc, origDoc.items[i]) : origDoc.items[i];
            const row = A.itemRecord(src, origDoc.id, undefined, st, undefined, blobs);
            if (row.kind === "polygon" && unv.has(row.id)) delete row.copperBasis;
            const proj = A.itemProjection(F.written(row), {nativeAssets: true});
            return origDoc.kind === "pcb" ? Layers.read(proj, src.id, {}) : proj;
          });
        }
        return nat;
      }
      if (r.undefinedIndices?.has(i)) x = stripUndefined(x);
      return stripCertifyItem(x, !!(unv?.size && x.kind === "polygon" && unv.has(x.id)), A);
    });
    if (anyOrder) {
      const ord = allOrder ? null : initialOrder(n);
      let sorted = true, prevOrd = "", prevId = "";
      for (let i = 0; i < n; i++) {
        const curOrd = validOrder(srcItems[i].order) ? srcItems[i].order : ord[i], curId = srcItems[i].id;
        if (i && (F.compare(prevOrd, curOrd) > 0 || prevOrd === curOrd && F.compare(prevId, curId) > 0)) { sorted = false; break; }
        prevOrd = curOrd; prevId = curId;
      }
      if (!sorted) {
        const wrapped = new Array(n);
        for (let i = 0; i < n; i++) wrapped[i] = {id: srcItems[i].id, order: validOrder(srcItems[i].order) ? srcItems[i].order : ord[i], value: items[i]};
        wrapped.sort(ordered);
        items = wrapped.map(w => w.value);
      }
    }
    const out = {...A.documentDefaults(d.kind), ...raw, id: d.id, kind: d.kind, name: r.memberName, items};
    if (r.fileSpellings) out.layerSpellings = r.fileSpellings;
    if (checkCustom && out.pcbDrawing) {
      const dr = {...out.pcbDrawing};
      if (Array.isArray(dr.pours)) dr.pours = dr.pours.map(p => Array.isArray(p?.links) && p.links.length ? {...p} : p);
      out.pcbDrawing = dr;
    }
    return out;
  }

  function quantizeCertify(current, native, docRes, libRes, origDocs, blobs, A) {
    if (!A.hasCertifyWork(current)) return;
    const {cowSet} = A, docIdx = new Map(docRes.map((r, i) => [r.doc.id, i]));
    const silent = fn => {
      const r0 = F.textRepairs();
      try { return fn({payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: false, valuesOnly: true}); }
      finally { F.commitTextRepairs(r0 - F.textRepairs()); }
    };
    native.library = libRes.map(r => {
      if (r.needsNativeCertify) return silent(st => A.library(A.createLibrary(r.fileSpellings ? {...r.def, layerSpellings: r.fileSpellings} : r.def, {state: st, blobs})));
      let d = r.sawUndefined ? stripUndefined(r.def) : r.def;
      if (d.layerSpellings !== r.fileSpellings) { d = {...d}; if (r.fileSpellings) d.layerSpellings = r.fileSpellings; else delete d.layerSpellings; }
      return d;
    });
    const viewOf = (idx, checkCustom = false) => projectBoardForCertify(docRes[idx], origDocs[idx], checkCustom, blobs, silent, A);
    for (let i = 0; i < docRes.length; i++) if (docRes[i].doc.kind === "schematic") native.documents.push(viewOf(i));
    A.runCertify(current, native, id => viewOf(docIdx.get(id), !!current.verifyCustom?.has(id)),
      boards => docRes.filter(r => r.doc.kind !== "schematic" && !boards.has(r.doc.id)).map(r => viewOf(docIdx.get(r.doc.id))),
      (docId, board, bases) => {
        const idx = docIdx.get(docId);
        if (!bases) {
          if (board.pcbDrawing?.sourceFill === true && docRes[idx].doc.pcbDrawing) {
            docRes[idx].doc = clearSourceFillLinks(cowSet(docRes[idx].doc, origDocs[idx], "pcbDrawing", {...docRes[idx].doc.pcbDrawing, sourceFill: true}), origDocs[idx], A);
          }
          return;
        }
        if (!bases.size) return;
        const items = cowMap(docRes[idx].doc.items, (x, j) => {
          const basis = x.kind === "polygon" ? bases.get(x.id) : undefined;
          return basis ? cowSet(x, origDocs[idx].items[j], "copperBasis", basis) : x;
        }, origDocs[idx].items);
        if (items !== docRes[idx].doc.items) docRes[idx].doc = cowSet(docRes[idx].doc, origDocs[idx], "items", items);
      },
      (docId, board, stamp, artwork) => {
        const idx = docIdx.get(docId), orig = origDocs[idx];
        let d = docRes[idx].doc;
        if (typeof orig.sourcePourSignature === "string" && d.sourcePourSignature !== stamp) d = cowSet(d, orig, "sourcePourSignature", stamp);
        if (typeof artwork === "string" && d.pcbDrawing && typeof orig.pcbDrawing?.importedPourSignature === "string" && d.pcbDrawing.importedPourSignature !== artwork) {
          d = cowSet(d, orig, "pcbDrawing", cowSet(d.pcbDrawing, orig.pcbDrawing, "importedPourSignature", artwork));
        }
        docRes[idx].doc = d;
      });
  }

  function quantize(project, grid, adopted, A) {
    A.assignMissingIds(project);
    const repairsBefore = F.textRepairs(), counter = {n: 0}, repair = v => F.repairText(v, counter), hasSurr = F.hasSurrogate;
    const flag = {sawUndefined: false, needsNativeCertify: false};
    const resetFlag = () => { flag.sawUndefined = false; flag.needsNativeCertify = false; };
    const mk = (coerce, skip) => ({repair, coerce, skip, hasSurr, flag});
    const opts = {
      repair, flag,
      item: mk(false, A.itemEnvelope), placed: mk(false, A.placedEnvelope),
      strict: mk(false, null), coerce: mk(true, null),
      terminal: mk(true, A.terminalProjection), modelLink: mk(true, A.MODEL_LINK_SKIP),
      docSettings: mk(true, A.DOC_SETTINGS_SKIP), schSettings: mk(true, A.SCH_SETTINGS_SKIP),
      libSettings: mk(true, A.DIRECT_LIB_OMIT)
    };
    try {
      const currentCopper = A.currentCertifiedPours(project, undefined, adopted);
      A.assignRuleIds(project);
      const state = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: true, valuesOnly: true, exact: U.exactWriter(grid)};
      let rOwner = "", rId = "", rKind = "";
      const exactReport = (p, quantity, unit, value, number, physicalKind) => {
        if (quantity && U.sweepRounding(Array.isArray(p) ? p.at(-1) : p.slice(p.lastIndexOf("/") + 1), quantity)) return;
        state.exact.add(rOwner, rId, rKind, p, number, physicalKind);
      };
      exactReport.numberOnly = true;
      const bindExact = (owner, id, kind) => (rOwner = owner, rId = id, rKind = kind, exactReport);
      const ctx = {A, opts, state, flag, resetFlag, bindExact, hasSurr};
      const origDocs = project.documents, docRes = new Array(origDocs.length);
      const origLibs = project.library, libRes = new Array(origLibs.length), blockRes = [];
      const {manifest: root} = A.assembleProject(project, {}, state, {
        onDocument: (doc, i, path, name, allocate) => (docRes[i] = quantizeDocument(doc, name, allocate, project.blobs, ctx)).hasTable,
        onLibrary: (def, i, path, allocate) => { libRes[i] = quantizeLibrary(def, allocate, ctx); },
        onBlock: (v, i, blockId) => { blockRes.push(A.block(A.createBlock(v, blockId, {state, blobs: project.blobs}))); }
      });
      const read = A.manifest(root).project;
      if (blockRes.length) read.layoutBlocks = blockRes;
      quantizeCertify(currentCopper, {...read, documents: [], library: []}, docRes, libRes, origDocs, project.blobs, A);
      F.commitTextRepairs(counter.n);
      project.documents = docRes.map(r => r.doc);
      project.library = libRes.map(r => r.def);
      for (const k of Object.keys(read)) if (k !== "documents" && k !== "library" && Object.hasOwn(project, k)) project[k] = asRead(project[k], read[k]);
      return state.exact.text();
    } catch (e) {
      F.commitTextRepairs(repairsBefore - F.textRepairs());
      throw e;
    }
  }

  return Object.freeze({quantize});
})();
