"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
// Worker-side canonical owners for a folder project; saves stage an immutable next cursor installed on native durable ack.
globalThis.WaffleFolderProjectEngine = (() => {
  const Host = globalThis.WaffleKernelHost, utf8 = new TextEncoder(), dataOf = globalThis.WaffleBase64.encode;
  const DIR = {schematic: ".wsch", pcb: ".wpcb", drawing: ".wdraw", panel: ".wpanel", library: ".wlib", block: ".wblock"}, KINDS = Object.keys(DIR);
  const documentKeys = ["board", "sheet", "docId", "documentId"], SPLICED_ABOVE = 65536;
  const ownerReferenceKey = new RegExp('"(?:' + [...documentKeys, "sha256"].join("|") + ')":');
  const object = x => x && typeof x === "object", isDoc = k => KINDS.includes(k) && k !== "library" && k !== "block";
  const sameAsset = (a, b) => a.sha256 === b.sha256 && a.byteLength === b.byteLength && a.mediaType === b.mediaType;
  const assetMeta = r => r.mediaType + ":" + r.byteLength, tableAssetKey = (t, r) => t + "\0" + r.sha256;
  const tableOwner = r => (r?.kind === "tableCell" ? r.tableId : r?.kind === "notebookTable" ? r.id : null);
  const assetConflict = () => { throw Error("Conflicting asset references."); };
  const replaced = code => Object.assign(Error("The project worker restarted during this step. Try again."), {code});
  const outdate = S => { S.outdated = true; return replaced("worker-outdated"); };
  // What an edit writes beside its own file: pictures and 3D models.
  const staging = () => ({payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: false});
  const editItem = i => (typeof i === "string" ? JSON.parse(i) : i), basename = p => p.split("/").at(-1), stem = p => basename(p).replace(/\.[^.]+$/, "");
  // A manifest row as the index of members has it (applyManifest).
  const asMember = r => ({...r, name: r.name ?? stem(r.path), kind: r.docKind || (r.kind === "layoutBlock" ? "block" : r.kind)});
  const closureOwnerList = r => (r?.kind === "library" ? "library" : r?.kind === "block" ? "layoutBlocks" : isDoc(r?.kind) ? "documents" : null);
  const physical = (c, f) => c.serializePhysical?.(f) ?? c.serialize(f), rawPath = (id, k, n) => (k === "library" ? "libraries/" + filename(id, k) : filename(n, k));
  const writeEntry = (c, path, expected, file, edits) => (edits ? (edits.length ? {path, expected, splice: {base: expected, edits}} : null) : {path, expected, data: dataOf(physical(c, file))});
  const installOrder = (rows, mp) => { const pl = ({path}) => (path === mp ? 2 : /^(assets|models)\//.test(path) ? 0 : 1); return rows.slice().sort((a, b) => pl(a) - pl(b)); };
  const joined = parts => { const b = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { b.set(p, at); at += p.length; } return b; };
  const spliced = (cur, edits) => { let off = 0; const parts = []; for (const e of edits) { parts.push(cur.subarray(off, e.offset), utf8.encode(e.insert));
      off = e.offset + e.remove; } parts.push(cur.subarray(off)); return joined(parts); };
  // Packing the rows of a large board takes a moment; a worker hands in defer so the answer goes out first.
  const packLater = (S, file) => { if (S.defer) S.defer(() => S.codec.release(file)); else S.codec.release(file); };
  const itemAssets = (S, i) => (i ? (S.model.ownerDependencies?.(i, {purpose: "save"}) || references(i, S.members).assets) : []);

  const bytesOf = rec => {
    if (rec.bytes instanceof Uint8Array) return rec.bytes;
    if (rec.bytes instanceof ArrayBuffer) return new Uint8Array(rec.bytes);
    if (typeof rec.data !== "string") throw Error("The folder reader did not return bytes for " + rec.path + ".");
    return globalThis.WaffleBase64.decode(rec.data);
  };
  const filename = (name, kind) => {
    const inv = () => Error("Choose a valid Waffle document name.");
    if (typeof name !== "string" || name !== name.normalize("NFC") || !name || name.includes("/") || /[. ]$/.test(name) || utf8.encode(name + DIR[kind]).length > 240) throw inv();
    try { return globalThis.WaffleFormat2.portablePath(name + DIR[kind]); } catch { throw inv(); }
  };
  function references(owner, membership) {
    const definitions = new Set(), documents = new Set(), assets = new Map();
    const walk = v => {
      if (!object(v)) return;
      if (Array.isArray(v)) { for (const c of v) if (object(c)) walk(c); return; }
      if (typeof v.def === "string" && (v.kind === "part" || membership.get(v.def)?.kind === "library")) definitions.add(v.def);
      for (const k of documentKeys) if (typeof v[k] === "string" && isDoc(membership.get(v[k])?.kind) && v[k] !== owner.id) documents.add(v[k]);
      if (v.sha256 !== undefined && /^[0-9a-f]{64}$/.test(v.sha256) && Number.isSafeInteger(v.byteLength) && v.byteLength >= 0 && typeof v.mediaType === "string")
        assets.set(v.sha256, {sha256: v.sha256, mediaType: v.mediaType, byteLength: v.byteLength});
      for (const k of Object.keys(v)) if (!k.startsWith("x-") && object(v[k])) walk(v[k]);
    };
    walk(owner); return {definitions: [...definitions], documents: [...documents], assets: [...assets.values()]};
  }
  function parsedMember(record, codec, model, options) {
    const bytes = bytesOf(record), nativeDoc = isDoc(options.kind) && codec === globalThis.WaffleFormat2 && model === globalThis.WaffleFormat2Model;
    let ownerLinks = !nativeDoc, file;
    try { file = model.parse(bytes, nativeDoc ? {...options, onDecoded(text) { ownerLinks ||= ownerReferenceKey.test(text); }} : options); }
    catch (err) { if (err && typeof err === "object" && !err.path) err.path = record.path; throw err; }
    return {file, noOwnerLinks: !ownerLinks && !file.newer && !file.readOnly && !file.retainsSyntax, path: record.path, sha256: record.sha256, length: bytes.length};
  }
  function modelCodec(S, encode = true) {
    const loaded = S.loadModelCodec ? S.loadModelCodec(encode) : null;
    const codec = loaded || globalThis.WaffleFormat2Models;
    if (!codec) throw Error("The native 3D model codec is unavailable.");
    return codec;
  }
  function probeLegacyModelCodec(S) {
    if (!S.loadModelCodec || globalThis.WaffleFormat2Models || S.legacyModelProbed) return;
    S.loadModelCodec(false);
    S.legacyModelProbed = true;
  }
  function wholeDocument(ch, put) {
    const items = new Map((ch.owner.items || []).map(editItem).map(i => [i.id, i]));
    for (const id of ch.remove || []) items.delete(id);
    for (const i of put) items.set(i.id, i);
    for (const [id, copperBasis] of ch.copperBases || []) if (items.has(id)) items.set(id, {...items.get(id), copperBasis});
    const inOrder = ch.runs?.flatMap(([, ids]) => ids).map(id => items.get(id)).filter(Boolean);
    return {...ch.owner, ...ch.settings, items: inOrder ?? [...items.values()]};
  }
  // Objects the editor put before others, or in another order, get position keys between those around them there.
  // runs: [object before, the edited objects in their order, object after], for each place (folder-project.js runsOf).
  function editDocument(S, base, change, state, put) {
    const edits = documentRows(S, base, change, state, put); if (!change.runs) return edits;
    const {file} = base, rows = new Map(edits.put.map(r => [r.id, r])), order = id => (id === null ? null : file.get(id)?.order); let {runs} = change;
    // (Two changes merged outside Waffle can have one key for two objects, with none between them: the list is ordered whole.)
    if (runs.some(([before,, after]) => before !== null && after !== null && order(before) >= order(after))) {
      const elsewhere = new Set([...edits.remove, ...runs.flatMap(([, ids]) => ids)]), behind = new Map(runs), ids = [...behind.get(null) || []];
      for (const {id} of S.model.documentWithDependencies(file, {}).owner.items) if (!elsewhere.has(id)) ids.push(id, ...behind.get(id) || []);
      runs = [[null, ids, null]];
    }
    for (const [before, ids, after] of runs) for (const [id, key] of S.model.orderKeys(ids, order, {before: order(before), after: order(after), tail: file.tailOrder})) {
      const row = rows.get(id) ?? file.get(id); if (row && row.order !== key) rows.set(id, {...row, order: key});
    }
    return {...edits, put: [...rows.values()]};
  }
  function documentRows(S, base, change, state, put = change.put.map(editItem)) {
    const doc = change.settings || {id: change.id, kind: change.kind, layerSpellings: change.layerSpellings};
    if (change.tableCells?.length && change.tableBase !== base.sha256) throw S.model.staleTable();
    if (change.owner) {
      const {items, ...fields} = wholeDocument(change, put), here = new Set(items.map(i => i.id));
      const gone = S.model.documentWithDependencies(base.file, {}).owner.items.map(i => i.id).filter(id => !here.has(id));
      const edits = S.model.documentEdits(base.file, fields, {put: items, remove: gone, settings: true, copperBases: change.copperBases, state, blobs: change.blobs});
      return {...edits, put: edits.put.filter(r => JSON.stringify(r) !== JSON.stringify(base.file.get(r.id)))};
    }
    return S.model.documentEdits(base.file, doc, {put, remove: change.remove, tableCells: change.tableCells, settings: !!change.settings, copperBases: change.copperBases, state, blobs: change.blobs});
  }

  // ------------------------------------------------------------------ table assets, projection & reads
  const countTableAsset = (index, table, ref, delta) => { const key = tableAssetKey(table, ref), meta = assetMeta(ref), counts = index.get(key) || index.set(key, new Map()).get(key), n = (counts.get(meta) || 0) + delta;
    if (n > 0) counts.set(meta, n); else counts.delete(meta); if (!counts.size) index.delete(key); };
  const tableAssetIndex = (S, file, refs) => { let index = S.tableAssetIndexes.get(file); if (!index) { index = new Map();
      for (const ref of refs ?? S.model.documentDependencies(file).assets) { const t = tableOwner(file.get(ref.ownerId));
      if (t) countTableAsset(index, t, ref, 1); } S.tableAssetIndexes.set(file, index); } return index; };
  function checkTableAssets(S, file, row, deps, previous) {
    for (const ref of deps) {
      const counts = tableAssetIndex(S, file).get(tableAssetKey(row.tableId, ref)); if (!counts) continue;
      const meta = assetMeta(ref), old = previous.find(a => a.sha256 === ref.sha256), rMeta = old && assetMeta(old);
      if (counts.size > Number(counts.has(meta)) + Number(rMeta !== undefined && rMeta !== meta && counts.get(rMeta) === 1)) assetConflict();
    }
  }
  function tableAssetPatch(S, before, after, edits) {
    if (before === after || !S.tableAssetIndexes.has(before)) return;
    const changes = [], take = (f, id, d) => { const r = f.get(id), t = tableOwner(r); if (t) for (const ref of itemAssets(S, r)) changes.push({table: t, ref, delta: d}); };
    for (const id of edits.remove) take(before, id, -1);
    for (const {id} of edits.put) { take(before, id, -1); take(after, id, 1); }
    return {before, changes};
  }
  function applyManifest(S, record, install = true, item = parsedMember(record, S.codec, S.model, {kind: "project"}), stage = false) {
    const p = S.model.manifest(item.file);
    if (p.releases?.length) p.project.releaseDescriptors = S.model.releaseDescriptors(p.releases);
    const indexed = p.members.map(r => (r.name ? r : {...r, name: stem(r.path)}));
    if (install) { const idx = new Map(indexed.map(r => [r.id, r])); if (stage) S.follow = {members: idx, manifest: item, saved: new Map()}; else { S.members = idx; S.manifest = item; } }
    return {project: p.project, members: indexed, entry: p.entryDocument, revisionPacks: p.revisionPacks, revisionPacksOf: p.revisionPacksOf, newer: !!item.file.newer,
      readOnly: !!(item.file.readOnly || p.readOnly), unsupportedFeatures: item.file.unsupportedFeatures ?? [], formatDiagnostic: S.codec.unsupportedMessage?.(item.file), manifestPath: item.path, sha256: item.sha256};
  }
  function projected(S, ref, item, file = item.upgrade ?? item.file, index = S.members) {
    const kind = ref.kind, {owner, dependencies} = kind === "library" ? {owner: S.model.library(file)} : kind === "block" ? {owner: S.model.block(file)} : S.model.documentWithDependencies(file, {name: ref.name});
    if (dependencies && file.header.requires?.includes(S.codec.tableFeature)) tableAssetIndex(S, file, dependencies.assets);
    const deps = dependencies && file === item.file && item.noOwnerLinks ? {definitions: [], documents: [], assets: []} : references(owner, index);
    if (dependencies) { deps.definitions = dependencies.libraries; for (const a of dependencies.assets) if (!deps.assets.some(r => r.sha256 === a.sha256)) deps.assets.push(a); }
    if (kind === "block") deps.definitions = deps.definitions.filter(id => !owner.library?.some(d => d.id === id));
    return {id: ref.id, kind, path: ref.path, owner, deps, sha256: item.sha256, readOnly: !!file.readOnly, unsupportedFeatures: file.unsupportedFeatures ?? [],
      formatDiagnostic: S.codec.unsupportedMessage?.(file), upgradePending: !!item.upgrade};
  }
  function projectSavedOwner(S, ref, item, index) {
    if (isDoc(ref.kind) && !item.file.readOnly && !item.file.retainsSyntax && S.upgrades?.pending(item.file.header.formatVersion)) {
      const {header, records} = S.upgrades.project(item.file.header, item.file.records());
      item.upgrade = S.codec.create(header, records, S.model.readOptions(ref.kind, ref.id));
    }
    return projected(S, ref, item, undefined, index);
  }
  const stageRead = (S, token, id, item) => { if (!token) throw Error("The folder read is no longer active.");
    (S.pendingReads.get(token) || S.pendingReads.set(token, {items: new Map()}).get(token)).items.set(id, item); };
  function readOwner(S, record, ref, {install = true, stage, readToken} = {}) {
    if (stage && !S.follow) throw replaced("worker-restarted");
    const item = parsedMember(record, S.codec, S.model, {kind: ref.kind, id: ref.id}), target = stage ? S.follow : null;
    S.codec.checkMemberVersion((target?.manifest ?? S.manifest).file, item.file);
    const result = projectSavedOwner(S, ref, item, target?.members); packLater(S, item.file);
    if (target) target.saved.set(ref.id, item); else if (readToken) stageRead(S, readToken, ref.id, item); else if (install) S.saved.set(ref.id, item); else S.external.set(ref.id, {ref, item});
    return result;
  }
  function resolveExternal(S, {id, choice, change}) {
    const incoming = S.external.get(id), held = S.saved.get(id); if (!incoming) throw Error("Read the changed file again.");
    const {ref, item} = incoming, inline = new Map(), refused = "Resolve this structural change by accepting the disk version.";
    if (choice === "merge" && !held) throw Error("The saved copy both versions of " + ref.name + " came from is no longer held. Choose which version to keep.");
    let file = item.upgrade ?? item.file;
    if (choice !== "disk" && change) {
      const isBlock = ref.kind === "block"; if (ref.kind === "library" || change.deleted || change.name && change.name !== ref.name && !isBlock) throw Error(refused);
      const own = change.put.map(editItem), whole = change.owner && !isBlock && wholeDocument(change, own), put = whole?.items ?? own, state = staging(), previous = held ?? item;
      const patch = isBlock ? S.model.blockEdits(previous.file, change.owner, {state, blobs: change.blobs}) : editDocument(S, previous, held || !whole ? change : {...change, owner: undefined, settings: {...whole, items: undefined}}, state, put);
      if (state.models.size) throw Error(refused);
      for (const r of put) if (r.kind === "image" && !r.asset) inline.set(r.id, r);
      const conflicts = [...patch.put.map(r => r.id), ...patch.remove].filter(rid => JSON.stringify(previous.file.get(rid)) !== JSON.stringify(item.file.get(rid)));
      if (patch.header && JSON.stringify(previous.file.header) !== JSON.stringify(item.file.header)) conflicts.push(item.file.header.id);
      if (choice === "merge" && conflicts.length) return {conflicts};
      file = S.codec.applyDelta(item.file, patch).file;
    }
    const result = projected(S, ref, item, file); if (inline.size) result.owner.items = result.owner.items.map(r => inline.get(r.id) ?? r);
    return result;
  }

  // ------------------------------------------------------------------ native copies, planning & commits
  const parseNativeCopy = (S, {id, kind, bytes}) => { const f = S.model.parse(bytes, {kind, id});
    S.codec.checkMemberVersion(S.manifest.file, f); if (!f.readOnly) throw Error("The native copy does not require read-only handling.");
    return f; };
  async function validateNativeCopy(S, copy, read) {
    const file = parseNativeCopy(S, copy), path = rawPath(copy.id, copy.kind, copy.name), ids = new Set([copy.id, ...[...file.records()].map(r => r.id)]);
    if (ids.has(S.manifest.file.header.id) || [...S.manifest.file.records()].some(r => ids.has(r.id))) throw Error("A document or record in this read-only file already exists in the project.");
    for (const ref of S.members.values()) {
      if (S.codec.pathKey(ref.path) === S.codec.pathKey(path)) throw Error("A file with that name already exists in the project.");
      if ((ref.kind === "library" || isDoc(ref.kind)) && [...S.model.parse(bytesOf(await read(ref.path)), {kind: ref.kind, id: ref.id}).records()].some(r => ids.has(r.id)))
        throw Error("A record in this read-only file already exists in the project.");
    }
    if (await read(path, true)) throw Error("A file with that name already exists in the project folder.");
    return {path, ids: [...ids], diagnostic: S.codec.unsupportedMessage?.(file)};
  }
  function planMemberChange(S, ctx, change) {
    const {codec, model} = S, {message, targets, updates, membership, dropped, encoded, activeUpgrade, retainDeps} = ctx;
    const base = S.saved.get(change.id), ref = S.members.get(change.id);
    if (base?.file.readOnly && !(change.deleted && change.nativeCopy)) throw new codec.FormatError("read-only-format", codec.unsupportedMessage?.(base.file) || ref.name + " requires a newer Waffle version and is read-only.");
    if (base?.upgrade && !change.deleted && change.id !== activeUpgrade) throw new codec.FormatError("read-only-format", "Save " + ref.name + " on its own to upgrade its native format.");
    if (change.deleted) {
      if (!ref) return;
      if (!base && (message.omit || []).includes(change.id)) { dropped.push(change.id); return; }
      if (!base) throw Error("Read " + ref.name + " before removing it.");
      if (change.copyProof && change.copyProof.sha256 !== base.sha256) throw Error(ref.name + " has changed on disk. It could not be removed by Undo.");
      targets.push({path: ref.path, expected: base.sha256, remove: true, ...(change.copyProof && {nativeCopy: change.copyProof})}); dropped.push(change.id); return;
    }
    const kind = ref?.kind || change.kind; let name = change.name || ref?.name || change.owner?.name;
    if (change.added) { const ps = [...new Map([...S.members, ...membership.map(r => [r.id, r])])].map(([, r]) => r.path);
      if (ps.some(p => codec.pathKey(p) === codec.pathKey(filename(name, kind)))) name = model.pathStem(model.pathPool(ps)("", name, DIR[kind]), DIR[kind]); }
    const renamed = !!ref && isDoc(kind) && ref.name !== name, path = renamed ? ref.path.slice(0, ref.path.length - basename(ref.path).length) + filename(name, kind) : ref ? ref.path :
      kind === "block" ? model.pathPool([S.manifest.path, ...[...S.members.values(), ...membership].map(r => r.path)])("libraries/", name, DIR.block) : rawPath(change.id, kind, name);
    if (!base || renamed) { const old = ref && S.manifest.file.get(ref.id); ctx.tail ??= S.manifest.file.tailOrder;
      membership.push({...old, kind: isDoc(kind) ? "document" : kind === "block" ? "layoutBlock" : "library", id: change.id, ...(isDoc(kind) ? {docKind: kind} : {}), name, path, order: old?.order || (ctx.tail = (ctx.tail || "") + "V")}); }
    if (change.tableCells?.length && (!base || base.upgrade || renamed || kind !== "schematic")) throw model.staleTable();
    const put = !base && change.nativeCopy ? [] : (change.put || []).map(editItem);
    let result = null, file, schematicEdits;
    if (!base) {
      if (change.nativeCopy) file = parseNativeCopy(S, {...change, bytes: change.nativeCopy});
      else {
        probeLegacyModelCodec(S);
        if (change.kind !== "library" && !change.owner) throw S.members.has(change.id) ? replaced("worker-restarted") : Error("Read the new document before saving it.");
        const options = {state: encoded, blobs: change.blobs};
        file = change.kind === "library" ? model.createLibrary(change.owner, options) : change.kind === "block" ? model.createBlock(change.owner, change.id, options) : model.createDocument(wholeDocument(change, put), options);
      }
    } else {
      if (base.upgrade) codec.checkMemberVersion(S.manifest.file, base.upgrade);
      const editing = base.upgrade ? {...base, file: base.upgrade} : base;
      if (!isDoc(kind)) probeLegacyModelCodec(S);
      const edits = isDoc(kind) ? editDocument(S, editing, change, encoded, put) : (kind === "block" ? model.blockEdits : model.libraryEdits)(editing.file, change.owner, {state: encoded, blobs: change.blobs});
      if (kind === "schematic" && !base.upgrade) schematicEdits = edits;
      result = codec.applyDelta(editing.file, edits);
      if (base.upgrade) { result.splices = result.physicalSplices = null; ctx.upgraded = change.id; }
      ctx.rowsEncoded += (edits.put?.length || 0) + Number(!!edits.header); file = result.file;
    }
    if (!result) ctx.rowsEncoded += file.size + 1;
    if (codec.tableFeature) {
      const at = membership.findIndex(r => r.id === change.id), curRef = at >= 0 ? membership[at] : ref && S.manifest.file.get(ref.id), next = curRef && codec.tableReference(curRef, file);
      if (next && next !== curRef) { if (at >= 0) membership[at] = next; else membership.push(next); }
    }
    if (!change.nativeCopy) {
      for (const v of change.owner?.items ?? []) { const i = editItem(v); retainDeps(change.id, itemAssets(S, i), itemAssets(S, base?.file.get(i.id))); }
      const cert = new Set(change.tableCells?.map(e => e.id)), cmp = new Set(cert);
      for (const item of put) {
        const deps = itemAssets(S, item); if (!deps.length) continue;
        const prev = base?.file.get(item.id), native = schematicEdits && prev?.kind === "notebookTable" && file.get(item.id);
        if (native?.kind === "notebookTable") { cmp.add(item.id); retainDeps(change.id, itemAssets(S, native), itemAssets(S, prev)); } else retainDeps(change.id, deps, itemAssets(S, prev));
      }
      if (cmp.size) for (const row of schematicEdits.put) {
        if (row.kind !== "tableCell" || !cmp.has(row.tableId)) continue;
        const deps = itemAssets(S, row); if (!deps.length) continue;
        const known = itemAssets(S, base.file.get(row.id));
        if (cert.has(row.tableId)) checkTableAssets(S, base.file, row, deps, known);
        retainDeps(change.id, deps, known);
      }
    }
    if (!base && change.nativeCopy) targets.push({path, expected: null, data: dataOf(change.nativeCopy), ...(change.copyProof && {nativeCopy: change.copyProof})});
    else if (renamed && base && file === base.file) targets.push({path, expected: null, data: dataOf(physical(codec, file))});
    else { const e = writeEntry(codec, path, base && !renamed ? base.sha256 : null, file, renamed ? null : message.draft ? result?.physicalSplices : result?.splices); if (e) targets.push(e); }
    if (renamed) targets.push({path: ref.path, expected: base?.sha256 ?? null, remove: true});
    if (file !== base?.file || renamed) ctx.stagedBytes += file.byteLength;
    updates.set(change.id, {file, path, assetPatch: schematicEdits && tableAssetPatch(S, base.file, file, schematicEdits)});
  }
  function planDraft(S, message) {
    const {codec, model} = S, repairedBefore = codec.textRepairs();
    if (S.manifest.file.readOnly) throw new codec.FormatError("read-only-format", codec.unsupportedMessage?.(S.manifest.file) || "This project requires a newer Waffle version and is read-only.");
    const targets = [], updates = new Map(), membership = [], dropped = [], assets = new Map(), existingAssets = new Map(), requirements = new Map();
    const encoded = staging();
    const revisions = message.revisions;
    if ((revisions?.chunks?.length || revisions?.chunks?.size) && S.loadModelCodec) modelCodec(S, true);
    const newPacks = revisions ? model.stageRevisionPacks(encoded, revisions.chunks) : [];
    if (message.revisionAssets) model.stageHeld(encoded, message.revisionAssets);
    const manifestEdit = message.manifest || revisions ? model.manifestEdits(S.manifest.file, message.manifest || model.manifest(S.manifest.file).project, {revisionPacks: revisions && model.revisionPacksOf(revisions, newPacks), snapshot: !!message.snapshot}) : null;
    const retainAsset = (ownerId, asset, knownAssets) => {
      const req = requirements.get(asset.sha256), grant = S.grantedAssets.get(asset.sha256);
      if (req && !sameAsset(req, asset) || grant && !sameAsset(grant, asset)) assetConflict();
      requirements.set(asset.sha256, asset);
      if (grant || knownAssets.some(r => sameAsset(r, asset))) return;
      const staged = message.attachments.find(a => a.ownerId === ownerId && sameAsset(a.assetRef, asset));
      if (staged) assets.set(asset.sha256, {ref: asset, request: {path: "assets/" + asset.sha256, expected: null, assetToken: staged.assetToken}}); else existingAssets.set(asset.sha256, asset);
    };
    const ctx = {message, targets, updates, membership, dropped, encoded, activeUpgrade: message.upgradeOwnerId, rowsEncoded: 0, stagedBytes: 0, tail: undefined, upgraded: undefined, retainDeps: (o, ds, k) => { for (const a of ds) retainAsset(o, a, k); }};
    const changes = [...message.changes];
    if (S.saved.get(ctx.activeUpgrade)?.upgrade && !changes.some(c => c.id === ctx.activeUpgrade)) changes.push({id: ctx.activeUpgrade, put: [], remove: []});
    for (const change of changes) planMemberChange(S, ctx, change);
    for (const gone of targets.filter(r => r.remove && !r.nativeCopy)) {
      const next = targets.find(r => !r.remove && r.expected === null && codec.pathKey(r.path) === codec.pathKey(gone.path)); if (!next) continue;
      targets.splice(targets.indexOf(gone), 1); if (next.path === gone.path) next.expected = gone.expected; else targets.splice(targets.indexOf(next), 0, gone);
    }
    // The lists a member came into before the end, or moved in, in the order the editor has them. Members it has not read keep their places.
    for (const ids of message.lists || []) for (const [id, order] of model.orderKeys(ids, id => S.manifest.file.get(id)?.order, {tail: S.manifest.file.tailOrder})) {
      const row = membership.find(r => r.id === id), old = S.members.has(id) && S.manifest.file.get(id);
      if (row) row.order = order; else if (old && old.order !== order) membership.push({...old, order});
    }
    const importChanges = new Map(message.importIndexes?.map(r => [r.id, r])), detached = [];
    if (message.importIndexes) {
      for (const r of S.members.values()) if (r.kind === "import-index" && !importChanges.has(r.id)) detached.push(r.id);
      for (const [id, row] of importChanges) if (S.manifest.file.get(id) && codec.canonical(S.manifest.file.get(id)) === codec.canonical(row)) importChanges.delete(id);
    }
    const put = [...(manifestEdit?.put || []), ...membership, ...importChanges.values()], remove = [...(manifestEdit?.remove || []), ...dropped, ...detached];
    for (const ref of revisions?.keep || []) retainAsset(S.manifest.file.header.id, ref, []);
    for (const row of manifestEdit?.put ?? []) if (row.kind === "datasheetRef" && row.value.asset) { const prior = S.manifest.file.get(row.id)?.value?.asset;
      retainAsset(S.manifest.file.header.id, row.value.asset, prior ? [prior] : []); }
    if (put.length || remove.length || manifestEdit?.header) {
      let header = manifestEdit?.header, featureChange;
      if (dropped.includes(S.manifest.file.header.entryDocument)) { header = {...(header || S.manifest.file.header)}; delete header.entryDocument; }
      if (codec.tableFeature && (membership.length || dropped.length)) {
        const changed = new Map(membership.map(r => [r.id, r])), left = new Set(dropped);
        const need = membership.some(r => r.requires?.includes(codec.tableFeature)) || [...S.manifest.file.records()].some(r => r.kind === "document" && !changed.has(r.id) && !left.has(r.id) && r.requires?.includes(codec.tableFeature));
        if (!!S.manifest.file.header.requires?.includes(codec.tableFeature) !== need) { header = codec.withTable(header || S.manifest.file.header, need); featureChange = codec.tableFeature; }
      }
      const delta = {put, remove, ...(header ? {header} : {}), ...(featureChange ? {featureChange} : {})}, {file, splices} = codec.applyDelta(S.manifest.file, delta);
      if (membership.length) codec.manifestMembers(file);
      const entry = writeEntry(codec, S.manifest.path, S.manifest.sha256, file, splices);
      if (entry) { targets.push(entry); ctx.stagedBytes += file.byteLength; }
      ctx.rowsEncoded += put.length + Number(!!delta.header); updates.set(S.manifest.file.header.id, {file, path: S.manifest.path, manifest: true});
    }
    const token = ++S.seq, payloads = new Map();
    for (const p of encoded.payloads.values()) { const req = requirements.get(p.ref.sha256);
      if (req && !sameAsset(req, p.ref)) assetConflict(); payloads.set(p.path, {bytes: p.bytes, sha256: p.sha256});
      assets.delete(p.ref.sha256); existingAssets.delete(p.ref.sha256); }
    for (const m of encoded.models.values()) { const bytes = modelCodec(S).encode(m.raw); payloads.set(m.path, {bytes, sha256: codec.sha256(bytes)}); }
    for (const {assetRef, assetToken} of message.revisionAttachments || []) { const p = "assets/" + assetRef.sha256;
      if (!payloads.has(p) && !assets.has(assetRef.sha256) && !S.grantedAssets.has(assetRef.sha256)) assets.set(assetRef.sha256, {ref: assetRef, request: {path: p, expected: null, assetToken}}); }
    S.drafts.set(token, {encoded, updates, membership, dropped, detached, imports: [...importChanges.values()], assets, packs: newPacks.map(p => p.ref)});
    const plan = [...[...payloads].map(([path, {bytes}]) => ({path, expected: null, data: dataOf(bytes)})), ...Array.from(assets.values(), a => a.request), ...targets];
    const transferBytes = plan.reduce((t, e) => t + (e.data?.length || 0) + (e.splice?.edits || []).reduce((n, r) => n + utf8.encode(r.insert).length, 0), 0);
    for (const {assetRef} of message.attachments) if (assets.has(assetRef.sha256)) ctx.stagedBytes += assetRef.byteLength;
    for (const {bytes} of payloads.values()) ctx.stagedBytes += bytes.length;
    return {token, plan, membership: membership.map(asMember), dropped, upgraded: ctx.upgraded, revisionPacks: newPacks, textRepairs: codec.textRepairs() - repairedBefore,
      payloads: [...payloads].map(([path, {sha256}]) => ({path, sha256})), existingAssets: [...existingAssets.values()].filter(r => !assets.has(r.sha256)),
      metrics: {rowsEncoded: ctx.rowsEncoded, unrelatedVisits: 0, stagedBytes: ctx.stagedBytes, transferBytes}};
  }
  function plan(S, message) {
    if (!S.model.withIdMemo) return planDraft(S, message);
    const drawn = new Map(), out = S.model.withIdMemo(S.newIds, () => planDraft(S, message), drawn), draft = S.drafts.get(out.token);
    if (draft) draft.drawn = [...drawn.keys()];
    if (message.snapshot) for (const scope of [...S.newIds.keys()]) if (!drawn.has(scope)) S.newIds.delete(scope);
    return {...out, newIds: [...S.newIds]};
  }
  function accepted(S, token, hashes) {
    const next = S.drafts.get(token); if (!next) return false;
    S.drafts.delete(token);
    for (const scope of next.drawn || []) S.newIds.delete(scope);
    for (const id of [...next.dropped, ...next.detached]) { S.saved.delete(id); S.members.delete(id); }
    for (const r of next.membership) S.members.set(r.id, asMember(r));
    for (const r of next.imports) S.members.set(r.id, {...r, kind: "import-index"});
    for (const [h, {ref}] of next.assets) S.grantedAssets.set(h, ref);
    for (const ref of next.packs) S.grantedAssets.set(ref.sha256, ref);
    for (const [id, member] of next.updates) {
      const hash = hashes[member.path]; if (!hash) continue;
      const {assetPatch, ...current} = member, previous = S.saved.get(id);
      if (assetPatch && previous?.file === assetPatch.before && !S.tableAssetIndexes.has(current.file)) {
        const idx = S.tableAssetIndexes.get(previous.file);
        if (idx) { for (const {table, ref, delta} of assetPatch.changes) countTableAsset(idx, table, ref, delta);
          S.tableAssetIndexes.delete(previous.file); S.tableAssetIndexes.set(current.file, idx); }
      }
      const base = {...current, sha256: hash}; if (member.manifest) S.manifest = base; else { packLater(S, base.file); S.saved.set(id, base); }
    }
    return true;
  }

  // ------------------------------------------------------------------ closure, archive, snapshots, drafts & ops
  async function archiveSaved(S, {record, read, readBatch, strictModels, snapshotId}) {
    const archive = Host.get("projectArchive"), side = Host.get("importSidecars");
    if (!archive || !side) throw Error("Project archive support is not loaded.");
    const {path: mp} = record; let refs;
    const checked = await archive.verifyClosure({manifestPath: mp, read: async p => bytesOf(p === mp ? record : await read(p)),
      readBatch: readBatch && (async ps => (await readBatch(ps)).map(bytesOf)), loadModels: strictModels ? () => modelCodec(S, false) : undefined,
      onManifest(f) { refs = new Map(applyManifest(S, record, true, {...record, file: f}).members.map(r => [r.path, r])); },
      onNative(f, ref) { const live = refs.get(ref.path); if (closureOwnerList(live)) projectSavedOwner(S, live, {file: f}); }});
    return archive.archive({...checked, snapshotId, read: async p => (p !== side.IGNORE ? checked.files.get(p) : (ig => (ig == null ? side.ignoreText : bytesOf(ig)))(await read(p)))});
  }
  async function readClosure(S, {record, full, read, readBatch, verifyOnly, proveModels}) {
    const root = applyManifest(S, record), refs = new Map(root.members.map(r => [r.path, r]));
    if (full) {
      if (!globalThis.WaffleFormat2Closure) throw Error("Project closure verification support is not loaded.");
      const owners = new Map();
      const checked = await globalThis.WaffleFormat2Closure.verify(S.manifest.file, async (p, ref) => { const v = await read(p, ref); return v == null && ref.guessed ? null : bytesOf(v); }, {
        accelerateDigests: true, loadModels: () => modelCodec(S, false), proveModels: verifyOnly && proveModels,
        readBatch: readBatch && (async (ps, rs) => (await readBatch(ps, rs)).map((v, i) => (verifyOnly && proveModels && rs[i].kind === "model" ? v : bytesOf(v)))),
        onNative(f, ref) { const live = refs.get(ref.path); if (closureOwnerList(live)) { const p = projected(S, live, {file: f}); if (!verifyOnly) owners.set(live, p.owner); } }});
      if (verifyOnly) return {sha256: checked.sha256};
      for (const ref of root.members) { const l = closureOwnerList(ref); if (l) (root.project[l] ||= []).push(owners.get(ref)); }
      return {project: root.project, ...checked};
    }
    const owners = root.members.filter(closureOwnerList), w = readBatch ? 8 : 1;
    for (let o = 0; o < owners.length; o += w) {
      const grp = owners.slice(o, o + w), recs = grp.length === 1 ? [await read(grp[0].path, grp[0])] : await readBatch(grp.map(r => r.path));
      for (const [i, ref] of grp.entries()) (root.project[closureOwnerList(ref)] ||= []).push(readOwner(S, recs[i], ref).owner);
    }
    return {project: root.project};
  }
  function copyPlan(S, {files, plan: p, original, manifest: target}) {
    const rows = new Map(files.map(r => [r.path, r]));
    for (const ch of p) {
      const prev = rows.get(ch.path);
      if ((prev ? (prev.sha256 || S.codec.sha256(bytesOf(prev))) : null) !== ch.expected) throw Error(ch.path + " changed on disk. Review it before saving a copy.");
      if (ch.remove) rows.delete(ch.path); else rows.set(ch.path, ch.splice ? {path: ch.path, bytes: spliced(bytesOf(prev), ch.splice.edits)} : ch);
    }
    const mRow = rows.get(original); rows.delete(original);
    if (new Set([...rows.keys()].map(S.codec.pathKey)).has(S.codec.pathKey(target))) throw Error("The folder manifest name collides with a project member.");
    rows.set(target, {...mRow, path: target});
    return installOrder([...rows.values()], target).map(({path, data, bytes, text}) => ({path, expected: null, data: data ?? dataOf(bytes || utf8.encode(text))}));
  }
  const conversionMembers = S => { const {manifestPath, files, assets, models} = S.conversion;
    return [...files.filter(r => r.path !== manifestPath).map(({path, file}) => ({path, bytes: S.codec.serialize(file)})), ...assets, ...models.map(({path, bytes, raw}) => ({path, bytes: bytes || modelCodec(S).encode(raw)}))]; };
  function restore(S, m) {
    if (m.record) { readOwner(S, m.record, m.ref, m); return true; }
    const [first, ...saves] = m.manifest, bytes = saves.reduce((b, s) => (s.splice ? spliced(b, s.splice.edits) : bytesOf(s)), bytesOf(first));
    if (S.codec.sha256(bytes) !== m.sha256) throw Error("The project worker could not be restarted from this window. Reopen the folder to continue editing.");
    S.outdated = false; S.follow = null; S.seq = Math.max(S.seq, m.tokens); S.saved.clear(); S.external.clear(); S.grantedAssets.clear();
    for (const [scope, ids] of m.newIds) if (!S.newIds.has(scope)) S.newIds.set(scope, ids);
    applyManifest(S, {path: first.path, bytes, sha256: m.sha256}); return true;
  }
  function designFiles(S, m) {
    const omitted = (m.omit || []).filter(id => !m.changes.some(c => c.id === id)).map(id => ({id, deleted: true, put: [], remove: []}));
    const planned = plan(S, {...m, changes: [...m.changes, ...omitted], revisions: null, snapshot: true}), draft = S.drafts.get(planned.token);
    S.drafts.delete(planned.token);
    const dropped = new Set(planned.dropped), paths = new Map(), opaque = new Map();
    for (const [id, ref] of S.members) if (!dropped.has(id)) { if (isDoc(ref.kind) || ref.kind === "library" || ref.kind === "block") paths.set(id, ref.path);
      else if (ref.kind === "opaque") opaque.set(ref.path, m.opaque?.[ref.path]); }
    const missing = [...opaque].filter(([, b]) => !b).map(([p]) => p); if (missing.length) return {missing};
    for (const r of planned.membership) paths.set(r.id, r.path);
    const files = [{path: S.manifest.path, bytes: S.codec.serialize(S.model.designManifest(draft.updates.get(S.manifest.file.header.id)?.file ?? S.manifest.file))}], unread = [];
    for (const [id, p] of paths) {
      const upd = draft.updates.get(id), item = S.saved.get(id), given = !upd && !item ? m.unread?.[p] : null;
      if (!upd && !item && !given) { unread.push(p); continue; }
      files.push({path: upd?.path ?? p, bytes: upd ? S.codec.serialize(upd.file) : given ? bytesOf({path: p, ...given}) : physical(S.codec, item.file)});
    }
    if (unread.length) return {unread};
    for (const [p, rec] of opaque) files.push({path: p, bytes: bytesOf({path: p, ...rec})});
    return {manifestPath: S.manifest.path, files, payloads: S.model.heldBytes(draft.encoded), newIds: planned.newIds};
  }
  function draftOwners(S, m) {
    const staged = plan(S, {...m, draft: true, changes: m.changes.filter(c => c.put)}), candidate = S.drafts.get(staged.token);
    try {
      const bases = new Map(), rows = m.changes.map(ch => {
        const before = S.saved.get(ch.id), ref = S.members.get(ch.id), next = ch.put ? candidate.updates.get(ch.id) : {file: before.file, path: ref.path};
        const kind = ref?.kind || ch.kind, name = ch.name || ref?.name || ch.owner?.name;
        const desc = {id: ch.id, kind, name, baseHash: before?.sha256 || null, basePath: ref?.path || null, path: next?.path || ref?.path, deleted: !!ch.deleted, seq: ch.seq, group: ch.group, ...(ch.used && {used: true})};
        if (!next) return {...desc, owner: before && projected(S, ref, before).owner, desiredHash: null, assetRefs: []};
        const kept = {...desc, desiredHash: S.codec.sha256(physical(S.codec, next.file)), newer: !!next.file.newer};
        const edits = ch.put && before && next.file !== before.file ? staged.plan.find(r => r.path === next.path)?.splice?.edits : before && [];
        if (edits && before.file.byteLength > SPLICED_ABOVE && S.model.dependencies && !before.upgrade) {
          if (!m.bases?.includes(before.sha256) && !bases.has(before.sha256)) bases.set(before.sha256, physical(S.codec, before.file));
          return {...kept, edits, assetRefs: S.model.dependencies(next.file)};
        }
        const proj = projected(S, {id: ch.id, kind, name, path: next.path}, next), binaries = S.model.dependencies ? S.model.dependencies(next.file) : proj.deps.assets;
        return {...kept, owner: proj.owner, binaries, ...(ch.nativeCopy ? {nativeCopy: ch.nativeCopy} : {}), deps: proj.deps, assetRefs: binaries};
      });
      return {rows, held: S.model.heldBytes(candidate.encoded).map(({path, mediaType, bytes}) => ({path, mediaType, data: dataOf(bytes)})),
        bases: [...bases].map(([sha256, bytes]) => ({sha256, bytes})), verify: staged.existingAssets.map(a => a.sha256), newIds: staged.newIds};
    } finally { S.drafts.delete(staged.token); }
  }

  const OPS = Object.assign(Object.create(null), {
    restore, resolveExternal, designFiles, draftOwners, plan, closure: readClosure, archiveSaved, copy: copyPlan,
    owner: (S, m) => readOwner(S, m.record, m.ref, m), owners: (S, m) => m.records.map((rec, i) => readOwner(S, rec, m.refs[i], m)),
    dropExternal: (S, m) => S.external.delete(m.id), invalidateAsset: (S, m) => S.grantedAssets.delete(m.sha256), aborted: (S, m) => S.drafts.delete(m.token),
    forget: (S, m) => { for (const id of m.ids) { S.saved.delete(id); S.external.delete(id); } return true; },
    validateNativeCopy: (S, m) => validateNativeCopy(S, m, m.read),
    workspaceReferences: (S, m) => { const ld = new Map(m.documents.map(r => [r.id, r])); return references(m.owner, {get: id => ld.get(id) ?? S.members.get(id)}).documents; },
    savedOwner: (S, m) => { const ref = S.members.get(m.id), item = S.saved.get(m.id); return ref && item ? projected(S, ref, item) : null; },
    accepted(S, m) { if (!accepted(S, m.token, m.hashes || {})) throw outdate(S); return true; },
    manifest(S, m) { const item = parsedMember(m.record, S.codec, S.model, {kind: "project"}), root = applyManifest(S, m.record, m.install !== false, item, m.stage);
      if (m.settings) root.sameSettings = S.model.sameManifest(item.file, m.settings);
      if (m.held) root.removed = m.held.filter(k => S.model.manifestField(k) && !Object.hasOwn(root.project, k));
      if (m.stage && m.local) root.edits = S.model.manifestChanges(S.manifest.file, m.local, root.project);
      return root; },
    followDesign(S, m) {
      const src = m.previous ? {manifest: S.manifest, members: S.members, saved: S.saved} : S.follow; if (!src) throw replaced("worker-restarted");
      const root = src.manifest, files = [{path: root.path, bytes: S.codec.serialize(S.model.designManifest(root.file))}];
      for (const ref of src.members.values()) { if (!isDoc(ref.kind) && !["library", "block", "opaque"].includes(ref.kind)) continue;
        const item = src.saved.get(ref.id) || S.saved.get(ref.id); if (!item || item.path !== ref.path) return null;
        files.push({path: ref.path, bytes: physical(S.codec, item.file)}); }
      return {manifestPath: root.path, files};
    },
    endFollow(S, m) { if (m.accept) { if (!S.follow) throw outdate(S); S.members = S.follow.members;
        S.manifest = S.follow.manifest; for (const [id, item] of S.follow.saved) S.saved.set(id, item);
        if (m.switched) S.external.clear(); } S.follow = null; return true; },
    finishRead(S, m) {
      const pending = S.pendingReads.get(m.readToken), ref = m.conflict;
      if ([...m.installed, ...(ref ? [ref.id] : [])].some(id => !pending?.items.has(id))) throw m.review ? replaced("worker-restarted") : outdate(S);
      if (m.review) {
        const prev = m.installed.map(id => [id, S.saved.get(id), S.external.get(id)]), old = ref && S.external.get(ref.id);
        pending.rollback = () => {
          if (ref && S.external.get(ref.id)?.item === pending.items.get(ref.id)) { if (old) S.external.set(ref.id, old); else S.external.delete(ref.id); }
          for (const [id, base, prior] of prev) if (S.saved.get(id) === pending.items.get(id)) { if (base) S.saved.set(id, base); else S.saved.delete(id); if (prior) S.external.set(id, prior); }
        };
      }
      for (const id of m.installed) { S.saved.set(id, pending.items.get(id)); S.external.delete(id); }
      if (ref) S.external.set(ref.id, {ref, item: pending.items.get(ref.id)});
      return m.review || S.pendingReads.delete(m.readToken);
    },
    settleRead: (S, m) => { if (!m.accept) S.pendingReads.get(m.readToken)?.rollback?.(); else if (!S.pendingReads.has(m.readToken)) throw outdate(S);
      return S.pendingReads.delete(m.readToken); },
    restoreMember(S, m) { const ref = S.members.get(m.id), base = S.saved.get(m.id);
      if (!ref || !m.bytes && !base) throw Error("Choose the missing project document."); let bytes = m.bytes;
      if (bytes) S.codec.checkMemberVersion(S.manifest.file, S.model.parse(bytes, {kind: ref.kind, id: ref.id}));
      else bytes = physical(S.codec, base.file); return {path: ref.path, expected: null, data: dataOf(bytes)}; },
    acceptExternal(S, {id, readToken, sha256}) { const next = S.external.get(id); if (next?.item.sha256 !== sha256) throw Error("Read the changed file again.");
      stageRead(S, readToken, id, next.item); return true; },
    asset(S, m) {
      const bytes = bytesOf(m.record);
      if (S.codec.sha256(bytes) !== m.asset.sha256 || bytes.length !== m.asset.byteLength) throw Object.assign(Error("The attachment has changed on disk."), {path: m.record.path});
      if (m.persisted !== false) { const old = S.grantedAssets.get(m.asset.sha256); if (old && !sameAsset(old, m.asset)) assetConflict(); S.grantedAssets.set(m.asset.sha256, m.asset); }
      return {bytes, assetRef: m.asset};
    },
    savedOwners(S, m) {
      const out = {};
      for (const id of m.ids || []) { const item = S.saved.get(id);
        if (item && isDoc(S.members.get(id)?.kind)) out[id] = {bytes: S.codec.serialize(item.file), refs: S.model.dependencies(item.file).filter(r => r.kind === "asset" || r.kind === "model").map(({sha256, mediaType, byteLength, kind}) => ({sha256, mediaType, byteLength, kind}))}; }
      return out;
    },
    revisionPacks(S, m) {
      if (m.refs?.length && S.loadModelCodec) modelCodec(S, false);
      const store = {}, packs = [], failed = [];
      for (const [i, ref] of m.refs.entries()) {
        if (!m.records[i]) { failed.push({ref, reason: "missing"}); continue; }
        let chunks; try { chunks = S.model.revisionPackChunks(bytesOf(m.records[i]), ref); } catch (error) { /* silent: probe */ failed.push({ref, reason: "damaged", message: error.message}); continue; }
        const hashes = Object.keys(chunks); for (const h of hashes) store[h] = chunks[h];
        packs.push({ref, hashes}); if (S.grantedAssets.get(ref.sha256) && !sameAsset(S.grantedAssets.get(ref.sha256), ref)) assetConflict(); S.grantedAssets.set(ref.sha256, ref);
      }
      return {store, packs, failed, assetPaths: S.model.revisionAssetPaths(m.revisions)};
    },
    async readModel(S, m) { const ref = S.model.modelRef(m.modelRef); return {bytes: modelCodec(S, false).decode(bytesOf(await m.read(S.model.modelPath(ref))), ref)}; },
    validateMerged(S, m) { const k = m.path.endsWith(".waffle") ? "project" : m.path.endsWith(".wblock") ? "block" : KINDS.find(x => m.path.endsWith(DIR[x]));
      if (!k) throw Error("This type cannot be merged as native records."); const f = S.model.parse(m.text, {kind: k});
      if (k === "project") S.model.manifest(f); return true; },
    draftOwner(S, m) { const {row} = m, bytes = spliced(joined(m.base.filter(Boolean)), row.edits), sha256 = S.codec.sha256(bytes);
      if (sha256 !== row.desiredHash) throw Error("The private draft of " + (row.name || row.id) + " is damaged.");
      const e = parsedMember({path: row.path, bytes, sha256}, S.codec, S.model, {kind: row.kind, id: row.id}), {owner, deps} = projected(S, row, e);
      return {owner, deps, binaries: S.model.dependencies(e.file)}; },
    draftDependency(S, m) { const e = parsedMember(m.record, S.codec, S.model, {kind: m.ref.kind, id: m.ref.id});
      return {...projected(S, m.ref, e), binaries: S.model.dependencies(e.file), newer: e.file.newer}; },
    async draftBinary(S, m) { const b = bytesOf(m.record), a = m.asset;
      if (a.kind === "model") return dataOf(await modelCodec(S, false).decode(b, {sha256: a.sha256, byteLength: a.byteLength}));
      if (S.codec.sha256(b) !== a.sha256 || b.length !== a.byteLength) throw Error("The recovery original changed.");
      return dataOf(b); },
    matchesSaved: (S, m) => { const ch = m.change, b = S.saved.get(ch.id), r = S.members.get(ch.id);
      return !(!b || !r || !isDoc(r.kind) || ch.owner || ch.deleted || ch.name && ch.name !== r.name) && S.codec.applyDelta(b.file, editDocument(S, b, ch, staging())).file === b.file; },
    probeRecords(S, {records}) { const side = Host.get("importSidecars"); if (!side) throw Error("Import provenance support is not loaded.");
      return records.map(({ref, file}) => side.probe(bytesOf(file), ref)).filter(Boolean); },
    planBinaries(S, m) { if (!S.drafts.has(m.token)) throw replaced("worker-restarted");
      return [...new Map([...S.drafts.get(m.token).updates.values()].reverse().flatMap(({file}) => S.model.dependencies(file)).filter(r => r.kind === "asset" || r.kind === "model").map(r => [r.path, r])).values()]; },
    convert(S, m) {
      const models = modelCodec(S), source = m.provenance ? {model: m.project, provenance: m.provenance} : m.project, before = S.codec.textRepairs();
      S.conversion = S.model.fromEditor(source, {manifestPath: m.manifest, entryDocument: m.entryDocument, encodeModel: m.deferModelEncoding ? false : models.encode, negation: m.negation});
      const textRepairs = S.codec.textRepairs() - before;
      return {residuals: S.conversion.residuals, modelDiagnostics: [...S.conversion.modelDiagnostics, ...(textRepairs ? [S.codec.textRepairNote(textRepairs)] : [])], textRepairs};
    },
    draftConversionMembers(S) { if (!S.conversion) throw Error("Start the native conversion before preparing the recovery draft.");
      return {members: [{path: S.conversion.manifestPath, bytes: S.codec.serialize(S.conversion.manifest)}, ...conversionMembers(S)]}; },
    conversionPlan(S, m) {
      if (!S.conversion) throw Error("Start the native conversion before saving it.");
      const {manifestPath} = S.conversion, root = S.codec.edit(S.conversion.manifest, {put: m.importIndexes || []}), rows = conversionMembers(S);
      const digests = [...rows.map(r => ({path: r.path, sha256: S.codec.sha256(r.bytes)})), ...(m.extraMembers || [])];
      rows.push({path: manifestPath, bytes: S.codec.serialize(root)});
      return {plan: installOrder([...(m.extras || []).map(({path, expected, text, data}) => ({path, expected, data: data ?? dataOf(utf8.encode(text))})), ...rows.map(({path, bytes}) => ({path, expected: null, data: dataOf(bytes)}))], manifestPath),
        projectId: root.header.id, version: S.model.projectVersion(root, digests, S.conversion.files)};
    }
  });

  function create(codec, model, upgrades, options) {
    if (codec && typeof codec === "object" && !codec.parse && !codec.serialize && arguments.length === 1) {
      options = codec; codec = options.codec; model = options.model; upgrades = options.upgrades;
    }
    codec ??= globalThis.WaffleFormat2; model ??= globalThis.WaffleFormat2Model; upgrades ??= globalThis.WaffleFormat2Upgrades?.current;
    const {loadModelCodec, defer} = options || {};
    const S = {codec, model, upgrades, loadModelCodec, defer, legacyModelProbed: false, saved: new Map(), drafts: new Map(), external: new Map(), grantedAssets: new Map(), tableAssetIndexes: new WeakMap(), pendingReads: new Map(), newIds: new Map(), manifest: null, members: null, follow: null, conversion: null, seq: 0, outdated: false};
    return {async run({op, ...m}) { if (S.outdated && op !== "restore") throw replaced("worker-outdated");
        const fn = Object.hasOwn(OPS, op) ? OPS[op] : null; if (!fn) throw Error("Unknown folder project worker action " + op + ".");
        return fn(S, m); }};
  }
  return Object.freeze({create, bytesOf, dataOf, references, filename});
})();
