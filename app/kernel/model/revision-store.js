"use strict";

if (!globalThis.WaffleSHA256 && typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
// Board revisions: named, frozen snapshots of the design (A, B, C… with date, notes and status)
// stored content-addressed inside the project. The read-only lock on a released revision is WaffleRevisionRecord's.
// DOM-free: the editor (revisions-ui.js), the MCP run_command commands and tests use it.
//
// Data (all optional; format 1.2, app/compat.js; validated by model.js through validate()):
//   project.revision      = {id?, letter, status: "draft"|"released"|"obsolete", date?, notes?, from?}
//                           the revision the working design is (the open draft). output-jobs.js and release.js
//                           already read project.revision.letter for {rev} and package names;
//                           title blocks read =Revision, =RevisionStatus, =RevisionDate, =RevisionNotes.
//   project.revisions     = [{id, letter, status: "released"|"obsolete"|"draft", date, notes?, from?, root, assets,
//                             released (ISO time), stored: {chunks, bytes}, checks?, overrides?, outputs?, release?}]
//                           assets: the binary members (assets, 3D models) its files reference, [{sha256, mediaType, byteLength}]
//                           a "draft" entry is a parked draft: its root is its design as it was last parked. The open
//                           draft is project.revision and has no entry; opening a parked draft takes its entry out.
//   project.revisionAssets = {"<path>": {mediaType, data: base64}}   bytes a snapshot names that the design held only in memory (an image
//                           or a 3D model not saved yet, a model as its STEP text): the next save writes them. Window state,
//                           outside the undo journal.
//   project.revisionStore = {"<hash>": "<chunk text>"}   content-addressed chunks, shared by every revision. A folder
//                           project loads it on demand (folder-project.js revisionStore): until then it is absent,
//                           and reading or freezing a revision says so (NOT_LOADED). Saved as chunk packs
//                           (format-2-model.js), what packPlan says a save writes. Chunks are immutable and named by
//                           their content, so the store only grows in a session: the undo journal leaves it out
//                           (journal.js UNTRACKED) and an undo leaves the chunks it no longer needs, which no save writes.
//
// Storage. A snapshot is the set of native files the folder writer produces for the design (format-2-model.js
// revisionFiles): a manifest with the design's own rows and every member file; assets, 3D models and blobs are named by
// digest, not copied. Each file is cut into content-defined runs of lines and each run is a chunk stored once under the
// first 128 bits of its SHA-256, so Rev B costs the runs it changed since A. Reading a revision checks every chunk
// against its hash and reads the files with the normal native reader, as a project of their own format version (the
// registered native upgrades raise an older one): a damaged store is reported, never shown as the design.
//
//   working(p) / list(p) / find(p, ref) / nextLetter(p)
//   start(p, {letter, notes})            begin revision tracking: Rev A (or letter) as a draft
//   freeze(p, {date, notes, checks, overrides, outputs, release, saved}) -> entry   release the working draft
//                                        (saved: Map(document id -> {bytes, refs}), the saved files of unchanged documents)
//   newFrom(p, ref?, {letter, notes, saved}) -> working   a new draft, from the working design or from a revision's
//                                        snapshot; an open draft is parked first (it keeps its label and its edits)
//   switchTo(p, ref, {saved}) -> working   park the open draft and open a parked one (the project keeps its own id and name)
//   remove(p, ref) / relabel(p, ref, letter)   delete a parked draft / change a draft's label ("working": the open one)
//   freezeEntry(p, ref, opts) -> entry   release a parked draft where it is (MCP release_revision {revision})
//   setStatus(p, ref, "released"|"obsolete") / setNotes(p, notes)   (notes: the working draft only)
//   encode(snapshot, have) -> {root, chunks: Map}   decode(store, root) -> {manifestPath, files, refs}
//   fields(p) -> {Revision, RevisionStatus, RevisionDate, RevisionNotes}
//   validate(p) / gc(p) / packPlan(p, packs) / storeStats(p)
globalThis.WaffleRevisionStore = (() => {
  const G = globalThis;
  const {LIMIT, STATUS, working, workingCopies, carryDraft, list, find, isDraft, isOpen, locked, releasedIds, newReleases, statusLabel, normalizeLetter, fromLabel, fields, checkDraftId, validate} = G.WaffleRevisionRecord;
  // ASME Y14.35 revision letters: I, O, Q, S, X and Z are skipped (they read as digits).
  const ALPHABET = "ABCDEFGHJKLMNPRTUVWY";
  // Project fields that are history or session state, not design: never in a snapshot, kept as
  // they are when an older revision's design is restored.
  const META = new Set([...G.WaffleRevisionRecord.history, "releases", "releaseDescriptors", "activeVariant", "review", "atriumCompat", "ui", "view", "history", "variantApplied"]);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  // A refusal (an invalid label, an unavailable revision, a limit): the user's to act on, never a crash, so it is quiet
  // (editor.js reports an error thrown inside an edit as a failure unless it is quiet).
  const fail = m => { throw Object.assign(Error(m), {quiet: true}); };
  const clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const today = d => (d instanceof Date ? d : d ? new Date(d) : new Date()).toISOString().slice(0, 10);
  const newId = () => G.Waffle?.id?.() || "rev-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // ------------------------------------------------------------ hashing
  const sha256 = text => G.WaffleSHA256.text(text);
  const chunkHash = text => sha256(text).slice(0, 32);
  // Canonical JSON: sorted keys, undefined dropped, as the saved file orders them.
  function canon(v) {
    if (v === null || typeof v !== "object") return v === undefined || typeof v === "function" ? "null" : JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
    const keys = Object.keys(v).filter(k => v[k] !== undefined && typeof v[k] !== "function").sort();
    return "{" + keys.map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  }
  // A content-defined cut: FNV-1a, cheap enough to run over every line.
  function fnv(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return h >>> 0;
  }

  // ------------------------------------------------------------ snapshot chunks
  // Chunk texts, one line each in a pack:
  //   "r" + a run of a file's lines joined by U+001E (no native line holds a raw control character): at most 64 lines
  //       or 16 KB, and a run ends after a line whose FNV-1a hash has its low four bits set, so an edit moves only the
  //       cuts near it;
  //   "p" + a piece of a line longer than 1 Mi characters: the pieces in a file's list, and the first line of the run
  //       after them, are one line;
  //   "f" + {"n": the file ends with a line break, "p": its path, "r": [run or piece…]};
  //   "s" + {"a": [asset refs], "f": [file…], "m": the manifest's path}: the snapshot, a revision's root.
  const RUN_LINES = 64, RUN_BYTES = 16384, SEP = "\u001e", PIECE = 1 << 20;
  const utf8 = new TextEncoder(), text8 = new TextDecoder("utf-8", {fatal: true});
  // Text is measured and cut in UTF-16 code units, never between the two halves of a surrogate pair (a character
  // outside the Basic Multilingual Plane): a lone half has no UTF-8 form and would be written as U+FFFD.
  const cutAt = (s, n) => s.length <= n ? s.length : n - (s.charCodeAt(n - 1) >= 0xd800 && s.charCodeAt(n - 1) <= 0xdbff ? 1 : 0);
  const cut = (s, n) => s.slice(0, cutAt(s, n));
  const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  // File bytes -> their file chunk: bytes kept from a park or a save are cut once.
  const fileChunks = new WeakMap();
  function encode(snap, have) {
    const chunks = new Map();
    const put = text => {
      if (text.isWellFormed?.() === false) fail("A part of this design is not valid text and can't be stored as a revision.");
      const h = chunkHash(text); if (!chunks.has(h) && !own(have, h)) chunks.set(h, text); return h;
    };
    const files = snap.files.map(({path, bytes}) => {
      const known = fileChunks.get(bytes);
      if (known?.path === path && (own(have, known.hash) || chunks.has(known.hash))) return known.hash;
      const text = text8.decode(bytes), ends = text.endsWith("\n"), lines = (ends ? text.slice(0, -1) : text).split("\n");
      const runs = [];
      let run = [], size = 0;
      const flush = () => { if (run.length) runs.push(put("r" + run.join(SEP))); run = []; size = 0; };
      for (let line of lines) {
        if (line.includes(SEP)) fail("A native line holds a raw control character: " + path + " can't be stored.");
        // A line longer than a piece is stored as pieces ("p" chunks, joined to the line after them), so no size a
        // saveable file reaches makes a chunk too large to store or pack.
        if (line.length > PIECE) {
          flush();
          while (line.length > PIECE) { const n = cutAt(line, PIECE); runs.push(put("p" + line.slice(0, n))); line = line.slice(n); }
        }
        run.push(line); size += line.length;
        if (run.length >= RUN_LINES || size >= RUN_BYTES || (fnv(line) & 15) === 15) flush();
      }
      flush();
      const hash = put("f" + canon({n: ends, p: path, r: runs}));
      fileChunks.set(bytes, {path, hash});
      return hash;
    });
    return {root: put("s" + canon({a: snap.refs || [], f: files, m: snap.manifestPath})), chunks};
  }
  // A list and a full read must use the same unambiguous manifest.
  function checkManifest(seen) {
    if (seen) fail("The revision has a duplicate project manifest.");
  }
  function decode(store, root, {verify = true} = {}) {
    const get = h => {
      const t = str(h) && own(store, h) ? store[h] : null;
      if (!str(t)) fail("The revision store is missing a chunk (" + String(h).slice(0, 12) + "). This revision can't be read.");
      if (verify && chunkHash(t) !== h) fail("The revision store is damaged (chunk " + h.slice(0, 12) + " does not match its hash). This revision can't be read.");
      return t;
    };
    const text = (h, tag) => { const t = get(h); if (t[0] !== tag) fail("The revision store is damaged (unexpected chunk " + h.slice(0, 12) + ")."); return t.slice(1); };
    const read = (h, tag) => JSON.parse(text(h, tag));
    const snap = read(root, "s"), files = new Map();
    for (const h of snap.f) {
      const file = read(h, "f"), lines = [];
      if (file.p === snap.m) checkManifest(files.has(file.p));
      let pending = "";
      for (const r of file.r) {
        const t = get(r);
        if (t[0] === "p") { pending += t.slice(1); continue; }
        if (t[0] !== "r") fail("The revision store is damaged (unexpected chunk " + r.slice(0, 12) + ").");
        const run = t.slice(1).split(SEP);
        run[0] = pending + run[0]; pending = "";
        for (const line of run) lines.push(line);
      }
      if (pending) fail("The revision store is damaged (a line's last piece is missing).");
      files.set(file.p, utf8.encode(lines.join("\n") + (file.n ? "\n" : "")));
    }
    return {manifestPath: snap.m, files, refs: snap.a || []};
  }
  // Every chunk reachable from a root (gc, size accounting). strict: a missing chunk is an error, not skipped.
  function reach(store, root, into = new Set(), strict = false) {
    const stack = [root];
    while (stack.length) {
      const h = stack.pop();
      if (into.has(h)) continue;
      if (!str(store?.[h])) { if (strict) fail("The revision store is missing a chunk (" + String(h).slice(0, 12) + "). The frozen revisions can't be saved."); continue; }
      into.add(h);
      const t = store[h], tag = t[0];
      if (tag === "s") stack.push(...JSON.parse(t.slice(1)).f);
      else if (tag === "f") stack.push(...JSON.parse(t.slice(1)).r);
    }
    return into;
  }

  // ------------------------------------------------------------ writing and reading snapshots
  const model = () => G.WaffleFormat2Model || fail("Board revisions need the native project format (format-2-model.js).");
  // A document's fingerprint: the digest of its JSON as the editor holds it. The same fingerprint, the same document, so
  // the bytes written for it last time are its bytes now (a fifth of the time the writer takes for a large board).
  const fingerprint = doc => sha256(JSON.stringify(doc));
  // document -> Map(fingerprint -> {bytes, refs}): the last few states this window wrote or read for it, so switching
  // between drafts and back writes nothing again.
  const written = new WeakMap();
  function remember(doc, key, entry) {
    let m = written.get(doc);
    if (!m) written.set(doc, m = new Map());
    m.delete(key); m.set(key, entry);
    while (m.size > 4) m.delete(m.keys().next().value);
  }
  // Clones and renamed folders keep the manifest ID. Older editor projects can lack an ID before first save.
  const ownerError = (expected, actual) => expected && expected !== actual ? "The frozen copy belongs to a different project." : null;
  // A design's files as a save would leave them, given by the folder session (folder-project.js designFiles) or by the
  // MCP planner (headless.js designFiles), as a snapshot: the manifest as a snapshot holds it, with the
  // revision record it is frozen or parked as, and the assets its files name.
  function fromFiles(given, record, projectId) {
    const M = model(), F = G.WaffleFormat2, refs = new Map(), files = [];
    let manifestId;
    for (const {path, bytes} of given.files) {
      let file = null, out = bytes;
      // A member of a kind this build does not know is carried as it is (the closure does not follow its references either).
      try { file = M.parse(bytes, path === given.manifestPath ? {kind: "project"} : {}); }
      catch (error) { if (path === given.manifestPath || error?.code !== "invalid-format" && !/Unknown native file kind/.test(error?.message)) throw error; files.push({path, bytes}); continue; }
      if (path === given.manifestPath) {
        checkManifest(manifestId);
        manifestId = file.header.id;
        file = M.designManifest(file);
        if (record) file = M.withRevisionRecord(file, record);
        out = F.serialize(file);
      }
      for (const r of M.dependencies(file)) if (r.kind === "asset" || r.kind === "model") refs.set(r.sha256 + " " + r.mediaType, {byteLength: r.byteLength, mediaType: r.mediaType, sha256: r.sha256});
      files.push({path, bytes: out});
    }
    if (!manifestId) fail("The revision is missing its project manifest.");
    const error = ownerError(projectId, manifestId);
    if (error) fail(error);
    const named = [...refs.values()].sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : a.mediaType < b.mediaType ? -1 : 1);
    return {manifestPath: given.manifestPath, files, refs: named, payloads: given.payloads, owners: []};
  }
  // The snapshot of a design (format-2-model.js revisionFiles). A document unchanged since this window last wrote it, or
  // since it was saved (saved: Map(document id -> {bytes, refs}), the folder session's own bytes of the documents with
  // no unsaved edit), is not written again.
  function snapshot(p, design, saved, files) {
    if (files) return fromFiles(files, design.revision, p.id || design.id);
    const reuse = doc => {
      const key = fingerprint(doc), hit = written.get(doc)?.get(key);
      if (hit) return hit;
      const kept = saved?.get?.(doc.id);
      if (kept) remember(doc, key, kept);
      return kept || null;
    };
    const snap = model().revisionFiles(design, {reuse});
    for (const {doc, bytes, refs} of snap.owners) remember(doc, fingerprint(doc), {bytes, refs});
    return snap;
  }
  // Add a design's snapshot to the store (chunks are immutable and named by content: the store only grows; the undo
  // journal leaves it out, journal.js UNTRACKED). Returns its root, what it added and the assets it names.
  const store = (p, design, opts) => keep(p, packDesign(p, design, opts));
  const storeSnapshot = (p, snap) => keep(p, pack(p, snap));
  // What an edit adds to the stored chunks and assets, taken back: called before the edit, markChunks(p) returns the
  // function that, after the edit is refused, leaves each field with exactly the keys it had (and removes it again when
  // the project had none), whether the edit replaced the field or added to it in place. Only a proposal's commit pays
  // for the key lists (WaffleRevisionRecord.commit); the undo journal leaves these fields out.
  function markChunks(p) {
    const before = ["revisionStore", "revisionAssets"].map(k => [k, own(p, k), p[k], plain(p[k]) ? new Set(Object.keys(p[k])) : null]);
    return () => {
      for (const [k, had, value, keys] of before) {
        if (!had) { delete p[k]; continue; }
        p[k] = value;
        if (keys) for (const h of Object.keys(value)) if (!keys.has(h)) delete value[h];
      }
    };
  }
  // A design's snapshot, packed. An older project gets its identity with the edit that keeps it (keep), so a failed
  // freeze or park leaves it untouched.
  function packDesign(p, design, {saved, files} = {}) {
    if (!p.id) design.id = newId();
    return {id: design.id, ...pack(p, snapshot(p, design, saved, files))};
  }
  // A snapshot cut into the chunks that the project does not have yet, as plain data. Changes nothing.
  function pack(p, snap) {
    if (!p.id && list(p).length) fail("The project ID is missing. Restore the original project before adding to its revision history.");
    const enc = encode(snap, p.revisionStore);
    // What the save of this revision will need is checked before anything changes (a refused release changes nothing).
    for (const t of enc.chunks.values()) if (t.length > LIMIT.chunk) fail("A part of this design is too large to store as a revision.");
    // (Base64, so the project stays plain JSON.)
    return {root: enc.root, chunks: enc.chunks, refs: snap.refs, assets: (snap.payloads || []).map(x => [x.path, {mediaType: x.mediaType, data: G.WaffleBase64.encode(x.bytes)}])};
  }
  function keep(p, {id, root, chunks, refs, assets}) {
    if (!plain(p.revisionStore)) p.revisionStore = {};
    let bytes = 0;
    for (const [h, t] of chunks) { p.revisionStore[h] = t; bytes += t.length; }
    if (assets.length) { if (!plain(p.revisionAssets)) p.revisionAssets = {}; for (const [path, x] of assets) p.revisionAssets[path] = x; }
    if (id) p.id ||= id;
    return {root, stored: {chunks: chunks.size, bytes}, assets: refs};
  }
  // The first revision frozen or parked since `before` that names bytes only this window holds (revisionAssets), if any.
  function unsavedCopy(before, after) {
    const saved = new Set(list(before).map(r => r.root));
    const waiting = new Set(Object.keys(after.revisionAssets || {}).filter(path => !own(before.revisionAssets || {}, path)));
    return waiting.size ? list(after).find(r => !saved.has(r.root) && model().revisionAssetPaths([r]).some(path => waiting.has(path))) : undefined;
  }
  // Whether this build can read a stored snapshot: null, or the reason it can't (a newer format, damage). Reads only the
  // manifest's first line, so a list can say so before anyone opens the revision.
  function snapshotReadable(store, root, projectId) {
    try {
      const get = h => own(store, h) && str(store[h]) ? store[h] : fail("missing");
      const snap = JSON.parse(get(root).slice(1));
      let file;
      for (const h of snap.f) {
        const member = JSON.parse(get(h).slice(1));
        if (member.p === snap.m) { checkManifest(file); file = member; }
      }
      if (!file) return "its frozen copy is damaged.";
      let head = "";
      for (const h of file.r) { const t = get(h); if (t[0] === "p") { head += t.slice(1); continue; } head += t.slice(1).split(SEP)[0]; break; }
      const newer = () => "it was saved by a newer Waffle (format " + String(JSON.parse(head)?.formatVersion) + ").";
      let probe;
      try { probe = model().parse(utf8.encode(head + "\n"), {kind: "project"}); }
      catch (error) { if (/^unsupported-/.test(error?.code || "")) return newer(); throw error; }
      return probe.readOnly ? newer() : ownerError(projectId, probe.header.id);
    } catch { /* silent: probe (the answer is the reason) */ return "its frozen copy is damaged or incomplete."; }
  }
  // Walk shared file chunks only once. A failed walk may have visited just
  // part of a branch, so the next revision must verify that branch anew.
  function backedRevisions(store) {
    const checked = new Set();
    return entry => {
      try { reach(store, entry.root, checked, true); return true; }
      catch { /* silent: probe (only this revision is unavailable) */ checked.clear(); return false; }
    };
  }
  // Hosts report failed reads by path or digest. Resolve them once per
  // revision so desktop and automation agree even when several files are gone.
  // again: a second read of the same packs. A lost asset then takes away no revision this window had until now.
  function checkSnapshots(project, store, {packsOf, failed, missingAssets, again}) {
    const backed = backedRevisions(store), was = unavailable(project), away = was.filter(x => !x.id);
    const restore = " Restore the project's assets folder from Git or a backup; the other revisions work as usual.";
    for (const entry of project.revisions || []) {
      // (Its chunks can be here all the same: made in this window, or shared.)
      const whole = backed(entry), pack = !whole && failed?.size && packsOf[entry.id]?.find(ref => failed.has(ref.sha256));
      const gone = missingAssets?.size && (!again || was.some(x => x.id === entry.id)) && model().revisionAssetPaths([entry]).find(path => missingAssets.has(path));
      let reason;
      if (pack) reason = "its frozen copy (assets/" + pack.sha256.slice(0, 12) + "…) is " + failed.get(pack.sha256) + "." + restore;
      else if (gone) reason = "an asset it names (" + gone.slice(0, 19) + "…) is missing." + restore;
      else if (!whole) reason = "its frozen copy is incomplete: a part of it is in no pack the folder holds." + restore;
      else reason = snapshotReadable(store, entry.root, project.id);
      if (reason) away.push({id: entry.id, letter: entry.letter, reason, ...(!whole ? {lacks: "chunks"} : gone && {lacks: gone})});
    }
    if (away.length) project.revisionsUnavailable = away;
    else delete project.revisionsUnavailable;
  }
  // A stored snapshot read back as the editor model, with the native reader.
  function readSnapshot(store, root, projectId, expected) {
    return readDesign(decode(store, root), projectId, expected, {releasing:plain(expected) && !isDraft(expected)});
  }
  function readDesign(snap, projectId, expected, {owners, releasing = false, startFrom} = {}) {
    const M = model();
    const onMember = owners && ((ref, file) => owners.set(ref.id, {bytes: snap.files.get(ref.path),
      refs: M.dependencies(file).filter(r => r.kind === "asset" || r.kind === "model").map(({sha256, mediaType, byteLength, kind}) => ({sha256, mediaType, byteLength, kind}))}));
    const design = M.projectOfFiles(snap.files, snap.manifestPath, {onMember});
    const error = ownerError(projectId, design.id);
    if (error) fail(error);
    const record = working(design), entry = plain(expected) ? expected : null, letter = entry ? entry.letter : expected;
    if (isDraft(entry) && !isDraft(record)) fail("Rev " + letter + " does not point to a parked draft.");
    if (entry && !isDraft(entry) && !["released", "obsolete"].includes(record?.status))
      fail("Rev " + letter + "'s frozen copy is not released.");
    if (letter && record) {
      // The entry's label may change while parked. Older snapshots have no stable ID, so require their original label.
      const renamed = normalizeLetter(record.letter) !== normalizeLetter(letter);
      if (record.id && entry ? record.id !== entry.id : renamed) {
        // Earlier two-window saves could assign a fresh ID without updating the copied manifest. An old release
        // can seed a draft for review, but cannot stand in for the release in a selection, comparison or proposal.
        const copy = record.id && record.id === entry?.fromId && record.letter === entry.from;
        const recover = copy && startFrom && entry.released && entry.date === record.date && entry.notes === record.notes &&
          !list(startFrom).some(r => r.id !== entry.id && r.root === entry.root);
        if (!copy || !isDraft(entry) && !recover)
          fail("Rev " + letter + " points to the frozen copy of Rev " + record.letter + "." +
            (copy ? " Try Start from in Board revisions to review it as a new draft." : ""));
        if (releasing) fail("Open Rev " + letter + " and review the copied draft before releasing it.");
      }
      if (isDraft(entry)) design.revision = revisionRecord(entry);
      else if (releasing && entry) checkReleaseRecord(entry, record);
      else if (renamed) design.revision = {...record, letter};
    }
    return design;
  }
  // A restored design's documents are their snapshot's files: remembered, so parking them again writes nothing.
  function restored(p, owners) {
    for (const doc of p.documents || []) { const owner = owners.get(doc.id); if (owner) remember(doc, fingerprint(doc), owner); }
  }

  // ------------------------------------------------------------ the model
  // A folder project reads its frozen revisions' chunks when a revision is first read or frozen (folder-project.js).
  const NOT_LOADED = "The frozen revisions are not loaded yet. Open Board revisions, or try again.";
  const loaded = p => list(p).length && !plain(p?.revisionStore) ? fail(NOT_LOADED) : p;
  // (The working record's label mark is the project's bookkeeping, not part of a design: no snapshot holds it.)
  const designPart = p => {
    const out = {};
    for (const k of Object.keys(p || {})) if (!META.has(k) && p[k] !== undefined) out[k] = p[k];
    if (plain(out.revision) && out.revision.issued !== undefined) { const {issued, ...record} = out.revision; void issued; out.revision = record; }
    return out;
  };
  function letterIndex(l) {
    if (!/^[A-Z]{1,3}$/.test(l)) return -1;
    let n = 0;
    for (const c of l) { const i = ALPHABET.indexOf(c); if (i < 0) return -1; n = n * ALPHABET.length + i + 1; }
    return n - 1;
  }
  function letterAt(i) {
    let s = "", n = i + 1;
    while (n > 0) { const r = (n - 1) % ALPHABET.length; s = ALPHABET[r] + s; n = Math.floor((n - 1) / ALPHABET.length); }
    return s;
  }
  // Every label the project holds: its revisions, the working one and the releases an older Waffle saved with their
  // own frozen copy (project.releaseDescriptors, format-2-model.js), which this build reads as letters only.
  // own (optional): the ID of the revision that asks, which may itself be one this window cannot read.
  const reserved = (p, own) => [...(Array.isArray(p?.releaseDescriptors) ? p.releaseDescriptors : []), ...unavailable(p).filter(x => !own || x.id !== own)].map(r => r?.letter).filter(str);
  // issued: the working record's high-water mark, the highest label a draft has been given in this project, so a
  // deleted draft's label is not handed out again (a user may still type it).
  const labels = p => [...list(p).map(r => r.letter), working(p)?.letter, working(p)?.issued, ...reserved(p)]
    .filter(str).map(normalizeLetter).filter(Boolean);
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"});
  const validLabel = l => l.length <= LIMIT.letter && /^[A-Z0-9][A-Z0-9.\-]*$/.test(l);
  // The next label: the letter after the highest letter (A, B … Y, AA); without letters, the highest number plus one (1, 2, 3
  // → 4, in any order); without either, the last number of the highest label in a pattern such as 1.1 or A-1 plus one
  // (1.2 → 1.3, A-1 → A-2, A.9 → A.10). Letters win over the other two, as they always have.
  function nextLetter(p) {
    const all = labels(p), have = new Set(all);
    const max = Math.max(-1, ...all.map(letterIndex));
    if (max < 0) {
      const numbers = all.filter(l => /^\d+$/.test(l)).map(Number);
      const top = numbers.length ? String(Math.max(...numbers)) : all.filter(l => /\d$/.test(l)).sort(natural).at(-1);
      if (top) {
        const [, head, n] = /^(.*?)(\d+)$/.exec(top);
        for (let k = +n + 1; validLabel(head + k); k++) if (!have.has(head + k)) return head + k;
      }
    }
    // A full numeric series (99999999 or REV-9999) continues with free letters.
    let i = max + 1;
    while (have.has(letterAt(i))) i++;
    return letterAt(i);
  }
  function higher(a, b) {
    if (!str(a) || !a) return b;
    if (!str(b) || !b) return a;
    const x = letterIndex(a.toUpperCase()), y = letterIndex(b.toUpperCase());
    if (x >= 0 || y >= 0) return x >= y ? a : b;
    return natural(a, b) >= 0 ? a : b;
  }
  // A new working record, with the label mark carried over and raised.
  // (Kept only while it is above the working label, which otherwise marks the series itself.)
  const issuedWith = (p, letter) => {
    const top = higher(higher(working(p)?.issued, working(p)?.letter), letter);
    return top && top.toUpperCase() !== String(letter).toUpperCase() ? {issued: top} : {};
  };
  function checkLetter(p, letter, except) {
    const l = normalizeLetter(letter);
    if (l.length > LIMIT.letter && !l.includes(" ")) fail("Rev " + l + " is longer than " + LIMIT.letter + " characters. Choose a shorter label.");
    if (!validLabel(l)) fail("A revision is a short label such as A, B or 2 (letters, digits, '.' or '-').");
    const w = working(p);
    const taken = list(p).some(r => normalizeLetter(r.letter) === l && r !== except) ||
      except !== "working" && !!w && !w.legacy && normalizeLetter(w.letter) === l ||
      reserved(p, except === "working" ? w?.id : except?.id).some(letter => normalizeLetter(letter) === l);
    if (taken) fail("Rev " + l + " already exists. Revisions are never reused; choose the next one (" + nextLetter(p) + ").");
    return l;
  }

  // ------------------------------------------------------------ editing (in place; callers wrap in one undo step)
  function draftRecord(letter, date, mark, notes, origin) {
    const record = {id: newId(), letter, status: "draft", date, ...mark};
    if (origin) { record.from = origin.letter; if (origin.id) record.fromId = origin.id; }
    if (clean(notes)) record.notes = cut(String(notes), LIMIT.notes);
    return record;
  }
  function start(p, {letter, notes, date} = {}) {
    if (working(p) && !working(p).legacy) fail("Revision tracking has started already: this is Rev " + working(p).letter + ".");
    const l = checkLetter(p, letter || (working(p)?.legacy ? working(p).letter : null) || nextLetter(p), "working");
    p.revision = carryDraft(p, draftRecord(l, today(date), issuedWith(p, l), notes));
    return p.revision;
  }
  function setNotes(p, notes) {
    const w = working(p);
    if (!w || w.legacy) fail("Start revision tracking first.");
    if (locked(p)) fail("Rev " + w.letter + " is " + statusLabel(w.status).toLowerCase() + ": its notes are frozen. Start the next revision to write new notes.");
    const text = cut(String(notes ?? ""), LIMIT.notes);
    if (text.trim()) p.revision.notes = text; else delete p.revision.notes;
    return p.revision;
  }
  // The frozen design of the working draft, as stored (without writing the store yet).
  function frozenDesign(p, date) {
    const w = working(p);
    return designPart({...p, revision: {...(w.legacy ? {letter: w.letter} : w), status: "released", date: today(date)}});
  }
  // Release the working draft: snapshot it, mark it released (read-only from now on). In two parts, for a caller that
  // prepares elsewhere: prepareFreeze changes nothing and gives plain data, applyFreeze is the edit.
  const freeze = (p, opts) => applyFreeze(p, prepareFreeze(p, opts));
  function prepareFreeze(p, opts = {}) {
    loaded(p);
    const draft = {...p, revision:plain(p.revision) ? {...p.revision} : p.revision};
    let w = working(draft);
    if (!w || w.legacy) w = start(draft, {letter: opts.letter || (w?.legacy ? w.letter : undefined), date: opts.date});
    if (w.status !== "draft") fail("Rev " + w.letter + " is already " + statusLabel(w.status).toLowerCase() + ". Start the next revision first.");
    checkLetter(p, w.letter, "working");
    // A writer stays inside what readers read (format-2.md, Limits).
    if (list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. Rev " + w.letter + " can't be released.");
    if (opts.notes != null) setNotes(draft, opts.notes);
    const date = today(opts.date);
    w.id ||= newId();
    checkDraftId(p, w);
    const design = frozenDesign(draft, date);
    const entry = released({id: w.id, letter: w.letter, date}, opts);
    const packed = packDesign(p, design, opts), revision = carryDraft(p, {...design.revision, ...(w.issued ? {issued:w.issued} : {})});
    return {entry, packed, revision, from: {...(w.from && {from: w.from}), ...(w.fromId && {fromId: w.fromId})}};
  }
  // passed: the checks and reasons that it was released with, when they were known only after it was prepared.
  function applyFreeze(p, {entry: ready, packed, revision, from}, passed) {
    const entry = passed ? released({...ready}, {...passed, time: ready.released}) : ready;
    Object.assign(entry, keep(p, packed), revision.notes && {notes: revision.notes}, from);
    p.revision = revision;
    if (!Array.isArray(p.revisions)) p.revisions = [];
    p.revisions.push(entry);
    return entry;
  }
  // A released entry's record: its status, time, checks, overrides, outputs and release.
  function released(entry, opts) {
    Object.assign(entry, {status: "released", released: new Date(opts.time || Date.now()).toISOString()});
    if (Array.isArray(opts.checks) && opts.checks.length) entry.checks = opts.checks.map(c => ({id: String(c.id), status: String(c.status), summary: cut(String(c.summary || ""), 300)}));
    if (Array.isArray(opts.overrides) && opts.overrides.length) entry.overrides = opts.overrides.map(o => ({check: String(o.check), reason: cut(String(o.reason), 500)}));
    if (str(opts.outputs)) entry.outputs = opts.outputs;
    if (str(opts.release)) entry.release = opts.release;
    return entry;
  }
  // Whether a released entry, as a file holds it, records its checks, with a reason for each that failed.
  const recordsChecks = ({checks, overrides}) => Array.isArray(checks) && checks.length > 0 && checks.every(c => str(c?.id) && str(c.status) &&
    (c.status !== "fail" || Array.isArray(overrides) && overrides.some(o => o?.check === c.id && str(o.reason) && o.reason.trim())));
  // The project's own fields a design from a revision leaves as they are: its history and session state (META), its
  // identity, format stamp and name, the releases an older Waffle saved, the revision record, which is set apart, and
  // what the editor holds beside the files (image bytes, import bookkeeping).
  const KEEP = new Set([...META, "id", "name", "format", "version", "formatVersion", "revision", "blobs", "source", "sourceDrillPlots"]);
  // Put a revision's design in place of the working one. Objects that did not change stay the same objects (documents,
  // library definitions and items by id), so the undo journal records what differs, not a second copy of the design.
  function adopt(p, design) {
    for (const k of Object.keys(p)) if (!KEEP.has(k) && !(k in design)) delete p[k];
    for (const k of Object.keys(design)) if (!KEEP.has(k)) p[k] = k === "documents" || k === "library" || k === "layoutBlocks" ? owners(p[k], design[k]) : same(p[k], design[k]) ? p[k] : design[k];
    if (p.activeVariant != null && !(p.variants || []).some(v => v?.id === p.activeVariant)) delete p.activeVariant;
  }
  // (The JSON text first: objects read by the same reader list their keys alike, and it is much cheaper than canon.)
  const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b) || canon(a) === canon(b);
  function owners(old, next) {
    if (!Array.isArray(old) || !Array.isArray(next)) return next;
    const byId = new Map(old.filter(o => plain(o) && str(o.id)).map(o => [o.id, o]));
    return next.map(n => {
      const o = plain(n) && byId.get(n.id);
      if (!o) return n;
      for (const k of Object.keys(o)) if (!(k in n)) delete o[k];
      for (const k of Object.keys(n)) if (k === "items" && Array.isArray(o.items) && Array.isArray(n.items)) o.items = items(o.items, n.items);
        else if (!same(o[k], n[k])) o[k] = n[k];
      return o;
    });
  }
  function items(old, next) {
    const byId = new Map(old.filter(i => plain(i) && str(i.id)).map(i => [i.id, i]));
    const out = next.map(n => { const o = plain(n) && byId.get(n.id); return o && same(o, n) ? o : n; });
    return out.length === old.length && out.every((x, i) => x === old[i]) ? old : out;
  }
  // Only an omitted reference unconditionally means live. A stored ID or letter can also be "working".
  function isWorkingRef(p, ref) {
    if (ref !== "working") return ref == null || isOpen(p, ref);
    if (find(p, ref)) fail('Revision "working" is ambiguous. Omit the reference for the working design or select the frozen revision explicitly.');
    return true;
  }
  // Park the open draft: its design becomes its entry's root (replaced each time it is parked). Nothing else changes.
  function park(p, opts = {}) {
    const w = working(p);
    if (!isDraft(w)) return null;
    loaded(p);
    const design = designPart(p);
    design.revision = {...design.revision, id:w.id || newId()};
    return addDraft(p, design, opts);
  }
  function addDraft(p, design, opts) {
    const rec = design.revision;
    checkDraftId(p, rec);
    if (list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. Rev " + rec.letter + " can't be parked.");
    const enc = store(p, design, opts);
    // A draft parked again may reuse chunks written earlier. Count those no other entry reads.
    const others = new Set();
    for (const r of list(p)) reach(p.revisionStore, r.root, others);
    const mine = [...reach(p.revisionStore, enc.root)].filter(h => !others.has(h));
    const entry = {...revisionRecord(rec), date:rec.date || today(), root:enc.root, assets:enc.assets,
      stored: {chunks:mine.length, bytes:mine.reduce((n, h) => n + p.revisionStore[h].length, 0)}};
    if (!Array.isArray(p.revisions)) p.revisions = [];
    p.revisions.push(entry);
    return entry;
  }
  const missing = (p, ref) => fail(isOpen(p, ref) ? "Rev " + working(p).letter + " is the open draft." : "There is no revision " + ref + ".");
  // Two designs alike: the same files byte for byte, the manifest's revision record aside (a design kept twice is
  // the same design under another record). given: {manifestPath, files: [{path, bytes}]}.
  function sameDesign(a, b) {
    const norm = given => {
      const out = new Map();
      for (const {path, bytes} of given.files) {
        if (path !== given.manifestPath) { out.set(path, text8.decode(bytes)); continue; }
        out.set("\0manifest", text8.decode(bytes).split("\n").filter(line => {
          if (!line) return true;
          const row = JSON.parse(line);
          return row.kind !== "projectSetting" || row.key !== "revision";
        }).join("\n"));
      }
      return out;
    };
    const x = norm(a), y = norm(b);
    return x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
  }
  const releaseMismatch = r => fail("Rev " + r.letter + " does not match its frozen copy. Apply the complete release or use Release revision.");
  // Only a later status flip can distinguish a release's title block from its frozen record.
  function checkReleaseRecord(entry, record) {
    if (!["released", "obsolete"].includes(record?.status) ||
        (entry.status !== record.status && !(entry.status === "obsolete" && record.status === "released")))
      fail("Rev " + entry.letter + "'s frozen copy is not released.");
    if (!same({...revisionRecord(entry), status:record.status}, revisionRecord(record))) releaseMismatch(entry);
  }
  // Validate both sides of a status change without loading old snapshot packs.
  // Legacy working records identify their history entry by letter alone.
  function checkWorkingRecord(project) {
    const w = working(project), copies = workingCopies(project, w);
    const entry = copies.length === 1 && copies[0];
    if (!entry || !same(revisionRecord({...w, id:w.id ?? entry.id}), revisionRecord(entry))) releaseMismatch(w);
    return entry;
  }
  // A partial proposal or an editor settlement can change the working design
  // even when its history and snapshot are internally consistent.
  function checkWorkingRelease(project, frozen) {
    const entry = checkWorkingRecord(project);
    frozen ??= readDesign(entrySnapshot(project, entry), project.id);
    checkReleaseRecord(entry, working(frozen));
    // The independently checked title blocks can differ by a later status change.
    if (!matchesDesign(project, frozen)) releaseMismatch(entry);
  }
  // Whether the working design is the one a revision holds (designOf), apart from the revision record.
  // Compares the editor projections first. A native folder can retain rows a first save cannot write.
  // Generated IDs, defaults and display-only image URLs can differ until both designs are saved. The order of the
  // project's settings is no part of a design, and generated IDs follow it, so both take one order here.
  function matchesDesign(project, frozen) {
    const [live, saved] = [project, frozen].map(p => {
      const {revision: _, ...design} = designPart(p);
      return Object.fromEntries(Object.keys(design).sort().map(key => [key, design[key]]));
    });
    if (same(live, saved)) return true;
    const files = model().revisionFiles;
    return sameDesign(files(live), files(saved));
  }
  // The released revisions of a project, the newest last.
  function releasedOf({revisions: all = []}) {
    const at = r => r.released || r.date || "";
    return all.filter(r => r.status === "released").sort((a, b) => at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : all.indexOf(a) - all.indexOf(b));
  }
  function entrySnapshot(p, r) {
    const away = unavailable(p).find(x => x.id === r.id);
    if (away) fail("Rev " + r.letter + " is unavailable: " + away.reason);
    return decode(loaded(p).revisionStore, r.root);
  }
  function nativeFiles(snap) {
    return {manifestPath: snap.manifestPath, refs: snap.refs, files: [...snap.files].map(([path, bytes]) => ({path, bytes}))};
  }
  // Changing a snapshot's identity (a concurrent copy, a release, a label) writes only its manifest. Its members stay
  // byte-exact, and a release keeps the status it was frozen with: marking it obsolete is a change of its entry only.
  function restamp(p, source, entry) {
    const snap = entrySnapshot(p, source), M = model();
    const frozen = working(readDesign(snap, p.id, source, {releasing:!isDraft(entry)}));
    const {status} = isDraft(source) ? entry : frozen;
    const manifest = M.parse(snap.files.get(snap.manifestPath), {kind:"project"});
    snap.files.set(snap.manifestPath, G.WaffleFormat2.serialize(M.withRevisionRecord(manifest, revisionRecord({...entry, status}))));
    return Object.assign(entry, storeSnapshot(p, nativeFiles(snap)));
  }
  // sameDesign excludes the revision row. A changed or cleared note is work too.
  const sameNotes = (a,b) => (a?.notes || "") === (b?.notes || "");
  function matchesSnapshot(p, entry, files, record) {
    if (!entry || !sameNotes(entry,record)) return false;
    try { return sameDesign(files,nativeFiles(entrySnapshot(p,entry))); }
    catch (error) { if (error?.quiet) return false; throw error; } // An unreadable snapshot proves nothing.
  }
  // The draft a window had open, only parked there: its design is still the saved one. previous: {record, files}, that
  // draft as it was saved.
  const onlyParked = (p, entry, previous) => !!previous?.files && isDraft(entry) && entry.id === previous.record.id &&
    matchesSnapshot(p,entry,previous.files,previous.record);
  // Whether an entry holds design work its saved record b does not.
  const isWork = (r, b) => !b || r.root !== b.root || b.status === "draft" && r.status !== "draft";
  // The IDs of the revisions that hold this window's own work, against the list it last read (base).
  function ownWork(p, base, previous) {
    const read = new Map(base.map(r => [r.id, r]));
    return list(p).filter(r => isWork(r,read.get(r.id)) && !onlyParked(p,r,previous)).map(r => r.id);
  }
  // Keep unsaved work when following another window. Preserve the draft ID and label when still free.
  function keepDraft(p, files, {record, date, base, also = []} = {}) {
    loaded(p);
    // A draft selected here may since have been deleted or changed elsewhere.
    if (matchesSnapshot(p,base,files,record)) return null;
    if (sameNotes(record,working(p)) && also.some(x => x && sameDesign(files, x))) return null;
    if (list(p).some(r => matchesSnapshot(p,r,files,record))) return null;
    const w = working(p), ids = new Set([...list(p).map(r => r.id), ...(w?.id ? [w.id] : [])]);
    // (A label is stored as every writer stores it: normalizeLetter.)
    const wanted = str(record?.letter) ? normalizeLetter(record.letter) : "", own = !!record?.id && !ids.has(record.id);
    const label = !!wanted && !labels(p).some(l => normalizeLetter(l) === wanted);
    const rec = {id: own ? record.id : newId(), letter: label ? wanted : nextLetter(p), status: "draft", date: own && record.date || today(date)};
    if (clean(record?.notes)) rec.notes = record.notes;
    if (own) { if (record.from) rec.from = record.from; if (record.fromId) rec.fromId = record.fromId; }
    else if (record?.letter) { rec.from = record.letter; if (record.id) rec.fromId = record.id; }
    const entry = addDraft(p, {revision:rec}, {files});
    raiseMark(p, entry.letter);
    return entry;
  }
  // The label mark of the working record raised past a label given elsewhere (a kept draft).
  function raiseMark(p, label) {
    const w = working(p);
    if (!w || w.legacy || !str(label)) return;
    const top = higher(higher(w.issued, w.letter), label);
    if (top && top.toUpperCase() !== w.letter.toUpperCase() && top !== w.issued) p.revision = carryDraft(p, {...w, issued: top});
  }
  // The open draft can be relabelled in one window and annotated in another.
  // Carry only fields changed here onto the folder's record, retaining its lineage.
  function reconcileWorking(base, local, disk, preferDisk) {
    const conflicts = [];
    if (!isDraft(local) || !isDraft(disk) || !isDraft(base) || local.id !== disk.id || local.id !== base.id)
      return {working:disk, conflicts};
    const target = {revision:{...disk}};
    for (const field of ["letter","notes"]) {
      if (local[field] === base[field] || local[field] === disk[field]) continue;
      if (disk[field] !== base[field]) {
        conflicts.push("revision " + field);
        if (preferDisk) continue;
      }
      if (field === "letter") target.revision.letter = local.letter;
      else setNotes(target, local.notes);
    }
    raiseMark(target, disk.letter);
    raiseMark(target, local.issued);
    return {working:target.revision, conflicts};
  }
  // A window's list of revisions against the folder's after an outside change (folder-project.js): base, the list it
  // last knew saved; disk, the folder's now; local, its own. The folder's entries are never removed. An entry changed
  // here and not on disk stays as changed here; one changed on both keeps the folder's, and this window's copy too
  // (under a new id) when the change carried design work (a draft parked again, a release), else it is dropped. A
  // delete made here stands while the folder still has the entry as it was. follow: the window follows another
  // window's open draft, and keeps only design work: its relabels, status changes and deletes give way to the folder.
  // Kept entries whose label another entry has take the next label. Returns {list, kept, dropped, gone}: kept
  // [{entry, was}], dropped [{what, letter}], gone (entries the folder deleted, unchanged here).
  // here: the id of this window's open draft, which is not in its list and was not deleted there.
  // project: the local project, whose chunks supply any copy made under a new ID.
  function reconcile({base = [], disk = [], local = [], follow = false, previous, working: open, here, project: owner} = {}) {
    const key = list => new Map((Array.isArray(list) ? list : []).filter(plain).map(r => [r.id, r]));
    const B = key(base), D = key(disk), L = key(local);
    // Switching drafts parks the previously open design even when nothing changed.
    // Compare its snapshot with the saved owners before considering it new work.
    const dropped = [];
    const record = previous?.record, parked = L.get(record?.id);
    if (onlyParked(owner,parked,previous)) {
      L.delete(parked.id);
      if (parked.letter !== record.letter && (D.has(record.id) || open?.id === record.id)) dropped.push({what: "relabel", letter: record.letter});
    }
    const what = (l, b) => !l ? "delete" : l.letter !== b?.letter ? "relabel" : "status change";
    const out = [], kept = [], gone = [], fromHere = new Set();
    const take = (r, local) => { out.push(r); if (local) fromHere.add(r); };
    for (const [id, d] of D) {
      const b = B.get(id), l = L.get(id);
      if (l) {
        if (same(l, b) || same(l, d) || l.root === d.root && l.status === d.status && l.letter === d.letter) take(d);
        else if (same(d, b)) { if (follow && !isWork(l, b)) { take(d); dropped.push({what: what(l, b), letter: b.letter}); } else take(l, true); }
        else {
          take(d);
          if (isWork(l, b)) { const copy = {...l, id: newId(), from: l.letter, fromId: l.id}; take(copy, true); kept.push({entry: copy, was: l.letter}); }
          else dropped.push({what: what(l, b), letter: (b || l).letter});
        }
      } else if (b && same(d, b) && !follow) continue; // deleted here, unchanged on disk
      else { take(d); if (b && id !== here) dropped.push({what: "delete", letter: b.letter}); }
    }
    for (const [id, l] of L) {
      if (D.has(id)) continue;
      const b = B.get(id);
      if (b && !isWork(l, b)) { gone.push(b); continue; }
      take(l, true);
      if (follow || b) kept.push({entry: l, was: l.letter});
    }
    const replace = (i, r, next) => {
      out[i] = next;
      fromHere.add(next);
      const k = kept.find(x => x.entry === r);
      if (k) k.entry = next; else kept.push({entry: next, was: r.letter});
    };
    // Ids: an entry from here that has the id of the folder's open draft is this window's copy of it: a new id.
    for (const [i, r] of out.entries()) {
      if (!fromHere.has(r) || !open || open.id !== r.id || open.status !== "draft") continue;
      replace(i, r, {...r, id: newId(), from: r.letter, fromId: r.id});
    }
    // Labels: one an entry from here shares with another live entry takes the next label.
    for (const [i, r] of out.entries()) {
      if (!fromHere.has(r)) continue;
      const others = {revision:open, revisions:out.filter(x => x !== r)};
      const label = normalizeLetter(r.letter);
      if (normalizeLetter(open?.letter) !== label && !others.revisions.some(x => normalizeLetter(x.letter) === label)) continue;
      replace(i, r, {...r, letter:nextLetter(others)});
    }
    // A snapshot names its revision as the index does. fromId describes ancestry, never ownership.
    for (const {entry} of kept) {
      const source = L.get(entry.id) || L.get(entry.fromId);
      if (entry.id !== source.id || entry.letter !== source.letter) restamp(owner, source, entry);
    }
    return {list: out, kept, dropped, gone};
  }
  function revisionRecord(r) {
    const record = {id:r.id, letter:r.letter, status:r.status, date:r.date};
    for (const key of ["notes", "from", "fromId"]) if (r[key]) record[key] = r[key];
    return record;
  }
  const draftOf = (p, ref) => {
    const r = find(p, ref) || missing(p, ref);
    if (r.status !== "draft") fail("Rev " + r.letter + " is " + statusLabel(r.status).toLowerCase() + ", not a draft. Start a new draft from it instead.");
    return r;
  };
  // Open a parked draft: the open draft is parked first. One step for the caller's undo.
  function switchTo(p, ref, opts = {}) {
    const target = draftOf(p, ref), owners = new Map(), design = designOf(p, target, undefined, owners);
    // A design under no revision is kept as a draft before the draft's design replaces it.
    if (!working(p) || working(p).legacy) start(p, {date: opts.date});
    park(p, opts);
    // (The draft's design put back whole, as Undo does: its locked objects take their state there; Waffle.locks.)
    G.Waffle?.locks?.automatic?.("restored");
    adopt(p, design);
    restored(p, owners);
    p.revisions = p.revisions.filter(r => r.id !== target.id);
    p.revision = {...design.revision, ...issuedWith(p, target.letter)};
    return p.revision;
  }
  // A new draft. ref: a revision (id or letter) to start from; omitted, the working design. An open draft is parked.
  function newFrom(p, ref, opts = {}) {
    // From the open draft is from the working design: it is parked, and the new draft starts from its design.
    const w = working(p), src = ref === "" || isWorkingRef(p, ref) ? null : find(p, ref) || missing(p, ref);
    if (!w && !src) return start(p, opts);
    // A design under no revision is kept as a draft before a revision's design replaces it.
    if (src && (!w || w.legacy)) { start(p, {date: opts.date}); return newFrom(p, src, opts); }
    const owners = new Map(), design = src ? readDesign(entrySnapshot(p, src), p.id, src, {owners, startFrom:p}) : null;
    // The label is checked before the open draft is parked: a refused label changes nothing.
    const letter = checkLetter(p, opts.letter || nextLetter(p), isDraft(w) ? undefined : "working"), mark = issuedWith(p, letter);
    const date = today(opts.date), parked = park(p, opts);
    // (The design put back whole, as Undo does: a locked object takes the revision's state; Waffle.locks.)
    if (design) { G.Waffle?.locks?.automatic?.("restored"); adopt(p, design); restored(p, owners); }
    const origin = src || parked || (w && !w.legacy ? w : null);
    p.revision = draftRecord(letter, date, mark, opts.notes, origin);
    return p.revision;
  }
  // Delete a parked draft. Its chunks stay in this session's store (an undo may need them); no save writes them.
  function remove(p, ref) {
    const r = draftOf(p, ref);
    p.revisions = p.revisions.filter(x => x !== r);
    return r;
  }
  // A draft's label, open ("working") or parked, while it is a draft.
  function relabel(p, ref, letter) {
    const w = working(p);
    if (isWorkingRef(p, ref)) {
      if (!isDraft(w)) fail("Only a draft's label can change.");
      const l = checkLetter(p, letter, "working");
      p.revision = carryDraft(p, {...w, letter: l, ...issuedWith(p, l)});
      return p.revision;
    }
    const r = draftOf(p, ref);
    r.letter = checkLetter(p, letter, r);
    raiseMark(p, r.letter);
    return r;
  }
  // Release a parked draft where it is: its snapshot, marked released, replaces its root.
  function freezeEntry(p, ref, opts = {}) {
    const r = draftOf(p, ref), entry = {...r, date:today(opts.date)};
    if (opts.notes != null) setNotes({revision:entry}, opts.notes);
    restamp(p, r, released(entry, opts));
    if (!entry.notes) delete r.notes;
    return Object.assign(r, entry);
  }
  // Released <-> Obsolete. A released snapshot never changes; only its status label does.
  function setStatus(p, ref, status) {
    if (!["released", "obsolete"].includes(status)) fail("A frozen revision is released or obsolete.");
    const r = find(p, ref) || missing(p, ref);
    if (r.status === "draft") fail("Rev " + r.letter + " is a draft. Release it first.");
    const copies = workingCopies(p);
    r.status = status;
    if (copies.length === 1 && copies[0] === r) p.revision = carryDraft(p, {...p.revision, status});
    return r;
  }
  // The rule every writer keeps (proposals, MCP, the app's save, the folder writer): a frozen revision (released,
  // obsolete, or a status from a newer Waffle) is never deleted and never changes, except its status between released
  // and obsolete. before, after: revision lists. New revisions come from freeze; this does not judge them.
  // The letters of the revisions an edit releases (released or obsolete in after, not before): an edit that makes one
  // seals Undo (editor.js sealHistory), so its confirmation says so first (revisions-ui.js sealWarning).
  function releasesAdded(before, after) {
    return newReleases(releasedIds(before), after).map(r => String(r.letter));
  }
  function checkHistory(before, after) {
    const now = new Map((Array.isArray(after) ? after : []).filter(plain).map(r => [r.id, r]));
    for (const r of Array.isArray(before) ? before : []) {
      if (!plain(r) || r.status === "draft") continue;
      const n = now.get(r.id);
      if (!n) fail("Rev " + r.letter + " is " + statusLabel(r.status).toLowerCase() + ": a released revision is never deleted. Mark it obsolete instead.");
      const {status: was, ...a} = r, {status: is, ...b} = n;
      const flip = was === is || ["released", "obsolete"].includes(was) && ["released", "obsolete"].includes(is);
      if (!flip || canon(a) !== canon(b)) fail("Rev " + r.letter + " is frozen: only its status (released or obsolete) can change.");
    }
  }
  // A label names one revision: each that an edit adds, opens or relabels needs a label no other has.
  function checkLabels(before, after) {
    const had = [working(before), ...list(before)], w = working(after);
    for (const r of [w, ...list(after)]) {
      if (!r || r.legacy || had.some(x => x?.id === r.id && x.letter === r.letter)) continue;
      checkLetter({...after, revisions: list(after).filter(x => x.id !== r.id)}, r.letter, r.id === w?.id ? "working" : r);
    }
  }
  // Revisions this build cannot show, with the reason: records a newer Waffle wrote (format-2-model.js), and revisions
  // whose chunk pack is missing or damaged (folder-project.js). [{id?, letter, reason, lacks?}]: lacks is "chunks" or the
  // asset a returned file would bring. One whose chunks are whole in the store by now is available, whoever put them there.
  function unavailable(p) {
    const found = Array.isArray(p?.revisionsUnavailable) ? p.revisionsUnavailable : [], whole = backedRevisions(p?.revisionStore);
    return found.filter(x => x.lacks !== "chunks" || list(p).some(r => r.id === x.id && !whole(r)));
  }
  // A recovered draft's revisions against the folder's saved ones: every saved frozen revision stays as saved (the draft
  // may only have changed its status, released or obsolete), one saved after the draft was written is added, and one
  // only the draft names whose chunks neither the folder nor the draft still holds is left out, so the rest saves.
  // Work the draft has on a revision that another window released since stays too, under an ID and a label of its own,
  // unless its design is the open one. copy.own: the revisions with such work (ownWork); a draft that does not say may
  // have it in any. In the window none the folder holds is left out: one whose chunks are gone is as the folder has it (a
  // save keeps its file reference), with the label and notes given here. open: {id, files}, the folder's open draft parked
  // here, and the folder's own documents. Returns the letters left out, those that are the folder's again (reverted), and
  // that of the open one if it is a draft again here (reopened).
  function recover(p, saved = [], copy, open) {
    const frozen = new Map(saved.filter(r => plain(r) && r.status !== "draft").map(r => [r.id, r]));
    const both = s => ["released", "obsolete"].includes(s);
    const folder = new Map(copy ? [] : saved.map(r => [r.id, r])), parked = open && find(p, open.id);
    // (Stored first: the others can share chunks with it.)
    if (parked) {
      const record = {...revisionRecord(parked), status: "draft"};
      folder.set(parked.id, {...record, ...storeSnapshot(p, fromFiles(open.files, record, p.id))});
    }
    const whole = backedRevisions(p.revisionStore), out = [], seen = new Set(), left = [], reverted = [], work = [];
    let reopened;
    for (const r of list(p)) {
      const s = frozen.get(r.id);
      if (s && r.root !== s.root && r.id !== working(p)?.id && (copy?.own?.includes(r.id) ?? true)) {
        try { if (!matchesSnapshot(p, s, nativeFiles(entrySnapshot(p, r)), r)) work.push(r); } catch { /* silent: probe (as below) */ left.push(r.letter); }
      }
      if (s) { seen.add(r.id); out.push(both(r.status) && both(s.status) ? {...s, status: r.status} : s); continue; }
      if (whole(r)) { out.push(r); continue; }
      const held = folder.get(r.id), shown = !copy && r.id === working(p)?.id;
      // (Released here and still open: its design is not lost, and is a draft again.)
      if (shown) { p.revision = carryDraft(p, {...working(p), status: "draft"}); reopened = r.letter; continue; }
      if (!held) { left.push(r.letter); continue; }
      if (held.root !== r.root) reverted.push(r.letter);
      const {notes, ...rest} = held;
      out.push({...rest, letter: r.letter, ...(r.notes && {notes: r.notes})});
    }
    for (const [id, s] of frozen) if (!seen.has(id)) out.push(s);
    if (out.length || Array.isArray(p.revisions)) p.revisions = out;
    if (copy) {
      // (The folder can have given a label of the draft to another revision since: the draft's takes the next one.)
      const taken = r => out.some(x => x.id !== r.id && normalizeLetter(x.letter) === normalizeLetter(r.letter));
      for (const [i, r] of out.entries()) if (!frozen.has(r.id) && taken(r)) out[i] = restamp(p, r, {...r, letter: nextLetter(p)});
      // A release retains its draft ID. Keep the recovered design and its notes,
      // but start a fresh draft without parking over the original entry.
      const w = working(p), origin = out.find(r => r.id === (copy.workingId ?? w?.id)) || (locked(p) && w);
      if (origin) {
        raiseMark(p, copy.disk?.issued);
        raiseMark(p, copy.disk?.letter);
        const letter = checkLetter(p, nextLetter(p));
        const notes = w?.id === origin.id ? w.notes : origin.notes;
        p.revision = draftRecord(letter, today(), issuedWith(p, letter), notes, origin);
      } else if (w && !w.legacy && taken(w)) p.revision = carryDraft(p, {...w, letter: nextLetter(p)});
    }
    for (const r of work) {
      const entry = restamp(p, r, {...r, id: newId(), letter: nextLetter(p), from: r.letter, fromId: r.id});
      p.revisions.push(entry);
      raiseMark(p, entry.letter);
    }
    return {left, reverted, reopened};
  }
  // Chunks a writer adds must be named by their content.
  function checkChunks(chunks) {
    for (const [h, t] of Object.entries(chunks || {})) if (!str(t) || chunkHash(t) !== h) fail("A revision chunk is not named by its content (" + String(h).slice(0, 12) + ").");
  }
  // What a save keeps of the frozen revisions. packs: the saved chunk packs, [{ref, hashes}] (the hashes each holds).
  // Returns {chunks: [[hash, text]] for the new packs (sorted), keep: refs, drop: refs, entries: {id: {keep: [sha256],
  // fresh}}}: which kept packs each revision reads, and whether it reads the new ones. A pack less than half of whose
  // bytes some revision still reaches leaves the list (its file stays: no host deletes an asset), and its live chunks go
  // into the new packs, so reading the revisions never reads mostly dead chunks. Every chunk a revision reaches must be
  // in the store, else this fails and nothing is saved: a saved manifest never names a revision whose chunks no pack holds.
  // skip: revisions that are unavailable (their pack missing or damaged): they keep their saved packs as they are. One
  // that only lacks an asset is whole here, and may have no pack yet.
  // FAN: the packs a revision may read after a save. One that would read more has its chunks written again into the
  // save's new packs, so it reads those alone (bounded work: one revision's design). The reader takes 64 (format-2-model.js).
  const FAN = 32;
  function packPlan(p, packs = [], skip = new Set(unavailable(p).filter(x => !x.lacks || x.lacks === "chunks").map(x => x.id))) {
    const entries = list(p).filter(r => !skip.has(r.id)), reached = new Map();
    if (entries.length) loaded(p);
    // Index each live chunk once per save. Most chunks belong to one retained
    // pack. Only overlapping packs need a list, and no index survives the save.
    const locations = new Map();
    for (const r of entries) {
      const own = reach(p.revisionStore, r.root, new Set(), true);
      reached.set(r.id, own);
      for (const h of own) locations.set(h, null);
    }
    const keep = [], drop = [];
    for (const pack of packs) {
      let bytes = 0, all = 0;
      for (const h of pack.hashes) {
        const n = h.length + (p.revisionStore[h]?.length ?? 0) + 2;
        all += n;
        if (locations.has(h)) bytes += n;
      }
      if (!bytes || 2 * bytes < all) { drop.push(pack.ref); continue; }
      const index = keep.length;
      keep.push(pack.ref);
      for (const h of pack.hashes) {
        const at = locations.get(h);
        if (at === undefined) continue;
        if (at === null) locations.set(h, index);
        else if (Array.isArray(at)) at.push(index);
        else locations.set(h, [at, index]);
      }
    }
    const fresh = new Set(), byEntry = {}, referenced = new Uint8Array(keep.length);
    for (const [id, own] of reached) {
      const used = new Set();
      let writes = false;
      for (const h of own) {
        const at = locations.get(h);
        if (at === null) fresh.add(h);
        else if (Array.isArray(at)) for (const index of at) used.add(index);
        else used.add(at);
        writes ||= at === null || fresh.size > 0 && fresh.has(h);
        // Reserve one slot for new chunks. Repacking bounds the reader's work.
        if (used.size >= FAN) {
          for (const key of own) fresh.add(key);
          used.clear();
          writes = true;
          break;
        }
      }
      const refs = [...used].sort((a, b) => a - b).map(i => {
        referenced[i] = 1;
        return keep[i].sha256;
      });
      byEntry[id] = {keep: refs, fresh: writes};
    }
    const chunks = [...fresh].sort().map(h => [h, p.revisionStore[h]]);
    // Repacking can retire an otherwise live pack. Retaining it would force
    // every subsequent save in this session to repack the same revision.
    const retained = [];
    keep.forEach((ref, i) => (referenced[i] ? retained : drop).push(ref));
    return {chunks, keep: retained, drop, entries: byEntry};
  }
  function gc(p) {
    if (!plain(p.revisionStore)) return 0;
    const keep = new Set();
    for (const r of list(p)) reach(p.revisionStore, r.root, keep);
    let n = 0;
    for (const k of Object.keys(p.revisionStore)) if (!keep.has(k)) { delete p.revisionStore[k]; n++; }
    if (!list(p).length && !Object.keys(p.revisionStore).length) delete p.revisionStore;
    return n;
  }
  // With the chunks read: every chunk a revision reads, once. Before: the sum of what each revision added.
  function storeStats(p) {
    let chunks = 0, bytes = 0;
    if (plain(p?.revisionStore) && list(p).length) {
      const all = new Set();
      for (const r of list(p)) reach(p.revisionStore, r.root, all);
      for (const h of all) { chunks++; bytes += p.revisionStore[h].length; }
      return {chunks, bytes};
    }
    for (const r of list(p)) { chunks += r.stored?.chunks || 0; bytes += r.stored?.bytes || 0; }
    return {chunks, bytes};
  }

  // ------------------------------------------------------------ reading
  // The working design is read as a save would leave it (written and read back with the native format, unchanged
  // documents not written again), so comparing it with a revision shows design changes, not how the editor holds
  // defaults it has not saved yet.
  // owners: a Map to fill with a revision's documents as read (readDesign); files: the design's files as a save
  // would leave them (folder-project.js designFiles), when the caller has them.
  function designOf(p, ref, files, owners) {
    if (isWorkingRef(p, ref)) {
      if (!G.WaffleFormat2Model) return JSON.parse(JSON.stringify(designPart(p)));
      const snap = snapshot(p, designPart(p), null, files);
      return model().projectOfFiles(new Map(snap.files.map(f => [f.path, f.bytes])), snap.manifestPath);
    }
    const r = find(p, ref) || fail("There is no revision " + ref + ".");
    return readDesign(entrySnapshot(p, r), p.id, r, {owners});
  }
  const labelOf = (p, ref) => {
    if (isWorkingRef(p, ref)) { const w = working(p); return w ? "Rev " + w.letter + (w.status === "draft" ? " (open draft)" : " (working)") : "Working design"; }
    const r = find(p, ref); return r ? "Rev " + r.letter + " · " + statusLabel(r.status) + " " + r.date : String(ref);
  };
  // Two sides for WaffleDiff.compare / WaffleDiffView.start: older first unless told otherwise.
  function compare(p, a, b, {working} = {}) {
    const before = designOf(p, a, working), after = designOf(p, b, working);
    return {before, after, from: labelOf(p, a), to: labelOf(p, b)};
  }
  return Object.freeze({LIMIT, META, STATUS, sha256, chunkHash, canon, encode, decode, reach, markChunks, unsavedCopy, working, workingCopies, list, find, statusLabel, normalizeLetter, nextLetter, letterAt,
    validate, start, setNotes, frozenDesign, freeze, prepareFreeze, applyFreeze, newFrom, switchTo, remove, relabel, freezeEntry, isDraft, fromLabel, keepDraft, sameDesign, checkWorkingRecord, checkWorkingRelease, matchesDesign, releasedOf, reconcileWorking, reconcile, raiseMark, setStatus, gc, packPlan, snapshot, readSnapshot, snapshotReadable, backedRevisions, checkSnapshots, releasesAdded, checkHistory, recordsChecks, checkLabels, checkChunks, unavailable, ownWork, recover, storeStats, isWorkingRef, designOf, labelOf, compare, fields});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleRevisionStore;
