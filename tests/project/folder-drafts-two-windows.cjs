"use strict";
// Two windows on one folder, with board revision drafts (#586), at the session and engine level.
// Env: SEEDS=24, SEED_FROM=1, SEED, LOSSES, STEPS=24, OPS='[[win,op,pick],...]', FOLDER=open|none|older, DEBUG=1.
if (!globalThis.process?.versions?.node) return; const assert = require("node:assert/strict"), path = require("node:path"), {isDeepStrictEqual} = require("node:util");
const live = require("../support/live-editors.cjs"); const H = require("../support/project-test.cjs");
const {clone, rng, loadApp, loadWorkerGroup, withGlobals, te, td, shelf, captureRestore, boardOf, sheetOf,
  PROJECT_META: META, settingsOf, projectSnapshot: snapshot, diffProjectChanges: changesOf, attachmentsHost, rawFile} = H;
require("../support/native-cad.cjs"); loadWorkerGroup("polygon-pour");
loadApp("i18n", "zip", "zipjs-deflate", "format-2-models", "@folder", "pcb-draw", "board-edit",
  "format-2-upgrades", "revision-store", "project-session", "leave-project", "folder-project-ui");
globalThis.WafflePref = {get: (n, fb) => n === "general.autosave" ? false : fb}; const F = WaffleFormat2, M = WaffleFormat2Model, RV = WaffleRevisionStore, COPY = "Copy.waffle";
const EDITS = ["track", "part", "newPart", "image", "part", "sheet", "sheetSymbol", "board"], ENDS = ["base-via-a", "base-via-b"];
const madeDocument = id => /^(sheet|board)-/.test(id), isMade = d => d.id.startsWith("def-tag-");
const tagsOf = d => new Set((d?.documents || []).flatMap(x => (x.items || []).filter(i => String(i.id).startsWith("tag-")).map(i => i.id)));
const land = name => ({name, shapes: [], pads: [{kind: "pad", number: "1", shape: "round", x: 0, y: 0, w: 1, h: 1, layer: "Top"}]});
const freeName = (docs, name) => { for (let n = 1;; n++) { const x = n > 1 ? name + " " + n : name; if (!docs.some(d => d.name.toLowerCase() === x.toLowerCase())) return x; } };
const pickAt = (list, p) => list.length ? list[Math.floor(p * list.length)] : null; const immediate = () => new Promise(r => setImmediate(r));
const locked = p => WaffleRevisionRecord.locked(p), proj = w => w.session.project, refOf = (w, id) => w.session.getDocumentRef(id);
const drafts = p => RV.list(p).filter(r => r.status === "draft"), unavail = p => RV.unavailable(p);
const entryIds = p => new Set([...RV.list(p).map(r => r.id), ...(p.revision?.id ? [p.revision.id] : [])]);
const withdraw = (run, tag, w) => run.withdrawn.set(tag, new Set(run.withdrawn.get(tag)).add(w.name));
const draftOp = async (w, fn, label, o) => { const files = await designFiles(w); return quietEdit(w, p => fn(p, files), o) ? label : null; };
function newObject(p, id, {tags: n, files, documents = p.documents}, what = files ? EDITS[n % EDITS.length] : "track") {
  const main = k => p.documents.find(d => d.kind === k && !madeDocument(d.id))?.id, sheet = main("schematic");
  if (["image", "paste"].includes(what) && sheet)
    return {on: sheet, item: {id, kind: "image", x: n, y: 1, w: 5, h: 5, name: id + ".png", src: "data:image/png;base64," + Buffer.from(id).toString("base64")}};
  const name = what === "standardPart" ? "tag-standard" : id, newest = p.library.findLast(d => isMade(d) && !(what === "mirroredPart" && d.mirrorOf));
  const part = def => ({id, kind: "part", ref: "U" + n, value: "", def, x: n, y: 1, angle: 0, layer: "Top", pinNets: {}});
  const trk = {id, kind: "track", points: [[n, 1], [n + 1, 1]], width: 0.2, layer: "Top", net: ""};
  if (what === "sheet" || what === "board") {
    const own = what + "-" + id, on = p.documents.findLast(d => d.id.startsWith(what + "-"))?.id ?? own;
    const item = what === "board" ? trk : newest && n % 2 ? part(newest.id) : {id, kind: "wire", points: [[n, 1], [n + 1, 1]]};
    const mk = what === "board"
      ? {...Waffle.sheet("pcb", freeName(documents, "Board")), id: on, outline: [[0, 0], [90, 0], [90, 40], [0, 40]], pcbDrawing: {annotations: {}, pourUnverified: ["pour"]}}
      : {...Waffle.sheet("schematic", freeName(documents, "Sheet")), id: on};
    return {on, item, sheet: on !== own ? undefined : mk};
  }
  if (what === "sheetSymbol" && sheet)
    return {on: sheet, item: {id, kind: "sheetsymbol", sheet: "sheet-" + id, name: id, x: n, y: 20, w: 20, h: 20, entries: []},
      sheet: {...Waffle.sheet("schematic", freeName(documents, "sheet")), id: "sheet-" + id}};
  if (what === "alternate" && newest) return {alternate: {id, def: newest.id}};
  const made = {id: "def-" + name, name, symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1"}]},
    footprint: {...land(name), model3d: {file: name + ".step", stepText: "ISO-10303-21;\n" + name + "\nEND-ISO-10303-21;\n"}},
    ...(what === "mirroredPart" && newest && {mirrorOf: newest.id})};
  const definition = what === "part" || p.library.some(d => d.id === made.id) ? undefined : made; if (what === "definition") return {definition};
  const placedObj = /part$/i.test(what) && (what === "part" ? newest : made);
  return placedObj ? {on: sheet && n % 2 ? sheet : main("pcb"), item: part(placedObj.id), definition} : {on: main("pcb"), item: trk};
}
function put(p, {on, item, sheet, definition, alternate, move, rename}, there = true) {
  const by = there ? 1 : -1; if (rename) for (const d of p.documents) if (d.id === rename.id) d.name = there ? rename.to : rename.from;
  if (move) for (const x of p.documents.flatMap(d => [d, ...d.items])) if (x.id === move) { const pts = x.points || x.outline; if (pts) for (const at of pts) at[1] += by; else x.y += by; }
  if (alternate) { const {parts} = (p.variants ||= [{id: "lite", name: "Lite", parts: {}}])[0]; if (there) parts[alternate.id] = {alternate: {def: alternate.def}}; else delete parts[alternate.id]; }
  for (const [listOf, obj] of [[() => p.documents, sheet], [() => p.library, definition], [() => p.documents.find(d => d.id === on)?.items, item]])
    if (obj) { const list = listOf() || [], at = list.findIndex(i => i.id === obj.id); if (there && at < 0) list.push(clone(obj)); else if (!there && at >= 0) list.splice(at, 1); }
}
const uses = p => [...p.documents.flatMap(d => (d.items || []).filter(i => i.kind === "part").map(i => [i.id, i.def])),
  ...(p.variants || []).flatMap(v => Object.entries(v.parts || {}).filter(([, e]) => e.alternate?.def).map(([k, e]) => [k, e.alternate.def]))];
const orphans = (p, lib = p.library) => { const h = new Set(lib.map(d => d.id)); return uses(p).filter(([, d]) => !h.has(d)).map(([u, d]) => u + " uses " + d); };
const unshown = p => {
  const h = new Set(p.documents.map(d => d.id));
  return Array.from(p.documents).flatMap(d => (d.items || []).filter(i => i.kind === "sheetsymbol" && !h.has(i.sheet)).map(i => i.id + " shows " + i.sheet));
};
const places = docs => clone(Array.from(docs, d => [d.id, d.name, d.outline, Array.from(d.items).filter(i => String(i.id).startsWith("tag-"))
  .map(i => [i.id, i.x, i.y, i.points, i.def]).sort()]).sort());
const mirrored = (p, whole) => {
  const h = new Map(p.library.map(d => [d.id, d])); return [...new Set(uses(p).map(([, d]) => d))].filter(id => h.get(id)?.mirrorOf && h.has(h.get(id).mirrorOf) === whole);
};
const inUse = p => {
  const u = new Set(uses(p).map(([, d]) => d));
  return new Set([...u, ...p.library.filter(d => u.has(d.id)).map(d => d.mirrorOf), ...p.documents.filter(d => d.items.length).map(d => d.id)]);
};
const followDimensions = p => globalThis.WaffleBoardEdit?.followDimensions(p);
function checkDimension(p, who) {
  const items = p.documents.flatMap(d => d.items), dim = items.find(i => i.id === "base-dimension");
  if (dim) assert.deepEqual(clone(dim.points), ENDS.map(id => items.find(i => i.id === id)).map(v => [v.x, v.y]), who + " dimension");
}
async function folder(fields, {behind} = {}) {
  const p = Object.assign(Waffle.project("Two windows"), fields), board = boardOf(p);
  board.items.push({id: "base-track", kind: "track", points: [[0, 0], [5, 0]], width: 0.2, layer: "Top", net: ""},
    ...ENDS.map((id, n) => ({id, kind: "via", x: 10 * n, y: 30, diameter: 0.6, drill: 0.3, net: "", layer: "Multi"})),
    {...WafflePCBDraw.dimensionItem("aligned", [[0, 30], [behind ? 9 : 10, 30]], {offset: 2, refs: ENDS.map(id => ({id}))}), id: "base-dimension"});
  p.layoutBlocks = [{format: "waffle-block", version: 2, id: "block", name: "Block", size: [1, 1], bounds: [0, 0, 1, 1],
    library: [{id: "def-block", name: "Block part", footprint: land("Block part")}],
    items: [{id: "block-part", kind: "part", def: "def-block", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}}]}];
  const m = M.fromEditor(p, {entryDocument: board.id}), saves = {n: 0};
  const storage = WaffleBrowserProject.create(m.manifestPath, new Map(m.files.map(x => [x.path, F.serialize(x.file)])), {temporary: false});
  return {...storage, host: attachmentsHost(storage.host, saves), files: storage.host, drafts: shelf(), saves};
}
const loss = {share: 0, random: null, rest: 0, apart: Number(process.env.APART || 60), count: 0};
function losableWorker() {
  const waiting = new Set(); let lost;
  return (op, held, work) => new Promise((resolve, reject) => {
    if (lost) return reject(lost); waiting.add(reject);
    const crash = () => { lost = Object.assign(Error("The project worker stopped (test)."), {code: "worker-lost"}); loss.rest = loss.apart; loss.count++; for (const f of waiting) f(lost); };
    const at = held && op !== "restore" && --loss.rest < 0 && loss.random?.() < loss.share ? (loss.random() < 0.5 ? "asked" : "answered") : null; if (at === "asked") return crash();
    work().finally(() => { waiting.delete(reject); if (at && !lost) { waiting.add(reject); crash(); } }).then(resolve, reject);
  });
}
async function meanwhile(w) { const {waiting} = w; if (!waiting || waiting.calls--) return; w.waiting = null; await (w.running = waiting.run()); }
async function window_(storage, name, {lazy = false, away} = {}) {
  const before = new Map(), recovered = []; let engine, session;
  const enter = (project, apply, doc) => { if (!w.shared) return apply(); w.shared.last = null; w.shared.host.outside(project, apply, doc); };
  const install = ({result, old, list, at}) => {
    const shown = list.find(d => d.id === result.id) || old, owner = shown || result.owner;
    enter(session?.project, () => {
      if (shown) { for (const k of Object.keys(shown)) delete shown[k]; Object.assign(shown, result.owner); } if (!list.includes(owner)) list.splice(at, 0, owner);
    }, shown);
    const held = new Set([result.id, ...(result.owner.items || []).map(i => i.def)]);
    for (const s of [...w.undo, ...w.redo]) for (const k of ["definition", "sheet"]) if (held.has(s.object?.[k]?.id)) s.object = {...s.object, [k]: undefined};
    for (const id of held) w.shared?.undone.delete(id); return owner;
  };
  const restoreDraft = await captureRestore({project: () => session.project, info: t => w.notes.push(t), markUnsaved() {},
    edit(fn) { WaffleRevisionRecord.commit(session.project, () => edit(w, fn, {seal: true})); }, replaceProject: async p => (recovered.push(p), true)}, () => session);
  const w = {name, recovered, before, undo: [], redo: [], deleted: new Set(), created: new Set(), opened: new Set(), removed: new Set(),
    hidden: new Set(), messages: [], notices: [], notes: [], diagnostics: [], seq: 0};
  session = await WaffleFolderProject.open(storage, {
    host: storage.host, draftStore: storage.drafts, restoreDraft, install, installSettings: enter, uninstall: (p, apply) => enter(p, apply), workerFactory: () => {
      const job = WaffleFolderProjectEngine.create(), losable = losableWorker(); engine ??= job;
      return {run: (op, msg, read, readBatch) => losable(op, job === engine, async () => {
        if (op === "restore" || op === "manifest" && msg.install !== false) engine = job;
        const once = before.get(op); if (once) { before.delete(op); await once(); }
        await meanwhile(w); const result = await job.run({op, ...msg, read, readBatch}); await meanwhile(w);
        const reply = "reply:" + op; if (before.has(reply)) { const fn = before.get(reply); before.delete(reply); await fn(); }
        return result;
      }), close() {}};
    }
  });
  for (const fn of ["save", "synchronize", "designFiles", "resolveConflict"]) {
    const ask = session[fn];
    session[fn] = async (...a) => { for (let left = 5;; left--) try { return await ask(...a); } catch (e) { if (!loss.count || e.code !== "worker-restarted" || !left) throw e; } };
  }
  Object.assign(w, {session}); Object.defineProperty(w, "engine", {get: () => engine});
  session.on((ev, d) => {
    if (ev === "diagnostic") { w.diagnostics.push(d.message); if (process.env.DEBUG) console.log("DIAG w" + name, d.message); }
    if (ev === "outside" && d.read) { w.undo = []; w.redo = []; } if (ev === "outside" && loss.count) w.followed = true; if (ev === "revision-switched") w.messages.push(d.message);
    if (ev === "outside" && d.notice) w.notices.push(d.notice);
  });
  if (lazy) { const first = boardOf(session.project); if (first) await session.ensureDocument(first.id, {purpose: away ? "view" : "test"}); return w; }
  if (!away) await session.requireClosure?.({purpose: "test"}); for (const d of session.documents()) await session.ensureDocument(d.id, {purpose: away ? "view" : "test"});
  await session.revisionStore(); return w;
}
function edit(w, fn, {seal = false, object, there = true, fields} = {}) {
  const p = proj(w), before = snapshot(p); const whole = fields ? {fields: clone(settingsOf(p))} : {project: clone({...settingsOf(p), documents: p.documents, library: p.library})};
  let result; const make = () => { result = fn(p); followDimensions(p); }; if (w.shared) { w.shared.last = null; w.shared.host.edit(make, {flush: false}); } else make();
  const changes = changesOf(before, p); if (changes.length) { w.session.record(changes, {atomic: true}); w.undo.push(object ? {object, there} : whole); w.redo = []; }
  if (seal) { w.undo = []; w.redo = []; } return result;
}
function restore(w, from, to) {
  const s = from.pop(); if (!s) return false; const p = proj(w), before = snapshot(p);
  if (s.object) { put(p, s.object, !s.there); to.push({...s, there: !s.there}); }
  else if (s.fields) {
    to.push({fields: clone(settingsOf(p))}); for (const k of Object.keys(p)) if (!META.includes(k) && k !== "documents") delete p[k]; Object.assign(p, clone(s.fields));
  } else {
    to.push({project: clone({...settingsOf(p), documents: p.documents, library: p.library})}); for (const k of Object.keys(p)) if (!META.includes(k)) delete p[k];
    for (const [k, v] of Object.entries(s.project)) if (!META.includes(k)) p[k] = clone(v);
    for (const key of ["documents", "library"]) {
      const byId = new Map(p[key].map(d => [d.id, d]));
      p[key].splice(0, p[key].length, ...clone(s.project[key]).map(d => { const ld = byId.get(d.id); if (!ld) return d; for (const k of Object.keys(ld)) delete ld[k]; return Object.assign(ld, d); }));
    }
  }
  followDimensions(p); const changes = changesOf(before, p); if (changes.length) w.session.record(changes, {atomic: true, restored: true}); return true;
}
const inSession = w => !!w.shared?.host.Live.active();
async function share(w) {
  const net = live.network(), key = "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456";
  const derived = fn => { const p = proj(w), bf = snapshot(p); fn(); const c = changesOf(bf, p); if (c.length) w.session.record(c, {atomic: true}); };
  const host = live.editor(net, "Host", proj(w), {journal: true, folder: w.session, derived}), guest = live.editor(net, "Guest", Waffle.project("Mine"), {journal: true});
  await host.Live.start("wss://relay.test", key); await guest.Live.join("wss://relay.test", key, {host: host.id, salt: "S".repeat(22)});
  await live.until(() => guest.session()?.r && guest.project.id === proj(w).id, "guest joined"); w.shared = {host, guest, seen: tagsOf(guest.project), undone: new Set()};
}
const lastEdit = (w, id, was = null) => { if (inSession(w)) Object.assign(w.shared, {last: id, was, made: placed(proj(w), id)}); };
const delivered = async () => { for (let i = 0; i < 3; i++) await live.tick(); };
const seen = Object.fromEntries(["live sessions ended", "guest edits in the folder", "guest edits during a first read",
  "edits of the other window at the guest", "undone in the session", "documents renamed for a save",
  "ends of a dimension moved apart", "edits right behind the other window's", "guests on another draft",
  "moves of what the guest holds", "recovered in the window", "recovered as the folder has them",
  "recovered with files held in memory", "recovered as a copy", "copies saved"].map(k => [k, 0]));
