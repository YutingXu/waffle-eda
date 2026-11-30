"use strict";

// Plan against the exact original file. A Waffle project stores the source digest and
// record identities, so unknown Altium data need never be reconstructed from the editor.
globalThis.AtriumSourceCopy = (() => {
  const tickTolerance = 0.00000131; // Half an Altium coordinate tick, in millimetres, plus round-off.
  // Net identifier scope comes from the project manifest, outside the binary sheet or board.
  // The lock stamp says the source was read with its locks; the locks themselves are compared on every item,
  // and a copy whose locks were all removed reopens without the stamp.
  const editorFields = new Set(["id", "name", "grid", "notes", "netScope", "sourceName", "sourceProject", "sourceSha256", "schRestored", "sourcePourSignature",
    "items", "rules", "appliedSourceRuleRecords", "ruleCheckSelection", "sourceRuleChecks", "sourceLockVersion"]);
  // Copper certification records Waffle's current fill inputs. The source geometry and
  // every editable polygon field remain independently checked against the original.
  const itemFields = new Set(["id", "link", "def", "sourceRecord", "schSource", "copperBasis"]);
  const definitionFields = new Set(["id", "mirrorOf", "mirrorSig"]);

  function equal(a, b, tolerance=0) {
    if (a===b) return true;
    if (typeof a==="number" && typeof b==="number") return Math.abs(a-b)<=tolerance || a===Atrium.projectNumber(b) || b===Atrium.projectNumber(a);
    if (!a || !b || typeof a!=="object" || typeof b!=="object" || Array.isArray(a)!==Array.isArray(b)) return false;
    // Project geometry is the circular primitive. A saved projection and a regenerated
    // projection can use different chord counts or differ by a native coordinate tick.
    const arcs=a.arc?.kind==="arc" && b.arc?.kind==="arc" && Atrium.pathArc(a) && Atrium.pathArc(b);
    const rect=(a.kind==="path"||a.kind==="graphic") && a.kind===b.kind && a.closed && b.closed && a.fill && b.fill && !a.arc && !b.arc &&
      Array.isArray(a.points) && Array.isArray(b.points) && a.points.length===5 && b.points.length===5 &&
      equal(a.points[0],a.points[4],tolerance) && equal(b.points[0],b.points[4],tolerance);
    const sameRect=()=>[0,1,2,3].some(s=>[0,1,2,3].every(i=>equal(a.points[i],b.points[(i+s)%4],tolerance))||
      [0,1,2,3].every(i=>equal(a.points[i],b.points[(s-i+4)%4],tolerance)));
    const isArr=Array.isArray(a);
    const keys=isArr?Object.keys(a):Object.keys(a).filter(k=>a[k]!==undefined);
    const bCount=isArr?Object.keys(b).length:Object.keys(b).filter(k=>b[k]!==undefined).length;
    // An angle is periodic: a turned record is stored in [0, 360) whatever the editor's own spelling.
    const periodic=k=>typeof a[k]==="number" && typeof b[k]==="number" && (k==="angle" || a.kind==="arc" && (k==="start" || k==="end"));
    return keys.length===bCount && keys.every(k=>Object.hasOwn(b,k) && (isArr || b[k]!==undefined) && (arcs && k==="points" || rect && k==="points" && sameRect() ||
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

  function sameProofs(rows, retained, owners) {
    const M = globalThis.AtriumFormat2Model;
    const key = row => JSON.stringify([row.owner,row.id,row.recordKind,row.property]);
    const proofs = new Map();
    for (const row of retained || []) {
      if (!owners.has(row.owner)) continue;
      const k = key(row);
      proofs.set(k,proofs.has(k) ? null : row);
    }
    return rows.every(row=>{
      if (!owners.has(row.owner)) return true;
      const proof = proofs.get(key(row));
      return !!M.restoreResidual({...row,value:row.nativeValue},proof) &&
        BigInt(row.numerator)*BigInt(proof.denominator) === BigInt(proof.numerator)*BigInt(row.denominator);
    });
  }

  function nativeSourceProjection(base, target, library, digest, groups, repoured, blockers=null) {
    const sources = Array.isArray(groups) ? groups : [groups];
    const candidates = sources.filter(group=>
      group?.files?.some(file=>file.sha256 === digest && file.documents?.includes(target.id)));
    if (!candidates.length) return {doc:target,library};
    const review = !target.sourceSha256;
    if (candidates.length !== 1 || !review && target.sourceSha256 !== digest) throw Error("The original has no unique retained binding for this document.");
    const group = candidates[0], M = globalThis.AtriumFormat2Model, P = globalThis.AtriumTranslatorProvenance;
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
    const definitions = new Map(), flippedIds = new Set(), flippedKeys = new Set();
    const origDefFor = item => {
      const d = base.defs.get(item.def);
      return [...libraryIds].find(lid => { const x = library.find(lib => lib.id === lid); return x && !x.mirrorOf && (lid === item.def || (d && x.name === d.name && x.footprintName === d.footprintName)); }) || item.def;
    };
    const recordBlocker = entry => { if (blockers) blockers.push(entry); else throw Error(entry.message); };
    const items = base.doc.items.flatMap((item,i)=>{
      // An unlinked import can only propose the existing all-fields, in-order review.
      // No matching decision is committed until the caller explicitly applies its receipt.
      const key = sourceKey(item), id = review ? target.items[i].id : (bindings.get(key) || target.items.find(x => sourceKey(x) === key)?.id), after = targetItems.get(id);
      // Removed routing and removed footprints leave the projection (no item is bound to its record); the board adapter removes them.
      if (!after && !review && target.kind === "pcb" && /^(?:tracks6|arcs6|vias6|components6)\/data#\d+$/.test(item.sourceRecord || "") && item.sourcePour == null) return [];
      if (!after && !review && item.kind === "part") { recordBlocker({kind:"restore-removal",original:item,restoreId:missingBindings.get(key),restoreDefId:origDefFor(item),message:footprintChange("removed",item)}); return []; }
      if (!after) { recordBlocker({kind:"restore-removal",original:item,restoreId:missingBindings.get(key),message:describe(item)+" was added or removed (no unique retained record). Removed "+item.kind+"s cannot be written to this Altium source format yet. Undo this change, or export as KiCad / Save as Waffle Project."}); return []; }
      if (item.kind !== "part") return [{...item,id}];
      const afterDef = library.find(d=>d.id===after.def);
      const flipped = (after.layer === "Bottom") !== (item.layer === "Bottom");
      if (flipped) { flippedIds.add(id); if (item.sourceRecord) flippedKeys.add(item.sourceRecord); }
      const origId = flipped && afterDef?.mirrorOf && libraryIds.has(afterDef.mirrorOf) ? afterDef.mirrorOf : libraryIds.has(after.def) ? after.def : null;
      if (!origId || !libraryIds.has(origId))
        { recordBlocker({kind:"revert-item",original:item,after,restoreDefId:afterDef?.mirrorOf||origDefFor(item),message:"The source library binding for "+describe(after)+" changed. Restore its original component definition, or export as KiCad / Save as Waffle Project."}); return []; }
      if (definitions.has(item.def) && definitions.get(item.def) !== origId)
        { recordBlocker({kind:"revert-item",original:item,after,restoreDefId:origDefFor(item),message:"The source library binding for "+describe(after)+" changed. Restore its original component definition, or export as KiCad / Save as Waffle Project."}); return []; }
      definitions.set(item.def,origId);
      return [{...item,id,def:origId}];
    });
    if (blockers?.length) return {doc:target,library,blockers};
    if ([...definitions.values()].some(id=>!libraryIds.has(id))) throw Error("The source library binding changed. Restore the original component definition, or export as KiCad / Save as Waffle Project.");
    const original = {...alignedBase,id:target.id,items};
    const defs = [...base.defs.values()].filter(def=>definitions.has(def.id)).map(def=>({...def,id:definitions.get(def.id)}));
    const source = {...Atrium.project("Source",defs),documents:[original],signals:{signals:[],tags:[]}};
    const provenance = {version:1}, separated = P.separate(Atrium.clone(source),provenance);
    const native = M.fromEditor({model:separated,provenance},{encodeModel:raw=>raw});
    // The writer adopted the verified source fill (links, signatures). Unchanged fields restore that adopted original.
    if (original.pcbDrawing?.sourceFill && globalThis.AtriumPolygonPour) {
      original.pcbDrawing = Atrium.clone(original.pcbDrawing);
      AtriumPolygonPour.adoptSourceCopper(source);
      // Signatures are not stored natively: keep them only where the working copy has them.
      for (const key of ["pourSignatures","pourSignatureVersion"]) if (!Object.hasOwn(target.pcbDrawing || {},key)) delete original.pcbDrawing[key];
    }
    const owners = new Set([target.id,...defs.map(def=>def.id)]);
    const scope = group.precision;
    const hasResiduals = native.residuals.some(row=>owners.has(row.owner));
    if (hasResiduals && scope && (scope.version !== 1 || !scope.scopeId ||
        !scope.documents?.includes(target.id) || !sameProofs(native.residuals,scope.rows,owners)))
      throw Error("The retained precision does not match the selected Altium source. No copy was written.");
    const {project, members} = M.manifest(native.manifest);
    const files = new Map(native.files.map(row=>[row.path,row.file]));
    for (const ref of members) {
      const file = files.get(ref.path);
      if (ref.kind === "library") project.library.push(Atrium.definitionGeometry(M.library(file)));
      else project.documents.push(M.document(file,{name:ref.name,nativeAssets:true}));
    }
    const stored = P.toLegacy(project,review ? group : provenance), currentDefs = refs(library), originalDefs=refs(defs), restoredDefs = new Map();
    // A loaded companion supplies STEP text on demand. Authenticate it against the
    // same model reference as the native writer before treating it as unchanged.
    const models = new Map(native.models.map(row=>[row.ref.sha256,row.raw]));
    function resolved(saved,current) {
      const entries = new Map((current.bodyModels || []).map(a=>[a.id,a]));
      for (const asset of saved.bodyModels || []) {
        const loaded = entries.get(asset.id), raw = models.get(asset.model?.sha256);
        if (raw && typeof loaded?.stepText === "string") {
          const text = new TextDecoder().decode(raw);
          if (loaded.stepText !== text) throw Error("The bodyModels field changed. Its STEP bytes differ from the selected original.");
          asset.stepText = text;
        }
      }
      return saved;
    }
    for (const def of stored.library) {
      const current = currentDefs.get(def.id);
      if (current) {
        if (def.footprint && current.footprint) resolved(def.footprint,current.footprint);
        restoredDefs.set(def.id,fromNative(originalDefs.get(def.id),def,current));
      }
    }
    const inner = target.kind === "pcb" ? innerCount(target, currentDefs) : 0;
    for (const mirrorDef of library) {
      if (!mirrorDef.mirrorOf) continue;
      const storedBase = stored.library.find(d=>d.id===mirrorDef.mirrorOf), origBase = originalDefs.get(mirrorDef.mirrorOf);
      if (!storedBase?.footprint || !origBase?.footprint || !mirrorDef.footprint) continue;
      const mirOf = (d) => ({...d, id: mirrorDef.id, mirrorOf: d.id, ...(Object.hasOwn(mirrorDef,"mirrorSig") && {mirrorSig: mirrorDef.mirrorSig}),
        footprint: Atrium.pcbMirror.footprint(d.footprint, inner)});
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
        ...(Array.isArray(item.boardLabels) && {boardLabels: mirrorTextRows(item.boardLabels)}),
        ...(Array.isArray(item.hiddenBoardLabels) && {hiddenBoardLabels: mirrorTextRows(item.hiddenBoardLabels)})
      })};
    const cleanTarget = withoutRepours(target, repoured);
    const [cleanOriginal, cleanStored] = alignSourcePours(mirLabels(withoutRepours(original, repoured)),
      mirLabels(withoutRepours(resolved(stored.documents[0], target), repoured)), cleanTarget);
    const doc = fromNative(cleanOriginal, cleanStored, cleanTarget);
    if (review) {
      delete doc.sourceSha256;
      for (const item of doc.items) { delete item.schSource; delete item.sourceRecord; }
    }
    const outputLibrary = library.map(d=>restoredDefs.get(d.id) || d);
    if (hasResiduals && !scope && (!identical(target,doc) || !identical(library,outputLibrary)))
      throw Error("The retained precision does not match the selected Altium source. No copy was written.");
    return {doc,library:outputLibrary};
  }
  function sourcePadProjection(pad,peer) {
    const stack=pad.padStack;
    if(pad.stackMode!=="tmb"||!stack||Object.keys(stack).length!==3||Object.hasOwn(peer,"padStack")||Object.hasOwn(peer,"stackMode"))return pad;
    // An earlier nominal land represents the source only when each copper face has that same land.
    const nominal={w:pad.w,h:pad.h,shape:pad.shape};
    if(!["Top","Mid","Bottom"].every(k=>equal(stack[k],nominal)))return pad;
    const {stackMode,padStack,...land}=pad;
    return land;
  }
  function sourceItemProjection(original,saved) {
    if(original.kind==="pad")return sourcePadProjection(original,saved);
    if(original.kind==="part")return original.layer==="Top"&&!Object.hasOwn(saved,"layer")?without(original,new Set(["layer"])):original;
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
  // Objects a native adapter can append: schematic wiring, and board routing (pcb-patch.js routing).
  const appendable={schematic:new Set(["wire","junction"]),pcb:new Set(["track","via","graphic"])};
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
  const describe = i => globalThis.AtriumPCBPatch?.describeItem?.(i) || i?.ref || ((i?.kind ? i.kind[0].toUpperCase() + i.kind.slice(1) : "Object") + (i?.net ? " (" + i.net + ")" : ""));
  const footprintChange = (how,i) => (how==="added" ?
    "The document contains a new or unlinked footprint "+(i.ref||describe(i))+" (placed or duplicated in Waffle)." :
    "Footprint "+(i.ref||describe(i))+" was removed.")+
    " Its texts are named by index in WideStrings6 and its glyphs in LettersGeometry, so adding a footprint cannot be written to this Altium source format yet. Undo this edit, or export as KiCad / Save as Waffle Project.";
  const flippedFootprint = i => "Footprint "+(i.ref||describe(i))+" was flipped to the other board side. Its records would have to be mirrored onto the paired layers, with its 3D body's side; this cannot be written to this Altium source format yet. Flip it back, or export as KiCad / Save as Waffle Project.";
  function innerCount(doc, defs) {
    try {
      const l = globalThis.AtriumStackup?.copperLayers?.(doc, defs);
      if (Array.isArray(l) && l.length >= 2) return l.filter(k => /^Inner \d+$/.test(typeof k === "string" ? k : k?.name || k?.key || "")).length;
    } catch {}
    let n = doc.stackup?.layers?.filter(l => /^Inner \d+$/.test(l?.key || "")).length || 0;
    const note = l => { const m = /^Inner (\d+)$/.exec(l || ""); if (m) n = Math.max(n, +m[1]); };
    for (const i of doc?.items || []) { note(i.layer); note(i.fromLayer); note(i.toLayer); }
    return n;
  }
  function sourceShapeProjection(shape, peer) {
    let out = shape;
    if (out.kind === "text" && peer?.kind === "text") {
      if (!Object.hasOwn(peer, "mirrored") && Object.hasOwn(out, "mirrored") && out.mirrored === /^Bottom/.test(out.layer || "")) {
        const {mirrored: _, ...rest} = out; out = rest;
      } else if (Object.hasOwn(peer, "mirrored") && peer.mirrored === false && !Object.hasOwn(out, "mirrored") && !/^Bottom/.test(out.layer || "")) {
        out = {...out, mirrored: false};
      }
    }
    if (out.kind === "path" && (out.layer === "Silk" || out.layer === "Bottom silk") && peer?.kind === "path" && peer.layer === out.layer &&
        (out.style === "silk" || out.style === "body") && (peer.style === "silk" || peer.style === "body") && out.style !== peer.style) {
      out = {...out, style: "silk"};
    }
    if (out.arc?.kind === "arc" && peer?.arc?.kind === "arc" && !out.arc.ccw && peer.arc.ccw) {
      out = {...out, arc: {...out.arc, start: out.arc.end, end: out.arc.start, ccw: true},
        ...(Array.isArray(out.points) && {points: [...out.points].reverse()})};
    }
    return out;
  }
  function sourceFootprint(original,saved) {
    if(!original?.pads||!saved?.pads||original.pads.length!==saved.pads.length)return original;
    const pads=original.pads.map((pad,i)=>sourcePadProjection(pad,saved.pads[i]));
    const shapes=original.shapes&&saved.shapes&&original.shapes.length===saved.shapes.length ?
      original.shapes.map((s,i)=>sourceShapeProjection(s,saved.shapes[i])) : original.shapes;
    const padsChanged=pads.some((pad,i)=>pad!==original.pads[i]),shapesChanged=shapes!==original.shapes&&shapes.some((s,i)=>s!==original.shapes[i]);
    return padsChanged||shapesChanged?{...original,...(padsChanged&&{pads}),...(shapesChanged&&{shapes})}:original;
  }
  function geometry(def,kind,peer) {
    return kind==="pcb"?sourceFootprint(def.footprint,peer?.footprint):{symbol:def.symbol,footprintName:def.footprintName};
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
  const baseCache = new Map();
  const MAX_BASE_CACHE = 2;
  function readOptions(doc) {
    const kind=doc.kind, drawing=kind==="pcb"?doc.pcbDrawing:doc.schDrawing;
    return {
      kind,
      appearance:!!drawing,
      drillDrawing:!!doc.sourceDrillDrawing,
      textPlacement:drawing?.textPlacement||false,
      nativeText:!!drawing?.nativeText,
      legacyArcPaths:doc.sourceArcVersion!==1,
      locks:doc.sourceLockVersion===1,
      unions:doc.sourceUnionVersion===1,
      smartUnions:doc.sourceMeanderVersion===1,
      bodyGeometry:!!doc.bodyModelVersion,
      hasOrigin:kind!=="pcb"||Object.hasOwn(doc,"origin")
    };
  }
  function cloneDefs(defs) {
    const out=new Map();
    for(const [k,v] of defs)out.set(k,Atrium.clone(v));
    return out;
  }
  function readSource(name,doc,bytes,{cache = false,digest = null,renamed = null} = {}) {
    const opts=readOptions(doc), kind=opts.kind;
    let entry=null, cacheKey=null;
    if(cache){
      const keyHash=digest||AtriumSourceFile.sha256(bytes);
      cacheKey=JSON.stringify([keyHash,name,opts]);
      entry=baseCache.get(cacheKey);
      if(entry){
        baseCache.delete(cacheKey);
        baseCache.set(cacheKey,entry);
      }
    }
    if(!entry){
      const rawBytes=cache?new Uint8Array(bytes):bytes;
      const file=AtriumSourceFile.open(rawBytes), streams=new Map();
      for (const path of file.paths()) streams.set(path.toLowerCase(),file.read(path));
      const result=(kind==="pcb"?AtriumPCB:AtriumSCH).read(name,streams,null,opts);
      if (result.documents.length!==1) throw Error("The selected file does not contain one supported Altium document.");
      const source=result.documents[0];
      // Earlier Waffle saves had no imported origin. An absent override leaves
      // the original binary datum in place; a different explicit datum still fails verification.
      if(kind==="pcb"&&!opts.hasOrigin)delete source.origin;
      entry={file, streams, doc:source, defs:refs(result.library)};
      if(cache){
        baseCache.set(cacheKey,entry);
        if(baseCache.size>MAX_BASE_CACHE)baseCache.delete(baseCache.keys().next().value);
      }
    }
    let source=cache?Atrium.clone(entry.doc):entry.doc;
    const defs=cache?cloneDefs(entry.defs):entry.defs;
    const streams=cache?new Map(entry.streams):entry.streams;
    const legacyRecords=kind==="pcb"?alignPolygons(source,doc):null;
    if(kind==="pcb")source=alignMeanders(source,doc,renamed);
    return {file:entry.file, streams, doc:source, defs, legacyRecords};
  }
  function verifiedNativeRepours(project, id) {
    const doc=project?.documents.find(d=>d.id===id), drawing=doc?.pcbDrawing, engine=globalThis.AtriumPolygonPour;
    if (!drawing || drawing.sourceFill || drawing.pourSignatures || !engine) return new Set();
    const retained=new Set((drawing.pours || []).filter(r=>Object.hasOwn(r,"source")).map(r=>r.polygon));
    const unverified=new Set(globalThis.AtriumPourMarker?.read(drawing));
    const owners=doc.items.filter(p=>p.kind==="polygon" && !p.cutout && !p.shelved && p.copperBasis && !retained.has(p.id) && !unverified.has(p.id));
    if (!owners.length) return new Set();
    const inputs=engine.polygonSignatures(doc,refs(project.library),{project});
    const bases=engine.copperBases(doc,inputs,owners.map(p=>p.id));
    return new Set(owners.filter(p=>{
      const b=bases.get(p.id);
      return b && b.inputs===p.copperBasis.inputs && b.contours===p.copperBasis.contours;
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
    const marker=globalThis.AtriumPourMarker?.key(drawing);
    if(marker)drawing=without(drawing,new Set([marker]));
    const islands=drawing?.pours?.some(r=>r.polygon!=null && r.source==="altium");
    if(!drawing||!hatch&&!islands&&!repoured.size)return drawing;
    // Inspecting a board indexes the imported copper for connectivity. The index lives in
    // the editor, as do regenerated fills. The native copy retains those source streams,
    // while standalone geometry, polygon definitions and annotations are still checked.
    const {sourceFill,sourceHatchSignature,pourSignatures,pourSignatureVersion,...fields}=drawing;
    if(islands||repoured.size){
      const linkFields=new Set(["links"]);
      const pours=(drawing.pours||[]).filter(r=>!repoured.has(r.polygon) || (Object.hasOwn(r,"source") && r.source!=="altium"))
        .map(r=>r.polygon!=null && r.source==="altium"?without(r,linkFields):r);
      if(pours.length)fields.pours=pours;else delete fields.pours;
    }
    return fields;
  }
  function equalSourceDrawing(a,b) {
    if(!a?.pours||!b?.pours)return equal(a,b);
    const {pours:left,...af}=a,{pours:right,...bf}=b;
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
  const mirrorTextRows = rows => rows.map(a => {
    const v = ((Math.round((-(a.angle || 0)) * 1e6) / 1e6) % 360 + 360) % 360;
    return {...a, at: [-a.at[0], a.at[1]], angle: v === 0 ? 0 : v, layer: Atrium.pcbMirror.layer(a.layer), mirrored: !a.mirrored};
  });
  function projectAnnotations(drawing, flippedParts, renamed, removedParts) {
    if (!drawing?.annotations || (!flippedParts?.size && !renamed?.size && !removedParts?.size)) return drawing;
    const annotations = {};
    for (const [k, rows] of Object.entries(drawing.annotations)) {
      if (removedParts?.has(k)) continue;
      const targetKey = renamed?.get(k) || k;
      annotations[targetKey] = flippedParts?.has(k) ? mirrorTextRows(rows) : rows;
    }
    return {...drawing, annotations};
  }
  function equalComponentClasses(before,after,doc,project) {
    if(!project||!globalThis.AtriumComponentClasses?.list)return equal(before,after);
    const b=before||{},a=after||{};
    for(const [name,members] of Object.entries(a))if(!Object.hasOwn(b,name)||!equal(b[name],members))return false;
    const sheet=new Map();
    for(const g of globalThis.AtriumComponentClasses.list(doc,project,{order:false}))if(g.source==="sheet")sheet.set(g.name,g.members);
    for(const [name,members] of Object.entries(b)){
      if(Object.hasOwn(a,name))continue;
      const synth=sheet.get(name);
      if(!Array.isArray(members)||!synth)return false;
      const bs=new Set(members),ss=new Set(synth);
      if(bs.size!==ss.size||members.length!==bs.size||[...bs].some(r=>!ss.has(r)))return false;
    }
    return true;
  }
  function verifyDocument(before,after,storedRepours,flippedParts,renamed,removedParts,project) {
    const hatch=before.pcbDrawing?.sourceHatchSignature!=null||after.pcbDrawing?.sourceHatchSignature!=null;
    const repoured=repouredOwners(before,after);
    for (const id of storedRepours || []) repoured.add(id);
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
        if(!equalComponentClasses(before.componentClasses,after.componentClasses,after,project))throw Error("The "+field+" field changed. It cannot be written to this Altium source format yet.");
        continue;
      }
      // A user-supplied companion STEP is a separate project member. The binary
      // board records its id and filename; its bytes do not belong to the PCB.
      const value=(d,other,isBefore)=>field==="pcbDrawing"?sourceDrawing(isBefore?projectAnnotations(d[field],flippedParts,renamed,removedParts):projectAnnotations(d[field],null,null,removedParts),hatch,repoured):field==="bodyModels"?
        modelDescriptors(d.bodyModels,other.bodyModels):d[field];
      const a=value(before,after,true),b=value(after,before,false);
      if(!(field==="pcbDrawing"?equalSourceDrawing(a,b):equal(a,b)))throw Error("The "+field+" field changed. It cannot be written to this Altium source format yet. Revert that change, or export as KiCad / Save as Waffle Project.");
    }
  }
  function assertDefinition(source,target,label) {
    const footprint=sourceFootprint(source?.footprint,target?.footprint);
    const projected=source?.footprint===footprint?source:{...source,footprint};
    if(!projected || !target || !equal(without(projected,definitionFields),without(target,definitionFields)))
      throw Error("The library definition for "+label+" differs from the source. Restore its source symbol or footprint, or export as KiCad.");
  }
  function projectBody(b, flipped, renamed) {
    let out = b;
    if (renamed?.size) {
      const sr = renamed.get(out.sourceRecord), sh = out.shapeRecord && renamed.get(out.shapeRecord);
      if (sr || sh) out = {...out, ...(sr && {sourceRecord: sr}), ...(sh && {shapeRecord: sh})};
    }
    if (!flipped) return out;
    const refl = p => [-p[0], p[1]];
    const flipContour = c => c.map(g => g.kind === "arc" ? Atrium.transformArc(g, refl, 0, true) : {kind: "line", a: refl(g.a), b: refl(g.b)});
    const norm = a => ((a % 360) + 360) % 360;
    return {...out, side: out.side === "Bottom" ? "Top" : "Bottom", ownerSide: out.ownerSide === "Bottom" ? "Top" : "Bottom",
      rings: out.rings.map(r => r.map(refl)), ...(out.contour && {contour: flipContour(out.contour)}), at: refl(out.at), angle: norm(180 - out.angle)};
  }
  // appended: item id -> its new record (a schematic {record, role}, a board record key); renamed: a
  // board record key -> the key it has in the copy, after records before it were removed.
  function verifyResult(doc,defs,reopened,appended,storedRepours,renamed,unions,flippedParts,removedParts,baseDoc,project) {
    let docForVerify = (renamed?.size || removedParts?.size) && doc.pcbDrawing?.annotations ?
      {...doc, pcbDrawing: projectAnnotations(doc.pcbDrawing, null, renamed, removedParts)} : doc;
    if (removedParts?.size && Array.isArray(doc.bodyModels)) {
      const byId = new Map(doc.bodyModels.map(a => [a.id, a]));
      const order = sr => {
        const key = renamed?.get(sr) || sr;
        const m = /^(?:shapebased)?componentbodies6\/data#(\d+)$/.exec(key || "");
        return m ? (key.startsWith("shape") ? 1e9 : 0) + Number(m[1]) : 2e9;
      };
      const stepBodies = [...(doc.bodies3d || []), ...doc.items.flatMap(i => i.bodies3d || [])]
        .filter(b => b.type === "step" && b.modelId && byId.has(b.modelId))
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
      docForVerify = {...docForVerify};
      if (kept.length) docForVerify.bodyModels = kept; else delete docForVerify.bodyModels;
    }
    verifyDocument(reopened.doc, docForVerify, storedRepours, null, null, null, project);
    const keyed=index(reopened.doc);
    if(keyed.size!==doc.items.length)throw Error("Reopening the copy changed the number of projected objects.");
    const baseUnions = new Set((baseDoc?.items || []).map(x => x.unionId).filter(Boolean));
    const verifiedUnions = new Map(), seenActualUnions = new Set();
    for(const i of doc.items){
      const newRecord=appended?.get(i.id),key=sourceKey(i);
      const actual=keyed.get(typeof newRecord==="string"?newRecord:newRecord?sourceKey({schSource:newRecord}):renamed?.get(key)||key);
      // An object drawn in Waffle acquires the source sheet's wire/junction
      // styling on its first native export. A split wire keeps its own styling.
      const ignored=newRecord && !i.schPaint?new Set([...itemFields,"schPaint"]):itemFields;
      let expectedItem = i, actualItem = actual ? sourceItemProjection(actual, i) : null;
      if (actualItem && i.kind === "part" && Array.isArray(i.bodies3d) && Array.isArray(actualItem.bodies3d) && i.bodies3d.length === actualItem.bodies3d.length) {
        const flipped = flippedParts?.has(key);
        if (renamed?.size) expectedItem = {...expectedItem, bodies3d: expectedItem.bodies3d.map(b => projectBody(b, false, renamed))};
        if (flipped) actualItem = {...actualItem, bodies3d: actualItem.bodies3d.map(b => projectBody(b, true, null))};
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
      if(!actualItem || !equal(without(expectedItem,ignored),without(actualItem,ignored),tickTolerance))throw Error("Reopening the copy did not reproduce "+describe(i)+". No file was written.");
      if(i.kind==="part"){
        const expected=defs.get(i.def),observed=reopened.defs.get(actual.def);
        if(!equal(geometry(expected,doc.kind,observed),geometry(observed,doc.kind,expected),tickTolerance))
          throw Error("Reopening the copy changed the library geometry of "+describe(i)+". No file was written.");
      }
    }
  }
  // After an edit, the pour engine's fill for each polygon whose stored islands it no longer matches
  // (AtriumPolygonPour.outputCopper, as the KiCad writer saves it). The board adapter writes those
  // islands in place of the stored ones; a polygon it cannot write keeps its stored fill, named here.
  // poured: the document as the editor holds it, whose fill the outputs plot; doc: its source projection.
  function refills(base,poured,doc,defs,project) {
    const engine=globalThis.AtriumPolygonPour, archive=globalThis.AtriumPCBPours, none={fill:[],owners:new Set(),stale:[]};
    if(doc.kind!=="pcb" || !base.doc.pcbDrawing?.pours?.some(r=>r.polygon!=null))return none;
    if(!engine || !archive)return {...none,stale:["the pour engine is not loaded"]};
    // Without the project the engine cannot read the board's rules, so its fill would not be the outputs' fill.
    if(!project)return {...none,stale:["the project's design rules were not given"]};
    let current;
    try{current=engine.outputCopper(poured,defs,{project,evaluatedOnly:true});}
    catch(error){return {...none,stale:[error.message]};}
    if(!current.regions)return {...none,stale:["the fill is still being computed"]};
    const key=r=>[r.layer,r.net||"",r.count,r.data].join("\u0000"),group=regions=>{
      const out=new Map();
      for(const r of regions)if(r.polygon!=null){if(!out.has(r.polygon))out.set(r.polygon,[]);out.get(r.polygon).push(r);}
      return out;
    };
    const stored=group(base.doc.pcbDrawing.pours),filled=group(current.regions),result={fill:[],owners:new Set(),stale:[],regions:filled};
    for(const p of doc.items.filter(i=>i.kind==="polygon")){
      const a=(stored.get(p.id)||[]).map(key),b=(filled.get(p.id)||[]).map(key);
      if(a.length===b.length && a.every((k,i)=>k===b[i]))continue;
      // Internal split planes have no stored Regions6 records in Altium and are maintained from plane outlines.
      if(p.powerPlane && !a.length)continue;
      const m=/^polygons6\/data#(0|[1-9]\d*)$/.exec(p.sourceRecord||"");
      // A hatched pour is drawn with tracks the board adapter does not regenerate.
      if(!m || doc.items.some(i=>i.sourcePour===p.id)){result.stale.push(describe(p)+" is drawn with tracks");continue;}
      if(!a.length){result.stale.push(describe(p)+" has no stored fill record");continue;}
      result.fill.push({index:Number(m[1]),polygon:p.id,regions:(filled.get(p.id)||[]).map(r=>archive.nativeContours(r))});
      result.owners.add(p.id);
    }
    return result;
  }
  function verifyFill(reopened,refill) {
    const key=r=>[r.layer,r.net||"",r.count,r.data].join("\u0000");
    for(const id of refill.owners){
      const saved=(reopened.doc.pcbDrawing?.pours||[]).filter(r=>r.polygon===id).map(key),want=(refill.regions.get(id)||[]).map(key);
      if(saved.length!==want.length || saved.some((k,i)=>k!==want[i]))throw Error("Reopening the copy did not reproduce the fill of polygon "+id+". No file was written.");
    }
  }
  function bindingFingerprint(doc) {
    // Bind the reviewed state, including geometry and IDs. A dialog or a worker
    // can yield to another edit between planning and committing the link.
    return AtriumSourceFile.sha256(new TextEncoder().encode(JSON.stringify(doc)));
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
    for(let n=0;n<doc.items.length;n++){
      const identity=binding.identities[n];
      if(identity.sourceRecord)doc.items[n].sourceRecord=identity.sourceRecord;
      else doc.items[n].schSource={...identity.schSource};
    }
    if(binding.sourceRules)doc.sourceRules=binding.sourceRules.slice();
    doc.sourceSha256=binding.sha256;
  }
  function revertBlockers(doc, library, base, blockers) {
    const dropIds = new Set();
    const revertMap = new Map();
    const defReverts = new Map();
    const restores = [];
    for (const blocker of blockers) {
      if (blocker.kind === "drop-item") dropIds.add(blocker.id);
      else if (blocker.kind === "revert-item" && blocker.after) revertMap.set(blocker.after.id, blocker);
      else if (blocker.kind === "revert-def" && blocker.after) defReverts.set(blocker.after.def, blocker.original.def);
      else if (blocker.kind === "restore-removal" && blocker.original) restores.push(blocker);
      else return null;
    }
    const nextDefs = new Map(library.map(d => [d.id, d]));
    const ensureDef = (defId, baseDefId, overwrite = false) => {
      const src = base.defs.get(baseDefId);
      if (!src) return;
      if (overwrite || !nextDefs.has(defId)) nextDefs.set(defId, Atrium.definitionGeometry({...Atrium.clone(src), id: defId}));
    };
    for (const [defId, baseDefId] of defReverts) ensureDef(defId, baseDefId, true);
    const items = [];
    const usedIds = new Set();
    let nextDrawing = doc.pcbDrawing;
    const restoreAnnotation = original => {
      const key = original?.sourceRecord;
      if (!key || !base.doc.pcbDrawing?.annotations) return;
      if (nextDrawing === doc.pcbDrawing) {
        nextDrawing = doc.pcbDrawing ? {...doc.pcbDrawing, annotations: {...doc.pcbDrawing.annotations}} : undefined;
      }
      if (!nextDrawing) return;
      if (Object.hasOwn(base.doc.pcbDrawing.annotations, key)) {
        nextDrawing.annotations[key] = Atrium.clone(base.doc.pcbDrawing.annotations[key]);
      } else {
        delete nextDrawing.annotations[key];
      }
    };
    for (const item of doc.items) {
      if (dropIds.has(item.id)) continue;
      const rev = revertMap.get(item.id);
      if (rev) {
        const defId = rev.restoreDefId || rev.original.def;
        if (rev.original.kind === "part") ensureDef(defId, rev.original.def);
        restoreAnnotation(rev.original);
        const restored = {...Atrium.clone(rev.original), id: item.id, ...(rev.original.kind === "part" ? {def: defId} : {})};
        items.push(restored);
        usedIds.add(item.id);
      } else {
        items.push(item);
        usedIds.add(item.id);
      }
    }
    let nextSeq = 1;
    for (const r of restores) {
      let id = r.restoreId && !usedIds.has(r.restoreId) ? r.restoreId : (!usedIds.has(r.original.id) ? r.original.id : "");
      while (!id || usedIds.has(id)) id = "restored-" + (nextSeq++);
      usedIds.add(id);
      const defId = r.restoreDefId || r.original.def;
      if (r.original.kind === "part") ensureDef(defId, r.original.def);
      restoreAnnotation(r.original);
      items.push({...Atrium.clone(r.original), id, ...(r.original.kind === "part" ? {def: defId} : {})});
    }
    return {doc: {...doc, items, ...(nextDrawing !== undefined ? {pcbDrawing: nextDrawing} : {})}, library: [...nextDefs.values()]};
  }
  function formatBlockerError(messages, acceptedCount = 0) {
    const unique = [...new Set(messages)];
    let text = unique[0] || "This document has edits that cannot be written to the Altium source format.";
    if (unique.length > 1) text += "\nAlso blocked: " + unique.slice(1).join(" ");
    if (acceptedCount > 0) text += "\n" + acceptedCount + " accepted edit" + (acceptedCount === 1 ? "" : "s") + " can still be written separately.";
    return text;
  }
  function prepare(doc,library,originalBytes,{provenance = undefined,project = undefined,isolate = false} = {}) {
    const ext=doc.kind==="pcb"?"PcbDoc":"SchDoc", fileName=doc.sourceName;
    if(!fileName || !fileName.toLowerCase().endsWith("."+ext.toLowerCase()))throw Error("Select a document imported from an Altium binary source.");
    const digest=AtriumSourceFile.sha256(originalBytes);
    if(doc.sourceSha256 && digest!==doc.sourceSha256)throw Error("The selected file differs from the imported original (SHA-256 mismatch). Select the original revision.");
    const base=readSource(fileName,doc,originalBytes,{cache:true,digest});
    const normalizedLib = library.map(Atrium.definitionGeometry);
    const storedRepours=doc.sourceSha256===digest ? verifiedNativeRepours(project,doc.id) : new Set();
    if(!doc.sourceSha256){
      let legacyDoc = doc, legacyLib = normalizedLib;
      if (provenance) ({doc:legacyDoc,library:legacyLib}=nativeSourceProjection(base,doc,normalizedLib,digest,provenance,storedRepours));
      const currentDefs=refs(legacyLib);
      const legacyBase = legacyDoc.kind==="pcb" ? alignMeanders(base.doc,legacyDoc) : base.doc;
      verifyDocument(legacyBase,legacyDoc.sourceRules===undefined?{...legacyDoc,sourceRules:legacyBase.sourceRules}:legacyDoc,undefined,undefined,undefined,undefined,project);
      const binding = bindLegacy(legacyDoc,currentDefs,base,digest);
      binding.documentFingerprint = bindingFingerprint(doc);
      return {binding};
    }
    function executeOnce(targetDoc, targetLib, collect) {
      let activeDoc = targetDoc, activeLib = targetLib;
      const projectionBlockers = [];
      if (provenance) {
        const proj = nativeSourceProjection(base, activeDoc, activeLib, digest, provenance, storedRepours, collect ? projectionBlockers : null);
        if (projectionBlockers.length) return {ok:false,blockers:projectionBlockers};
        activeDoc = proj.doc;
        activeLib = proj.library;
      }
      const currentDefs=refs(activeLib);
      if(base.legacyRecords?.size)activeDoc={...activeDoc,items:activeDoc.items.map(i=>base.legacyRecords.has(i.id)?{...i,sourceRecord:base.legacyRecords.get(i.id)}:i)};
      const beforeDoc = activeDoc.kind==="pcb" ? alignMeanders(base.doc,activeDoc) : base.doc;
      const before=index(beforeDoc), diagnostics=[];
      if(activeDoc.kind==="schematic" && activeDoc.items.some(i=>Atrium.isOffsheet(i) && i.io!==undefined || i.kind==="offsheet" && i.schPaint?.offSheet)){
        // A direction edit can promote an older painted net label. Project only this
        // field back to its verified source representation; compare all other fields.
        activeDoc={...activeDoc,items:activeDoc.items.map(i=>{
          const raw=before.get(sourceKey(i));
          if(!Atrium.isOffsheet(i) || !raw || !Atrium.isOffsheet(raw))return i;
          const {io,...copy}=i;
          if(io!=null && io!=="unspecified")diagnostics.push("Off-sheet connector "+i.text+" ("+i.id+") lost its "+io+" direction in the Altium copy.");
          return {...copy,kind:raw.kind};
        })};
      }
      const blockers=[], additions=[], edits=[], flippedParts=new Set(), current=new Map(), originalById=new Map();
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
      // A board adapter writes removed routing and removed footprints; anything else removed has no native form.
      const removals=[];
      for (const [key, item] of before) if (!current.has(key)) {
        if (activeDoc.kind!=="pcb") { record({kind:"restore-removal",original:item,message:describe(item)+" was added or removed without a matching record. Removed "+item.kind+"s cannot be written to this Altium source format yet. Undo this change, or export as KiCad / Save as Waffle Project."}); continue; }
        removals.push(item);
      }
      const removedParts=new Set(removals.filter(i=>i.kind==="part"&&i.sourceRecord).map(i=>i.sourceRecord));
      const inner=activeDoc.kind==="pcb"?innerCount(activeDoc,currentDefs):0;
      for(const [key,after] of current){
        const original=before.get(key);
        if(!original || original.kind!==after.kind){
          record(original ? {kind:"revert-item",original,after,message:"A source record was replaced or could not be matched: "+describe(after)+". Revert that object, or export as KiCad / Save as Waffle Project."} : {kind:"fatal",message:"A source record was replaced or could not be matched: "+describe(after)+"."});
          continue;
        }
        originalById.set(after.id, original);
        const raw=sourceItemProjection(original,after);
        if(raw.kind==="part"){
          const beforeSide=raw.layer==="Bottom"?"Bottom":"Top",afterSide=after.layer==="Bottom"?"Bottom":"Top";
          const flipped=beforeSide!==afterSide;
          const baseDef=base.defs.get(raw.def),afterDef=currentDefs.get(after.def);
          try {
            if(flipped){
              if(!baseDef?.footprint||!afterDef?.footprint)throw Error("The library definition for "+describe(after)+" differs from the source. Restore its source symbol or footprint, or export as KiCad.");
              const mirrored={...baseDef,footprint:Atrium.pcbMirror.footprint(sourceFootprint(baseDef.footprint,afterDef.footprint),inner)};
              assertDefinition(mirrored,afterDef,describe(after));
              flippedParts.add(key);
            }else{
              if(afterDef?.mirrorOf)throw Error("The library definition for "+describe(after)+" differs from the source. Restore its source symbol or footprint, or export as KiCad.");
              assertDefinition(baseDef,afterDef,describe(after));
            }
          } catch (err) { record({kind:"revert-def",original,after,message:err.message}); continue; }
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
      const written=edits.length+additions.length+removals.length;
      const adapter=activeDoc.kind==="pcb"?AtriumPCBPatch:AtriumSchPatch;
      const refill=written&&!blockers.length?refills(base,targetDoc,activeDoc,refs(targetLib),project):{fill:[],owners:new Set(),stale:[]};
      const context={beforeDoc:base.doc,afterDoc:activeDoc,beforeDefs:base.defs,afterDefs:currentDefs,additions,removals,fill:refill.fill};
      let plan={replacements:new Map(),changes:[],records:[]};
      if (written) {
        try {
          plan=adapter.plan(base.streams,edits,context);
        } catch (planErr) {
          if (!collect) throw planErr;
          const baseAfterItems = activeDoc.items.map(it => originalById.has(it.id) ? {...originalById.get(it.id), id: it.id} : it);
          const beforeItemsMap = new Map(base.doc.items.map(it => [sourceKey(it), it]));
          let foundIndividual = false;
          for (const edit of edits) {
            try {
              const singleDoc = {...activeDoc, items: baseAfterItems.map(it => it.id === edit.after.id ? edit.after : it)};
              adapter.plan(base.streams, [edit], {beforeDoc:base.doc, afterDoc:singleDoc, beforeDefs:base.defs, afterDefs:currentDefs, additions:[], removals:[], fill:[]});
            } catch (err) {
              foundIndividual = true;
              blockers.push({kind:"revert-item",original:beforeItemsMap.get(sourceKey(edit.after)),after:edit.after,...(edit.after?.kind==="part"?{restoreDefId:edit.after.def}:{}),message:err.message});
            }
          }
          for (const add of additions) {
            try {
              adapter.plan(base.streams, [], {beforeDoc:base.doc, afterDoc:activeDoc, beforeDefs:base.defs, afterDefs:currentDefs, additions:[add], removals:[], fill:[]});
            } catch (err) {
              foundIndividual = true;
              blockers.push({kind:"drop-item",id:add.id,message:err.message});
            }
          }
          for (const rem of removals) {
            try {
              adapter.plan(base.streams, [], {beforeDoc:base.doc, afterDoc:activeDoc, beforeDefs:base.defs, afterDefs:currentDefs, additions:[], removals:[rem], fill:[]});
            } catch (err) {
              foundIndividual = true;
              blockers.push({kind:"restore-removal",original:rem,message:err.message});
            }
          }
          if (!foundIndividual) blockers.push({kind:"fatal",message:planErr.message});
        }
      }
      if (blockers.length) return {ok:false,blockers};
      // An authored polygon edit can invalidate its fill as well. Report the edit
      // that the source adapter cannot represent before its derived copper mismatch.
      verifyDocument(beforeDoc,activeDoc,storedRepours,flippedParts,null,removedParts,project);
      const bytes=base.file.write(plan.replacements);
      if(written){
        const reopened=readSource(fileName,activeDoc,bytes,{renamed:plan.renamed});
        verifyResult(activeDoc,currentDefs,reopened,plan.appended,new Set([...storedRepours,...refill.owners]),plan.renamed,plan.unions,flippedParts,removedParts,beforeDoc,project);
        verifyFill(reopened,refill);
        if(activeDoc.kind==="pcb"){
          if(refill.owners.size)diagnostics.push("The edited board’s pour fill was written for "+refill.owners.size+" polygon"+(refill.owners.size===1?"":"s")+", as Waffle pours it.");
          if(refill.stale.length)diagnostics.push("Altium’s stored pour fill is retained where it could not be written ("+refill.stale.join("; ")+"). Repour in Altium after opening the copy.");
          diagnostics.push("Altium’s connectivity cache and violation records are retained. Rerun DRC in Altium after opening the copy.");
        }
      }
      if(activeDoc.kind==="pcb")diagnostics.push("Waffle’s active rule overrides stay in the project. The copy retains the original Altium rule records.");
      const name=fileName.replace(/\.[^.]+$/,"").replace(/[\\/:*?"<>|\u0000-\u001f]/g,"-")+"-edited."+ext;
      return {ok:true,writtenCount:written,result:{name,bytes,changes:plan.changes,records:plan.records||[],diagnostics,sourceSha256:digest}};
    }

    const first=executeOnce(doc, normalizedLib, true);
    if (first.ok) return first.result;

    const allBlockers=[...first.blockers];
    let candDoc=doc, candLib=normalizedLib, finalRes=null;
    for (let pass=0; pass<3; pass++) {
      const reverted=revertBlockers(candDoc, candLib, base, pass===0 ? first.blockers : finalRes.blockers);
      if (!reverted) break;
      candDoc=reverted.doc;
      candLib=reverted.library.map(Atrium.definitionGeometry);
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
