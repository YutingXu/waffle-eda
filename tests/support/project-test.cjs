"use strict";
// Shared test helpers for tests/project/*.cjs. Works under both Node and macOS JavaScriptCore
// (scripts/test-jsc.sh): Node-only modules (fs, path, crypto, vm) are required lazily inside Node helpers.
const assert = require("node:assert/strict"); const {appFile} = require("./app-source-paths.cjs"); const te = new TextEncoder(), td = new TextDecoder();
const encode = text => te.encode(text), decode = bytes => td.decode(bytes); const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const BUNDLES = {
  "@format2": ["source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-quantize", "format-2-model"],
  "@folder": ["format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project"],
  "@revisions": ["@format2", "zip", "zipjs-deflate", "format-2-models", "revision-store", "revisions"],
  "@commands": ["legacy-command-contract", "proposal", "commit", "headless-keeper", "commands-headless"],
  "@fab": ["model", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial",
    "pcb-appearance", "pcb-pours", "stackup", "board-shape", "rigid-flex", "zip", "variants", "fab-outputs",
    "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom", "step-export"]
};
function loadApp(...names) { for (const n of names) if (BUNDLES[n]) loadApp(...BUNDLES[n]); else require(appFile(n.endsWith(".js") ? n : n + ".js")); }
function loadWorkerGroup(group) { require("../../app/translator-worker-modules.js"); for (const file of WaffleTranslatorWorkerModules[group]) loadApp(file); }
function vmSandbox(scripts, extra = {}) {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const ctx = vm.createContext({console, AbortController, crypto: globalThis.crypto, __waffleUUIDSeed: globalThis.__waffleUUIDSeed,
    setTimeout, clearTimeout, Promise, Map, Set, WeakMap, ...extra});
  ctx.globalThis = ctx; for (const rel of scripts) { const full = path.join(__dirname, "../../", rel); vm.runInContext(fs.readFileSync(full, "utf8"), ctx, {filename: full}); }
  return ctx;
}
function ensureUUID() { if (!globalThis.crypto) { let id = 0; globalThis.crypto = {randomUUID: () => "test-window-" + (++id)}; } }
function withGlobals(overrides, fn) {
  const prev = Object.keys(overrides).map(k => [k, Object.hasOwn(globalThis, k), globalThis[k]]);
  for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
  const restore = () => { for (const [k, had, v] of prev) if (had) globalThis[k] = v; else delete globalThis[k]; }; let out; try { out = fn(); } catch (e) { restore(); throw e; }
  return out && typeof out.then === "function" ? out.finally(restore) : (restore(), out);
}
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
async function until(test, what = "condition", ms = 4000, step = 5) {
  const end = Date.now() + ms; while (!test()) { if (Date.now() > end) throw Error("timed out: " + (typeof what === "function" ? what() : what)); await tick(step); }
}
const sha256 = b => globalThis.WaffleFormat2?.sha256 ? WaffleFormat2.sha256(b) : require("node:crypto").createHash("sha256").update(b).digest("hex");
function applySplice(text, edits) {
  let pos = 0, out = ""; for (const e of edits) { out += text.slice(pos, e.offset) + e.insert; pos = e.offset + e.remove; }
  return out + text.slice(pos);
}
const checkThrows = cases => { for (const [fn, re, msg] of cases) assert.throws(fn, re, msg); };

// ---- deterministic PRNG & seed helpers ---------------------------------------------------------
function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
function mulberry32(s) {
  return () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function rngTools(seed) {
  let rand = rng(seed);
  const api = {
    reset(next) { rand = rng(next); return api; }, rand: () => rand(), pick: list => list[Math.floor(rand() * list.length)], int: (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1)),
    shuffle(list) {
      const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      return a;
    }
  };
  return api;
}
const parseSeeds = spec => String(spec).split(",").flatMap(s => { const [a, b] = s.split("-").map(Number); return b ? Array.from({length: b - a + 1}, (_, i) => a + i) : [a]; });