const placed = (p, id) => {
  const doc = p.documents.find(d => d.items.some(i => i.id === id)), item = doc?.items.find(i => i.id === id), alternate = p.variants?.[0]?.parts[id];
  return clone({on: doc?.id ?? null, item: item ?? null, alternate: alternate ?? null,
    definition: p.library.find(d => d.id === (item?.def ?? alternate?.alternate.def ?? "def-" + id)) ?? null});
};
const shown = p => clone({open: p.revision ?? null, documents: p.documents.map(d => d.id).sort(),
  library: p.library.map(d => d.id).sort(), uses: uses(p).map(String).sort(), tags: [...tagsOf(p)].sort()});
async function checkShared(w, run, op) {
  if (!w.shared || w.shared.over) return; const {host, guest} = w.shared; await w.running; if (run.away) return;
  if (["deliver", "read"].includes(op) && inSession(w)) await live.until(() => !inSession(w) || isDeepStrictEqual(shown(guest.project), shown(proj(w))), "guest sync");
  else host.Live.flush(); await delivered(); assert.equal(guest.Live.active(), host.Live.active()); checkDimension(guest.project, "guest");
  if (inSession(w)) {
    for (const e of [host, guest]) assert.equal(e.session().r.stats().repairs, 0); assert.deepEqual(shown(guest.project), shown(proj(w)));
    const {library, documents} = shown(guest.project), used = new Set([...inUse(guest.project), ...run.disk.used, ...run.kept]);
    assert.deepEqual([...library, ...documents].filter(id => w.shared.undone.has(id) && !used.has(id)), []);
    if (w.shared.last) { assert.ok(host.Live.historyAvailability().undo); for (const p of [host.project, guest.project]) assert.deepEqual(placed(p, w.shared.last), w.shared.made); }
    const tags = tagsOf(guest.project), other = "tag-" + (w.name === "1" ? 2 : 1) + "-";
    if ([...tags].some(t => t.startsWith(other) && !w.shared.seen.has(t))) seen["edits of the other window at the guest"]++; w.shared.seen = tags; return;
  }
  w.shared.over = true; seen["live sessions ended"]++; assert.ok(guest.unsaved);
  assert.deepEqual([...w.shared.seen].filter(t => !tagsOf(guest.project).has(t) && !run.withdrawn.has(t)), []);
}
async function readable(w) {
  const {session} = w, rd = async (m, ownerId, ref) => { const g = await session[m]({ownerId, assetRef: ref, modelRef: ref}); assert.equal(F.sha256(g.bytes ?? g), ref.sha256); };
  for (const d of proj(w).documents) for (const i of d.items) if (i.asset) await rd("readAsset", d.id, i.asset);
  for (const d of proj(w).library) if (d.footprint?.model3d?.model) await rd("readModel", d.id, d.footprint.model3d.model);
}
const placedTwice = ({session}) => session.project.library.map(d => d.id).filter(id => session.modified(id) && !session.metrics().loaded.includes(id) && session.getDocumentRef(id));
const lostAsset = ({away, disk}, e) => !!away && disk.paths.assets.includes(away.path) &&
  (e.path === away.path || e.message.includes(away.path) || /attachment|original|native model/i.test(e.message));
const written = (plan, opts) => onDisk(WaffleBrowserProject.create(COPY, new Map(plan.map(({path: p, data, bytes, text}) =>
  [p, bytes ?? (text === undefined ? WaffleBase64.decode(data) : te.encode(text))])), {temporary: false}), opts);
