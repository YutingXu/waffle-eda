"use strict";
if (!globalThis.WaffleSHA256 && typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
// Board revisions (WaffleRevisionStore) and placement revision/variant selection (WaffleProjectSelection).
globalThis.WaffleRevisionStore = (() => {
  const G = globalThis;
  const {LIMIT, STATUS, working, workingCopies, carryDraft, list, find, isDraft, isOpen, locked, releasedIds, newReleases, statusLabel, normalizeLetter, fromLabel, fields, checkDraftId, validate} = G.WaffleRevisionRecord;
  const ALPHABET = "ABCDEFGHJKLMNPRTUVWY", RUN_LINES = 64, RUN_BYTES = 16384, SEP = "\u001e", PIECE = 1 << 20, FAN = 32;
  const META = new Set([...G.WaffleRevisionRecord.history, "releases", "releaseDescriptors", "activeVariant", "review", "atriumCompat", "ui", "view", "history", "variantApplied"]);
  const KEEP = new Set([...META, "id", "name", "format", "version", "formatVersion", "revision", "blobs", "source", "sourceDrillPlots"]);
  const NOT_LOADED = "The frozen revisions are not loaded yet. Open Board revisions, or try again.";
  const utf8 = new TextEncoder(), text8 = new TextDecoder("utf-8", {fatal: true}), fileChunks = new WeakMap(), written = new WeakMap();
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v), str = v => typeof v === "string", own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const fail = m => { throw Object.assign(Error(m), {quiet: true}); }, clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const today = d => (d instanceof Date ? d : d ? new Date(d) : new Date()).toISOString().slice(0, 10);
  const newId = () => G.Waffle?.id?.() || "rev-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const sha256 = t => G.WaffleSHA256.text(t), chunkHash = t => sha256(t).slice(0, 32), fingerprint = d => sha256(JSON.stringify(d));
  const cutAt = (s, n) => s.length <= n ? s.length : n - (s.charCodeAt(n - 1) >= 0xd800 && s.charCodeAt(n - 1) <= 0xdbff ? 1 : 0), cut = (s, n) => s.slice(0, cutAt(s, n));
  const model = () => G.WaffleFormat2Model || fail("Board revisions need the native project format (format-2-model.js).");
  const ownerError = (exp, act) => exp && exp !== act ? "The frozen copy belongs to a different project." : null;
  const canon = v => v === null || typeof v !== "object" ? (v === undefined || typeof v === "function" ? "null" : JSON.stringify(v))
    : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]"
    : "{" + Object.keys(v).filter(k => v[k] !== undefined && typeof v[k] !== "function").sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  const fnv = t => { let h = 2166136261; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619); return h >>> 0; };

  function encode(snap, have) {
    const chunks = new Map(), put = text => {
      if (text.isWellFormed?.() === false) fail("A part of this design is not valid text and can't be stored as a revision.");
      const h = chunkHash(text); if (!chunks.has(h) && !own(have, h)) chunks.set(h, text); return h;
    };
    const files = snap.files.map(({path, bytes}) => {
      const known = fileChunks.get(bytes); if (known?.path === path && (own(have, known.hash) || chunks.has(known.hash))) return known.hash;
      const text = text8.decode(bytes), ends = text.endsWith("\n"), lines = (ends ? text.slice(0, -1) : text).split("\n"), runs = [];
      let run = [], size = 0; const flush = () => { if (run.length) runs.push(put("r" + run.join(SEP))); run = []; size = 0; };
      for (let line of lines) {
        if (line.includes(SEP)) fail("A native line holds a raw control character: " + path + " can't be stored.");
        if (line.length > PIECE) { flush(); while (line.length > PIECE) { const n = cutAt(line, PIECE); runs.push(put("p" + line.slice(0, n))); line = line.slice(n); } }
        run.push(line); size += line.length; if (run.length >= RUN_LINES || size >= RUN_BYTES || (fnv(line) & 15) === 15) flush();
      }
      flush(); const hash = put("f" + canon({n: ends, p: path, r: runs})); fileChunks.set(bytes, {path, hash}); return hash;
    });
    return {root: put("s" + canon({a: snap.refs || [], f: files, m: snap.manifestPath})), chunks};
  }
  const checkManifest = seen => { if (seen) fail("The revision has a duplicate project manifest."); };
  function decode(store, root, {verify = true} = {}) {
    const get = h => {
      const t = str(h) && own(store, h) ? store[h] : null;
      if (!str(t)) fail("The revision store is missing a chunk (" + String(h).slice(0, 12) + "). This revision can't be read.");
      if (verify && chunkHash(t) !== h) fail("The revision store is damaged (chunk " + h.slice(0, 12) + " does not match its hash). This revision can't be read.");
      return t;
    };
    const read = (h, tag) => { const t = get(h); if (t[0] !== tag) fail("The revision store is damaged (unexpected chunk " + h.slice(0, 12) + ")."); return JSON.parse(t.slice(1)); };
    const snap = read(root, "s"), files = new Map();
    for (const h of snap.f) {
      const file = read(h, "f"), lines = []; if (file.p === snap.m) checkManifest(files.has(file.p));
      let pending = "";
      for (const r of file.r) {
        const t = get(r); if (t[0] === "p") { pending += t.slice(1); continue; }
        if (t[0] !== "r") fail("The revision store is damaged (unexpected chunk " + r.slice(0, 12) + ").");
        const run = t.slice(1).split(SEP); run[0] = pending + run[0]; pending = ""; for (const line of run) lines.push(line);
      }
      if (pending) fail("The revision store is damaged (a line's last piece is missing).");
      files.set(file.p, utf8.encode(lines.join("\n") + (file.n ? "\n" : "")));
    }
    return {manifestPath: snap.m, files, refs: snap.a || []};
  }
  function reach(store, root, into = new Set(), strict = false) {
    for (const stack = [root]; stack.length;) {
      const h = stack.pop(); if (into.has(h)) continue;
      if (!str(store?.[h])) { if (strict) fail("The revision store is missing a chunk (" + String(h).slice(0, 12) + "). The frozen revisions can't be saved."); continue; }
      into.add(h); const t = store[h];
      if (t[0] === "s") stack.push(...JSON.parse(t.slice(1)).f); else if (t[0] === "f") stack.push(...JSON.parse(t.slice(1)).r);
    }
    return into;
  }
  function remember(doc, key, entry) { const m = written.get(doc) ?? written.set(doc, new Map()).get(doc); m.delete(key); m.set(key, entry); while (m.size > 4) m.delete(m.keys().next().value); }
  function fromFiles(given, record, projectId) {
    const M = model(), F = G.WaffleFormat2, refs = new Map(), files = []; let manifestId;
    for (const {path, bytes} of given.files) {
      let file = null, out = bytes;
      try { file = M.parse(bytes, path === given.manifestPath ? {kind: "project"} : {}); }
      catch (err) { if (path === given.manifestPath || err?.code !== "invalid-format" && !/Unknown native file kind/.test(err?.message)) throw err; files.push({path, bytes}); continue; }
      if (path === given.manifestPath) {
        checkManifest(manifestId); manifestId = file.header.id;
        file = M.designManifest(file); if (record) file = M.withRevisionRecord(file, record); out = F.serialize(file);
      }
      for (const r of M.dependencies(file)) if (r.kind === "asset" || r.kind === "model") refs.set(r.sha256 + " " + r.mediaType, {byteLength: r.byteLength, mediaType: r.mediaType, sha256: r.sha256});
      files.push({path, bytes: out});
    }
    if (!manifestId) fail("The revision is missing its project manifest.");
    const err = ownerError(projectId, manifestId); if (err) fail(err);
    return {manifestPath: given.manifestPath, files, refs: [...refs.values()].sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : a.mediaType < b.mediaType ? -1 : 1), payloads: given.payloads, owners: []};
  }
  function snapshot(p, design, saved, files) {
    if (files) return fromFiles(files, design.revision, p.id || design.id);
    const snap = model().revisionFiles(design, {reuse: doc => {
      const key = fingerprint(doc), hit = written.get(doc)?.get(key); if (hit) return hit;
      const kept = saved?.get?.(doc.id); if (kept) remember(doc, key, kept); return kept || null;
    }});
    for (const {doc, bytes, refs} of snap.owners) remember(doc, fingerprint(doc), {bytes, refs});
    return snap;
  }
  function markChunks(p) { const before = ["revisionStore", "revisionAssets"].map(k => [k, own(p, k), p[k], plain(p[k]) ? new Set(Object.keys(p[k])) : null]);
    return () => { for (const [k, had, val, keys] of before) { if (!had) { delete p[k]; continue; } p[k] = val;
      if (keys) for (const h of Object.keys(val)) if (!keys.has(h)) delete val[h]; } }; }
  const packDesign = (p, design, {saved, files} = {}) => { if (!p.id) design.id = newId(); return {id: design.id, ...pack(p, snapshot(p, design, saved, files))}; };
  function pack(p, snap) {
    if (!p.id && list(p).length) fail("The project ID is missing. Restore the original project before adding to its revision history.");
    const enc = encode(snap, p.revisionStore);
    for (const t of enc.chunks.values()) if (t.length > LIMIT.chunk) fail("A part of this design is too large to store as a revision.");
    return {root: enc.root, chunks: enc.chunks, refs: snap.refs, assets: (snap.payloads || []).map(x => [x.path, {mediaType: x.mediaType, data: G.WaffleBase64.encode(x.bytes)}])};
  }
  function keep(p, {id, root, chunks, refs, assets}) {
    if (!plain(p.revisionStore)) p.revisionStore = {};
    let bytes = 0; for (const [h, t] of chunks) { p.revisionStore[h] = t; bytes += t.length; }
    if (assets.length) { if (!plain(p.revisionAssets)) p.revisionAssets = {}; for (const [path, x] of assets) p.revisionAssets[path] = x; }
    if (id) p.id ||= id;
    return {root, stored: {chunks: chunks.size, bytes}, assets: refs};
  }
  const store = (p, design, opts) => keep(p, packDesign(p, design, opts)), storeSnapshot = (p, snap) => keep(p, pack(p, snap));
  function unsavedCopy(before, after) { const saved = new Set(list(before).map(r => r.root)), waiting = new Set(Object.keys(after.revisionAssets || {}).filter(p => !own(before.revisionAssets || {}, p)));
    return waiting.size ? list(after).find(r => !saved.has(r.root) && model().revisionAssetPaths([r]).some(p => waiting.has(p))) : undefined; }
  function snapshotReadable(store, root, projectId) {
    try {
      const get = h => own(store, h) && str(store[h]) ? store[h] : fail("missing"), snap = JSON.parse(get(root).slice(1));
      let file; for (const h of snap.f) { const m = JSON.parse(get(h).slice(1)); if (m.p === snap.m) { checkManifest(file); file = m; } }
      if (!file) return "its frozen copy is damaged.";
      let head = ""; for (const h of file.r) { const t = get(h); if (t[0] === "p") { head += t.slice(1); continue; } head += t.slice(1).split(SEP)[0]; break; }
      const newer = () => "it was saved by a newer Waffle (format " + String(JSON.parse(head)?.formatVersion) + ").";
      let probe; try { probe = model().parse(utf8.encode(head + "\n"), {kind: "project"}); } catch (e) { if (/^unsupported-/.test(e?.code || "")) return newer(); throw e; }
      return probe.readOnly ? newer() : ownerError(projectId, probe.header.id);
    } catch { /* silent: probe (the answer is the reason) */ return "its frozen copy is damaged or incomplete."; }
  }
  const backedRevisions = store => { const checked = new Set(); return e => { try { reach(store, e.root, checked, true); return true; } catch { /* silent: probe (only this revision is unavailable) */ checked.clear(); return false; } }; };
  function checkSnapshots(project, store, {packsOf, failed, missingAssets, again}) {
    const backed = backedRevisions(store), was = unavailable(project), away = was.filter(x => !x.id), restore = " Restore the project's assets folder from Git or a backup; the other revisions work as usual.";
    for (const entry of project.revisions || []) {
      const whole = backed(entry), pack = !whole && failed?.size && packsOf[entry.id]?.find(ref => failed.has(ref.sha256));
      const gone = missingAssets?.size && (!again || was.some(x => x.id === entry.id)) && model().revisionAssetPaths([entry]).find(p => missingAssets.has(p));
      const reason = pack ? "its frozen copy (assets/" + pack.sha256.slice(0, 12) + "…) is " + failed.get(pack.sha256) + "." + restore
        : gone ? "an asset it names (" + gone.slice(0, 19) + "…) is missing." + restore
        : !whole ? "its frozen copy is incomplete: a part of it is in no pack the folder holds." + restore : snapshotReadable(store, entry.root, project.id);
      if (reason) away.push({id: entry.id, letter: entry.letter, reason, ...(!whole ? {lacks: "chunks"} : gone && {lacks: gone})});
    }
    if (away.length) project.revisionsUnavailable = away; else delete project.revisionsUnavailable;
  }
  const readSnapshot = (store, root, projectId, expected) => readDesign(decode(store, root), projectId, expected, {releasing: plain(expected) && !isDraft(expected)});
  function readDesign(snap, projectId, expected, {owners, releasing = false, startFrom} = {}) {
    const M = model(), onMember = owners && ((ref, file) => owners.set(ref.id, {bytes: snap.files.get(ref.path),
      refs: M.dependencies(file).filter(r => r.kind === "asset" || r.kind === "model").map(({sha256, mediaType, byteLength, kind}) => ({sha256, mediaType, byteLength, kind}))}));
    const design = M.projectOfFiles(snap.files, snap.manifestPath, {onMember}), err = ownerError(projectId, design.id); if (err) fail(err);
    const record = working(design), entry = plain(expected) ? expected : null, letter = entry ? entry.letter : expected;
    if (isDraft(entry) && !isDraft(record)) fail("Rev " + letter + " does not point to a parked draft.");
    if (entry && !isDraft(entry) && !["released", "obsolete"].includes(record?.status)) fail("Rev " + letter + "'s frozen copy is not released.");
    if (letter && record) {
      const renamed = normalizeLetter(record.letter) !== normalizeLetter(letter);
      if (record.id && entry ? record.id !== entry.id : renamed) {
        const copy = record.id && record.id === entry?.fromId && record.letter === entry.from;
        const recover = copy && startFrom && entry.released && entry.date === record.date && entry.notes === record.notes && !list(startFrom).some(r => r.id !== entry.id && r.root === entry.root);
        if (!copy || !isDraft(entry) && !recover) fail("Rev " + letter + " points to the frozen copy of Rev " + record.letter + "." + (copy ? " Try Start from in Board revisions to review it as a new draft." : ""));
        if (releasing) fail("Open Rev " + letter + " and review the copied draft before releasing it.");
      }
      if (isDraft(entry)) design.revision = revisionRecord(entry);
      else if (releasing && entry) checkReleaseRecord(entry, record);
      else if (renamed) design.revision = {...record, letter};
    }
    return design;
  }
  const restored = (p, owners) => { for (const doc of p.documents || []) { const o = owners.get(doc.id); if (o) remember(doc, fingerprint(doc), o); } };
  const loaded = p => list(p).length && !plain(p?.revisionStore) ? fail(NOT_LOADED) : p;
  function designPart(p) {
    const out = {}; for (const k of Object.keys(p || {})) if (!META.has(k) && p[k] !== undefined) out[k] = p[k];
    if (plain(out.revision) && out.revision.issued !== undefined) { const {issued, ...rec} = out.revision; void issued; out.revision = rec; }
    return out;
  }
  function letterIndex(l) {
    if (!/^[A-Z]{1,3}$/.test(l)) return -1;
    let n = 0; for (const c of l) { const i = ALPHABET.indexOf(c); if (i < 0) return -1; n = n * ALPHABET.length + i + 1; } return n - 1;
  }
  function letterAt(i) { let s = "", n = i + 1; while (n > 0) { s = ALPHABET[(n - 1) % ALPHABET.length] + s; n = Math.floor((n - 1) / ALPHABET.length); } return s; }
  const reserved = (p, ownId) => [...(Array.isArray(p?.releaseDescriptors) ? p.releaseDescriptors : []), ...unavailable(p).filter(x => !ownId || x.id !== ownId)].map(r => r?.letter).filter(str);
  const labels = p => [...list(p).map(r => r.letter), working(p)?.letter, working(p)?.issued, ...reserved(p)].filter(str).map(normalizeLetter).filter(Boolean);
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"});
  const validLabel = l => l.length <= LIMIT.letter && /^[A-Z0-9][A-Z0-9.\-]*$/.test(l);
  function nextLetter(p) {
    const all = labels(p), have = new Set(all), max = Math.max(-1, ...all.map(letterIndex));
    if (max < 0) {
      const nums = all.filter(l => /^\d+$/.test(l)).map(Number), top = nums.length ? String(Math.max(...nums)) : all.filter(l => /\d$/.test(l)).sort(natural).at(-1);
      if (top) { const [, head, n] = /^(.*?)(\d+)$/.exec(top); for (let k = +n + 1; validLabel(head + k); k++) if (!have.has(head + k)) return head + k; }
    }
    let i = max + 1; while (have.has(letterAt(i))) i++; return letterAt(i);
  }
  function higher(a, b) {
    if (!str(a) || !a) return b; if (!str(b) || !b) return a;
    const x = letterIndex(a.toUpperCase()), y = letterIndex(b.toUpperCase());
    return x >= 0 || y >= 0 ? (x >= y ? a : b) : (natural(a, b) >= 0 ? a : b);
  }
  const issuedWith = (p, letter) => { const top = higher(higher(working(p)?.issued, working(p)?.letter), letter);
    return top && top.toUpperCase() !== String(letter).toUpperCase() ? {issued: top} : {}; };
  function checkLetter(p, letter, except) {
    const l = normalizeLetter(letter), w = working(p);
    if (l.length > LIMIT.letter && !l.includes(" ")) fail("Rev " + l + " is longer than " + LIMIT.letter + " characters. Choose a shorter label.");
    if (!validLabel(l)) fail("A revision is a short label such as A, B or 2 (letters, digits, '.' or '-').");
    const taken = list(p).some(r => normalizeLetter(r.letter) === l && r !== except) || except !== "working" && !!w && !w.legacy && normalizeLetter(w.letter) === l ||
      reserved(p, except === "working" ? w?.id : except?.id).some(x => normalizeLetter(x) === l);
    if (taken) fail("Rev " + l + " already exists. Revisions are never reused; choose the next one (" + nextLetter(p) + ").");
    return l;
  }

  function draftRecord(letter, date, mark, notes, origin) {
    const rec = {id: newId(), letter, status: "draft", date, ...mark};
    if (origin) { rec.from = origin.letter; if (origin.id) rec.fromId = origin.id; }
    if (clean(notes)) rec.notes = cut(String(notes), LIMIT.notes);
    return rec;
  }
  function start(p, {letter, notes, date} = {}) {
    if (working(p) && !working(p).legacy) fail("Revision tracking has started already: this is Rev " + working(p).letter + ".");
    const l = checkLetter(p, letter || (working(p)?.legacy ? working(p).letter : null) || nextLetter(p), "working");
    return p.revision = carryDraft(p, draftRecord(l, today(date), issuedWith(p, l), notes));
  }
  function setNotes(p, notes) {
    const w = working(p); if (!w || w.legacy) fail("Start revision tracking first.");
    if (locked(p)) fail("Rev " + w.letter + " is " + statusLabel(w.status).toLowerCase() + ": its notes are frozen. Start the next revision to write new notes.");
    const text = cut(String(notes ?? ""), LIMIT.notes); if (text.trim()) p.revision.notes = text; else delete p.revision.notes; return p.revision;
  }
  const frozenDesign = (p, date) => { const w = working(p); return designPart({...p, revision: {...(w.legacy ? {letter: w.letter} : w), status: "released", date: today(date)}}); };
  const freeze = (p, opts) => applyFreeze(p, prepareFreeze(p, opts));
  function prepareFreeze(p, opts = {}) {
    loaded(p); const draft = {...p, revision: plain(p.revision) ? {...p.revision} : p.revision}; let w = working(draft);
    if (!w || w.legacy) w = start(draft, {letter: opts.letter || (w?.legacy ? w.letter : undefined), date: opts.date});
    if (w.status !== "draft") fail("Rev " + w.letter + " is already " + statusLabel(w.status).toLowerCase() + ". Start the next revision first.");
    checkLetter(p, w.letter, "working");
    if (list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. Rev " + w.letter + " can't be released.");
    if (opts.notes != null) setNotes(draft, opts.notes);
    const date = today(opts.date); w.id ||= newId(); checkDraftId(p, w);
    const design = frozenDesign(draft, date), entry = released({id: w.id, letter: w.letter, date}, opts);
    return {entry, packed: packDesign(p, design, opts), revision: carryDraft(p, {...design.revision, ...(w.issued ? {issued: w.issued} : {})}), from: {...(w.from && {from: w.from}), ...(w.fromId && {fromId: w.fromId})}};
  }
  function applyFreeze(p, {entry: ready, packed, revision, from}, passed) {
    const entry = passed ? released({...ready}, {...passed, time: ready.released}) : ready;
    Object.assign(entry, keep(p, packed), revision.notes && {notes: revision.notes}, from);
    p.revision = revision; (p.revisions ||= []).push(entry); return entry;
  }
  function released(entry, opts) {
    Object.assign(entry, {status: "released", released: new Date(opts.time || Date.now()).toISOString()});
    if (Array.isArray(opts.checks) && opts.checks.length) entry.checks = opts.checks.map(c => ({id: String(c.id), status: String(c.status), summary: cut(String(c.summary || ""), 300)}));
    if (Array.isArray(opts.overrides) && opts.overrides.length) entry.overrides = opts.overrides.map(o => ({check: String(o.check), reason: cut(String(o.reason), 500)}));
    if (str(opts.outputs)) entry.outputs = opts.outputs; if (str(opts.release)) entry.release = opts.release;
    return entry;
  }
  const recordsChecks = ({checks, overrides}) => Array.isArray(checks) && checks.length > 0 && checks.every(c => str(c?.id) && str(c.status) && (c.status !== "fail" || Array.isArray(overrides) && overrides.some(o => o?.check === c.id && str(o.reason) && o.reason.trim())));
  const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b) || canon(a) === canon(b);
  function adopt(p, design) {
    for (const k of Object.keys(p)) if (!KEEP.has(k) && !(k in design)) delete p[k];
    for (const k of Object.keys(design)) if (!KEEP.has(k)) p[k] = k === "documents" || k === "library" || k === "layoutBlocks" ? owners(p[k], design[k]) : same(p[k], design[k]) ? p[k] : design[k];
    if (p.activeVariant != null && !(p.variants || []).some(v => v?.id === p.activeVariant)) delete p.activeVariant;
  }
  function owners(old, next) {
    if (!Array.isArray(old) || !Array.isArray(next)) return next;
    const byId = new Map(old.filter(o => plain(o) && str(o.id)).map(o => [o.id, o]));
    return next.map(n => {
      const o = plain(n) && byId.get(n.id); if (!o) return n;
      for (const k of Object.keys(o)) if (!(k in n)) delete o[k];
      for (const k of Object.keys(n)) if (k === "items" && Array.isArray(o.items) && Array.isArray(n.items)) o.items = items(o.items, n.items); else if (!same(o[k], n[k])) o[k] = n[k];
      return o;
    });
  }
  function items(old, next) {
    const byId = new Map(old.filter(i => plain(i) && str(i.id)).map(i => [i.id, i]));
    const out = next.map(n => { const o = plain(n) && byId.get(n.id); return o && same(o, n) ? o : n; });
    return out.length === old.length && out.every((x, i) => x === old[i]) ? old : out;
  }
  function isWorkingRef(p, ref) {
    if (ref !== "working") return ref == null || isOpen(p, ref);
    if (find(p, ref)) fail('Revision "working" is ambiguous. Omit the reference for the working design or select the frozen revision explicitly.');
    return true;
  }
  function park(p, opts = {}) { const w = working(p); if (!isDraft(w)) return null; loaded(p);
    const d = designPart(p); d.revision = {...d.revision, id: w.id || newId()}; return addDraft(p, d, opts); }
  function addDraft(p, design, opts) {
    const rec = design.revision; checkDraftId(p, rec);
    if (list(p).length >= LIMIT.revisions) fail("A project keeps at most " + LIMIT.revisions + " revisions. Rev " + rec.letter + " can't be parked.");
    const enc = store(p, design, opts), others = new Set(); for (const r of list(p)) reach(p.revisionStore, r.root, others);
    const mine = [...reach(p.revisionStore, enc.root)].filter(h => !others.has(h));
    const entry = {...revisionRecord(rec), date: rec.date || today(), root: enc.root, assets: enc.assets, stored: {chunks: mine.length, bytes: mine.reduce((n, h) => n + p.revisionStore[h].length, 0)}};
    (p.revisions ||= []).push(entry); return entry;
  }
  const missing = (p, ref) => fail(isOpen(p, ref) ? "Rev " + working(p).letter + " is the open draft." : "There is no revision " + ref + ".");
  function sameDesign(a, b) {
    const norm = given => {
      const out = new Map();
      for (const {path, bytes} of given.files) {
        if (path !== given.manifestPath) { out.set(path, text8.decode(bytes)); continue; }
        out.set("\0manifest", text8.decode(bytes).split("\n").filter(l => { if (!l) return true; const r = JSON.parse(l); return r.kind !== "projectSetting" || r.key !== "revision"; }).join("\n"));
      }
      return out;
    };
    const x = norm(a), y = norm(b); return x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
  }
  const releaseMismatch = r => fail("Rev " + r.letter + " does not match its frozen copy. Apply the complete release or use Release revision.");
  function checkReleaseRecord(entry, record) {
    if (!["released", "obsolete"].includes(record?.status) || entry.status !== record.status && !(entry.status === "obsolete" && record.status === "released")) fail("Rev " + entry.letter + "'s frozen copy is not released.");
    if (!same({...revisionRecord(entry), status: record.status}, revisionRecord(record))) releaseMismatch(entry);
  }
  function checkWorkingRecord(project) {
    const w = working(project), copies = workingCopies(project, w), entry = copies.length === 1 && copies[0];
    if (!entry || !same(revisionRecord({...w, id: w.id ?? entry.id}), revisionRecord(entry))) releaseMismatch(w); return entry;
  }
  function checkWorkingRelease(project, frozen) {
    const entry = checkWorkingRecord(project); frozen ??= readDesign(entrySnapshot(project, entry), project.id); checkReleaseRecord(entry, working(frozen));
    if (!matchesDesign(project, frozen)) releaseMismatch(entry);
  }
  function matchesDesign(project, frozen) {
    const [live, saved] = [project, frozen].map(p => {
      const {revision: _, ...design} = designPart(p);
      return Object.fromEntries(Object.keys(design).sort().map(key => [key, design[key]]));
    });
    if (same(live, saved)) return true;
    const files = model().revisionFiles;
    return sameDesign(files(live), files(saved));
  }
  function releasedOf({revisions: all = []}) {
    const at = r => r.released || r.date || "";
    return all.filter(r => r.status === "released").sort((a, b) => at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : all.indexOf(a) - all.indexOf(b));
  }
  function entrySnapshot(p, r) { const away = unavailable(p).find(x => x.id === r.id); if (away) fail("Rev " + r.letter + " is unavailable: " + away.reason);
    return decode(loaded(p).revisionStore, r.root); }
  const nativeFiles = snap => ({manifestPath: snap.manifestPath, refs: snap.refs, files: [...snap.files].map(([path, bytes]) => ({path, bytes}))});
  function restamp(p, source, entry) {
    const snap = entrySnapshot(p, source), M = model(), frozen = working(readDesign(snap, p.id, source, {releasing: !isDraft(entry)}));
    const {status} = isDraft(source) ? entry : frozen, manifest = M.parse(snap.files.get(snap.manifestPath), {kind: "project"});
    snap.files.set(snap.manifestPath, G.WaffleFormat2.serialize(M.withRevisionRecord(manifest, revisionRecord({...entry, status}))));
    return Object.assign(entry, storeSnapshot(p, nativeFiles(snap)));
  }
  const sameNotes = (a, b) => (a?.notes || "") === (b?.notes || "");
  function matchesSnapshot(p, entry, files, record) {
    if (!entry || !sameNotes(entry, record)) return false;
    try { return sameDesign(files, nativeFiles(entrySnapshot(p, entry))); } catch (e) { if (e?.quiet) return false; throw e; }
  }
  const onlyParked = (p, e, prev) => !!prev?.files && isDraft(e) && e.id === prev.record.id && matchesSnapshot(p, e, prev.files, prev.record);
  const isWork = (r, b) => !b || r.root !== b.root || b.status === "draft" && r.status !== "draft";
  const ownWork = (p, base, prev) => { const read = new Map(base.map(r => [r.id, r])); return list(p).filter(r => isWork(r, read.get(r.id)) && !onlyParked(p, r, prev)).map(r => r.id); };
  function keepDraft(p, files, {record, date, base, also = []} = {}) {
    loaded(p);
    if (matchesSnapshot(p, base, files, record) || sameNotes(record, working(p)) && also.some(x => x && sameDesign(files, x)) || list(p).some(r => matchesSnapshot(p, r, files, record))) return null;
    const w = working(p), ids = new Set([...list(p).map(r => r.id), ...(w?.id ? [w.id] : [])]), wanted = str(record?.letter) ? normalizeLetter(record.letter) : "";
    const ownId = !!record?.id && !ids.has(record.id), label = !!wanted && !labels(p).some(l => normalizeLetter(l) === wanted);
    const rec = {id: ownId ? record.id : newId(), letter: label ? wanted : nextLetter(p), status: "draft", date: ownId && record.date || today(date)};
    if (clean(record?.notes)) rec.notes = record.notes;
    if (ownId) { if (record.from) rec.from = record.from; if (record.fromId) rec.fromId = record.fromId; } else if (record?.letter) { rec.from = record.letter;
      if (record.id) rec.fromId = record.id; }
    const entry = addDraft(p, {revision: rec}, {files}); raiseMark(p, entry.letter); return entry;
  }
  function raiseMark(p, label) {
    const w = working(p); if (!w || w.legacy || !str(label)) return;
    const top = higher(higher(w.issued, w.letter), label);
    if (top && top.toUpperCase() !== w.letter.toUpperCase() && top !== w.issued) p.revision = carryDraft(p, {...w, issued: top});
  }
  function reconcileWorking(base, local, disk, preferDisk) {
    const conflicts = [];
    if (!isDraft(local) || !isDraft(disk) || !isDraft(base) || local.id !== disk.id || local.id !== base.id) return {working: disk, conflicts};
    const target = {revision: {...disk}};
    for (const field of ["letter", "notes"]) {
      if (local[field] === base[field] || local[field] === disk[field]) continue;
      if (disk[field] !== base[field]) { conflicts.push("revision " + field); if (preferDisk) continue; }
      if (field === "letter") target.revision.letter = local.letter; else setNotes(target, local.notes);
    }
    raiseMark(target, disk.letter); raiseMark(target, local.issued); return {working: target.revision, conflicts};
  }
  function reconcile({base = [], disk = [], local = [], follow = false, previous, working: open, here, project: owner} = {}) {
    const key = arr => new Map((Array.isArray(arr) ? arr : []).filter(plain).map(r => [r.id, r]));
    const B = key(base), D = key(disk), L = key(local), dropped = [], out = [], kept = [], gone = [], fromHere = new Set();
    const record = previous?.record, parked = L.get(record?.id);
    if (onlyParked(owner, parked, previous)) { L.delete(parked.id);
      if (parked.letter !== record.letter && (D.has(record.id) || open?.id === record.id)) dropped.push({what: "relabel", letter: record.letter}); }
    const what = (l, b) => !l ? "delete" : l.letter !== b?.letter ? "relabel" : "status change", take = (r, loc) => { out.push(r); if (loc) fromHere.add(r); };
    for (const [id, d] of D) {
      const b = B.get(id), l = L.get(id);
      if (l) {
        if (same(l, b) || same(l, d) || l.root === d.root && l.status === d.status && l.letter === d.letter) take(d);
        else if (same(d, b)) { if (follow && !isWork(l, b)) { take(d); dropped.push({what: what(l, b), letter: b.letter}); } else take(l, true); }
        else { take(d); if (isWork(l, b)) { const copy = {...l, id: newId(), from: l.letter, fromId: l.id};
            take(copy, true); kept.push({entry: copy, was: l.letter}); } else dropped.push({what: what(l, b), letter: (b || l).letter}); }
      } else if (b && same(d, b) && !follow) continue;
      else { take(d); if (b && id !== here) dropped.push({what: "delete", letter: b.letter}); }
    }
    for (const [id, l] of L) { if (D.has(id)) continue; const b = B.get(id); if (b && !isWork(l, b)) { gone.push(b);
        continue; } take(l, true); if (follow || b) kept.push({entry: l, was: l.letter}); }
    const replace = (i, r, next) => { out[i] = next; fromHere.add(next); const k = kept.find(x => x.entry === r); if (k) k.entry = next; else kept.push({entry: next, was: r.letter}); };
    for (const [i, r] of out.entries()) if (fromHere.has(r) && open && open.id === r.id && open.status === "draft") replace(i, r, {...r, id: newId(), from: r.letter, fromId: r.id});
    for (const [i, r] of out.entries()) {
      if (!fromHere.has(r)) continue;
      const others = {revision: open, revisions: out.filter(x => x !== r)}, label = normalizeLetter(r.letter);
      if (normalizeLetter(open?.letter) !== label && !others.revisions.some(x => normalizeLetter(x.letter) === label)) continue;
      replace(i, r, {...r, letter: nextLetter(others)});
    }
    for (const {entry} of kept) { const src = L.get(entry.id) || L.get(entry.fromId); if (entry.id !== src.id || entry.letter !== src.letter) restamp(owner, src, entry); }
    return {list: out, kept, dropped, gone};
  }
  const revisionRecord = r => { const rec = {id: r.id, letter: r.letter, status: r.status, date: r.date}; for (const k of ["notes", "from", "fromId"]) if (r[k]) rec[k] = r[k]; return rec; };
  const draftOf = (p, ref) => { const r = find(p, ref) || missing(p, ref);
    if (r.status !== "draft") fail("Rev " + r.letter + " is " + statusLabel(r.status).toLowerCase() + ", not a draft. Start a new draft from it instead.");
    return r; };
  function switchTo(p, ref, opts = {}) {
    const target = draftOf(p, ref), owners = new Map(), design = designOf(p, target, undefined, owners);
    if (!working(p) || working(p).legacy) start(p, {date: opts.date});
    park(p, opts); G.Waffle?.locks?.automatic?.("restored"); adopt(p, design); restored(p, owners);
    p.revisions = p.revisions.filter(r => r.id !== target.id);
    return p.revision = {...design.revision, ...issuedWith(p, target.letter)};
  }
  function newFrom(p, ref, opts = {}) {
    const w = working(p), src = ref === "" || isWorkingRef(p, ref) ? null : find(p, ref) || missing(p, ref);
    if (!w && !src) return start(p, opts);
    if (src && (!w || w.legacy)) { start(p, {date: opts.date}); return newFrom(p, src, opts); }
    const owners = new Map(), design = src ? readDesign(entrySnapshot(p, src), p.id, src, {owners, startFrom: p}) : null;
    const letter = checkLetter(p, opts.letter || nextLetter(p), isDraft(w) ? undefined : "working"), mark = issuedWith(p, letter), date = today(opts.date), parked = park(p, opts);
    if (design) { G.Waffle?.locks?.automatic?.("restored"); adopt(p, design); restored(p, owners); }
    return p.revision = draftRecord(letter, date, mark, opts.notes, src || parked || (w && !w.legacy ? w : null));
  }
  const remove = (p, ref) => { const r = draftOf(p, ref); p.revisions = p.revisions.filter(x => x !== r); return r; };
  function relabel(p, ref, letter) {
    const w = working(p);
    if (isWorkingRef(p, ref)) { if (!isDraft(w)) fail("Only a draft's label can change.");
      const l = checkLetter(p, letter, "working"); return p.revision = carryDraft(p, {...w, letter: l, ...issuedWith(p, l)}); }
    const r = draftOf(p, ref); r.letter = checkLetter(p, letter, r); raiseMark(p, r.letter); return r;
  }
  function freezeEntry(p, ref, opts = {}) {
    const r = draftOf(p, ref), entry = {...r, date: today(opts.date)};
    if (opts.notes != null) setNotes({revision: entry}, opts.notes);
    restamp(p, r, released(entry, opts)); if (!entry.notes) delete r.notes; return Object.assign(r, entry);
  }
  function setStatus(p, ref, status) {
    if (!["released", "obsolete"].includes(status)) fail("A frozen revision is released or obsolete.");
    const r = find(p, ref) || missing(p, ref); if (r.status === "draft") fail("Rev " + r.letter + " is a draft. Release it first.");
    const copies = workingCopies(p); r.status = status;
    if (copies.length === 1 && copies[0] === r) p.revision = carryDraft(p, {...p.revision, status}); return r;
  }
  const releasesAdded = (before, after) => newReleases(releasedIds(before), after).map(r => String(r.letter));
  function checkHistory(before, after) {
    const now = new Map((Array.isArray(after) ? after : []).filter(plain).map(r => [r.id, r]));
    for (const r of Array.isArray(before) ? before : []) {
      if (!plain(r) || r.status === "draft") continue;
      const n = now.get(r.id); if (!n) fail("Rev " + r.letter + " is " + statusLabel(r.status).toLowerCase() + ": a released revision is never deleted. Mark it obsolete instead.");
      const {status: was, ...a} = r, {status: is, ...b} = n;
      if (!(was === is || ["released", "obsolete"].includes(was) && ["released", "obsolete"].includes(is)) || canon(a) !== canon(b))
        fail("Rev " + r.letter + " is frozen: only its status (released or obsolete) can change.");
    }
  }
  function checkLabels(before, after) {
    const had = [working(before), ...list(before)], w = working(after);
    for (const r of [w, ...list(after)]) {
      if (!r || r.legacy || had.some(x => x?.id === r.id && x.letter === r.letter)) continue;
      checkLetter({...after, revisions: list(after).filter(x => x.id !== r.id)}, r.letter, r.id === w?.id ? "working" : r);
    }
  }
  const unavailable = p => { const found = Array.isArray(p?.revisionsUnavailable) ? p.revisionsUnavailable : [], whole = backedRevisions(p?.revisionStore);
    return found.filter(x => x.lacks !== "chunks" || list(p).some(r => r.id === x.id && !whole(r))); };
  function recover(p, saved = [], copy, open) {
    const frozen = new Map(saved.filter(r => plain(r) && r.status !== "draft").map(r => [r.id, r])), both = s => ["released", "obsolete"].includes(s);
    const folder = new Map(copy ? [] : saved.map(r => [r.id, r])), parked = open && find(p, open.id);
    if (parked) { const rec = {...revisionRecord(parked), status: "draft"}; folder.set(parked.id, {...rec, ...storeSnapshot(p, fromFiles(open.files, rec, p.id))}); }
    const whole = backedRevisions(p.revisionStore), out = [], seen = new Set(), left = [], reverted = [], work = []; let reopened;
    for (const r of list(p)) {
      const s = frozen.get(r.id);
      if (s && r.root !== s.root && r.id !== working(p)?.id && (copy?.own?.includes(r.id) ?? true)) { try { if (!matchesSnapshot(p, s, nativeFiles(entrySnapshot(p, r)), r)) work.push(r); } catch { /* silent: probe (as below) */ left.push(r.letter); } }
      if (s) { seen.add(r.id); out.push(both(r.status) && both(s.status) ? {...s, status: r.status} : s); continue; }
      if (whole(r)) { out.push(r); continue; }
      const held = folder.get(r.id);
      if (!copy && r.id === working(p)?.id) { p.revision = carryDraft(p, {...working(p), status: "draft"}); reopened = r.letter; continue; }
      if (!held) { left.push(r.letter); continue; }
      if (held.root !== r.root) reverted.push(r.letter);
      const {notes, ...rest} = held; void notes; out.push({...rest, letter: r.letter, ...(r.notes && {notes: r.notes})});
    }
    for (const [id, s] of frozen) if (!seen.has(id)) out.push(s);
    if (out.length || Array.isArray(p.revisions)) p.revisions = out;
    if (copy) {
      const taken = r => out.some(x => x.id !== r.id && normalizeLetter(x.letter) === normalizeLetter(r.letter));
      for (const [i, r] of out.entries()) if (!frozen.has(r.id) && taken(r)) out[i] = restamp(p, r, {...r, letter: nextLetter(p)});
      const w = working(p), origin = out.find(r => r.id === (copy.workingId ?? w?.id)) || (locked(p) && w);
      if (origin) { raiseMark(p, copy.disk?.issued); raiseMark(p, copy.disk?.letter); const letter = checkLetter(p, nextLetter(p));
        p.revision = draftRecord(letter, today(), issuedWith(p, letter), w?.id === origin.id ? w.notes : origin.notes, origin); }
      else if (w && !w.legacy && taken(w)) p.revision = carryDraft(p, {...w, letter: nextLetter(p)});
    }
    for (const r of work) { const e = restamp(p, r, {...r, id: newId(), letter: nextLetter(p), from: r.letter, fromId: r.id}); p.revisions.push(e); raiseMark(p, e.letter); }
    return {left, reverted, reopened};
  }
  const checkChunks = chunks => { for (const [h, t] of Object.entries(chunks || {})) if (!str(t) || chunkHash(t) !== h) fail("A revision chunk is not named by its content (" + String(h).slice(0, 12) + ")."); };
  function packPlan(p, packs = [], skip = new Set(unavailable(p).filter(x => !x.lacks || x.lacks === "chunks").map(x => x.id))) {
    const entries = list(p).filter(r => !skip.has(r.id)), reached = new Map(), locations = new Map(), keep = [], drop = [];
    if (entries.length) loaded(p);
    for (const r of entries) { const own = reach(p.revisionStore, r.root, new Set(), true); reached.set(r.id, own); for (const h of own) locations.set(h, null); }
    for (const pack of packs) {
      let bytes = 0, all = 0; for (const h of pack.hashes) { const n = h.length + (p.revisionStore[h]?.length ?? 0) + 2; all += n; if (locations.has(h)) bytes += n; }
      if (!bytes || 2 * bytes < all) { drop.push(pack.ref); continue; }
      const idx = keep.length; keep.push(pack.ref);
      for (const h of pack.hashes) { const at = locations.get(h); if (at !== undefined) locations.set(h, at === null ? idx : Array.isArray(at) ? (at.push(idx), at) : [at, idx]); }
    }
    const fresh = new Set(), byEntry = {}, referenced = new Uint8Array(keep.length);
    for (const [id, own] of reached) {
      const used = new Set(); let writes = false;
      for (const h of own) {
        const at = locations.get(h);
        if (at === null) fresh.add(h); else if (Array.isArray(at)) for (const idx of at) used.add(idx); else used.add(at);
        writes ||= at === null || fresh.size > 0 && fresh.has(h);
        if (used.size >= FAN) { for (const k of own) fresh.add(k); used.clear(); writes = true; break; }
      }
      byEntry[id] = {keep: [...used].sort((a, b) => a - b).map(i => (referenced[i] = 1, keep[i].sha256)), fresh: writes};
    }
    const retained = []; keep.forEach((ref, i) => (referenced[i] ? retained : drop).push(ref));
    return {chunks: [...fresh].sort().map(h => [h, p.revisionStore[h]]), keep: retained, drop, entries: byEntry};
  }
  function gc(p) {
    if (!plain(p.revisionStore)) return 0;
    const keep = new Set(); for (const r of list(p)) reach(p.revisionStore, r.root, keep);
    let n = 0; for (const k of Object.keys(p.revisionStore)) if (!keep.has(k)) { delete p.revisionStore[k]; n++; }
    if (!list(p).length && !Object.keys(p.revisionStore).length) delete p.revisionStore; return n;
  }
  function storeStats(p) {
    let chunks = 0, bytes = 0;
    if (plain(p?.revisionStore) && list(p).length) { const all = new Set(); for (const r of list(p)) reach(p.revisionStore, r.root, all);
      for (const h of all) { chunks++; bytes += p.revisionStore[h].length; } return {chunks, bytes}; }
    for (const r of list(p)) { chunks += r.stored?.chunks || 0; bytes += r.stored?.bytes || 0; } return {chunks, bytes};
  }
  function designOf(p, ref, files, owners) {
    if (isWorkingRef(p, ref)) {
      if (!G.WaffleFormat2Model) return JSON.parse(JSON.stringify(designPart(p)));
      const snap = snapshot(p, designPart(p), null, files); return model().projectOfFiles(new Map(snap.files.map(f => [f.path, f.bytes])), snap.manifestPath);
    }
    const r = find(p, ref) || fail("There is no revision " + ref + ".");
    return readDesign(entrySnapshot(p, r), p.id, r, {owners});
  }
  const labelOf = (p, ref) => isWorkingRef(p, ref)
    ? (() => { const w = working(p); return w ? "Rev " + w.letter + (w.status === "draft" ? " (open draft)" : " (working)") : "Working design"; })()
    : (() => { const r = find(p, ref); return r ? "Rev " + r.letter + " · " + statusLabel(r.status) + " " + r.date : String(ref); })();
  const compare = (p, a, b, {working: w} = {}) => ({before: designOf(p, a, w), after: designOf(p, b, w), from: labelOf(p, a), to: labelOf(p, b)});
  return Object.freeze({LIMIT, META, STATUS, sha256, chunkHash, canon, encode, decode, reach, markChunks, unsavedCopy, working, workingCopies, list, find, statusLabel, normalizeLetter, nextLetter, letterAt,
    validate, start, setNotes, frozenDesign, freeze, prepareFreeze, applyFreeze, newFrom, switchTo, remove, relabel, freezeEntry, isDraft, fromLabel, keepDraft, sameDesign, checkWorkingRecord, checkWorkingRelease, matchesDesign, releasedOf, reconcileWorking, reconcile, raiseMark, setStatus, gc, packPlan, snapshot, readSnapshot, snapshotReadable, backedRevisions, checkSnapshots, releasesAdded, checkHistory, recordsChecks, checkLabels, checkChunks, unavailable, ownWork, recover, storeStats, isWorkingRef, designOf, labelOf, compare, fields});
})();

