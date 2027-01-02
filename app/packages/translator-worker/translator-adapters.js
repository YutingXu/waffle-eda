"use strict";
// Synchronous, worker-local adapters. All input is already selected and bounded by the request;
// manifest references and external models never acquire an implicit right to read another file.
globalThis.WaffleTranslatorAdapters = (() => {
  const A = () => globalThis.Waffle;
  const P = () => globalThis.WaffleTranslatorProvenance;
  const fileName = f => f.path || f.name;
  function original(f) {
    // The selected bytes themselves: no reader writes into them, and a copy would hold the source twice.
    const bytes = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes);
    return {name:f.name, ...(f.path ? {path:f.path} : {}), sha256:WaffleSourceFile.sha256(bytes), bytes, documents:[], library:[]};
  }
  // The import holds what its native file will hold (format-2-model.js quantize). The exact values the
  // rounding drops are one block (provenance.exactValues, format-2-units.js exactWriter), read only by an export
  // (translator-precision.js); precision says which documents they belong to until a draft gives the import its scope.
  // Text the native file cannot hold is repaired here, so the import reports it as a save would.
  // grid: the source's coordinate grid, when every selected design file is on it (an Altium tick): it shortens the block.
  function settle(p, provenance, fidelity, grid, adopted) {
    globalThis.gc?.(); // Where the engine offers it (the MCP host's): a large source's reading leaves more behind than the project holds.
    const F = globalThis.WaffleFormat2, repairedBefore = F.textRepairs(), exactValues = globalThis.WaffleFormat2Model.quantize(p, grid, adopted);
    const repaired = F.textRepairs() - repairedBefore;
    if (exactValues) Object.assign(provenance, {exactValues, precision:{version:1, scopeId:"import", documents:p.documents.map(d => d.id), rows:[]}});
    if (repaired) {
      const note = F.textRepairNote(repaired);
      p.importNotes = provenance.notes = [...(provenance.notes || []), note];
      fidelity.note(note);
    }
  }
  function validate(p) {
    // Library-only reads deliberately contain zero documents. Validate their definitions using
    // the same project validator as a placed design without fabricating an imported sheet.
    return A().validate(p.documents.length ? p : {...p, documents:[A().sheet("schematic", "Library validation")]});
  }
  // A decoder reports a decision while it still has the source record in hand. The final size/
  // coordinate scrub can reject the resulting object; revise that specific record before emission.
  // decide(kind,source,resolve) defers a record's status until every selected file is read and linked:
  // resolve(confirmed) returns {status,reason}; confirmed(key) tells whether any file called confirm(key).
  function tracking(fidelity) {
    const pending = [], outputs = [], rejected = new WeakSet(), replacements = new WeakMap(), decisions = [], confirmed = new Set();
    return {
      add: (...args) => fidelity.add(...args), note: s => fidelity.note(s),
      decide(kind,source,resolve) { decisions.push({kind,source,resolve}); },
      confirm(key) { confirmed.add(key); },
      // object: what one source record became, or (when grouped is true) one object per source record sharing `source`.
      track(kind,status,source,object,reason,grouped=false) {
        if (!object || typeof object !== "object") fidelity.add(kind,status,source,reason);
        else pending.push({kind,status,source,object,reason,grouped:!!grouped});
      },
      produced(documentKind,source,object) { outputs.push({documentKind,source,object}); },
      remap(first, next) { replacements.set(first,next); },
      reject(object) { if (object && typeof object === "object") rejected.add(object); },
      finish() {
        const has = key => confirmed.has(key);
        for (const d of decisions) { const r = d.resolve(has); fidelity.add(d.kind, r.status, d.source, r.reason); }
        for (const r of outputs) if (!rejected.has(r.object)) {
          const item = replacements.get(r.object) || r.object;
          fidelity.produced(r.documentKind,item.kind,r.source,item.id);
        }
        for (const r of pending) {
          const objects = (Array.isArray(r.object) ? r.object : [r.object]).filter(o => o && typeof o === "object");
          const invalid = objects.filter(o => rejected.has(o)).length;
          const dropReason = r.status === "dropped" && r.reason ? r.reason + " Invalid coordinates or sizes." : "Invalid coordinates or sizes.";
          if (r.grouped) {
            fidelity.add(r.kind, r.status, r.source, r.reason, objects.length - invalid);
            fidelity.add(r.kind, "dropped", r.source, dropReason, invalid);
          } else if (objects.length > 0 && invalid === objects.length) {
            fidelity.add(r.kind, "dropped", r.source, dropReason);
          } else if (invalid > 0) {
            const note = "Some items had invalid coordinates or sizes and were skipped.";
            fidelity.add(r.kind, r.status === "dropped" ? "dropped" : "approximated", r.source, r.reason ? r.reason + " " + note : note);
          } else {
            fidelity.add(r.kind, r.status, r.source, r.reason);
          }
        }
      }
    };
  }
  function scope(sink, f, grouped = false) {
    const qualify = s => ({...s,file:s.file === f.name || s.file === WaffleImportFormats.baseName(f.name) || !s.file ? fileName(f) : s.file});
    return {
      add:(k,v,s,r,n) => sink.add(k,v,qualify(s),r,n),
      decide:(k,s,resolve) => sink.decide(k,qualify(s),resolve), confirm:key => sink.confirm(key),
      track:(k,v,s,o,r,g) => sink.track(k,v,qualify(s),o,r,g ?? (grouped && Array.isArray(o))),
      produced:(d,s,o) => sink.produced(d,qualify(s),o), reject:o => sink.reject(o), note:s => sink.note(s)
    };
  }
  const STEP_ONE = 32 * 1048576, STEP_TOTAL = 64 * 1048576;
  function deflateStepZlib(raw) {
    if (!globalThis.WaffleZipDeflate && typeof importScripts === "function") importScripts("../../shared/encoding-crypto/vendor/zipjs-deflate.js");
    // @ts-ignore: CommonJS (tests, tools); the browser/worker loads it on demand
    if (!globalThis.WaffleZipDeflate && typeof require === "function") require("../../shared/encoding-crypto/vendor/zipjs-deflate.js");
    const Deflate = globalThis.WaffleZipDeflate;
    if (!Deflate || !globalThis.WaffleBase64) return null;
    const w = new Deflate({level: 6}), first = w.append(raw), last = w.flush();
    const bodyLen = (first?.length || 0) + last.length, out = new Uint8Array(2 + bodyLen + 4);
    out[0] = 0x78; out[1] = 0x9c;
    if (first) out.set(first, 2);
    out.set(last, 2 + (first?.length || 0));
    let a = 1, b = 0;
    for (let i = 0; i < raw.length; i++) { a = (a + raw[i]) % 65521; b = (b + a) % 65521; }
    new DataView(out.buffer).setUint32(out.length - 4, ((b << 16) | a) >>> 0);
    return {payload: {zlib: globalThis.WaffleBase64.encode(out)}, storedBytes: out.length};
  }
  function decodeStepSidecar(f, compress) {
    const raw = f.bytes;
    if (raw.length > STEP_ONE) return {reason: "STEP model exceeds the 32 MB per-file size limit."};
    if (!/^\s*ISO-10303-21\s*;/i.test(new TextDecoder().decode(raw.subarray(0, 256))))
      return {reason: "Selected STEP asset is not a readable ISO-10303-21 STEP model."};
    if (compress) {
      const deflated = deflateStepZlib(raw);
      if (deflated) return deflated;
    }
    if (!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf)) {
      try {
        const stepText = new TextDecoder("utf-8", {fatal: true}).decode(raw);
        return {payload: {stepText}, storedBytes: stepText.length};
      } catch { /* Not UTF-8 text: fall back to zlib bytes below. */ }
    }
    const deflated = deflateStepZlib(raw);
    if (deflated) return deflated;
    if (globalThis.WaffleZip?.stepZlib) {
      const zlib = globalThis.WaffleZip.stepZlib(raw);
      return {payload: {zlib}, storedBytes: Math.floor(zlib.length * 3 / 4)};
    }
    return {reason: "Selected STEP asset could not be encoded without the ZIP reader."};
  }
  function cleanModelPath(path) {
    const s = String(path || "").replace(/\\/g, "/").normalize("NFC").replace(/^\$\{KIPRJMOD\}\//i, "").toLowerCase();
    if (!s || s.length > 1024 || /[:\x00-\x1f\x7f]|^\//.test(s) || s.split("/").includes("..")) return "";
    return s.split("/").filter(p => p && p !== ".").join("/");
  }
  function collectModelLinks(results, designs, assets) {
    const links = [], linkedTargets = new Set();
    if (globalThis.WaffleAltiumIO?.modelLinks) {
      for (const link of WaffleAltiumIO.modelLinks(results, designs, assets, fileName)) {
        links.push({...link, isAltiumBody: true});
        linkedTargets.add(link.asset);
      }
    }
    const choices = new Map();
    for (const f of assets) {
      const key = cleanModelPath(fileName(f));
      if (key && /\.(stp|step)$/.test(key)) choices.set(key, choices.has(key) ? null : f);
    }
    const match = (dir, rawPath) => {
      const rel = cleanModelPath(rawPath);
      if (!rel) return null;
      const local = dir ? dir + "/" + rel : rel;
      const keys = [...new Set([local, rel])].filter(k => choices.has(k));
      return keys.length === 1 ? choices.get(keys[0]) : null;
    };
    const targetsOf = parsed => {
      const out = [];
      for (const doc of parsed.documents || []) {
        if (doc.model3d) out.push(doc.model3d);
        if (doc.bodyModels) out.push(...doc.bodyModels);
        for (const item of doc.items || []) if (item.kind === "part" && item.model3d) out.push(item.model3d);
      }
      for (const def of parsed.library || []) {
        if (def.model3d) out.push(def.model3d);
        for (const fp of [def.footprint, ...(def.footprints || [])]) {
          if (fp?.model3d) out.push(fp.model3d);
          if (fp?.bodyModels) out.push(...fp.bodyModels);
        }
      }
      return out;
    };
    for (const [index, parsed] of results.entries()) {
      const dir = cleanModelPath(fileName(designs[index])).split("/").slice(0, -1).join("/");
      for (const asset of targetsOf(parsed)) {
        if (!asset || linkedTargets.has(asset) || asset.zlib || asset.stepText || asset.assetId || asset.model) continue;
        const f = match(dir, asset.link) || match(dir, asset.file);
        if (f) { linkedTargets.add(asset); links.push({f, asset, parsed, isAltiumBody: false}); }
      }
    }
    return links;
  }
  function attachModels(results, designs, assets, fidelity) {
    if (!assets.length) return;
    const links = collectModelLinks(results, designs, assets);
    const loaded = new Map(), reasons = new Map(), changed = new Map(), used = new Set();
    let rawTotal = 0;
    for (const f of new Set(links.map(l => l.f))) if (f.bytes.length <= STEP_ONE) rawTotal += f.bytes.length;
    const compressAll = rawTotal > STEP_TOTAL;
    let bytes = 0;
    for (const {f, asset, parsed, isAltiumBody} of links) {
      if (!loaded.has(f)) {
        const decoded = decodeStepSidecar(f, compressAll);
        if (!decoded.payload) {
          reasons.set(f, decoded.reason);
          loaded.set(f, null);
        } else if (decoded.storedBytes > STEP_ONE || bytes + decoded.storedBytes > STEP_TOTAL) {
          reasons.set(f, "STEP model exceeds the 64 MB cumulative attached STEP model limit.");
          loaded.set(f, null);
        } else {
          bytes += decoded.storedBytes;
          loaded.set(f, decoded.payload);
        }
      }
      // The file's exact bytes: its text, or its compressed zlib bytes when non-UTF-8 or over the text budget.
      if (loaded.get(f)) {
        delete asset.stepText; delete asset.zlib;
        Object.assign(asset, loaded.get(f));
        used.add(f);
        if (isAltiumBody) changed.set(parsed, (changed.get(parsed) || 0) + 1);
      }
    }
    for (const [parsed, n] of changed) globalThis.WaffleAltiumIO?.modelNotes?.(parsed, n);
    for (const f of assets) fidelity.add("STEP model", used.has(f) ? "kept" : "dropped", {file: fileName(f)},
      used.has(f) ? undefined : (reasons.get(f) || "No unique, readable selected asset matched a board or footprint body."));
  }
  // use: "use" converts the board's own rules here. "after" says that the host converts them as it opens the design, with the same
  // converter, so that the report counts them so. Otherwise they stay source records.
  function rules(model, use, results, files, fidelity, notes) {
    const summaries = [], defs = new Map(model.library.map(d => [d.id,d])), told = use === "use" || use === "after";
    for (const [i,result] of results.entries()) for (const doc of result.documents || []) {
      if (!doc.sourceRules?.length) continue;
      const base = {document_id:doc.id, tool:"Altium", count:doc.sourceRules.length};
      const converted = use === "use" && WaffleImportRules.apply(doc,model,defs);
      const rows = converted ? converted.report : WaffleAltiumRuleConversion.sourceReport(doc.sourceRules, doc);
      for (const row of rows) {
        const status = !told || row.status === "source-only" ? "dropped" : row.status === "partial" ? "approximated" : "kept";
        const diagnostics=(row.scopeDiagnostics || []).map(d=>"Scope "+d.side+" ["+d.span.join(",")+"]. "+d.message);
        const reason=!told ? "Original rule retained in import data. The active rule book uses its existing rules." : row.reason;
        fidelity.add("Design rule",status,{file:fileName(files[i]),object:result.ruleRefs?.[row.record-1] || "Rules record " + row.record},
          [reason,...diagnostics].filter(Boolean).join(" ") || undefined);
      }
      // Altium makes these from the schematic (a power net, a directive) and updates them with it.
      const drawn = told ? rows.filter(r => r.status !== "source-only" && /(?:^|\|)DEFINEDBYLOGICALDOCUMENT=TRUE(?:\||$)/i.test(doc.sourceRules[r.record - 1])).length : 0;
      if (drawn) notes.push("Design rules that Altium takes from the schematic, kept as rules of the board alone (" + drawn + ").");
      summaries.push(converted ? {...base,applied:true,converted:converted.converted,report:rows,rule_types:converted.types,
        ...(converted.unchecked&&{note:converted.unchecked}),repoured_regions:converted.repoured,kept_pours:converted.kept||0,...(converted.failed&&{failed_pours:converted.failed}),...(converted.blocked&&{blocked_pours:converted.blocked})} : {...base,applied:false,report:rows,
        note:"Checked against Waffle's default rules. Use the imported rules to apply the board's own constraints."});
    }
    return summaries;
  }
  // The files that a project names, and whether the selection has them.
  function projectMembers(manifest, files) {
    // Folder and browser selections can provide exact paths. A flat selection can match a
    // basename only when the file and the requested basename are each unambiguous.
    const key = n => n.replace(/\\/g,"/").normalize("NFC").toLowerCase();
    const base = n => key(n).split("/").pop();
    const refs = [...manifest.paths,...(manifest.modelPaths || [])], integrated = manifest.integratedLibraries || [];
    const counts = new Map();
    for (const ref of [...refs,...integrated]) counts.set(base(ref),(counts.get(base(ref))||0)+1);
    const exact = new Map(), flat = new Map();
    for (const f of files) { const map = f.path ? exact : flat, k = f.path ? key(f.path) : base(f.name); map.set(k,(map.get(k)||0)+1); }
    const selected = ref => exact.get(key(ref)) === 1 || !exact.has(key(ref)) && counts.get(base(ref)) === 1 && flat.get(base(ref)) === 1;
    return {refs, integrated, selected};
  }
  const notOpened = ref => "Referenced file could not be opened: " + ref;
  function designImport(files, options, fidelity) {
    const sink = tracking(fidelity), assets = [], designs = [];
    const formats = new Map(files.map((f,i)=>[f,options.formats?.[i]]));
    const images=new Map(),imageFiles=new Map(),matched=new Set();
    for(const f of files){
      if(/^notebook-[0-9a-f]{64}\.png$/.test(f.name)){
        const digest=f.name.slice(9,-4);
        const meta=globalThis.WaffleSexpr?.pngInfo(f.bytes);
        if(!meta || WaffleSourceFile.sha256(f.bytes)!==digest)throw Error("The selected schematic image does not match its name.");
        let binary="";for(let p=0;p<f.bytes.length;p+=16384)binary+=String.fromCharCode(...f.bytes.subarray(p,p+16384));
        images.set(f.name,{src:"data:image/png;base64,"+btoa(binary),extent:[meta.width,meta.height]});imageFiles.set(f.name,f);continue;
      }
      (formats.get(f)==="step" || /\.(step|stp)$/i.test(f.name)?assets:designs).push(f);
    }
    const graphic=name=>{if(images.has(name))matched.add(name);return images.get(name);};
    if (!designs.length) throw Error("Choose a board or library with its referenced STEP models.");
    const entries = files.map(original), entry = new Map(files.map((f,i) => [f,entries[i]]));
    const provenance = {version:1,files:entries};
    const source = f => {
      const format = formats.get(f);
      const reporter = scope(sink, f, format === "kicad" || !format && /\.kicad_/i.test(f.name));
      if (format === "easyeda") reporter.captureEasyEDA = omissions => { const e = entry.get(f); e.easyeda = {version:1,sha256:e.sha256,omissions}; };
      return reporter;
    };
    if (designs.filter(f=>/\.prjpcb$/i.test(f.name)).length > 1 || designs.filter(f=>/\.kicad_pro$/i.test(f.name)).length > 1)
      throw Error("Choose one project manifest of each format at a time.");
    const libraryOrigins = new Map();
    const onlyAltium = designs.every(f => formats.get(f) === "altium" || !formats.get(f) && /\.(schdoc|pcbdoc|schlib|pcblib|intlib|prjpcb)$/i.test(f.name));
    // Altium reads file by file here. KiCad and the others report from readSet.
    // options.readings: for the digest of a file, how the design that it is compared with was read (readOptions).
    const readingOf = f => options.readings?.[entry.get(f).sha256];
    const altiumRead = (f,i) => {
      options.progress?.({done:i,total:designs.length,name:fileName(f)});
      return WaffleAltiumIO.read(f.name,f.bytes,{...readingOf(f),fidelity:source(f),selectedImage:graphic,existing:options.existing,wholeParts:options.role === "harvest"});
    };
    const results = onlyAltium ? designs.map(altiumRead) :
      WaffleImportFormats.readSet(designs,{formatFor:f=>formats.get(f),fidelityFor:source,readingFor:readingOf,existing:options.existing,libraryOrigins,progress:options.progress});
    if (onlyAltium) options.progress?.({done:designs.length,total:designs.length,name:""});
    let all = results;
    if (onlyAltium && designs.every(f=>/\.(schlib|pcblib|intlib)$/i.test(f.name))) {
      const loose = [], looseIdx = [];
      designs.forEach((f, i) => { if (!/\.intlib$/i.test(f.name)) { loose.push({name:fileName(f),sha256:entry.get(f).sha256,library:results[i].library}); looseIdx.push(i); } });
      if (loose.length) {
        const paired = WaffleLibraryImportAltium.pair(loose,{existing:options.existing});
        const first = looseIdx[0];
        all = results.map((r,i)=>looseIdx.includes(i) ? ({...r,library:i===first?paired.library:[],
          ...(i===first ? {pairing:paired.report,notes:[...r.notes,...paired.report.notes]} : {})}) : r);
      }
    }
    const unscoped = all;
    all = WaffleAltiumIds.distinct(unscoped);
    // Same-named source files may live in different selected folders. The collision resolver
    // deliberately re-keys the second document; keep each record attached to that final object.
    all.forEach((r,i)=>{
      if (r === unscoped[i]) return;
      r.documents?.forEach((d,j)=>d.items.forEach((item,k)=>sink.remap(unscoped[i].documents[j].items[k],item)));
    });
    attachModels(all,designs,assets,sink);
    for(const [name,f] of imageFiles)fidelity.add("Schematic PNG companion",matched.has(name)?"kept":"dropped",{file:fileName(f)},
      matched.has(name)?"A selected schematic references these verified pixels.":"No selected schematic references this image.");
    const manifestIndex = all.findIndex(r => r.manifest);
    const manifestFile = designs[manifestIndex];
    const manifest = manifestFile && WaffleImportLink.manifestScope(all[manifestIndex], manifestFile.bytes, (status, reason) =>
      sink.add("Net identifier scope", status, {file:fileName(manifestFile),object:"Design/HierarchyMode"}, reason)).manifest;
    const docs = all.flatMap(r => r.documents || []), libs = all.flatMap(r => r.library || []);
    if (!docs.length && !libs.length && !all.some(r => r.pairing?.skipped)) throw Error(manifest ? "Select the project together with its referenced documents: " + manifest.paths.join(", ") : "No supported documents or library entries were found.");
    const p = A().project(String(options.name || manifest?.name || WaffleImportFormats.stem(WaffleImportLink.namingFile(docs, designs).name)));
    p.documents = docs; p.library = libs;
    const families = all.flatMap(r => r.componentFamilies || []);
    if (families.length) p.componentFamilies = families;
    if (manifest) {
      provenance.manifest = manifest;
      for (const d of docs) d.sourceProject = manifest.name;
      if (manifest.drillPlots?.length) p.sourceDrillPlots = manifest.drillPlots;
      if (manifest.parameters) p.parameters = {...manifest.parameters};
    }
    const notes = [], libraryMembers = new Map(entries.map(e=>[e,new Set()])), sourceMatches = new Map();
    for (const [i,r] of all.entries()) {
      const f = designs[i], e = entry.get(f);
      for (const [j,doc] of (r.documents || []).entries()) {
        e.documents.push(doc.id);
        const rules = globalThis.WaffleImportFormats?.sourceClassDefaults?.(unscoped[i].documents[j]);
        if (rules) (provenance.classRuleDefaults ||= []).push({documentId:doc.id,rules});
        sink.add(doc.kind === "pcb" ? "PCB document" : "Schematic document","kept",{file:fileName(f),object:doc.name});
      }
      for (const def of r.library || []) {
        // A paired definition belongs to both source library files even when the pairer returned
        // its complete library on the first result.
        const origins = libraryOrigins.get(def.id) || [def.source,def.source?.footprint].filter(o=>o?.file);
        if (!origins.length) { libraryMembers.get(e).add(def.id); continue; }
        for (const origin of origins) {
          const path = origin.path || origin.file || origin.name;
          const key = JSON.stringify([origin.sha256,path,origin.name]);
          let candidates = sourceMatches.get(key);
          if (!candidates) {
            const same = entries.filter(x => !origin.sha256 || x.sha256 === origin.sha256);
            const exact = same.filter(x=>fileName(x) === path);
            candidates = exact.length ? exact : same.filter(x=>x.name === path || x.name === origin.name);
            sourceMatches.set(key,candidates);
          }
          if (candidates.length === 1) {
            libraryMembers.get(candidates[0]).add(def.id);
          } else if (candidates.length) {
            (provenance.libraryAlternatives ||= []).push({id:def.id,member:path,files:candidates.map(fileName)});
          }
        }
      }
      const libraryRules = new Map((r.libraryRules || []).map(rule=>[rule.note,rule]));
      for (const [index,n] of (r.notes || []).entries()) {
        const prefix = fileName(f) + " — ", rule = libraryRules.get(index);
        const line = prefix + (rule ? rule.prefix+" ["+rule.source+"]" : n);
        if (rule) (provenance.libraryRules ||= []).push({source:{file:fileName(f),object:rule.source},sha256:e.sha256,
          summary:line,prefix:prefix+rule.prefix,text:rule.text});
        notes.push(line); sink.note(line);
      }
      if (r.pairing) provenance.pairing = r.pairing;
    }
    for (const [e,ids] of libraryMembers) e.library = [...ids];
    WafflePCB.addProfileJobs(p,manifest);
    const deferred = globalThis.WafflePolygonPour ? new Set() : null;
    const linked = WafflePCBPours.keepSigned(docs, p.library, () => {
      P().adoptIdentities(p, provenance, options.identityBindings);
      return WaffleImportLink.reconcile(p, docs, manifest?.netScope, manifest?.netColors);
    }, p, deferred ? {deferred} : undefined);
    if (options.role === "harvest") {
      globalThis.WaffleLoadExportModules?.(["library-harvest"]);
      const {library, report} = WaffleLibraryHarvest.harvest(p);
      const parts = {...p, documents:[], library}; // The sheets and boards stay behind.
      globalThis.WaffleFormat2Model.quantize(parts);
      validate(parts); provenance.pairing = report;
      const members = manifest && projectMembers(manifest, files);
      provenance.absent = (members?.refs || []).filter(ref => /\.(schdoc|pcbdoc)$/i.test(ref) && !members.selected(ref));
      provenance.notes = provenance.absent.map(notOpened);
      return {model:parts, provenance};
    }
    // Altium keeps variants on the project manifest; KiCad and OrCAD keep theirs on read results.
    const variantSources = [
      ...(manifest?.variants?.length ? [[manifest, designs[manifestIndex]]] : []),
      ...all.map((r, i) => r.variants?.length ? [r, designs[i]] : null).filter(Boolean)
    ];
    for (const [src, file] of variantSources) {
      const appliedVariants = WaffleImportLink.applyVariants(p, src, sink, file && fileName(file));
      for (const note of appliedVariants?.notes || []) { notes.push(note); sink.note(note); }
    }
    P().adoptVariantIdentities?.(p, provenance, options.identityBindings);
    // An integrated library beside a design is where its parts came from, not one of its documents: only the parts placed from it join.
    // The sheets and boards draw their own copies, and name the library and the part that each was placed from.
    const placed = new Set(all.flatMap(r => r.placedFrom || []).filter(Boolean)), defs = new Map(p.library.map(d => [d.id, d]));
    for (const e of docs.length ? entries.filter(e => /\.intlib$/i.test(e.name)) : []) {
      const key = id => WaffleAltiumRecords.libraryPart(e.name, defs.get(id).name), unused = new Set(e.library.filter(id => !placed.has(key(id))));
      if (unused.size < e.library.length) sink.add("Library part","kept",{file:fileName(e)},undefined,e.library.length - unused.size);
      if (!unused.size) continue;
      p.library = p.library.filter(d => !unused.has(d.id)); e.library = e.library.filter(id => !unused.has(id));
      provenance.identityBindings = provenance.identityBindings?.filter(([, id]) => !unused.has(id));
      sink.add("Library part","dropped",{file:fileName(e)},"The design does not use this part. Open the integrated library on its own to add its parts.",unused.size);
    }
    // Altium's per-sheet component classes that equal the classes Waffle generates from the linked sheets.
    for (const {board, note} of WaffleImportLink.settleComponentClasses(p, docs) || []) {
      const line = (board.sourceName || board.name) + " — " + note; notes.push(line); sink.note(line);
    }
    notes.unshift(...linked.notes);
    notes.push(...(p.importNotes || []));
    if (manifest) {
      const {refs, integrated, selected} = projectMembers(manifest, files);
      for (const ref of integrated) sink.add("Project member",selected(ref)?"kept":"dropped",{file:fileName(manifestFile),object:ref},
        selected(ref) ? undefined : "The library was not in the selection. The design has its own copies of the parts that it uses.");
      for (const ref of refs) {
        const found = selected(ref);
        sink.add("Project member",found?"kept":"dropped",{file:fileName(manifestFile),object:ref},found ? undefined : "Referenced file was not in the selection.");
        if (!found) notes.push(notOpened(ref));
      }
    }
    provenance.sourceRules = rules(p, options.source_rules, all, designs, sink, notes);
    if (!provenance.pairing && options.role === "library") {
      const P = globalThis.WaffleLibraryPairing, mismatches = [];
      for (const d of libs) if (d.symbol && d.footprint && P) {
        const {noPad, noPin} = P.difference(P.pinsOf(d), P.padsOf(d.footprint), d.pinMap);
        if (noPad.length || noPin.length) mismatches.push({name: d.name, noPad, noPin});
      }
      provenance.pairing = {components: libs.length, paired: libs.filter(d => d.symbol && d.footprint).length,
        symbolOnly: libs.filter(d => d.symbol && !d.footprint).length, footprintOnly: libs.filter(d => !d.symbol && d.footprint).length,
        identical: [], ambiguous: [], unmatched: [], unused: [], mismatches, skipped: 0, notes: [...new Set(notes)]};
    }
    p.importNotes = provenance.notes = [...new Set(notes)];
    validate(p);
    sink.finish();
    // Verify source-filled polygons while the raw board and its source rules can
    // still be compared with the importer’s original whole-board signature.
    const adopted = globalThis.WafflePolygonPour?.adoptSourceCopper(p, {deferSignatures: true, deferred});
    P().separate(p,provenance);
    if (options.release) {
      for (const file of [...files, ...provenance.files]) file.bytes = null;
      globalThis.gc?.();
    }
    settle(p,provenance,fidelity,onlyAltium ? globalThis.WaffleAltiumRecords.TICK_GRID : undefined,adopted);
    return {model:p,provenance};
  }
  function dbLibImport(files, options, fidelity) {
    const D = globalThis.WaffleLibraryImportDbLib;
    if (!D) throw Error("Database library importer is unavailable in this build.");
    const manifest = files.find(f => /\.(dblib|svndblib)$/i.test(f.name));
    const table = files.find(f => /\.(csv|tsv|txt|xlsx)$/i.test(f.name));
    if (!table) throw Error("Select the .DbLib/.SVNDbLib together with its CSV or XLSX component table.");
    const config = manifest ? D.parseDbLib(manifest.bytes, manifest.name) : null;
    const parsedTable = /\.xlsx$/i.test(table.name) ? D.parseXlsx(table.bytes, {sheet: config?.tableName}) : D.parseCsv(table.bytes, table.name);
    const sourceFiles = files.filter(f => /\.(schlib|pcblib|intlib|lbr|kicad_sym|kicad_mod)$/i.test(f.name))
      .map(f => ({name: f.name, path: f.path || f.name, bytes: f.bytes, sha256: WaffleSourceFile.sha256(f.bytes)}));
    const built = D.buildDefinitions({config, rows: parsedTable.rows, headers: parsedTable.headers, sourceFiles,
      existing: options.existing, fileName: (manifest || table).name, sha256: WaffleSourceFile.sha256((manifest || table).bytes),
      tableName: parsedTable.sheetName || config?.tableName || ""});
    const p = A().project(String(options.name || WaffleImportFormats.stem((manifest || table).name)));
    p.library = built.library;
    p.importNotes = built.report.notes;
    const provenance = {version: 1, files: files.map(original), pairing: built.report, notes: built.report.notes};
    fidelity.note(built.report.notes.join(" "));
    validate(p);
    P().adoptIdentities(p, provenance, options.identityBindings);
    P().separate(p, provenance);
    settle(p, provenance, fidelity);
    return {model: p, provenance};
  }
  const design = {import:designImport};
  return Object.freeze({altium:design,"altium-dblib":{import:dbLibImport},kicad:design,eagle:design,easyeda:design,orcad:design});
})();