async function copied({recovered}, away) {
  const job = WaffleFolderProjectEngine.create(); await job.run({op: "convert", project: clone(recovered.at(-1)), manifest: COPY});
  return written((await job.run({op: "conversionPlan"})).plan, {partial: true, away, lacks: away?.path});
}
async function crash(w, storage, run) {
  if (w.shared) run.copies.push(...tagsOf(w.shared.guest.project));
  const {count} = loss, {session} = w, revisions = await heldBy(w), held = new Set([...union(revisions), ...(run.away ? [] : w.hidden)]);
  const alike = w.saves === storage.saves.n && !session.conflicts.size && !run.away && !placedTwice(w).length;
  const norm = b => td.decode(b).replace(/("kind":"\w+Settings?","id":")[^"]+/g, "$1").replace(/("kind":"(?:library|document)",.*"order":")[^"]+/g, "$1");
  const files = async s => (await s.designFiles().catch(e => { if (/not read in this window yet|is taken by another document/.test(e.message)) return {files: []}; throw e; })).files
    .map(f => [f.path, norm(f.bytes)]).sort();
  const settings = p => ({revisions: [], ...settingsOf(p), layoutBlocks: null, revisionsUnavailable: null}), fields = settings(proj(w)), design = await files(session);
  const older = new Set((await session.listDrafts()).map(o => o.head.stamp)), {dirty} = session;
  const refused = async work => { try { await work(); } catch (e) { if (!lostAsset(run, e)) throw e; return true; } };
  if (await refused(() => session.flushDrafts({required: true}))) return false; if (loss.count !== count) return crash(w, storage, run);
  const next = Object.assign(await window_(storage, w.name, {away: run.away, lazy: !!run.away}), {followed: true, run, created: w.created, opened: w.opened});
  const disk = run.disk = await run.readDisk(), work = new Set(disk.tags), ids = entryIds(proj(w));
  Object.assign(next, {saves: storage.saves.n, read: disk, hidden: run.away ? w.hidden : new Set()}); const lost = t => !work.has(t) && !run.withdrawn.has(t) && !run.left.has(t);
  const leftOut = back => {
    const named = pat => next.notes.flatMap(text => [...text.matchAll(pat)]).flatMap(m => m[1].replaceAll("Rev ", "").split(", "));
    const letters = named(/Recovered without ([^:]+):/g), reverted = named(/Rev (\S+) is the folder's draft again/g), reopened = named(/Rev (\S+) is a draft again/g);
    if (!run.away) return assert.deepEqual([...letters, ...reverted, ...reopened], []);
    const idsOf = ls => new Set([...RV.list(proj(w)), RV.working(proj(w))].filter(r => ls.includes(r?.letter)).map(r => r.id));
    const out = idsOf(letters), unreadIds = idsOf([...letters, ...reverted, ...reopened]), rest = union(new Map([...revisions].filter(([id]) => !unreadIds.has(id))));
    for (const t of [...held, ...w.hidden]) if (unreadIds.size && !rest.has(t) && !disk.tags.has(t)) withdraw(run, t, w); if (reverted.length) seen["recovered as the folder has them"]++;
    if (!back) return; const {project} = next.session, inFolder = new Set([...disk.list, disk.working].map(r => r?.id));
    assert.deepEqual([...out].filter(id => id && inFolder.has(id)), []); for (const id of out) w.deleted.add(id);
    assert.deepEqual([...idsOf(reverted)].filter(id => RV.find(project, id)?.status !== "draft"), []);
    assert.deepEqual([...idsOf(reopened)].filter(id => project.revision?.id !== id || project.revision.status !== "draft"), []);
    const inState = ({list, working}, id) => [...list, working].find(r => r?.id === id);
    const asRead = id => inState(disk, id) && isDeepStrictEqual(inState(disk, id), inState(w.read, id));
    const labels = p => new Map(RV.list(p).map(r => [r.id, [r.letter, r.notes]])), bL = labels(proj(w)), nL = labels(project);
    assert.deepEqual([...bL].filter(([id]) => !out.has(id) && asRead(id) && !isDeepStrictEqual(nL.get(id), bL.get(id)) && project.revision?.id !== id), []);
  };
  for (const offer of await next.session.listDrafts()) {
    if (older.has(offer.head.stamp)) { await next.session.resolveDraft(offer, "discard"); continue; } assert.ok(dirty); const {revision} = proj(w);
    if (alike && (!revision || revision.id) && !locked(proj(next))) assert.equal(offer.state, "matches");
    if (offer.state === "matches") {
      await next.session.resolveDraft(offer, "restore"); leftOut(true); if (alike) assert.deepEqual(settings(proj(next)), fields);
      if (alike && design.length) assert.deepEqual(await files(next.session), design); assert.deepEqual(orphans(proj(next)).filter(u => !disk.uses.includes(u)), []);
      for (const t of union(await heldBy(next))) work.add(t); next.deleted = w.deleted; seen["recovered in the window"]++;
      if (proj(next).revisionAssets) seen["recovered with files held in memory"]++; continue;
    }
    if (await refused(() => next.session.resolveDraft(offer, "separate"))) { assert.ok((await next.session.listDrafts()).some(o => o.head.stamp === offer.head.stamp)); return false; }
    leftOut(); const copy = await copied(next, run.away); checkLabels("the recovered copy", copy); for (const t of copy.tags) work.add(t);
    for (const r of copy.list) if (!disk.held.has(r.id) && !ids.has(r.id)) {
      assert.notEqual(r.fromId, proj(w).revision?.id);
      if (r.status === "draft" && !session.conflicts.size && !w.opened.has(r.fromId)) assert.notEqual(designIn(copy, r.id), designIn(w.read, r.fromId));
    }
    assert.deepEqual([...held].filter(lost), []); for (const t of held) if (!disk.tags.has(t)) withdraw(run, t, w); seen["recovered as a copy"]++;
  }
  assert.deepEqual([...held].filter(lost), []); run.wins[run.wins.indexOf(w)] = next; return true;
}
function step(w, from, to, run, redo) {
  const p = proj(w), tags = tagsOf(p), ids = entryIds(p), s = from.at(-1); const own = t => t.startsWith("tag-" + w.name + "-") || w.removed.has(t), last = !redo && w.shared?.last;
  if (inSession(w)) w.shared.host.Live.undo(redo);
  else if (w.shared || !restore(w, from, to)) return false; const now = tagsOf(p), nowIds = entryIds(p); for (const t of tags) if (!now.has(t) && own(t)) withdraw(run, t, w);
  if (redo || s?.there === false) for (const t of now) if (!tags.has(t) && run.withdrawn.get(t)?.delete(w.name) && !run.withdrawn.get(t).size) {
    run.withdrawn.delete(t); for (const x of run.wins) if (x !== w) x.shared?.seen.delete(t);
  }
  for (const id of ids) if (!nowIds.has(id) && w.created.has(id)) w.deleted.add(id);
  if (inSession(w)) {
    assert.deepEqual([...tags].filter(t => !now.has(t) && !own(t)), []); if (last) assert.deepEqual([now.has(last), placed(p, last).item], [false, w.shared.was]);
    if (now.size !== tags.size) seen["undone in the session"]++;
    for (const k of ["def-", "sheet-", "board-"]) {
      for (const t of tags) if (!now.has(t)) w.shared.undone.add(k + t); for (const t of now) if (!tags.has(t)) w.shared.undone.delete(k + t);
    }
    w.shared.last = null;
  }
  return true;
}
const copyOnly = w => w.diagnostics.some(t => /is not read in this window yet/.test(t)); const nameTaken = t => /is taken by another document\. Rename one/.test(t);
const withoutUnread = w => w.messages.some(t => /the kept draft does not include/.test(t));
const unread = w => { const ids = new Set(proj(w).documents.map(d => d.id)); return w.session.documents().filter(d => !ids.has(d.id)); };
function rename(w) {
  const taken = d => w.session.documents().some(x => x.id !== d.id && x.kind === d.kind && x.name.toLowerCase() === d.name.toLowerCase());
  const doc = proj(w).documents.find(d => w.session.getDocumentRef(d.id)?.name !== d.name && taken(d)); if (!doc) return false;
  const object = {rename: {id: doc.id, from: doc.name, to: freeName(w.session.documents(), doc.name + " " + w.name)}};
  edit(w, p => put(p, object), {object}); w.run.renamed.add(doc.id); seen["documents renamed for a save"]++; return true;
}
async function read(w, start) {
  const {waiting} = w, more = unread(w).length;
  try { await start(); if (more && waiting && !w.waiting) seen["guest edits during a first read"]++; }
  catch (e) {
    if (!/manifest changed/.test(e.message)) throw e; await w.session.synchronize([], true); w.followed = true; if (w.session.conflicts.size || copyOnly(w)) return false; await start();
  }
  return true;
}
const readDocument = (w, id) => read(w, () => w.session.documents().some(d => d.id === id) && w.session.ensureDocument(id, {purpose: "test"}));
const readAll = w => read(w, () => w.session.requireClosure({purpose: "release"})); const whole = async w => await readAll(w) && (await w.session.revisionStore(), true);
async function designFiles(w) { const {waiting} = w, f = await w.session.designFiles(); return w.waiting === waiting ? f : w.session.designFiles(); }
const objects = w => locked(proj(w)) ? [] : proj(w).documents.flatMap(d => d.items).filter(i => String(i.id).startsWith("tag-")); const mainBoard = w => boardOf(proj(w));
const outlines = w => locked(proj(w)) ? [] : proj(w).documents.filter(d => d.outline && madeDocument(d.id));
const quietEdit = (w, fn, opts) => { try { edit(w, fn, opts); return true; } catch (e) { if (e.quiet) return false; throw e; } };
const OPS = {
  async edit(w, pick, run, what) {
    if (pick < 0.5 && inSession(w)) {
      const n = tagsOf(proj(w)).size; await w.session.synchronize([], true); w.followed = true;
      if (inSession(w) && tagsOf(proj(w)).size > n) seen["edits right behind the other window's"]++;
    }
    if (locked(proj(w))) return null; const id = "tag-" + w.name + "-" + (++run.tags), open = RV.working(proj(w));
    if (open?.id && open.status === "draft") run.origin.set(id, {id: open.id, letter: open.letter, at: run.step});
    const object = newObject(proj(w), id, {...run, documents: w.session.documents()}, what);
    if (what === "paste" && object.item.src && !w.shared) {
      const data = object.item.src.split(",")[1], bytes = WaffleBase64.decode(data); const asset = {sha256: F.sha256(bytes), mediaType: "image/png", byteLength: bytes.length};
      w.session.stageAttachment(run.storage.host.stage({ownerId: object.on, assetRef: asset, data})); delete object.item.src; object.item.asset = asset;
    }
    edit(w, p => { put(p, object); if (inSession(w) && object.item?.def && !object.definition) p.library.find(d => d.id === object.item.def).description = id; }, {object});
    lastEdit(w, id); return "edit " + id;
  }, async move(w, pick, run) {
    const ids = [...objects(w), ...outlines(w)].map(i => i.id), at = pick * ids.length, id = ids[Math.floor(at)]; if (!id) return null;
    const object = {move: id}, make = () => edit(w, p => put(p, object), {object});
    if (at % 1 >= 0.5 || !inSession(w) || !tagsOf(w.shared.guest.project).has(id)) { make(); return "move " + id; }
    const {host, guest} = w.shared, hold = lock => { for (const p of host.session().peers.values()) Object.assign(p, {lock, lockAt: Date.now()}); };
    host.Live.flush(); await delivered(); await OPS.edit(w, 1, run); const {last, was, made} = w.shared;
    make(); hold([id]); host.Live.flush(); hold([]); Object.assign(w.shared, {last, was, made}); const where = p => (({x, y, points}) => ({x, y, points}))(placed(p, id).item);
    assert.deepEqual(where(proj(w)), where(guest.project)); await delivered(); assert.deepEqual(placed(proj(w), id).item, placed(guest.project, id).item);
    seen["moves of what the guest holds"]++; return "edit " + last + " and move " + id;
  }, async moveEnd(w, pick) {
    const p = proj(w), at = +(pick * 2 % 1 < 0.5); if (locked(p) || !placed(p, ENDS[at]).item) return null; if (inSession(w)) await delivered();
    const object = {move: ENDS[at]}, was = placed(p, ENDS[at]).item; edit(w, p => put(p, object), {object}); lastEdit(w, ENDS[at], was);
    if (inSession(w) && placed(w.shared.guest.project, ENDS[1 - at]).item) {
      w.shared.guest.edit(p => put(p, {move: ENDS[1 - at]})); w.shared.host.Live.flush(); await delivered(); seen["ends of a dimension moved apart"]++;
    }
    return "move " + ENDS[at];
  }, async remove(w, pick, run) {
    const {item, on} = placed(proj(w), pickAt(inSession(w) ? [] : objects(w), pick)?.id); if (!item) return null; withdraw(run, item.id, w); w.removed.add(item.id); run.kept.add(on);
    edit(w, p => put(p, {on, item}, false), {object: {on, item}, there: false}); return "delete " + item.id;
  }, async unused(w) {
    const p = proj(w), used = new Set([...uses(p).map(([, d]) => d), ...p.library.map(d => d.mirrorOf)]); const definition = clone(p.library.findLast(d => isMade(d) && !used.has(d.id)));
    if (!definition || locked(p)) return null; edit(w, p => put(p, {definition}, false), {object: {definition}, there: false}); return "delete unused " + definition.id;
  }, async note(w, _, run) {
    if (RV.working(proj(w))?.status !== "draft") return null; edit(w, p => RV.setNotes(p, "note " + w.name + (++run.notes)), {fields: true}); return "note";
  }, async hold(w) {
    const p = proj(w), s = w.host ??= WaffleProjectSession.create(p, p.documents[0].id); const host = {activeProjectId: () => s.id, session: () => s, project: () => p};
    w.held = {current: WaffleProjectSession.holdDraft(host), captured: WaffleProjectSession.capture(host), tags: p.revision?.id ? new Set() : tagsOf(p)}; return "hold";
  }, async olderRelease(w) {
    const r = RV.working(proj(w));
    return r?.status !== "draft" || r.id ? null : draftOp(w, (p, files) => { RV.freeze(p, {files, checks: []}); delete p.revision.id; }, "release " + r.letter, {seal: true});
  }, async olderNext(w) {
    const r = RV.working(proj(w)); if (!r || r.status === "draft" || r.id) return null; edit(w, p => { RV.newFrom(p, null); delete p.revision.id; }, {seal: true}); return "next draft";
  }, async save(w) { return await save(w) ? "save" : null; }, async saveBoard(w) { return (await save(w, {documentId: mainBoard(w).id})).saved ? "save board" : null; },
  async copy(w, _, run) {
    let copy;
    try { copy = await w.session.copyTo(COPY); }
    catch (e) { if (/changed on disk|changed while preparing the copy/.test(e.message) || run.away?.lost && /native file/.test(e.message) || w.session.conflicts.size) return null; throw e; }
    if (withoutUnread(w)) return "copy without unread"; const {tags, saved} = await written(copy.plan, {lacks: run.away?.path}), held = union(await heldBy(w)), board = mainBoard(w);
    if (!run.away) checkDimension({documents: saved}, "the copy");
    if (!run.away && !w.session.modified(board.id)) {
      const {path: p} = w.session.getDocumentRef(board.id), {data, bytes = WaffleBase64.decode(data)} = copy.plan.find(f => f.path === p); run.storage.standalone = {id: board.id, path: p};
      try { assert.deepEqual(Buffer.from(await w.session.copyStandalone()), Buffer.from(bytes)); } finally { delete run.storage.standalone; }
    }
    assert.deepEqual([...held].filter(t => !tags.has(t)), []); if (!unread(w).length) assert.deepEqual([...tags].filter(t => !held.has(t)), []); seen["copies saved"]++; return "copy";
  }, async crash(w, _, run) { return inSession(w) || run.disk.paths.documents.includes(run.away?.path) || copyOnly(w) ? null : await crash(w, run.storage, run) ? "crash" : null; },
  async lose(w, pick, run) {
    if (run.away) return null; const {documents, library, revisions, assets} = run.disk.paths, paths = pick < 0.5 ? documents : library.concat(revisions, assets);
    const p = pickAt(paths, pick * 2 % 1), now = p && run.file(p); if (!now) return null;
    run.away = {path: p, bytes: now.bytes, lost: run.file(p, pick * 100 % 1 < 0.5 ? null : now.bytes.subarray(0, now.bytes.length - 40))}; return (run.away.lost ? "damage " : "lose ") + p;
  }, async giveBack(w, _, run) {
    const {away} = run; if (!away) return null; giveBack(run); run.away = null;
    for (const x of [...run.wins]) {
      await x.session.synchronize([away.path]);
      if (!x.session.conflicts.size) await read(x, () => x.session.requireClosure({purpose: "release", only: proj(x).documents.map(d => d.id).filter(x.session.getDocumentRef)}));
      x.followed = true; await x.session.revisionStore(); assert.deepEqual(RV.unavailable(proj(x)), []);
    }
    return "the file is back";
  }, async discard(w, _, run) {
    await OPS.review(w); const {session} = w, board = mainBoard(w); if (inSession(w) || locked(proj(w)) || !session.modified(board.id)) return null; const before = tagsOf(proj(w));
    if (!await session.discardDocument(board.id, owner => { edit(w, () => WaffleFolderProject.update(board, clone(owner)), {seal: true}); return true; })) return null;
    for (const t of before) if (!tagsOf(proj(w)).has(t)) withdraw(run, t, w); return "delete the unsaved edits of the board";
  }, async review(w) { await OPS.deliver(w); await review(w); return "review"; },
  async deliver(w) { await w.session.synchronize([], true); if (nameTaken(w.diagnostics.at(-1))) rename(w); await w.session.revisionStore(); return "deliver"; }, async read(w, pick) {
    const [next] = unread(w); if (!next || !await (pick < 0.5 ? readDocument(w, next.id) : readAll(w))) return null; assert.ok(!unread(w).some(d => d.id === next.id)); return "read";
  }, async newDraft(w) {
    if (!RV.working(proj(w))) { edit(w, p => RV.start(p, {}), {fields: true}); return "start"; } return draftOp(w, (p, files) => RV.newFrom(p, null, {files}), "new draft");
  }, async open(w, pick) {
    const target = pickAt(drafts(proj(w)), pick); if (!target) return null; const ok = await draftOp(w, (p, files) => RV.switchTo(p, target.id, {files}), "open " + target.letter);
    if (ok) w.opened.add(target.id); return ok;
  }, async startFrom(w, pick) {
    const target = pickAt(RV.list(proj(w)).filter(r => !unavail(proj(w)).some(x => x.id === r.id)), pick);
    return target ? draftOp(w, (p, files) => RV.newFrom(p, target.id, {files}), "start from " + target.letter) : null;
  }, async release(w) {
    const r = RV.working(proj(w)); return r?.status !== "draft" ? null : draftOp(w, (p, files) => RV.freeze(p, {files, checks: []}), "release " + r.letter, {seal: true});
  }, async delete(w, pick, run) {
    const target = pickAt(drafts(proj(w)), pick); if (!target) return null;
    let held; try { held = tagsOf(RV.designOf(proj(w), target.id)); } catch { held = run.disk.held.get(target.id) || []; }
    for (const t of held) withdraw(run, t, w); edit(w, p => RV.remove(p, target.id), {fields: true}); w.deleted.add(target.id); return "delete " + target.letter;
  }, async relabel(w, pick) {
    const parked = drafts(proj(w)), r = pick * 8 % 1 < 0.5 && pickAt(parked, pick * 16 % 1) || RV.working(proj(w)); if (r?.status !== "draft" || inSession(w)) return null;
    const letter = "ABCDEFGH"[Math.floor(pick * 8)];
    return quietEdit(w, p => RV.relabel(p, parked.includes(r) ? r.id : "working", letter), {fields: true}) ? "relabel " + r.letter + "→" + letter : null;
  }, async obsolete(w, pick) {
    const target = pickAt(RV.list(proj(w)).filter(r => r.status !== "draft"), pick); if (!target) return null;
    edit(w, p => RV.setStatus(p, target.id, target.status === "released" ? "obsolete" : "released"), {fields: true}); return "Rev " + target.letter + " is " + target.status;
  }, async share(w) { return w.shared ? null : (await share(w), "share"); }, async guestEdit(w, pick, run, what) {
    if (!inSession(w) || !w.shared.guest.Live.active()) return null;
    if (pick < 0.5 && !w.waiting) { w.waiting = {calls: Math.floor(pick * 16), run: () => OPS.guestEdit(w, 1, run, what)}; return "guest waits"; }
    const {guest} = w.shared, open = guest.project.revision; if (locked(guest.project)) return null; const id = "tag-G" + w.name + "-" + (++run.tags);
    if (open?.id) run.origin.set(id, {id: open.id, letter: open.letter, at: run.step});
    const documents = [...guest.project.documents, ...w.session.documents()], {item, on} = placed(guest.project, w.shared.last);
    const object = newObject(guest.project, id, {...run, documents}, what ?? (item?.def ? "part" : on?.startsWith("sheet-") ? "sheet" : undefined)); guest.edit(p => put(p, object));
    if (object.item) { w.shared.seen.add(id); run.guests.add(id); } else w.shared.last = null; await delivered(); return "guest edit " + id;
  }, async guestDraft(w, pick) {
    if (!inSession(w)) return null; const {host, guest} = w.shared, session = guest.session(), open = clone(proj(w).revision ?? null);
    const other = {id: "0190a000-0000-7000-8000-000000000001", letter: "Z", status: "draft"};
    if (pick < 0.5) session.t.send("ops", session.r.commit({...clone(guest.project), revision: other})); else guest.edit(p => { p.revision = other; });
    host.Live.flush(); await delivered(); assert.deepEqual(clone(proj(w).revision ?? null), open); if (pick >= 0.5) assert.ok(!guest.Live.active() && host.Live.active());
    if (!guest.Live.active()) host.Live.leave(); if (!inSession(w)) seen["guests on another draft"]++; return "guest draft";
  }, async undo(w, _, run) { return step(w, w.undo, w.redo, run, false) ? "undo" : null; }, async redo(w, _, run) { return step(w, w.redo, w.undo, run, true) ? "redo" : null; }
};
for (const what of ["track", "image", "paste", "sheetSymbol", "part", "newPart", "definition", "standardPart", "mirroredPart", "alternate", "sheet", "board"])
  OPS[what] = (w, pick, run) => OPS.edit(w, pick, run, what);
OPS.guestPart = (w, pick, run) => OPS.guestEdit(w, pick, run, "part"); OPS.guestAlternate = (w, pick, run) => OPS.guestEdit(w, pick, run, "alternate");
function giveBack({away: {path: p, bytes, lost}, file}) { if (file(p)?.sha256 !== lost?.sha256) return false; file(p, bytes); return true; }
const WEIGHTS = [["edit", 6], ["paste", 1], ["save", 4], ["saveBoard", 1], ["copy", 1], ["crash", 2], ["lose", 1], ["deliver", 4], ["read", 2],
  ["newDraft", 2], ["open", 2], ["startFrom", 1], ["release", 1], ["delete", 1], ["relabel", 1], ["note", 1], ["unused", 2], ["undo", 2],
  ["redo", 1], ["move", 2], ["moveEnd", 2], ["remove", 1], ["review", 1], ["discard", 1], ["hold", 2], ["obsolete", 1], ["share", 2], ["guestEdit", 5], ["guestDraft", 1]];
const OLDER = [["olderRelease", 2], ["olderNext", 3]], FOLDERS = {open: undefined, none: undefined, older: {revision: {letter: "A", status: "draft"}}};
async function review(w) {
  const settings = proj(w).id, seenC = new Set(), same = new Set();
  while (w.session.conflicts.size) {
    const pending = w.session.conflicts, prompt = pending.get(settings) || pending.values().next().value, id = prompt.id; assert.ok(!seenC.has(prompt));
    const {waiting} = w, choice = id === settings || same.has(id) ? "keep" : proj(w).documents.some(d => d.id === id) ? "merge" : "disk";
    try { await w.session.resolveConflict(id, choice); }
    catch (e) {
      if (/changed during review/.test(e.message) && (w.session.conflicts.get(id) !== prompt || w.waiting !== waiting)) continue;
      if (/settings conflict first/.test(e.message) && w.session.conflicts.has(settings)) continue; if (!/Choose which version to keep/.test(e.message)) throw e; same.add(id); continue;
    }
    seenC.add(prompt);
  }
}
async function save(w, what = {all: true}) {
  let refused;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { const r = await w.session.save(what); if (r?.saved === false && !r.needsSaveAll) throw Error("save refused: " + JSON.stringify(r)); return r; }
    catch (e) {
      refused = e.message; if (nameTaken(refused) && rename(w)) { attempt--; continue; }
      if (/changed before Save|changed on disk|This window reads it now/.test(e.message)) await OPS.deliver(w);
      if (/changed before Save|This window reads it now/.test(e.message) && !w.session.conflicts.size) continue;
      if (!/changed file|changed on disk|changed before Save|This window reads it now|Resolve/.test(e.message) || !w.session.conflicts.size)
        throw Object.assign(Error("save failed: " + e.message), {path: e.path});
      await review(w);
    }
  }
  throw Error("save failed after review: " + refused);
}
async function heldBy(w) {
  while (loss.count && w.session.pendingSync) await immediate(); const p = proj(w), out = new Map([["working", tagsOf(p)]]), wholeB = RV.backedRevisions(p.revisionStore);
  const away = () => new Set(RV.unavailable(p).map(x => x.id)), before = away();
  assert.deepEqual(RV.unavailable(p).filter(x => !/an asset it names/.test(x.reason) && RV.list(p).some(r => r.id === x.id && wholeB(r))), []);
  const had = p.revisionStore && RV.list(p).filter(r => !before.has(r.id)); await w.session.revisionStore();
  if (had) assert.deepEqual(had.filter(r => away().has(r.id)).map(r => r.letter), []); const readB = RV.backedRevisions(p.revisionStore), all = {...p, revisionsUnavailable: undefined};
  for (const r of RV.list(p)) {
    if (!readB(r)) continue; const design = RV.designOf(all, r.id); out.set(r.id, tagsOf(design)); checkDimension({documents: design.documents}, "Rev " + r.letter);
    assert.deepEqual(orphans(design), []); if (!w.partial) assert.deepEqual(unshown(design), []);
    if (r.status !== "draft") for (const status of ["released", "obsolete"]) RV.readSnapshot(p.revisionStore, r.root, p.id, {...r, status});
  }
  return out;
}
const notRead = (w, disk) => tagsOf({documents: disk.design.filter(d => unread(w).some(x => x.id === d.id))});
const unreadable = (w, ...held) => new Set(RV.unavailable(proj(w)).flatMap(r => held.flatMap(x => [...x.get(r.id) || []])));
const union = held => new Set([...held.values()].flatMap(s => [...s])); const lasting = p => Array.from(p.documents, d => d.id).filter(id => !madeDocument(id));
async function onDisk(storage, {partial, away, lacks} = {}) {
  const w = Object.assign(await window_(storage, "disk", {away}), {partial}), p = proj(w);
  assert.deepEqual(RV.unavailable(p).filter(x => !lacks || !x.reason.includes(lacks.slice(0, 19))), []);
  const excused = u => { const def = u.split(" uses ")[1]; return away && (w.session.getDocumentRef(def) || def === path.basename(away.path, ".wlib")); };
  assert.deepEqual(orphans(p).filter(u => !excused(u)), []); if (!partial) assert.deepEqual(unshown(p), []); await readable(w);
  const held = await heldBy(w), paths = k => p[k].map(d => w.session.getDocumentRef(d.id).path); const images = new Set(M.revisionAssetPaths(RV.list(p)));
  const revisions = w.session.metrics().reads.filter(r => r.purpose === "revisions" && r.path.startsWith("assets/") && !images.has(r.path)).map(r => r.path);
  const namedA = [...p.documents.flatMap(d => d.items.map(i => i.asset)), ...p.library.map(d => d.footprint?.model3d?.model)].filter(Boolean);
  const assets = M.revisionAssetPaths([...RV.list(p), {assets: namedA}]);
  const saved = (await Promise.all(p.documents.map(({id}) => w.engine.run({op: "savedOwner", id})))).filter(Boolean).map(({owner}) => owner);
  return {saved, paths: {documents: paths("documents"), library: paths("library"), revisions, assets},
    whole: mirrored(p, true), cut: mirrored(p, false), used: inUse(p), uses: orphans(p, []), library: p.library.map(d => d.id), design: p.documents, documents: lasting(p).sort(),
    working: p.revision ? {id: p.revision.id, letter: p.revision.letter, status: p.revision.status, notes: p.revision.notes} : null,
    list: RV.list(p).map(({id, letter, status, notes, fromId}) => ({id, letter, status, notes, fromId})), tags: union(held), held};
}
const designIn = ({held, working, list}, id) => {
  const open = working?.id === id, r = open ? working : list.find(r => r.id === id); return r && JSON.stringify([[...held.get(open ? "working" : id)].sort(), r.notes]);
};
function checkLabels(where, state) {
  const {working} = state, own = r => working.id ? r.id === working.id : working.status !== "draft" && r.letter === working.letter;
  const open = working && !state.list.some(own) ? [working] : [];
  const ids = state.list.map(r => r.id).concat(open.map(r => r.id)), labels = state.list.map(r => r.letter.toUpperCase()).concat(open.map(r => r.letter.toUpperCase()));
  assert.deepEqual([new Set(ids).size, new Set(labels).size], [ids.length, labels.length], where);
}
const stateOf = (p, held) => ({working: p.revision ? {id: p.revision.id, letter: p.revision.letter, status: p.revision.status} : null,
  list: RV.list(p).map(r => ({id: r.id, letter: r.letter, status: r.status})), tags: union(held)});