// Resolve placement revisions & variants for one read (paths use local placement IDs only).
globalThis.WaffleProjectSelection = (() => {
  const R = globalThis.WaffleRevisionStore;
  function resolve(root, {children, release = false, designs = new WeakMap()} = {}) {
    const sources = new Map(), ancestors = new Set(), result = [], pending = [{link: root, path: []}];
    function select({project: owner, revision, variant, board}, path) {
      if (!Array.isArray(owner?.documents)) throw Error("Missing project at " + path.join("/") + ".");
      if (ancestors.has(owner.id || owner)) throw Error("Project cycle at " + path.join("/") + ".");
      if (owner.variantApplied !== undefined) throw Error("Select a variant from the original project.");
      let entry = null;
      if (!R.isWorkingRef(owner, revision)) { entry = R.find(owner, revision); if (!entry) throw Error("There is no revision " + (revision.id ?? revision) + " in " + owner.name + "."); }
      const pinned = release && path.length > 0;
      if (pinned && (!["released", "obsolete"].includes(entry?.status) || entry.id !== (revision?.id ?? revision))) throw Error("Release requires a released revision ID at " + path.join("/") + ".");
      const versions = sources.get(owner) ?? sources.set(owner, new Map()).get(owner);
      let state = versions.get(entry);
      if (!state) {
        if (entry && !designs.has(entry)) designs.set(entry, R.designOf(owner, entry));
        versions.set(entry, state = {source: entry ? designs.get(entry) : owner, views: new Map()});
      }
      const {source, views} = state, chosen = globalThis.Waffle.variants.current(source, variant), id = chosen?.id ?? null;
      if (pinned && variant !== id) throw Error("Release requires a variant ID or explicit base at " + path.join("/") + ".");
      let project = views.get(id);
      if (!project) { project = id === (source.activeVariant ?? null) ? source : id === null ? (({activeVariant, ...rest}) => (void activeVariant, rest))(source) : {...source, activeVariant: id};
        views.set(id, project); }
      if (board != null && !source.documents.some(d => d.kind === "pcb" && d.id === board))
        throw Error("There is no board " + board + " in " + owner.name + " at " + path.join("/") + ".");
      return {path, owner, source, project, revision: entry, variant: chosen, board: board ?? null};
    }
    while (pending.length) {
      const {link, path, leave} = pending.pop(); if (leave) { ancestors.delete(leave); continue; }
      const sel = select(link, path); result.push(sel); if (!children) continue;
      const links = children(sel), ids = new Set(); if (!Array.isArray(links)) throw Error("The project's placements are unavailable."); if (!links.length) continue;
      const id0 = sel.owner.id || sel.owner; ancestors.add(id0); pending.push({leave: id0});
      for (let i = links.length - 1; i >= 0; i--) { const c = links[i], id = c?.id;
        if (typeof id !== "string" || !id || ids.has(id)) throw Error("Each placement needs a unique ID within its parent.");
        ids.add(id); pending.push({link: c, path: [...path, id]}); }
    }
    return result;
  }
  function pairs(before, after) {
    const groups = [], seen = new Map(), remaining = new Map(after.map(s => [JSON.stringify(s.path), s]));
    const add = (a, b) => {
      const right = seen.get(a?.source) ?? seen.set(a?.source, new Map()).get(a?.source);
      let g = right.get(b?.source); if (!g) { right.set(b?.source, g = {before: a?.source, after: b?.source, positions: []}); groups.push(g); }
      g.positions.push({path: (a || b).path, beforeVariant: a?.variant?.id ?? null, afterVariant: b?.variant?.id ?? null});
    };
    for (const a of before) { const k = JSON.stringify(a.path); add(a, remaining.get(k)); remaining.delete(k); }
    for (const b of remaining.values()) add(null, b);
    return groups;
  }
  return Object.freeze({resolve, pairs});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleRevisionStore;
