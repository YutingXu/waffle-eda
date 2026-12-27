"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../app/shared/encoding-crypto/base64.js");

// This engine only receives bytes from the Python host's native read lease.
globalThis.WaffleMCPFolder = (() => {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model;
  const C = globalThis.WaffleFormat2Closure;
  const DOCS = new Set(Object.keys(F.documentSuffix));
  const utf8 = new TextDecoder("utf-8", {fatal: true});
  const stepUTF8 = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
  let opened, writing; // writing: the steps of a new project (initial).
  // The reader of a project read beside the bound one (args.beside): a product's child, or the source of a layout block.
  // The bound project's own reader stays as it was, so what is saved next is still planned against it.
  let beside;

  const {encode: base64, decode: bytes} = globalThis.WaffleBase64;

  function formatDiagnostic(file, owner) {
    const message = F.unsupportedMessage(file);
    return message ? {owner, version:file.header.formatVersion, features:file.unsupportedFeatures, message} : null;
  }

  function start({full, models, sourceRules}, body) {
    writing = undefined; // An import stopped between its steps leaves its project here.
    const root = M.parse(bytes(body), {kind: "project"});
    const manifest = M.manifest(root), files = new Map();
    opened = {root, manifest, files, models: models ? new Map() : null, bindings: [], version: null};
    const docs = manifest.members.filter(ref => DOCS.has(ref.kind) || ref.kind === "opaque").map(ref =>
      ref.kind === "opaque" ? {...ref, kind: ref.fileKind, read_only: true} : ref);
    if (full) {
      // A revision's chunk packs are read only when a command reads a revision (revisionPack below).
      opened.cursor = C.steps(root, {skipOptional: true,
        onNative(file, ref) { files.set(ref.path, file); },
        // A member of a kind this build does not know: its bytes, which a revision's snapshot carries as they are.
        onOpaque(ref, raw) { (opened.opaque ||= new Map()).set(ref.path, Uint8Array.from(raw)); },
        onBinding(binding) { opened.bindings.push(binding); },
      });
      return next(opened.cursor.next());
    }
    const format = formatDiagnostic(root, {kind:"project", id:root.header.id});
    return {id: root.header.id, name: manifest.project.name, format: root.header.formatVersion,
      ...(format && {format_diagnostics:[format]}),
      documents: docs, libraries: manifest.members.filter(ref => ref.kind === "library"),
      ...(sourceRules && {imports: manifest.members.filter(ref => ref.kind === "import-index")})};
  }

  function next(state) {
    if (!state.done) return {request: state.value.ref, verify_model: !!state.value.model};
    opened.cursor = null;
    opened.version = state.value.sha256;
    opened.members = state.value.members;
    opened.unreadable = state.value.unreadable;
    return {source_sha256: opened.version};
  }

  function feed({model, modelEncoding, path}, body) {
    if (!opened.cursor) throw Error("Start the saved project verification before reading a member.");
    const state = opened.cursor.next(model || (body == null ? null : bytes(body)));
    if (model && opened.models) {
      if (modelEncoding === "utf-8") opened.models.set(path, {stepText: stepUTF8.decode(bytes(body))});
      else if (modelEncoding === "zlib") {
        const message = model.length
          ? "The STEP source contains bytes outside UTF-8. Its original bytes are preserved. Geometry views may replace characters in labels or omit an unreadable body."
          : "The saved STEP body is empty. Its original bytes are preserved.";
        opened.models.set(path, {zlib: body, diagnostic: {code: "model-bytes", path, message}});
      } else if (modelEncoding === "reference") {
        opened.models.set(path, {diagnostic: {code: "model-payload-limit", path,
          message: "The verified STEP source exceeds the embedded reader’s payload limit. The original is available in the saved project."}});
      } else throw Error("Unknown verified model payload encoding.");
    }
    return next(state);
  }

  function owner({path}, body) {
    const ref = opened.manifest.members.find(member => member.path === path);
    if (!ref) throw Error("The manifest does not reference " + path + ".");
    const file = M.parse(bytes(body), {kind: ref.kind, id: ref.id});
    F.checkMemberVersion(opened.root, file);
    opened.files.set(path, file);
    const libraries = DOCS.has(ref.kind) ? M.documentDependencies(file).libraries : [];
    const related = M.dependencies(file);
    return {
      libraries: libraries.map(id => {
        const ref = opened.manifest.members.find(member => member.id === id && member.kind === "library");
        if (!ref) throw Error("Missing library reference " + id + ".");
        return ref.path;
      }),
      assets: related.filter(ref => ref.kind === "asset" && /^(image|font)\//.test(ref.mediaType)),
    };
  }

  function sourceRules(binding, documentId) {
    const data = binding.metadata;
    if (!data.documents.includes(documentId)) return;
    const row = (data.provenance.fields || []).find(row =>
      row.type === "document" && row.id === documentId && Array.isArray(row.values?.sourceRules));
    if (row) return row.values.sourceRules;
  }

  function readRules({path,documentId}, body) {
    const ref = opened.manifest.members.find(member => member.path === path && member.kind === "import-index");
    if (!ref) throw Error("The project does not reference the selected import binding.");
    // A record the project opened without answers with its note; the readable ones answer with their rules.
    const I = globalThis.WaffleImportSidecars, data = bytes(body);
    let binding;
    try { binding = I.parse(data,ref); }
    catch (error) { return {note:I.unreadableNote(I.unreadable(data,ref,error)).text}; } // silent: probe (the note reports it)
    return {rules:sourceRules(binding,documentId)};
  }

  function project() {
    const [head, model] = projectModel();
    return [head, JSON.stringify(model)];
  }
  function projectModel() {
    const {files, manifest, version, models} = opened;
    const result = {...manifest.project, documents: [], library: []}, blocks = [];
    if (manifest.releases.length) result.releaseDescriptors = M.releaseDescriptors(manifest.releases);
    const counts = Object.create(null);
    const modelDiagnostics = new Set(), formatDiagnostics = [];
    const rootMode = formatDiagnostic(opened.root, {kind:"project", id:opened.root.header.id});
    if (rootMode) formatDiagnostics.push(rootMode);
    const modelPayload = models && (ref => {
      const payload = models.get(M.modelPath(ref));
      if (payload?.diagnostic) modelDiagnostics.add(payload.diagnostic);
      return payload;
    });
    for (const ref of manifest.members) {
      const file = files.get(ref.path);
      if (!file) continue;
      const diagnostic = formatDiagnostic(file, {kind:ref.kind, id:ref.id, path:ref.path});
      if (diagnostic) formatDiagnostics.push(diagnostic);
      if (DOCS.has(ref.kind)) {
        result.documents.push(M.document(file, {name: ref.name, modelPayload}));
        if (ref.kind === "pcb") {
          for (const binding of opened.bindings) {
            const rules = sourceRules(binding,ref.id);
            if (rules) { counts[ref.id] = rules.length; break; }
          }
        }
      }
      else if (ref.kind === "library") result.library.push(M.library(file, {modelPayload}));
      else if (ref.kind === "block") blocks.push(M.block(file, {modelPayload}));
    }
    if (blocks.length) result.layoutBlocks = blocks;
    const assets = M.revisionAssetPaths(manifest.project.revisions);
    const notes = [...(opened.unreadable || []).map(lost => globalThis.WaffleImportSidecars.unreadableNote(lost).text), ...globalThis.WaffleLayers.unknownNotes(result)];
    return [{source_rule_counts: counts, source_sha256: version, project_id: opened.root.header.id, project_format: opened.root.header.formatVersion,
      ...(modelDiagnostics.size && {model_diagnostics: [...modelDiagnostics]}),
      ...(formatDiagnostics.length && {format_diagnostics:formatDiagnostics}),
      ...(notes.length && {import_notes:notes}),
      opaque_documents: manifest.members.filter(ref => ref.kind === "opaque").map(({id, fileKind, name}) => ({id, kind: fileKind, name, read_only: true})),
      ...(manifest.revisionPacks.length && {revision_packs: manifest.revisionPacks.map(ref => ({...ref, path: M.assetPath(ref)}))}),
      ...(assets.length && {revision_assets: assets.sort()}),
      ...(version && {members: opened.members.map(({path, sha256}) => [path, sha256]),
        manifest_sha256: F.sha256(F.serialize(opened.root))})}, result];
  }
  // The frozen revisions' chunk packs, read on demand (automation.py revision_store): one pack per call, checked against
  // the manifest's reference. Their chunks wait in revisionStore until the session adopts them (headless.js
  // adopt_revision_store); the chunks each pack holds stay as packIndex, which the folder writer plans against.
  // Report each failed read once. The store identifies affected revisions on adoption.
  function revisionPack({sha256, missing}, body) {
    const ref = opened?.manifest.revisionPacks.find(pack => pack.sha256 === sha256);
    if (!ref) throw Error("The saved project lists no such revision chunk pack.");
    let chunks;
    try { if (missing || body == null) throw Error("missing"); chunks = M.revisionPackChunks(bytes(body), ref); }
    catch {
      const reason = typeof missing === "string" ? missing : missing || body == null ? "missing" : "damaged";
      opened.packIndex ||= [];
      (opened.failedPacks ||= new Map()).set(sha256, reason);
      return [{chunks: 0, unavailable: reason}];
    }
    const hashes = Object.keys(chunks);
    opened.failedPacks?.delete(sha256);
    opened.revisionStore = Object.assign(opened.revisionStore || {}, chunks);
    opened.packIndex = [...(opened.packIndex || []).filter(pack => pack.ref.sha256 !== sha256), {ref, hashes}];
    return [{chunks: hashes.length}];
  }

  // What the revisions a product asks for, by letter or ID, are read from. One the project does not have is left out.
  // newest: also the newest released revision.
  function revisionNeeds({revisions, newest}) {
    const {manifest} = opened, Store = globalThis.WaffleRevisionStore, entries = [...new Set([...revisions.map(ref => Store.find(manifest.project, ref)), newest && Store.releasedOf(manifest.project).at(-1)])].filter(Boolean);
    const packs = new Map(entries.flatMap(r => manifest.revisionPacksOf[r.id] || []).map(ref => [ref.sha256, {sha256: ref.sha256, path: M.assetPath(ref)}]));
    return {packs: [...packs.values()], assets: M.revisionAssetPaths(entries).sort()};
  }
  // The project read beside the bound one, as a product's child (assembly.js): owner has the revisions whose packs were
  // read and, with working, the saved design. manufacturing: also the import data its fabrication files need, as
  // {provenance, notes}, once every member was read. Its reader is let go.
  function child({working, manufacturing}) {
    const reader = beside, own = opened;
    beside = undefined;
    opened = reader;
    try {
      const owner = working ? projectModel()[1] : {...reader.manifest.project};
      owner.revisionStore = reader.revisionStore || {};
      globalThis.WaffleRevisionStore.checkSnapshots(owner, owner.revisionStore, {packsOf: reader.manifest.revisionPacksOf, failed: reader.failedPacks, missingAssets: reader.missingAssets});
      if (!manufacturing) return {owner};
      const [{import_notes: notes = []}, provenance] = exportProvenance({manufacturing});
      return {owner, provenance: JSON.parse(provenance), notes};
    } finally { opened = own; }
  }

  // After the native transaction, only installed bytes with their actual
  // receipt hashes can replace the corresponding verified owner projections.
  function refresh({previous, manifestPath}, body) {
    if (!opened || opened.version !== previous) return [{refresh:false}];
    const rows = JSON.parse(utf8.decode(bytes(body))), P = globalThis.WaffleProposal;
    let root = opened.root, manifest = opened.manifest;
    const files = new Map(), documents = [], changed = new Map();
    const modelPayload = opened.models && (ref => opened.models.get(M.modelPath(ref)));
    for (const row of rows) {
      const raw = bytes(row.data);
      if (F.sha256(raw) !== row.sha256) return [{refresh:false}];
      if (row.path === manifestPath) {
        const next = M.parse(raw, {kind:"project",id:root.header.id}), value = M.manifest(next);
        if (!P.equal(value.members, manifest.members) || !P.equal(M.dependencies(next), M.dependencies(root))) return [{refresh:false}];
        root = next; manifest = value;
        continue;
      }
      const prior = opened.files.get(row.path), ref = manifest.members.find(ref => ref.path === row.path);
      if (!prior || !ref || !DOCS.has(ref.kind)) return [{refresh:false}];
      const next = M.parse(raw, {kind:ref.kind,id:ref.id});
      F.checkMemberVersion(root,next);
      if (!P.equal(M.dependencies(next), M.dependencies(prior)) ||
          !P.equal(M.documentDependencies(next), M.documentDependencies(prior))) return [{refresh:false}];
      files.set(row.path,next);
      changed.set(row.path,{sha256:C.nativeDigest(next,row.sha256),physicalSha256:row.sha256,length:raw.length});
      documents.push(M.document(next,{name:ref.name,modelPayload}));
    }
    const members = opened.members.map(member => changed.has(member.path) ? {...member,...changed.get(member.path)} : member);
    const version = M.projectVersion(root,members);
    for (const [path,file] of files) opened.files.set(path,file);
    Object.assign(opened,{root,manifest,members,version});
    return [{refresh:true,source_sha256:version,manifest_sha256:F.sha256(F.serialize(root)),
      members:members.map(({path,sha256})=>[path,sha256])}, JSON.stringify({
      name:rows.some(row=>row.path===manifestPath) ? manifest.project.name : undefined, documents})];
  }

  function exportProvenance({documentId, manufacturing, originals}) {
    if (!opened?.version) throw Error("Verify the saved native project before using its import data.");
    const I = globalThis.WaffleImportSidecars;
    const entries = opened.bindings.map(I.restore).filter(entry => !documentId || entry.documents.includes(documentId));
    const documents = documentId ? new Set([documentId]) : null;
    const groups = [...entries.map(I.exportProvenance), ...opened.unreadable.map(I.unreadableGroup)];
    const lacking = I.exportNotes(groups, documents);
    const head = {source_sha256: opened.version, ...(lacking.length && {import_notes: lacking})};
    if (originals) head.originals = entries.flatMap(({index}) => index.inputs.map(input => ({
      kind: "source", path: I.logical(input.sha256), bindingPath: index.ref.path, inputId: input.id,
      sha256: input.sha256, byteLength: input.byteLength})));
    return [head, JSON.stringify(manufacturing ? I.manufacturingProvenance(groups, documentId) : groups)];
  }

  // Write a new project from a translated or template model (body, its JSON), a step per call: what a step leaves is
  // freed before the next, and the host takes the members in pieces (automation.py save_import_folder). The
  // originals stay with the host, which sends their digests and stores each at the path the last answer names.
  const PIECE = 6 << 20;
  function initial({report, provenance, sources}, body) {
    writing = undefined;
    writing = write(JSON.parse(body), report, provenance, sources);
    return writeStep();
  }
  // The project is let go with its last step, a step that throws, or a host that gives up (initial_stop).
  function writeStep() {
    const steps = writing;
    writing = undefined;
    const {value, done} = steps.next();
    if (!done) writing = steps;
    return value;
  }
  function initialStop() { writing = undefined; return [{}]; }
  function initialNext() {
    if (!writing) throw Error("Start the new project before taking its next step.");
    globalThis.gc?.(); // Between steps little is live. The system helper and the Node worker expose it.
    return writeStep();
  }
  function *write(project, report, provenance, sources) {
    const I = globalThis.WaffleImportSidecars, G = globalThis.WaffleFormat2Models;
    const inputs = sources.map(({name, path, sha256, byteLength}) => {
      const reported = (provenance.files || []).find(file => file.name === name && (file.path || file.name) === path);
      if (reported?.sha256 && reported.sha256 !== sha256) throw Error("The isolated translator used different bytes for " + name + ".");
      return {...reported, name, path, sha256, byteLength, held: true};
    });
    const documents = project.documents.map(d => d.id);
    yield [{}];
    const converted = M.fromEditor({model: project, provenance}, {encodeModel: G.encode, owned: true});
    project = null;
    yield [{}];
    // Each written file goes to the host and is let go before the import record is packed. Only a project with frozen
    // revisions needs them all for its version (projectVersion).
    const written = converted.files.splice(1), revised = M.dependencies(converted.manifest).some(ref => ref.optional);
    const digests = [];
    let length = 0, parts = [], pieces = [], held = 0;
    // An answer: parts [[path, length], ...] and their bytes, one after another. A large member takes several.
    const flush = () => {
      const data = new Uint8Array(held);
      let at = 0;
      for (const piece of pieces) { data.set(piece, at); at += piece.length; }
      const answer = [{parts}, base64(data)];
      parts = []; pieces = []; held = 0;
      return answer;
    };
    const member = function *(path, data) {
      digests.push({path, sha256: F.sha256(data)});
      length += data.length;
      for (let at = 0; at < data.length;) {
        const piece = data.subarray(at, at + PIECE - held);
        parts.push([path, piece.length]); pieces.push(piece);
        at += piece.length; held += piece.length;
        if (held === PIECE) yield flush();
      }
    };
    for (const [index, {path, file}] of written.entries()) {
      if (!revised) written[index] = null;
      yield* member(path, F.serialize(file));
    }
    for (const {path, bytes} of [...converted.models.splice(0), ...converted.assets.splice(0)]) yield* member(path, bytes);
    yield flush();
    const retained = I.prepareSync([{documents, names: inputs.map(f => f.name), report,
      provenance: {...converted.provenance, files: inputs}, residuals: converted.residuals, binding: {modelDiagnostics: converted.modelDiagnostics}}]);
    for (const [path, bytes] of retained.files) yield* member(path, bytes);
    const originals = new Map((retained.refs.length ? inputs : []).map((file, index) => [I.logical(file.sha256), {file, index}]));
    for (const [path, {file}] of originals) { digests.push({path, sha256: file.sha256}); length += file.byteLength; }
    const manifest = F.edit(converted.manifest, {put: retained.refs}), version = M.projectVersion(manifest, digests, revised ? written : undefined);
    yield* member(converted.manifestPath, F.serialize(manifest));
    yield* member(I.IGNORE, new TextEncoder().encode(I.ignoreText));
    yield flush();
    return [{manifest: converted.manifestPath, version, bytes: length, originals: Array.from(originals, ([path, {index}]) => ({path, index})),
      retained_inputs: retained.refs.length ? inputs.length : 0, ...(retained.notes.length && {notes: retained.notes})}];
  }

  // open_project create: the editor's template, validated, for initial() to write.
  function template({id, name}) {
    const project = globalThis.WaffleTemplates.make(id, {name});
    globalThis.Waffle.validate(project);
    return [{}, JSON.stringify(project)];
  }

  // The assets and models only a revision names: read with its packs (automation.py revision_store), so a revision
  // whose asset is gone is unavailable rather than restored with a reference the project cannot find.
  function revisionAsset({path}) {
    (opened.missingAssets ||= new Set()).add(path);
    return [{missing: path}];
  }
  const actions = {start, feed, owner, project, refresh, revision_needs: revisionNeeds, revision_pack: revisionPack, revision_asset: revisionAsset, version:()=>({source_sha256:opened?.version}),
    let_go: () => { opened = undefined; return {}; },
    read_rules: readRules, export_provenance: exportProvenance, initial, initial_next:initialNext, initial_stop:initialStop, template};
  function run(args, body) {
    const action = actions[args.action];
    if (!action) throw Error("Unknown native folder reader operation.");
    if (!args.beside) return action(args, body);
    const own = opened;
    opened = beside;
    try { return action(args, body); }
    finally { beside = opened; opened = own; }
  }
  return Object.freeze({run, saved: () => opened, child});
})();
