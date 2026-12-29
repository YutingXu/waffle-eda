"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
// A folder window's saved canonical owners live here, in the worker. Rendering receives only a
// projection. A save stages an immutable next cursor and installs it only at native durable ack.
globalThis.WaffleFolderProjectEngine = (() => {
  const Host = globalThis.WaffleKernelHost;
  const utf8 = new TextEncoder();
  const DIR = {schematic: ".wsch", pcb: ".wpcb", drawing: ".wdraw", panel: ".wpanel", library: ".wlib", block: ".wblock"};
  const KINDS = Object.keys(DIR);
  const documentKeys = ["board", "sheet", "docId", "documentId"];
  const ownerReferenceKey = new RegExp('"(?:' + [...documentKeys, "sha256"].join("|") + ')":');
  const object = x => x && typeof x === "object";
  const sameAsset = (a,b) => a.sha256 === b.sha256 && a.byteLength === b.byteLength && a.mediaType === b.mediaType;
  const assetMetadata = ref => ref.mediaType + ":" + ref.byteLength;
  const tableOwner = row => row?.kind === "tableCell" ? row.tableId : row?.kind === "notebookTable" ? row.id : null;
  const tableAssetKey = (table,ref) => table + "\0" + ref.sha256;
  const assetConflict = () => { throw Error("Conflicting asset references."); };
  function bytesOf(record) {
    if (record.bytes instanceof Uint8Array) return record.bytes;
    if (record.bytes instanceof ArrayBuffer) return new Uint8Array(record.bytes);
    if (typeof record.data !== "string") throw Error("The folder reader did not return bytes for " + record.path + ".");
    return globalThis.WaffleBase64.decode(record.data);
  }
  const dataOf = globalThis.WaffleBase64.encode;
  const isDoc = kind => KINDS.includes(kind) && kind !== "library" && kind !== "block";
  // A step names what only an earlier worker held (folder-project.js projectWorker). worker-restarted: its operation has
  // to begin again. worker-outdated: the window has already gone on from there, so this worker starts from it again.
  const replaced = code => Object.assign(Error("The project worker restarted during this step. Try again."),{code});
  const SPLICED_ABOVE = 65536; // bytes
  function spliced(current, edits) {
    let offset = 0;
    const parts = [];
    for (const edit of edits) {
      parts.push(current.subarray(offset,edit.offset),utf8.encode(edit.insert));
      offset = edit.offset + edit.remove;
    }
    parts.push(current.subarray(offset));
    return joined(parts);
  }
  function joined(parts) {
    const bytes = new Uint8Array(parts.reduce((n,part) => n + part.length,0));
    let at = 0;
    for (const part of parts) { bytes.set(part,at); at += part.length; }
    return bytes;
  }
  const basename = path => path.split("/").at(-1);
  const stem = path => basename(path).replace(/\.[^.]+$/, "");
  // The reader's portable path rule decides, so a name it refuses is never written.
  function filename(name, kind) {
    const invalid = () => Error("Choose a valid Waffle document name.");
    if (typeof name !== "string" || name !== name.normalize("NFC") || !name || name.includes("/") || /[. ]$/.test(name)
        || utf8.encode(name + DIR[kind]).length > 240) throw invalid();
    try { return globalThis.WaffleFormat2.portablePath(name + DIR[kind]); }
    catch { throw invalid(); }
  }
  // Document rows contain their actual owning references. Never turn arbitrary strings or
  // provenance paths into authorised reads. A visible view requests just its geometry and images.
  function references(owner, membership) {
    const definitions = new Set(), documents = new Set(), assets = new Map();
    function walk(v) {
      if (!object(v)) return;
      if (Array.isArray(v)) {
        for (const child of v) if (object(child)) walk(child);
        return;
      }
      if (typeof v.def === "string" && (v.kind === "part" || membership.get(v.def)?.kind === "library")) definitions.add(v.def);
      for (const k of documentKeys) {
        if (typeof v[k] === "string" && isDoc(membership.get(v[k])?.kind) && v[k] !== owner.id) documents.add(v[k]);
      }
      if (v.sha256 !== undefined && /^[0-9a-f]{64}$/.test(v.sha256) && Number.isSafeInteger(v.byteLength) && v.byteLength >= 0 && typeof v.mediaType === "string")
        assets.set(v.sha256, {sha256: v.sha256, mediaType: v.mediaType, byteLength: v.byteLength});
      for (const key of Object.keys(v)) {
        if (key.startsWith("x-")) continue;
        const child = v[key];
        if (object(child)) walk(child);
      }
    }
    walk(owner);
    return {definitions: [...definitions], documents: [...documents], assets: [...assets.values()]};
  }
  function parsedMember(record, codec, model, options) {
    const bytes = bytesOf(record);
    // A custom projection can derive references that have no corresponding on-disk property.
    const nativeDocument = isDoc(options.kind) && codec === globalThis.WaffleFormat2 && model === globalThis.WaffleFormat2Model;
    let ownerLinks = true, file;
    try {
      file = model.parse(bytes, nativeDocument ? {...options, onDecoded(header, body) {
        ownerLinks = ownerReferenceKey.test(header) || ownerReferenceKey.test(body);
      }} : options);
    } catch (error) {
      // The member's path travels with the error, so whoever reports it names the file.
      if (error && typeof error === "object" && !error.path) error.path = record.path;
      throw error;
    }
    // Retained syntax may escape a key that the canonical reference scan would see.
    const noOwnerLinks = !ownerLinks && !file.newer && !file.readOnly && !file.retainsSyntax;
    return {file, noOwnerLinks, path: record.path, sha256: record.sha256, length: bytes.length};
  }
  function create(codec = globalThis.WaffleFormat2, model = globalThis.WaffleFormat2Model,
    upgrades = globalThis.WaffleFormat2Upgrades?.current) {
    const saved = new Map(), drafts = new Map(), external = new Map(), grantedAssets = new Map();
    const tableAssetIndexes = new WeakMap(), pendingReads = new Map();
    let manifest, members, follow, conversion, seq = 0, outdated = false;
    const outdate = () => { outdated = true; return replaced("worker-outdated"); };
    const itemAssets = item => item ? (model.ownerDependencies?.(item,{purpose:"save"}) || references(item,members).assets) : [];
    function countTableAsset(index, table, ref, delta) {
      const key=tableAssetKey(table,ref), metadata=assetMetadata(ref);
      let counts=index.get(key);
      if (!counts) index.set(key,counts=new Map());
      const count=(counts.get(metadata) || 0)+delta;
      if (count > 0) counts.set(metadata,count); else counts.delete(metadata);
      if (!counts.size) index.delete(key);
    }
    function tableAssetIndex(file, refs) {
      let index=tableAssetIndexes.get(file);
      if (!index) {
        index=new Map();
        for (const ref of refs ?? model.documentDependencies(file).assets) {
          const table=tableOwner(file.get(ref.ownerId));
          if (table) countTableAsset(index,table,ref,1);
        }
        tableAssetIndexes.set(file,index);
      }
      return index;
    }
    function checkTableAssets(file, row, dependencies, previous) {
      for (const ref of dependencies) {
        const counts=tableAssetIndex(file).get(tableAssetKey(row.tableId,ref));
        if (!counts) continue;
        const metadata=assetMetadata(ref), old=previous.find(asset=>asset.sha256 === ref.sha256);
        const replaced=old && assetMetadata(old);
        const removed=Number(replaced!==undefined && replaced!==metadata && counts.get(replaced)===1);
        if (counts.size > Number(counts.has(metadata))+removed) assetConflict();
      }
    }
    function tableAssetPatch(before, after, edits) {
      if (before === after || !tableAssetIndexes.has(before)) return;
      const changes=[];
      function take(file,id,delta) {
        const row=file.get(id), table=tableOwner(row);
        if (table) for (const ref of itemAssets(row)) changes.push({table,ref,delta});
      }
      for (const id of edits.remove) take(before,id,-1);
      for (const {id} of edits.put) {
        take(before,id,-1);
        take(after,id,1);
      }
      return {before,changes};
    }
    function applyManifest(record, install = true, item = parsedMember(record, codec, model, {kind: "project"}), stage = false) {
      const projection = model.manifest(item.file);
      if (projection.releases?.length) projection.project.releaseDescriptors = model.releaseDescriptors(projection.releases);
      const indexed = projection.members.map(r => r.name ? r : {...r,name:stem(r.path)});
      if (install) {
        const index = new Map(indexed.map(ref => [ref.id,ref]));
        if (stage) follow = {members:index, manifest:item, saved:new Map()};
        else { members = index; manifest = item; }
      }
      return {project:projection.project,members:indexed,entry:projection.entryDocument,revisionPacks:projection.revisionPacks,revisionPacksOf:projection.revisionPacksOf,
        newer: !!item.file.newer, readOnly: !!(item.file.readOnly || projection.readOnly),
        unsupportedFeatures:item.file.unsupportedFeatures ?? [], formatDiagnostic:codec.unsupportedMessage?.(item.file),
        manifestPath: item.path, sha256: item.sha256};
    }
    function projected(ref, item, file = item.upgrade ?? item.file, index = members) {
      const kind = ref.kind;
      const {owner, dependencies} = kind === "library" ? {owner: model.library(file)} :
        kind === "block" ? {owner: model.block(file)} : model.documentWithDependencies(file, {name:ref.name});
      if (dependencies && file.header.requires?.includes(codec.tableFeature)) tableAssetIndex(file,dependencies.assets);
      // A merged in-memory document can introduce links that were absent in the disk record.
      const deps = dependencies && file === item.file && item.noOwnerLinks ?
        {definitions: [], documents: [], assets: []} : references(owner, index);
      if (dependencies) {
        deps.definitions = dependencies.libraries;
        for (const asset of dependencies.assets)
          if (!deps.assets.some(r => r.sha256 === asset.sha256)) deps.assets.push(asset);
      }
      // A layout block brings its parts' definitions with it.
      if (kind === "block") deps.definitions = deps.definitions.filter(id => !owner.library?.some(d => d.id === id));
      return {id: ref.id, kind, path: ref.path, owner, deps, sha256: item.sha256,
        readOnly: !!file.readOnly, unsupportedFeatures:file.unsupportedFeatures ?? [],
        formatDiagnostic:codec.unsupportedMessage?.(file), upgradePending:!!item.upgrade};
    }
    function projectSavedOwner(ref, item, index) {
      if (isDoc(ref.kind) && !item.file.readOnly && !item.file.retainsSyntax &&
          upgrades?.pending(item.file.header.formatVersion)) {
        const {header, records} = upgrades.project(item.file.header, item.file.records());
        item.upgrade = codec.create(header, records, model.readOptions(ref.kind, ref.id));
      }
      return projected(ref, item, undefined, index);
    }
    // Both a new read and an accepted conflict advance the saved cursor only
    // when finishRead confirms the editor installed that exact member.
    function stageRead(token, id, item) {
      if (!token) throw Error("The folder read is no longer active.");
      if (!pendingReads.has(token)) pendingReads.set(token, {items:new Map()});
      pendingReads.get(token).items.set(id, item);
    }
    function readOwner(record, ref, {install = true, stage, readToken} = {}) {
      if (stage && !follow) throw replaced("worker-restarted");
      const item = parsedMember(record, codec, model, {kind:ref.kind, id:ref.id});
      const target = stage ? follow : null;
      codec.checkMemberVersion((target?.manifest ?? manifest).file, item.file);
      const result = projectSavedOwner(ref, item, target?.members);
      // The editor has its projection: the cursor keeps each row's text, and an edit parses the rows it reads.
      codec.release(item.file);
      if (target) target.saved.set(ref.id, item);
      else if (readToken) stageRead(readToken, ref.id, item);
      else if (install) saved.set(ref.id, item);
      else external.set(ref.id, {ref,item});
      return result;
    }
    function resolveExternal({id, choice, change}) {
      const incoming = external.get(id), held = saved.get(id);
      if (!incoming) throw Error("Read the changed file again.");
      const {ref,item} = incoming;
      // (With no saved copy, lost with a worker, nothing tells whose change is whose: there is no merge.)
      if (choice === "merge" && !held) throw Error("The saved copy both versions of " + ref.name + " came from is no longer held. Choose which version to keep.");
      const inline = new Map(), refused = "Resolve this structural change by accepting the disk version.";
      let file = item.upgrade ?? item.file;
      if (choice !== "disk" && change) {
        const isBlock = ref.kind === "block";
        if (ref.kind === "library" || change.deleted || change.name && change.name !== ref.name && !isBlock)
          throw Error(refused);
        const own = change.put.map(editItem), whole = change.owner && !isBlock && wholeDocument(change,own), put = whole?.items ?? own, state = staging();
        const previous = held ?? item;
        // (Nor who took out what only the disk has: it stays.)
        const patch = isBlock ? model.blockEdits(previous.file, change.owner, {state,blobs:change.blobs}) : editDocument(previous, held || !whole ? change : {...change,owner:undefined,settings:{...whole,items:undefined}}, state, put);
        if (state.models.size) throw Error(refused);
        for (const row of put) if (row.kind === "image" && !row.asset) inline.set(row.id,row);
        const conflicts = [...patch.put.map(r => r.id), ...patch.remove].filter(id =>
          JSON.stringify(previous.file.get(id)) !== JSON.stringify(item.file.get(id)));
        if (patch.header && JSON.stringify(previous.file.header) !== JSON.stringify(item.file.header))
          conflicts.push(item.file.header.id);
        if (choice === "merge" && conflicts.length) return {conflicts};
        file = codec.applyDelta(item.file, patch).file;
      }
      const result = projected(ref, item, file);
      // An image not saved yet keeps its bytes in the editor: the folder has no file for its reference.
      if (inline.size) result.owner.items = result.owner.items.map(row => inline.get(row.id) ?? row);
      return result;
    }
    function acceptExternal({id, readToken, sha256}) {
      const next = external.get(id);
      if (next?.item.sha256 !== sha256) throw Error("Read the changed file again.");
      stageRead(readToken, id, next.item);
      return true;
    }
    // What an edit writes beside its own file: pictures and 3D models.
    const staging = () => ({payloads:new Map(),models:new Map(),residuals:[],modelDiagnostics:[],trackResiduals:false});
    const editItem = item => typeof item === "string" ? JSON.parse(item) : item;
    // Objects the editor put before others, or in another order, get position keys between those around them there.
    // runs: [object before, the edited objects in their order, object after], for each place (folder-project.js runsOf).
    function editDocument(base, change, state, put) {
      const edits = documentRows(base,change,state,put);
      if (!change.runs) return edits;
      const {file} = base, rows = new Map(edits.put.map(row => [row.id,row])), order = id => id === null ? null : file.get(id)?.order;
      let {runs} = change;
      // (Two changes merged outside Waffle can have one key for two objects, with none between them: the list is ordered whole.)
      if (runs.some(([before,,after]) => before !== null && after !== null && order(before) >= order(after))) {
        const elsewhere = new Set([...edits.remove,...runs.flatMap(([,ids]) => ids)]), behind = new Map(runs), ids = [...behind.get(null) || []];
        for (const {id} of model.documentWithDependencies(file,{}).owner.items) if (!elsewhere.has(id)) ids.push(id,...behind.get(id) || []);
        runs = [[null,ids,null]];
      }
      for (const [before,ids,after] of runs)
        for (const [id,key] of model.orderKeys(ids,order,{before:order(before),after:order(after),tail:file.tailOrder})) {
          const row = rows.get(id) ?? file.get(id);
          if (row && row.order !== key) rows.set(id,{...row,order:key});
        }
      return {...edits,put:[...rows.values()]};
    }
    function documentRows(base, change, state, put = change.put.map(editItem)) {
      const doc = change.settings || {id: change.id, kind: change.kind, layerSpellings: change.layerSpellings};
      if(change.tableCells?.length && change.tableBase!==base.sha256)throw model.staleTable();
      if (change.owner) {
        // A document that comes back whole can differ from the saved one: another draft's, say.
        const {items,...fields} = wholeDocument(change,put), here = new Set(items.map(item => item.id));
        const gone = model.documentWithDependencies(base.file,{}).owner.items.map(item => item.id).filter(id => !here.has(id));
        const edits = model.documentEdits(base.file, fields, {put:items,remove:gone,settings:true,copperBases:change.copperBases,state,blobs:change.blobs});
        return {...edits,put:edits.put.filter(row => JSON.stringify(row) !== JSON.stringify(base.file.get(row.id)))};
      }
      return model.documentEdits(base.file, doc, {put,remove:change.remove,tableCells:change.tableCells,settings:!!change.settings,
        copperBases:change.copperBases,state,blobs:change.blobs});
    }
    const physical = file => codec.serializePhysical?.(file) ?? codec.serialize(file);
    function write(path, expected, file, edits) {
      return edits ? edits.length ? {path, expected, splice: {base: expected, edits}} : null :
        {path, expected, data: dataOf(physical(file))};
    }
    // The whole document a change carries, with the edits made to it since.
    function wholeDocument(change,put) {
      const items = new Map((change.owner.items || []).map(editItem).map(item => [item.id,item]));
      for (const id of change.remove || []) items.delete(id);
      for (const item of put) items.set(item.id,item);
      for (const [id,copperBasis] of change.copperBases || []) if (items.has(id)) items.set(id,{...items.get(id),copperBasis});
      const inOrder = change.runs?.flatMap(([,ids]) => ids).map(id => items.get(id)).filter(Boolean);
      return {...change.owner,...change.settings,items:inOrder ?? [...items.values()]};
    }
    function convertOwner(change,state,put) {
      const options = {state,blobs:change.blobs};
      if (typeof importScripts === "function" && !globalThis.WaffleFormat2Models) loadModelCodec();
      if (change.kind === "library") return model.createLibrary(change.owner,options);
      // (An edit of a listed document names the saved copy the worker held when it was captured.)
      if (!change.owner) throw members.has(change.id) ? replaced("worker-restarted") : Error("Read the new document before saving it.");
      if (change.kind === "block") return model.createBlock(change.owner,change.id,options);
      return model.createDocument(wholeDocument(change,put),options);
    }
    // A manifest row as the index of members has it (applyManifest).
    const asMember = row => ({...row,name:row.name ?? stem(row.path),kind:row.docKind || (row.kind === "layoutBlock" ? "block" : row.kind)});
    function appendOrder(tail) { return (tail || "") + "V"; }
    const rawPath = (id,kind,name) => kind === "library" ? "libraries/" + filename(id,kind) : filename(name,kind);
    function parseNativeCopy({id,kind,bytes}) {
      const file = model.parse(bytes,{kind,id});
      codec.checkMemberVersion(manifest.file,file);
      if (!file.readOnly) throw Error("The native copy does not require read-only handling.");
      return file;
    }
    async function validateNativeCopy(copy, read) {
      const file = parseNativeCopy(copy), path = rawPath(copy.id,copy.kind,copy.name);
      const ids = new Set([copy.id,...[...file.records()].map(row => row.id)]);
      if (ids.has(manifest.file.header.id) || [...manifest.file.records()].some(row => ids.has(row.id)))
        throw Error("A document or record in this read-only file already exists in the project.");
      const check = row => {
        if (codec.pathKey(row.path) === codec.pathKey(path))
          throw Error("A file with that name already exists in the project.");
      };
      for (const ref of members.values()) {
        check(ref);
        if (ref.kind !== "library" && !isDoc(ref.kind)) continue;
        const entry = await read(ref.path);
        const existing = model.parse(bytesOf(entry),{kind:ref.kind,id:ref.id});
        if ([...existing.records()].some(row => ids.has(row.id)))
          throw Error("A record in this read-only file already exists in the project.");
      }
      if (await read(path,true)) throw Error("A file with that name already exists in the project folder.");
      return {path, ids:[...ids], diagnostic:codec.unsupportedMessage?.(file)};
    }
    // New records' IDs, by scope, from one plan to the next until a save of them is accepted (format-2-model.js
    // withIdMemo): a revision's snapshot (designFiles) and the save that follows give a new record the same ID.
    const newIds = new Map();
    function plan(message) {
      if (!model.withIdMemo) return planDraft(message);
      const drawn = new Map(), out = model.withIdMemo(newIds, () => planDraft(message), drawn), draft = drafts.get(out.token);
      if (draft) draft.drawn = [...drawn.keys()];
      // A snapshot plans the whole design: a scope it did not draw is a record the design no longer has.
      if (message.snapshot) for (const scope of [...newIds.keys()]) if (!drawn.has(scope)) newIds.delete(scope);
      return {...out,newIds:[...newIds]};
    }
    function planDraft(message) {
      const repairedBefore = codec.textRepairs();
      if (manifest.file.readOnly) throw new codec.FormatError("read-only-format", codec.unsupportedMessage?.(manifest.file) ||
        "This project requires a newer Waffle version and is read-only.");
      const targets = [], updates = new Map(), membership = [], dropped = [], assets = new Map(), existingAssets = new Map();
      const requirements = new Map();
      const encoded = staging();
      let rowsEncoded = 0, stagedBytes = 0;
      // The frozen revisions (message.revisions, the editor's revision-store.js packPlan): one new pack of the chunks no kept
      // pack holds, written in this save's transaction before the manifest that lists it. A pack it drops leaves the list
      // only: its file stays, as every asset does (no host deletes one without a project-wide reachability check), so no
      // save, finished or not, removes a pack a revision needs.
      const revisions = message.revisions, newPacks = revisions ? model.stageRevisionPacks(encoded, revisions.chunks) : [];
      // What a revision names that the design held only in memory is written as the design's own is.
      if (message.revisionAssets) model.stageHeld(encoded,message.revisionAssets);
      const revisionPacks = revisions && model.revisionPacksOf(revisions, newPacks);
      const manifestEdit = message.manifest || revisions ?
        model.manifestEdits(manifest.file, message.manifest || model.manifest(manifest.file).project, {revisionPacks, snapshot: !!message.snapshot}) : null;
      let tail, upgraded;
      function retainAsset(ownerId, asset, knownAssets) {
        const requested = requirements.get(asset.sha256), grant = grantedAssets.get(asset.sha256);
        if (requested && !sameAsset(requested,asset) || grant && !sameAsset(grant,asset)) assetConflict();
        requirements.set(asset.sha256,asset);
        if (grant || knownAssets.some(ref=>sameAsset(ref,asset))) return;
        const staged = message.attachments.find(a => a.ownerId === ownerId && sameAsset(a.assetRef,asset));
        if (staged) assets.set(asset.sha256,{ref:asset,request:{path:"assets/"+asset.sha256,expected:null,assetToken:staged.assetToken}});
        else existingAssets.set(asset.sha256,asset);
      }
      function retainDependencies(ownerId, dependencies, known) {
        for (const asset of dependencies) retainAsset(ownerId,asset,known);
      }
      const activeUpgrade = message.upgradeOwnerId, changes = [...message.changes];
      if (saved.get(activeUpgrade)?.upgrade && !changes.some(change => change.id === activeUpgrade))
        changes.push({id:activeUpgrade, put:[], remove:[]});
      for (const change of changes) {
        const base = saved.get(change.id), ref = members.get(change.id);
        if (base?.file.readOnly && !(change.deleted && change.nativeCopy)) throw new codec.FormatError("read-only-format", codec.unsupportedMessage?.(base.file) ||
          ref.name + " requires a newer Waffle version and is read-only.");
        if (base?.upgrade && !change.deleted && change.id !== activeUpgrade)
          throw new codec.FormatError("read-only-format", "Save " + ref.name + " on its own to upgrade its native format.");
        if (change.deleted) {
          if (ref) {
            // (A snapshot or a draft may leave out a member this window never read, or has no base of: m.omit, folder-project.js.)
            if (!base && (message.omit || []).includes(change.id)) { dropped.push(change.id); continue; }
            if (!base) throw Error("Read " + ref.name + " before removing it.");
            if (change.copyProof && change.copyProof.sha256 !== base.sha256)
              throw Error(ref.name + " has changed on disk. It could not be removed by Undo.");
            targets.push({path:ref.path,expected:base.sha256,remove:true,
              ...(change.copyProof && {nativeCopy:change.copyProof})});
            dropped.push(change.id);
          }
          continue;
        }
        const kind = ref?.kind || change.kind;
        let name = change.name || ref?.name || change.owner?.name;
        // (A sheet a kept draft adds from the folder's copy: a document here keeps its name.)
        if (change.added) {
          const paths = [...new Map([...members,...membership.map(row => [row.id,row])])].map(([,row]) => row.path);
          if (paths.some(path => codec.pathKey(path) === codec.pathKey(filename(name,kind)))) name = model.pathStem(model.pathPool(paths)("",name,DIR[kind]),DIR[kind]);
        }
        const renamed = !!ref && isDoc(kind) && ref.name !== name;
        // (A layout block keeps the path it was first saved to.)
        const path = kind === "block" && !ref ? model.pathPool([manifest.path,...[...members.values(),...membership].map(row => row.path)])("libraries/",name,DIR.block) : renamed ? ref.path.slice(0, ref.path.length - basename(ref.path).length) + filename(name, kind) :
          ref ? ref.path : kind === "library" ? "libraries/" + filename(change.id, kind) : filename(name, kind);
        if (!base || renamed) {
          const old = ref && manifest.file.get(ref.id);
          tail ??= manifest.file.tailOrder;
          membership.push({...old, kind: isDoc(kind) ? "document" : kind === "block" ? "layoutBlock" : "library", id: change.id,
            ...(isDoc(kind) ? {docKind: kind} : {}), name, path, order:old?.order || (tail = appendOrder(tail))});
        }
        let result = null, file, schematicEdits;
        if(change.tableCells?.length && (!base || base.upgrade || renamed || kind!=="schematic"))throw model.staleTable();
        const put = !base && change.nativeCopy ? [] : (change.put || []).map(editItem);
        if (!base) file = change.nativeCopy ? parseNativeCopy({...change,bytes:change.nativeCopy}) : convertOwner(change,encoded,put);
        else {
          if (base.upgrade) codec.checkMemberVersion(manifest.file, base.upgrade);
          const editing = base.upgrade ? {...base, file:base.upgrade} : base;
          if (!isDoc(kind) && typeof importScripts === "function" && !globalThis.WaffleFormat2Models) loadModelCodec();
          const edits = isDoc(kind) ? editDocument(editing,change,encoded,put) :
            (kind === "block" ? model.blockEdits : model.libraryEdits)(editing.file,change.owner,{state:encoded,blobs:change.blobs});
          if (kind === "schematic" && !base.upgrade) schematicEdits = edits;
          result = codec.applyDelta(editing.file, edits);
          if (base.upgrade) {
            result.splices = result.physicalSplices = null; // The offsets still name the older physical owner.
            upgraded = change.id;
          }
          rowsEncoded += (edits.put?.length || 0) + Number(!!edits.header);
          file = result.file;
        }
        if (!result) rowsEncoded += file.size + 1;
        if (codec.tableFeature) {
          const at = membership.findIndex(row => row.id === change.id);
          const reference = at >= 0 ? membership[at] : ref && manifest.file.get(ref.id);
          const next = reference && codec.tableReference(reference,file);
          if (next && next !== reference) {
            if (at >= 0) membership[at] = next;
            else membership.push(next);
          }
        }
        if (!change.nativeCopy) {
          for (const value of change.owner?.items ?? []) {
            const item = editItem(value);
            retainDependencies(change.id,itemAssets(item),itemAssets(base?.file.get(item.id)));
          }
          const certifiedTables = new Set(change.tableCells?.map(edit => edit.id));
          const comparedTables = new Set(certifiedTables);
          for (const item of put) {
            // Full validation also detects one asset hash used with conflicting type or length
            // across cell and fallback references in the same table.
            const dependencies = itemAssets(item);
            if (!dependencies.length) continue;
            const previous = base?.file.get(item.id);
            const native = schematicEdits && previous?.kind === "notebookTable" && file.get(item.id);
            if (native?.kind === "notebookTable") {
              // The physical table owner contains its own asset references. The planned cell rows
              // below account for changed cell references without requiring unchanged placeholders.
              comparedTables.add(item.id);
              retainDependencies(change.id,itemAssets(native),itemAssets(previous));
            } else retainDependencies(change.id,dependencies,itemAssets(previous));
          }
          if (comparedTables.size) for (const row of schematicEdits.put) {
            if (row.kind !== "tableCell" || !comparedTables.has(row.tableId)) continue;
            const dependencies=itemAssets(row);
            if (!dependencies.length) continue;
            const known=itemAssets(base.file.get(row.id));
            if (certifiedTables.has(row.tableId)) checkTableAssets(base.file,row,dependencies,known);
            retainDependencies(change.id,dependencies,known);
          }
        }
        if (!base && change.nativeCopy) {
          targets.push({path,expected:null,data:dataOf(change.nativeCopy),...(change.copyProof && {nativeCopy:change.copyProof})});
        } else if (renamed && base && file === base.file) {
          // The source owner's canonical bytes can be reused verbatim on a pure rename.
          targets.push({path, expected: null, data: dataOf(physical(file))});
        } else {
          const entry = write(path, base && !renamed ? base.sha256 : null, file, renamed ? null : message.draft ? result?.physicalSplices : result?.splices);
          if (entry) targets.push(entry);
        }
        // (A snapshot or a draft can rename a document with no saved copy: folder-project.js baseless.)
        if (renamed) targets.push({path: ref.path, expected: base?.sha256 ?? null, remove: true});
        if (file !== base?.file || renamed) stagedBytes += file.byteLength;
        const assetPatch=schematicEdits && tableAssetPatch(base.file,file,schematicEdits);
        updates.set(change.id, {file, path, assetPatch});
      }
      // A document can take the path of one that leaves with another draft, or its own in other letter case: one file is
      // replaced, or the old one goes first.
      for (const gone of targets.filter(row => row.remove && !row.nativeCopy)) {
        const next = targets.find(row => !row.remove && row.expected === null && codec.pathKey(row.path) === codec.pathKey(gone.path));
        if (!next) continue;
        targets.splice(targets.indexOf(gone), 1);
        if (next.path === gone.path) next.expected = gone.expected;
        else targets.splice(targets.indexOf(next), 0, gone);
      }
      // The lists a member came into before the end, or moved in, in the order the editor has them. Members it has not
      // read are not among them and keep their places.
      for (const ids of message.lists || []) for (const [id,order] of model.orderKeys(ids,id => manifest.file.get(id)?.order,{tail:manifest.file.tailOrder})) {
        const row = membership.find(row => row.id === id);
        if (row) row.order = order;
        else if (members.has(id) && manifest.file.get(id).order !== order) membership.push({...manifest.file.get(id),order});
      }
      const importChanges = new Map(message.importIndexes?.map(ref => [ref.id, ref]));
      const detached = [];
      if (message.importIndexes) {
        for (const r of members.values()) if (r.kind === "import-index" && !importChanges.has(r.id)) detached.push(r.id);
        for (const [id, row] of importChanges)
          if (manifest.file.get(id) && codec.canonical(manifest.file.get(id)) === codec.canonical(row)) importChanges.delete(id);
      }
      const put = [...(manifestEdit?.put || []), ...membership, ...importChanges.values()];
      // A kept pack must still be on disk as it was read (the read granted it): no manifest names a pack it lacks.
      for (const ref of revisions?.keep || []) retainAsset(manifest.file.header.id,ref,[]);
      for (const row of manifestEdit?.put ?? []) if (row.kind === "datasheetRef" && row.value.asset) {
        const prior = manifest.file.get(row.id)?.value?.asset;
        retainAsset(manifest.file.header.id,row.value.asset,prior ? [prior] : []);
      }
      const remove = [...(manifestEdit?.remove || []), ...dropped, ...detached];
      if (put.length || remove.length || manifestEdit?.header) {
        let header = manifestEdit?.header;
        if (dropped.includes(manifest.file.header.entryDocument)) {
          header = {...(header || manifest.file.header)};
          delete header.entryDocument;
        }
        let featureChange;
        if (codec.tableFeature && (membership.length || dropped.length)) {
          const changed = new Map(membership.map(row => [row.id,row]));
          const left = new Set(dropped);
          const need = membership.some(row => row.requires?.includes(codec.tableFeature)) ||
            [...manifest.file.records()].some(row => row.kind === "document" && !changed.has(row.id) && !left.has(row.id) && row.requires?.includes(codec.tableFeature));
          if (!!manifest.file.header.requires?.includes(codec.tableFeature) !== need) {
            header = codec.withTable(header || manifest.file.header,need);
            featureChange = codec.tableFeature;
          }
        }
        const delta = {put,remove,...(header ? {header} : {}),...(featureChange ? {featureChange} : {})};
        const {file, splices} = codec.applyDelta(manifest.file, delta);
        // A new or renamed member must pass the reader's own path checks (portable components, and
        // no two paths that differ only by case or Unicode form), or the saved project cannot open.
        if (membership.length) codec.manifestMembers(file);
        const entry = write(manifest.path, manifest.sha256, file, splices);
        if (entry) { targets.push(entry); stagedBytes += file.byteLength; }
        rowsEncoded += put.length + Number(!!delta.header);
        updates.set(manifest.file.header.id, {file, path: manifest.path, manifest: true});
      }
      const token = ++seq;
      const payloads = new Map();
      for (const payload of encoded.payloads.values()) {
        const required=requirements.get(payload.ref.sha256);
        if (required && !sameAsset(required,payload.ref)) assetConflict();
        payloads.set(payload.path,{bytes:payload.bytes,sha256:payload.sha256});
        assets.delete(payload.ref.sha256);
        existingAssets.delete(payload.ref.sha256);
      }
      for (const model of encoded.models.values()) {
        const bytes = loadModelCodec().encode(model.raw);
        payloads.set(model.path,{bytes,sha256:codec.sha256(bytes)});
      }
      // Staged attachments a frozen revision names (a pasted image released, then deleted from the design before a
      // save): written with this save, as the design's own would have been.
      for (const {assetRef, assetToken} of message.revisionAttachments || []) {
        const path = "assets/" + assetRef.sha256;
        if (!payloads.has(path) && !assets.has(assetRef.sha256) && !grantedAssets.has(assetRef.sha256))
          assets.set(assetRef.sha256,{ref:assetRef,request:{path,expected:null,assetToken}});
      }
      const binary = [...payloads].map(([path,{bytes}]) => ({path,expected:null,data:dataOf(bytes)}));
      drafts.set(token, {encoded,updates,membership,dropped,detached,imports:[...importChanges.values()],assets,packs:newPacks.map(pack => pack.ref)});
      const plan = [...binary,...Array.from(assets.values(),asset=>asset.request),...targets], transferBytes = plan.reduce((total, entry) =>
        total + (entry.data?.length || 0) + (entry.splice?.edits || []).reduce((n,row)=>n+utf8.encode(row.insert).length,0), 0);
      for (const {assetRef} of message.attachments) if (assets.has(assetRef.sha256)) stagedBytes += assetRef.byteLength;
      for (const {bytes} of payloads.values()) stagedBytes += bytes.length;
      return {token,plan,membership:membership.map(asMember),dropped,upgraded,revisionPacks:newPacks,textRepairs:codec.textRepairs() - repairedBefore,payloads:[...payloads].map(([path,{sha256}]) => ({path,sha256})),
        existingAssets:[...existingAssets.values()].filter(r => !assets.has(r.sha256)),
        metrics:{rowsEncoded,unrelatedVisits:0,stagedBytes,transferBytes}};
    }
    function accepted(token, hashes) {
      const next = drafts.get(token);
      if (!next) return false;
      drafts.delete(token);
      for (const scope of next.drawn || []) newIds.delete(scope);
      for (const id of [...next.dropped,...next.detached]) { saved.delete(id); members.delete(id); }
      for (const r of next.membership) members.set(r.id, asMember(r));
      for (const r of next.imports) members.set(r.id,{...r,kind:"import-index"});
      for (const [hash,{ref}] of next.assets) grantedAssets.set(hash,ref);
      for (const ref of next.packs) grantedAssets.set(ref.sha256,ref); // a written pack is kept by the next save as read
      for (const [id, member] of next.updates) {
        const hash = hashes[member.path];
        if (!hash) continue;
        const {assetPatch,...current}=member;
        const previous=saved.get(id);
        // Advance an index only from the saved cursor that actually supplied this plan.
        if (assetPatch && previous?.file === assetPatch.before && !tableAssetIndexes.has(current.file)) {
          const index=tableAssetIndexes.get(previous.file);
          if (index) {
            for (const {table,ref,delta} of assetPatch.changes) countTableAsset(index,table,ref,delta);
            tableAssetIndexes.delete(previous.file);
            tableAssetIndexes.set(current.file,index);
          }
        }
        const base = {...current, sha256: hash};
        if (member.manifest) manifest = base;
        else { codec.release(base.file); saved.set(id, base); }
      }
      return true;
    }
    function closureOwnerList(ref) {
      return ref?.kind === "library" ? "library" : ref?.kind === "block" ? "layoutBlocks" :
        isDoc(ref?.kind) ? "documents" : null;
    }
    async function archiveSaved({record,read,readBatch,strictModels,snapshotId}) {
      const archive = Host.get("projectArchive"), side = Host.get("importSidecars");
      if (!archive || !side) throw Error("Project archive support is not loaded.");
      const {path:manifestPath} = record;
      let refs;
      const checked = await archive.verifyClosure({manifestPath,
        read:async path => bytesOf(path === manifestPath ? record : await read(path)),
        readBatch:readBatch && (async paths => (await readBatch(paths)).map(bytesOf)),
        loadModels:strictModels ? () => loadModelCodec(false) : undefined,
        onManifest(file) {
          const root = applyManifest(record,true,{...record,file});
          refs = new Map(root.members.map(ref => [ref.path,ref]));
        },
        onNative(file, ref) {
          const live = refs.get(ref.path);
          // Preserve saved owner and upgrade validation using the parsed closure file.
          if (closureOwnerList(live)) projectSavedOwner(live,{file});
        }
      });
      return archive.archive({...checked,snapshotId,read:async path => {
        if (path !== side.IGNORE) return checked.files.get(path);
        const ignore = await read(path);
        return ignore == null ? side.ignoreText : bytesOf(ignore);
      }});
    }
    // The import records a project opens without (probe), off the editor's thread.
    function probeRecords({records}) {
      const side = Host.get("importSidecars");
      if (!side) throw Error("Import provenance support is not loaded.");
      return records.map(({ref,file}) => side.probe(bytesOf(file),ref)).filter(Boolean);
    }
    async function readClosure({record,full,read,readBatch,verifyOnly,proveModels}) {
      const root = applyManifest(record), refs = new Map(root.members.map(r => [r.path,r]));
      const kindOf = closureOwnerList;
      if (full) {
        const owners = new Map();
        if (!globalThis.WaffleFormat2Closure && typeof importScripts === "function")
          importScripts("../../kernel/format2/format-2-closure.js");
        const verify = globalThis.WaffleFormat2Closure.verify;
        const checked = await verify(manifest.file,async (path,ref) => { const value = await read(path,ref); return value == null && ref.guessed ? null : bytesOf(value); },{
          accelerateDigests:true,
          loadModels:() => loadModelCodec(false),
          proveModels:verifyOnly && proveModels,
          readBatch:readBatch && (async (paths,refs) => (await readBatch(paths,refs)).map((value,index)=>
            verifyOnly && proveModels && refs[index].kind === "model" ? value : bytesOf(value))),
          onNative(file, ref) {
            const live = refs.get(ref.path), list = kindOf(live);
            if (list) {
              const {owner} = projected(live,{file});
              if (!verifyOnly) owners.set(live,owner);
            }
          }
        });
        if (verifyOnly) return {sha256:checked.sha256};
        for (const ref of root.members) {
          const list = kindOf(ref);
          if (list) (root.project[list] ||= []).push(owners.get(ref));
        }
        return {project:root.project,...checked};
      }
      const owners = root.members.filter(kindOf);
      const width = readBatch ? 8 : 1;
      for (let offset = 0; offset < owners.length; offset += width) {
        const group = owners.slice(offset,offset+width);
        const records = group.length === 1 ? [await read(group[0].path,group[0])] :
          await readBatch(group.map(ref => ref.path));
        for (const [index,ref] of group.entries())
          (root.project[kindOf(ref)] ||= []).push(readOwner(records[index],ref).owner);
      }
      return {project:root.project};
    }
    // The order every folder host installs a new project in: images, PDFs and 3D models, then the files that name them,
    // then the manifest. A save that is interrupted then never leaves a file naming an attachment the folder lacks.
    function installOrder(rows, manifestPath) {
      const place = ({path}) => path === manifestPath ? 2 : /^(assets|models)\//.test(path) ? 0 : 1;
      return rows.slice().sort((a,b) => place(a) - place(b));
    }
    function copyPlan({files,plan,original,manifest:target}) {
      const rows = new Map(files.map(row => [row.path,row]));
      for (const change of plan) {
        const previous = rows.get(change.path);
        if ((previous ? (previous.sha256 || codec.sha256(bytesOf(previous))) : null) !== change.expected)
          throw Error(change.path + " changed on disk. Review it before saving a copy.");
        if (change.remove) { rows.delete(change.path); continue; }
        if (change.splice) {
          rows.set(change.path,{path:change.path,bytes:spliced(bytesOf(previous),change.splice.edits)});
        } else rows.set(change.path,change);
      }
      const manifestRow = rows.get(original);
      rows.delete(original);
      const rename = new Set([...rows.keys()].map(codec.pathKey));
      if (rename.has(codec.pathKey(target))) throw Error("The folder manifest name collides with a project member.");
      rows.set(target,{...manifestRow,path:target});
      return installOrder([...rows.values()],target).map(({path,data,bytes,text}) =>
        ({path,expected:null,data:data ?? dataOf(bytes || utf8.encode(text))}));
    }
    function conversionMembers() {
      const {manifestPath,files,assets,models} = conversion;
      const rows = files.filter(row => row.path !== manifestPath).map(({path,file}) => ({path,bytes:codec.serialize(file)}));
      rows.push(...assets);
      for (const {path,bytes,raw} of models) rows.push({path,bytes:bytes || loadModelCodec().encode(raw)});
      return rows;
    }
    // This worker takes the place of a lost one, or starts again from the window (folder-project.js restoreWorker): first
    // the project file, as last read and with the saves since (its digest is checked here), then each member read again.
    // What the lost worker had staged is gone, and an attachment it had verified is verified again by the save that needs it.
    function restore(m) {
      if (m.record) { readOwner(m.record,m.ref,m); return true; }
      const [first,...saves] = m.manifest;
      const bytes = saves.reduce((bytes,save) => save.splice ? spliced(bytes,save.splice.edits) : bytesOf(save),bytesOf(first));
      if (codec.sha256(bytes) !== m.sha256) throw Error("The project worker could not be restarted from this window. Reopen the folder to continue editing.");
      outdated = false; follow = null; seq = Math.max(seq,m.tokens);
      saved.clear(); external.clear(); grantedAssets.clear();
      for (const [scope,ids] of m.newIds) if (!newIds.has(scope)) newIds.set(scope,ids);
      applyManifest({path:first.path,bytes,sha256:m.sha256});
      return true;
    }
    async function run({op, ...m}) {
      if (outdated && op !== "restore") throw replaced("worker-outdated");
      switch (op) {
        case "restore": return restore(m);
        case "manifest": {
          const item = parsedMember(m.record, codec, model, {kind: "project"}), root = applyManifest(m.record, m.install !== false, item, m.stage);
          if (m.settings) root.sameSettings = model.sameManifest(item.file, m.settings);
          if (m.held) root.removed = m.held.filter(key => model.manifestField(key) && !Object.hasOwn(root.project, key));
          if (m.stage && m.local) root.edits = model.manifestChanges(manifest.file, m.local, root.project);
          return root;
        }
        // Compare against the saved or incoming design only when every member is available.
        // Unread members must never make an outgoing snapshot look redundant.
        case "followDesign": {
          const source = m.previous ? {manifest,members,saved} : follow;
          if (!source) throw replaced("worker-restarted");
          const root = source.manifest, files = [{path:root.path, bytes:codec.serialize(model.designManifest(root.file))}];
          for (const ref of source.members.values()) {
            if (!isDoc(ref.kind) && !["library","block","opaque"].includes(ref.kind)) continue;
            const item = source.saved.get(ref.id) || saved.get(ref.id);
            if (!item || item.path !== ref.path) return null;
            files.push({path:ref.path,bytes:physical(item.file)});
          }
          return {manifestPath:root.path,files};
        }
        case "endFollow":
          if (m.accept) {
            if (!follow) throw outdate();
            ({members, manifest} = follow);
            for (const [id, item] of follow.saved) saved.set(id, item);
            if (m.switched) external.clear();
          }
          follow = null;
          return true;
        case "owner": return readOwner(m.record, m.ref, m);
        case "owners": return m.records.map((record,i) => readOwner(record,m.refs[i],m));
        case "finishRead": {
          const pending = pendingReads.get(m.readToken), ref = m.conflict;
          if ([...m.installed,...(ref ? [ref.id] : [])].some(id => !pending?.items.has(id))) throw m.review ? replaced("worker-restarted") : outdate();
          // A disk review can go stale while this reply is in flight. Keep
          // references to the previous cursors until the editor acknowledges it.
          if (m.review) {
            const previous = m.installed.map(id => [id,saved.get(id),external.get(id)]);
            const old = ref && external.get(ref.id);
            pending.rollback = () => {
              if (ref && external.get(ref.id)?.item === pending.items.get(ref.id)) {
                if (old) external.set(ref.id,old); else external.delete(ref.id);
              }
              for (const [id,base,prior] of previous) if (saved.get(id) === pending.items.get(id)) {
                if (base) saved.set(id,base); else saved.delete(id);
                if (prior) external.set(id,prior);
              }
            };
          }
          for (const id of m.installed) {
            saved.set(id,pending.items.get(id));
            external.delete(id);
          }
          if (ref) external.set(ref.id,{ref,item:pending.items.get(ref.id)});
          return m.review || pendingReads.delete(m.readToken);
        }
        case "settleRead": {
          if (!m.accept) pendingReads.get(m.readToken)?.rollback?.();
          else if (!pendingReads.has(m.readToken)) throw outdate();
          return pendingReads.delete(m.readToken);
        }
        case "workspaceReferences": {
          const loaded = new Map(m.documents.map(row => [row.id,row]));
          return references(m.owner, {get:id => loaded.get(id) ?? members.get(id)}).documents;
        }
        case "savedOwner": {
          const ref = members.get(m.id), item = saved.get(m.id);
          return ref && item ? projected(ref,item) : null;
        }
        case "restoreMember": {
          const ref = members.get(m.id), base = saved.get(m.id);
          if (!ref || !m.bytes && !base) throw Error("Choose the missing project document.");
          let bytes = m.bytes;
          if (bytes) codec.checkMemberVersion(manifest.file, model.parse(bytes,{kind:ref.kind,id:ref.id}));
          else bytes = physical(base.file);
          return {path:ref.path,expected:null,data:dataOf(bytes)};
        }
        case "resolveExternal": return resolveExternal(m);
        case "acceptExternal": return acceptExternal(m);
        case "dropExternal": return external.delete(m.id);
        // Members the manifest no longer lists: their saved cursors go, so a save writes one back as new.
        case "forget": for (const id of m.ids) { saved.delete(id); external.delete(id); } return true;
        case "asset": {
          const bytes = bytesOf(m.record);
          if (codec.sha256(bytes) !== m.asset.sha256 || bytes.length !== m.asset.byteLength)
            throw Object.assign(Error("The attachment has changed on disk."),{path:m.record.path});
          if (m.persisted !== false) {
            const old=grantedAssets.get(m.asset.sha256);
            if (old && !sameAsset(old,m.asset)) assetConflict();
            grantedAssets.set(m.asset.sha256,m.asset);
          }
          return {bytes, assetRef: m.asset};
        }
        case "invalidateAsset": return grantedAssets.delete(m.sha256);
        // The frozen revisions' chunk packs, each checked against its reference: {store, packs: [{ref, hashes}], failed:
        // [{ref, reason}]}. A missing or damaged pack leaves the revisions that read it unavailable, not the project.
        // The design's files as a save would leave them (revision-store.js: a revision's snapshot): this save planned and not
        // written, every member as it would be written (the edited ones) or as saved (the others), and the manifest as a
        // snapshot holds it (format-2-model.js designManifest). {manifestPath, files: [{path, bytes}], payloads}.
        case "designFiles": {
          const omitted = (m.omit || []).filter(id => !m.changes.some(change => change.id === id)).map(id => ({id, deleted: true, put: [], remove: []}));
          const planned = plan({...m, changes: [...m.changes, ...omitted], revisions: null, snapshot: true});
          const draft = drafts.get(planned.token);
          drafts.delete(planned.token);
          const dropped = new Set(planned.dropped), paths = new Map();
          // (A member of a kind this build does not know is carried by its saved bytes: m.opaque {path: bytes}, which
          // the session reads when this says which it needs. No edit here could have changed it.)
          const opaque = new Map();
          for (const [id, ref] of members) if (!dropped.has(id)) {
            if (isDoc(ref.kind) || ref.kind === "library" || ref.kind === "block") paths.set(id, ref.path);
            else if (ref.kind === "opaque") opaque.set(ref.path, m.opaque?.[ref.path]);
          }
          const missing = [...opaque].filter(([, bytes]) => !bytes).map(([path]) => path);
          if (missing.length) return {missing};
          for (const row of planned.membership) paths.set(row.id, row.path);
          const files = [{path: manifest.path, bytes: codec.serialize(model.designManifest(draft.updates.get(manifest.file.header.id)?.file ?? manifest.file))}];
          // (A member this window has not read: m.unread {path: bytes} when the session has its bytes from elsewhere, a
          // revision's copy of it, else it says which it needs.)
          const unread = [];
          for (const [id, path] of paths) {
            const update = draft.updates.get(id), item = saved.get(id), given = !update && !item ? m.unread?.[path] : null;
            if (!update && !item && !given) { unread.push(path); continue; }
            files.push({path: update?.path ?? path, bytes: update ? codec.serialize(update.file) : given ? bytesOf({path, ...given}) : physical(item.file)});
          }
          if (unread.length) return {unread};
          for (const [path, record] of opaque) files.push({path, bytes: bytesOf({path, ...record})});
          return {manifestPath: manifest.path, files, payloads: model.heldBytes(draft.encoded), newIds: planned.newIds};
        }
        // The saved bytes of these documents, as a revision's snapshot reuses them (revision-store.js): {id: {bytes, refs}}.
        case "savedOwners": {
          const out = {};
          for (const id of m.ids || []) {
            const item = saved.get(id);
            if (!item || !isDoc(members.get(id)?.kind)) continue;
            out[id] = {bytes: codec.serialize(item.file), refs: model.dependencies(item.file).filter(r => r.kind === "asset" || r.kind === "model")
              .map(({sha256, mediaType, byteLength, kind}) => ({sha256, mediaType, byteLength, kind}))};
          }
          return out;
        }
        case "revisionPacks": {
          const store = {}, packs = [], failed = [];
          for (const [i, ref] of m.refs.entries()) {
            let chunks;
            if (!m.records[i]) { failed.push({ref, reason: "missing"}); continue; }
            try { chunks = model.revisionPackChunks(bytesOf(m.records[i]), ref); }
            catch (error) { /* silent: probe (the failure is the answer: the revisions that read it are unavailable) */ failed.push({ref, reason: "damaged", message: error.message}); continue; }
            const hashes = Object.keys(chunks);
            for (const h of hashes) store[h] = chunks[h];
            packs.push({ref, hashes});
            if (grantedAssets.get(ref.sha256) && !sameAsset(grantedAssets.get(ref.sha256),ref)) assetConflict();
            grantedAssets.set(ref.sha256,ref);
          }
          return {store, packs, failed, assetPaths:model.revisionAssetPaths(m.revisions)};
        }
        case "readModel": {
          const ref = model.modelRef(m.modelRef);
          const record = await m.read(model.modelPath(ref));
          return {bytes:loadModelCodec(false).decode(bytesOf(record),ref)};
        }
        case "validateMerged": {
          const kind = m.path.endsWith(".waffle") ? "project" : m.path.endsWith(".wblock") ? "block" :
            KINDS.find(kind => m.path.endsWith(DIR[kind]));
          if (!kind) throw Error("This type cannot be merged as native records.");
          const file = model.parse(m.text,{kind});
          if (kind === "project") model.manifest(file);
          return true;
        }
        // What draftOwners sent as a saved file and its edits, whole again.
        case "draftOwner": {
          const {row} = m, bytes = spliced(joined(m.base.filter(Boolean)),row.edits), sha256 = codec.sha256(bytes);
          if (sha256 !== row.desiredHash) throw Error("The private draft of " + (row.name || row.id) + " is damaged.");
          const entry = parsedMember({path:row.path,bytes,sha256},codec,model,{kind:row.kind,id:row.id});
          const {owner,deps} = projected(row,entry);
          return {owner,deps,binaries:model.dependencies(entry.file)};
        }
        case "draftDependency": {
          const entry = parsedMember(m.record,codec,model,{kind:m.ref.kind,id:m.ref.id});
          const row = projected(m.ref,entry);
          return {...row,binaries:model.dependencies(entry.file),newer:entry.file.newer};
        }
        case "draftBinary": { // A checked file as a design holds it in memory: a 3D model as its STEP text.
          const bytes = bytesOf(m.record), a = m.asset;
          if (a.kind === "model") return dataOf(await loadModelCodec().decode(bytes,{sha256:a.sha256,byteLength:a.byteLength}));
          if (codec.sha256(bytes) !== a.sha256 || bytes.length !== a.byteLength) throw Error("The recovery original changed.");
          return dataOf(bytes);
        }
        case "draftOwners": {
          // Work from the same immutable saved cursor and deltas used by Save, without advancing it.
          const staged = plan({...m,draft:true,changes:m.changes.filter(change => change.put)}), candidate = drafts.get(staged.token);
          try {
            const bases = new Map(), rows = m.changes.map(change => {
              const before = saved.get(change.id), ref = members.get(change.id);
              // (A definition that is only used, not changed, is kept as it was read.)
              const next = change.put ? candidate.updates.get(change.id) : {file:before.file,path:ref.path};
              const kind = ref?.kind || change.kind, name = change.name || ref?.name || change.owner?.name;
              const description = {id:change.id, kind, name, baseHash:before?.sha256 || null, basePath:ref?.path || null,
                path:next?.path || ref?.path, deleted:!!change.deleted, seq:change.seq, group:change.group, ...(change.used && {used:true})};
              if (!next) return {...description, owner:before && projected(ref,before).owner, desiredHash:null, assetRefs:[]};
              const bytes = physical(next.file), kept = {...description,desiredHash:codec.sha256(bytes),newer:!!next.file.newer};
              // The draft of a large saved file is that file, sent once, and what changes in it. Any other is the whole of it.
              const edits = change.put && before && next.file !== before.file ? staged.plan.find(row => row.path === next.path)?.splice?.edits : before && [];
              if (edits && before.file.byteLength > SPLICED_ABOVE && model.dependencies && !before.upgrade) {
                if (!m.bases?.includes(before.sha256) && !bases.has(before.sha256)) bases.set(before.sha256,physical(before.file));
                return {...kept,edits,assetRefs:model.dependencies(next.file)};
              }
              const projectedOwner = projected({id:change.id,kind,name,path:next.path},next);
              const binaries = model.dependencies ? model.dependencies(next.file) : projectedOwner.deps.assets;
              return {...kept,owner:projectedOwner.owner,binaries,
                ...(change.nativeCopy ? {nativeCopy: change.nativeCopy} : {}),
                deps:projectedOwner.deps,assetRefs:binaries};
            });
            const held = model.heldBytes(candidate.encoded).map(({path,mediaType,bytes}) => ({path,mediaType,data:dataOf(bytes)}));
            return {rows,held,bases:[...bases].map(([sha256,bytes]) => ({sha256,bytes})),verify:staged.existingAssets.map(a => a.sha256),newIds:staged.newIds};
          } finally { drafts.delete(staged.token); }
        }
        case "validateNativeCopy": return validateNativeCopy(m,m.read);
        case "plan": return plan(m);
        case "matchesSaved": {
          const change = m.change, base = saved.get(change.id), ref = members.get(change.id);
          if (!base || !ref || !isDoc(ref.kind) || change.owner || change.deleted || change.name && change.name !== ref.name) return false;
          return codec.applyDelta(base.file, editDocument(base, change, staging())).file === base.file;
        }
        case "accepted": {
          if (!accepted(m.token, m.hashes || {})) throw outdate();
          return true;
        }
        case "aborted": return drafts.delete(m.token);
        case "closure": return readClosure(m);
        case "probeRecords": return probeRecords(m);
        case "archiveSaved": return archiveSaved(m);
        // The images and 3D models the files of a plan name (those only a revision names are optional: the
        // manifest, planned last, gives way to the other files).
        case "planBinaries": {
          if (!drafts.has(m.token)) throw replaced("worker-restarted");
          const refs = [...drafts.get(m.token).updates.values()].reverse().flatMap(({file}) => model.dependencies(file));
          return [...new Map(refs.filter(ref => ref.kind === "asset" || ref.kind === "model").map(ref => [ref.path,ref])).values()];
        }
        case "copy": return copyPlan(m);
        case "convert": {
          const modelCodec = loadModelCodec(), source = m.provenance ? {model:m.project,provenance:m.provenance} : m.project;
          const repairedBefore = codec.textRepairs();
          conversion = model.fromEditor(source,{
            manifestPath:m.manifest,entryDocument:m.entryDocument,encodeModel:m.deferModelEncoding ? false : modelCodec.encode,negation:m.negation
          });
          // The conversion report is the first save's report; it names text saved with U+FFFD.
          const textRepairs = codec.textRepairs() - repairedBefore;
          return {residuals:conversion.residuals,modelDiagnostics:[...conversion.modelDiagnostics,...(textRepairs ? [codec.textRepairNote(textRepairs)] : [])],textRepairs};
        }
        case "draftConversionMembers": {
          if (!conversion) throw Error("Start the native conversion before preparing the recovery draft.");
          // The import binding depends on the precision residuals, but the other
          // members can be built while the editor prepares that binding.
          const {manifest,manifestPath} = conversion;
          return {members:[{path:manifestPath,bytes:codec.serialize(manifest)},...conversionMembers()]};
        }
        case "conversionPlan": {
          if (!conversion) throw Error("Start the native conversion before saving it.");
          const {manifestPath} = conversion;
          const root = codec.edit(conversion.manifest,{put:m.importIndexes || []});
          const rows = conversionMembers();
          const digests = rows.map(r => ({path:r.path,sha256:codec.sha256(r.bytes)}));
          digests.push(...(m.extraMembers || []));
          rows.push({path:manifestPath,bytes:codec.serialize(root)});
          const plan = installOrder([
            ...(m.extras || []).map(({path,expected,text,data}) => ({path,expected,data:data ?? dataOf(utf8.encode(text))})),
            ...rows.map(({path,bytes}) => ({path,expected:null,data:dataOf(bytes)}))
          ],manifestPath);
          return {plan,projectId:root.header.id,version:model.projectVersion(root,digests,conversion.files)};
        }
        default: throw Error("Unknown folder project worker action " + op + ".");
      }
    }
    return {run};
  }
  function loadModelCodec(encode = true) {
    if (typeof importScripts === "function") {
      if (!globalThis.WaffleFormat2Models) importScripts("../../shared/encoding-crypto/zip.js", "../../kernel/format2/format-2-models.js");
      if (encode && !globalThis.WaffleZipDeflate) importScripts("../../shared/encoding-crypto/vendor/zipjs-deflate.js");
    }
    if (!globalThis.WaffleFormat2Models) throw Error("The native 3D model codec is unavailable.");
    return globalThis.WaffleFormat2Models;
  }
  return Object.freeze({create, bytesOf, dataOf, references, filename});
})();