const ended = {copyOnly: 0}, DRAFT_OPS = new Set(["newDraft", "open", "startFrom", "release", "olderRelease"]);
async function run(ops, {log = false, after, from = "open"} = {}) {
  Object.assign(loss, {random: rng(loss.seed ?? 1), rest: 0}); const storage = await folder(FOLDERS[from], {behind: true});
  const counter = {storage, copies: [], files: true, tags: 0, notes: 0, withdrawn: new Map(), left: new Set(), guests: new Set(),
    kept: new Set(), renamed: new Set(), origin: new Map(), parents: new Map(), created: new Map(), step: 0};
  const wins = counter.wins = [await window_(storage, "1", {lazy: true}), await window_(storage, "2", {lazy: true})];
  counter.file = (p, bytes) => {
    const {files: host, grant, manifest} = storage, now = rawFile({host, grant}, p); if (bytes === undefined) return now;
    if (now || bytes) host.folderCommit({grant, manifest, plan: [{path: p, expected: now?.sha256 ?? null,...(bytes ? {data: Buffer.from(bytes).toString("base64")} : {remove: true})}]});
    return bytes ? counter.file(p) : undefined;
  };
  const readDisk = counter.readDisk = async () => {
    const {away} = counter, back = away && giveBack(counter); try { return await onDisk(storage); } finally { if (back) counter.file(away.path, away.lost?.bytes ?? null); }
  };
  let disk = counter.disk = await readDisk(); for (const w of wins) Object.assign(w, {run: counter, saves: 0, read: disk}); const done = [];
  try {
    for (const [n, st] of ops.entries()) {
      counter.step = n + 1; observe(wins, counter); let w = wins[st.win]; const heldBefore = await heldBy(w), before = union(heldBefore), diskBefore = disk, idsBefore = entryIds(proj(w));
      const current = w.saves === storage.saves.n, madeHere = Array.from(proj(w).documents, d => [d.id, d.name]).filter(([id]) => !w.session.getDocumentRef(id));
      const openBefore = clone(proj(w).revision ?? null), documents = lasting(proj(w)), complete = [...disk.whole, ...mirrored(proj(w), true)];
      w.followed = ["deliver", "save", "saveBoard", "copy", "review", "giveBack"].includes(st.op); let label;
      const make = async () => DRAFT_OPS.has(st.op) && (w.session.conflicts.size || !await whole(w)) ? null : await OPS[st.op](w, st.pick, counter);
      try { label = await make().catch(async e => { if (!nameTaken(e.message)) throw e; rename(w); await OPS.deliver(w); return make(); }); }
      catch (e) {
        const {away} = counter, said = e.message + (counter.disk.paths.revisions.includes(away?.path) ? w.diagnostics.at(-1) : "");
        const expected = away && st.op !== "crash" && (e.path === away.path || said.includes(path.basename(away.path, ".wlib")) ||
          w.session.conflicts.size || /missing a chunk/.test(said) || lostAsset(counter, e));
        if (!expected) throw e;
        if (st.op.startsWith("save") && /missing from the project folder/.test(e.message)) assert.ok(!placedTwice(w).some(id => w.session.getDocumentRef(id).path === away.path));
        label = st.op + " refused: " + e.message; w.followed = true; do await immediate(); while (w.session.pendingSync);
      }
      if (st.pick < 0.5) for (const x of wins) await checkShared(x, counter, st.op); if (label == null) continue; w = wins[st.win];
      if (current || w.followed && !/^(save|giveBack)/.test(st.op)) w.saves = storage.saves.n; if (st.pick < 0.5 && !counter.away) await readable(w);
      done.push(w.name + ": " + label); if (log) console.log("  " + done.at(-1)); if (withoutUnread(w)) { ended.copyOnly++; return; }
      if (!["deliver", "read", "save", "saveBoard", "copy", "review", "undo", "redo"].includes(st.op)) for (const id of entryIds(proj(w))) if (!idsBefore.has(id)) w.created.add(id);
      const afterTags = union(await heldBy(w)), nowDocs = new Set([...proj(w).documents, ...(st.op === "crash" ? unread(w) : [])].map(d => d.id));
      assert.deepEqual(documents.filter(id => !nowDocs.has(id)), []); while (w.session.pendingSync) await immediate(); if (loss.count) await w.session.revisionStore();
      if (!["undo", "redo"].includes(st.op)) {
        const p = proj(w), designs = [p, ...RV.list(p).filter(r => !RV.unavailable(p).some(x => x.id === r.id)).map(r => RV.designOf(p, r.id))];
        const names = new Map(designs.flatMap(q => q.documents.map(d => [d.id, d.name])).reverse());
        assert.deepEqual(madeHere.filter(([id, name]) => names.has(id) && names.get(id) !== name && !counter.renamed.has(id)), []);
      }
      if (!["undo", "redo"].includes(st.op) && !label.startsWith("delete")) {
        const lostTags = [...before].filter(t => !afterTags.has(t));
        if (w.followed) {
          const allowed = new Set([...diskBefore.held].filter(([id]) => wins.some(x => x.deleted.has(id))).flatMap(([, s]) => [...s]));
          const hidden = unreadable(w, diskBefore.held, heldBefore), awayT = new Set([...notRead(w, diskBefore), ...hidden]);
          assert.deepEqual(lostTags.filter(t => !allowed.has(t) && !awayT.has(t) && !counter.withdrawn.has(t) && !counter.left.has(t)), []); for (const t of hidden) w.hidden.add(t);
        } else assert.deepEqual(lostTags, []);
      }
      for (const {name, held} of wins) if (held) {
        const nowT = tagsOf(proj(wins[name - 1])), cur = !!held.current(); assert.equal(held.captured(), cur); if (!cur) continue;
        assert.deepEqual([...held.tags].filter(t => !nowT.has(t) && !counter.withdrawn.has(t) && !counter.left.has(t)), []);
        for (const t of held.tags) if (!nowT.has(t)) held.tags.delete(t);
      }
      for (const x of wins) checkDimension(proj(x), "window " + x.name); const open = proj(w).revision; if (locked(proj(w))) assert.equal(RV.workingCopies(proj(w)).length, 1);
      if (st.op === "deliver" && openBefore && !openBefore.id && !open?.id && (open?.letter !== openBefore.letter || open?.status !== openBefore.status))
        assert.deepEqual([open?.letter, open?.status, [...tagsOf(proj(w))].sort()],
          [disk.working?.letter, disk.working?.status, [...disk.held.get("working")].filter(t => !notRead(w, disk).has(t)).sort()]);
      checkLabels("window " + w.name, stateOf(proj(w), await heldBy(w)));
      for (const x of wins) { const sIds = new Set(x.session.savedRevisions().map(r => r.id)); assert.ok(!RV.list(proj(x)).some(r => !sIds.has(r.id)) || x.session.dirty); }
      if (["save", "saveBoard"].includes(st.op)) {
        disk = counter.disk = await readDisk(); if (!counter.away) checkDimension({documents: disk.saved}, "the folder");
        if (disk.working?.id === diskBefore.working?.id && disk.working?.letter === diskBefore.working?.letter)
          assert.deepEqual(diskBefore.design.filter(({id, name}) => !counter.renamed.has(id) && disk.design.some(d => d.id === id && d.name !== name)), []);
        if (counter.away) for (const id of disk.library) counter.kept.add(id); counter.left = new Set([...counter.left, ...counter.withdrawn.keys()].filter(t => !disk.tags.has(t)));
        assert.deepEqual(disk.cut.filter(id => complete.includes(id)), []); checkLabels("the folder", disk); assert.deepEqual(disk.documents, diskBefore.documents);
        assert.ok(disk.working || !diskBefore.working || diskBefore.working.id); const kept = new Set(disk.list.map(r => r.id).concat(disk.working ? [disk.working.id] : []));
        for (const r of diskBefore.list.concat(diskBefore.working?.id ? [diskBefore.working] : [])) assert.ok(kept.has(r.id) || w.deleted.has(r.id));
      }
      if (w.saves === storage.saves.n) w.read = disk;
    }
    await OPS.giveBack(wins[0], 0, counter); if (after) await after(wins); for (const x of wins) await checkShared(x, counter);
    const liveTags = new Set([...union(await heldBy(wins[0])), ...union(await heldBy(wins[1])), ...wins.flatMap(w => [...w.hidden])]);
    const complete = [disk, ...wins].flatMap(x => x.whole || mirrored(proj(x), true)); let still = false;
    for (let round = 0; round < 8 && !still; round++) { still = true; for (const w of wins) { await OPS.deliver(w); if (w.session.dirty) { still = false; await save(w); } } }
    disk = counter.disk = await readDisk(); for (const x of wins) await checkShared(x, counter);
    assert.ok(still); assert.deepEqual(disk.cut.filter(id => complete.includes(id)), []); checkLabels("the folder at the end", disk);
    for (const w of wins) {
      const s = stateOf(proj(w), await heldBy(w)); assert.deepEqual([s.working?.id, s.list.map(r => r.id).sort()], [disk.working?.id, disk.list.map(r => r.id).sort()]);
    }
    const copies = new Set([...counter.copies, ...wins.flatMap(w => w.shared?.over ? [...tagsOf(w.shared.guest.project)] : [])]);
    for (const t of counter.guests) if (disk.tags.has(t)) seen["guest edits in the folder"]++; else assert.ok(copies.has(t) || counter.withdrawn.has(t));
    observe(wins, counter); lineage("the folder", disk.held, disk.working, counter); for (const x of wins) lineage("window " + x.name, await heldBy(x), proj(x).revision, counter);
    assert.deepEqual([...liveTags].filter(t => !disk.tags.has(t) && !counter.withdrawn.has(t)), []);
    for (const w of wins) {
      await readAll(w); const p = proj(w); assert.deepEqual([orphans(p), unshown(p)], [[], []]); if (!inSession(w)) assert.deepEqual(places(p.documents), places(disk.design));
      assert.deepEqual([...p.library].map(d => d.id).filter(id => !disk.library.includes(id) && !w.session.getDocumentRef(id)?.missing && !w.session.modified(id)), []);
    }
  } catch (e) {
    if (/save a copy to keep|changed during review/i.test(e.message) && wins.some(w => copyOnly(w) || /changed during review/.test(e.message) && unread(w).length)) { ended.copyOnly++; return; }
    e.steps = done; throw e;
  } finally { for (const w of wins) for (const e of w.shared ? [w.shared.host, w.shared.guest] : []) e.Live.leave(); await wins[0].session.close().catch(() => {}); }
}
function observe(wins, r) {
  for (const x of wins) for (const rev of [...RV.list(proj(x)), ...(proj(x).revision?.id ? [proj(x).revision] : [])]) {
    if (!r.created.has(rev.id)) r.created.set(rev.id, r.step); if (rev.fromId && !r.parents.has(rev.id)) r.parents.set(rev.id, rev.fromId);
  }
}
function lineage(where, held, working, r) {
  for (const [key, tags] of held) {
    const id = key === "working" ? working?.id : key;
    for (const t of tags) {
      const o = r.origin.get(t); if (!o || !id) continue; let ok = id === o.id, y = id;
      for (let g = 0; !ok && g < 200; g++) { const p = r.parents.get(y); if (!p) break; if (p === o.id) { ok = (r.created.get(y) ?? -1) >= o.at; break; } y = p; }
      assert.ok(ok, where + ": " + t + " on " + o.letter);
    }
  }
}

