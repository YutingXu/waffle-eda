"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if(!globalThis.WaffleSchPatch && typeof require==="function")require("../import-export-altium/sch-patch.js");

// Plan against the exact original file. A Waffle project stores the source digest and
// record identities, so unknown Altium data need never be reconstructed from the editor.
globalThis.WaffleSourceCopy = (() => {
  const tickTolerance = 0.00000131; // Half an Altium coordinate tick, in millimetres, plus round-off.
  // Net identifier scope comes from the project manifest, outside the binary sheet or board.
  // The lock stamp says the source was read with its locks; the locks themselves are compared on every item,
  // and a copy whose locks were all removed reopens without the stamp. So for a copy without the objects that
  // sourceLayerVersion and sourceRecordVersion (pcb-import.js) or sourceSheetVersion 2 (sch-import.js) were set for.
  const editorFields = new Set(["id", "name", "grid", "notes", "netScope", "sourceName", "sourceProject", "sourceSha256", "schRestored", "sourcePourSignature", "layerSpellings",
    "items", "rules", "appliedSourceRuleRecords", "ruleCheckSelection", "sourceRuleChecks", "sourceLockVersion", "sourceLayerVersion", "sourceRecordVersion", "sourceSheetVersion"]);
  // Copper certification records Waffle's current fill inputs. The source geometry and
  // every editable polygon field remain independently checked against the original.
  const itemFields = new Set(["id", "link", "def", "sourceRecord", "schSource", "copperBasis"]);
  const definitionFields = new Set(["id", "mirrorOf", "mirrorSig", "modelTurned", "turnedOver", "state", "layerSpellings"]);

  function equal(a, b, tolerance=0) {
    if (a===b) return true;
    if (typeof a==="number" && typeof b==="number") return Math.abs(a-b)<=tolerance || a===Waffle.projectNumber(b) || b===Waffle.projectNumber(a);
    if (!a || !b || typeof a!=="object" || typeof b!=="object" || Array.isArray(a)!==Array.isArray(b)) return false;
    if (a.kind === "arc" && b.kind === "arc" && a.ccw !== b.ccw) { const ccw = x => x.ccw ? x : {...x, start: x.end, end: x.start, ccw: true}; return equal(ccw(a), ccw(b), tolerance); }
    // Project geometry is the circular primitive. A saved projection and a regenerated
    // projection can use different chord counts or differ by a native coordinate tick.
    const arcs=a.arc?.kind==="arc" && b.arc?.kind==="arc" && Waffle.pathArc(a) && Waffle.pathArc(b);
    const regions=a.regionShape?.contour && b.regionShape?.contour &&
      globalThis.WaffleBoardShape?.regionOf?.(a) && globalThis.WaffleBoardShape?.regionOf?.(b);
    const regionObj=Array.isArray(a.contour) && Array.isArray(b.contour) && Array.isArray(a.cutouts) && Array.isArray(b.cutouts);
    const rect=(a.kind==="path"||a.kind==="graphic") && a.kind===b.kind && a.closed && b.closed && a.fill && b.fill && !a.arc && !b.arc &&
      Array.isArray(a.points) && Array.isArray(b.points) && a.points.length===5 && b.points.length===5 &&
      equal(a.points[0],a.points[4],tolerance) && equal(b.points[0],b.points[4],tolerance);
    const sameRect=()=>[0,1,2,3].some(s=>[0,1,2,3].every(i=>equal(a.points[i],b.points[(i+s)%4],tolerance))||
      [0,1,2,3].every(i=>equal(a.points[i],b.points[(s-i+4)%4],tolerance)));
    const isArr=Array.isArray(a);
    const keys=isArr?Object.keys(a):Object.keys(a).filter(k=>a[k]!==undefined);
    const bCount=isArr?Object.keys(b).length:Object.keys(b).filter(k=>b[k]!==undefined).length;
    // An angle is periodic: a turned record is stored in [0, 360) whatever the editor's own spelling.
    const periodic=k=>typeof a[k]==="number" && typeof b[k]==="number" && (k==="angle" || k==="slotAngle" || a.kind==="arc" && (k==="start" || k==="end"));
    return keys.length===bCount && keys.every(k=>Object.hasOwn(b,k) && (isArr || b[k]!==undefined) && ((arcs || regions) && k==="points" || regionObj && k==="sig" || rect && k==="points" && sameRect() ||
      (periodic(k) ? Math.abs(((a[k]-b[k])%360+540)%360-180)<=Math.max(tolerance,1e-9) : equal(a[k],b[k],tolerance))));
  }
  function without(obj, omitted) {return Object.fromEntries(Object.entries(obj).filter(([key])=>!omitted.has(key)));}
  // Compare the editor's current values with the actual native projection of the
  // selected binary. Only unchanged projected values may use the source spelling.
  function identical(a,b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a).filter(k => a[k] !== undefined), keysB = Object.keys(b).filter(k => b[k] !== undefined);
    return keys.length === keysB.length && keys.every(key=>Object.hasOwn(b,key) && b[key]!==undefined && identical(a[key],b[key]));
  }
  function fromNative(original, stored, current) {
    if (stored === current) return original;
    if (original === undefined && identical(stored,current)) return undefined;
    if (stored == null || current == null || typeof stored !== "object" || typeof current !== "object" ||
        Array.isArray(stored) !== Array.isArray(current)) return current;
    if (Array.isArray(stored)) {
      if (!Array.isArray(original)) return current;
      // Rows with identities can be reordered independently of their source bytes.
      const byId = new Map(stored.flatMap((row,i)=>row?.id ? [[row.id,i]] : []));
      return current.map((row,i)=>{
        const n = row?.id ? byId.get(row.id) : i;
        return n === undefined || n >= stored.length ? row : fromNative(original[n],stored[n],row);
      });
    }
    const result = {...original};
    for (const key of Object.keys(stored)) if (!Object.hasOwn(current,key)) delete result[key];
    for (const key of Object.keys(current)) {
      const value = Object.hasOwn(stored,key) ? fromNative(original?.[key],stored[key],current[key]) : current[key];
      if (value === undefined) delete result[key];
      else if (key === "__proto__") Object.defineProperty(result,key,{value,writable:true,configurable:true,enumerable:true});
      else result[key] = value;
    }
    return result;
  }

  // A fresh conversion's row matches the import's exact value: its row, or its block's value. The block also decides where
  // the row is only the rounding error of a sweep on the grid, which the first save of an earlier build stored.
  function sameProofs(rows, retained, owners, exactValues) {
    const M = globalThis.WaffleFormat2Model, U = globalThis.WaffleFormat2Units, same = (a,b) => BigInt(a.numerator)*BigInt(b.denominator) === BigInt(b.numerator)*BigInt(a.denominator);
    const block = exactValues && U.exactReader(exactValues);
    let item, values;
    const key = row => JSON.stringify([row.owner,row.id,row.recordKind,row.property]);
    const proofs = new Map();
    for (const row of retained || []) {
      if (!owners.has(row.owner)) continue;
      const k = key(row);
      proofs.set(k,proofs.has(k) ? null : row);
    }
    return rows.every(row=>{
      if (!owners.has(row.owner)) return true;
      const proof = proofs.get(key(row)), exact = M.restoreResidual({...row,value:row.nativeValue},proof);
      if (exact && same(row,proof)) return true;
      if (block && (proof === undefined || exact && U.sweepRounding(proof.property.split("/").at(-1),proof))) {
        if (item?.owner !== row.owner || item.id !== row.id) { item = row; values = block.item(row.owner,row.id); }
        const held = values?.get(row.property);
        if (held) return held.recordKind === row.recordKind && held.unit === row.unit && held.nativeValue === row.nativeValue &&
          same({numerator:BigInt(row.nativeValue)*BigInt(row.denominator)+BigInt(row.numerator),denominator:row.denominator},held);
      }
      return false;
    });
  }

  const firstById = list => { const m = new Map(); for (const d of list) if (!m.has(d.id)) m.set(d.id, d); return m; };
  function origDefIndex(libraryIds, libraryById, baseDefs, orderedLibraryIds, kind) {
    const baseOrder = [...baseDefs.keys()], posMatch = orderedLibraryIds.length === baseOrder.length ? new Map(baseOrder.map((k, i) => [k, orderedLibraryIds[i]])) : null;
    const candidates = orderedLibraryIds.filter(lid => { const x = libraryById.get(lid); return x && !x.mirrorOf; });
    return (item, d, claimed = null) => {
      if (!d) return item.def;
      const free = lid => !claimed?.has(lid);
      if (libraryIds.has(item.def) && free(item.def)) return item.def;
      const pos = posMatch?.get(item.def), px = pos && libraryIds.has(pos) && free(pos) ? libraryById.get(pos) : null;
      if (px && !px.mirrorOf && px.name === d.name && px.footprintName === d.footprintName) return pos;
      const sameName = candidates.filter(lid => free(lid) && libraryById.get(lid).name === d.name && libraryById.get(lid).footprintName === d.footprintName);
      return (sameName.length > 1 && sameName.find(lid => { const x = libraryById.get(lid); return equal(geometry(d, kind, x), geometry(x, kind, d), tickTolerance * 2); })) || sameName[0] || item.def;
    };
  }
  function synthesizedPlaneOwners(original) { const s = new Set((original?.pcbDrawing?.pours || []).filter(r => r.polygon != null && r.source === "altium").map(r => r.polygon)); return new Set((original?.items || []).filter(i => i.kind === "polygon" && i.powerPlane && !s.has(i.id)).map(i => i.id)); }
  function resolveNativeModels(saved, current, models) {
    const entries = new Map((current.bodyModels || []).map(a => [a.id, a]));
    for (const asset of saved.bodyModels || []) {
      const loaded = entries.get(asset.id), raw = models.get(asset.model?.sha256), text = typeof loaded?.stepText === "string";
      if (!raw || !text && !loaded?.zlib) continue;
      const bytes = text ? null : globalThis.WaffleZip.stepBytes(loaded);
      if (text ? loaded.stepText !== new TextDecoder().decode(raw) : bytes.length !== raw.length || bytes.some((v, i) => v !== raw[i])) throw Error("The bodyModels field changed. Its STEP bytes differ from the selected original.");
      if (text) asset.stepText = loaded.stepText; else asset.zlib = loaded.zlib;
    }
    return saved;
  }
  const footprintPadNet = (pinNets, p) => pinNets && p?.number != null && p.number !== ""
    ? (Object.hasOwn(pinNets, p.number) ? pinNets[p.number] || "" : p.kind === "via" ? p.net || "" : "") : (p?.net || "");
  function checkExactResiduals(M, separated, native, scope, owners, group, targetId, hasLegacyRows) {
    const bad = () => { throw Error("The retained precision does not match the selected Altium source. No copy was written."); };
    const badScope = () => scope.version !== 1 || !scope.scopeId || !scope.documents?.includes(targetId);
    if (hasLegacyRows) { const has = native.residuals.some(r => owners.has(r.owner)); if (has && (badScope() || !sameProofs(native.residuals, scope.rows, owners, group.exactValues))) bad(); return has; }
    const freshText = M.quantize(separated, globalThis.WaffleAltiumRecords?.TICK_GRID); if (!freshText) return false;
    const U = globalThis.WaffleFormat2Units, fresh = U.exactReader(freshText), has = [...fresh.items.keys()].some(o => owners.has(o));
    if (!has || !scope) return has; if (badScope() || !group.exactValues) bad(); if (freshText === group.exactValues) return true;
    const saved = U.exactReader(group.exactValues), eq = (a, b) => BigInt(a.numerator) * BigInt(b.denominator) === BigInt(b.numerator) * BigInt(a.denominator);
    for (const [owner, idMap] of fresh.items) if (owners.has(owner)) for (const id of idMap.keys()) {
      const fv = fresh.item(owner, id), sv = saved.item(owner, id); if (!fv || !sv) bad();
      for (const [prop, fh] of fv) { const sh = sv.get(prop); if (!fh || !sh || sh.recordKind !== fh.recordKind || sh.unit !== fh.unit || sh.nativeValue !== fh.nativeValue || !eq(fh, sh)) bad(); }
    }
    return true;
  }
  function nativeSourceProjection(base, target, library, digest, groups, repoured, blockers=null) {
    const sources = Array.isArray(groups) ? groups : [groups];
    const candidates = sources.filter(group=>
      group?.files?.some(file=>file.sha256 === digest && file.documents?.includes(target.id)));
    if (!candidates.length) return {doc:target,library};
    const review = !target.sourceSha256;
    if (candidates.length !== 1 || !review && target.sourceSha256 !== digest) throw Error("The original has no unique retained binding for this document.");
    const group = candidates[0], M = globalThis.WaffleFormat2Model, P = globalThis.WaffleTranslatorProvenance;
    const originals = group.files.filter(file=>file.sha256 === digest && file.documents?.includes(target.id));
    if (originals.length !== 1) throw Error("The original has no unique retained binding for this document.");
    const libraryIds = new Set(originals[0].library || []);
    if (!M || !P) throw Error("The native source-copy projection is unavailable.");
    const bindings = new Map(), missingBindings = new Map(), targetItems = new Map(target.items.map(item=>[item.id,item]));
    const explicit = sources.filter(g=>!g?.files && g?.fields?.some(field=>field.type === "document" &&
      field.id === target.id && field.values?.sourceSha256 === digest));
    for (const field of [group,...explicit].flatMap(g=>g.fields || [])) if (field.type === "item" && sourceKey(field.values)) {
      const key = sourceKey(field.values);
      const item = targetItems.get(field.id);
      if (!item) { missingBindings.set(key,field.id); continue; }
      const current = sourceKey(item);
      if (current && current !== key) throw Error("The Altium record binding changed. Recheck the original.");
      if (!current) targetItems.set(field.id,{...item,...(field.values.sourceRecord ?
        {sourceRecord:field.values.sourceRecord} : {schSource:field.values.schSource})});
      bindings.set(key,bindings.has(key) ? null : field.id);
    }
    target = {...target,items:target.items.map(item=>targetItems.get(item.id))};
    if (review && (target.items.length !== base.doc.items.length || target.items.some(sourceKey)))
      throw Error("This older import differs from the original. Link an unedited revision or reimport the original.");
    let alignedBase = base.doc;
    if (target.kind === "pcb") {
      const polygons = review ? target.items.map((item,i)=>({...item,sourceRecord:base.doc.items[i].sourceRecord})) : target.items;
      const alignedDoc = {...target,items:polygons};
      alignPolygons(base.doc,alignedDoc);
      alignedBase = alignMeanders(base.doc,alignedDoc);
    }
    const definitions = new Map(), claimedDefs = new Set(), flippedIds = new Set(), flippedKeys = new Set(), libraryById = firstById(library), targetBySourceKey = new Map();
    for (const x of target.items) { const k = sourceKey(x); if (k && !targetBySourceKey.has(k)) targetBySourceKey.set(k, x.id); }
    let origLookup;
    const origDefFor = item => {
      if (definitions.has(item.def)) return definitions.get(item.def);
      const lid = (origLookup ||= origDefIndex(libraryIds, libraryById, base.defs, originals[0].library || [], target.kind))(item, base.defs.get(item.def), claimedDefs);
      if (libraryIds.has(lid)) { definitions.set(item.def, lid); claimedDefs.add(lid); }
      return lid;
    };
    const recordBlocker = entry => { if (blockers) blockers.push(entry); else throw Error(entry.message); };
    const items = base.doc.items.flatMap((item,i)=>{
      // An unlinked import can only propose the existing all-fields, in-order review.
      // No matching decision is committed until the caller explicitly applies its receipt.
      const key = sourceKey(item), id = review ? target.items[i].id : (bindings.get(key) || targetBySourceKey.get(key)), after = targetItems.get(id);
      // Removed routing and removed footprints/schematic parts leave the projection; the adapter removes them.
      if (!after && !review && target.kind === "pcb" && /^(?:tracks6|arcs6|vias6|components6)\/data#\d+$/.test(item.sourceRecord || "") && item.sourcePour == null) return [];
      if (!after && !review && target.kind === "schematic" && item.kind === "part" && item.schSource?.role === "part") return [];
      if (!after && !review && item.kind === "part") { recordBlocker({kind:"restore-removal",original:item,restoreId:missingBindings.get(key),restoreDefId:origDefFor(item),message:footprintChange("removed",item)}); return []; }
      if (!after) { recordBlocker({kind:"restore-removal",original:item,restoreId:missingBindings.get(key),message:describe(item)+" was added or removed (no unique retained record). Removed "+item.kind+"s cannot be written to this Altium source format yet. Undo this change, or export as KiCad / Save as Waffle project."}); return []; }
      if (item.kind !== "part") return [{...item,id}];
      const afterDef = libraryById.get(after.def);
      const flipped = (after.layer === "Bottom") !== (item.layer === "Bottom");
      if (flipped) { flippedIds.add(id); if (item.sourceRecord) flippedKeys.add(item.sourceRecord); }
      const origId = flipped && afterDef?.mirrorOf && libraryIds.has(afterDef.mirrorOf) ? afterDef.mirrorOf : libraryIds.has(after.def) ? after.def : null;
      if (!origId || !libraryIds.has(origId))
        { recordBlocker({kind:"revert-item",original:item,after,restoreDefId:afterDef?.mirrorOf||origDefFor(item),message:"The source library binding for "+describe(after)+" changed. Restore its original component definition, or export as KiCad / Save as Waffle project."}); return []; }
      if (definitions.has(item.def) && definitions.get(item.def) !== origId)
        { recordBlocker({kind:"revert-item",original:item,after,restoreDefId:origDefFor(item),message:"The source library binding for "+describe(after)+" changed. Restore its original component definition, or export as KiCad / Save as Waffle project."}); return []; }
      definitions.set(item.def,origId);claimedDefs.add(origId);
      return [{...item,id,def:origId}];
    });
    if (blockers?.length) return {doc:target,library,blockers};
    if ([...definitions.values()].some(id=>!libraryIds.has(id))) throw Error("The source library binding changed. Restore the original component definition, or export as KiCad / Save as Waffle project.");
    const original = {...alignedBase,id:target.id,items};
    // A kind that an earlier import did not read can make two definitions of a saved one. assertDefinition compares each.
    const defs = [...new Map([...base.defs.values()].filter(def=>definitions.has(def.id)).map(def=>[definitions.get(def.id),{...def,id:definitions.get(def.id)}])).values()];
    const source = {...Waffle.project("Source",defs),documents:[original],signals:{signals:[],tags:[]}};
    const provenance = {version:1}, separated = P.separate(Waffle.clone(source),provenance);
    const scope = group.precision, hasLegacyRows = !!(scope && Array.isArray(scope.rows) && scope.rows.length);
    const native = M.fromEditor({model:separated,provenance},{encodeModel:raw=>raw,residuals:hasLegacyRows});
    // The writer adopted the verified source fill (links, signatures). Unchanged fields restore that adopted original.
    if (original.pcbDrawing?.sourceFill && globalThis.WafflePolygonPour) {
      original.pcbDrawing = Waffle.clone(original.pcbDrawing);
      WafflePolygonPour.adoptSourceCopper(source);
      // Signatures are not stored natively: keep them only where the working copy has them.
      for (const key of ["pourSignatures","pourBoardSignatures","pourSignatureVersion"]) if (!Object.hasOwn(target.pcbDrawing || {},key)) delete original.pcbDrawing[key];
    }
    const owners = new Set([target.id,...defs.map(def=>def.id)]);
    const hasResiduals = checkExactResiduals(M, separated, native, scope, owners, group, target.id, hasLegacyRows);
    const {project, members} = M.manifest(native.manifest);
    const files = new Map(native.files.map(row=>[row.path,row.file]));
    for (const ref of members) {
      const file = files.get(ref.path);
      if (ref.kind === "library") project.library.push(Waffle.definitionGeometry(M.library(file)));
      else project.documents.push(M.document(file,{name:ref.name,nativeAssets:true}));
    }
    const stored = P.toLegacy(project,review ? group : provenance), currentDefs = refs(library), originalDefs=refs(defs), restoredDefs = new Map();
    const models = new Map(native.models.map(row=>[row.ref.sha256,row.raw])), resolved = (saved,current) => resolveNativeModels(saved,current,models);
    for (const def of stored.library) {
      const current = currentDefs.get(def.id);
      if (current) {
        if (def.footprint && current.footprint) resolved(def.footprint,current.footprint);
        restoredDefs.set(def.id,fromNative(originalDefs.get(def.id),def,current));
      }
    }
    const inner = target.kind === "pcb" ? innerCount(target, currentDefs) : 0, storedById = firstById(stored.library);
    for (const mirrorDef of library) {
      if (!mirrorDef.mirrorOf) continue;
      const storedBase = storedById.get(mirrorDef.mirrorOf), origBase = originalDefs.get(mirrorDef.mirrorOf);
      if (!storedBase?.footprint || !origBase?.footprint || !mirrorDef.footprint) continue;
      const mirOf = (d) => ({...d, id: mirrorDef.id, mirrorOf: d.id, ...(Object.hasOwn(mirrorDef,"mirrorSig") && {mirrorSig: mirrorDef.mirrorSig}), ...(Object.hasOwn(mirrorDef,"modelTurned") && {modelTurned: mirrorDef.modelTurned}),
        footprint: Waffle.pcbMirror.footprint(d.footprint, inner)});
      const sMir = mirOf(storedBase), oMir = mirOf(origBase);
      for (const k of ["sourceName", "source"]) if (!Object.hasOwn(mirrorDef, k)) delete sMir[k];
      resolved(sMir.footprint, mirrorDef.footprint);
      restoredDefs.set(mirrorDef.id, fromNative(oMir, sMir, mirrorDef));
    }
    // A repour can insert, remove or reorder regions. Match retained source contours
    // by identity before restoring their sub-nm coordinates, and map flipped label rows.
    const mirLabels = d => !flippedIds.size ? d : {...d,
      ...(flippedKeys.size && d.pcbDrawing?.annotations && {pcbDrawing: projectAnnotations(d.pcbDrawing, flippedKeys)}),
      items: d.items.map(item => !flippedIds.has(item.id) ? item : {
        ...item,
        ...(Array.isArray(item.boardLabels) && {boardLabels: Waffle.pcbMirror.labelRows(item.boardLabels)}),
        ...(Array.isArray(item.hiddenBoardLabels) && {hiddenBoardLabels: Waffle.pcbMirror.labelRows(item.hiddenBoardLabels)})
      })};
    // The editor's own repours (repouredOwners, as verifyDocument finds them) leave the alignment too: a
    // project whose numbers are the native file's (a reopened save, a quantised import) restores its other
    // source islands from the original only once those line up.
    const repours = target.kind === "pcb" ? new Set([...repoured, ...repouredOwners(original, target), ...synthesizedPlaneOwners(original)]) : repoured;
    const cleanTarget = withoutRepours(target, repours);
    const [cleanOriginal, cleanStored] = alignSourcePours(mirLabels(withoutRepours(original, repours)),
      mirLabels(withoutRepours(resolved(stored.documents[0], target), repours)), cleanTarget);
    const doc = fromNative(cleanOriginal, cleanStored, cleanTarget);
    if (review) {
      delete doc.sourceSha256;
      for (const item of doc.items) { delete item.schSource; delete item.sourceRecord; }
    }
    const outputLibrary = library.map(d=>restoredDefs.get(d.id) || d);
    if (hasResiduals && !scope && (!identical(target,doc) || !identical(library,outputLibrary)))
      throw Error("The retained precision does not match the selected Altium source. No copy was written.");
    return {doc,library:outputLibrary,restoreMeta:{missingBindings,libraryIds,definitions,origDefFor}};
  }
  function sourcePadProjection(pad,peer,pinNets=null) {
    let out=pad;
    const stack=out.padStack;
    if(out.stackMode==="tmb"&&stack&&Object.keys(stack).length===3&&!Object.hasOwn(peer,"padStack")&&!Object.hasOwn(peer,"stackMode")){
      // An earlier nominal land represents the source only when each copper face has that same land.
      const nominal={w:out.w,h:out.h,shape:out.shape};
      if(["Top","Mid","Bottom"].every(k=>equal(stack[k],nominal))){
        const {stackMode,padStack,...land}=out;
        out=land;
      }
    }
    if(peer&&typeof peer==="object"){
      let copy=null;
      const mut=()=>{if(!copy)copy={...out};return copy;};
      if(out.shape==="round"&&(peer.shape==="circle"||peer.shape==="oval"))mut().shape=peer.shape;
      if(out.shape==="roundrect"&&peer.shape==="roundrect"&&!Object.hasOwn(peer,"roundrectRadiusRatio")&&
          Math.abs((out.roundrectRadiusRatio??0.18)-Waffle.padCornerRatio(peer))<0.003)delete mut().roundrectRadiusRatio;
      if(!Object.hasOwn(out,"stackMode")&&peer.stackMode==="simple")mut().stackMode="simple";
      if(!Object.hasOwn(out,"slotAngle")&&peer.slotAngle===0)mut().slotAngle=0;
      if(!Object.hasOwn(out,"plated")&&peer.plated===true)mut().plated=true;
      if(out.drill===0&&!Object.hasOwn(peer,"drill"))delete mut().drill;
      if(out.plotLand===true&&!Object.hasOwn(peer,"plotLand"))delete mut().plotLand;
      if(out.tent&&!Object.hasOwn(peer,"tent")&&!out.tent.top&&!out.tent.bottom)delete mut().tent;
      if(pinNets&&peer.number!=null&&peer.number!==""&&(out.net||"")===(pinNets[peer.number]||"")){
        if(!Object.hasOwn(peer,"net"))delete mut().net;
        else if(out.net!==peer.net)mut().net=peer.net;
      }else if(out.net===""&&!Object.hasOwn(peer,"net"))delete mut().net;
      if(out.angle===0&&!Object.hasOwn(peer,"angle"))delete mut().angle;
      // Earlier imports gave a footprint via its component's angle; a via has no rotation.
      if(out.kind==="via"&&peer.kind==="via"&&out.angle===0&&peer.angle!==undefined)mut().angle=peer.angle;
      if(out.shape==="custom"&&peer.shape==="custom"&&Array.isArray(out.poly)&&Array.isArray(peer.poly)){
        const b=Waffle.bounds(peer.poly);
        if(b){
          if(!Object.hasOwn(peer,"w")&&equal(out.w,b[2]-b[0],tickTolerance*2))delete mut().w;
          if(!Object.hasOwn(peer,"h")&&equal(out.h,b[3]-b[1],tickTolerance*2))delete mut().h;
        }
      }
      if(out.stackMode==="tmb"&&peer.stackMode==="tmb"&&out.padStack&&peer.padStack){
        let stackCopy=null;
        for(const k of ["Top","Mid","Bottom"]){
          const r=out.padStack[k],pr=peer.padStack[k];
          if(!r||!pr)continue;
          let rc=null;
          if(r.shape==="round"&&(pr.shape==="circle"||pr.shape==="oval"))rc={...r,shape:pr.shape};
          if(r.shape==="roundrect"&&pr.shape==="roundrect"&&!Object.hasOwn(pr,"roundrectRadiusRatio")&&
              Math.abs((r.roundrectRadiusRatio??0.18)-Waffle.padCornerRatio(peer))<0.003){
            rc={...(rc||r)};delete rc.roundrectRadiusRatio;
          }
          if(rc){if(!stackCopy)stackCopy={...out.padStack};stackCopy[k]=rc;}
        }
        if(stackCopy)mut().padStack=stackCopy;
      }
      if(copy)out=copy;
    }
    return out;
  }
  // A stacked pad of the copy, read again, beside the edited pad it was written from. The file holds the lands alone, and the
  // reader takes the pad's own size from the first of them. With the same lands the edited pad's own size stands; the writer
  // names a pad whose own size was edited and is not in the file (pcb-patch.js ownLandLost).
  function readPad(pad,edited) {
    const same=pad.kind!=="via"&&pad.stackMode==="tmb"&&edited?.stackMode==="tmb"&&pad.padStack&&equal(pad.padStack,edited.padStack,tickTolerance);
    return same?{...pad,w:edited.w,h:edited.h,shape:edited.shape,roundrectRadiusRatio:edited.roundrectRadiusRatio}:pad;
  }
  const readPads=(def,edited)=>def?.pads&&def.pads.length===edited?.pads?.length?{...def,pads:def.pads.map((pad,i)=>readPad(pad,edited.pads[i]))}:def;
  // Earlier imports did not read the kind of a board's part, nor of a sheet's one from Standard (No BOM) on. One that was
  // taken away since is stated as "standard" (pcb-edit.js).
  const readKind=(source,saved)=>source.componentKind&&!Object.hasOwn(saved,"componentKind")?without(source,new Set(["componentKind"])):source;
  function sourceItemProjection(original,saved) {
    if(original.kind==="pad")return sourcePadProjection(original,saved);
    if(original.kind==="via"){
      const omit=new Set(["layer","fromLayer","toLayer","net"].filter(k=>!Object.hasOwn(saved,k)&&original[k]==={layer:"Multi",fromLayer:"Top",toLayer:"Bottom",net:""}[k]));
      if(original.tent&&!original.tent.top&&!original.tent.bottom&&!Object.hasOwn(saved,"tent"))omit.add("tent");
      let out=omit.size?without(original,omit):original;
      if(out.tent&&saved?.tent&&typeof saved.tent==="object"){
        const t={...out.tent};for(const s of ["top","bottom"])if(!Object.hasOwn(saved.tent,s)&&!t[s])delete t[s];
        if(Object.keys(t).length!==Object.keys(out.tent).length)out={...out,tent:t};
      }
      return out;
    }
    if(saved?.schSource?.spelling)original=WaffleSchPatch.respelled(original,saved);
    if(original.kind==="part"){
      let out=original;
      if(out.layer==="Top"&&!Object.hasOwn(saved,"layer"))out=without(out,new Set(["layer"]));
      if(!out.mirror&&saved?.mirror===false)out={...out,mirror:false};
      else if(out.mirror===false&&!Object.hasOwn(saved,"mirror"))out=without(out,new Set(["mirror"]));
      return readKind(out,saved);
    }
    // Earlier imports left a pour's own tracks without the pour's net.
    if(original.kind==="track"&&original.sourcePour!=null&&saved?.sourcePour===original.sourcePour&&saved.net===""&&original.net)return {...original,net:""};
    if(original.kind!=="polygon")return original;
    const optional=["sourcePourOver"];
    if(original.fillMode!=="hatched")optional.push("hatchPitch");
    if(!original.fillMode||original.fillMode==="solid")optional.push("hatchWidth");
    // Earlier imports lacked the source mode and the hatch settings unused by a solid polygon.
    const omitted=new Set(optional.filter(k=>Object.hasOwn(original,k)&&!Object.hasOwn(saved,k)));
    const shape=original.regionShape;
    if(omitted.has("sourcePourOver")&&shape?.source==="altium"&&shape.cutouts.length===0&&
        original.closed&&saved.closed&&!original.cutout&&!saved.cutout&&
        /^polygons6?\/data#\d+$/.test(original.sourceRecord||"")&&original.sourceRecord===saved.sourceRecord&&
        !Object.hasOwn(saved,"regionShape")&&equal(original.points,saved.points))omitted.add("regionShape");
    return omitted.size?without(original,omitted):original;
  }
  function sourceKey(item) {
    if (typeof item.sourceRecord==="string" && item.sourceRecord) return item.sourceRecord;
    const identity=item.schSource;
    if(identity && Number.isInteger(identity.record) && typeof identity.role==="string")return JSON.stringify([identity.record,identity.role]);
    return null;
  }
  // Objects a native adapter can append: schematic wiring/parts, and board routing/parts.
  const appendable={schematic:new Set(["wire","junction","part"]),pcb:new Set(["track","via","graphic","part"])};
  function index(doc, additions=null) {
    const result=new Map();
    for (const i of doc.items) {
      const key=sourceKey(i);
      if (!key && additions && !Object.hasOwn(i,"schSource") && !Object.hasOwn(i,"sourceRecord") && appendable[doc.kind]?.has(i.kind)){
        additions.push(i);continue;
      }
      if (!key && doc.kind==="pcb" && i.kind==="part") throw Error(footprintChange("added",i));
      if (!key) throw Error("The document contains a new or unlinked "+describe(i)+". Added "+i.kind+"s require KiCad or Waffle export.");
      if (result.has(key)) throw Error("Two objects claim the same Altium source record ("+describe(i)+"). The copy cannot be matched uniquely.");
      result.set(key,i);
    }
    return result;
  }
  const refs = defs => new Map(defs.map(d=>[d.id,d]));
  // A footprint owns designator and comment texts. Adding or duplicating one requires inventing Texts6 box
  // metrics, LettersGeometry glyphs, and unique primitive IDs/GUIDs that are not in the source.
  const describe = i => globalThis.WafflePCBPatch?.describeItem?.(i) || i?.ref || ((i?.kind ? i.kind[0].toUpperCase() + i.kind.slice(1) : "Object") + (i?.net ? " (" + i.net + ")" : ""));
  const footprintChange = (how,i) => (how==="added" ?
    "The document contains a new or unlinked footprint "+(i.ref||describe(i))+" (placed or duplicated in Waffle)." :
    "Footprint "+(i.ref||describe(i))+" was removed.")+
    " Its texts are named by index in WideStrings6 and its glyphs in LettersGeometry, so adding a footprint cannot be written to this Altium source format yet. Undo this edit, or export as KiCad / Save as Waffle project.";
  const flippedFootprint = i => "Footprint "+(i.ref||describe(i))+" was flipped to the other board side. Its records would have to be mirrored onto the paired layers, with its 3D body's side; this cannot be written to this Altium source format yet. Flip it back, or export as KiCad / Save as Waffle project.";
  function innerCount(doc, defs) {
    try {
      const l = globalThis.WaffleStackup?.copperLayers?.(doc, defs);
      if (Array.isArray(l) && l.length >= 2) return l.filter(k => /^Inner \d+$/.test(typeof k === "string" ? k : k?.name || k?.key || "")).length;
    } catch {}
    let n = doc.stackup?.layers?.filter(l => /^Inner \d+$/.test(l?.key || "")).length || 0;
    const note = l => { const m = /^Inner (\d+)$/.exec(l || ""); if (m) n = Math.max(n, +m[1]); };
    for (const i of doc?.items || []) { note(i.layer); note(i.fromLayer); note(i.toLayer); }
    return n;
  }
  function sourceShapeProjection(shape, peer) {
    let out = shape;
    if (out.kind === "text" && peer?.kind === "text" && !Object.hasOwn(peer, "mirrored") && Object.hasOwn(out, "mirrored") && out.mirrored === /^Bottom/.test(out.layer || "")) {
      const {mirrored: _, ...rest} = out; out = rest;
    }
    if (out.kind === "path" && (out.layer === "Silk" || out.layer === "Bottom silk") && peer?.kind === "path" && peer.layer === out.layer &&
        (out.style === "silk" || out.style === "body") && (peer.style === "silk" || peer.style === "body") && out.style !== peer.style) {
      out = {...out, style: "silk"};
    }
    if (out.arc?.kind === "arc" && peer?.arc?.kind === "arc" && !out.arc.ccw && peer.arc.ccw) {
      out = {...out, arc: {...out.arc, start: out.arc.end, end: out.arc.start, ccw: true},
        ...(Array.isArray(out.points) && {points: [...out.points].reverse()})};
    }
    // The reader turns every closed outline one way round, so a flipped part's comes back in the other order.
    if (out.kind === "path" && out.closed && !out.regionShape && peer?.closed && out.points?.length === peer.points?.length && WaffleBoardShape.polyArea(out.points) < 0 &&
        !equal(out.points, peer.points, rotationTickTolerance) && equal([...out.points].reverse(), peer.points, rotationTickTolerance)) {
      out = {...out, points: [...out.points].reverse()};
    }
    return out;
  }
  function sourceFootprint(original,saved,pinNets=null) {
    if(!original?.pads||!saved?.pads||original.pads.length!==saved.pads.length)return original;
    const pads=original.pads.map((pad,i)=>sourcePadProjection(pad,saved.pads[i],pinNets));
    const shapes=original.shapes&&saved.shapes&&original.shapes.length===saved.shapes.length ?
      original.shapes.map((s,i)=>sourceShapeProjection(s,saved.shapes[i])) : original.shapes;
    const padsChanged=pads.some((pad,i)=>pad!==original.pads[i]),shapesChanged=shapes!==original.shapes&&shapes.some((s,i)=>s!==original.shapes[i]);
    return padsChanged||shapesChanged?{...original,...(padsChanged&&{pads}),...(shapesChanged&&{shapes})}:original;
  }
  function geometry(def,kind,peer,pinNets=null) {
    return kind==="pcb"?sourceFootprint(def.footprint,peer?.footprint,pinNets):{symbol:WaffleSchPatch.sourceSymbol(def.symbol),footprintName:def.footprintName};
  }
  function usedLibrary(doc,library) {
    const ids=new Set(doc.items.filter(i=>i.kind==="part").map(i=>i.def));return library.filter(d=>ids.has(d.id));
  }
  // The parser gives each editor object a fresh ID. Use the open board's polygon IDs when
  // comparing its stored Regions6 islands and polygon-owned tracks with a new source read.
  function alignPolygons(source,doc) {
    const polygons=doc.items.filter(i=>i.kind==="polygon");
    const records=new Map(polygons.filter(i=>i.sourceRecord).map(i=>[i.sourceRecord,i]));
    const ids=new Map(), legacyRecords=new Map();
    let position=0;
    for(const item of source.items)if(item.kind==="polygon"){
      let target=records.get(item.sourceRecord);
      const legacy=polygons[position++];
      // Older imports omitted the Polygons6 record key. Match the original polygon in
      // source order only when all of its editable fields are still identical.
      if(!target && legacy && !legacy.sourceRecord && equal(without(sourceItemProjection(item,legacy),itemFields),without(legacy,itemFields))){
        target=legacy;legacyRecords.set(legacy.id,item.sourceRecord);
      }
      if(target){ids.set(item.id,target.id);item.id=target.id;}
    }
    for(const i of source.items)if(ids.has(i.sourcePour))i.sourcePour=ids.get(i.sourcePour);
    for(const r of source.pcbDrawing?.pours||[])if(ids.has(r.polygon))r.polygon=ids.get(r.polygon);
    return legacyRecords;
  }
  function alignMeanders(source,doc,renamed=null) {
    const srcMeanders=source.lengthTuning?.meanders, docMeanders=doc.lengthTuning?.meanders;
    if(!srcMeanders?.length||!docMeanders?.length)return source;
    const docBySrc=new Map(doc.items.filter(i=>i.sourceRecord).map(i=>[renamed?.get(i.sourceRecord)||i.sourceRecord,i]));
    const srcById=new Map(source.items.filter(i=>i.sourceRecord).map(i=>[i.id,i.sourceRecord]));
    const byUnionIdx=new Map(docMeanders.filter(m=>m.source?.unionIndex!=null).map(m=>[m.source.unionIndex,m]));
    const remap=id=>{const sr=srcById.get(id);return (sr&&docBySrc.get(sr)?.id)||id;};
    const meanders=srcMeanders.map(sm=>{
      const dm=sm.source?.unionIndex!=null?byUnionIdx.get(sm.source.unionIndex):null;
      const next={...sm};
      if(dm&&dm.source?.origin==="altium")next.id=dm.id;
      if(sm.source){
        const nextSrc={...sm.source};
        if(dm&&dm.source?.origin==="altium"&&dm.source.unionId&&nextSrc.unionId)nextSrc.unionId=dm.source.unionId;
        if(Array.isArray(nextSrc.itemIds))nextSrc.itemIds=nextSrc.itemIds.map(remap);
        if(nextSrc.trackId)nextSrc.trackId=remap(nextSrc.trackId);
        if(nextSrc.partnerTrackId)nextSrc.partnerTrackId=remap(nextSrc.partnerTrackId);
        next.source=nextSrc;
      }
      return next;
    });
    return {...source,lengthTuning:{...source.lengthTuning,meanders}};
  }
  function alignSheetBindings(source,doc) {
    if(!doc?.id||source.id===doc.id)return source;
    let changed=false;
    const items=source.items.map(item=>{
      if(!Array.isArray(item.richText?.blocks)||!item.richText.blocks.some(b=>b?.runs?.some(r=>r?.binding?.docId===source.id)))return item;
      changed=true;
      return {...item,richText:{...item.richText,blocks:item.richText.blocks.map(b=>!Array.isArray(b?.runs)?b:{...b,runs:b.runs.map(r=>r?.binding?.docId===source.id?{...r,binding:{...r.binding,docId:doc.id}}:r)})}};
    });
    return changed?{...source,items}:source;
  }
  const baseCache = new Map(), MAX_BASE_CACHE = 2;
  function readOptions(doc) {
    const kind=doc.kind, drawing=kind==="pcb"?doc.pcbDrawing:doc.schDrawing;
    return {kind,appearance:!!drawing,drillDrawing:!!doc.sourceDrillDrawing,textPlacement:drawing?.textPlacement||false,nativeText:!!drawing?.nativeText,
      legacyArcPaths:doc.sourceArcVersion!==1,locks:doc.sourceLockVersion===1,unions:doc.sourceUnionVersion===1,smartUnions:doc.sourceMeanderVersion===1,
      rigidFlex:doc.sourceFlexVersion===1,stackDetail:doc.sourceStackVersion===1,highLayers:doc.sourceLayerVersion===1,legacySheet:!doc.sourceSheetVersion,pinRecords:doc.sourceSheetVersion===2,fullRecords:doc.sourceRecordVersion||0,
      bodyGeometry:!!doc.bodyModelVersion,hasOrigin:kind!=="pcb"||Object.hasOwn(doc,"origin")};
  }
  function cloneDefs(defs) { return new Map([...defs].map(([k,v])=>[k,Waffle.clone(v)])); }
  function readSource(name,doc,bytes,{cache = false,digest = null,renamed = null,forceModernArcs = false} = {}) {
    const opts=readOptions(doc), kind=opts.kind;
    if(forceModernArcs)opts.legacyArcPaths=false;
    let entry=null, cacheKey=null;
    if(cache){
      const keyHash=digest||WaffleSourceFile.sha256(bytes);
      cacheKey=JSON.stringify([keyHash,name,opts]);
      entry=baseCache.get(cacheKey);
      if(entry){
        baseCache.delete(cacheKey);
        baseCache.set(cacheKey,entry);
      }
    }
    if(!entry){
      const rawBytes=cache?new Uint8Array(bytes):bytes;
      const file=WaffleSourceFile.open(rawBytes), streams=new Map();
      for (const path of file.paths()) streams.set(path.toLowerCase(),file.read(path));
      const result=(kind==="pcb"?WafflePCB:WaffleSCH).read(name,streams,null,opts);
      if (result.documents.length!==1) throw Error("The selected file does not contain one supported Altium document.");
      const source=result.documents[0];
      // Earlier Waffle saves had no imported origin. An absent override leaves
      // the original binary datum in place; a different explicit datum still fails verification.
      if(kind==="pcb"&&!opts.hasOrigin)delete source.origin;
      if(forceModernArcs&&!Object.hasOwn(doc,"sourceArcVersion"))delete source.sourceArcVersion;
      entry={file, streams, doc:source, defs:refs(result.library)};
      if(cache){
        baseCache.set(cacheKey,entry);
        if(baseCache.size>MAX_BASE_CACHE)baseCache.delete(baseCache.keys().next().value);
      }
    }
    let source=cache?Waffle.clone(entry.doc):entry.doc;
    const defs=cache?cloneDefs(entry.defs):entry.defs;
    const streams=cache?new Map(entry.streams):entry.streams;
    const legacyRecords=kind==="pcb"?alignPolygons(source,doc):null;
    if(kind==="pcb")source=alignMeanders(source,doc,renamed);
    else if(kind==="schematic")source=alignSheetBindings(source,doc);
    return {file:entry.file, streams, doc:source, defs, legacyRecords};
  }
  function verifiedNativeRepours(project, id) {
    const doc=project?.documents.find(d=>d.id===id), drawing=doc?.pcbDrawing, engine=globalThis.WafflePolygonPour;
    if (!drawing || drawing.sourceFill || drawing.pourSignatures || !engine) return new Set();
    const retained=new Set((drawing.pours || []).filter(r=>Object.hasOwn(r,"source")).map(r=>r.polygon));
    const unverified=new Set(WaffleCopper.unverified(drawing));
    const owners=doc.items.filter(p=>p.kind==="polygon" && !p.cutout && !p.shelved && p.copperBasis && !retained.has(p.id) && !unverified.has(p.id));
    if (!owners.length) return new Set();
    WaffleLayers.signed.again();
    const inputs=engine.polygonSignatures(doc,refs(project.library),{project});
    const bases=engine.copperBases(doc,inputs,owners.map(p=>p.id));
    return new Set(owners.filter(p=>{
      const b=bases.get(p.id);
      return b && engine.basisHolds(p.copperBasis,b.inputs) && b.contours===p.copperBasis.contours;
    }).map(p=>p.id));
  }
  const sourcePourKey = r => [r.polygon || "", r.layer || "", r.net || "", r.count || 0, r.data || ""].join("\u0000");
  function alignSourcePours(originalDoc, storedDoc, targetDoc) {
    const a = originalDoc.pcbDrawing?.pours, b = storedDoc.pcbDrawing?.pours, c = targetDoc.pcbDrawing?.pours;
    if (!Array.isArray(a) || !Array.isArray(b) || !Array.isArray(c) || a.length !== b.length || b.length !== c.length)
      return [originalDoc, storedDoc];
    const buckets = new Map();
    for (let i = 0; i < b.length; i++) {
      if (b[i]?.source !== "altium") continue;
      const k = sourcePourKey(b[i]);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(i);
    }
    const order = [], used = new Set();
    for (let i = 0; i < c.length; i++) {
      if (c[i]?.source !== "altium") return [originalDoc, storedDoc];
      const q = buckets.get(sourcePourKey(c[i]));
      if (!q?.length) return [originalDoc, storedDoc];
      const idx = q.shift();
      order.push(idx);
      used.add(idx);
    }
    if (used.size !== b.length || order.every((idx, i) => idx === i)) return [originalDoc, storedDoc];
    return [
      {...originalDoc, pcbDrawing: {...originalDoc.pcbDrawing, pours: order.map(i => a[i])}},
      {...storedDoc, pcbDrawing: {...storedDoc.pcbDrawing, pours: order.map(i => b[i])}},
    ];
  }
  function withoutRepours(doc,owners) {
    if (!owners.size || !doc.pcbDrawing?.pours) return doc;
    const pours=doc.pcbDrawing.pours.filter(r=>!owners.has(r.polygon) || Object.hasOwn(r,"source") && r.source!=="altium");
    return {...doc,pcbDrawing:{...doc.pcbDrawing,pours}};
  }
  function repouredOwners(original, edited) {
    const drawing=edited.pcbDrawing, signatures=drawing?.pourSignatures;
    if(!signatures || drawing.sourceFill || !Number.isInteger(drawing.pourSignatureVersion))return new Set();
    // The pour engine stamps each evaluated polygon, including one that produced no islands.
    // An owner still carrying any source artwork must keep all of its original regions.
    const retained=new Set((drawing.pours||[]).filter(r=>Object.hasOwn(r,"source")).map(r=>r.polygon));
    return new Set(original.items.filter(i=>i.kind==="polygon" && !i.cutout && !i.shelved &&
      Object.hasOwn(signatures,i.id) && typeof signatures[i.id]==="string" && !retained.has(i.id)).map(i=>i.id));
  }
  function sourceDrawing(drawing, hatch, repoured) {
    const marker=WaffleCopper.markKey(drawing);
    if(marker)drawing=without(drawing,new Set([marker]));
    const islands=drawing?.pours?.some(r=>r.polygon!=null && r.source==="altium");
    if(!drawing||!hatch&&!islands&&!repoured.size)return drawing;
    // Inspecting a board indexes the imported copper for connectivity. The index lives in
    // the editor, as do regenerated fills. The native copy retains those source streams,
    // while standalone geometry, polygon definitions and annotations are still checked.
    const {sourceFill,sourceHatchSignature,pourSignatures,pourBoardSignatures,pourSignatureVersion,...fields}=drawing;
    if(islands||repoured.size){
      const linkFields=new Set(["links"]);
      const pours=(drawing.pours||[]).filter(r=>!repoured.has(r.polygon) || (Object.hasOwn(r,"source") && r.source!=="altium"))
        .map(r=>r.polygon!=null && r.source==="altium"?without(r,linkFields):r);
      if(pours.length)fields.pours=pours;else delete fields.pours;
    }
    return fields;
  }
  const rotationTickTolerance = 0.000006; // ~2.4 Altium ticks for arbitrary-angle trig rounding + unrotation.
  function equalSourceDrawing(a,b,rotatedKeys=null,addedPartRecords=null) {
    const cleanAnn=(d,stripAdded)=>{
      if(!d?.annotations||(!stripAdded&&!rotatedKeys?.size))return d;
      const ann={};
      for(const [k,rows] of Object.entries(d.annotations)){
        if(stripAdded&&addedPartRecords?.has(k))continue;
        ann[k]=rows;
      }
      return {...d,annotations:ann};
    };
    const leftD=cleanAnn(a,true),rightD=cleanAnn(b,true);
    if(rotatedKeys?.size&&leftD?.annotations&&rightD?.annotations){
      const {annotations:la,...lRest}=leftD,{annotations:ra,...rRest}=rightD;
      const lKeys=Object.keys(la),rKeys=Object.keys(ra);
      if(lKeys.length!==rKeys.length)return false;
      for(const k of lKeys){
        if(!Object.hasOwn(ra,k))return false;
        if(!equal(la[k],ra[k],rotatedKeys.has(k)?rotationTickTolerance:0))return false;
      }
      return equalSourceDrawing(lRest,rRest,null,null);
    }
    if(!leftD?.pours||!rightD?.pours)return equal(leftD,rightD);
    const {pours:left,...af}=leftD,{pours:right,...bf}=rightD;
    if(left.length!==right.length||!equal(af,bf))return false;
    const samePair=(r,s)=>{
      if(r.source!=="altium"||s.source!=="altium"||r.subPolygonIndex!==undefined&&s.subPolygonIndex!==undefined)return equal(r,s);
      // Earlier imports omitted the source index while keeping the contour and its owner.
      const {subPolygonIndex:ri,...leftRegion}=r,{subPolygonIndex:si,...rightRegion}=s;
      return equal(leftRegion,rightRegion);
    };
    if(left.every((r,n)=>samePair(r,right[n])))return true;
    // Adopting rules can pour internal planes and reorder untouched Altium regions by polygon order.
    if(!left.every(r=>r.source==="altium")||!right.every(r=>r.source==="altium"))return false;
    const cmp=(x,y)=>{const kx=sourcePourKey(x),ky=sourcePourKey(y);return kx<ky?-1:kx>ky?1:0;};
    const sa=[...left].sort(cmp),sb=[...right].sort(cmp);
    return sa.every((r,n)=>samePair(r,sb[n]));
  }
  function projectAnnotations(drawing, flippedParts, renamed, removedParts) {
    if (!drawing?.annotations || (!flippedParts?.size && !renamed?.size && !removedParts?.size)) return drawing;
    const annotations = {};
    for (const [k, rows] of Object.entries(drawing.annotations)) {
      if (removedParts?.has(k)) continue;
      const targetKey = renamed?.get(k) || k;
      annotations[targetKey] = flippedParts?.has(k) ? Waffle.pcbMirror.labelRows(rows) : rows;
    }
    return {...drawing, annotations};
  }
  function stripClassRefs(classes,removedRefs) {
    if(!classes||!removedRefs?.size)return classes;
    const out={};
    for(const [k,v] of Object.entries(classes))out[k]=Array.isArray(v)?v.filter(r=>!removedRefs.has(r)):v;
    return out;
  }
  function stripSourceClassRefs(lines,removedRefs) {
    if(!Array.isArray(lines)||!removedRefs?.size)return lines;
    return lines.map(line=>{
      if(!/(?:^|\|)KIND=1(?:\||$)/i.test(line)||/(?:^|\|)SUPERCLASS=(?:TRUE|T|1)(?:\||$)/i.test(line))return line;
      const tokens=line.split("|");
      let firstMember=-1,removed=false;
      const kept=[],other=[];
      for(const tok of tokens){
        const m=/^M(\d+)=(.*)$/i.exec(tok);
        if(!m){other.push(tok);continue;}
        if(firstMember<0)firstMember=other.length;
        if(removedRefs.has(m[2].trim()))removed=true;
        else kept.push(m[2]);
      }
      if(!removed)return line;
      other.splice(firstMember,0,...kept.map((n,i)=>"M"+i+"="+n));
      return other.join("|");
    });
  }
  function equalComponentClasses(before,after,doc,project,removedRefs=null) {
    const bClean=stripClassRefs(before,removedRefs),aClean=stripClassRefs(after,removedRefs);
    if(!project||!globalThis.WaffleComponentClasses?.list)return equal(bClean,aClean);
    const b=bClean||{},a=aClean||{};
    for(const [name,members] of Object.entries(a))if(!Object.hasOwn(b,name)||!equal(b[name],members))return false;
    const sheet=new Map();
    for(const g of globalThis.WaffleComponentClasses.list(doc,project,{order:false}))if(g.source==="sheet")sheet.set(g.name,g.members);
    for(const [name,members] of Object.entries(b)){
      if(Object.hasOwn(a,name))continue;
      const synth=sheet.get(name);
      if(!Array.isArray(members)||!synth)return false;
      const bs=new Set(members),ss=new Set(synth);
      if(bs.size!==ss.size||members.length!==bs.size||[...bs].some(r=>!ss.has(r)))return false;
    }
    return true;
  }
  function verifyDocument(before,after,storedRepours,flippedParts,renamed,removedParts,project,extra={}) {
    const {removedRefs,rotatedKeys,addedPartRecords,allowAddedModels}=extra;
    const hatch=before.pcbDrawing?.sourceHatchSignature!=null||after.pcbDrawing?.sourceHatchSignature!=null;
    const repoured=repouredOwners(before,after);
    for (const id of storedRepours || []) repoured.add(id);
    if (before.kind === "pcb") for (const id of synthesizedPlaneOwners(before)) repoured.add(id);
    function modelDescriptors(models,peer) {
      if(!models)return models;
      const embedded=new Set(models.filter(a=>a.zlib).map(a=>a.id));
      const checksummed=new Set((peer||[]).filter(a=>a.checksum!=null).map(a=>a.id));
      return models.map(({stepText,assetId,checksum,...source})=>{
        if(assetId&&embedded.has(assetId))source.assetId=assetId;
        // Earlier Waffle imports kept the file and bytes without the native model checksum.
        if(checksum!=null&&checksummed.has(source.id))source.checksum=checksum;
        return source;
      });
    }
    for(const field of new Set([...Object.keys(before),...Object.keys(after)])){
      if(editorFields.has(field))continue;
      if(field==="componentClasses"){
        if(!equalComponentClasses(before.componentClasses,after.componentClasses,after,project,removedRefs))throw Error("The "+field+" field changed. It cannot be written to this Altium source format yet.");
        continue;
      }
      if(field==="sourceClasses"){
        if(!equal(stripSourceClassRefs(before.sourceClasses,removedRefs),stripSourceClassRefs(after.sourceClasses,removedRefs)))
          throw Error("The "+field+" field changed. It cannot be written to this Altium source format yet.");
        continue;
      }
      if(allowAddedModels&&field==="bodyModelVersion")continue;
      if(allowAddedModels&&field==="bodyModels"){
        const aList=modelDescriptors(before.bodyModels,after.bodyModels)||[];
        const bList=modelDescriptors(after.bodyModels,before.bodyModels)||[];
        const expectBase=allowAddedModels==="after"?aList:bList;
        const superset=allowAddedModels==="after"?bList:aList;
        const supById=new Map(superset.map(m=>[m.id,m]));
        const rawBase=new Map(((allowAddedModels==="after"?before.bodyModels:after.bodyModels)||[]).map(m=>[m.id,m]));
        for(const m of expectBase){
          const found=supById.get(m.id);
          if(!found)throw Error("The bodyModels field changed. It cannot be written to this Altium source format yet.");
          if(equal(found,m))continue;
          const origRaw=rawBase.get(m.id);
          if(allowAddedModels==="before"&&!m.zlib&&typeof origRaw?.stepText==="string"&&found.zlib&&
              equal(without(found,new Set(["zlib","checksum"])),without(m,new Set(["zlib","checksum"]))))continue;
          throw Error("The bodyModels field changed. It cannot be written to this Altium source format yet.");
        }
        continue;
      }
      // Names of the source's layers in use: the copy uses another set of them after an object is added or removed.
      if(field==="layerNames"&&extra.baseDoc){
        const was=before.layerNames||{},now=after.layerNames||{},own=extra.baseDoc.layerNames||{};
        if(Object.keys(now).every(k=>Object.hasOwn(was,k)?was[k]===now[k]:own[k]===now[k]))continue;
      }
      // A user-supplied companion STEP is a separate project member. The binary
      // board records its id and filename; its bytes do not belong to the PCB.
      const value=(d,other,isBefore)=>field==="pcbDrawing"?sourceDrawing(isBefore?projectAnnotations(d[field],flippedParts,renamed,removedParts):projectAnnotations(d[field],null,null,removedParts),hatch,repoured):field==="bodyModels"?
        modelDescriptors(d.bodyModels,other.bodyModels):d[field];
      const a=value(before,after,true),b=value(after,before,false);
      // A bend's angle is a fold, not an orientation: half a turn up is not half a turn down.
      const folds=stack=>Array.isArray(stack?.bends)?stack.bends.map(bend=>bend?.angle):[];
      if(!(field==="pcbDrawing"?equalSourceDrawing(a,b,rotatedKeys,addedPartRecords):equal(a,b)&&(field!=="stackup"||equal(folds(a),folds(b)))))throw Error("The "+field+" field changed. It cannot be written to this Altium source format yet. Revert that change, or export as KiCad / Save as Waffle project.");
    }
  }
  function assertDefinition(source,target,label) {
    const footprint=sourceFootprint(source?.footprint,target?.footprint);
    const projected=source?.footprint===footprint?source:{...source,footprint},own=d=>({...without(d,definitionFields),symbol:WaffleSchPatch.sourceSymbol(d.symbol)});
    if(!projected || !target || !equal(own(readKind(projected,target)),own(target)))
      throw Error("The library definition for "+label+" differs from the source. Restore its source symbol or footprint, or export as KiCad.");
  }
  function projectBody(b, flipped, renamed) {
    let out = b;
    if (renamed?.size) {
      const sr = renamed.get(out.sourceRecord), sh = out.shapeRecord && renamed.get(out.shapeRecord);
      if (sr || sh) out = {...out, ...(sr && {sourceRecord: sr}), ...(sh && {shapeRecord: sh})};
    }
    return flipped ? Waffle.pcbMirror.body(out) : out;
  }
  function checkFpStepModel(e, a, fpModels, actualModels, inheritedFp) {
    if (e.type !== "step" || (!e.footprintModel && !(inheritedFp && fpModels.has(e.modelId)))) return null;
    const fpRaw = fpModels.get(e.modelId), actRaw = actualModels?.get(a.modelId);
    if (!fpRaw || !actRaw) return false;
    const fpAct = fpRaw.assetId ? (fpModels.get(fpRaw.assetId) || fpRaw) : fpRaw;
    const actAct = actRaw.assetId ? (actualModels.get(actRaw.assetId) || actRaw) : actRaw;
    const name = (fpRaw.file || "model.step").split(/[\\/]/).pop() || "model.step";
    if (fpAct.zlib) return actRaw.file === name && actAct.zlib === fpAct.zlib.replace(/\s+/g, "");
    if (typeof fpAct.stepText === "string") {
      if (!actAct.zlib) return !globalThis.WaffleAltiumLibraryExport?.zlibCompress && actRaw.file === (fpRaw.file || "");
      if (actRaw.file !== name) return false;
      return globalThis.WaffleZip.stepText(actAct) === fpAct.stepText;
    }
    return !actAct.zlib && actRaw.file === (fpRaw.file || "");
  }
  function equalBodies(expected, actual, tol, angleTol=1e-9, stripSource=false, modelCheck=null) {
    if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
    const normAng = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180) <= angleTol;
    return expected.every((e, k) => {
      const a = actual[k], remapped = e && a && modelCheck ? modelCheck(e, a) : null;
      if (!e || !a || remapped === false) return false;
      // A body's turn on the board and its model's own turn about the same axis are one pose (WaffleAltiumRecords.bodyRotZ).
      const skip = new Set([...(stripSource ? ["sourceRecord", "shapeRecord"] : []), ...(remapped === true ? ["modelId"] : []), ...(e.type === "extruded" ? ["at"] : []), "angle", "rotation", "footprintModel"]);
      const turn = b => WaffleAltiumRecords.bodyRotZ(b.type === "extruded", b.side, b.angle || 0, b.rotation?.[2] || 0);
      return normAng(turn(e), turn(a)) && [0, 1].every(n => (e.rotation?.[n] || 0) === (a.rotation?.[n] || 0)) && equal(without(e, skip), without(a, skip), tol);
    });
  }
  function normalizeAddedPcbShapes(shapes, side="Top", highLayers=true) {
    const out = [];
    for (const s of (shapes || []).flatMap(s => [s, ...WaffleAltiumRecords.edgeStrokes(s, globalThis.WaffleBoardShape)])) {
      const own = s.layer || (s.style === "package" ? "Mechanical 13" : side === "Bottom" ? "Bottom silk" : "Silk");
      // An import without `highLayers` (readOptions) reads Mechanical 17 to 32 as the layer byte they have, Mechanical 16.
      const layer = highLayers || !WaffleAltiumRecords.highMechanical(own) ? own : "Mechanical 16";
      const keepout = s.keepout === true || /^keep-?out/i.test(layer);
      if (s.kind === "text" || s.kind === "label") {
        if (s.kind === "text" && !s.text) continue;
        const {mirrored, code, at} = WaffleAltiumRecords.textPlacement(s, /^Bottom/.test(layer), globalThis.WafflePCBText);
        out.push({kind: "text", x: s.x, y: s.y, text: s.text || "", layer, size: s.size || 1, angle: s.angle || 0, mirrored, code, at});
        continue;
      }
      if (s.kind === "circle") {
        const r = s.r + (s.width > 0 ? s.width / 2 : 0);
        if (s.fill) out.push({kind: "fill", layer, cutout: !!s.cutout, keepout, holes: 0, bounds: [s.x - r, s.y - r, s.x + r, s.y + r], circleFill: true});
        else out.push({kind: "arc", c: [s.x, s.y], r: s.r, start: 0, end: 360, full: true, layer, width: s.width ?? 0.12, keepout});
        continue;
      }
      const arc = Waffle.pathArc(s);
      if (arc && !s.fill) {
        const full = Math.abs(Waffle.arcSweep(arc)) >= 360 - 1e-6;
        out.push({kind: "arc", c: arc.c, r: arc.r, start: arc.ccw ? arc.start : arc.end, end: arc.ccw ? arc.end : arc.start, full, layer, width: s.width ?? 0.1, keepout});
        continue;
      }
      const pts = s.points || [];
      if (pts.length < 2) continue;
      if ((s.fill || s.cutout) && pts.length >= 3) {
        const region = globalThis.WaffleBoardShape?.regionOf?.(s);
        const outerPts = region ? globalThis.WaffleBoardShape.flattenContour(region.contour) : pts;
        const verts = outerPts.length > 1 && Waffle.same(outerPts[0], outerPts.at(-1)) ? outerPts.slice(0, -1) : outerPts;
        out.push({kind: "fill", layer, cutout: !!s.cutout, keepout, holes: region ? region.cutouts.length : 0, bounds: Waffle.bounds(outerPts), verts: region ? null : verts});
        continue;
      }
      const closed = s.closed && pts.length >= 3 && !Waffle.same(pts[0], pts.at(-1)) ? [...pts, pts[0]] : pts;
      for (let k = 1; k < closed.length; k++) {
        if (closed.length > 2 && Waffle.same(closed[k - 1], closed[k])) continue;
        out.push({kind: "seg", a: closed[k - 1], b: closed[k], layer, width: s.width ?? 0.1, keepout});
      }
    }
    return out;
  }
  function sameRingVerts(a, b, tol) {
    if (!a || !b || a.length !== b.length) return false;
    const n = a.length;
    for (let s = 0; s < n; s++) {
      if (a.every((p, i) => equal(p, b[(i + s) % n], tol))) return true;
      if (a.every((p, i) => equal(p, b[(s - i + n) % n], tol))) return true;
    }
    return false;
  }
  // A text as an import without the source's exact texts (readOptions, fullRecords) has it: other characters than
  // Windows-1252's read as question marks. The copy holds the exact text beside it, which verifyAddedTexts reads.
  const readText = (text, exact) => exact ? text : WaffleAltiumRecords.plainText(text);
  const readName = (name, exact) => exact ? name : WaffleAltiumRecords.plainName(name);
  const addedTexts = (item, fp) => [item?.ref, item?.value, fp?.name, ...(fp?.shapes || []).filter(s => s.kind === "text").map(s => s.text).sort()].map(s => String(s ?? ""));
  function equalAddedPcbFootprint(expected, observed, side, tol, pinNets=null, highLayers=true, exactText=true) {
    if (!expected || !observed) return false;
    if (expected.name && observed.name !== expected.name && observed.name !== readName(expected.name, exactText)) return false;
    // The file holds pads and vias apart, a corner as a whole percent, and no paste setting for a drilled pad, which
    // has no paste opening.
    const inKinds = pads => [...pads.filter(p => p.kind !== "via"), ...pads.filter(p => p.kind === "via")], R = WaffleAltiumRecords;
    const corner = (pad, row) => R.isRoundRectShape(row.shape) ? {...row, roundrectRadiusRatio: R.padCornerPercent(pad, row) / 200} : row;
    const via = (p, net) => ({x: p.x, y: p.y, diameter: p.diameter, drill: p.drill, fromLayer: p.fromLayer || "Top", toLayer: p.toLayer || "Bottom",
      net: net || "", mask: p.maskExpansion ?? null, tent: [!!p.tent?.top, !!p.tent?.bottom], test: p.fabTestpoint || ""});
    const written = p => {
      if (p.kind === "via") return p;
      const {pasteExpansion, ...pad} = corner(p, p);
      if (pad.padStack) pad.padStack = Object.fromEntries(Object.entries(pad.padStack).map(([k, row]) => [k, corner(p, row)]));
      return pasteExpansion == null || p.drill > 0 ? pad : {...pad, pasteExpansion};
    };
    const ep = inKinds(expected.pads || []).map(written), op = inKinds(observed.pads || []);
    if (ep.length !== op.length) return false;
    for (let k = 0; k < ep.length; k++) {
      const isVia = ep[k].kind === "via";
      const a = isVia ? via(op[k], op[k].net) : readPad(sourcePadProjection(op[k], ep[k], pinNets), ep[k]);
      const b = isVia ? via(ep[k], footprintPadNet(pinNets, ep[k])) : ep[k];
      if (!equal(b, a, tol)) return false;
    }
    const es = normalizeAddedPcbShapes(expected.shapes, side, highLayers), os = normalizeAddedPcbShapes(observed.shapes, side);
    if (es.length !== os.length) return false;
    const used = new Array(os.length).fill(false);
    const normAng = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);
    const sameShape = (u, v) => {
      if (u.kind !== v.kind || u.layer !== v.layer) return false;
      if (u.kind === "fill") {
        if (u.cutout !== v.cutout || u.keepout !== v.keepout || u.holes !== v.holes) return false;
        const bTol = u.circleFill || v.circleFill ? Math.max(tol, 0.01 * Math.max((u.bounds?.[2] ?? 0) - (u.bounds?.[0] ?? 0), 0.1)) : Math.max(tol, 0.002);
        if (!equal(u.bounds, v.bounds, bTol)) return false;
        if (u.verts && v.verts && !u.circleFill && !v.circleFill && u.verts.length === v.verts.length) {
          if (!sameRingVerts(u.verts, v.verts, tol)) return false;
        }
        return true;
      }
      if (u.kind === "seg") {
        if (u.keepout !== v.keepout || Math.abs(u.width - v.width) > Math.max(tol, 1e-5)) return false;
        return (equal(u.a, v.a, tol) && equal(u.b, v.b, tol)) || (equal(u.a, v.b, tol) && equal(u.b, v.a, tol));
      }
      if (u.kind === "text") {
        // An earlier import (readOptions, textPlacement) has a justified text by its writing origin.
        if (u.code !== v.code && v.code) return false;
        const [x, y] = u.code === v.code ? [u.x, u.y] : u.at;
        return (u.text === v.text || readText(u.text, exactText) === v.text) && Math.abs(x - v.x) <= tol && Math.abs(y - v.y) <= tol &&
          Math.abs(u.size - v.size) <= Math.max(tol, 1e-5) && normAng(u.angle, v.angle) <= 1e-3 && !!u.mirrored === !!v.mirrored;
      }
      if (u.kind === "arc") {
        if (u.keepout !== v.keepout || Math.abs(u.width - v.width) > Math.max(tol, 1e-5)) return false;
        if (!equal(u.c, v.c, tol) || Math.abs(u.r - v.r) > tol) return false;
        if (u.full || v.full) return u.full === v.full;
        return normAng(u.start, v.start) <= 1e-3 && normAng(u.end, v.end) <= 1e-3;
      }
      return false;
    };
    for (const u of es) {
      const idx = os.findIndex((v, j) => !used[j] && sameShape(u, v));
      if (idx < 0) return false;
      used[idx] = true;
    }
    return true;
  }
  function equalAddedSchSymbol(expected, observed, item, tol) {
    if (!expected?.symbol || !observed?.symbol) return false;
    const wantFp = String(item?.footprintName || "").trim();
    const resolvedFp = Waffle.resolveFootprint ? Waffle.resolveFootprint(expected, item) : expected.footprint;
    const matchedFp = wantFp && resolvedFp && String(resolvedFp.name || "").trim().toLowerCase() === wantFp.toLowerCase() ? resolvedFp : null;
    const expFpName = wantFp ? (matchedFp?.name?.trim() || wantFp) : String(expected.footprintName || resolvedFp?.name || "").trim();
    if (expFpName !== String(observed.footprintName || "").trim()) return false;
    const expGate = Waffle.gate(expected.symbol, item), obsGate = Waffle.gate(observed.symbol, item);
    const ep = expGate.pins || [], op = obsGate.pins || [];
    if (ep.length !== op.length) return false;
    const elecCode = globalThis.WaffleAltiumRecords?.pinElectricalCode || (v => String(v || "passive").toLowerCase());
    const normSwap = v => { const s = v == null ? "" : String(v).trim(); return s === "0" ? "" : s; };
    for (let k = 0; k < ep.length; k++) {
      const a = ep[k], b = op[k];
      const aPartGroup = normSwap(a.partSwapGroup), bPartGroup = normSwap(b.partSwapGroup);
      const aPartSeq = aPartGroup ? normSwap(a.partSwapSeq) : "", bPartSeq = bPartGroup ? normSwap(b.partSwapSeq) : "";
      if (String(a.number ?? "") !== String(b.number ?? "") || String(a.name || "") !== String(b.name || "") ||
          !!a.hidden !== !!b.hidden || elecCode(a.electrical) !== elecCode(b.electrical) ||
          normSwap(a.swapGroup ?? a.pinGroup) !== normSwap(b.swapGroup ?? b.pinGroup) ||
          aPartGroup !== bPartGroup || aPartSeq !== bPartSeq ||
          Math.abs(a.x - b.x) > tol || Math.abs(a.y - b.y) > tol) return false;
    }
    const expShapes = (expGate.shapes || []).filter(s => !Waffle.isPinText(s));
    const obsShapes = (obsGate.shapes || []).filter(s => !Waffle.isPinText(s));
    if (expShapes.length && !obsShapes.length) return false;
    if (expShapes.length) {
      const eb = Waffle.bounds(Waffle.symbolPoints({...expGate, shapes: expShapes}));
      const ob = Waffle.bounds(Waffle.symbolPoints({...obsGate, shapes: obsShapes}));
      if (!eb || !ob || !equal(eb, ob, Math.max(tol, 0.02))) return false;
    }
    return true;
  }
  // The document as the copy should have it once the records of removed parts are gone.
  function withoutRemoved(doc,renamed,removedParts) {
    const out = (renamed?.size || removedParts?.size) && doc.pcbDrawing?.annotations ? {...doc, pcbDrawing: projectAnnotations(doc.pcbDrawing, null, renamed, removedParts)} : doc;
    if (!removedParts?.size || !Array.isArray(doc.bodyModels)) return out;
    const byId = new Map(doc.bodyModels.map(a => [a.id, a]));
    const order = sr => {
      const key = renamed?.get(sr) || sr;
      const m = /^(?:shapebased)?componentbodies6\/data#(\d+)$/.exec(key || "");
      return m ? (key.startsWith("shape") ? 1e9 : 0) + Number(m[1]) : 2e9;
    };
    const stepBodies = [...(doc.bodies3d || []), ...doc.items.flatMap(i => i.bodies3d || [])]
      .filter(b => b.type === "step" && !b.footprintModel && b.modelId && byId.has(b.modelId))
      .sort((a, b) => order(a.sourceRecord) - order(b.sourceRecord));
    const kept = [], seenIds = new Set(), firstOwner = new Map();
    for (const b of stepBodies) {
      if (seenIds.has(b.modelId)) continue;
      seenIds.add(b.modelId);
      const orig = byId.get(b.modelId), canon = orig.assetId || orig.id;
      const next = {...orig};
      if (firstOwner.has(canon)) {
        delete next.zlib; delete next.stepText; delete next.model;
        next.assetId = firstOwner.get(canon);
      } else {
        firstOwner.set(canon, orig.id);
        if (orig.assetId) {
          const target = byId.get(orig.assetId);
          if (target?.zlib) next.zlib = target.zlib;
          if (target?.stepText !== undefined) next.stepText = target.stepText;
          if (target?.model) next.model = target.model;
          delete next.assetId;
        }
      }
      kept.push(next);
    }
    const {bodyModels, ...rest} = out;
    return kept.length ? {...out, bodyModels: kept} : rest;
  }
  // The copy as read, its parts in the drawings the board has. Altium has every bottom footprint turned over top to bottom, so one
  // turned over here, or added from another program's drawing, reads back half a turn round (Waffle.pcbMirror.turned).
  function inBoardDrawings(reopened,doc,defs,recordOf) {
    const M=Waffle.pcbMirror,turned=new Set(doc.items.filter(i=>i.kind==="part"&&M.turned(defs.get(i.def),defs,i)).map(recordOf));
    if(!turned.size)return reopened;
    const own=new Map(reopened.defs),annotations={...reopened.doc.pcbDrawing?.annotations},items=reopened.doc.items.map(i=>{
      if(!turned.has(i.sourceRecord))return i;
      const def=own.get(i.def),{item,footprint}=M.framed(i,Waffle.placedFootprint(reopened.defs,i,reopened.doc),def,reopened.defs,true);
      if(annotations[i.sourceRecord])annotations[i.sourceRecord]=M.labelsTurned(annotations[i.sourceRecord]);
      own.set(def.id+" turned",{...def,footprint});
      return {...item,def:def.id+" turned"};
    });
    return {...reopened,defs:own,doc:{...reopened.doc,items,...(reopened.doc.pcbDrawing&&{pcbDrawing:{...reopened.doc.pcbDrawing,...(reopened.doc.pcbDrawing.annotations&&{annotations})}})}};
  }
  // appended: item id -> its new record (a schematic {record, role}, a board record key); renamed: a
  // board/schematic record key -> the key it has in the copy, after records before it were removed.
  function verifyResult(doc,defs,reopened,appended,storedRepours,renamed,unions,flippedParts,removedParts,baseDoc,project,extra={}) {
    const {removedRefs,rotatedParts,addedParts}=extra;
    const addedPartRecords = new Set();
    for (const partId of addedParts || []) {
      const rec = appended?.get(partId);
      if (typeof rec === "string") addedPartRecords.add(rec);
    }
    const rotatedKeys = new Set();
    for (const k of rotatedParts || []) rotatedKeys.add(renamed?.get(k) || k);
    if (doc.kind === "pcb") reopened = inBoardDrawings(reopened, doc, defs, i => appended?.get(i.id) || renamed?.get(i.sourceRecord) || i.sourceRecord);
    verifyDocument(reopened.doc, withoutRemoved(doc,renamed,removedParts), storedRepours, null, null, null, project, {
      baseDoc, removedRefs, rotatedKeys, addedPartRecords, allowAddedModels: addedPartRecords.size > 0 ? "before" : false
    });
    const keyed=index(reopened.doc),shown=new Map();
    const bridges=items=>items.filter(WaffleSchPatch.portBridge).map(sourceKey).sort(), bridged=bridges(doc.items), rebridged=bridges(reopened.doc.items), renamedPairs=[];
    let resettled=!equal(bridged,rebridged);
    if(keyed.size-rebridged.length!==doc.items.length-bridged.length)throw Error("Reopening the copy changed the number of projected objects.");
    const baseUnions = new Set((baseDoc?.items || []).map(x => x.unionId).filter(Boolean));
    const verifiedUnions = new Map(), seenActualUnions = new Set();
    const actualBodyModels = doc.kind === "pcb" && addedPartRecords.size ? new Map((reopened.doc.bodyModels || []).map(m => [m.id, m])) : null;
    for(const i of doc.items){
      const newRecord=appended?.get(i.id),key=sourceKey(i);
      const actual=keyed.get(typeof newRecord==="string"?newRecord:newRecord?sourceKey({schSource:newRecord}):renamed?.get(key)||key);
      if(WaffleSchPatch.portBridge(i)&&!actual)continue;
      const isRotated = rotatedParts?.has(key) || (!!newRecord && i.kind === "part" && doc.kind === "pcb" && Math.abs(((i.angle || 0) % 90 + 90) % 90) > 1e-6);
      const tol = isRotated ? rotationTickTolerance : (newRecord && i.kind === "part" && doc.kind === "pcb" ? 2 * tickTolerance : tickTolerance);
      // An object drawn in Waffle acquires source styling on its first native export.
      const ignored = new Set(itemFields);
      let expectedItem = i;
      if (newRecord && !i.schPaint) ignored.add("schPaint");
      // A new automatic junction is written as an Altium junction, which has no such mark (sch-patch.js).
      if (newRecord && i.kind === "junction") ignored.add("auto");
      if (newRecord && i.kind === "part" && doc.kind === "schematic") {
        for (const f of ["refAt", "valueAt", "showRef", "showValue", "paramShow", "parameters", "altiumSourceId"]) if (!Object.hasOwn(i, f)) ignored.add(f);
        ignored.add("footprintName");
        if (!i.mirror && !actual?.mirror) ignored.add("mirror");
        if (Waffle.partDisplayMode) {
          if (actual && Waffle.partDisplayMode(i) !== Waffle.partDisplayMode(actual))
            throw Error("Reopening the copy did not reproduce display mode of "+describe(i)+". No file was written.");
          ignored.add("displayMode"); ignored.add("alt");
        }
        const expDef = defs.get(i.def);
        if (expDef?.symbol?.parts > 1) {
          const wantGate = i.unit || i.part || 1;
          if (actual?.schPaint?.designatorUnit != null && actual.schPaint.designatorUnit !== wantGate)
            throw Error("Reopening the copy did not reproduce gate "+wantGate+" of "+describe(i)+". No file was written.");
          ignored.add("unit"); ignored.add("part");
        }
      }
      if (newRecord && i.kind === "part" && doc.kind === "pcb") {
        ignored.add("hiddenBoardLabels"); ignored.add("boardLabels"); ignored.add("altiumSourceId"); ignored.add("altiumSourcePath"); ignored.add("footprintName");
        for (const f of ["showRef", "showValue", "designator", "refAt", "valueAt"]) if (!Object.hasOwn(i, f)) ignored.add(f);
        // Without nets of its own a part takes those of its footprint's pads. The reader names a part without a value by its footprint.
        const fp = Waffle.placedFootprint(defs, i, doc);
        if (!i.value && fp && [fp.name, readName(fp.name, doc.sourceRecordVersion > 0)].includes(actual?.value)) ignored.add("value");
        for (const f of ["ref", "value"]) if (i[f] && actual && actual[f] !== i[f] && readText(i[f], doc.sourceRecordVersion > 0) === actual[f]) ignored.add(f);
        if (!i.pinNets) expectedItem = {...i, pinNets: Object.fromEntries((fp?.pads || []).filter(p => p.number && p.net).map(p => [p.number, p.net]))};
      }
      let actualItem = actual ? sourceItemProjection(actual, i) : null;
      if (actualItem?.kind === "pad") actualItem = readPad(actualItem, i);
      const expectedDef = i.kind === "part" ? defs.get(i.def) : null;
      if (actualItem) shown.set(actual, actualItem);
      if (actualItem && doc.kind === "schematic" && !newRecord) {
        const own = WaffleSchPatch.ownRecord(i), its = WaffleSchPatch.ownRecord(actualItem);
        if (own !== i || its !== actualItem) {
          resettled ||= !equal(i.points || [i.x, i.y], actualItem.points || [actualItem.x, actualItem.y], tol);
          [expectedItem, actualItem] = [own, its];
        }
        // A pair's name comes from its nets, so in the copy it follows a label that was renamed.
        for (const f of ["signal", "diffPair"]) if (i[f] && actualItem[f] && i[f] !== actualItem[f]) {
          renamedPairs.push(i[f] + " is " + actualItem[f]); ignored.add(f);
        }
      }
      if (actualItem && i.kind === "part") {
        if (newRecord && doc.kind === "pcb") {
          const expectedFp = Waffle.resolveFootprint ? Waffle.resolveFootprint(expectedDef, i) : expectedDef?.footprint;
          const inheritedFp = !(Array.isArray(i.bodies3d) && i.bodies3d.length), expectedBodies = inheritedFp ? expectedFp?.bodies3d : i.bodies3d;
          if (expectedBodies?.length) {
            const side = i.layer === "Bottom" ? "Bottom" : "Top", fpModels = new Map((expectedFp?.bodyModels || []).map(m => [m.id, m]));
            const projectedBodies = expectedBodies.map(b => {
              const sideFlipped = side !== (b.ownerSide || side), mirrorX = sideFlipped !== !!i.mirror;
              if (mirrorX) { const out = projectBody(b, true, null); return sideFlipped ? out : {...out, side: b.side || side, ownerSide: side}; }
              return sideFlipped ? {...b, side: b.side === "Bottom" ? "Top" : "Bottom", ownerSide: side} : b;
            });
            if (!equalBodies(projectedBodies, actualItem.bodies3d, tol, 0.0011, true, (e, a) => checkFpStepModel(e, a, fpModels, actualBodyModels, inheritedFp)))
              throw Error("Reopening the copy did not reproduce 3D bodies of "+describe(i)+". No file was written.");
            ignored.add("bodies3d");
          }
        } else if (Array.isArray(i.bodies3d) && Array.isArray(actualItem.bodies3d) && i.bodies3d.length === actualItem.bodies3d.length) {
          const flipped = flippedParts?.has(key);
          if (renamed?.size && !newRecord) expectedItem = {...expectedItem, bodies3d: expectedItem.bodies3d.map(b => projectBody(b, false, renamed))};
          if (flipped) actualItem = {...actualItem, bodies3d: actualItem.bodies3d.map(b => projectBody(b, true, null))};
          if (!equalBodies(expectedItem.bodies3d, actualItem.bodies3d, tol, isRotated || newRecord ? 0.0011 : 1e-9, !!newRecord))
            throw Error("Reopening the copy did not reproduce 3D bodies of "+describe(i)+". No file was written.");
          ignored.add("bodies3d");
        }
      }
      if (actualItem && unions?.has(i.unionId)) {
        if (!actualItem.unionId || baseUnions.has(actualItem.unionId))
          throw Error("Reopening the copy did not reproduce "+describe(i)+". No file was written.");
        if (!verifiedUnions.has(i.unionId)) {
          if (seenActualUnions.has(actualItem.unionId)) throw Error("Reopening the copy merged separate unions. No file was written.");
          verifiedUnions.set(i.unionId, actualItem.unionId); seenActualUnions.add(actualItem.unionId);
        } else if (verifiedUnions.get(i.unionId) !== actualItem.unionId) {
          throw Error("Reopening the copy split a union. No file was written.");
        }
        actualItem = {...actualItem, unionId: i.unionId};
      }
      if(!actualItem || !equal(without(expectedItem,ignored),without(actualItem,ignored),tol)){
        const directive=new Set([...ignored,"signal","polarity","diffPair","netClass","tags"]);
        throw Error(actualItem && equal(without(expectedItem,directive),without(actualItem,directive),tol)
          ? "After these edits the Altium directive on "+describe(i)+" would no longer give it the same net class or differential pair. Undo the last change of its place or net name, or export as KiCad / Save as Waffle project."
          : "Reopening the copy did not reproduce "+describe(i)+". No file was written.");
      }
      if(i.kind==="part"){
        const expected=defs.get(i.def),observed=reopened.defs.get(actual.def);
        if (newRecord) {
          const expFp = Waffle.placedFootprint(defs, i, doc);
          const ok = doc.kind === "pcb"
            ? equalAddedPcbFootprint(expFp, observed?.footprint, i.layer === "Bottom" ? "Bottom" : "Top", tol, i.pinNets, doc.sourceLayerVersion === 1, doc.sourceRecordVersion > 0)
            : equalAddedSchSymbol(expected, observed, i, tol);
          if (!ok) throw Error("Reopening the copy changed the library geometry of "+describe(i)+". No file was written. Undo the last edit of this part or its footprint, or export as KiCad / Save as Waffle project.");
        } else {
          const wanted=geometry(expected,doc.kind,observed,i.pinNets);
          if(!equal(wanted,readPads(geometry(observed,doc.kind,expected,i.pinNets),wanted),tol))throw Error("Reopening the copy changed the library geometry of "+describe(i)+". No file was written. Undo the last edit of this part or its footprint, or export as KiCad / Save as Waffle project.");
        }
      }
    }
    if(resettled)WaffleSchPatch.checkNets(doc,defs,{...reopened.doc,items:reopened.doc.items.map(i=>shown.get(i)||i)},reopened.defs);
    return renamedPairs.length?["Altium names a differential pair after its nets, so in the copy "+[...new Set(renamedPairs)].sort().join(", ")+"."]:[];
  }
  // The texts of the parts added to a board whose import has no exact texts: read again with them, where one has more than
  // printable ASCII or a name is spelled another way.
  function verifyAddedTexts(doc,defs,addedParts,appended,exactDoc) {
    if(doc.kind!=="pcb"||doc.sourceRecordVersion>0)return;
    const parts=doc.items.filter(i=>addedParts.has(i.id)).map(i=>({i,texts:addedTexts(i,Waffle.placedFootprint(defs,i,doc))}))
      .filter(({texts})=>texts.some((s,k)=>/[^\x20-\x7e]/.test(s)||k===2&&readName(s,false)!==s));
    if(!parts.length)return;
    const exact=exactDoc(), byRecord=new Map(exact.doc.items.filter(i=>i.kind==="part").map(i=>[i.sourceRecord,i]));
    for(const {i,texts} of parts){
      const actual=byRecord.get(appended.get(i.id)), read=addedTexts(actual,exact.defs.get(actual?.def)?.footprint);
      if(!i.value&&read[1]===texts[2])read[1]="";
      if(!equal(texts,read))throw Error("Reopening the copy did not reproduce the texts of "+describe(i)+". No file was written.");
    }
  }
  // After an edit, the pour engine's fill for each polygon whose stored islands it no longer matches
  // (WafflePolygonPour.outputCopper, as the KiCad writer saves it). The board adapter writes those
  // islands in place of the stored ones; a polygon it cannot write keeps its stored fill, named here.
  // poured: the document as the editor holds it, whose fill the outputs plot; doc: its source projection.
  function refills(base,poured,doc,defs,project) {
    const engine=globalThis.WafflePolygonPour, archive=globalThis.WafflePCBPours, none={fill:[],owners:new Set(),stale:[]};
    if(doc.kind!=="pcb" || !base.doc.pcbDrawing?.pours?.some(r=>r.polygon!=null))return none;
    if(!engine || !archive)return {...none,stale:["the pour engine is not loaded"]};
    // Without the project the engine cannot read the board's rules, so its fill would not be the outputs' fill.
    const fillBlocked = globalThis.WafflePCBPatch?.canWritePolygonFills?.(base.streams);
    if (!project || fillBlocked) return {...none, stale: [fillBlocked || "the project's design rules were not given"]};
    // The stored fill was signed over the layer names of the file, which these definitions no longer have beside their keys.
    const names=new Map(project.library.map(d=>[d.id,d.layerSpellings]));
    defs=new Map([...defs].map(([id,d])=>[id,names.get(id)?{...d,layerSpellings:names.get(id)}:d]));
    let current;
    try{current=engine.outputCopper(poured,defs,{project,evaluatedOnly:true});}
    catch(error){return {...none,stale:[error.message]};}
    if(!current.regions)return {...none,stale:["the fill is still being computed"]};
    const key=r=>[r.layer,r.net||"",r.count,r.data].join("\u0000"),group=regions=>{
      const out=new Map();
      for(const r of regions)if(r.polygon!=null){if(!out.has(r.polygon))out.set(r.polygon,[]);out.get(r.polygon).push(r);}
      return out;
    };
    const stored=group(base.doc.pcbDrawing.pours),filled=group(current.regions),result={fill:[],owners:new Set(),stale:[],regions:filled},trackPours=new Set(doc.items.map(i=>i.sourcePour).filter(v=>v!=null));
    for(const p of doc.items.filter(i=>i.kind==="polygon")){
      const a=(stored.get(p.id)||[]).map(key),b=(filled.get(p.id)||[]).map(key);
      if(a.length===b.length && a.every((k,i)=>k===b[i]))continue;
      // Internal split planes have no stored Regions6 records in Altium and are maintained from plane outlines.
      if(p.powerPlane && !a.length)continue;
      const m=/^polygons6\/data#(0|[1-9]\d*)$/.exec(p.sourceRecord||"");
      // A hatched pour is drawn with tracks the board adapter does not regenerate.
      if(!m || trackPours.has(p.id)){result.stale.push(describe(p)+" is drawn with tracks");continue;}
      if(!a.length){result.stale.push(describe(p)+" has no stored fill record");continue;}
      result.fill.push({index:Number(m[1]),polygon:p.id,regions:(filled.get(p.id)||[]).map(r=>archive.nativeContours(r))});
      result.owners.add(p.id);
    }
    return result;
  }
  function verifyFill(reopened,refill) {
    const key=r=>[r.layer,r.net||"",r.count,r.data].join("\u0000"),savedByPoly=new Map();
    for(const r of reopened.doc.pcbDrawing?.pours||[])if(r.polygon!=null){let l=savedByPoly.get(r.polygon);if(!l)savedByPoly.set(r.polygon,l=[]);l.push(key(r));}
    for(const id of refill.owners){
      const saved=savedByPoly.get(id)||[],want=(refill.regions.get(id)||[]).map(key);
      if(saved.length!==want.length || saved.some((k,i)=>k!==want[i]))throw Error("Reopening the copy did not reproduce the fill of polygon "+id+". No file was written.");
    }
  }
  function bindingFingerprint(doc) {
    // Bind the reviewed state, including geometry and IDs. A dialog or a worker
    // can yield to another edit between planning and committing the link.
    return WaffleSourceFile.sha256(new TextEncoder().encode(JSON.stringify(doc)));
  }
  function bindLegacy(doc,defs,base,digest) {
    const original=base.doc;
    if(doc.items.some(sourceKey) || doc.items.length!==original.items.length)throw Error("This older import differs from the original. Link an unedited revision or reimport the original to enable Altium copies.");
    const identities=doc.items.map((i,n)=>{
      const b=original.items[n];
      if(!sourceKey(b)||!equal(without(i,itemFields),without(sourceItemProjection(b,i),itemFields)))throw Error("This older import has edited or reordered objects. Link an unedited revision or reimport the original.");
      if(i.kind==="part")assertDefinition(base.defs.get(b.def),defs.get(i.def),describe(i));
      return b.sourceRecord?{id:i.id,sourceRecord:b.sourceRecord}:{id:i.id,schSource:b.schSource};
    });
    const binding={sha256:digest,identities,documentFingerprint:bindingFingerprint(doc)};
    // The earliest importer did not project the Altium rule stream. Restore
    // it from the verified original when upgrading the project's source link.
    if(doc.sourceRules===undefined && original.sourceRules)binding.sourceRules=original.sourceRules.slice();
    return binding;
  }
  function applyBinding(doc,binding) {
    if(doc.sourceSha256 || binding.identities.length!==doc.items.length || !/^[0-9a-f]{64}$/.test(binding.sha256) || binding.documentFingerprint!==bindingFingerprint(doc))throw Error("Source link is stale. Select the original again.");
    const seen=new Set();
    for(let n=0;n<doc.items.length;n++){
      const identity=binding.identities[n],key=sourceKey(identity);
      if(doc.items[n].id!==identity.id || sourceKey(doc.items[n]) || !key || seen.has(key))throw Error("The document changed during review.");
      seen.add(key);
    }
    for(let n=0;n<doc.items.length;n++){ const id=binding.identities[n]; if(id.sourceRecord)doc.items[n].sourceRecord=id.sourceRecord; else doc.items[n].schSource={...id.schSource}; }
    if(binding.sourceRules)doc.sourceRules=binding.sourceRules.slice();
    doc.sourceSha256=binding.sha256;
  }
  function revertBlockers(doc, library, base, blockers) {
    const dropIds = new Set(), revertMap = new Map(), defReverts = new Map(), restores = [];
    for (const b of blockers) {
      if (b.kind === "drop-item") dropIds.add(b.id);
      else if (b.kind === "revert-item" && b.after) revertMap.set(b.after.id, b);
      else if (b.kind === "revert-def" && b.after) defReverts.set(b.after.def, b.original.def);
      else if (b.kind === "restore-removal" && b.original) restores.push(b);
      else return null;
    }
    const nextDefs = new Map(library.map(d => [d.id, d])), items = [], usedIds = new Set();
    const ensureDef = (defId, baseDefId, overwrite = false) => { const src = base.defs.get(baseDefId); if (src && (overwrite || !nextDefs.has(defId))) nextDefs.set(defId, Waffle.definitionGeometry({...Waffle.clone(src), id: defId})); };
    for (const [defId, baseDefId] of defReverts) ensureDef(defId, baseDefId, true);
    let nextDrawing = doc.pcbDrawing;
    const restoreItem = (entry, id) => {
      const orig = entry.original, defId = entry.restoreDefId || orig.def, key = orig?.sourceRecord;
      if (orig.kind === "part") ensureDef(defId, orig.def);
      if (key && base.doc.pcbDrawing?.annotations) {
        if (nextDrawing === doc.pcbDrawing) nextDrawing = doc.pcbDrawing ? {...doc.pcbDrawing, annotations: {...doc.pcbDrawing.annotations}} : undefined;
        if (nextDrawing) { if (Object.hasOwn(base.doc.pcbDrawing.annotations, key)) nextDrawing.annotations[key] = Waffle.clone(base.doc.pcbDrawing.annotations[key]); else delete nextDrawing.annotations[key]; }
      }
      return {...Waffle.clone(orig), id, ...(orig.kind === "part" ? {def: defId} : {})};
    };
    for (const item of doc.items) if (!dropIds.has(item.id)) { const rev = revertMap.get(item.id); items.push(rev ? restoreItem(rev, item.id) : item); usedIds.add(item.id); }
    let nextSeq = 1;
    for (const r of restores) {
      let id = r.restoreId && !usedIds.has(r.restoreId) ? r.restoreId : (!usedIds.has(r.original.id) ? r.original.id : "");
      while (!id || usedIds.has(id)) id = "restored-" + (nextSeq++);
      usedIds.add(id); items.push(restoreItem(r, id));
    }
    return {doc: {...doc, items, ...(nextDrawing !== undefined ? {pcbDrawing: nextDrawing} : {})}, library: [...nextDefs.values()]};
  }
  function formatBlockerError(messages, acceptedCount = 0) {
    const unique = [...new Set(messages)];
    let text = unique[0] || "This document has edits that cannot be written to the Altium source format.";
    if (unique.length > 1) text += "\nAlso blocked: " + unique.slice(1).join(" ");
    return acceptedCount > 0 ? text + "\n" + acceptedCount + " accepted edit" + (acceptedCount === 1 ? "" : "s") + " can still be written separately." : text;
  }
  function prepare(doc,library,originalBytes,{provenance = undefined,project = undefined,isolate = false} = {}) {
    const ext=doc.kind==="pcb"?"PcbDoc":"SchDoc", fileName=doc.sourceName;
    if(!fileName || !fileName.toLowerCase().endsWith("."+ext.toLowerCase()))throw Error("Select a document imported from an Altium binary source.");
    const digest=WaffleSourceFile.sha256(originalBytes);
    if(doc.sourceSha256 && digest!==doc.sourceSha256)throw Error("The selected file differs from the imported original (SHA-256 mismatch). Select the original revision.");
    const base=readSource(fileName,doc,originalBytes,{cache:true,digest});
    const normalizedLib = library.map(Waffle.definitionGeometry);
    const storedRepours=doc.sourceSha256===digest ? verifiedNativeRepours(project,doc.id) : new Set();
    if(!doc.sourceSha256){
      let legacyDoc = doc, legacyLib = normalizedLib;
      if (provenance) ({doc:legacyDoc,library:legacyLib}=nativeSourceProjection(base,doc,normalizedLib,digest,provenance,storedRepours));
      const legacyBase = legacyDoc.kind==="pcb" ? alignMeanders(base.doc,legacyDoc) : base.doc;
      verifyDocument(legacyBase,legacyDoc.sourceRules===undefined?{...legacyDoc,sourceRules:legacyBase.sourceRules}:legacyDoc,undefined,undefined,undefined,undefined,project);
      const binding = bindLegacy(legacyDoc,refs(legacyLib),base,digest); binding.documentFingerprint = bindingFingerprint(doc); return {binding};
    }
    function executeOnce(targetDoc, targetLib, collect) {
      let activeDoc = targetDoc, activeLib = targetLib, restoreMeta = null;
      const projectionBlockers = [];
      if (provenance) {
        const proj = nativeSourceProjection(base, activeDoc, activeLib, digest, provenance, storedRepours, collect ? projectionBlockers : null);
        if (projectionBlockers.length) return {ok:false,blockers:projectionBlockers};
        activeDoc = proj.doc; activeLib = proj.library; restoreMeta = proj.restoreMeta || null;
      }
      const currentDefs=refs(activeLib), restoreIdFor = orig => restoreMeta?.missingBindings.get(sourceKey(orig));
      const restoreDefFor = (orig, after) => orig?.kind !== "part" ? undefined : after
        ? (d => restoreMeta ? (d?.mirrorOf && restoreMeta.libraryIds.has(d.mirrorOf) ? d.mirrorOf : restoreMeta.libraryIds.has(after.def) ? after.def : restoreMeta.origDefFor(orig)) : (d?.mirrorOf || after.def))(currentDefs.get(after.def))
        : (restoreMeta ? (restoreMeta.definitions.get(orig.def) || restoreMeta.origDefFor(orig)) : orig.def);
      if(base.legacyRecords?.size)activeDoc={...activeDoc,items:activeDoc.items.map(i=>base.legacyRecords.has(i.id)?{...i,sourceRecord:base.legacyRecords.get(i.id)}:i)};
      const beforeDoc = activeDoc.kind==="pcb" ? alignMeanders(base.doc,activeDoc) : base.doc;
      const before=index(beforeDoc), diagnostics=[];
      if(activeDoc.kind==="schematic")activeDoc=WaffleSchPatch.asRecorded(activeDoc,i=>before.get(sourceKey(i)),project,diagnostics);
      const blockers=[], additions=[], edits=[], footprintPadEdits=[], flippedParts=new Set(), rotatedParts=new Set(), current=new Map(), originalById=new Map();
      const record=entry=>{ if (collect) blockers.push(entry); else throw Error(entry.message); };
      for (const i of activeDoc.items) {
        const key=sourceKey(i);
        if (!key && !Object.hasOwn(i,"schSource") && !Object.hasOwn(i,"sourceRecord") && appendable[activeDoc.kind]?.has(i.kind)) {
          additions.push(i); continue;
        }
        if (!key && activeDoc.kind==="pcb" && i.kind==="part") { record({kind:"drop-item",id:i.id,message:footprintChange("added",i)}); continue; }
        if (!key) { record({kind:"drop-item",id:i.id,message:"The document contains a new or unlinked "+describe(i)+". Added "+i.kind+"s require KiCad or Waffle export."}); continue; }
        if (current.has(key)) throw Error("Two objects claim the same Altium source record ("+describe(i)+"). The copy cannot be matched uniquely.");
        current.set(key,i);
      }
      // Board adapter writes removed routing and removed footprints; schematic adapter writes removed parts.
      const removals=[];
      for (const [key, item] of before) if (!current.has(key)) {
        if (activeDoc.kind!=="pcb" && !(activeDoc.kind==="schematic" && item.kind==="part" && item.schSource?.role==="part")) {
          record({kind:"restore-removal",original:item,restoreId:restoreIdFor(item),restoreDefId:restoreDefFor(item,null),message:describe(item)+" was added or removed without a matching record. Removed "+item.kind+"s cannot be written to this Altium source format yet. Undo this change, or export as KiCad / Save as Waffle project."});
          continue;
        }
        removals.push(item);
      }
      const removedParts=new Set(removals.filter(i=>i.kind==="part"&&i.sourceRecord).map(i=>i.sourceRecord));
      const removedRefs=new Set(removals.filter(i=>i.kind==="part"&&i.ref).map(i=>i.ref));
      const addedParts=new Set(additions.filter(i=>i.kind==="part").map(i=>i.id));
      const inner=activeDoc.kind==="pcb"?innerCount(activeDoc,currentDefs):0;
      for(const [key,after] of current){
        const original=before.get(key);
        if(!original || original.kind!==after.kind){
          record(original ? {kind:"revert-item",original,after,restoreDefId:restoreDefFor(original,after),message:"A source record was replaced or could not be matched: "+describe(after)+". Revert that object, or export as KiCad / Save as Waffle project."} : {kind:"fatal",message:"A source record was replaced or could not be matched: "+describe(after)+"."});
          continue;
        }
        originalById.set(after.id, original);
        const raw=sourceItemProjection(original,after);
        if(raw.kind==="part"){
          const beforeSide=raw.layer==="Bottom"?"Bottom":"Top",afterSide=after.layer==="Bottom"?"Bottom":"Top";
          const flipped=beforeSide!==afterSide;
          const baseDef=base.defs.get(raw.def),afterDef=currentDefs.get(after.def);
          if (activeDoc.kind === "pcb") {
            const delta = ((((after.angle || 0) - (flipped ? -(raw.angle || 0) : (raw.angle || 0))) % 360) + 360) % 360;
            const q = Math.round(delta / 90) % 4;
            if (Math.abs(delta - q * 90) > 1e-6) rotatedParts.add(key);
          }
          try {
            let expectedDef;
            if(flipped){
              if(!baseDef?.footprint||!afterDef?.footprint)throw Error("The library definition for "+describe(after)+" differs from the source. Restore its source symbol or footprint, or export as KiCad.");
              expectedDef={...baseDef,footprint:Waffle.pcbMirror.footprint(sourceFootprint(baseDef.footprint,afterDef.footprint),inner)};
              flippedParts.add(key);
            }else{
              if(afterDef?.mirrorOf)throw Error("The library definition for "+describe(after)+" differs from the source. Restore its source symbol or footprint, or export as KiCad.");
              expectedDef=baseDef;
            }
            try {
              assertDefinition(expectedDef,afterDef,describe(after));
            } catch (defErr) {
              // Allow in-place edits to component-owned PCB pads while keeping all non-pad footprint geometry strict.
              const bp=expectedDef?.footprint?.pads,ap=afterDef?.footprint?.pads;
              if (activeDoc.kind==="pcb" && Array.isArray(bp) && Array.isArray(ap) && bp.length===ap.length) {
                const withEditedPads={...expectedDef,footprint:{...expectedDef.footprint,pads:ap}};
                assertDefinition(withEditedPads,afterDef,describe(after));
                let padOrdinal=0;
                for (let k=0;k<bp.length;k++) {
                  if (bp[k].kind==="via"||ap[k].kind==="via") {
                    if (!equal(bp[k],ap[k])) throw defErr;
                    continue;
                  }
                  const projectedPad=sourcePadProjection(bp[k],ap[k]);
                  if (!equal(projectedPad,ap[k])) {
                    footprintPadEdits.push({componentSourceRecord:key,padIndex:padOrdinal,beforePad:projectedPad,afterPad:ap[k],beforePart:raw,afterPart:after});
                  }
                  padOrdinal++;
                }
              } else {
                throw defErr;
              }
            }
          } catch (err) {
            record(flipped ? {kind:"revert-item",original,after,restoreDefId:restoreDefFor(original,after),message:err.message} : {kind:"revert-def",original,after,message:err.message});
            continue;
          }
        }
        if(!equal(without(raw,itemFields),without(after,itemFields))){
          const previous={...raw,id:after.id};
          // Only send the adapter fields the editor actually changed. A saved/reopened
          // coordinate may be the canonical decimal representation of the original.
          for(const k of Object.keys(raw))if(equal(raw[k],after[k]))previous[k]=after[k];
          if(raw.kind==="part"){previous.def=after.def;previous.link=after.link;}
          edits.push({before:previous,after});
        }
      }
      const written=edits.length+additions.length+removals.length+footprintPadEdits.length;
      const adapter=activeDoc.kind==="pcb"?WafflePCBPatch:WaffleSchPatch;
      const refill=written&&!blockers.length?refills(base,targetDoc,activeDoc,refs(targetLib),project):{fill:[],owners:new Set(),stale:[]};
      const context={beforeDoc:base.doc,afterDoc:activeDoc,beforeDefs:base.defs,afterDefs:currentDefs,additions,removals,footprintPadEdits,fill:refill.fill,project};
      let plan={replacements:new Map(),changes:[],records:[]};
      if (written) {
        try { plan=adapter.plan(base.streams,edits,context); } catch (planErr) {
          let ok = false;
          if (refill.fill.length) try { plan = adapter.plan(base.streams, edits, {...context, fill: []}); refill.stale.push(planErr.message); refill.fill = []; refill.owners.clear(); ok = true; }
            catch { /* silent: probe (edits themselves failed; handle planErr below) */ }
          if (!ok) {
            if (!collect) throw planErr;
            const baseAfterItems = activeDoc.items.map(it => originalById.has(it.id) ? {...originalById.get(it.id), id: it.id} : it);
            const beforeItemsMap = new Map(base.doc.items.map(it => [sourceKey(it), it]));
            const empty = {beforeDoc:base.doc, afterDoc:activeDoc, beforeDefs:base.defs, afterDefs:currentDefs, additions:[], removals:[], footprintPadEdits:[], fill:[], project};
            const beforeCount = blockers.length;
            for (const e of edits) try { adapter.plan(base.streams, [e], {...empty, afterDoc:{...activeDoc, items:baseAfterItems.map(it => it.id === e.after.id ? e.after : it)}}); } catch (err) {
              const orig = beforeItemsMap.get(sourceKey(e.after)); blockers.push({kind:"revert-item", original:orig, after:e.after, ...(e.after?.kind==="part" ? {restoreDefId:restoreDefFor(orig, e.after)} : {}), message:err.message});
            }
            for (const f of footprintPadEdits) try { adapter.plan(base.streams, [], {...empty, footprintPadEdits:[f]}); } catch (err) {
              const orig = beforeItemsMap.get(f.componentSourceRecord); blockers.push(currentDefs.get(f.afterPart?.def)?.mirrorOf ? {kind:"revert-item", original:orig, after:f.afterPart, restoreDefId:restoreDefFor(orig, f.afterPart), message:err.message} : {kind:"revert-def", original:orig, after:f.afterPart, message:err.message});
            }
            for (const a of additions) try { adapter.plan(base.streams, [], {...empty, additions:[a]}); } catch (err) { blockers.push({kind:"drop-item", id:a.id, message:err.message}); }
            for (const r of removals) try { adapter.plan(base.streams, [], {...empty, removals:[r]}); } catch (err) { blockers.push({kind:"restore-removal", original:r, restoreId:restoreIdFor(r), restoreDefId:restoreDefFor(r, null), message:err.message}); }
            if (blockers.length === beforeCount) blockers.push({kind:"fatal", message:planErr.message});
          }
        }
      }
      if (blockers.length) return {ok:false,blockers};
      // An authored polygon edit can invalidate its fill as well. Report the edit
      // that the source adapter cannot represent before its derived copper mismatch.
      verifyDocument(beforeDoc,activeDoc,storedRepours,flippedParts,null,removedParts,project,{removedRefs,allowAddedModels:addedParts.size>0?"after":false});
      const bytes=WafflePCBPatch.writeStreams(base.file,plan.replacements);
      if(written){
        const forceModernArcs=activeDoc.kind==="pcb"&&addedParts.size>0&&plan.replacements.has("arcs6/data")&&!base.streams.has("arcs6/data");
        const reopened=readSource(fileName,activeDoc,bytes,{renamed:plan.renamed,forceModernArcs});
        diagnostics.push(...verifyResult(activeDoc,currentDefs,reopened,plan.appended,new Set([...storedRepours,...refill.owners]),plan.renamed,plan.unions,flippedParts,removedParts,beforeDoc,project,{removedRefs,rotatedParts,addedParts}));
        verifyAddedTexts(activeDoc,currentDefs,addedParts,plan.appended,()=>readSource(fileName,{...activeDoc,sourceRecordVersion:WafflePCB.recordVersion},bytes,{forceModernArcs}));
        verifyFill(reopened,refill);
        if(activeDoc.kind==="pcb"){
          diagnostics.push(...plan.notes||[]);
          if(refill.owners.size)diagnostics.push("The edited board’s pour fill was written for "+refill.owners.size+" polygon"+(refill.owners.size===1?"":"s")+", as Waffle pours it.");
          if(refill.stale.length)diagnostics.push("Altium’s stored pour fill is retained where it could not be written ("+refill.stale.join("; ")+"). Repour in Altium after opening the copy.");
          diagnostics.push("Altium’s connectivity cache and violation records are retained. Rerun DRC in Altium after opening the copy.");
        }else diagnostics.push(...WaffleSchPatch.checkCase(activeDoc,[...(project?.library||[]),...base.defs.values(),...activeLib],beforeDoc,project));
      }
      if(activeDoc.kind==="pcb")diagnostics.push("Waffle’s active rule overrides stay in the project. The copy retains the original Altium rule records.");
      const name=fileName.replace(/\.[^.]+$/,"").replace(/[\\/:*?"<>|\u0000-\u001f]/g,"-")+"-edited."+ext;
      return {ok:true,writtenCount:written,result:{name,bytes,changes:plan.changes,records:plan.records||[],lostPads:plan.lostPads,diagnostics,sourceSha256:digest}};
    }

    const first=executeOnce(doc, normalizedLib, true);
    if (first.ok) return first.result;

    const allBlockers=[...first.blockers];
    let candDoc=doc, candLib=normalizedLib, finalRes=null;
    for (let pass=0; pass<3; pass++) {
      const reverted=revertBlockers(candDoc, candLib, base, pass===0 ? first.blockers : finalRes.blockers);
      if (!reverted) break;
      candDoc=reverted.doc;
      candLib=reverted.library.map(Waffle.definitionGeometry);
      try {
        finalRes=executeOnce(candDoc, candLib, true);
      } catch (err) {
        allBlockers.push({kind:"fatal",message:err.message});
        finalRes=null;
        break;
      }
      if (finalRes.ok) break;
      allBlockers.push(...finalRes.blockers);
      if (finalRes.blockers.some(b=>b.kind==="fatal")) break;
    }
    const messages=allBlockers.map(b=>b.message);
    if (finalRes?.ok && finalRes.writtenCount > 0) {
      if (isolate) return {...finalRes.result, isolated:true, skipped:[...new Set(messages)]};
      const error=/** @type {any} */ (Error(formatBlockerError(messages, finalRes.writtenCount)));
      error.code="altium_copy_isolatable";
      error.canIsolate=true;
      error.blockers=[...new Set(messages)];
      error.acceptedCount=finalRes.writtenCount;
      throw error;
    }
    throw Error(formatBlockerError(messages, 0));
  }
  return {prepare,usedLibrary,applyBinding};
})();
