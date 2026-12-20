"use strict";

if (!globalThis.WaffleSHA256 && typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
// Board revisions: named, frozen snapshots of the design (A, B, C… with date, notes and status)
// stored content-addressed inside the project, and the read-only lock on a released revision.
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
//   project.revisionAssets = {"<path>": {mediaType, data: base64}}   bytes a snapshot names that the design held only in memory (a pasted
//                           image not saved yet): the next save writes them. Window state, outside the undo journal.
//   project.revisionStore = {"<hash>": "<chunk text>"}   content-addressed chunks, shared by every revision. A folder
//                           project loads it on demand (folder-project.js revisionStore): until then it is absent,
//                           and reading or freezing a revision says so (NOT_LOADED). Saved as chunk packs
//                           (format-2-model.js), what packPlan says a save writes. Chunks are immutable and named by
//                           their content, so the store only grows in a session: the undo journal leaves it out
//                           (undo-store.js UNTRACKED) and an undo leaves the chunks it no longer needs, which no save writes.
//
// Storage. A snapshot is the set of native files the folder writer produces for the design (format-2-model.js
// revisionFiles): a manifest with the design's own rows and every member file; assets, 3D models and blobs are named by
// digest, not copied. Each file is cut into content-defined runs of lines and each run is a chunk stored once under the
// first 128 bits of its SHA-256, so Rev B costs the runs it changed since A. Reading a revision checks every chunk
// against its hash and reads the files with the normal native reader, as a project of their own format version (the
// registered native upgrades raise an older one): a damaged store is reported, never shown as the design.
//
//   working(p) / list(p) / find(p, ref) / locked(p) / nextLetter(p)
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
//   designOf(p, ref) -> design   ("working" or a revision, read back from its files)
//   compare(p, a, b) -> {before, after, from, to}   pairs for WaffleDiff / the visual diff
//   bom(p, {variant, revision}) -> lines        guard(p) / allow(fn)   the editor's read-only gate
//   fields(p) -> {Revision, RevisionStatus, RevisionDate, RevisionNotes}
//   validate(p) / gc(p) / packPlan(p, packs) / storeStats(p) / summary(p) / headless(name, p, args, host?)
globalThis.WaffleRevisions = (() => {
  const G = globalThis;
  const LIMIT = {revisions: 500, notes: 4000, letter: 8, chunks: 2000000, chunk: 4 * 1048576};
  const STATUS = ["draft", "released", "obsolete"], LABEL = {draft: "Draft", released: "Released", obsolete: "Obsolete"};
  // ASME Y14.35 revision letters: I, O, Q, S, X and Z are skipped (they read as digits).
  const ALPHABET = "ABCDEFGHJKLMNPRTUVWY";
  // Project fields that are history or session state, not design: never in a snapshot, kept as
  // they are when an older revision's design is restored.
  const META = new Set(["revisions", "revisionStore", "revisionsUnavailable", "revisionAssets", "releases", "activeVariant", "review", "atriumCompat", "ui", "view", "history", "variantApplied"]);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  // A refusal (an invalid label, an unavailable revision, a limit): the user's to act on, never a crash, so it is quiet
  // (editor.js reports an error thrown inside an edit as a failure unless it is quiet).
  const fail = m => { throw Object.assign(Error(m), {quiet: true}); };
  const clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const today = d => (d instanceof Date ? d : d ? new Date(d) : new Date()).toISOString().slice(0, 10);
  const newId = () => G.Waffle?.id?.() || "rev-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const plural = (n, w) => globalThis.WaffleI18n?.plural?.(n, w) ?? n + " " + w + (n === 1 ? "" : "s");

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
  // The snapshot of a design (format-2-model.js revisionFiles). A document unchanged since this window last wrote it, or
  // since it was saved (saved: Map(document id -> {bytes, refs}), the folder session's own bytes of the documents with
  // no unsaved edit), is not written again.
  // A design's files as a save would leave them, given by the folder session (folder-project.js designFiles) or by the
  // MCP planner (headless.js designFiles, given through provideDesignFiles), as a snapshot: the manifest as a snapshot holds it, with the
  // revision record it is frozen or parked as, and the assets its files name.
  function fromFiles(given, record) {
    const M = model(), F = G.WaffleFormat2, refs = new Map(), files = [];
    for (const {path, bytes} of given.files) {
      let file = null, out = bytes;
      // A member of a kind this build does not know is carried as it is (the closure does not follow its references either).
      try { file = M.parse(bytes, path === given.manifestPath ? {kind: "project"} : {}); }
      catch (error) { if (path === given.manifestPath || error?.code !== "invalid-format" && !/Unknown native file kind/.test(error?.message)) throw error; files.push({path, bytes}); continue; }
      if (path === given.manifestPath) { file = M.designManifest(file); if (record) file = M.withRevisionRecord(file, record); out = F.serialize(file); }
      for (const r of M.dependencies(file)) if (r.kind === "asset" || r.kind === "model") refs.set(r.sha256 + " " + r.mediaType, {byteLength: r.byteLength, mediaType: r.mediaType, sha256: r.sha256});
      files.push({path, bytes: out});
    }
    const named = [...refs.values()].sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : a.mediaType < b.mediaType ? -1 : 1);
    const payloads = (given.payloads || []).map(x => ({...x, mediaType: x.mediaType ?? named.find(r => x.path.includes(r.sha256))?.mediaType}));
    return {manifestPath: given.manifestPath, files, refs: named, payloads, owners: []};
  }
  // files: the design's files as a save would leave them (fromFiles); without them, the MCP planner's; without either
  // (a project with no folder), the folder writer's full output, as a first save would write it.
  // A host that can say what a save would leave without the caller asking (MCP, headless.js) provides it here.
  let designFilesOf = null;
  const provideDesignFiles = fn => { designFilesOf = typeof fn === "function" ? fn : null; };
  function snapshot(p, design, saved, given) {
    const files = given ?? designFilesOf?.(p);
    if (files) return fromFiles(files, design.revision);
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
  // journal leaves it out, undo-store.js UNTRACKED). Returns its root, what it added and the assets it names.
  function store(p, design, {saved, files} = {}) {
    if (!plain(p.revisionStore)) p.revisionStore = {};
    const snap = snapshot(p, design, saved, files), enc = encode(snap, p.revisionStore);
    // What the save of this revision will need is checked before anything changes (a refused release changes nothing).
    for (const t of enc.chunks.values()) if (t.length > LIMIT.chunk) fail("A part of this design is too large to store as a revision.");
    let bytes = 0;
    for (const [h, t] of enc.chunks) { p.revisionStore[h] = t; bytes += t.length; }
    // (Base64, so the project stays plain JSON.)
    if (snap.payloads.length) { if (!plain(p.revisionAssets)) p.revisionAssets = {}; for (const x of snap.payloads) p.revisionAssets[x.path] = {mediaType: x.mediaType, data: G.WaffleBase64.encode(x.bytes)}; }
    return {root: enc.root, stored: {chunks: enc.chunks.size, bytes}, assets: snap.refs};
  }
  // Whether this build can read a stored snapshot: null, or the reason it can't (a newer format, damage). Reads only the
  // manifest's first line, so a list can say so before anyone opens the revision.
  function snapshotReadable(store, root) {
    try {
      const get = h => own(store, h) && str(store[h]) ? store[h] : fail("missing");
      const snap = JSON.parse(get(root).slice(1)), file = snap.f.map(h => JSON.parse(get(h).slice(1))).find(f => f.p === snap.m);
      if (!file) return "its frozen copy is damaged.";
      let head = "";
      for (const h of file.r) { const t = get(h); if (t[0] === "p") { head += t.slice(1); continue; } head += t.slice(1).split(SEP)[0]; break; }
      const newer = () => "it was saved by a newer Waffle (format " + String(JSON.parse(head)?.formatVersion) + ").";
      let probe;
      try { probe = model().parse(utf8.encode(head + "\n"), {kind: "project"}); }
      catch (error) { if (/^unsupported-/.test(error?.code || "")) return newer(); throw error; }
      return probe.readOnly ? newer() : null;
    } catch { /* silent: probe (the answer is the reason) */ return "its frozen copy is damaged or incomplete."; }
  }
  // A stored snapshot read back as the editor model, with the native reader. owners: a Map to fill with each
  // document's bytes and asset references (id -> {bytes, refs}), for a restore to remember.
  function readSnapshot(store, root, owners) {
    const snap = decode(store, root), M = model();
    const onMember = owners && ((ref, file) => owners.set(ref.id, {bytes: snap.files.get(ref.path),
      refs: M.dependencies(file).filter(r => r.kind === "asset" || r.kind === "model").map(({sha256, mediaType, byteLength, kind}) => ({sha256, mediaType, byteLength, kind}))}));
    return M.projectOfFiles(snap.files, snap.manifestPath, {onMember});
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
  function working(p) {
    const w = p?.revision;
    if (str(w) && w.trim()) return {letter: w.trim(), status: "draft", legacy: true};
    return plain(w) && str(w.letter) && w.letter.trim() ? w : null;
  }
  const list = p => Array.isArray(p?.revisions) ? p.revisions.filter(r => plain(r) && str(r.id) && str(r.letter)) : [];
  const normalizeLetter = letter => clean(letter).toUpperCase();
  function find(p, ref) {
    if (ref == null || ref === "") return null;
    if (plain(ref)) ref = ref.id || ref.letter;
    const all = list(p), key = normalizeLetter(ref).replace(/^REV(ISION)?\s*/, "");
    return all.find(r => r.id === ref) || all.slice().reverse().find(r => normalizeLetter(r.letter) === key) || null;
  }
  // A status from a newer Waffle is kept as written and treated as frozen (this build can't tell what it allows).
  const locked = p => { const w = working(p); return !!w && w.status != null && w.status !== "draft"; };
  const statusLabel = s => LABEL[s] || (typeof s === "string" && s ? s : "Draft");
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
  const reserved = p => [...(Array.isArray(p?.releaseDescriptors) ? p.releaseDescriptors : []), ...unavailable(p)].map(r => r?.letter).filter(str);
  // issued: the working record's high-water mark, the highest label a draft has been given in this project, so a
  // deleted draft's label is not handed out again (a user may still type it).
  const labels = p => [...list(p).map(r => r.letter), working(p)?.letter, working(p)?.issued, ...reserved(p)]
    .filter(str).map(normalizeLetter).filter(Boolean);
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"});
  // The next label: the letter after the highest letter (A, B … Y, AA); without letters, the highest number plus one (1, 2, 3
  // → 4, in any order); without either, the last number of the highest label in a pattern such as 1.1 or A-1 plus one
  // (1.2 → 1.3, A-1 → A-2, A.9 → A.10). Letters win over the other two, as they always have.
  function nextLetter(p) {
    const all = labels(p), have = new Set(all);
    const max = Math.max(-1, ...all.map(letterIndex));
    if (max >= 0) return letterAt(max + 1);
    const numbers = all.filter(l => /^\d+$/.test(l)).map(Number);
    if (numbers.length) return String(Math.max(...numbers) + 1);
    const top = all.filter(l => /^.*[^\d]\d+$/.test(l)).sort(natural).at(-1);
    if (top) {
      const [, head, n] = /^(.*[^\d])(\d+)$/.exec(top);
      for (let k = +n + 1; ; k++) if (!have.has(head + k)) return head + k;
    }
    return letterAt(0);
  }
  // except: the entry (or "working", the open revision) whose own label this is.
  // The higher of two labels in nextLetter's order (letters, then numbers, then natural order).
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
  // Where a draft came from, for its row and heading: "Rev A" while that revision exists; a record that names the
  // revision by id and finds none came from a draft since deleted. (Records written before 0.9 name only the label.)
  function fromLabel(p, r) {
    if (!r?.from) return null;
    if (!r.fromId) return "Rev " + r.from;
    const w = working(p);
    return list(p).some(x => x.id === r.fromId) || w && w.id === r.fromId ? "Rev " + r.from : "a deleted draft";
  }
  function checkLetter(p, letter, except) {
    const l = normalizeLetter(letter);
    if (l.length > LIMIT.letter && !l.includes(" ")) fail("Rev " + l + " is longer than " + LIMIT.letter + " characters. Choose a shorter label.");
    if (!l || l.length > LIMIT.letter || !/^[A-Z0-9][A-Z0-9.\-]*$/.test(l)) fail("A revision is a short label such as A, B or 2 (letters, digits, '.' or '-').");
    const w = working(p);
    const taken = list(p).some(r => normalizeLetter(r.letter) === l && r !== except) ||
      except !== "working" && !!w && !w.legacy && normalizeLetter(w.letter) === l ||
      reserved(p).some(letter => normalizeLetter(letter) === l);
    if (taken) fail("Rev " + l + " already exists. Revisions are never reused; choose the next one (" + nextLetter(p) + ").");
    return l;
  }

  function validate(p) {
    const bad = m => fail("Board revisions: " + m), newer = !!(p?.atriumCompat?.newer || p?.atriumCompat?.readOnly);
    if (p?.revision != null && !str(p.revision)) {
      const w = p.revision;
      if (!plain(w) || !str(w.letter) || !w.letter.trim() || w.letter.length > LIMIT.letter + 32) bad("project.revision needs a letter.");
      if (w.status != null && !STATUS.includes(w.status) && !(newer && str(w.status) && w.status.length <= 40)) bad("the working revision status must be draft, released or obsolete.");
      if (w.notes != null && (!str(w.notes) || w.notes.length > LIMIT.notes)) bad("revision notes must be text of at most " + LIMIT.notes + " characters.");
      for (const k of ["date", "from", "issued"]) if (w[k] != null && (!str(w[k]) || w[k].length > 40)) bad("revision " + k + " must be short text.");
      if (w.fromId != null && (!str(w.fromId) || w.fromId.length > 300)) bad("revision fromId must be an id.");
    }
    if (p?.revisions != null) {
      if (!Array.isArray(p.revisions) || p.revisions.length > LIMIT.revisions) bad("project.revisions must be a list of at most " + LIMIT.revisions + ".");
      const ids = new Set();
      for (const r of p.revisions) {
        if (!plain(r) || !str(r.id) || !r.id || r.id.length > 300 || ids.has(r.id)) bad("each revision needs a unique id.");
        ids.add(r.id);
        if (!str(r.letter) || !r.letter.trim() || r.letter.length > 40) bad("each revision needs a letter.");
        if (!["released", "obsolete", "draft"].includes(r.status) && !(newer && str(r.status) && r.status.length <= 40)) bad("Rev " + r.letter + " has an unknown status.");
        if (!str(r.root) || !/^[0-9a-f]{32}$/.test(r.root)) bad("Rev " + r.letter + " has no snapshot.");
        if (r.notes != null && (!str(r.notes) || r.notes.length > LIMIT.notes)) bad("Rev " + r.letter + " notes are too long.");
        if (r.assets != null && (!Array.isArray(r.assets) || r.assets.some(a => !plain(a) || !str(a.sha256)))) bad("Rev " + r.letter + " names its assets wrongly.");
      }
    }
    // No store with revisions: not loaded yet (a folder project loads it on demand). A revision whose chunks the store
    // lacks (its pack missing or damaged) is unavailable, which reading it says; the project stays valid.
    if (p?.revisionStore != null) {
      if (!plain(p.revisionStore)) bad("project.revisionStore must be an object.");
      const keys = Object.keys(p.revisionStore);
      if (keys.length > LIMIT.chunks) bad("the revision store is too large.");
      for (const k of keys) if (!/^[0-9a-f]{32}$/.test(k) || !str(p.revisionStore[k]) || p.revisionStore[k].length > LIMIT.chunk) bad("the revision store has an invalid chunk.");
    }
    return p;
  }

  // ------------------------------------------------------------ editing (in place; callers wrap in one undo step)
  function start(p, {letter, notes, date} = {}) {
    if (working(p) && !working(p).legacy) fail("Revision tracking has started already: this is Rev " + working(p).letter + ".");
    const l = checkLetter(p, letter || (working(p)?.legacy ? working(p).letter : null) || nextLetter(p), "working");
    p.revision = {id: newId(), letter: l, status: "draft", date: today(date), ...issuedWith(p, l)};
    if (clean(notes)) p.revision.notes = cut(String(notes), LIMIT.notes);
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
    const {issued, ...record} = w.legacy ? {letter: w.letter} : w; void issued;
    return designPart({...p, revision: {...record, status: "released", date: today(date)}});
  }
  // Release the working draft: snapshot it, mark it released (read-only from now on).
  function freeze(p, opts = {}) {
    loaded(p);
    let w = working(p);
    if (!w || w.legacy) w = start(p, {letter: opts.letter || (w?.legacy ? w.letter : undefined), date: opts.date});
    if (w.status !== "draft") fail("Rev " + w.letter + " is already " + statusLabel(w.status).toLowerCase() + ". Start the next revision first.");
    checkLetter(p, w.letter, "working");
    // A writer stays inside what readers read (format-2.md, Limits).
    if (list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. Rev " + w.letter + " can't be released.");
    if (opts.notes != null) setNotes(p, opts.notes);
    const date = today(opts.date);
    const design = frozenDesign(p, date);
    const snap = store(p, design, opts);
    p.revision = {...design.revision, id: w.id || newId(), ...(working(p)?.issued ? {issued: working(p).issued} : {})};
    const entry = released({id: p.revision.id, letter: w.letter, date, root: snap.root, assets: snap.assets, stored: snap.stored}, opts);
    if (p.revision.notes) entry.notes = p.revision.notes;
    if (w.from) entry.from = w.from;
    if (w.fromId) entry.fromId = w.fromId;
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
  // The project's own fields a design from a revision leaves as they are: its history and session state (META), its
  // identity, format stamp and name, the releases an older Waffle saved, the revision record, which is set apart, and
  // what the editor holds beside the files (image bytes, import bookkeeping).
  const KEEP = new Set([...META, "id", "name", "format", "version", "formatVersion", "releaseDescriptors", "revision", "blobs", "source", "sourceDrillPlots"]);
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
  const isDraft = w => !!w && !w.legacy && w.status === "draft";
  // Park the open draft: its design becomes its entry's root (replaced each time it is parked). Nothing else changes.
  function park(p, opts = {}) {
    const w = working(p);
    if (!isDraft(w)) return null;
    loaded(p);
    const {revision, ...rest} = designPart(p); void revision;
    const {issued, ...open} = w; void issued;
    const rec = {...open, id: w.id || newId(), status: "draft"};
    if (!find(p, rec.id) && list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. Rev " + w.letter + " can't be parked.");
    const enc = store(p, {...rest, revision: rec}, opts);
    // What it keeps of its own: the chunks no other revision reads (a draft parked again reuses its earlier chunks).
    const others = new Set();
    for (const r of list(p)) if (r.id !== rec.id) reach(p.revisionStore, r.root, others);
    const mine = [...reach(p.revisionStore, enc.root)].filter(h => !others.has(h));
    const entry = {id: rec.id, letter: rec.letter, status: "draft", date: rec.date || today(), root: enc.root, assets: enc.assets,
      stored: {chunks: mine.length, bytes: mine.reduce((n, h) => n + p.revisionStore[h].length, 0)}};
    if (rec.notes) entry.notes = rec.notes;
    if (rec.from) entry.from = rec.from;
    if (rec.fromId) entry.fromId = rec.fromId;
    if (!Array.isArray(p.revisions)) p.revisions = [];
    p.revisions = p.revisions.filter(r => r.id !== entry.id).concat(entry);
    return entry;
  }
  // The open draft is not in the list of revisions: a name that is the open draft's says so.
  const isOpen = (p, ref) => { const w = working(p); return !!w && !w.legacy && w.status === "draft" && ref != null && (w.id === ref || w.letter.toUpperCase() === String(ref).trim().toUpperCase()); };
  const missing = (p, ref) => fail(isOpen(p, ref) ? "Rev " + working(p).letter + " is the open draft." : "There is no revision " + ref + ".");
  // The open draft of a window that follows another window's (folder-project.js), kept as a parked draft from the files
  // a save would leave (files: designFiles), with its notes and origin: under its own id and label while the folder has
  // neither, else a new id (from it) and the next label. The label mark rises past it.
  // Two designs alike: the same files byte for byte, the manifest's revision record aside (a design kept twice is
  // the same design under another record). given: {manifestPath, files: [{path, bytes}]}.
  function sameDesign(a, b) {
    const norm = given => {
      const out = new Map();
      for (const {path, bytes} of given.files) {
        if (path !== given.manifestPath) { out.set(path, text8.decode(bytes)); continue; }
        out.set("\0manifest", text8.decode(bytes).split("\n").filter(line => !line.includes('"key":"revision"')).join("\n"));
      }
      return out;
    };
    const x = norm(a), y = norm(b);
    return x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
  }
  // A revision's files as its snapshot holds them.
  function entryFiles(p, r) {
    const snap = decode(loaded(p).revisionStore, r.root);
    return {manifestPath: snap.manifestPath, files: [...snap.files].map(([path, bytes]) => ({path, bytes}))};
  }
  function keepDraft(p, files, {record, date, also = []} = {}) {
    loaded(p);
    // Nothing to keep when the folder already holds this design (a draft opened here and not edited, say).
    if (also.some(x => x && sameDesign(files, x))) return null;
    for (const r of list(p)) {
      if (unavailable(p).some(x => x.id === r.id)) continue;
      let theirs;
      try { theirs = entryFiles(p, r); } catch (error) { if (error?.quiet) continue; throw error; } // (an entry that cannot be read is not this design)
      if (sameDesign(files, theirs)) return null;
    }
    if (list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. The edits can't be kept as a draft.");
    const w = working(p), ids = new Set([...list(p).map(r => r.id), ...(w?.id ? [w.id] : [])]);
    // (A label is stored as every writer stores it: normalizeLetter.)
    const wanted = str(record?.letter) ? normalizeLetter(record.letter) : "", own = !!record?.id && !ids.has(record.id);
    const label = !!wanted && !labels(p).some(l => normalizeLetter(l) === wanted);
    const rec = {id: own ? record.id : newId(), letter: label ? wanted : nextLetter(p), status: "draft", date: own && record.date || today(date)};
    if (clean(record?.notes)) rec.notes = record.notes;
    if (own) { if (record.from) rec.from = record.from; if (record.fromId) rec.fromId = record.fromId; }
    else if (record?.letter) { rec.from = record.letter; if (record.id) rec.fromId = record.id; }
    const enc = store(p, {revision: rec}, {files});
    const others = new Set();
    for (const r of list(p)) reach(p.revisionStore, r.root, others);
    const mine = [...reach(p.revisionStore, enc.root)].filter(h => !others.has(h));
    const entry = {...rec, root: enc.root, assets: enc.assets, stored: {chunks: mine.length, bytes: mine.reduce((n, h) => n + p.revisionStore[h].length, 0)}};
    if (!Array.isArray(p.revisions)) p.revisions = [];
    p.revisions.push(entry);
    raiseMark(p, entry.letter);
    return entry;
  }
  // The label mark of the working record raised past a label given elsewhere (a kept draft).
  function raiseMark(p, label) {
    const w = working(p);
    if (!w || w.legacy || !str(label)) return;
    const top = higher(higher(w.issued, w.letter), label);
    if (top && top.toUpperCase() !== w.letter.toUpperCase() && top !== w.issued) p.revision = {...w, issued: top};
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
  function reconcile({base = [], disk = [], local = [], follow = false, working: open, here} = {}) {
    const key = list => new Map((Array.isArray(list) ? list : []).filter(plain).map(r => [r.id, r]));
    const B = key(base), D = key(disk), L = key(local), same = (x, y) => canon(x ?? null) === canon(y ?? null);
    const work = (l, b) => !b || l.root !== b.root || b.status === "draft" && l.status !== "draft";
    const what = (l, b) => !l ? "delete" : l.letter !== b?.letter ? "relabel" : "status change";
    const out = [], kept = [], dropped = [], gone = [], fromHere = new Set();
    const take = (r, local) => { out.push(r); if (local) fromHere.add(r); };
    for (const [id, d] of D) {
      const b = B.get(id), l = L.get(id);
      if (l) {
        if (same(l, b) || same(l, d) || l.root === d.root && l.status === d.status && l.letter === d.letter) take(d);
        else if (same(d, b)) { if (follow && !work(l, b)) { take(d); dropped.push({what: what(l, b), letter: b.letter}); } else take(l, true); }
        else {
          take(d);
          if (work(l, b)) { const copy = {...l, id: newId(), from: l.letter, fromId: l.id}; take(copy, true); kept.push({entry: copy, was: l.letter}); }
          else dropped.push({what: what(l, b), letter: (b || l).letter});
        }
      } else if (b && same(d, b) && !follow) continue; // deleted here, unchanged on disk
      else { take(d); if (b && id !== here) dropped.push({what: "delete", letter: b.letter}); }
    }
    for (const [id, l] of L) {
      if (D.has(id)) continue;
      const b = B.get(id);
      if (b && !work(l, b)) { gone.push(b); continue; }
      take(l, true);
      if (follow || b) kept.push({entry: l, was: l.letter});
    }
    for (const [id, b] of B) if (!D.has(id) && !L.has(id)) void id, void b; // deleted on both sides
    // Ids: an entry from here that has the id of the folder's open draft is this window's copy of it: a new id.
    for (const [i, r] of out.entries()) {
      if (!fromHere.has(r) || !open || open.id !== r.id || open.status !== "draft") continue;
      const copy = {...r, id: newId(), from: r.letter, fromId: r.id};
      out[i] = copy; fromHere.add(copy);
      const k = kept.find(x => x.entry === r);
      if (k) k.entry = copy; else kept.push({entry: copy, was: r.letter});
    }
    // Labels: one an entry from here shares with another live entry takes the next label.
    const project = {revision: open ? {...open} : undefined, revisions: out};
    for (const r of out) {
      if (!fromHere.has(r)) continue;
      const others = [...out.filter(x => x !== r).map(x => x.letter), project.revision?.letter].filter(str).map(x => x.toUpperCase());
      if (!others.includes(String(r.letter).toUpperCase())) continue;
      const was = r.letter, i = out.indexOf(r), next = {...r, letter: nextLetter({...project, revisions: out.filter(x => x !== r)})};
      out[i] = next; fromHere.add(next);
      const k = kept.find(x => x.entry === r);
      if (k) k.entry = next; else kept.push({entry: next, was});
    }
    return {list: out, kept, dropped, gone};
  }
  const draftOf = (p, ref) => {
    const r = find(p, ref) || missing(p, ref);
    if (r.status !== "draft") fail("Rev " + r.letter + " is " + statusLabel(r.status).toLowerCase() + ", not a draft. Start a new draft from it instead.");
    return r;
  };
  // Open a parked draft: the open draft is parked first. One step for the caller's undo.
  function switchTo(p, ref, opts = {}) {
    const target = draftOf(p, ref), owners = new Map(), design = designOf(p, target.id, owners);
    // A design under no revision is kept as a draft before the draft's design replaces it.
    if (!working(p) || working(p).legacy) start(p, {date: opts.date});
    park(p, opts);
    // (The draft's design put back whole, as Undo does: its locked objects take their state there; Waffle.locks.)
    G.Waffle?.locks?.automatic?.("restored");
    adopt(p, design);
    restored(p, owners);
    p.revisions = p.revisions.filter(r => r.id !== target.id);
    const mark = issuedWith(p, target.letter);
    p.revision = {id: target.id, letter: target.letter, status: "draft", date: target.date, ...mark};
    if (target.notes) p.revision.notes = target.notes;
    if (target.from) p.revision.from = target.from;
    if (target.fromId) p.revision.fromId = target.fromId;
    return p.revision;
  }
  // A new draft. ref: a revision (id or letter) to start from; omitted, the working design. An open draft is parked.
  function newFrom(p, ref, opts = {}) {
    // From the open draft is from the working design: it is parked, and the new draft starts from its design.
    const w = working(p), src = ref == null || ref === "" || ref === "working" || !find(p, ref) && isOpen(p, ref) ? null : find(p, ref) || missing(p, ref);
    if (!w && !src) return start(p, opts);
    // A design under no revision is kept as a draft before a revision's design replaces it.
    if (src && (!w || w.legacy)) { start(p, {date: opts.date}); return newFrom(p, src.id, opts); }
    const owners = new Map(), design = src ? designOf(p, src.id, owners) : null;
    // The label is checked before the open draft is parked: a refused label changes nothing.
    const letter = checkLetter(p, opts.letter || nextLetter(p), isDraft(w) ? undefined : "working"), mark = issuedWith(p, letter);
    park(p, opts);
    // (The design put back whole, as Undo does: a locked object takes the revision's state; Waffle.locks.)
    if (design) { G.Waffle?.locks?.automatic?.("restored"); adopt(p, design); restored(p, owners); }
    const origin = src || (w && !w.legacy ? w : null);
    p.revision = {id: newId(), letter, status: "draft", date: today(opts.date), ...mark};
    if (origin) { p.revision.from = origin.letter; if (origin.id) p.revision.fromId = origin.id; }
    if (clean(opts.notes)) p.revision.notes = cut(String(opts.notes), LIMIT.notes);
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
    if (ref === "working" || ref == null) {
      if (!isDraft(w)) fail("Only a draft's label can change.");
      const l = checkLetter(p, letter, "working");
      p.revision = {...w, letter: l, ...issuedWith(p, l)};
      return p.revision;
    }
    const r = draftOf(p, ref);
    r.letter = checkLetter(p, letter, r);
    if (working(p)) p.revision = {...working(p), ...issuedWith(p, r.letter)};
    return r;
  }
  // Release a parked draft where it is: its snapshot, marked released, replaces its root.
  function freezeEntry(p, ref, opts = {}) {
    const r = draftOf(p, ref), date = today(opts.date), design = designOf(p, r.id);
    if (opts.notes != null) { const text = cut(String(opts.notes), LIMIT.notes); if (text.trim()) r.notes = text; else delete r.notes; }
    design.revision = {id: r.id, letter: r.letter, status: "released", date, ...(r.notes ? {notes: r.notes} : {}), ...(r.from ? {from: r.from} : {})};
    // Its files are the ones it was parked with; only the revision record changes.
    const parked = decode(p.revisionStore, r.root);
    const enc = store(p, design, {files: {manifestPath: parked.manifestPath, files: [...parked.files].map(([path, bytes]) => ({path, bytes}))}});
    Object.assign(r, {date, root: enc.root, assets: enc.assets, stored: enc.stored});
    return released(r, opts);
  }
  // Released <-> Obsolete. A released snapshot never changes; only its status label does.
  function setStatus(p, ref, status) {
    if (!["released", "obsolete"].includes(status)) fail("A frozen revision is released or obsolete.");
    const r = find(p, ref) || missing(p, ref);
    r.status = status;
    const w = working(p);
    if (w && !w.legacy && w.letter === r.letter && w.status !== "draft") p.revision = {...w, status};
    return r;
  }
  // The rule every writer keeps (proposals, MCP, the app's save, the folder writer): a frozen revision (released,
  // obsolete, or a status from a newer Waffle) is never deleted and never changes, except its status between released
  // and obsolete. before, after: revision lists. New revisions come from freeze; this does not judge them.
  // The letters of the revisions an edit releases (released or obsolete in after, not before): an edit that makes one
  // seals Undo (editor.js sealHistory), so its confirmation says so first (revisions-ui.js sealWarning).
  function releasesAdded(before, after) {
    const frozen = new Set((Array.isArray(before) ? before : []).filter(r => plain(r) && r.status !== "draft").map(r => r.id));
    return (Array.isArray(after) ? after : []).filter(r => plain(r) && r.status !== "draft" && !frozen.has(r.id)).map(r => String(r.letter));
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
  // Revisions this build cannot show, with the reason: records a newer Waffle wrote (format-2-model.js), and revisions
  // whose chunk pack is missing or damaged (folder-project.js). [{id?, letter, reason}]
  const unavailable = p => Array.isArray(p?.revisionsUnavailable) ? p.revisionsUnavailable : [];
  // A recovered draft's revisions against the folder's saved ones: every saved frozen revision stays as saved (the draft
  // may only have changed its status, released or obsolete), one saved after the draft was written is added, and one
  // only the draft names whose chunks neither the folder nor the draft still holds is left out, so the rest saves.
  // Returns the letters left out.
  function recover(p, saved = []) {
    const frozen = new Map(saved.filter(r => plain(r) && r.status !== "draft").map(r => [r.id, r]));
    const both = s => ["released", "obsolete"].includes(s);
    const store = plain(p.revisionStore) ? p.revisionStore : {}, out = [], seen = new Set(), left = [];
    for (const r of list(p)) {
      const s = frozen.get(r.id);
      if (s) { seen.add(r.id); out.push(both(r.status) && both(s.status) ? {...s, status: r.status} : s); continue; }
      try { reach(store, r.root, new Set(), true); out.push(r); } catch { /* silent: probe (its chunks are gone: left out, and said) */ left.push(r.letter); }
    }
    for (const [id, s] of frozen) if (!seen.has(id)) out.push(s);
    if (out.length || Array.isArray(p.revisions)) p.revisions = out;
    return left;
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
  // skip: revisions that are unavailable (their pack missing or damaged): they keep their saved packs as they are.
  // FAN: the packs a revision may read after a save. One that would read more has its chunks written again into the
  // save's new packs, so it reads those alone (bounded work: one revision's design). The reader takes 64 (format-2-model.js).
  const FAN = 32;
  function packPlan(p, packs = [], skip = new Set(unavailable(p).map(x => x.id))) {
    const entries = list(p).filter(r => !skip.has(r.id)), live = new Set(), reached = new Map();
    if (entries.length) loaded(p);
    for (const r of entries) { const own = reach(p.revisionStore, r.root, new Set(), true); reached.set(r.id, own); for (const h of own) live.add(h); }
    const lineBytes = h => h.length + (p.revisionStore[h]?.length ?? 0) + 2;
    const keep = [], drop = [], covered = new Set(), kept = [];
    for (const pack of packs) {
      let bytes = 0, all = 0;
      for (const h of pack.hashes) { const n = lineBytes(h); all += n; if (live.has(h)) bytes += n; }
      if (bytes && 2 * bytes >= all) { keep.push(pack.ref); kept.push(pack); for (const h of pack.hashes) covered.add(h); }
      else drop.push(pack.ref);
    }
    const fresh = new Set([...live].filter(h => !covered.has(h))), byEntry = {};
    const sets = kept.map(pack => pack.set ??= new Set(pack.hashes));
    for (const [id, own] of reached) {
      let keepIn = kept.filter((pack, i) => [...own].some(h => sets[i].has(h))).map(pack => pack.ref.sha256);
      if (keepIn.length + 1 > FAN) { for (const h of own) fresh.add(h); keepIn = []; }
      byEntry[id] = {keep: keepIn, fresh: !keepIn.length || [...own].some(h => fresh.has(h))};
    }
    const chunks = [...fresh].sort().map(h => [h, p.revisionStore[h]]);
    return {chunks, keep, drop, entries: byEntry};
  }
  // Drop chunks no revision uses (after an undo or a hand edit). Returns the count removed.
  function gc(p) {
    if (!plain(p.revisionStore)) return 0;
    const keep = new Set();
    for (const r of list(p)) reach(p.revisionStore, r.root, keep);
    let n = 0;
    for (const k of Object.keys(p.revisionStore)) if (!keep.has(k)) { delete p.revisionStore[k]; n++; }
    if (!list(p).length && !Object.keys(p.revisionStore).length) delete p.revisionStore;
    return n;
  }
  // What the revisions keep: the sum of what each added when it was frozen (its stored record), so it reads the same
  // before a folder project's chunks are read.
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
  // owners: a Map to fill with a revision's documents as read (readSnapshot); working: the design's files as a save
  // would leave them (folder-project.js designFiles), when the caller has them.
  function designOf(p, ref = "working", owners, working) {
    if (ref === "working" || ref == null) {
      if (!G.WaffleFormat2Model) return JSON.parse(JSON.stringify(designPart(p)));
      const snap = snapshot(p, designPart(p), null, working);
      return model().projectOfFiles(new Map(snap.files.map(f => [f.path, f.bytes])), snap.manifestPath);
    }
    if (!find(p, ref) && isOpen(p, ref)) return designOf(p, "working", owners, working);
    const r = find(p, ref) || missing(p, ref);
    const away = unavailable(p).find(x => x.id === r.id);
    if (away) fail("Rev " + r.letter + " is unavailable: " + away.reason);
    return readSnapshot(loaded(p).revisionStore, r.root, owners);
  }
  const labelOf = (p, ref) => {
    if (ref === "working" || ref == null) { const w = working(p); return w ? "Rev " + w.letter + (w.status === "draft" ? " (open draft)" : " (working)") : "Working design"; }
    const r = find(p, ref); return r ? "Rev " + r.letter + " · " + statusLabel(r.status) + " " + r.date : String(ref);
  };
  // Two sides for WaffleDiff.compare / WaffleDiffView.start: older first unless told otherwise.
  function compare(p, a, b = "working", {working} = {}) {
    const before = designOf(p, a, undefined, working), after = designOf(p, b, undefined, working);
    return {before, after, from: labelOf(p, a), to: labelOf(p, b)};
  }
  function fields(p) {
    const w = working(p);
    if (!w) return {};
    return {Revision: w.letter, RevisionStatus: statusLabel(w.status), RevisionDate: w.date || "", RevisionNotes: w.notes || "", RevisionFrom: w.from || ""};
  }
  // Bill of materials for a variant (and optionally a frozen revision): grouped lines.
  function bom(p, {variant, revision} = {}) {
    let design = revision ? designOf(p, revision) : p;
    if (revision) design = {...design, variants: design.variants, activeVariant: p.activeVariant};
    const V = G.WaffleVariants, B = G.WaffleBOM;
    let v = null;
    if (V) v = V.current(design, variant);
    const lines = new Map(), notFitted = [];
    const add = (ref, comment, footprint, mpn, manufacturer) => {
      const k = [comment, footprint, mpn].join("\u0001");
      let l = lines.get(k);
      if (!l) { l = {comment, footprint, mpn, manufacturer, designators: []}; lines.set(k, l); }
      l.designators.push(ref);
    };
    if (B?.collect) {
      const c = B.collect(design, {variant: v ? v.id : variant === undefined ? undefined : null});
      for (const e of c.parts) add(e.ref, clean(e.comment), clean(e.footprint), clean(e.mpn), clean(e.manufacturer));
      for (const e of c.dnp || []) notFitted.push(e.ref);
    } else if (V) {
      const res = V.resolve(design, v ? v.id : null);
      for (const row of V.rows(design)) {
        const r = res[row.keys[0]];
        if (!r) continue;
        if (!r.fitted) { notFitted.push(row.ref); continue; }
        const mpn = Object.entries(r.params).find(([k]) => /^(mpn|manufacturer part number|part number)$/i.test(k))?.[1] || "";
        const man = Object.entries(r.params).find(([k]) => /^manufacturer$/i.test(k))?.[1] || "";
        add(row.ref, clean(r.value), row.footprint, clean(mpn), clean(man));
      }
    } else fail("The bill of materials needs variants.js.");
    const out = [...lines.values()].map(l => ({...l, designators: l.designators.sort(natural), quantity: l.designators.length}))
      .sort((a, b) => natural(a.designators[0], b.designators[0]));
    return {variant: v ? {id: v.id, name: v.name} : null, revision: revision ? labelOf(p, revision) : labelOf(p, "working"),
      lines: out, parts: out.reduce((n, l) => n + l.quantity, 0), notFitted: notFitted.sort(natural)};
  }
  function summary(p) {
    const w = working(p), s = storeStats(p);
    return {working: w ? {letter: w.letter, status: w.status, date: w.date || null, from: w.from || null, notes: w.notes || "", locked: locked(p)} : null,
      next: nextLetter(p), store: s, ...(unavailable(p).length ? {unavailable: unavailable(p).map(x => ({letter: x.letter, reason: x.reason}))} : {}),
      revisions: list(p).map(r => ({id: r.id, letter: r.letter, status: r.status, date: r.date, released: r.released || null, from: r.from || null, notes: r.notes || "",
        stored: r.stored || null, outputs: r.outputs || null, checks: (r.checks || []).map(c => ({id: c.id, status: c.status})), overrides: (r.overrides || []).length}))};
  }
  // "<project>-outputs/<rev>": the stem of the saved project's file (its folder session's manifest, as the MCP server
  // names it), else the project name.
  const fileStem = () => { const f = G.WaffleNavHost?.folderProject?.()?.manifestPath; return f ? String(f).split("/").pop().replace(/\.(?:waffle|atrium)$/i, "") : null; };
  const outputsFolder = (p, letter, stem = fileStem()) => String(stem || p?.name || "Project").replace(/[^\w.-]+/g, "_") + "-outputs/" + String(letter).replace(/[^\w.-]+/g, "_");

  // ------------------------------------------------------------ the read-only gate (editor.js)
  let allowing = 0, noticeAt = 0;
  function allow(fn) { allowing++; try { return fn(); } finally { allowing--; } }
  function message(p) {
    const w = working(p);
    return "Rev " + w.letter + " is " + statusLabel(w.status).toLowerCase() + " and read-only. Project › Start a new revision… starts Rev " + nextLetter(p) + ".";
  }
  // true: refuse this edit (the working revision is frozen). Notifies at most every 1.5 s (quiet: never).
  function guard(p, quiet) {
    if (allowing || !locked(p)) return false;
    if (quiet) return true;
    const now = Date.now();
    if (now - noticeAt > 1500) {
      noticeAt = now;
      try { if (G.WaffleRevisionsUI?.blocked) G.WaffleRevisionsUI.blocked(p); else G.WaffleNavHost?.info?.(message(p)); } catch { /* notice only */ }
    }
    return true;
  }

  // ------------------------------------------------------------ headless (mcp/commands.py run_command)
  const checksOf = (p, a) => {
    const R = G.WaffleRelease, J = G.WaffleOutputJobs;
    if (!R || !J) return {checks: [], ran: false};
    const job = a.job || J.list(p)[0]?.name || "Generic fab + assembly";
    const pre = R.preflight(p, job, {variants: a.variants, unsaved: false, git: {available: false}});
    return {checks: pre.checks.filter(c => c.id !== "git"), ran: true, job};
  };
  // host.page: the caller's pager (items, total, next_offset).
  function headless(name, p, a = {}, host = {}) {
    switch (name) {
      case "list_revisions": return summary(p);
      case "variant_bom": {
        const r = bom(p, {variant: a.variant, revision: a.revision});
        const w = (host.page || (x => ({items: x, next_offset: null})))(r.lines, {offset: a.offset || 0, limit: a.limit || 200});
        return {variant: r.variant?.name || "base design", revision: r.revision, total: r.parts, count: r.lines.length,
          lines: w.items, next_offset: w.next_offset, not_fitted: r.notFitted};
      }
      case "compare_revisions": {
        const D = G.WaffleDiff || fail("Comparing revisions needs diff.js.");
        const c = compare(p, a.before, a.after || "working");
        const res = D.compare(c.before, c.after, {validate: false, geometry: false});
        return {from: c.from, to: c.to, identical: res.summary.identical, total: res.summary.total, text: res.summary.text,
          headline: res.summary.headline, bySeverity: res.summary.bySeverity, ...(a.format === "markdown" ? {markdown: D.toMarkdown(res, {title: "Revision comparison", from: c.from, to: c.to, limit: 200})} : {})};
      }
      case "new_revision": {
        const before = working(p), parked = isDraft(before);
        const w = newFrom(p, a.from, {letter: a.letter, notes: a.notes});
        return {before: before ? before.letter + " (" + before.status + ")" : null, working: w.letter, status: w.status, from: w.from || null,
          ...(parked ? {parked: before.letter} : {})};
      }
      case "switch_revision": {
        const before = working(p), parked = isDraft(before), w = switchTo(p, a.revision);
        return {working: w.letter, status: w.status, ...(parked ? {parked: before.letter} : {})};
      }
      case "delete_revision": { const r = remove(p, a.revision); return {deleted: r.letter}; }
      case "release_revision": {
        // revision: a parked draft, released where it is; its checks run on its own design. Omitted: the open draft.
        // (Naming the open draft releases it, as omitting the name does.)
        const named = a.revision == null || a.revision === "" || !find(p, a.revision) && isOpen(p, a.revision) ? null : find(p, a.revision) || missing(p, a.revision);
        const parked = named && named.id !== working(p)?.id && named.status === "draft" ? named : null;
        if (named && !parked && named.status !== "draft") fail("Rev " + named.letter + " is already " + statusLabel(named.status).toLowerCase() + ".");
        const pre = checksOf(parked ? designOf(p, parked.id) : p, a);
        const R = G.WaffleRelease;
        const blocked = R && pre.ran ? R.blocking(pre.checks, a.overrides || []) : [];
        if (blocked.length) fail("Release blocked by failed checks: " + blocked.map(c => c.label + " (" + c.summary + ")").join("; ") + ". Fix them or pass overrides with a reason.");
        const w = working(p), letter = parked ? parked.letter : w && !w.legacy ? w.letter : a.letter || nextLetter(p);
        const opts = {notes: a.notes, letter, checks: pre.checks, overrides: a.overrides, outputs: outputsFolder(p, letter) + "/"};
        const entry = parked ? freezeEntry(p, parked.id, opts) : freeze(p, opts);
        return {revision: entry.letter, status: entry.status, date: entry.date, stored: entry.stored, checks: pre.checks.map(c => ({id: c.id, status: c.status, summary: c.summary})),
          checks_ran: pre.ran, outputs: {tool: "release", args: {job: pre.job || "Generic fab + assembly", revision: entry.letter, output_dir: String(entry.letter).replace(/[^\w.-]+/g, "_"), mode: "write"},
            note: "output_dir is relative to <project>-outputs/, so the files land in <project>-outputs/" + entry.letter + "/."}};
      }
      case "set_revision_status": { const r = setStatus(p, a.revision, a.status); return {revision: r.letter, status: r.status}; }
      case "variant_edit": {
        const V = G.WaffleVariants || fail("Variants need variants.js.");
        if (locked(p)) fail(message(p));
        // Designators are resolved whatever the operation: one that names no component is refused, never ignored.
        const rowOf = ref => V.rows(p).find(r => r.ref.toUpperCase() === String(ref).toUpperCase()) || fail("designators: The project has no component " + ref + ". list_components lists the components with their designators.");
        const rows = (a.designators || []).map(rowOf);
        if (a.op === "create") { const v = V.create(p, {name: a.name, description: a.description, from: a.from}); return {variant: v.name, id: v.id}; }
        const v = V.find(p, a.variant) || fail("The project has no variant " + a.variant + ".");
        if (a.op === "rename") { V.rename(p, v.id, {name: a.name ?? v.name, description: a.description ?? v.description}); return {variant: v.name, id: v.id}; }
        if (a.op === "delete") { V.remove(p, v.id); return {deleted: v.name}; }
        if (a.op === "set_parts") {
          const keys = rows.flatMap(row => row.keys);
          const change = a.reset ? {reset: true} : a.fitted != null ? {fitted: a.fitted} : a.alternate !== undefined ? {alternate: a.alternate} : a.params !== undefined ? {params: a.params} : fail("Say what to set: fitted, alternate, params or reset.");
          V.setParts(p, v.id, keys, change);
          return {variant: v.name, designators: a.designators, set: Object.keys(change)[0]};
        }
        fail("Unknown variant operation " + a.op + ".");
      }
    }
    fail("Unknown revisions command " + name + ".");
  }

  // ------------------------------------------------------------ editor wiring
  // The UI module (revisions-ui.js) adds the panel, the status-bar chip and the banner.
  function install(h) {
    const L = G.WaffleLazy, want = () => { const p = h.project?.(); if (p && (p.revision != null || p.revisions != null)) L?.need?.("WaffleRevisionsUI").catch(() => {}); };
    want();
    h.on?.("change", want);
  }
  if (typeof document !== "undefined") G.WaffleNavCommon?.ready?.(install);

  return Object.freeze({LIMIT, ALPHABET, META, STATUS, sha256, chunkHash, canon, encode, decode, reach, working, list, find, locked, statusLabel, normalizeLetter, nextLetter, letterAt,
    validate, start, setNotes, frozenDesign, freeze, newFrom, switchTo, remove, relabel, freezeEntry, setStatus, gc, packPlan, snapshot, readSnapshot, snapshotReadable, provideDesignFiles, releasesAdded, fromLabel, keepDraft, sameDesign, reconcile, raiseMark, checkHistory, checkChunks, unavailable, recover, NOT_LOADED, storeStats, designOf, labelOf, compare, fields, bom, summary, outputsFolder,
    allow, guard, message, headless});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleRevisions;