// ---- targeted scenarios ------------------------------------------------------------------------
async function scenarios() {
  const savedFiles = w => w.engine.run({op: "designFiles", changes: [], attachments: []});
  const docOf = (w, k) => k === "pcb" ? boardOf(proj(w)) : sheetOf(proj(w)), mkRun = (tags = 0) => ({tags, origin: new Map(), step: 0, withdrawn: new Map()});
  const testLib = () => ({id: "def", name: "Test land", footprint: land("Test land")}), reopen = async (st, n = "disk") => proj(await window_(st, n));
  const winState = async w => [snapshot(proj(w)), clone(w.undo), await savedFiles(w), w.session.dirty];
  const ed = (w, r, what) => OPS.edit(w, 0, r, what), set = (w, fn) => edit(w, fn, {fields: true}), tags = p => [...tagsOf(p)];
  const sd = async (a, b) => { await save(a); await OPS.deliver(b); }, saveAll = w => w.session.save({all: true});
  const conflict = async (one, two, r) => { await ed(two, r); await ed(one, r); await sd(one, two); }; const older = fn => withGlobals({WaffleBoardEdit: undefined}, fn);
  async function withTwo(opts, fn) {
    const {drafts: n = 0, lazy2 = false, fields, behind, openTwo = true} = opts || {}; const storage = await folder(fields, {behind}), one = await window_(storage, "1");
    for (let i = 0; i < n; i++) await OPS.newDraft(one); if (n) await save(one); const two = openTwo ? await window_(storage, "2", {lazy: lazy2}) : null;
    try { await fn({storage, one, two, run: mkRun()}); } finally { await (two || one).session.close().catch(() => {}); }
  }

  // 1-5: incoming settings race; replacement at same path; delayed removal across draft; savedOwners races.
  await withTwo({}, async ({one, two}) => {
    const orig = await savedFiles(two); set(one, p => p.name = "Disk rename"); await save(one);
    two.before.set("reply:manifest", () => set(two, p => p.name = "Local rename")); await OPS.deliver(two);
    assert.ok(proj(two).name === "Local rename" && two.session.dirty && two.undo.length); assert.deepEqual(await savedFiles(two), orig);
    const {manifestPath, files} = await two.session.designFiles(); assert.equal(F.parse(files.find(f => f.path === manifestPath).bytes).header.name, "Local rename");
  });
  await withTwo({drafts: 1}, async ({storage, two, run}) => {
    await ed(two, run); const st = await winState(two), root = rawFile(storage, storage.manifest), text = td.decode(root.bytes);
    const rep = (exp, t) => storage.host.folderCommit({grant: storage.grant, manifest: storage.manifest, plan: [{path: storage.manifest, expected: exp, text: t}]}).hashes[storage.manifest];
    const hash = rep(root.sha256, text.replace(st[0].settings.id, "other-project").replace(st[0].settings.revision.id, "other-revision"));
    await two.session.synchronize([two.session.getDocumentRef(docOf(two, "pcb").id).path]); await OPS.deliver(two);
    assert.deepEqual(await winState(two), st); await assert.rejects(two.session.save({all: true}), /different project/);
    assert.ok(restore(two, two.undo, two.redo) && !tagsOf(proj(two)).has("tag-2-1") && restore(two, two.redo, two.undo));
    rep(hash, text); await save(two); assert.ok((await onDisk(storage)).tags.has("tag-2-1"));
  });
  await withTwo({drafts: 1}, async ({storage, one, two}) => {
    const {session} = two, p = proj(two), notices = [], sheet = docOf(two, "schematic"); session.on((ev, d) => { if (ev === "outside") notices.push(...d.edited); });
    edit(two, () => { sheet.name = "Local A"; }); edit(one, q => { q.documents = q.documents.filter(d => d.id !== sheet.id); }); await sd(one, two);
    assert.deepEqual([notices.length, session.reviewRemoved(notices[0])], [1, notices[0]]);
    await OPS.newDraft(two); edit(two, q => { q.documents.find(d => d.id === sheet.id).name = "Local B"; }); const h = two.undo.length;
    assert.deepEqual([await session.discardRemoved(notices), session.reviewRemoved(notices[0]), two.undo.length, session.modified(sheet.id), p.documents.find(d => d.id === sheet.id).name],
      [null, null, h, true, "Local B"]);
    await save(two); assert.equal((await reopen(storage, "3")).documents.find(d => d.id === sheet.id).name, "Local B");
  });
  await withTwo({drafts: 1}, async ({two, run}) => {
    const {session, before} = two, p = proj(two), board = docOf(two, "pcb"), sheet = docOf(two, "schematic");
    before.set("savedOwners", () => ed(two, run)); const saved = await session.savedOwners(); assert.ok(saved.has(sheet.id) && !saved.has(board.id) && session.modified(board.id));
    assert.deepEqual(tags(RV.designOf(p, RV.freeze(p, {saved}).id)), ["tag-2-1"]);
  });
  await withTwo({drafts: 1}, async ({two, run}) => {
    const {session, before} = two, p = proj(two), board = docOf(two, "pcb"); assert.ok((await session.savedOwners()).has(board.id));
    before.set("savedOwners", () => OPS.newDraft(two)); assert.deepEqual([(await session.savedOwners()).size, p.revision.letter], [0, "B"]);
    assert.ok(restore(two, two.undo, two.redo)); await ed(two, run); before.set("savedOwner", () => OPS.newDraft(two));
    const discard = () => session.discardDocument(board.id, () => assert.fail("discard crossed drafts"));
    assert.deepEqual([await discard(), await discard(), session.modified(board.id), tagsOf(p).has("tag-2-1")], [null, null, true, true]);
    assert.ok(restore(two, two.undo, two.redo) && p.revision.letter === "A");
    assert.ok(await session.discardDocument(board.id, owner => Object.assign(board, owner)) && !session.modified(board.id) && !tagsOf(p).size);
  });

  // 6-13: Don't Save + Save order; outside-removed sheet/lib; follow before board read; panel+lib rollback; doc-only save & manifest edits.
  for (const withLock of [false, true]) await withTwo({openTwo: false}, async ({storage, one: w, run}) => {
    const {session, before} = w, p = proj(w), board = docOf(w, "pcb"), sheet = docOf(w, "schematic"), asked = [];
    const putBack = owner => { edit(w, q => Object.assign(q.documents.find(d => d.id === board.id), clone(owner))); return true; };
    const priorCollab = withLock ? globalThis.WaffleKernelHost.provide("collab", {lockingActive: () => true,
      async beforeSave(_a, ids) { asked.push([...ids]); if (ids.has(board.id)) throw Error("Locked " + board.name); }}) : null;
    try {
      await ed(w, run); edit(w, () => { sheet.name = "Saved sheet"; }); let saving; before.set("reply:savedOwner", () => { saving = session.save({all: true}); });
      assert.equal(await session.discardDocument(board.id, putBack), true); await saving; assert.ok(!session.dirty && !tagsOf(p).size);
      if (withLock) assert.deepEqual([asked, session.metrics().lastSave.ownerIds.join()], [[[sheet.id]], sheet.id]);
    } finally { if (withLock) globalThis.WaffleKernelHost.provide("collab", priorCollab); }
    const disk = await reopen(storage, "2"); assert.deepEqual([tags(disk), disk.documents.find(d => d.id === sheet.id).name], [[], "Saved sheet"]);
    if (!withLock) {
      await ed(w, run); const saving = session.save({all: true}); await assert.rejects(session.discardDocument(board.id, () => assert.fail("behind save")), /changed during review/);
      await saving; assert.ok(!session.dirty && tagsOf(p).has("tag-1-2")); assert.deepEqual(tags(await reopen(storage, "3")), ["tag-1-2"]);
    }
  });
  await withTwo({}, async ({storage, one, two}) => {
    const {session} = two, p = proj(two), sheet = docOf(two, "schematic"), notices = []; session.on((ev, d) => { if (ev === "outside") notices.push(...d.edited); });
    edit(two, () => { sheet.name = "Discarded name"; }); edit(one, q => { q.documents = q.documents.filter(d => d.id !== sheet.id); }); await sd(one, two);
    assert.equal(notices.length, 1); const discarding = session.discardRemoved(notices), saving = session.save({all: true}); assert.equal(await discarding, 1); await saving;
    assert.ok(!session.dirty && !p.documents.some(d => d.id === sheet.id) && !(await reopen(storage, "3")).documents.some(d => d.id === sheet.id));
  });
  await withTwo({openTwo: false}, async ({storage, one}) => {
    const lib = testLib(); proj(one).library.push(lib); one.session.record([{id: lib.id, kind: "library", owner: lib, name: lib.name}]); await save(one);
    const two = await window_(storage, "2"), {session} = two, p = proj(two), notices = [], pad = () => p.library.find(d => d.id === lib.id).footprint.pads[0];
    session.on((ev, d) => { if (ev === "outside") notices.push(...d.edited); });
    pad().w = 2; session.record([{id: lib.id, kind: "library", owner: p.library.find(d => d.id === lib.id), name: lib.name}]);
    proj(one).library.splice(proj(one).library.indexOf(lib), 1); one.session.record([{id: lib.id, kind: "library", deleted: true}]); await sd(one, two);
    assert.deepEqual([notices.length, await session.discardRemoved(notices), pad().w, session.modified(lib.id),
      session.dirty, !!session.getDocumentRef(lib.id).unlisted], [1, 1, 1, false, false, true]);
    await save(two); assert.ok(!(await reopen(storage, "3")).library.some(d => d.id === lib.id));
    pad().h = 3; session.record([{id: lib.id, kind: "library", owner: p.library.find(d => d.id === lib.id), name: lib.name}]);
    await save(two); const wp = (await reopen(storage, "4")).library.find(d => d.id === lib.id).footprint.pads[0]; assert.deepEqual([wp.w, wp.h], [1, 3]);
  });
  await withTwo({}, async ({one, two, run}) => {
    const p = proj(two); await ed(two, run); await OPS.newDraft(one); await ed(one, run); await save(one);
    await two.session.synchronize([two.session.getDocumentRef(docOf(two, "pcb").id).path]); assert.deepEqual([p.revision.letter, tags(p)], ["A", ["tag-1-2"]]);
    assert.ok(drafts(p).some(r => tagsOf(RV.designOf(p, r.id)).has("tag-2-1")));
  });
  await withTwo({openTwo: false}, async ({storage, one}) => {
    edit(one, p => p.documents.push({kind: "panel", id: "panel", name: "Panel", items: [], panel: {board: docOf(one, "pcb").id}})); await OPS.newDraft(one); await save(one);
    const two = await window_(storage, "2"), p = proj(two), lib = testLib();
    await OPS.newDraft(one); proj(one).library.push(lib); one.session.record([{id: lib.id, kind: "library", owner: lib, name: lib.name}]);
    edit(one, q => {
      q.documents.push({...clone(docOf(one, "pcb")), id: "new-board", name: "New board",
        items: [{kind: "part", id: "board-part", ref: "TP1", def: lib.id, x: 5, y: 2, angle: 90, layer: "Bottom", designator: {x: 0, y: -2, angle: 0, height: .8}}]});
      q.documents.find(d => d.id === "panel").panel.board = "new-board";
    });
    await save(one); two.before.set("revisionPacks", () => { throw Error("Interrupted pack read"); }); await assert.rejects(OPS.deliver(two), /Interrupted pack read/);
    assert.ok(!p.documents.some(d => d.id === "new-board") && !p.library.some(d => d.id === lib.id));
    await OPS.deliver(two); assert.ok(p.documents.find(d => d.id === "new-board").items[0].def === lib.id && p.library.some(d => d.id === lib.id));
  });
  await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    await ed(one, run); await save(one); await OPS.newDraft(two); set(two, p => { p.variants = [{id: "local", name: "Local"}]; });
    const bp = two.session.getDocumentRef(docOf(two, "pcb").id).path, start = two.session.metrics().reads.length;
    await two.session.synchronize([bp]); assert.equal(two.session.metrics().reads.slice(start).filter(r => r.path === bp).length, 1); await save(two); const p = await reopen(storage);
    assert.ok(p.revision.letter === "A" && !p.variants?.length && drafts(p).some(r => RV.designOf(p, r.id).variants?.[0]?.id === "local"));
  });
  for (const duringRead of [false, true]) await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    await ed(one, run); set(one, p => { p.name = "Renamed"; RV.relabel(p, "working", "G"); }); await save(one);
    const amend = () => set(two, p => { RV.setNotes(p, "Local note"); p.variants = [{id: "local", name: "Local"}]; }); if (duringRead) two.before.set("manifest", amend); else amend();
    await OPS.deliver(two); assert.ok(two.session.dirty && two.before.size === 0); await save(two); const p = await reopen(storage);
    assert.deepEqual([p.name, tags(p), p.revision.letter, p.revision.notes, p.variants[0].id], ["Renamed", ["tag-1-1"], "G", "Local note", "local"]);
  });

  // 14-17: conflict during discard; replacement conflict visibility, failure reporting & discard guards.
  for (const watcher of [true, false]) await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    const {session} = two, {id} = docOf(two, "pcb"); await ed(two, run); await ed(one, run); await save(one); let reading, discarding;
    two.before.set("owner", () => { discarding = session.discardDocument(id, () => assert.fail("stale discard")); }); two.before.set("savedOwner", () => reading);
    reading = session.synchronize([], true); await reading; await assert.rejects(discarding, /changed during review/);
    assert.ok(session.dirty && session.conflicts.has(id) && restore(one, one.undo, one.redo)); await save(one);
    if (watcher) await OPS.deliver(two); else await assert.rejects(session.resolveConflict(id, "disk"), /changed during review/);
    assert.deepEqual([session.conflicts.has(id), tags(proj(two))], [false, ["tag-2-1"]]); await save(two); assert.deepEqual([...(await onDisk(storage)).tags], ["tag-2-1"]);
  });
  for (const op of ["finishRead", "reply:finishRead"]) await withTwo({drafts: 1}, async ({one, two, run}) => {
    const {session, before} = two, {id} = docOf(two, "pcb"); await conflict(one, two, run); const prior = session.conflicts.get(id);
    await ed(one, run); await save(one); before.set(op, () => { throw Error("worker failed"); });
    await assert.rejects(OPS.deliver(two), /worker failed/); assert.equal(session.conflicts.get(id), prior);
    await assert.rejects(session.resolveConflict(id, "disk"), /changed during review/);
    assert.deepEqual([session.modified(id), two.undo.length > 0, tags(proj(two))], [true, true, ["tag-2-1"]]);
    await session.resolveConflict(id, "disk"); assert.deepEqual([tags(proj(two)), await savedFiles(two)], [["tag-1-2", "tag-1-3"], await savedFiles(one)]);
  });
  await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    const {session, before} = two, {id} = docOf(two, "pcb"); await conflict(one, two, run); await ed(one, run); await save(one);
    before.set("finishRead", () => { throw Error("worker failed"); }); await assert.rejects(session.resolveConflict(id, "disk"), /worker failed/); assert.deepEqual(two.diagnostics, []);
    const three = await window_(storage, "3"); set(one, p => RV.setNotes(p, "Saved first")); await save(one); await ed(three, run);
    three.before.set("manifest", () => { throw Error("manifest unreadable"); }); await assert.rejects(three.session.save({all: true}), /save again/);
    do await immediate(); while (three.session.pendingSync); assert.deepEqual(three.diagnostics, ["manifest unreadable"]);
  });
  for (const op of ["acceptExternal", "finishRead", "reply:finishRead"]) await withTwo({drafts: 1}, async ({one, two, run}) => {
    const {session, before} = two, {id} = docOf(two, "pcb"); await ed(two, run); const base = await savedFiles(two), history = clone(two.undo); await ed(one, run); await sd(one, two);
    const c = session.conflicts.get(id), discard = () => session.discardDocument(id, () => assert.fail("expected conflict"));
    before.set(op, () => { throw Error("worker failed"); }); await assert.rejects(discard(), /worker failed/);
    assert.deepEqual([tags(proj(two)), session.modified(id), session.conflicts.get(id), two.undo, await savedFiles(two)], [["tag-2-1"], true, c, history, base]);
    before.set(op, () => ed(two, run)); await assert.rejects(discard(), /changed during review/);
    assert.deepEqual([tags(proj(two)), session.modified(id), session.conflicts.get(id), two.undo.length, await savedFiles(two)], [["tag-2-1", "tag-2-3"], true, c, history.length + 1, base]);
    assert.ok(await discard());
    assert.deepEqual([tags(proj(two)), session.modified(id), session.conflicts.has(id), two.undo.length, await savedFiles(two)], [["tag-1-2"], false, false, 0, await savedFiles(one)]);
  });

  // 18-22: settings conflicts; worker-wait callbacks; manifest-only edits; concurrent Save + Save As; Save As races.
  for (const choice of ["keep", "disk"]) await withTwo({drafts: 1}, async ({storage, one, two}) => {
    const {session} = two, id = proj(two).id; set(one, p => { p.name = "Disk"; RV.setNotes(p, "Disk note"); RV.relabel(p, "working", "F"); });
    set(two, p => { p.name = "Mine"; RV.setNotes(p, "My note"); p.variants = [{id: "local", name: "Local"}]; });
    await sd(one, two); const first = session.conflicts.get(id); assert.match(first.message, /name/); assert.match(first.message, /revision notes/);
    await assert.rejects(session.save({all: true}), /settings conflict/); await assert.rejects(session.resolveConflict(id, "merge"), /Both windows/);
    if (choice === "disk") two.before.set("manifest", () => set(two, p => RV.setNotes(p, "Later note")));
    else { set(one, p => RV.setNotes(p, "Later disk note")); await save(one); }
    await assert.rejects(session.resolveConflict(id, choice), /changed during review/);
    assert.ok(session.conflicts.get(id) !== first && proj(two).revision.notes === (choice === "disk" ? "Later note" : "My note"));
    await session.resolveConflict(id, choice); assert.equal(session.conflicts.size, 0); await save(two); const p = await reopen(storage);
    assert.deepEqual([p.name, p.revision.notes, p.revision.letter, p.variants[0].id], [choice === "disk" ? "Disk" : "Mine", choice === "disk" ? "Disk note" : "My note", "F", "local"]);
  });
  for (const change of ["release", "newDraft"]) await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    await ed(one, run); await OPS[change](one); await save(one);
    two.before.set("manifest", async () => { set(two, p => { p.variants = [{id: "late", name: "Late"}]; }); await ed(two, run); });
    two.before.set("owner", () => ed(two, run)); two.before.set("revisionPacks", () => ed(two, run));
    let saving; two.before.set("followDesign", async () => { await ed(two, run); saving = two.session.save({all: true}); });
    await OPS.deliver(two); assert.equal(two.before.size, 0); await saving; const p = await reopen(storage);
    assert.deepEqual([tags(p), !p.variants?.length, tags(RV.designOf(p, "A"))], [["tag-1-1"], true, ["tag-1-1"]]);
    assert.ok(drafts(p).some(r => { const d = RV.designOf(p, r.id); return d.variants?.[0]?.id === "late" && [2, 3, 4, 5].every(n => tagsOf(d).has("tag-2-" + n)); }), change);
  });
  for (const [field, ch, kept] of [["variant", p => { p.variants = [{id: "var1", name: "v1"}]; }, p => drafts(p).some(r => RV.designOf(p, r.id).variants?.[0]?.id === "var1")],
    ["name", p => { p.name = "Local rename"; }, p => p.name === "Local rename" || drafts(p).some(r => RV.designOf(p, r.id).name === "Local rename")],
    ["notes", p => RV.setNotes(p, "Local note"), p => drafts(p).some(r => r.notes === "Local note")]]) await withTwo({drafts: 1}, async ({storage, one, two}) => {
    set(two, ch); await OPS.newDraft(one); await sd(one, two); assert.ok(RV.working(proj(two)).letter === "B" && two.session.dirty && kept(proj(two)), field);
    await save(two); assert.ok(kept(await reopen(storage)), field);
  });
  await withTwo({drafts: 2, lazy2: true}, async ({two}) => {
    const {session} = two; assert.equal(proj(two).revisionStore, undefined); set(two, p => p.name = "Renamed");
    let saving, timer; two.before.set("closure", () => { saving = session.save({all: true}); });
    try {
      const [copy, saved] = await Promise.race([session.copyTo(COPY).then(c => Promise.all([c, saving])),
        new Promise((_, rej) => { timer = setTimeout(() => rej(Error("Save and Save As deadlocked")), 3000); })]);
      assert.ok(saved.saved && copy.plan.some(r => r.path === COPY));
    } finally { clearTimeout(timer); }
  });
  for (const change of ["release", "sheet", "late edit", "late refresh"]) await withTwo({}, async ({one, two, run}) => {
    const {session} = two, original = await savedFiles(two); await ed(two, run);
    const chSheet = () => edit(one, p => docOf(one, "schematic").items.push({kind: "wire", id: "external", points: [[0, 0], [5, 0]]}));
    if (change === "release") { const files = await one.session.designFiles(); edit(one, p => RV.freeze(p, {files, checks: []}), {seal: true}); } else if (change === "sheet") chSheet();
    else if (change === "late edit") two.before.set("copy", () => ed(two, run));
    else two.before.set("copy", async () => { chSheet(); await sd(one, two); }); await save(one); await assert.rejects(session.copyTo(COPY), /changed/i, change);
    assert.ok(session.dirty && two.undo.length === run.tags && !proj(two).revision && tagsOf(proj(two)).has("tag-2-" + run.tags));
    if (change !== "late refresh") assert.deepEqual(await savedFiles(two), original); await OPS.deliver(two);
    const copy = await session.copyTo(COPY), target = WaffleBrowserProject.create(COPY); target.host.folderCommit({grant: target.grant, manifest: COPY, plan: copy.plan});
    const disk = await onDisk(target); if (change === "release") assert.deepEqual([disk.working.status, disk.held.get("working").size], ["released", 0]);
    assert.ok(disk.tags.has("tag-2-" + run.tags));
  });

  // 23-28: missing board across drafts; partial install refusal; 3-window collision; selecting A parks B; private draft settings; relabelled parked draft.
  for (const changed of [true, false]) await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    const {session} = two, {id} = docOf(two, "pcb"), {path: bp} = session.getDocumentRef(id), board = rawFile(storage, bp);
    const commitBoard = item => storage.host.folderCommit({grant: storage.grant, manifest: storage.manifest, plan: [{path: bp, ...item}]});
    commitBoard({expected: board.sha256, remove: true}); await OPS.deliver(two); const missing = session.conflicts.get(id); assert.ok(missing && session.getDocumentRef(id).missing);
    commitBoard({expected: null, text: td.decode(board.bytes)}); await OPS.newDraft(one); if (changed) await ed(one, run); await save(one);
    two.before.set("revisionPacks", async () => { await ed(two, run); throw Error("Interrupted after board read"); });
    await assert.rejects(OPS.deliver(two), /Interrupted after board read/);
    assert.ok(session.conflicts.get(id) === missing && session.getDocumentRef(id).missing && session.dirty && two.undo.length && proj(two).revision.letter === "A");
    await OPS.deliver(two); assert.ok(proj(two).revision.letter === "B" && !session.getDocumentRef(id).missing && !session.conflicts.has(id));
    const parked = "tag-2-" + run.tags; await ed(two, run); await session.save({all: true});
    const disk = await onDisk(storage); assert.ok(disk.tags.has(parked) && disk.held.get("working").has("tag-2-" + run.tags));
  });
  await withTwo({drafts: 1}, async ({storage, one, two, run}) => {
    await ed(two, run); await OPS.newDraft(one); await ed(one, run); await save(one); const st = await winState(two); two.before.set("owner", () => { throw Error("Failed board read"); });
    await assert.rejects(OPS.deliver(two), /Failed board read/); assert.deepEqual(await winState(two), st);
    await OPS.deliver(two); assert.ok(tagsOf(proj(two)).has("tag-1-2")); await save(two); assert.ok((await onDisk(storage)).tags.has("tag-2-1"));
  });
  await withTwo({drafts: 2}, async ({storage, one, two}) => {
    const three = await window_(storage, "3"), run = mkRun(300); await ed(two, run); await ed(three, run); await OPS.open(one, 0); await sd(one, two); await OPS.deliver(three);
    assert.deepEqual([RV.find(proj(two), "C")?.status, RV.find(proj(three), "C")?.status], ["draft", "draft"]); await sd(two, three);
    const mine = RV.list(proj(three)).find(r => r.status === "draft" && tagsOf(RV.designOf(proj(three), r.id)).has("tag-3-302"));
    assert.equal(mine?.letter, "D"); assert.match(three.notices.join(" "), /Your draft Rev C is Rev D now/);
    await save(three); const disk = await onDisk(storage); assert.ok(disk.list.some(r => r.letter === "D") && disk.list.some(r => r.letter === "C"));
  });
  for (const change of ["selection", "notes", "board", "rename"]) await withTwo({openTwo: false}, async ({storage, one, run}) => {
    await OPS.newDraft(one); await OPS.newDraft(one); await ed(one, run); await save(one);
    const two = await window_(storage, "2"); if (change === "board") await ed(two, run); await OPS.open(two, 0); if (change === "notes") set(two, p => RV.setNotes(p, "Local note"));
    if (change === "rename") set(two, p => { p.name = "Local"; }); set(one, p => RV.remove(p, drafts(p)[0].id)); await ed(one, run); await sd(one, two);
    if (change === "selection") { assert.equal(two.session.dirty, false); assert.match(two.messages.at(-1), /deleted Rev A/); assert.doesNotMatch(two.messages.at(-1), /kept/); }
    else await save(two); const p = await reopen(storage), [kept] = drafts(p);
    assert.deepEqual([tags(p), drafts(p).length], [["tag-1-1", change === "board" ? "tag-1-3" : "tag-1-2"], change === "selection" ? 0 : 1]);
    if (change === "notes") assert.equal(kept.notes, "Local note"); if (change === "rename") assert.equal(RV.designOf(p, kept.id).name, "Local");
    if (change === "board") assert.deepEqual(tags(RV.designOf(p, kept.id)), ["tag-1-1", "tag-2-2"]);
  });
  await withTwo({drafts: 2, openTwo: false}, async ({storage, one}) => {
    const left = () => storage.drafts.data.size, lost = await window_(storage, "lost"); set(lost, p => { p.notes = "Mine"; }); await lost.session.flushDrafts({required: true});
    const two = await window_(storage, "2"), [offer] = await two.session.listDrafts();
    await two.session.resolveDraft(offer, "restore"); await two.session.flushDrafts({required: true}); assert.equal(left(), 2);
    set(one, p => RV.remove(p, drafts(p)[0].id)); await sd(one, two); assert.match(two.notices.join(" "), /no longer has Rev A/);
    await save(two); await two.session.flushDrafts(); assert.deepEqual([(await reopen(storage)).notes, left()], ["Mine", 0]);
  });
  for (const change of ["open", "parked", "deleted"]) await withTwo({drafts: 2}, async ({one, two, run}) => {
    set(two, p => RV.relabel(p, "working", "F")); await OPS.open(two, 0);
    if (change === "open") await ed(one, run);
    else { const {id} = proj(one).revision; await OPS.open(one, 0); if (change === "deleted") set(one, p => RV.remove(p, id)); }
    await sd(one, two);
    assert.deepEqual([two.session.dirty, RV.working(proj(two)).letter, RV.list(proj(two)).map(r => r.letter)],
      [false, change === "open" ? "B" : "A", change === "open" ? ["A"] : change === "parked" ? ["B"] : []]);
    const said = /Rev B keeps its saved label: the new label here was not saved\./;
    if (change === "deleted") assert.doesNotMatch(two.messages.at(-1), said); else assert.match(two.messages.at(-1), said);
  });

  // 29-36: older project without ID; dimensions following; held work; parked Undo seal; lazy window; watcher race modes.
  await withTwo({fields: FOLDERS.older}, async ({one, two, run}) => {
    const {session} = two, {id} = docOf(two, "pcb"); assert.equal(proj(two).revision.id, undefined);
    await ed(two, run); assert.ok(await session.discardDocument(id, () => restore(two, two.undo, two.redo)) && !session.dirty);
    await ed(one, run); await sd(one, two); assert.deepEqual([tags(proj(two)), two.messages], [["tag-1-2"], []]);
  });
  for (const next of [false, true]) await withTwo({fields: FOLDERS.older}, async ({storage, one, two, run}) => {
    await ed(two, run); await OPS.hold(two); set(two, p => RV.setNotes(p, "Kept note")); await OPS.olderRelease(one); if (next) await OPS.olderNext(one);
    await sd(one, two); await save(two); assert.equal(!!two.held.current(), false); const disk = await onDisk(storage), kept = drafts(proj(two))[0];
    assert.deepEqual([disk.working.letter, disk.working.status, [...disk.held.get("working")]], [...(next ? ["B", "draft"] : ["A", "released"]), []]);
    assert.deepEqual([disk.list.filter(r => disk.held.get(r.id).has("tag-2-1")).map(r => r.status), kept.from, kept.notes], [["draft"], "A", "Kept note"]);
    assert.match(two.messages.at(-1), /Your unsaved edits to Rev A are kept as a new draft/);
  });
  await withTwo({fields: FOLDERS.older, behind: true, openTwo: false}, async ({storage}) => {
    const one = await older(() => window_(storage, "1")), two = await window_(storage, "2");
    const shows = async (end, sv) => {
      const at = docOf(two, "pcb");
      assert.deepEqual([at.items.find(i => i.id === "base-dimension").points[1][0], (await two.session.savedOwners()).has(at.id), two.session.dirty], [end, sv, false]);
    };
    await shows(10, false);
    for (const [st, ...now] of [["olderRelease", 9, true], ["olderNext", 10, false]]) {
      await older(async () => { await OPS[st](one); await save(one); }); await OPS.deliver(two); await shows(...now);
    }
  });
  await withTwo({behind: true, openTwo: false}, async ({storage, run}) => {
    const one = await older(() => window_(storage, "1")), two = await window_(storage, "2");
    await OPS.moveEnd(two, 0); await older(async () => { await ed(one, run, "track"); await save(one); });
    assert.ok(await OPS.discard(two, 0, run)); checkDimension(proj(two), "the window"); await save(two); checkDimension({documents: (await onDisk(storage)).saved}, "the folder");
  });
  for (const elsewhere of [false, true]) await withTwo({}, async ({one, two, run}) => {
    await OPS.newDraft(two); await ed(two, run); await ed(one, run); await sd(one, two);
    assert.deepEqual([proj(two).revision, drafts(proj(two)).length], [undefined, 1]); await OPS.hold(two);
    if (elsewhere) { await sd(two, one); await OPS.open(one, 0); await sd(one, two); } else await OPS.open(two, 0);
    assert.deepEqual([tags(proj(two)), !!two.held.current(), two.held.captured()], [["tag-2-1"], false, false]);
  });
  await withTwo({drafts: 3}, async ({one, two}) => {
    await OPS.open(two, 0); await OPS.open(one, 0.5); await save(one); const following = OPS.deliver(two); two.session.setParked(true); await following;
    assert.ok(two.undo.length); two.session.setParked(false); assert.equal(two.undo.length, 0);
    assert.deepEqual([RV.working(proj(two)).letter, RV.list(proj(two)).map(r => r.letter).sort()], ["B", ["A", "C"]]); assert.doesNotMatch(two.messages.at(-1) || "", /kept/);
  });
  await withTwo({drafts: 2, lazy2: true}, async ({storage, one, two}) => {
    const run = mkRun(100); await ed(two, run); await OPS.open(one, 0); await save(one); two.before.set("manifest", () => { throw Error("Invalid manifest"); });
    await assert.rejects(OPS.deliver(two), /Invalid manifest/); assert.ok(two.session.dirty && tagsOf(proj(two)).has("tag-2-101"));
    two.before.set("designFiles", () => ed(two, run)); two.before.set("savedOwner", () => ed(two, run)); const prevLazy = globalThis.WaffleLazy;
    await withGlobals({WaffleRevisionStore: undefined, WaffleLazy: {...prevLazy, async need(n) { assert.equal(n, "WaffleRevisionStore"); return globalThis.WaffleRevisionStore = RV; }}},
      () => two.session.synchronize([], true));
    const p = proj(two); assert.equal(RV.working(p).letter, "A"); assert.ok(drafts(p).map(r => tagsOf(RV.designOf(p, r.id))).some(ts => [101, 102, 103].every(n => ts.has("tag-2-" + n))));
    const three = await window_(storage, "3", {lazy: true}); await ed(three, mkRun(200)); await OPS.newDraft(one); await save(one);
    set(one, q => RV.remove(q, RV.find(q, "A").id)); await sd(one, three); assert.equal(RV.working(proj(three)).letter, "A");
    await assert.rejects(() => three.session.save({all: true}), /Save a copy/);
    await assert.rejects(() => three.session.ensureDocument(docOf(one, "schematic").id, {purpose: "test"}), /was not opened in this window/);
    assert.ok((await three.session.copyTo(COPY)).plan.some(e => e.path === COPY));
    const kept = RV.list(proj(three)).find(r => r.status === "draft" && tagsOf(RV.designOf(proj(three), r.id)).has("tag-3-201"));
    assert.deepEqual(RV.designOf(proj(three), kept.id).documents.map(d => d.kind), ["pcb"]);
    assert.match(three.messages.at(-1) || "", /had not opened Schematic, Block, .*so the kept draft does not include them/);
  });
  for (const mode of ["failed", "delayed", "cancelled"]) await withTwo({drafts: 1, lazy2: true}, async ({storage, one, two, run}) => {
    const sheetId = docOf(one, "schematic").id, phases = []; let reading, release;
    if (mode === "cancelled") {
      const stop = new AbortController(); two.before.set("owner", () => stop.abort());
      await assert.rejects(two.session.ensureDocument(sheetId, {signal: stop.signal}), {name: "AbortError"});
    } else await ed(two, run);
    if (mode === "delayed") {
      const gate = new Promise(r => { release = r; }), started = new Promise(r => two.before.set("owner", () => (r(), gate))); two.before.set("finishRead", () => phases.push("commit"));
      two.session.on((ev, d) => { if (ev === "loaded" && d.id === sheetId && d.purpose === "navigation") phases.push("refresh"); });
      const start = two.session.metrics().reads.length; reading = two.session.ensureDocument(sheetId); await started;
      assert.deepEqual(two.session.metrics().reads.slice(start).map(r => r.path), [two.session.getDocumentRef(sheetId).path]);
    }
    await OPS.newDraft(one); edit(one, p => p.documents.find(d => d.id === sheetId).items.push({kind: "wire", id: "tag-B-only", points: [[0, 0], [5, 0]]}));
    if (mode === "failed") await ed(one, run); await save(one);
    if (mode === "delayed") { const f = OPS.deliver(two); await immediate(); release(); await Promise.all([reading, f]); assert.deepEqual(phases, ["commit", "refresh"]); }
    else if (mode === "failed") {
      await assert.rejects(two.session.ensureDocument(sheetId), /manifest changed/); two.before.set("owner", () => { throw Error("Failed incoming board"); });
      await assert.rejects(OPS.deliver(two), /Failed incoming board/); await assert.rejects(two.session.ensureDocument(sheetId), /manifest changed/); await OPS.deliver(two);
    } else { await OPS.deliver(two); await ed(two, run); await OPS.newDraft(one); await sd(one, two); }
    await two.session.ensureDocument(sheetId); assert.ok(tagsOf(proj(two)).has("tag-B-only")); await save(two);
    assert.equal([...(await onDisk(storage)).held.values()].find(ts => ts.has("tag-2-1"))?.has("tag-B-only"), mode === "cancelled", mode);
  });
}