// ---- item / definition / document helpers ------------------------------------------------------
const boardOf = p => p.documents.find(d => d.kind === "pcb"), sheetOf = p => p.documents.find(d => d.kind === "schematic"); const defsOf = p => new Map(p.library.map(d => [d.id, d]));
const track = (id, y = 0, o = {}) => ({id, kind: "track", points: [[0, y], [5, y]], width: .2, layer: "Top", net: "", ...o});
const wire = (id, y = 0, o = {}) => ({id, kind: "wire", points: [[0, y], [5, y]], ...o}); const via = (id, x = 3, y = 3, o = {}) => ({id, kind: "via", x, y, diameter: .6, ...o});
const resistorDef = (id = "def-r", name = "Resistor") => ({
  id, name, prefix: "R", symbol: {shapes: [{kind: "path", points: [[-2, 0], [2, 0]]}], pins: [{x: -3, y: 0, number: "1"}, {x: 3, y: 0, number: "2"}]},
  footprint: {shapes: [], pads: [{x: -1, y: 0, w: .8, h: .9, number: "1"}, {x: 1, y: 0, w: .8, h: .9, number: "2"}]}
});

// ---- folder project & private draft helpers ----------------------------------------------------
const PROJECT_META = ["documents", "library", "blobs", "revisionStore", "revisionAssets"];
const settingsOf = p => Object.fromEntries(Object.entries(p).filter(([k]) => !PROJECT_META.includes(k)).map(([k, v]) => [k, clone(v)]));
const projectSnapshot = p => ({settings: settingsOf(p), docs: new Map(p.documents.map(d => [d.id, {kind: d.kind, name: d.name, doc: clone(d)}])),
  library: new Map(p.library.map(d => [d.id, JSON.stringify(d)]))});
