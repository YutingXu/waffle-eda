"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../app/shared/encoding-crypto/base64.js");
if (!globalThis.WaffleOrderKeys && typeof require === "function") require("../app/shared/encoding-crypto/order-keys.js");

globalThis.WaffleMCPFolderSave = (() => {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model;
  const P = globalThis.WaffleProposal, K = globalThis.WaffleOrderKeys;
  const text = new TextDecoder();
  const owners = list => new Map(list.map(owner => [owner.id, owner]));
  const own = (file, path) => ({path, text: text.decode((F.serializePhysical || F.serialize)(file))});
  const scalar = new Set(["order", "text", "name", "label", "ref", "value", "x", "y", "z", "w", "h", "width", "height",
    "size", "length", "radius", "diameter", "thickness", "rotation", "angle", "sweep", "layer", "hidden", "locked"]);
  const coordinates = new Set(["at", "start", "end", "points"]);
  const vector = value => Array.isArray(value) && value.length >= 2 && value.length <= 3 && value.every(Number.isSafeInteger);
  const writable = (key, value) => scalar.has(key) ? value == null || ["string", "boolean"].includes(typeof value) || Number.isSafeInteger(value) :
    coordinates.has(key) && Array.isArray(value) && (vector(value) || value.every(vector));
  const readOnly = () => new F.FormatError("read-only-revision", "This edit needs the Waffle version that saved the project.");
  // Project fields no folder save keeps an edit of: the project's identity and format are the manifest header's own.
  // headless.js refuses a plan, proposal or review that holds one with this message, as plan() refuses its write.
  function unsaved(ops) {
    const fields = new Set(ops.filter(op => op?.target === "project" && Array.isArray(op.path)).map(op => op.path[0]));
    if (["id", "format", "formatVersion"].some(field => fields.has(field)))
      return "An edit cannot change the project's id, format or format version. Nothing was changed.";
    return null;
  }

  function checkWritable(file) {
    const diagnostic = file && F.unsupportedMessage(file);
    if (diagnostic) throw new F.FormatError("read-only-format", diagnostic);
    if (file?.readOnly) throw readOnly();
  }

  function knowsRows({root, manifest}) {
    if (manifest.members.some(ref => ref.kind === "opaque")) return false;
    for (const row of root.records()) if (root.isOpaque(row.id)) return false;
    return true;
  }
  // Whether this version knows every row of a 2.1 manifest: the project then saves as a 2.0 one does, by the rule of the
  // folder writers (docs/format-versioning.md). An edit of a member that is itself newer keeps to its known fields.
  function ordinary(saved, ops) {
    const {root, manifest, files} = saved, {header} = root;
    if (header.formatVersion !== "2.1" || header.requires?.length || header.compatibleWith !== undefined || header.tableBaseVersion !== undefined ||
        !knowsRows(saved)) return false;
    const edited = new Set(ops.filter(op => op.target !== "project").map(op => P.memberOwner(op)));
    const blocks = ops.some(op => op.target === "project" && op.path[0] === "layoutBlocks");
    return !manifest.members.some(ref => (edited.has(ref.id) || blocks && ref.kind === "block") && files.get(ref.path)?.newer);
  }

  function checkAdditive(file, delta) {
    if (!delta.splices || delta.headerChanged || file.readOnly) throw readOnly();
    const check = (a, b) => {
      if (a === b) return;
      if (a && b && a.kind !== b.kind) throw readOnly();
      for (const key of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
        if (key === "kind" || key === "id" || P.equal(a?.[key], b?.[key])) continue;
        if (a && Object.hasOwn(a, key) && !writable(key, a[key]) || b && Object.hasOwn(b, key) && !writable(key, b[key])) throw readOnly();
      }
    };
    for (const row of file.records()) check(row, delta.file.get(row.id));
    for (const row of delta.file.records()) if (!file.get(row.id)) check(null, row);
  }

  // Compare the same projection on both sides. Existing records preserve their
  // original IDs and bytes if the authored value did not change.
  function libraryRecordDelta(base, before, after) {
    const key = row => row.kind === "projectSetting" ? row.kind + ":" + row.key :
      ["documentSettings", "librarySettings"].includes(row.kind) ? row.kind : row.id;
    const get = file => new Map(Array.from(file.records(), row => [key(row), row]));
    const previous = get(before), desired = get(after), exact = get(base);
    const put = [], remove = [];
    for (const identity of new Set([...previous.keys(), ...desired.keys()])) {
      const a = previous.get(identity), b = desired.get(identity);
      if (P.equal(a, b)) continue;
      let prior = exact.get(identity);
      if (a && !prior) prior = Array.from(exact.values()).find(row => row.kind === a.kind && row.side === a.side &&
        row.order === a.order && P.equal(row.value, a.value));
      if (a && !prior) throw Error("A changed record could not be matched to its saved ID: " + a.id + ".");
      if (b) {
        if (!a && prior) throw Error("A new record would replace an existing ID: " + b.id + ".");
        put.push(prior ? {...prior, ...b, id: prior.id,
          ...(a.order === b.order && Object.hasOwn(prior, "order") && {order: prior.order})} : b);
      } else remove.push(prior.id);
    }
    return {put, remove};
  }

  function orderKeys(next, saved) {
    const anchors = next.map(item => saved(item.id));
    const stable = anchors.filter(key => key != null);
    if (stable.some((item, i) => !/^[0-9A-Za-z]*[1-9A-Za-z]$/.test(item) || i && stable[i - 1] >= item)) {
      const spread = K.spread(next.length);
      return new Map(next.map((item, i) => [item.id, spread[i]]));
    }
    const right = anchors.slice();
    let later = null;
    for (let i = right.length - 1; i >= 0; i--) { right[i] = later; later = anchors[i] ?? later; }
    const keys = new Map();
    let order = null;
    for (const [i, item] of next.entries()) {
      order = anchors[i] ?? K.between(order, right[i]);
      keys.set(item.id, order);
    }
    return keys;
  }

  function deltaDocument(file, before, after, changes, itemPositions) {
    const itemOps = changes.filter(op => op.target === "item");
    const put = new Set(itemOps.filter(op => op.op !== "remove").map(op => op.id ?? op.value.id));
    const remove = itemOps.filter(op => op.op === "remove").map(op => op.id);
    const order = itemOps.some(op => op.op === "add") ? orderKeys(after.items, id => file.get(id)?.order) : null;
    let items;
    if (!order && itemPositions) {
      const ids = [...put], known = ids.map(id => after.items[itemPositions.get(id)]);
      if (known.every((item,index) => item?.id === ids[index])) items = known;
    }
    if (!items) {
      items = [];
      for (const item of after.items) {
        if (put.has(item.id) || order && order.get(item.id) !== file.get(item.id)?.order) {
          items.push(order ? {...item, order: order.get(item.id)} : item);
        }
      }
    }
    const settings = changes.some(op => op.target === "document" && op.path?.[0] !== "name");
    const edit = M.documentEdits(file, after, {put: items, remove, settings, ...(settings && {settingsBefore:before})});
    return F.applyDelta(file, edit);
  }

  function changed(path, delta) {
    if (!delta.changedRows && !delta.headerChanged) return null;
    return delta.splices ? {path, edits: delta.splices} : own(delta.file, path);
  }

  // New records' IDs are kept with the saved state from one plan to the next (format-2-model.js withIdMemo): a
  // revision's snapshot (designFiles) and the save that follows give a new record the same ID.
  const newIds = new WeakMap();
  const plan = (...args) => planned(...args).plan;
  function planned(saved, ...rest) {
    if (!M.withIdMemo) return planWith(saved, ...rest);
    if (!newIds.has(saved)) newIds.set(saved, new Map());
    return M.withIdMemo(newIds.get(saved), () => planWith(saved, ...rest));
  }
  function planWith(saved, before, after, manifestPath, ops, itemPositions) {
    const root = saved.root;
    checkWritable(root);
    if (!saved.version) throw readOnly();
    const additive = root.newer && !ordinary(saved, ops);
    const refused = unsaved(ops);
    if (refused) throw new F.FormatError("read-only-revision", refused);
    const originalRefs = new Map(saved.manifest.members.map(ref => [ref.id, root.get(ref.id)]));
    const refs = new Map(originalRefs), plan = [], touched = new Map();
    const encoded = {payloads:new Map(),models:new Map(),residuals:[],modelDiagnostics:[],trackResiduals:false};
    const oldDocs = owners(before.documents), oldLibrary = owners(before.library);
    const docs = owners(after.documents), library = owners(after.library);
    const metadataFields = new Set();
    let membershipChanged = false, tableTransition = false, layoutBlocksChanged = false;
    let revisionsChanged = false;
    for (const op of ops) {
      if (op.target === "project") {
        const field = op.path[0];
        if (field === "layoutBlocks") {
          layoutBlocksChanged = true;
          continue;
        }
        if (field === "revisionStore") { revisionsChanged = true; continue; }
        if (field === "revisions") revisionsChanged = true;
        if (additive && (root.header.formatVersion !== "2.1" || !M.optionalProjectField(field))) throw readOnly();
        metadataFields.add(field);
        continue;
      }
      const id = P.memberOwner(op);
      if (!touched.has(id)) touched.set(id, []);
      touched.get(id).push(op);
    }
    const keptPaths = [manifestPath];
    for (const ref of saved.manifest.members) {
      const id = ref.id, prior = oldDocs.get(id) ?? oldLibrary.get(id), next = docs.get(id) ?? library.get(id);
      const isDoc = docs.has(id) || oldDocs.has(id);
      const removed = touched.has(id) && !next;
      const renamed = touched.has(id) && isDoc && prior && next && next.name !== prior.name;
      if (!removed && !renamed) keptPaths.push(ref.path);
    }
    const pathFor = M.pathPool(keptPaths);
    for (const [id, changes] of touched) {
      const ref = refs.get(id), old = ref && saved.files.get(ref.path);
      checkWritable(old);
      const prior = oldDocs.get(id) ?? oldLibrary.get(id);
      const next = docs.get(id) ?? library.get(id), isDoc = docs.has(id) || oldDocs.has(id);
      const docMeta = isDoc ? {id, name: next?.name || prior?.name || ref?.name || ""} : null;
      if (additive && (!old || !prior || !next || old.readOnly || prior.kind !== next.kind || prior.name !== next.name)) throw readOnly();
      if (!next) {
        plan.push({path: ref.path, remove: true, ...(docMeta && {doc: {...docMeta, path: ref.path}})}); refs.delete(id);
        membershipChanged = true; continue;
      }
      const suffix = isDoc ? F.documentSuffix[next.kind] : ".wlib";
      if (!suffix || prior && isDoc && prior.kind !== next.kind) throw Error("The document type cannot be changed by this command.");
      const rename = isDoc && prior && next.name !== prior.name;
      const dir = ref ? ref.path.slice(0, ref.path.lastIndexOf("/") + 1) : isDoc ? "" : "libraries/";
      const natural = rename && M.pathPool()(dir, next.name, suffix);
      const sameName = natural && F.pathKey(natural) === F.pathKey(ref.path);
      const path = !ref || rename ? sameName ? natural : pathFor(dir, next.name, suffix) : ref.path;
      if (!old || path !== ref.path) {
        if (!ref && root.get(id)) throw Error("A new record would replace an existing ID: " + id + ".");
        const member = {kind: isDoc ? "document" : "library", id, path};
        refs.set(id, {...ref, ...member, ...(isDoc && {docKind: next.kind, name: M.pathStem(path, suffix)})});
        membershipChanged = true;
      }
      let delta, file;
      if (old) {
        if (isDoc) delta = deltaDocument(old, prior, next, changes, itemPositions);
        else if (changes.some(op => op.path?.includes("model3d") || op.path?.includes("bodyModels"))) {
          const edits = M.libraryEdits(old,next,{state:encoded,blobs:after.blobs});
          delta = F.applyDelta(old,edits);
        } else {
          const desired = M.createLibrary(next);
          delta = F.applyDelta(old, {...libraryRecordDelta(old, M.createLibrary(prior), desired),
            header: {...old.header, name: desired.header.name}});
        }
        file = delta.file;
      } else file = isDoc ? M.createDocument(next) : M.createLibrary(next, {state: encoded, blobs: after.blobs});
      if (isDoc && F.tableFeature) {
        const reference = refs.get(id), nextReference = F.tableReference(reference,file);
        if (nextReference !== reference) {
          if (additive && (root.header.formatVersion !== "2.1" || old?.header.formatVersion !== "2.0" || !delta?.headerChanged))
            throw readOnly();
          tableTransition = true;
          refs.set(id,nextReference);
          membershipChanged = true;
        }
      }
      if (additive && !(tableTransition && delta?.headerChanged && file.header.requires?.includes(F.tableFeature))) checkAdditive(old, delta);
      if (!old || path !== ref.path) {
        const caseOnly = Boolean(old && F.pathKey(path) === F.pathKey(ref.path));
        if (!caseOnly && saved.manifest.members.some(m => m.id !== id && F.pathKey(m.path) === F.pathKey(path)))
          throw Error("Cannot reuse saved document filename " + path + " in the same folder transaction where it is removed or renamed away; commit the removal or rename first.");
        if (old && caseOnly) plan.push({path: ref.path, remove: true, ...(docMeta && {doc: {...docMeta, path: ref.path}})});
        plan.push({...own(file, path), ...(docMeta && {doc: {...docMeta, path}})});
        if (old && !caseOnly) plan.push({path: ref.path, remove: true, ...(docMeta && {doc: {...docMeta, path: ref.path}})});
      } else if (delta.changedRows || delta.headerChanged) {
        const entry = changed(path, delta);
        if (entry) plan.push(docMeta ? {...entry, doc: {...docMeta, path}} : entry);
      }
    }
    const blockOrderItems = [];
    if (layoutBlocksChanged) {
      if (additive) throw readOnly();
      const oldBlockRefs = [...originalRefs.values()].filter(r => r?.kind === "layoutBlock");
      const oldBlockById = new Map(oldBlockRefs.map(r => [r.id, r]));
      const oldBlockByName = new Map();
      for (const r of oldBlockRefs) {
        const f = saved.files.get(r.path);
        const nm = f?.header?.name;
        if (nm && !oldBlockByName.has(nm)) oldBlockByName.set(nm, r);
      }
      const claimed = new Set();
      for (const blk of after.layoutBlocks || []) {
        let ref = (blk.id && oldBlockById.get(blk.id)) || null;
        if (!ref && blk.name && oldBlockByName.has(blk.name) && !claimed.has(oldBlockByName.get(blk.name).id)) {
          ref = oldBlockByName.get(blk.name);
        }
        const id = ref ? ref.id : (blk.id || globalThis.Waffle.id());
        claimed.add(id);
        blockOrderItems.push({id});
        const old = ref && saved.files.get(ref.path);
        checkWritable(old);
        const path = ref ? ref.path : pathFor("libraries/", blk.name || "block", ".wblock");
        if (!ref) {
          if (root.get(id)) throw Error("A new record would replace an existing ID: " + id + ".");
          refs.set(id, {kind: "layoutBlock", id, path});
          membershipChanged = true;
        }
        const file = M.createBlock(blk, id, {state: encoded, blobs: after.blobs});
        if (!old || F.serialize(old) !== F.serialize(file)) {
          plan.push(own(file, path));
        }
      }
      for (const r of oldBlockRefs) {
        if (!claimed.has(r.id)) {
          plan.push({path: r.path, remove: true});
          refs.delete(r.id);
          membershipChanged = true;
        }
      }
    }
    // The frozen revisions: new chunk packs, written before the manifest that names them, as revision-store.js packPlan says;
    // each revision's setting names the packs it reads. A pack no revision needs leaves those names only; its file
    // stays, as every asset does. The packs and the session's chunks were read together (folder-project.js
    // revision_pack); without them no revision's chunks can have changed, and the writer refuses a revision with no
    // saved packs (format-2-model.js revisionRows).
    let revisionPacks;
    const packWrites = [];
    if (revisionsChanged) {
      const index = saved.packIndex ?? (saved.manifest.revisionPacks.length ? null : []);
      if (after.revisionStore && index) {
        const R = globalThis.WaffleRevisionStore;
        if (!R) throw Error("Load the revisions module before saving a frozen revision.");
        const plan = R.packPlan(after, index), fresh = M.stageRevisionPacks(encoded, plan.chunks);
        revisionPacks = M.revisionPacksOf(plan, fresh);
        // Also what a new snapshot names that the design held only in memory.
        M.stageHeld(encoded, after.revisionAssets);
        for (const {path, bytes} of encoded.payloads.values()) packWrites.push({path, data: globalThis.WaffleBase64.encode(bytes)});
      }
    }
    if (metadataFields.size || membershipChanged || revisionPacks) {
      let edits = {put:[],remove:[]};
      if (metadataFields.size || revisionPacks) {
        // Headless validation can supply editor defaults. Only pass the authored
        // fields to the desktop metadata planner, based on the saved projection.
        const metadata = {...saved.manifest.project};
        for (const field of metadataFields) metadata[field] = after[field];
        edits = M.manifestEdits(root, metadata, {revisionPacks});
      }
      if (additive && !tableTransition) {
        if (edits.header || edits.put.some(row => !F.isOptionalManifestKind(row.kind)) ||
            edits.remove.some(id => !F.isOptionalManifestKind(root.get(id)?.kind))) throw readOnly();
      }
      if (membershipChanged) {
        for (const collection of [after.documents, after.library, ...(blockOrderItems.length ? [blockOrderItems] : [])]) {
          if (!collection.some(item => !originalRefs.has(item.id))) continue;
          const keys = orderKeys(collection, id => originalRefs.get(id)?.order);
          for (const item of collection) refs.set(item.id, {...refs.get(item.id), order: keys.get(item.id)});
        }
        for (const [id, ref] of refs) if (!P.equal(ref, originalRefs.get(id))) edits.put.push(ref);
        for (const id of originalRefs.keys()) if (!refs.has(id)) edits.remove.push(id);
        const entryDocument = saved.manifest.entryDocument;
        if (entryDocument && !refs.has(entryDocument)) {
          edits.header = {...(edits.header || root.header)};
          delete edits.header.entryDocument;
        }
        const tableFeature = F.tableFeature, needed = [...refs.values()].some(ref => ref.requires?.includes(tableFeature));
        if (tableFeature && (root.header.requires?.includes(tableFeature) === true) !== needed) {
          edits.header = F.withTable(edits.header || root.header, needed);
          edits.featureChange = tableFeature;
        }
      }
      const delta = F.applyDelta(root, edits);
      if (membershipChanged) F.manifestMembers(delta.file);
      // The writers' guard: beside what this version does not know, a first or last table changes nothing else in the manifest.
      if (edits.featureChange && root.header.formatVersion === "2.1" && delta.file.header.formatVersion === "2.1" && (additive || !knowsRows(saved))) {
        const table = ref => ref?.requires?.includes(edits.featureChange) === true;
        const moved = [...originalRefs].filter(([id, ref]) => refs.has(id) && table(ref) !== table(refs.get(id)));
        if (metadataFields.size || edits.remove.length || edits.put.length > moved.length) throw readOnly();
      }
      if (delta.changedRows || delta.headerChanged) plan.push(changed(manifestPath, delta));
    }
    plan.unshift(...packWrites);
    if (encoded.models.size) {
      const modelWrites = [...encoded.models.values()].map(model => {
        const bytes = globalThis.WaffleFormat2Models.encode(model.raw);
        return {path:model.path,data:globalThis.WaffleBase64.encode(bytes)};
      });
      plan.unshift(...modelWrites);
    }
    return {plan, encoded};
  }

  // The design's files as a save of after would leave them (revision-store.js: a revision's snapshot): the saved files with
  // after's edits written as plan() writes them, nothing renumbered that a save would not touch; its revisions are the
  // saved ones (a snapshot holds none). {manifestPath, files: [{path, bytes}], payloads (heldBytes)}.
  function designFiles(saved, before, after, manifestPath = "Project.waffle") {
    const design = {...after};
    // (The revision record is the snapshot's own: revision-store.js sets it in the snapshot's manifest.)
    for (const k of ["revision", "revisions", "revisionStore", "revisionsUnavailable", "revisionAssets"]) { if (before[k] === undefined) delete design[k]; else design[k] = before[k]; }
    const physical = file => (F.serializePhysical || F.serialize)(file), utf8 = new TextEncoder();
    const bytes = new Map([[manifestPath, physical(saved.root)]]);
    for (const [path, file] of saved.files) bytes.set(path, physical(file));
    // A member of a kind this build does not know is carried by its saved bytes: no edit here could have changed it.
    for (const [path, raw] of saved.opaque || []) bytes.set(path, raw);
    // A snapshot never leaves part of the design out: every member the saved manifest names was read.
    for (const ref of saved.manifest.members) if (ref.kind !== "import-index" && !bytes.has(ref.path))
      throw Error("The design's file " + ref.path + " was not read, so no revision can be made of it. Read the project again.");
    const ops = P.diff(before, design), {plan: writes, encoded} = ops.length ? planned(saved, before, design, manifestPath, ops) : {plan: []};
    for (const e of writes) {
      if (/^(assets|models)\//.test(e.path)) continue;
      if (e.remove) bytes.delete(e.path);
      else if (e.text != null) bytes.set(e.path, utf8.encode(e.text));
      else if (e.data != null) bytes.set(e.path, globalThis.WaffleBase64.decode(e.data));
      else if (e.edits) {
        const base = bytes.get(e.path);
        if (!base) throw Error("The planned edit names a file the folder has not read: " + e.path + ".");
        const parts = [];
        let at = 0;
        for (const edit of e.edits) { parts.push(text.decode(base.subarray(at, edit.offset)), edit.insert); at = edit.offset + edit.remove; }
        parts.push(text.decode(base.subarray(at)));
        bytes.set(e.path, utf8.encode(parts.join("")));
      }
    }
    return {manifestPath, files: [...bytes].map(([path, b]) => ({path, bytes: b})), payloads: encoded && M.heldBytes(encoded)};
  }
  return Object.freeze({plan, unsaved, designFiles});
})();