// ---- generator, shrinker & fixed sequences -----------------------------------------------------
const LEFT = [["newDraft", "note"], ["track", "newDraft"], ["track", "release"]];
const OVERTAKEN = [[["newDraft", "newPart", "mirroredPart", "sheetSymbol"], ["part", "sheet", "paste"], ["open", "delete"]],
  [["newDraft"], ["open", "edit", "open"], ["open"]], ...LEFT.map(here => [[], here, ["edit"]]), ...[["note"], ...LEFT].map(here => [[], here, ["edit", "release"]]),
  ...[["note"], ["edit"], ["open", "edit", "open"], ["open", "edit", "release"]].map(here => [["newDraft"], here, ["open", "edit", "release"]])];
function generate(seed, steps, from) {
  const r = rng(seed), weights = from === "older" ? [...WEIGHTS, ...OLDER] : WEIGHTS, total = weights.reduce((n, [, x]) => n + x, 0), ops = [];
  const all = (win, ...names) => { for (const op of names) ops.push({win, op, pick: r()}); }, any = (...list) => list[Math.floor(r() * list.length)];
  const overtaken = (win, n, ...then) => {
    const [s, h, sv] = OVERTAKEN.at(n % OVERTAKEN.length); all(win, ...s, "save"); all(1 - win, "deliver"); all(win, ...h); all(1 - win, ...sv, "save"); all(win, ...then);
  };
  if (!(seed % 2)) { if (from === "none") all(0, "newDraft"); overtaken(0, seed / 2 - 2, ...(from === "open" ? ["deliver", "copy"] : ["crash"])); }
  for (let i = 0; i < steps; i++) {
    let x = r() * total, op = weights[0][0]; for (const [name, w] of weights) if ((x -= w) < 0) { op = name; break; }
    const win = any(0, 1);
    if (op === "deliver" && r() < 0.5) { all(1 - win, "edit", "save"); all(win, "deliver", "undo"); } else if (op === "undo" && r() < 0.5) all(win, any("edit", "moveEnd"), "undo");
    else if (op === "edit" && r() < 0.5) { all(1 - win, "edit", "save"); all(win, "edit"); }
    else if (op === "moveEnd" && r() < 0.5) { all(1 - win, "moveEnd", "save"); all(win, "moveEnd", "save"); } else if (op === "read") all(win, "guestEdit", "read");
    else if (op === "unused") {
      all(win, any("definition", "newPart", "standardPart"), "save"); all(1 - win, "deliver"); if (r() < 0.5) all(1 - win, "read");
      const [out, keeps] = r() < 0.7 ? [win, 1 - win] : [1 - win, win], told = r() < 0.5, next = r();
      all(keeps, any("part", "part", "mirroredPart", "alternate", "standardPart")); if (told) { all(keeps, "save"); all(out, "deliver"); }
      all(out, any("undo", "unused"), any("guestPart", "guestAlternate"));
      if (told && next < 0.3) all(out, "copy"); else if (told && next < 0.6) { all(keeps, "newDraft", "unused", "save"); all(out, "deliver"); }
      const [first, second] = r() < 0.5 ? [out, keeps] : [keeps, out], lost = r() < 0.3; all(first, "save"); if (first === out && r() < 0.4) all(keeps, "deliver", any("copy", "crash"));
      if (lost) all(second, "lose"); all(second, "save"); if (lost) all(second, "giveBack"); if (r() < 0.3) all(win, "deliver", "unused", "save");
    } else if (op === "lose" && r() < 0.4) {
      all(win, "newDraft", "edit", "save", any("relabel", "edit"), any("newDraft", "open"), any("relabel", "edit"));
      ops.push({win, op, pick: 0.5 + r() / 2}); all(win, "crash", "save", "giveBack");
    } else if (op === "lose") {
      all(win, "lose"); all(any(win, 1 - win), any("definition", "newPart", "standardPart"), "save");
      if (r() < 0.3) all(any(win, 1 - win), "crash"); if (r() < 0.3) all(win, "relabel"); all(win, "save", "giveBack");
    } else if (op === "guestDraft") all(win, "note", "guestDraft", "undo");
    else if (["crash", "copy"].includes(op) && r() < 0.3) all(win, "paste", "newPart", r() < 0.3 ? "open" : "newDraft", op);
    else if (op === "crash" && r() < 0.7) overtaken(win, Math.floor(r() * OVERTAKEN.length), op);
    else if (op === "copy" && r() < 0.7) overtaken(win, Math.floor(r() * OVERTAKEN.length), "deliver", op);
    else all(win, op);
  }
  if (seed % 2) ops.unshift({win: from === "open" ? 1 : 0, op: "share", pick: 0});
  return from !== "open" ? ops : [{win: 0, op: "newDraft", pick: 0}, {win: 0, op: "save", pick: 0}, {win: 1, op: "deliver", pick: 0}, ...ops];
}
async function shrink(ops, message, from) {
  let best = ops;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = best.length - 1; i >= 0; i--) {
      const trial = best.filter((_, j) => j !== i);
      try { await run(trial, {from}); } catch (e) { if (e.message.split(/[:\n]/)[0] === message.split(/[:\n]/)[0]) { best = trial; changed = true; } }
    }
  }
  return best;
}
const named = (list, extra) => Object.assign(list.map(([win, op, pick = 0]) => ({win, op, pick})), extra);
const seq = (s, extra) => Object.assign(s.trim().split(/\s+/).map(tok => { const [w, r] = tok.split(":"), [op, pk] = r.split("@"); return {win: +w, op, pick: pk ? +pk : 0}; }), extra);
const FIXED = {
  "both windows relabel while a board conflict is open": seq("0:newDraft 0:save 1:deliver 0:edit 0:save 1:edit 1:deliver 0:relabel@0.78 0:save 1:relabel@0.39 1:save"),
  "a release overtakes an outstanding board conflict": seq("0:newDraft 0:save 1:deliver 0:edit 1:edit 0:save 1:deliver 0:release 0:save 1:save"),
  "a new draft started in another window, then Undo there":
    seq("0:newDraft 0:edit 0:newDraft 0:open 0:save 1:deliver 0:open 0:save 1:deliver 1:newDraft 1:edit 1:save 0:deliver 0:undo 0:save 1:deliver"),
  "both windows switch at about the same time": seq("0:newDraft 0:newDraft 0:newDraft 0:save 1:deliver 1:edit 1:open@0.99 0:open@0.5 0:save 1:deliver 1:save"),
  "Undo after a change read from disk": seq("0:newDraft 0:save 1:deliver 1:edit@0.11 1:save@0.98 0:deliver@0.57 1:edit@0.8 1:undo@0.56 0:undo@0.36 0:save@0.58 1:deliver@0.13"),
  "a new draft from another revision in another window": seq("0:newDraft 0:newDraft 0:open 0:save 1:deliver 1:edit 0:startFrom 0:save 1:deliver", {after: async wins => {
    const p = proj(wins[1]), mine = "tag-2-1"; assert.ok(RV.working(p).letter === "C" && !tagsOf(p).has(mine) && RV.list(p).some(r => tagsOf(RV.designOf(p, r.id)).has(mine)));
  }}), "a session on a release the other window's replaces": seq("1:olderRelease 1:share 0:edit 0:olderRelease 0:save 1:deliver",
    {from: "older", after: wins => assert.ok(wins[1].shared && !inSession(wins[1]))}),
  ...Object.fromEntries([["newPart", "newPart"], ["newPart", "part"], ["sheet", "newPart"], ["sheet", "sheet"]].map(([h, b]) =>
    [`a ${b} right behind the removal of what held a ${h} the host has undone`,
      seq(`0:share 0:${h} 0:guestEdit@0.9 0:undo 0:save 1:deliver 1:read@0.9 1:remove 1:save 0:${b} 0:undo`)])),
  "a part right behind the return of a sheet the host has undone": seq("0:share 0:sheet 0:save 1:deliver 1:read@0.9 1:sheet 0:undo 0:save 1:save 0:deliver@0.9 0:read@0.9 0:newPart 0:undo"),
  "a sheet edited and saved in one draft, then shown as another draft has it": seq("1:newDraft 0:sheet 0:save 1:deliver 1:newDraft 1:sheet 1:save 1:sheet 1:open 1:open", {from: "older"}),
  ...Object.fromEntries(["sheet", "board"].map(w => [`a ${w} left with its draft, brought back, and changed`,
    seq(`0:newDraft 0:newDraft 0:${w} 0:save 0:open 0:open 0:save 0:move@0.99 0:${w} 0:save`)])),
  "a sheet brought back with its draft while the other window saved it": seq("0:newDraft 0:newDraft 0:open 0:sheet 0:save 1:deliver 1:read@0.9 1:sheet 1:save 0:sheet 0:open 0:open 0:save"),
  "a sheet made and saved here that the other window then changes": seq("0:sheet 0:save 1:deliver 1:read@0.9 1:sheet 1:save 0:sheet 0:save"),
  "a guest places a part of a definition the host deletes": seq("0:share 0:definition 0:save 0:unused@0.9 0:guestPart@0.9 0:save 0:definition 0:unused@0.9 0:guestAlternate@0.9 0:save"),
  "Undo and an edit right behind the two ends of a dimension moved apart": seq("0:share 0:moveEnd 0:undo 0:moveEnd 0:edit 0:save 0:undo"),
  "a move of what the guest holds right behind an edit": seq("0:share 0:edit 0:move 0:undo"),
  "a part placed again on a draft that does not have its definition": seq("0:newDraft 0:newDraft 0:save 1:deliver 1:newPart 1:save 0:deliver 0:open 0:save 1:deliver 1:part 1:save"),
  "a draft with an unsaved image opened again as the folder has it": seq("0:newDraft 0:newDraft 0:save 1:deliver 0:image 0:open 0:open 1:note 1:save 0:deliver 0:save"),
  "a part undone after a review, its board read again, and placed again": seq("1:edit 0:edit 0:save 1:newPart 1:save 1:undo 1:newDraft 1:part 1:save"),
  "a definition a save left out, then the board read again": seq("0:newDraft 0:newDraft 0:save 1:deliver 0:newPart 0:save 1:deliver 1:open 1:save 1:newDraft"),
  "a copy once the folder is again as this window read it": seq("1:relabel@0.31 0:definition 0:save 1:deliver 0:undo 0:save 1:copy", {from: "older"}),
  "a definition of a draft both windows left": seq("0:newDraft 1:definition 1:save 0:save 0:startFrom@0.22 1:open@0.31 1:open@0.34 0:save 1:deliver 0:newDraft 1:open@0.28"),
  "a definition both windows place": seq("0:newDraft 0:save 1:deliver 0:standardPart 1:standardPart"),
  "a crash while a definition used here is lost": seq("0:read@0.9 0:newPart 0:save 0:track 0:part 0:lose@0.51 0:crash 0:save", {from: "none"}),
  "a crash while a definition is damaged, recovered as a copy": seq("1:newDraft 1:save 1:newPart 1:save 1:newDraft 1:lose@0.535 1:crash"),
  "a crash while the file of a parked draft is lost": seq("0:newDraft 0:track 0:newDraft 0:save 0:track 0:lose@0.51 0:crash 0:save"),
  "a crash while the file the parked open draft of the folder needs is lost": seq("0:newDraft 0:newDraft 0:track 0:save 0:newDraft 0:track 0:lose@0.51 0:crash 0:save"),
  "a crash while the file of a draft is lost whose label another has now": seq("0:newDraft 0:newDraft 0:save 0:relabel@0.63 0:relabel@0.1 0:lose@0.51 0:crash 0:save"),
  "a release and a crash while the file of the revisions is lost": seq("0:newDraft 0:track 0:newDraft 0:track 0:newDraft 0:save 0:open@0.6 0:release 0:lose@0.51 0:crash 0:copy 0:save"),
  ...Object.fromEntries([["released", "0:release"], ["parked again", "0:note 0:track 0:open"]].map(([h, t]) =>
    [`a crash while the file is lost that a draft ${h} here needs`, seq(`0:newDraft 0:newDraft 0:newPart 0:open 0:save 0:open ${t} 0:lose@0.51 0:crash 0:save`)])),
  "a release of a new draft and a crash while the file it needs is lost": seq("0:newDraft 0:newDraft 0:track 0:save 0:newDraft 0:remove@0.1 0:release 0:lose@0.51 0:crash 0:save"),
  "a crash while the file is lost that the folder's open draft without an ID needs": seq("0:olderRelease 0:olderNext 0:track 0:save 0:startFrom@0.86 0:lose@0.877 0:crash", {from: "older"}),
  "a crash while the file is lost of a draft only this window has": seq("0:newDraft 0:newPart 0:newDraft 0:remove 0:save 0:startFrom 0:track 0:newDraft 0:lose@0.7 0:crash 0:save 0:giveBack@0.6"),
  "a release of the folder's open draft and a crash while the file it needs is lost": seq("0:newDraft 0:newDraft 0:track 0:save 0:undo@0.9 0:release 0:newDraft 0:lose@0.51 0:crash 0:save"),
  ...Object.fromEntries([["new draft", "0:newDraft@0.99 0:save@0.99 0:open@0.99"], ["release", "0:release@0.99"]].map(([w, t]) =>
    [`a ${w} in a window opened while a 3D model is lost`, seq(`0:newDraft 0:newPart 0:newDraft 0:save 0:lose@0.99 0:crash ${t} 0:save`)])),
  "a draft kept while a 3D model is lost": seq("0:newDraft 0:newPart 0:newDraft 0:save 1:deliver 0:track 0:newDraft 0:lose@0.99 1:newDraft 1:save 0:deliver 0:save"),
  "a copy while the file of the revisions is lost": seq("0:newDraft 0:newDraft 0:sheet 0:open 0:save 0:lose@0.51 0:copy"),
  "a relabel after a definition was placed while the board was lost": seq("1:lose@0.38 1:newPart 1:save 1:relabel@0.28", {from: "older"}),
  "a definition placed again whose file is lost": seq("0:standardPart 1:standardPart 1:save 0:lose@0.56 0:save", {from: "none"}),
  "an alternate of a definition the other window undoes": seq("0:standardPart 0:save 1:deliver 1:alternate 0:undo 1:save"),
  ...Object.fromEntries(["copy", "crash"].map(t => [`an alternate of a definition the folder no longer has, then a ${t}`,
    seq(`0:standardPart 0:save 1:deliver 1:read@0.9 1:alternate 0:undo 0:save 1:deliver 1:${t}`)])),
  "a mirrored copy of a definition the other window undoes": seq("1:newPart 1:save 0:deliver 0:mirroredPart 1:undo 1:save 0:save"),
  "a mirrored copy on a sheet this window has not read": seq("0:newPart@0.9 0:save@0.9 1:deliver 1:read@0.9 1:track 1:mirroredPart 1:save@0.9 0:undo@0.9 0:save@0.9", {from: "none"}),
  ...Object.fromEntries([["lost", "0.11"], ["damaged", "0.115"]].map(([h, pk]) =>
    [`a definition deleted while a ${h} sheet uses it`, seq(`0:read@0.9 0:mirroredPart 0:save 1:lose@${pk} 1:newDraft 1:unused 1:save`, {from: "none"})])),
  "a definition taken out once the other window placed it": seq("1:definition 1:save 0:read@0.9 0:part 1:unused 0:save 1:save", {from: "none"}),
  "only the board saved, with a definition placed before": seq("0:definition 0:part 0:saveBoard"),
  "only the board saved, of a draft the folder does not have open": seq("0:newDraft 0:newDraft 0:save 0:undo 0:part 0:saveBoard 1:open@0.6 1:save"),
  "a draft kept with a sheet of the name another has": seq("0:newDraft 0:save 1:deliver 1:sheet 0:sheet 0:save 1:deliver 0:newDraft 0:save 1:deliver 1:save"),
  "a draft kept without a sheet never read": seq("0:newDraft 0:save 1:deliver 1:note 0:newPart 0:newDraft"),
  "a draft kept with a new sheet this window never read": seq("0:newDraft 0:save 1:deliver 1:track 1:sheet 0:sheetSymbol 0:definition 0:sheet 0:sheet 0:save 0:newDraft 0:save"),
  "a draft kept without a sheet never read, whose name another has now": seq("0:newDraft 0:sheet 0:save 1:deliver 1:track 0:undo 0:sheet 0:newDraft 0:save"),
  "a draft kept after a definition was undone that a sheet never read uses": seq("0:newDraft 0:save 1:deliver 1:standardPart 1:save 0:deliver 0:track 0:part 1:undo@0.9 0:newDraft"),
  "a model of a definition the folder no longer has": seq("0:newPart 0:save 1:deliver 0:undo 0:save 1:read"),
  "a crash with a pasted image in another draft": seq("0:newDraft 0:newDraft 0:paste 0:open 0:crash"), "a crash of a released window": seq("1:release 1:crash", {from: "older"}),
  "a crash after the other window released the draft edited here": seq("0:newDraft 0:newDraft 0:save 0:open 0:edit 0:open@0.5 1:open@0.73 1:release 1:save 0:crash", {from: "none"}),
  "a crash after the other window saved over a release without an ID":
    seq("0:share 0:edit@0.36 0:guestEdit@0.47 1:olderRelease 0:save 1:deliver 0:newDraft 0:save 0:release 1:save 0:crash 0:save", {from: "older"}),
  "a guest's alternate of a definition the host undoes": seq("1:share@0.9 1:standardPart@0.9 1:save 1:undo@0.9 1:guestAlternate@0.9", {from: "older"}),
  "a copy of a folder as another program left it": seq("0:copy"),
  "a crash after an older Waffle released a line that had followed": seq("0:share 0:guestEdit@0.92 0:olderRelease 0:crash@0.66", {from: "older"}),
  "a pasted image after a review": seq("0:read 1:read 1:paste 0:image 0:save 1:review 1:save"),
  "an unsaved image moved after a review": seq("0:read 1:read 1:image 0:image 0:save 1:review 1:move@0.9 1:save")
};
require("../support/async-suite.cjs")(async () => {
  if (process.env.OPS) { await run(named(JSON.parse(process.env.OPS)), {log: true, from: process.env.FOLDER}); console.log("ok"); return; }
  loss.share = Number(process.env.LOSSES || 0); loss.seed = Number(process.env.SEED || 1); await scenarios();
  for (const [name, ops] of Object.entries(FIXED)) {
    try { await run(ops, {after: ops.after, from: ops.from}); } catch (e) { console.log("FAIL " + name + ": " + e.message + "\n  " + (e.steps || []).join("\n  ")); throw e; }
  }
  const steps = Number(process.env.STEPS || 24);
  const seeds = process.env.SEED ? [Number(process.env.SEED)] : Array.from({length: Number(process.env.SEEDS || 24)}, (_, i) => i + Number(process.env.SEED_FROM || 1));
  const lossy = loss.share || process.env.SEED ? [] : [1, 2, 3, 4, 5, 6];
  for (const [seed, share] of [...seeds.map(s => [s, loss.share]), ...lossy.map(s => [s, 0.3])]) for (const from of Object.keys(FOLDERS)) {
    const ops = generate(seed, steps, from); Object.assign(loss, {seed, share});
    try { await run(ops, {from}); }
    catch (e) {
      const small = await shrink(ops, e.message, from);
      let detail = ""; try { await run(small, {log: true, from}); } catch (e2) { detail = e2.message; }
      throw Error("seed " + seed + (share ? " with losses" : "") + " from " + from + ": " + e.message + "\nshrunk to " + small.length + " steps (" + detail + "):\n  " +
        small.map(s => "window " + (s.win + 1) + " " + s.op + (s.pick ? " " + s.pick.toFixed(2) : "")).join("\n  "));
    }
  }
  if (seeds.length >= 24) { for (const [what, n] of Object.entries(seen)) assert.ok(n, "no run had: " + what); assert.ok(ended.copyOnly <= seeds.length, "most runs go on to the end"); }
  console.log("folder-drafts-two-windows: ok (" + Object.keys(FIXED).length + " fixed sequences, " + seeds.length + " seeds from each of " +
    Object.keys(FOLDERS).length + " folders, " + steps + " steps; " + ended.copyOnly + " ended at a copy; " +
    Object.entries(seen).map(([what, n]) => n + " " + what).join(", ") + ")");
});