function diffProjectChanges(before, p) {
  const out = [];
  for (const d of p.documents) {
    const was = before.docs.get(d.id); if (!was) { out.push({id: d.id, kind: d.kind, owner: clone(d), name: d.name, deleted: false}); continue; }
    const old = new Map(was.doc.items.map(i => [i.id, JSON.stringify(i)])), put = [], remove = [], now = new Set(d.items.map(i => i.id));
    for (const i of d.items) if (old.get(i.id) !== JSON.stringify(i)) put.push(JSON.stringify(i)); for (const id of old.keys()) if (!now.has(id)) remove.push(id);
    const {items: _a, ...fields} = d, {items: _b, ...wasFields} = was.doc, change = {id: d.id, kind: d.kind, put, remove};
    if (JSON.stringify(fields) !== JSON.stringify(wasFields)) { change.settings = clone(fields); change.name = d.name; }
    if (put.length || remove.length || change.settings) out.push(change);
  }
  for (const [id, was] of before.docs) if (!p.documents.some(d => d.id === id)) out.push({id, kind: was.kind, deleted: true});
  for (const d of p.library) if (before.library.get(d.id) !== JSON.stringify(d)) out.push({id: d.id, kind: "library", owner: clone(d), name: d.name, deleted: false});
  for (const id of before.library.keys()) if (!p.library.some(d => d.id === id)) out.push({id, kind: "library", deleted: true}); const settings = settingsOf(p);
  if (JSON.stringify(settings) !== JSON.stringify(before.settings)) out.push({id: p.id, kind: "project", settings}); return out;
}
function attachmentsHost(host, saves) {
  const held = new Map(), stage = ({ownerId, assetRef, data}) => { const assetToken = "staged-" + (held.size + 1); held.set(assetToken, data); return {ownerId, assetRef, assetToken}; };
  return {...host, stage, folderDropAsset() {}, async folderReadAsset({grant, lease, assetRef, assetToken, offset, length}) {
      const file = assetToken ? {bytes: WaffleBase64.decode(held.get(assetToken))} : host.folderRead({grant, lease, paths: ["assets/" + assetRef.sha256]}).files[0];
      if (!file) throw Error("The attachment does not exist."); const bytes = file.bytes.subarray(offset, offset + length);
      return {data: WaffleBase64.encode(bytes), offset, eof: offset + bytes.length === file.bytes.length};
    }, folderDraftAssetProof: ({ownerId, assetRef}) => ({proof: WaffleFormat2.sha256(te.encode(ownerId + assetRef.sha256))}),
    folderRestoreDraftAsset(q) { assert.equal(q.proof, this.folderDraftAssetProof(q).proof); return stage(q); },
    folderCommit: q => (saves.n++, host.folderCommit)({...q, plan: q.plan.map(({assetToken, ...r}) => assetToken ? {...r, data: held.get(assetToken)} : r)})};
}
function rawFile(storage, p) {
  const {host, grant} = storage, {lease} = host.folderReadLease({grant}), [f] = host.folderRead({grant, lease, paths: [p]}).files; host.folderRelease({grant, lease}); return f;
}
function shelf() {
  ensureUUID(); if (!globalThis.WaffleFolderDrafts) loadApp("folder-drafts"); globalThis.WaffleLazy ??= {forContent: () => null, forProject: async () => {}};
  const data = new Map(); let fail;
  return {set fail(v) { fail = v; }, data, async write(scope, writer, prior, head, rows = [], assets = []) {
      if (fail) throw Error(fail); const key = JSON.stringify([scope, writer]), old = data.get(key);
      if (old?.head.stamp !== prior) throw Object.assign(Error("stale draft"), {code: old ? "" : "draft-removed"}); if (!head) { data.delete(key); return; }
      const members = new Map(old?.members), originals = new Map(old?.originals), rowIds = head.rows.map(r => r.id); for (const r of rows) members.set(r.id, r);
      for (const r of assets) originals.set(r.key, r); for (const id of members.keys()) if (!rowIds.includes(id)) members.delete(id);
      for (const id of originals.keys()) if (!head.assets.includes(id)) originals.delete(id); data.set(key, {head: clone(head), members, originals});
    }, async list(scope) { return [...data.values()].map(r => r.head).filter(h => h.scope === scope); }, async read(head) {
      const entry = data.get(JSON.stringify([head.scope, head.writer])); if (entry?.head.stamp !== head.stamp) throw Error("stale draft");
      return {header: entry.head, rows: [...entry.members.values()], originals: [...entry.originals.values()]};
    }};
}
async function captureRestore(host, session) {
  const previous = globalThis.WaffleFolderProject; let restore;
  globalThis.WaffleFolderProject = {async open(_f, opts) { restore = opts.restoreDraft; throw Error("Captured draft callback"); }};
  try { await assert.rejects(WaffleFolderProjectUI.open({host: {}}, {session, host: () => host}), /Captured draft callback/); return restore; }
  finally { globalThis.WaffleFolderProject = previous; }
}
function engineWorker({codec, model, onBefore, onAfter} = {}) {
  return () => {
    const engine = WaffleFolderProjectEngine.create(codec, model);
    return {async run(op, args, read, readBatch) {
      if (onBefore) await onBefore(op, args); const result = await engine.run({op, ...args, read, readBatch}); if (onAfter) await onAfter(op, result, args); return result;
    }, close() {}};
  };
}
function projectFiles(design, opts = {}) {
  const m = WaffleFormat2Model.fromEditor(design, opts), files = new Map(m.files.map(r => [r.path, WaffleFormat2.serialize(r.file)]));
  for (const r of [...(m.models || []), ...(m.assets || [])]) files.set(r.path, r.bytes); return {model: m, manifestPath: m.manifestPath, files};
}
function folderFromProject(design, {entryDocument, manifestPath, draftScope, temporary = false, ...browserOpts} = {}) {
  const {manifestPath: mp, files} = projectFiles(design, {entryDocument, manifestPath}); const folder = WaffleBrowserProject.create(mp, files, {temporary, ...browserOpts});
  if (draftScope !== undefined) folder.draftScope = draftScope; return {folder, files, manifestPath: mp};
}
const openFolder = (folder, {host = folder.host, workerFactory = engineWorker(), ...rest} = {}) => WaffleFolderProject.open(folder, {host, workerFactory, ...rest});
const recordSettings = s => s.record([{id: s.project.id, kind: "project", settings: WaffleFolderProject.projectSettings(s.project)}]);

