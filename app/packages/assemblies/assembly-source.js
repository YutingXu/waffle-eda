"use strict";
// The boards of a product, for the editor: finds each child project, proves that it is the one the row names, and gives
// its saved bytes to the worker of assembly-jobs.js. Nothing of a child is decoded or kept on the page, nothing is
// written to it, and no folder stays open after its read.
//
//   open(host) -> a reader for the open product, with a worker of its own until close():
//     load(product, {compare?, fresh?, release?, signal, progress({done, total, name})}) -> {load, read, missing}
//     ask(work, input, {signal, progress}) -> the work's answer about what was read last; reads once more after a lost worker
//     current() -> Promise<boolean>        whether the product and every child on disk are still what was read
//     projects() -> Promise<[{id, name, path, used}]>       recent projects and those of the product, for Add Board. Opens no dialog
//     offer({project} | {choose: true}, {revision, signal}) -> {key, project: {id, name, path}} | null
//     locate(source, {signal}) -> the new path | null       after a click only: it may open the folder chooser
//     models(product, {use: "shape" | "step" | "release", variant?, options?, signal, progress}) -> {models, enclosures}
//     show(source, {document, object}) -> {status}          opens the child's working design and shows the object
//     close()
globalThis.WaffleAssemblySource = (() => {
  const G = globalThis, LOCATED_KEY = "waffle.assembly.located.v1", ROUNDS = 64;
  const locatedMemory = new Map();
  const isNativeMember = ref => Object.hasOwn(G.WaffleFormat2.documentSuffix, ref.kind) || ref.kind === "library" || ref.kind === "block";
  const isSafeRelPath = path => typeof path === "string" && path.length > 0 && !path.startsWith("/") && !/^[a-z]:/i.test(path) && !path.includes("\\") && !path.split("/").includes("..");
  const isChildRelPath = path => isSafeRelPath(path) && !(!path.includes("/") && /\.waffle$/i.test(path));
  const folderOf = path => { const i = path.lastIndexOf("/"); return i > 0 ? path.slice(0, i) : ""; };
  const hintFromFolder = (host, folder) => folder.path
    ? relativeHint(host.folderProject?.()?.path, folder.path)
    : (folder.name && folder.manifest ? folder.name + "/" + folder.manifest : (folder.manifest || ""));
  const memoryStamp = s => ({
    project: s?.project ?? null,
    authored: typeof s?.authoredRevision === "function" ? s.authoredRevision() : (s?.authoredRevision ?? null),
    revision: typeof s?.revision === "function" ? s.revision() : (s?.revision ?? null),
    dirty: !!s?.isDirty?.()
  });
  const sameMemoryStamp = (a, b) => !!a && !!b && a.project === b.project && a.authored === b.authored && a.revision === b.revision && a.dirty === b.dirty;
  const abortError = (message, code) => Object.assign(Error(message), {name: "AbortError", cancelled: true, ...(code && {code})});
  const closeGrant = (native, folder) => folder?.grant ? native.folderClose({grant: folder.grant}).catch(() => { /* silent: best-effort-cleanup */ }) : Promise.resolve();

  function bytesOf(file) {
    if (file.bytes instanceof Uint8Array) return file.bytes;
    if (ArrayBuffer.isView(file.bytes)) return new Uint8Array(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
    if (file.bytes instanceof ArrayBuffer) return new Uint8Array(file.bytes);
    if (typeof file.data === "string") return G.WaffleBase64.decode(file.data);
    throw Error("The folder reader did not return bytes for " + file.path + ".");
  }
  function relativeHint(productPath, childPath) {
    if (!childPath || !productPath) return childPath || "";
    const norm = p => String(p).replace(/\\/g, "/"), a = norm(productPath), b = norm(childPath);
    if (!a.startsWith("/") && !/^[a-z]:\//i.test(a) || !b.startsWith("/") && !/^[a-z]:\//i.test(b)) return b;
    const from = folderOf(a).split("/").filter(Boolean), to = b.split("/").filter(Boolean);
    if (/^[a-z]:$/i.test(from[0] || "") && from[0].toLowerCase() !== (to[0] || "").toLowerCase()) return b;
    let common = 0;
    while (common < from.length && common < to.length && from[common] === to[common]) common++;
    return [...Array(from.length - common).fill(".."), ...to.slice(common)].join("/");
  }

  // Local per-computer persistence for Locate (never writes to a child project).
  function readLocatedMap() {
    try {
      const raw = G.localStorage?.getItem(LOCATED_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch { /* silent: optional-cache */ }
    return Object.fromEntries(locatedMemory);
  }
  function getLocated(projectId) {
    const entries = readLocatedMap()[projectId];
    return Array.isArray(entries)
      ? entries.filter(e => e && (typeof e.locator === "string" && e.locator || typeof e.path === "string" && e.path))
      : [];
  }
  function rememberLocated(projectId, entry) {
    const hasLocator = typeof entry?.locator === "string" && entry.locator.length > 0;
    const hasPath = typeof entry?.path === "string" && entry.path.length > 0;
    if (!projectId || (!hasLocator && !hasPath)) return;
    const all = readLocatedMap(), prev = Array.isArray(all[projectId]) ? all[projectId] : [];
    const record = {
      ...(hasLocator && {locator: entry.locator}),
      ...(hasPath && {path: entry.path}),
      manifest: entry.manifest || "",
      ...(entry.draftScope && {draftScope: entry.draftScope}),
      at: Date.now()
    };
    const next = [record, ...prev.filter(e => e && !(hasLocator && e.locator === entry.locator) && !(hasPath && e.path === entry.path))].slice(0, 8);
    locatedMemory.set(projectId, next);
    all[projectId] = next;
    try { G.localStorage?.setItem(LOCATED_KEY, JSON.stringify(all)); } catch { /* silent: optional-cache */ }
  }

  async function linksDesktop() {
    return G.WaffleLinksDesktop || G.WaffleLazy.need("WaffleLinksDesktop");
  }

  /** One worker, kept until close(). Calls run in turn: a new run of a session would end the one before it. */
  function session() {
    let held = null, last = Promise.resolve(), closed = false;
    async function ensureHeld() {
      if (held) return held;
      if (!G.WaffleImportWorkerSource) await G.WaffleLazy.need("WaffleImportWorkerSource");
      const language = G.WaffleI18n.locale() || "en";
      held = G.WaffleJobHost.open({init: () => [{assembly: true, settings: G.WaffleTranslatorClient.userSettings(), language, messages: G.WaffleI18n.catalogue(language) || null}]});
      return held;
    }
    async function run(work, input, {signal, progress} = {}) {
      if (closed) throw Error("The assembly was closed.");
      if (signal?.aborted) throw abortError("Cancelled.");
      const target = await ensureHeld();
      if (closed) throw Error("The assembly was closed.");
      if (signal?.aborted) throw abortError("Cancelled.");
      const job = target.run(work, input);
      if (progress) job.subscribe(({detail}) => { if (detail) progress(detail); });
      signal?.addEventListener("abort", job.cancel, {once: true});
      try {
        const {value} = await job.done;
        if (value?.refused) throw Object.assign(Error(value.refused.message), value.refused);
        return value?.value;
      } catch (error) {
        if (error?.cancelled) throw abortError(error.message || "Cancelled.");
        throw error;
      } finally { signal?.removeEventListener("abort", job.cancel); }
    }
    return Object.freeze({
      ask(work, input, options) {
        const made = last.then(() => run(work, input, options));
        last = made.catch(() => {}); // silent: probe. The caller has the error; the next call only waits for the end.
        return made;
      },
      close() { closed = true; held?.close(); held = null; }
    });
  }

  async function readPaths(native, grant, lease, paths, checkAlive, {optional = false} = {}) {
    const out = new Map();
    if (!paths.length) return out;
    const take = files => {
      for (const file of files || []) {
        const bytes = bytesOf(file);
        out.set(file.path, {bytes, sha256: file.sha256 || G.WaffleFormat2.sha256(bytes), length: file.length ?? bytes.length});
      }
    };
    try {
      const {files} = await native.folderRead({grant, lease, paths});
      checkAlive();
      take(files);
      return out;
    } catch (error) {
      checkAlive();
      if (!optional) throw error;
    }
    for (const path of paths) {
      try {
        const {files} = await native.folderRead({grant, lease, paths: [path]});
        checkAlive();
        take(files);
      } catch (error) { /* silent: probe. Optional member (pack, asset, import) may be missing. */
        checkAlive();
        if (error?.name === "AbortError" || error?.cancelled) throw error;
      }
    }
    return out;
  }

  async function withLease(native, grant, checkAlive, fn) {
    const {lease, manifestHash} = await native.folderReadLease({grant});
    try {
      checkAlive();
      return await fn({lease, manifestHash, read: (paths, opts) => readPaths(native, grant, lease, paths, checkAlive, opts)});
    } finally {
      await native.folderRelease({grant, lease}).catch(() => {}); // silent: best-effort-cleanup
    }
  }

  /** Read one child folder under a single read lease. Parses only the manifest on the page; member & pack bytes go to the worker. */
  async function readFolderChild(native, folder, need, {compare = false, release = false, checkAlive, expectedId = need.project.id}) {
    if (!folder?.grant || !folder.manifest || folder.status?.state === "conflict") {
      return {mismatch: {reason: "damaged", text: (need.project.name || "This board") + " cannot be read while it is being saved."}};
    }
    return withLease(native, folder.grant, checkAlive, async ({manifestHash, read}) => {
      const rootFiles = await read([folder.manifest]);
      const manifestEntry = rootFiles.get(folder.manifest);
      if (!manifestEntry) return {mismatch: {reason: "damaged", text: "Missing manifest " + folder.manifest + "."}};
      const M = G.WaffleFormat2Model, Store = G.WaffleRevisionStore;
      let root, mf;
      try {
        root = M.parse(manifestEntry.bytes, {kind: "project"});
        mf = M.manifest(root);
      } catch (error) { /* silent: probe. Reported as child-unavailable damaged/newer-format. */
        return {mismatch: {reason: G.WaffleAssemblyTree.reasonOf(error), text: error.message}};
      }
      if (expectedId && root.header.id !== expectedId) {
        return {mismatch: {reason: "wrong-project", text: (need.project.name || "This folder") + " is another project than the one chosen."}};
      }
      const rev = need.revision, isWorking = rev === "working";
      let entry = null;
      if (!isWorking && rev) {
        entry = (mf.project.revisions || []).find(r => r.id === rev.id);
        if (!entry) return {mismatch: {reason: "revision-missing", text: (need.project.name || mf.project.name) + " no longer has the chosen revision."}};
        if (entry.root !== rev.root) return {mismatch: {reason: "revision-changed", text: (need.project.name || mf.project.name) + " has another design under the chosen revision."}};
      }
      const versions = new Map([[folder.manifest, manifestEntry.sha256]]);
      const packEntries = [];
      if (entry) packEntries.push(entry);
      const newest = compare ? Store.releasedOf(mf.project).at(-1) : null;
      if (newest && !packEntries.some(e => e.id === newest.id)) packEntries.push(newest);
      const packRefMap = new Map();
      for (const e of packEntries) for (const ref of mf.revisionPacksOf[e.id] || []) packRefMap.set(ref.sha256, ref);
      const packRefs = [...packRefMap.values()];
      const packMap = await read(packRefs.map(ref => M.assetPath(ref)), {optional: true});
      const packs = packRefs.map(ref => {
        const p = M.assetPath(ref), hit = packMap.get(p);
        if (hit) versions.set(p, hit.sha256);
        return {sha256: ref.sha256, bytes: hit?.bytes ?? null, ...(!hit && {reason: "missing"})};
      });
      const assetPaths = M.revisionAssetPaths(packEntries), missingAssets = [];
      if (assetPaths.length) {
        const assetMap = await read(assetPaths, {optional: true});
        for (const p of assetPaths) if (!assetMap.has(p)) missingAssets.push(p);
      }
      const wantSaved = isWorking || compare || rev === undefined && !(mf.project.revisions || []).length;
      let files = null, uncompared = null;
      if (wantSaved) {
        const memberPaths = mf.members.filter(isNativeMember).map(r => r.path);
        try {
          const memberMap = await read(memberPaths);
          files = [];
          for (const p of memberPaths) {
            const hit = memberMap.get(p);
            if (!hit) throw Error("Missing project member " + p + ".");
            versions.set(p, hit.sha256);
            files.push({path: p, bytes: hit.bytes});
          }
        } catch (error) { /* silent: probe. Pinned revision still counts when compare fails on saved design. */
          checkAlive();
          if (isWorking) return {mismatch: {reason: G.WaffleAssemblyTree.reasonOf(error), text: error.message}};
          if (compare) uncompared = "Its saved design cannot be read. " + error.message;
        }
      }
      const importRefs = mf.members.filter(r => r.kind === "import-index");
      let imports;
      if (release && importRefs.length) {
        const impMap = await read(importRefs.map(r => r.path), {optional: true});
        imports = importRefs.map(ref => {
          const hit = impMap.get(ref.path);
          if (hit) versions.set(ref.path, hit.sha256);
          return {id: ref.id, path: ref.path, bytes: hit?.bytes ?? null};
        });
      }
      return {
        payload: {
          path: need.project.path ?? "",
          manifestPath: folder.manifest,
          manifestBytes: manifestEntry.bytes,
          ...(files && {files}),
          ...(packs.length && {packs}),
          ...(missingAssets.length && {missingAssets}),
          ...(imports && {imports}),
          working: isWorking,
          ...(compare && {compared: true, ...(uncompared && {uncompared})})
        },
        project: {id: root.header.id, name: mf.project.name || need.project.name || ""},
        version: {manifestPath: folder.manifest, manifestHash: manifestHash || manifestEntry.sha256, files: versions},
        hasImports: importRefs.length > 0
      };
    });
  }

  function openSessionsFor(host, projectId) {
    const product = host.project?.();
    return (host.sessions?.() || []).filter(s => s && !s.disposed && s.project && s.project !== product && s.project.id === projectId);
  }
  const sessionFolder = s => {
    const f = s?.fileSession?.folder || s?.folderProject || s?.folder;
    return f?.grant && f.manifest ? f : null;
  };
  const productGrantOf = (host, native) => native?.folderGitGrant || host.folderProject?.()?.grant || null;

  function makeGuard(ctx, isCurrent, signal) {
    return () => {
      if (ctx.closed) throw abortError("The assembly was closed.");
      if (signal?.aborted) throw abortError("Cancelled.");
      if (!isCurrent()) throw abortError("The product changed or was closed.", "project-changed");
    };
  }

  // The project itself is at the place that was tried, so it is not looked for elsewhere. Another project there, or no access, says nothing about the other places.
  const FINAL_REFUSALS = new Set(["damaged", "newer-format", "own-project"]);
  const CHILD_REFUSALS = new Set(["damaged", "newer-format", "wrong-project", "own-project", "no-access"]);

  async function safeReadFolderChild(native, folder, need, opts) {
    try {
      return await readFolderChild(native, folder, need, opts);
    } catch (error) {
      opts.checkAlive();
      if (error?.name === "AbortError" || error?.cancelled) throw error;
      const reason = CHILD_REFUSALS.has(error?.code) ? error.code : G.WaffleAssemblyTree.reasonOf(error);
      return {mismatch: {reason, text: error?.message || "Could not read this board."}};
    }
  }

  async function openLocatedGrant(native, entry, projectId, checkAlive, noteMismatch) {
    if (entry.locator && typeof native.folderOpenLocated === "function") {
      let folder;
      try { folder = await native.folderOpenLocated({locator: entry.locator, projectId}); }
      catch (error) {
        checkAlive();
        if (error?.name === "AbortError" || error?.cancelled) throw error;
        if (error?.code === "damaged" || error?.code === "newer-format") noteMismatch?.({reason: error.code, text: error.message});
        return null;
      }
      return folder?.grant ? {folder, verified: true} : null;
    }
    if (entry.path && native.openRecent) {
      let candidate;
      try { [candidate] = await native.openRecent({path: entry.path}, {readOnly: true}) || []; }
      catch (error) {
        checkAlive();
        if (error?.name === "AbortError" || error?.cancelled) throw error;
        if (error?.code === "damaged" || error?.code === "newer-format") noteMismatch?.({reason: error.code, text: error.message});
        return null;
      }
      return candidate?.folderProject?.grant ? {folder: candidate.folderProject, verified: false} : null;
    }
    return null;
  }

  async function tryChildGrant(native, grant, relPath, projectId, checkAlive, visit, noteMismatch) {
    const tries = [relPath];
    if (relPath.endsWith(".waffle") && relPath.includes("/")) tries.push(folderOf(relPath));
    for (const candidatePath of tries) {
      let folder;
      try {
        folder = await native.folderOpenChild({grant, path: candidatePath, projectId});
      } catch (error) { /* silent: probe. Path may not exist or be refused; preserve structured refusals without falling through. */
        checkAlive();
        if (error?.name === "AbortError" || error?.cancelled) throw error;
        if (CHILD_REFUSALS.has(error?.code)) {
          const refused = {reason: error.code, text: error.message};
          noteMismatch?.(refused);
          return FINAL_REFUSALS.has(refused.reason) ? {refused} : null;
        }
        continue;
      }
      try {
        checkAlive();
        if (!folder?.grant) continue;
        const result = await visit(folder, candidatePath);
        if (result) return result;
      } finally {
        await closeGrant(native, folder);
      }
    }
    return null;
  }

  async function withLocator(host, locator, checkAlive, fn) {
    const native = G.WaffleHost;
    if (locator.kind === "open") {
      const match = openSessionsFor(host, locator.projectId).find(s => sessionFolder(s)?.grant === locator.grant) || openSessionsFor(host, locator.projectId)[0];
      const folder = sessionFolder(match);
      if (!folder || !native) return null;
      return fn(native, folder);
    }
    if (!native) return null;
    if (locator.kind === "child") {
      const grant = locator.parentGrant || productGrantOf(host, native);
      if (!grant || typeof native.folderOpenChild !== "function") return null;
      let folder;
      try { folder = await native.folderOpenChild({grant, path: locator.relPath, projectId: locator.projectId}); }
      catch { checkAlive(); return null; } // silent: probe
      try { checkAlive(); return folder?.grant ? await fn(native, folder) : null; }
      finally { await closeGrant(native, folder); }
    }
    if (locator.kind === "located") {
      const opened = await openLocatedGrant(native, {locator: locator.token, path: locator.path}, locator.projectId, checkAlive);
      if (!opened) return null;
      const {folder, verified} = opened;
      try {
        checkAlive();
        if (!verified) {
          const LD = await linksDesktop();
          checkAlive();
          if (!await LD.matchesFolder(native, folder, locator.projectId)) return null;
          checkAlive();
        }
        return await fn(native, folder);
      } finally {
        await closeGrant(native, folder);
      }
    }
    if (locator.kind === "recent") {
      if (!native.openRecent) return null;
      let candidate;
      try { [candidate] = await native.openRecent(locator.row, {readOnly: true}) || []; }
      catch { checkAlive(); return null; } // silent: probe
      const folder = candidate?.folderProject;
      try {
        checkAlive();
        if (!folder?.grant) return null;
        const LD = await linksDesktop();
        checkAlive();
        if (!await LD.matchesFolder(native, folder, locator.projectId)) return null;
        checkAlive();
        return await fn(native, folder);
      } finally {
        await closeGrant(native, folder);
      }
    }
    return null;
  }

  async function findAndReadChild(host, need, {compare, release, checkAlive}) {
    const native = G.WaffleHost, projectId = need.project.id;
    let bestMismatch = null;
    const noteMismatch = m => { if (m && (!bestMismatch || bestMismatch.reason === "wrong-project")) bestMismatch = m; };

    // 1. Open project in this window: reuse its grant (never closing it) and read saved disk files; in browser use in-memory project.
    for (const s of openSessionsFor(host, projectId)) {
      const folder = sessionFolder(s);
      if (folder && native) {
        const got = await safeReadFolderChild(native, folder, need, {compare, release, checkAlive});
        if (got.payload) return {...got, dirty: !!s.isDirty?.(), locator: {kind: "open", projectId, grant: folder.grant}};
        noteMismatch(got.mismatch);
      } else {
        const owner = s.project;
        const bad = G.WaffleAssemblyTree.refused({project: need.project, revision: need.revision}, {owner});
        if (!bad) return {payload: {owner, path: need.project.path ?? "", ...(need.revision === "working" && {working: true}), ...(compare && {compared: true, saved: owner})},
          project: {id: owner.id, name: owner.name}, version: null, hasImports: false, dirty: !!s.isDirty?.(), locator: {kind: "memory", projectId, session: s, stamp: memoryStamp(s)}};
        noteMismatch({reason: bad.reason, text: G.WaffleAssemblyTree.refusal(need.project.name, bad)});
      }
    }

    if (!native) {
      return bestMismatch || {reason: "no-access", text: ""};
    }

    // 2. Inside the product folder via folderOpenChild (skip bare manifest names, which always fail with no-access and must fall through to located/recent).
    const pathsToTry = [need.project.path, ...(need.also || [])].filter(isChildRelPath);
    if (typeof native.folderOpenChild === "function" && pathsToTry.length) {
      const parentGrant = productGrantOf(host, native);
      if (parentGrant) {
        for (const relPath of pathsToTry) {
          const hit = await tryChildGrant(native, parentGrant, relPath, projectId, checkAlive, async (folder, usedPath) => {
            const got = await safeReadFolderChild(native, folder, need, {compare, release, checkAlive});
            if (got.payload) return {...got, locator: {kind: "child", parentGrant, relPath: usedPath, projectId}};
            noteMismatch(got.mismatch);
            return FINAL_REFUSALS.has(got.mismatch?.reason) ? {refused: got.mismatch} : null;
          }, noteMismatch);
          if (hit?.payload) return hit;
          if (hit?.refused) return hit.refused;
        }
      }
    }

    // 3. Locally persisted Locate entries by project ID (never written to any child).
    const LD = await linksDesktop();
    checkAlive();
    for (const entry of getLocated(projectId)) {
      const opened = await openLocatedGrant(native, entry, projectId, checkAlive, noteMismatch);
      if (!opened) continue;
      const {folder, verified} = opened;
      try {
        checkAlive();
        if (!verified) {
          let matched = false;
          try { matched = await LD.matchesFolder(native, folder, projectId); }
          catch (error) {
            checkAlive();
            if (error?.name === "AbortError" || error?.cancelled) throw error;
            noteMismatch({reason: G.WaffleAssemblyTree.reasonOf(error), text: error?.message || "Could not read this board."});
            continue;
          }
          if (!matched) continue;
          checkAlive();
        }
        const got = await safeReadFolderChild(native, folder, need, {compare, release, checkAlive});
        if (got.payload) return {...got, locator: {kind: "located", ...(entry.locator && {token: entry.locator}), ...(entry.path && {path: entry.path}), projectId}};
        noteMismatch(got.mismatch);
      } finally {
        await closeGrant(native, folder);
      }
    }

    // 4. Recent projects by ID (WaffleLinksDesktop.searchRecentById without beta switch, without activate, and strictly readOnly).
    const recentHit = await LD.searchRecentById(native, projectId, async (candidate, row) => {
      checkAlive();
      const got = await safeReadFolderChild(native, candidate.folderProject, need, {compare, release, checkAlive});
      if (got.payload) return {...got, locator: {kind: "recent", row, projectId}};
      noteMismatch(got.mismatch);
      return null;
    }, {readOnly: true, onError: error => { if (error?.code === "damaged" || error?.code === "newer-format") noteMismatch({reason: error.code, text: error.message}); }});
    checkAlive();
    if (recentHit) return recentHit;

    return bestMismatch || {reason: "not-found", text: "There is nothing at " + (need.project.path || need.project.name || projectId) + "."};
  }

  async function readProductManifestHash(host, checkAlive) {
    const native = G.WaffleHost, folder = host.folderProject?.();
    if (!native || !folder?.grant || !folder.manifest) return null;
    try {
      return await withLease(native, folder.grant, checkAlive, async ({manifestHash, read}) => {
        if (manifestHash) return manifestHash;
        const map = await read([folder.manifest]);
        return map.get(folder.manifest)?.sha256 || null;
      });
    } catch (error) { /* silent: probe */
      checkAlive();
      if (error?.name === "AbortError") throw error;
      return null;
    }
  }

  function loadChildren(ctx, product, opts = {}) {
    const isCurrent = G.WaffleProjectSession.capture(ctx.host, {object: false}), checkAlive = makeGuard(ctx, isCurrent, opts.signal);
    checkAlive();
    const run = ctx.loadChain.then(() => runLoadChildren(ctx, product, opts, isCurrent, checkAlive));
    ctx.loadChain = run.catch(() => {}); // silent: probe. The caller has the error; the next load waits for the turn to end.
    return run;
  }

  async function runLoadChildren(ctx, product, {compare = false, fresh = false, release = false, speculative = false, signal, progress} = {}, isCurrent, checkAlive) {
    checkAlive();
    if (speculative) {
      if (!ctx.currentLoad) {
        ctx.currentLoad = G.WaffleUUID.next();
        await ctx.jobs.ask("assembly.begin", {load: ctx.currentLoad}, {signal});
        checkAlive();
      }
    } else {
      const keptKeys = !fresh && ctx.currentLoad ? [...ctx.loaded.entries()].filter(([, e]) => (!release || e.release || !e.hasImports) && (!compare || e.compared)).map(([k]) => k) : null;
      if (fresh || !ctx.currentLoad) {
        ctx.currentLoad = G.WaffleUUID.next();
        ctx.loaded.clear();
      } else if (keptKeys) {
        const keepSet = new Set(keptKeys);
        for (const k of [...ctx.loaded.keys()]) if (!keepSet.has(k)) ctx.loaded.delete(k);
      }
      await ctx.jobs.ask("assembly.begin", {load: ctx.currentLoad, ...(keptKeys && {keep: keptKeys})}, {signal});
      checkAlive();
      ctx.lastProduct = product;
      ctx.lastCompare = !!compare;
      ctx.lastRelease = !!release;
      ctx.loadSessionCheck = isCurrent;
      ctx.productManifestHash = await readProductManifestHash(ctx.host, checkAlive);
      checkAlive();
    }

    let read = 0, missing = 0, total = 0, lastActive = null;
    const seen = new Set();
    for (let round = 0; round < ROUNDS; round++) {
      checkAlive();
      const {needs, active} = await ctx.jobs.ask("assembly.needs", {product, compare: !!compare, load: ctx.currentLoad}, {signal});
      checkAlive();
      if (Array.isArray(active)) lastActive = active;
      const todo = needs.filter(n => !seen.has(n.key + (n.work ? ":w" : "")));
      if (!todo.length) break;
      total += todo.length;
      for (const need of todo) {
        checkAlive();
        seen.add(need.key + (need.work ? ":w" : ""));
        progress?.({done: read + missing, total, name: need.project.name});
        const outcome = await findAndReadChild(ctx.host, need, {compare: !!compare, release: !!release, checkAlive});
        checkAlive();
        if (outcome.payload) {
          await ctx.jobs.ask("assembly.child", {keys: [need.key], ...outcome.payload, load: ctx.currentLoad}, {signal});
          checkAlive();
          ctx.loaded.set(need.key, {
            version: outcome.version,
            locator: outcome.locator,
            project: outcome.project || need.project,
            compared: !!compare,
            release: !!release,
            hasImports: !!outcome.hasImports,
            dirty: !!outcome.dirty
          });
          read++;
        } else {
          await ctx.jobs.ask("assembly.missing", {keys: [need.key], reason: outcome.reason, text: outcome.text, load: ctx.currentLoad}, {signal});
          checkAlive();
          ctx.loaded.delete(need.key);
          missing++;
        }
        progress?.({done: read + missing, total, name: need.project.name});
      }
    }
    if (!speculative && Array.isArray(lastActive)) {
      const keepActive = new Set(lastActive);
      for (const k of [...ctx.loaded.keys()]) if (!keepActive.has(k)) ctx.loaded.delete(k);
    }
    return {load: ctx.currentLoad, read, missing};
  }

  const LOAD_WORKS = Object.freeze(new Set(["assembly.begin", "assembly.needs", "assembly.missing"]));

  async function askWorker(ctx, work, input = {}, {signal, progress} = {}) {
    const isCurrent = G.WaffleProjectSession.capture(ctx.host, {object: false}), checkAlive = makeGuard(ctx, isCurrent, signal);
    checkAlive();
    const loadsEnd = async () => {
      if (LOAD_WORKS.has(work)) return;
      let pending = ctx.loadChain;
      while (pending) {
        if (signal) {
          let onAbort;
          const aborted = new Promise((_, reject) => {
            onAbort = () => reject(abortError("Cancelled."));
            if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, {once: true});
          });
          try { await Promise.race([pending, aborted]); }
          finally { signal.removeEventListener("abort", onAbort); }
        } else {
          await pending;
        }
        checkAlive();
        pending = ctx.loadChain !== pending ? ctx.loadChain : null;
      }
    };
    for (let reread = false;;) {
      await loadsEnd();
      const asked = ctx.loadChain;
      try {
        const result = await ctx.jobs.ask(work, {...input, load: ctx.currentLoad}, {signal, progress});
        checkAlive();
        return result;
      } catch (error) {
        if (error?.code !== "not-loaded" || !ctx.lastProduct) throw error;
        checkAlive();
        // Worker was lost. A load that came after this question reads what the product is now: another one, for what it
        // was, would take those boards away again. Without one, the children are read once more.
        const product = input.product || ctx.lastProduct;
        if (ctx.loadChain !== asked) await loadsEnd();
        else if (reread) throw Object.assign(Error("The assembly worker was lost. Try again."), {code: "worker-lost"});
        else {
          reread = true;
          await loadChildren(ctx, product, {compare: ctx.lastCompare, release: ctx.lastRelease, fresh: true, signal, progress});
          checkAlive();
        }
        // STEP models and enclosures that were loaded went with the worker too.
        if (ctx.modelHydrations.size && work !== "assembly.wanted" && work !== "assembly.files" && !ctx.recoveringModels) {
          ctx.recoveringModels = true;
          try {
            for (const req of [...ctx.modelHydrations.values()]) {
              const variant = input.variant !== undefined ? input.variant : req.variant;
              await loadModels(ctx, product, {...req, ...(variant !== undefined && {variant}), signal, progress});
              checkAlive();
            }
          } finally { ctx.recoveringModels = false; }
        }
      }
    }
  }

  async function checkCurrent(ctx) {
    if (ctx.closed || !ctx.loadSessionCheck || !ctx.loadSessionCheck()) return false;
    const checkAlive = () => { if (ctx.closed || !ctx.loadSessionCheck()) throw abortError("Changed."); };
    try {
      if (ctx.productManifestHash != null) {
        const nowHash = await readProductManifestHash(ctx.host, checkAlive);
        if (nowHash !== ctx.productManifestHash) return false;
      }
      for (const entry of ctx.loaded.values()) {
        if (ctx.closed || !ctx.loadSessionCheck()) return false;
        if (entry.locator.kind === "memory") {
          if (!openSessionsFor(ctx.host, entry.locator.projectId).includes(entry.locator.session)) return false;
          if (entry.locator.stamp && !sameMemoryStamp(memoryStamp(entry.locator.session), entry.locator.stamp)) return false;
          continue;
        }
        if (!entry.version) continue;
        const ok = await withLocator(ctx.host, entry.locator, checkAlive, (native, folder) =>
          withLease(native, folder.grant, checkAlive, async ({read}) => {
            const got = await read([...entry.version.files.keys()], {optional: true});
            for (const [path, expected] of entry.version.files) {
              if (got.get(path)?.sha256 !== expected) return false;
            }
            return true;
          }));
        if (!ok) return false;
      }
      return !ctx.closed && ctx.loadSessionCheck();
    } catch { /* silent: probe. Any unreadable or changed child means not current. */
      return false;
    }
  }

  async function readChildEnclosures(ctx, native, folder, lease, read, rows, checkAlive, signal) {
    const manifestEntry = (await read([folder.manifest])).get(folder.manifest);
    if (!manifestEntry) return 0;
    const mf = G.WaffleFormat2Model.manifest(G.WaffleFormat2Model.parse(manifestEntry.bytes, {kind: "project"}));
    const importRefs = mf.members.filter(r => r.kind === "import-index").reverse();
    const wanted = new Set(rows.map(r => r.digest));
    let count = 0;
    for (const impRef of importRefs) {
      if (!wanted.size) break;
      checkAlive();
      const impFile = (await read([impRef.path], {optional: true})).get(impRef.path);
      if (!impFile) continue;
      const {sources} = await askWorker(ctx, "assembly.files", {probeImports: [{ref: impRef, bytes: impFile.bytes, digests: [...wanted]}]}, {signal});
      checkAlive();
      for (const src of sources || []) {
        if (!wanted.has(src.digest)) continue;
        let rawFile = null;
        if (native.folderReadImportSource) {
          try {
            rawFile = await native.folderReadImportSource({grant: folder.grant, lease, bindingPath: src.bindingPath, inputId: src.inputId});
            checkAlive();
          } catch (error) { /* silent: probe. Fall back to direct lease read of the retained source when the helper is unavailable or refuses. */
            checkAlive();
            if (error?.name === "AbortError" || error?.cancelled) throw error;
          }
        }
        if (!rawFile && src.path) {
          try {
            rawFile = (await read([src.path], {optional: true})).get(src.path);
            checkAlive();
          } catch (error) { /* silent: probe */
            checkAlive();
            if (error?.name === "AbortError" || error?.cancelled) throw error;
            continue;
          }
        }
        if (!rawFile) continue;
        const rawBytes = bytesOf(rawFile), matching = rows.filter(r => r.digest === src.digest);
        const res = await askWorker(ctx, "assembly.files", {enclosures: matching.map(r => ({...r, bytes: rawBytes, sha256: src.sha256, byteLength: src.byteLength}))}, {signal});
        checkAlive();
        if (res?.attached) { count += res.attached; wanted.delete(src.digest); }
      }
    }
    return count;
  }

  async function loadModels(ctx, product, {use = "shape", variant, options = {}, signal, progress} = {}) {
    const isCurrent = G.WaffleProjectSession.capture(ctx.host, {object: false}), checkAlive = makeGuard(ctx, isCurrent, signal);
    checkAlive();
    ctx.modelHydrations.set(use, {use, variant, options});
    if (use === "release" && [...ctx.loaded.values()].some(e => e.hasImports && !e.release)) {
      await loadChildren(ctx, product, {compare: ctx.lastCompare, release: true, fresh: false, signal, progress});
      checkAlive();
    }
    const need = await askWorker(ctx, "assembly.wanted", {product, use, ...(variant !== undefined && {variant}), options}, {signal});
    checkAlive();
    const modelRows = need.models || [], encRows = need.enclosures || [];
    if (!modelRows.length && !encRows.length) return {models: 0, enclosures: 0};
    const childKeys = [...new Set([...modelRows.map(r => r.key ?? r.child), ...encRows.map(r => r.key ?? r.child)])];
    const total = modelRows.length + encRows.length, doneModels = new Set();
    let done = 0, readModels = 0, readEnclosures = 0;

    for (const key of childKeys) {
      checkAlive();
      const entry = ctx.loaded.get(key);
      if (!entry?.locator || entry.locator.kind === "memory") continue;
      const mForChild = modelRows.filter(r => (r.key ?? r.child) === key);
      const eForChild = encRows.filter(r => (r.key ?? r.child) === key);
      await withLocator(ctx.host, entry.locator, checkAlive, (native, folder) =>
        withLease(native, folder.grant, checkAlive, async ({lease, read}) => {
          for (const ref of mForChild) {
            checkAlive();
            const needShape = !!ref.shape && !doneModels.has(ref.sha256 + "/" + ref.byteLength + ":s");
            const needText = !!ref.text && !doneModels.has(ref.sha256 + "/" + ref.byteLength + ":t");
            if (!needShape && !needText) { done++; continue; }
            const modelPath = G.WaffleFormat2Model.modelPath({sha256: ref.sha256, byteLength: ref.byteLength, mediaType: G.WaffleFormat2Model.MEDIA.step});
            const got = (await read([modelPath], {optional: true})).get(modelPath);
            if (got) {
              const res = await askWorker(ctx, "assembly.files", {files: [{sha256: ref.sha256, byteLength: ref.byteLength, bytes: got.bytes, stored: true, shape: needShape, text: needText}]}, {signal});
              checkAlive();
              if (res?.learned || res?.kept) {
                readModels++;
                if (needShape) doneModels.add(ref.sha256 + "/" + ref.byteLength + ":s");
                if (needText) doneModels.add(ref.sha256 + "/" + ref.byteLength + ":t");
              }
            }
            done++;
            progress?.({done, total, name: entry.project?.name || ""});
          }
          if (eForChild.length) {
            readEnclosures += await readChildEnclosures(ctx, native, folder, lease, read, eForChild, checkAlive, signal);
            done += eForChild.length;
            progress?.({done, total, name: entry.project?.name || ""});
          }
        }));
    }
    return {models: readModels, enclosures: readEnclosures};
  }

  async function listProjects(host) {
    const product = host.project?.(), selfId = product?.id;
    const usedSources = product ? [...G.WaffleAssembly.read(product).sources.values()] : [];
    const usedIds = new Set(usedSources.map(s => s.project.id));
    const byKey = new Map(), out = [];
    const addRow = row => {
      if (!row.id || row.id === selfId) return;
      const k = row.id + "\0" + (row.path || "");
      if (byKey.has(k)) return;
      byKey.set(k, row);
      out.push({...row, used: usedIds.has(row.id)});
    };
    for (const s of usedSources) addRow({id: s.project.id, name: s.name, path: s.project.path || ""});
    for (const s of host.sessions?.() || []) {
      if (!s?.disposed && s.project?.id && s.project.id !== selfId) addRow({id: s.project.id, name: s.project.name || "", path: sessionFolder(s)?.path || ""});
    }
    const native = G.WaffleHost;
    if (native) {
      let recents = [];
      try { recents = (native.refreshRecentFiles ? await native.refreshRecentFiles() : native.recentFiles?.()) || []; }
      catch { /* silent: optional-cache */ recents = native.recentFiles?.() || []; }
      for (const r of recents) if (r?.projectId) addRow({id: r.projectId, name: (r.name || "").replace(/\.waffle$/i, ""), path: r.path || ""});
    }
    return out;
  }

  async function sendChildToWorker(ctx, keys, payload, checkAlive, signal) {
    if (ctx.lastProduct) {
      await askWorker(ctx, "assembly.child", {keys, ...payload}, {signal});
      return;
    }
    if (!ctx.currentLoad) {
      ctx.currentLoad = G.WaffleUUID.next();
      await ctx.jobs.ask("assembly.begin", {load: ctx.currentLoad}, {signal});
      checkAlive();
    }
    try {
      await ctx.jobs.ask("assembly.child", {keys, ...payload, load: ctx.currentLoad}, {signal});
    } catch (error) {
      if (error?.code !== "not-loaded") throw error;
      checkAlive();
      ctx.currentLoad = G.WaffleUUID.next();
      await ctx.jobs.ask("assembly.begin", {load: ctx.currentLoad}, {signal});
      checkAlive();
      await ctx.jobs.ask("assembly.child", {keys, ...payload, load: ctx.currentLoad}, {signal});
    }
    checkAlive();
  }

  async function offerProject(ctx, choice, {revision = "working", signal} = {}) {
    const isCurrent = G.WaffleProjectSession.capture(ctx.host, {object: false}), checkAlive = makeGuard(ctx, isCurrent, signal);
    checkAlive();
    const native = G.WaffleHost, selfId = ctx.host.project()?.id;
    const sendOffer = async (got, pathHint) => {
      if (got.project.id === selfId) throw Error("A product cannot contain itself.");
      const key = "offer:" + got.project.id + "@" + G.WaffleUUID.next();
      await sendChildToWorker(ctx, [key], got.payload, checkAlive, signal);
      return {key, project: {id: got.project.id, name: got.project.name, path: pathHint}};
    };
    if (choice?.choose) {
      if (!native?.chooseProjectFolder) throw Error("Choosing a folder is only available in the desktop app.");
      const folder = await native.chooseProjectFolder({mode: "open", readOnly: true});
      if (!folder) return null;
      try {
        checkAlive();
        const hint = hintFromFolder(ctx.host, folder);
        const got = await safeReadFolderChild(native, folder, {project: {id: null, name: "", path: hint}, revision}, {checkAlive, expectedId: null});
        if (!got.payload) throw Error(got.mismatch?.text || "The chosen folder could not be read.");
        if (folder.locator || folder.path) {
          rememberLocated(got.project.id, {locator: folder.locator, path: folder.path || "", manifest: folder.manifest, draftScope: folder.draftScope});
        }
        return await sendOffer(got, hint);
      } finally {
        await closeGrant(native, folder);
      }
    }
    const target = choice?.project;
    if (!target) return null;
    const got = await findAndReadChild(ctx.host, {project: {id: target.id, name: target.name || "", path: target.path || ""}, revision}, {compare: false, release: false, checkAlive});
    if (!got.payload) throw Error(got.text || (got.reason ? G.WaffleAssemblyTree.refusal(target.name || "The project", {reason: got.reason}) : "The project could not be read."));
    return sendOffer(got, target.path || "");
  }

  async function locateSource(ctx, source, {signal} = {}) {
    const isCurrent = G.WaffleProjectSession.capture(ctx.host, {object: false}), checkAlive = makeGuard(ctx, isCurrent, signal);
    checkAlive();
    const native = G.WaffleHost;
    if (!native?.chooseProjectFolder) throw Error("Choosing a folder is only available in the desktop app.");
    const row = typeof source === "string" ? G.WaffleAssembly.read(ctx.host.project()).sources.get(source) : source;
    const projectId = row?.project?.id ?? row?.projectId;
    if (!projectId) throw Error("Choose a board source to locate.");
    const folder = await native.chooseProjectFolder({mode: "open", readOnly: true});
    if (!folder) return null;
    try {
      checkAlive();
      const LD = await linksDesktop();
      checkAlive();
      if (!await LD.matchesFolder(native, folder, projectId)) throw Error("The chosen folder is not " + (row.name || projectId) + ".");
      checkAlive();
      const hint = hintFromFolder(ctx.host, folder);
      rememberLocated(projectId, {locator: folder.locator, path: folder.path || "", manifest: folder.manifest, draftScope: folder.draftScope});
      if (ctx.currentLoad && row?.revision !== undefined) {
        const got = await safeReadFolderChild(native, folder, {project: {id: projectId, name: row.name || "", path: hint}, revision: row.revision}, {compare: ctx.lastCompare, release: ctx.lastRelease, checkAlive});
        if (got.payload) {
          const key = row.key || G.WaffleAssemblyTree.keyOf({project: {id: projectId, path: row.project?.path ?? hint}, revision: row.revision});
          await sendChildToWorker(ctx, [key], got.payload, checkAlive, signal);
          ctx.loaded.set(key, {
            version: got.version,
            locator: {kind: "located", ...(folder.locator && {token: folder.locator}), ...(folder.path && {path: folder.path}), projectId},
            project: got.project,
            compared: ctx.lastCompare,
            release: ctx.lastRelease,
            hasImports: !!got.hasImports,
            dirty: false
          });
        }
      }
      return hint;
    } finally {
      await closeGrant(native, folder);
    }
  }

  async function showSource(host, source, {document, object} = {}) {
    const isCurrent = G.WaffleProjectSession.capture(host, {object: false});
    const row = typeof source === "string" ? G.WaffleAssembly.read(host.project()).sources.get(source) : source;
    const projectId = row?.project?.id ?? row?.projectId;
    if (!projectId) return {status: "missing-project"};
    const LD = await linksDesktop();
    if (!isCurrent()) return {status: "cancelled"};
    const already = openSessionsFor(host, projectId)[0];
    if (already) {
      if (host.activateProject && !await host.activateProject(already)) return {status: "cancelled"};
    } else {
      const native = G.WaffleHost;
      if (!native) return {status: "missing-project", projectId};
      let candidate = null;
      const fromRecent = await LD.searchRecentById(native, projectId, async c => ({candidate: c, keep: true}));
      if (fromRecent?.candidate) candidate = fromRecent.candidate;
      else if (native.openRecent) {
        for (const entry of getLocated(projectId)) {
          if (!entry.path) continue;
          let opened;
          try { [opened] = await native.openRecent({path: entry.path}) || []; }
          catch { continue; } // silent: probe
          let matched = false;
          try {
            if (opened?.folderProject) matched = await LD.matchesFolder(native, opened.folderProject, projectId);
          } catch { /* silent: probe */ matched = false; }
          if (matched) { candidate = opened; break; }
          await closeGrant(native, opened?.folderProject);
        }
      }
      if (!candidate && native.chooseProjectFolder) {
        const folder = await native.chooseProjectFolder({mode: "open"});
        if (!folder) return {status: "cancelled"};
        let matched = false;
        try { matched = await LD.matchesFolder(native, folder, projectId); }
        finally { if (!matched) await closeGrant(native, folder); }
        if (!matched) return {status: "project-mismatch", projectId};
        candidate = {name: folder.manifest, folderProject: folder};
      }
      if (!candidate) return {status: "missing-project", projectId};
      let handedOff = false;
      try {
        if (!isCurrent()) return {status: "cancelled"};
        if (!await host.openFiles([candidate], {expectedProjectId: projectId})) return {status: "cancelled"};
        handedOff = true;
      } finally {
        if (!handedOff) await closeGrant(native, candidate.folderProject);
      }
    }
    if (host.project()?.id !== projectId) return {status: "project-mismatch", projectId};
    if (document || object) {
      const problem = await LD.reveal({projectId, documentId: document, objectId: object, kind: "object"}, host);
      if (problem) return problem;
    }
    return {status: "ready"};
  }

  function open(host) {
    const ctx = {
      host, jobs: session(), loaded: new Map(), modelHydrations: new Map(),
      loadChain: Promise.resolve(), recoveringModels: false,
      currentLoad: null, lastProduct: null, lastCompare: false, lastRelease: false,
      loadSessionCheck: null, productManifestHash: null, closed: false
    };
    return Object.freeze({
      load: (product, opts) => loadChildren(ctx, product, opts),
      ask: (work, input, opts) => askWorker(ctx, work, input, opts),
      current: () => checkCurrent(ctx),
      projects: () => listProjects(host),
      offer: (choice, opts) => offerProject(ctx, choice, opts),
      locate: (source, opts) => locateSource(ctx, source, opts),
      models: (product, opts) => loadModels(ctx, product, opts),
      show: (source, opts) => showSource(host, source, opts),
      get closed() { return ctx.closed; },
      close() { ctx.closed = true; ctx.loaded.clear(); ctx.modelHydrations.clear(); ctx.jobs.close(); }
    });
  }

  return Object.freeze({open});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblySource;
