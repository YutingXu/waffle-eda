"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleSHA256 && typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
// Verify a complete Format 2 read lease. The callback resolves logical members through the host grant.
globalThis.WaffleFormat2Closure = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, F = G.WaffleFormat2, M = G.WaffleFormat2Model;
  const modelProofs = new WeakMap(), checkedDigest = Symbol(), failedOptional = Symbol();
  const MODEL_LIMIT = 32 * 1048576, STORED_LIMIT = 18 + MODEL_LIMIT + 5 * (Math.floor(MODEL_LIMIT / 16383) + 1);
  const fail = (code, msg) => { throw new F.FormatError(code, msg); };
  const cancel = s => { if (s?.aborted) throw s.reason ?? Error("Project verification cancelled."); };
  const optEntry = (ref, extra) => ({path: ref.path, kind: ref.kind, sha256: ref.sha256, physicalSha256: ref.sha256, length: ref.byteLength, optional: true, ...extra});
  const bytes = (v, p) => { const d = v?.bytes ?? v; return d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : fail("missing-member", "Missing project member " + p + "."); };
  const compatible = (a, b) => { if (a.kind !== b.kind || a.fileKind !== b.fileKind || ["id", "sha256", "byteLength", "mediaType"].some(k => a[k] != null && b[k] != null && a[k] !== b[k])) fail("invalid-member", "Inconsistent references to project member " + a.path + "."); };
  const identity = (ref, len, sha) => { if (ref.byteLength !== undefined && ref.byteLength !== len || ref.sha256 !== undefined && ref.sha256 !== sha) fail("member-digest", "Project member failed verification " + ref.path + "."); };
  function modelReceipt(ref, v) {
    const n = v?.model?.byteLength;
    if (v?.path !== ref.path || !v.model || Object.hasOwn(v, "data") || Object.hasOwn(v, "bytes") || !Number.isSafeInteger(v.length) || v.length < 20 || v.length > STORED_LIMIT ||
        (ref.byteLength !== undefined ? !Number.isSafeInteger(ref.byteLength) || ref.byteLength > MODEL_LIMIT : !Number.isSafeInteger(n) || n < 1 || n > MODEL_LIMIT))
      fail("invalid-member", "Invalid native model proof for " + ref.path + ".");
    identity(ref, v.model.byteLength, v.model.sha256);
    const checked = {}; modelProofs.set(checked, {length: v.length, sha256: F.checkDigest(v.sha256)}); return checked;
  }
  const nativeDigest = (file, sha) => file.transport === "lf" ? sha : F.sha256(F.serialize(file));
  const provenanceDigest = (raw, sha) => !raw.includes(13) ? sha : F.sha256(Host.utf8Encode(new TextDecoder("utf-8", {fatal: true}).decode(raw).replace(/\r\n/g, "\n")));
  function validateArchive(index, files) {
    const stored = new Map(index.members.map(r => [r.logicalPath, r])), root = files.get(index.root.path);
    if (!root) fail("missing-member", "The released manifest is unavailable.");
    const expected = F.manifestMembers(root);
    if (expected.length + 1 !== stored.size) fail("invalid-member", "The released manifest and its member index differ.");
    for (const ref of expected) { const m = stored.get(ref.path); if (m?.id !== ref.id || m?.fileKind !== ref.kind) fail("invalid-member", "A released member differs from its reference " + ref.path + "."); }
  }
  function registerLiveIds(file, used, legacyAliases) {
    const {kind} = file.header; if (kind === "block") return;
    const modelOwner = kind === "library" || Object.hasOwn(F.documentSuffix, kind), local = new Set();
    for (const row of file.records()) {
      const localId = modelOwner && row.kind === "modelAlias" ? row.value?.id : undefined, alias = typeof localId === "string" && localId.length > 0;
      if (alias) { if (local.has(localId)) fail("invalid-member", "Duplicate model alias in " + file.header.id + "."); local.add(localId); }
      const legacy = alias && localId === row.id;
      if (used.has(row.id) && !(legacy && legacyAliases.has(row.id))) fail("invalid-member", "Duplicate live object ID " + row.id + ".");
      used.add(row.id); if (legacy) legacyAliases.add(row.id);
    }
  }
  function* steps(manifest, {signal, onNative, onOpaque, onBinding, nativeCache, readAhead = 0, skipOptional = false} = {}) {
    if (manifest.header.kind !== "project") fail("invalid-member", "Expected a project manifest.");
    const required = new Map(), used = new Set([manifest.header.id]), available = new Map(), archives = [];
    const members = [], pending = [], legacyAliases = new Set(), unreadable = [], strip = r => r.optional ? {...r, byteLength: undefined, mediaType: undefined} : r;
    function enqueue(ref) {
      const path = F.memberPath(ref.path), key = F.pathKey(path), prev = required.get(key);
      if (prev) {
        if (path !== prev.path) fail("invalid-member", "Colliding project member path " + path + ".");
        if (!prev.optional || !ref.optional) compatible(strip(ref), strip(prev));
        if (prev.optional && !ref.optional) {
          Object.assign(prev, {byteLength: ref.byteLength, mediaType: ref.mediaType, optional: false});
          const at = members.findIndex(m => m.path === prev.path);
          if (at >= 0 && members[at].unavailable) fail("missing-member", "Missing project member " + prev.path + ".");
          if (at >= 0 && members[at].deferred) { members.splice(at, 1); pending.push(prev); } else if (at >= 0) delete members[at].optional;
        }
        return;
      }
      required.set(key, ref); pending.push(ref);
    }
    for (const item of manifest.records()) used.add(item.id);
    for (const ref of M.dependencies(manifest)) enqueue(ref);
    for (let i = 0; i < pending.length; i++) {
      cancel(signal); const ref = pending[i];
      if (ref.optional && skipOptional) { members.push(optEntry(ref, {deferred: true})); continue; }
      const ahead = readAhead && ref.kind !== "source" && !ref.optional ? pending.slice(i + 1, i + readAhead).filter(n => n.kind !== "source" && !n.optional) : [];
      const input = yield {ref, ahead};
      if (input == null && ref.guessed) continue;
      const proof = input != null && typeof input === "object" ? modelProofs.get(input) : null;
      if (ref.optional && input?.[failedOptional]) { members.push(optEntry(ref, {unavailable: input[failedOptional]})); continue; }
      const rawIn = input?.bytes ?? input, present = ref.optional && (!!proof || rawIn != null && (ArrayBuffer.isView(rawIn) || rawIn instanceof ArrayBuffer));
      if (ref.optional && (ref.kind !== "model" || !present)) {
        const data = present ? bytes(rawIn, ref.path) : null;
        const ok = data && (ref.byteLength === undefined || data.length === ref.byteLength) && (input?.[checkedDigest] ?? F.sha256(data)) === ref.sha256;
        members.push(optEntry(ref, {length: data?.length ?? ref.byteLength, ...(ok ? {} : {unavailable: present ? "damaged" : "missing"})})); continue;
      }
      const raw = proof ? null : bytes(input, ref.path); cancel(signal);
      const length = proof?.length ?? raw.length, physicalSha256 = proof?.sha256 ?? input?.[checkedDigest] ?? F.sha256(raw); let sha256 = physicalSha256;
      if (ref.kind === "model") {
        if (!proof) {
          const model = yield {ref, model: raw};
          if (ref.optional) {
            let ok = !!model && !model[failedOptional];
            if (ok) try { identity(ref, model.length, model.sha256); } catch { /* silent: probe */ ok = false; }
            if (!ok) { members.push(optEntry(ref, {unavailable: "damaged"})); continue; }
          } else identity(ref, model.length, model.sha256);
        }
      } else if (ref.kind === "source" || ref.kind === "asset") identity(ref, length, physicalSha256);
      else if (ref.kind === "import-index") {
        const I = Host.get("importSidecars"); if (!I) fail("unsupported-feature", "The import provenance reader is unavailable.");
        let binding, inputs;
        try { binding = I.parse(raw, {kind: "importIndex", id: ref.id, path: ref.path}); sha256 = provenanceDigest(raw, physicalSha256); inputs = binding.inputs; }
        catch (err) { /* silent: probe (the open reports it: unreadable) */ const lost = I.unreadable(raw, ref, err); unreadable.push(lost); inputs = lost.inputs; }
        if (binding) onBinding?.(binding);
        const bySha = new Map();
        for (const x of inputs) if (x && !bySha.has(x.sha256)) bySha.set(x.sha256, x);
        for (const req of I.dependencies({inputs})) {
          const inp = bySha.get(req.sha256); if (!inp?.id) fail("invalid-member", "The import binding lacks the input " + req.path + ".");
          enqueue({...req, kind: "source", bindingPath: ref.path, inputId: inp.id, ...(inp.guessed && {guessed: true})});
        }
      } else {
        const archived = ref.kind === "archived", opaque = ref.kind === "opaque", kind = archived || opaque ? ref.fileKind : ref.kind;
        const key = nativeCache && JSON.stringify([kind, ref.id, opaque, physicalSha256]);
        let file = key && nativeCache.get(key); if (!file) { file = M.parse(raw, {kind, id: ref.id, opaque}); if (key) nativeCache.set(key, file); }
        if (archived || ref.kind === "snapshot") identity(ref, length, physicalSha256);
        else { F.checkMemberVersion(manifest, file); sha256 = nativeDigest(file, physicalSha256); registerLiveIds(file, used, legacyAliases); }
        if (ref.kind === "snapshot") archives.push(M.snapshot(file));
        if (archived) available.set(ref.path, file);
        if (opaque) onOpaque?.(ref, raw); else { onNative?.(file, ref, raw); for (const dep of M.dependencies(file, {archived})) enqueue(dep); }
      }
      members.push({path: ref.path, kind: ref.kind, sha256, physicalSha256, length, ...(ref.optional ? {optional: true} : {})});
    }
    for (const index of archives) validateArchive(index, available);
    members.sort((a, b) => F.compare(a.path, b.path));
    return {sha256: M.projectVersion(manifest, members), members, unreadable};
  }
  async function verify(manifest, read, {signal, verifyModel, loadModels, onNative, onBinding, nativeCache, readBatch, proveModels, accelerateDigests} = {}) {
    const cursor = steps(manifest, {signal, onNative, onBinding, nativeCache, readAhead: readBatch ? 8 : 0});
    const prefetched = new Map(), sha = accelerateDigests && G.crypto?.subtle && G.WaffleSHA256?.bytesAsync;
    const optTry = (opt, fallback, fn, keepUnsupported) => opt
      ? Promise.resolve().then(fn).catch(e => { if (signal?.aborted || keepUnsupported && e?.code === "unsupported-feature") throw e; return fallback; }) : fn();
    let state = cursor.next();
    while (!state.done) {
      const {ref, model, ahead} = state.value;
      if (model) {
        const opts = {sha256: ref.sha256, byteLength: ref.byteLength, signal};
        state = cursor.next(await optTry(ref.optional, {[failedOptional]: "damaged"}, async () => {
          if (verifyModel) { const raw = await verifyModel(model, opts); return {length: raw.byteLength, sha256: F.sha256(raw)}; }
          const codec = G.WaffleFormat2Models || loadModels?.(); if (!codec) fail("unsupported-feature", "The model verifier is unavailable.");
          return codec.verify(model, opts);
        }, true));
        continue;
      }
      if (!prefetched.has(ref.path) && (ahead.length || proveModels && ref.kind === "model")) {
        const refs = [ref, ...ahead], values = await optTry(ref.optional && refs.length === 1, [null], () => readBatch(refs.map(x => x.path), refs));
        for (const [i, item] of refs.entries()) {
          const v = values[i];
          if (proveModels && item.kind === "model") {
            if (!item.optional) prefetched.set(item.path, modelReceipt(item, v));
            else { let c; if (v == null) c = {[failedOptional]: "missing"}; else try { c = modelReceipt(item, v); } catch { /* silent: probe */ c = {[failedOptional]: "damaged"}; } prefetched.set(item.path, c); }
          } else prefetched.set(item.path, v);
        }
      }
      let value = prefetched.has(ref.path) ? prefetched.get(ref.path) : await optTry(ref.optional, null, () => read(ref.path, ref, signal));
      prefetched.delete(ref.path);
      if (sha && value != null && !value[failedOptional] && !modelProofs.has(value)) {
        cancel(signal); const data = bytes(value, ref.path);
        if (data.byteLength >= 128 * 1024 && data.byteLength <= 8 * 1048576 && data.buffer instanceof ArrayBuffer) {
          const digest = await sha(data).catch(() => null); if (digest !== null) value = {bytes: data, [checkedDigest]: digest};
        }
      }
      state = cursor.next(value);
    }
    return state.value;
  }
  return Object.freeze({verify, steps, nativeDigest});
})();