// ---- autosave / storage fakes ------------------------------------------------------------------
function fakeStorage(limit = Infinity) {
  const m = new Map(), size = () => [...m.values()].reduce((n, v) => n + v.length, 0);
  return {map: m, getItem: k => m.has(k) ? m.get(k) : null, removeItem: k => { m.delete(k); },
    setItem(k, v) { v = String(v); if (size() - (m.get(k)?.length || 0) + v.length > limit) { const e = Error("quota"); e.name = "QuotaExceededError"; throw e; } m.set(k, v); }};
}
const deepClone = v => ArrayBuffer.isView(v) ? v.slice() : Array.isArray(v) ? v.map(deepClone)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepClone(x)])) : v;
function fakeIDB({seed, typed = false} = {}) {
  const data = seed || new Map(), f = {data, failPuts: 0, puts: 0, chars: 0, bytes: 0};
  const copy = typed ? deepClone : clone, sizeOf = v => v.text?.length ?? v.run?.bytes?.byteLength ?? JSON.stringify(v).length, later = fn => setTimeout(fn, 0);
  const db = {
    objectStoreNames: {contains: n => data.has(n)}, createObjectStore(n, {keyPath}) { const m = new Map(); m.keyPath = keyPath; data.set(n, m); }, transaction() {
      const t = {error: null, oncomplete: null, onerror: null, onabort: null}, ops = []; let failed = false; t.abort = () => { failed = true; t.error = t.error || Error("aborted"); };
      t.objectStore = n => {
        const st = data.get(n), req = fn => { const r = {}; ops.push(() => { r.result = fn(); r.onsuccess?.(); }); return r; };
        return {
          put(v) {
            if (n === "data" && f.failPuts > 0) { f.failPuts--; failed = true; t.error = {name: "QuotaExceededError", message: "quota"}; }
            else if (n === "data") { f.puts++; if (v.text) f.chars += v.text.length; f.bytes += sizeOf(v); }
            return req(() => { st.set(v[st.keyPath], copy(v)); });
          }, get: k => req(() => copy(st.get(k))), getAll: () => req(() => [...st.values()].map(x => copy(x))),
          getAllKeys: () => req(() => [...st.keys()]), delete: k => req(() => { st.delete(k); })
        };
      };
      later(() => { if (failed) { t.onabort?.(); return; } for (const op of ops) op(); t.oncomplete?.(); }); return t;
    }
  };
  f.open = () => { const r = {}; later(() => { r.result = db; if (!data.size) r.onupgradeneeded?.(); r.onsuccess?.(); }); return r; }; return f;
}
function simpleProject(name, docs = 2, items = 3) {
  const p = Waffle.project(name);
  p.documents = Array.from({length: docs}, (_, d) => ({...Waffle.sheet(d ? "pcb" : "schematic", "Doc " + d), id: name + "-d" + d,
    items: Array.from({length: items}, (_, i) => ({id: "i" + d + "-" + i, kind: "label", text: "A", x: i, y: d}))}));
  return p;
}
function fakeHost(p) {
  const h = {p, dirty: true, rev: 1, infos: [], replaced: [], project: () => h.p, isDirty: () => h.dirty, revision: () => h.rev || 1,
    info: t => h.infos.push(t), registerAction() {}, async replaceProject(q, o) { h.replaced.push({q, o}); h.p = q; return true; }};
  return h;
}

// ---- collab fixtures & transport stand-ins -----------------------------------------------------
function collabFixture({name = "Collab test", wires = 6, tracks = 6, vias = 0, extraVias = 0, parts = 1, polygon = true, hatch = false, symOnly = false, validate = true} = {}) {
  const defs = [resistorDef()]; if (symOnly) defs.push({id: "def-s", name: "Symbol only", prefix: "U", symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1"}]}});
  const p = Waffle.project(name, defs), [sch, pcb] = p.documents; sch.id = "doc-sch"; pcb.id = "doc-pcb";
  for (let i = 0; i < wires; i++) sch.items.push({id: "w" + i, kind: "wire", points: [[i * 5, 0], [i * 5 + 4, 0], [i * 5 + 4, 3]]});
  for (let i = 0; i < tracks; i++) pcb.items.push({id: "t" + i, kind: "track", points: [[i, 0], [i + 3, 0], [i + 3, 2]], width: .25, layer: "Top", net: "N" + i});
  for (let i = 0; i < vias; i++) pcb.items.push({id: "v" + i, kind: "via", x: i, y: 5, diameter: .6});
  if (parts === 1) {
    sch.items.push({id: "p1", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 10, y: 10, angle: 0});
    pcb.items.push({id: "p1b", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 5, y: 5, angle: 0});
  } else for (let i = 0; i < parts; i++) {
    sch.items.push({id: "p" + i, kind: "part", def: "def-r", ref: "R" + (i + 1), value: "10k", x: 10 + 8 * i, y: 10, angle: 0});
    pcb.items.push({id: "pb" + i, kind: "part", def: "def-r", ref: "R" + (i + 1), value: "10k", x: 5 + 4 * i, y: 8, angle: 0});
  }
  if (symOnly) sch.items.push({id: "u0", kind: "part", def: "def-s", ref: "U1", value: "x", x: 20, y: 10, angle: 0});
  if (polygon) pcb.items.push({id: "poly", kind: "polygon", points: [[0, 0], [10, 0], [10, 10], [0, 10]], layer: "Top", net: "GND"});
  if (!vias) pcb.items.push({id: "v1", kind: "via", x: 3, y: 3, diameter: .6});
  for (let i = 0; i < extraVias; i++) pcb.items.push({id: "kv" + i, kind: "via", x: i % 100, y: 10 + Math.floor(i / 100), diameter: .5});
  if (hatch) p.documents.push({id: "doc-hatch", kind: "pcb", name: "Hatched", grid: .5, outline: [], notes: [],
    pcbDrawing: {annotations: {}, sourceFill: true, sourceHatchSignature: "0123456789abcdef"},
    items: [{id: "hp", kind: "polygon", points: [[0, 0], [4, 0], [4, 4]], layer: "Top", net: "GND"},
      {id: "ht", kind: "track", points: [[0, 0], [1, 1]], width: .2, layer: "Top", sourcePour: "hp"}, {id: "hv", kind: "via", x: 1, y: 1, diameter: .5}]});
  if (validate) Waffle.validate(p); return p;
}
const collabItem = (p, id) => p.documents.flatMap(d => d.items).find(i => i.id === id);
const collabChange = (r, fn, opts) => { const p = clone(r.project()); fn(p); return r.commit(p, opts); };
const collabPair = (base = collabFixture(), names = ["a", "b"]) => [base, ...names.map(replica => WaffleCollabCRDT.create({replica, project: base}))];
function fakeRelay({ice = [], echo = true} = {}) {
  const sockets = new Map(), relay = {sockets, log: [], drop: null, echo, stalled: new Set(), refuse: false, unheard: [], onAnswer: null}; let n = 0;
  const post = (ws, obj) => setImmediate(() => { if (ws.readyState !== 1 || relay.stalled.has(ws)) return; ws.onmessage?.({data: JSON.stringify(obj)}); if (obj.t === "p") relay.onAnswer?.(ws); });
  relay.cut = id => sockets.get(id)?.close();
  relay.WebSocket = class {
    constructor(url) {
      this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.id = "c" + String(++n).padStart(16, "0");
      setImmediate(() => { if (relay.refuse) { this.readyState = 3; this.onclose?.(); } else { this.readyState = 1; this.onopen?.(); } });
    }
    send(text) {
      if (relay.stalled.has(this)) { relay.unheard.push({from: this.id, t: JSON.parse(text).t, size: text.length}); return; }
      const m = JSON.parse(text); relay.log.push({from: this.id, m});
      if (m.t === "p") { if (relay.echo) post(this, {t: "p"}); }
      else if (m.t === "join") {
        const others = [...sockets.values()].filter(s => s.room === m.room); this.room = m.room; sockets.set(this.id, this); this.owner = !others.length;
        post(this, {t: "joined", v: 2, id: this.id, peers: others.map(s => s.id), ice, ttl: 600, owner: this.owner});
        for (const s of others) post(s, {t: "peer", id: this.id, joined: true});
      } else if (m.t === "m") {
        for (const s of sockets.values()) if (s !== this && s.room === this.room && (!m.to || m.to.includes(s.id)) && !relay.drop?.(this, s, m)) post(s, {t: "m", d: m.d, from: this.id});
      } else if (m.t === "sig") { const s = sockets.get(m.to); if (s) post(s, {t: "sig", from: this.id, d: m.d}); }
    }
    close() {
      if (this.readyState === 3) return; this.readyState = 3; sockets.delete(this.id);
      for (const s of sockets.values()) if (s.room === this.room) post(s, {t: "peer", id: this.id, joined: false}); setImmediate(() => this.onclose?.());
    }
  };
  return relay;
}
function fakeRTC({fail = false, relayed = false} = {}) {
  const offers = new Map(), all = [];
  class DataChannel {
    constructor(pc) { this.pc = pc; this.readyState = "connecting"; this.bufferedAmount = 0; this.bufferedAmountLowThreshold = 0; this.sent = 0; this.stall = false; }
    send(data) {
      if (this.readyState !== "open") throw Error("not open");
      this.sent++; if (this.stall) { this.bufferedAmount += data.length; return; }
      const other = this.pc.remote?.dc; setImmediate(() => { if (other?.readyState === "open") other.onmessage?.({data}); });
    }
    close() { if (this.readyState === "closed") return; this.readyState = "closed"; setImmediate(() => this.onclose?.()); const o = this.pc.remote?.dc; if (o?.readyState === "open") o.close(); }
  }
  class PeerConnection {
    constructor(config) { this.config = config; this.id = Math.random().toString(36).slice(2); this.connectionState = "new"; all.push(this); }
    createDataChannel(_l, o) { assert.equal(o.negotiated, true); assert.equal(o.ordered, true); this.dc = new DataChannel(this); return this.dc; }
    async createOffer() { return {type: "offer", sdp: "fake:" + this.id}; }
    async createAnswer() { return {type: "answer", sdp: "fake:" + this.id}; }
    async setLocalDescription(d) { this.localDescription = d; if (d.type === "offer") offers.set(this.id, this); this.connect(); }
    async setRemoteDescription(d) { this.remoteDescription = d; this.remote = offers.get(d.sdp.slice(5)) || all.find(p => p.id === d.sdp.slice(5)); this.connect(); }
    async addIceCandidate() {}
    connect() {
      const r = this.remote; if (!this.localDescription || !this.remoteDescription || !r) return; r.remote = this;
      if (fail) { setImmediate(() => { this.connectionState = "failed"; this.onconnectionstatechange?.(); }); return; }
      if (r.localDescription && r.remoteDescription) setImmediate(() => {
        for (const pc of [this, r]) { pc.connectionState = "connected"; if (pc.dc.readyState === "connecting") { pc.dc.readyState = "open"; pc.dc.onopen?.(); } }
      });
    }
    async getStats() {
      return new Map([["T", {type: "transport", selectedCandidatePairId: "P"}], ["P", {type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R"}],
        ["L", {type: "local-candidate", candidateType: relayed ? "relay" : "host"}], ["R", {type: "remote-candidate", candidateType: "srflx"}]]);
    }
    close() { this.connectionState = "closed"; this.dc?.close(); }
  }
  return {RTCPeerConnection: PeerConnection, all};
}

// ---- revision / variant helpers ----------------------------------------------------------------
const partByRef = (doc, ref) => doc.items.find(i => i.kind === "part" && i.ref === ref); const variantKey = (p, ref) => WaffleVariants.keyOf(partByRef(p.documents[0], ref));
const mcpCall = (op, args = {}, body = "") => WaffleHeadless(JSON.stringify({op, args}), body).split("\n");
module.exports = {
  te, td, encode, decode, clone, loadApp, loadWorkerGroup, vmSandbox, ensureUUID, withGlobals, tick, until,
  sha256, applySplice, checkThrows, rng, mulberry32, rngTools, parseSeeds, boardOf, sheetOf, defsOf, track, wire, via, resistorDef,
  PROJECT_META, settingsOf, projectSnapshot, diffProjectChanges, attachmentsHost, rawFile, shelf, captureRestore, engineWorker, projectFiles, folderFromProject, openFolder, recordSettings,
  fakeStorage, fakeIDB, simpleProject, fakeHost, collabFixture, collabItem, collabChange, collabPair, fakeRelay, fakeRTC, partByRef, variantKey, mcpCall
};
