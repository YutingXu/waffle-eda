"use strict";
// Two windows on one folder, with board revision drafts (issue 586), at the session and engine level: two folder sessions
// over one folder, driven as the editor drives one (a design edit, a draft operation, Undo and Redo become session
// records). Seeded random runs of the operations below in both windows, and short fixed sequences for what those seldom
// reach. An edit places, moves or takes out a track, a part, a definition, an image or a sheet. A window can save the
// project, one document or a copy, host a live session whose guest edits too (the real session module,
// tests/support/live-editors.cjs), and crash: it is opened again and its private draft gives its work back, in the window
// or, when the folder went on, as a separate copy. A file of the folder can be away for a time. Each window reads the
// rest of the project when an operation needs it.
// After every step, and once both windows have followed and saved:
//  - a draft saved to the folder stays there unless a saved delete removed it, and no save removes another window's work;
//  - no document leaves a window or the folder, but for a sheet an edit here added;
//  - no design edit is lost: each one (a uniquely named object) is in some draft, until a delete or Undo removes it;
//  - no two entries share an id, no two live entries share a label;
//  - a document keeps the name its user gave it, also beside one of the other window's of that name: a save is refused
//    until the user renames one. Only a sheet the other window made, added to a draft kept here, takes a free name;
//  - a restore leaves out no revision the folder holds, and one whose file is back is available once it is read;
//  - every frozen revision passes the strict read a file import makes of it, marked obsolete or not;
//  - the folder, and every copy, holds every file its revisions name and every definition its parts use;
//  - a window can read every image and 3D model its open design names, saved or not;
//  - after a crash the window has what it had, or the copy has what the folder does not, and no draft that nobody made;
//  - a live session shares one draft: host and guest show the same design, or it is over for both and the guest keeps
//    an unsaved copy with every edit it showed; Undo in it takes back this person's last edit and nobody else's, and a
//    definition or sheet it took away stays only while something uses it; a move of what the guest holds is taken back,
//    and nothing else with it;
//  - both windows and the folder agree on the open draft and the library once they have followed and saved;
//  - a save fails only for a reason the user can act on (a changed file to review), which the test then resolves;
//  - work held on a design without a revision ID is current only while that design is open;
//  - a window that reads another open revision without an ID shows it as saved, with its own edits beside it.
// Each seed runs from three folders: one with a draft open, one under no revision, and one Waffle 0.8 wrote, whose
// working revisions have no ID and whose releases and next drafts there have none either.
// A failing sequence is shrunk to a short one and printed. SEEDS=<n> (default 24), SEED_FROM=<n> (first seed, 1), SEED=<n> (one seed), LOSSES=<share> (of the worker's calls that lose it, 0.3 in six more seeds), STEPS=<n> (24);
// OPS='[[window, op, pick], …]' replays one sequence (from FOLDER=open, none or older), and DEBUG=1 prints both windows' state after every step.
// Run: node tests/project/folder-drafts-two-windows.cjs
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict");
const path = require("node:path"), {isDeepStrictEqual} = require("node:util");
const live = require("../support/live-editors.cjs");
const app = path.join(__dirname, "../../app"), paths = require("../support/app-source-paths.cjs");
require("../support/native-cad.cjs");
require("../../app/translator-worker-modules.js");
for (const name of [...WaffleTranslatorWorkerModules["polygon-pour"].map(file => file.replace(/\.js$/, "")), "i18n", "zip", "zipjs-deflate", "format-2-models", "format-2-closure", "import-sidecars", "project-archive", "browser-project", "pcb-draw", "board-edit", "folder-project-engine", "format-2-upgrades", "revision-store", "folder-project", "project-session", "leave-project", "folder-project-ui"])
  require(paths.appFileFrom(app, name + ".js"));
const {shelf, captureRestore} = require("./folder-drafts.cjs");
// (A private draft is written when a run says so, not by a timer.)
globalThis.WafflePref = {get: (name, fallback) => name === "general.autosave" ? false : fallback};
const F = WaffleFormat2, M = WaffleFormat2Model, RV = WaffleRevisionStore;
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const META = ["documents", "library", "blobs", "revisionStore", "revisionAssets"];
const settingsOf = p => { const out = {}; for (const [k, v] of Object.entries(p)) if (!META.includes(k)) out[k] = clone(v); return out; };
const tagsOf = design => new Set((design?.documents || []).flatMap(d => (d.items || []).filter(i => String(i.id).startsWith("tag-")).map(i => i.id)));
const land = name => ({name, shapes: [], pads: [{kind: "pad", number: "1", shape: "round", x: 0, y: 0, w: 1, h: 1, layer: "Top"}]});
// What a design edit places (the first of these alone outside a run): one object named by the edit, with what it brings, a
// definition with a 3D model, a sheet or a board. A part, a mirrored copy and an alternate use the newest definition here,
// and an edit of a made sheet or board the newest one, whoever made it: the other window can take it out at the same time.
const EDITS = ["track", "part", "newPart", "image", "part", "sheet", "sheetSymbol", "board"];
const madeDocument = id => /^(sheet|board)-/.test(id);
// (A new sheet or board takes the first name free here, so both windows often choose the same, or one that differs by
// letter case only.)
const freeName = (documents, name) => { for (let n = 1;; n++) { const next = n > 1 ? name + " " + n : name; if (!documents.some(d => d.name.toLowerCase() === next.toLowerCase())) return next; } };
function newObject(p, id, {tags: n, files, documents = p.documents}, what = files ? EDITS[n % EDITS.length] : "track") {
  const main = kind => p.documents.find(d => d.kind === kind && !madeDocument(d.id))?.id, sheet = main("schematic");
  // (An image from the clipboard is a file the host holds until a save.)
  if (["image", "paste"].includes(what) && sheet) return {on: sheet, item: {id, kind: "image", x: n, y: 1, w: 5, h: 5, name: id + ".png", src: "data:image/png;base64," + Buffer.from(id).toString("base64")}};
  const name = what === "standardPart" ? "tag-standard" : id, newest = p.library.findLast(d => isMade(d) && !(what === "mirroredPart" && d.mirrorOf));
  const part = def => ({id, kind: "part", ref: "U" + n, value: "", def, x: n, y: 1, angle: 0, layer: "Top", pinNets: {}}), track = {id, kind: "track", points: [[n, 1], [n + 1, 1]], width: 0.2, layer: "Top", net: ""};
  if (what === "sheet" || what === "board") {
    const own = what + "-" + id, on = p.documents.findLast(d => d.id.startsWith(what + "-"))?.id ?? own;
    // (A board with a pour still to be checked: a save writes such a board's settings as it holds them at that moment.)
    return {on, item: what === "board" ? track : newest && n % 2 ? part(newest.id) : {id, kind: "wire", points: [[n, 1], [n + 1, 1]]}, sheet: on !== own ? undefined :
      what === "board" ? {...Waffle.sheet("pcb", freeName(documents, "Board")), id: on, outline: [[0, 0], [90, 0], [90, 40], [0, 40]], pcbDrawing: {annotations: {}, pourUnverified: ["pour"]}} : {...Waffle.sheet("schematic", freeName(documents, "Sheet")), id: on}};
  }
  if (what === "sheetSymbol" && sheet) return {on: sheet, item: {id, kind: "sheetsymbol", sheet: "sheet-" + id, name: id, x: n, y: 20, w: 20, h: 20, entries: []}, sheet: {...Waffle.sheet("schematic", freeName(documents, "sheet")), id: "sheet-" + id}};
  if (what === "alternate" && newest) return {alternate: {id, def: newest.id}};
  const made = {id: "def-" + name, name, symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1"}]}, footprint: {...land(name), model3d: {file: name + ".step", stepText: "ISO-10303-21;\n" + name + "\nEND-ISO-10303-21;\n"}},
    ...(what === "mirroredPart" && newest && {mirrorOf: newest.id})};
  const definition = what === "part" || p.library.some(d => d.id === made.id) ? undefined : made;
  if (what === "definition") return {definition};
  const placed = /part$/i.test(what) && (what === "part" ? newest : made);
  if (placed) return {on: sheet && n % 2 ? sheet : main("pcb"), item: part(placed.id), definition};
  return {on: main("pcb"), item: track};
}
const isMade = definition => definition.id.startsWith("def-tag-");
// Puts the object there with what it brings, or takes it away again; one that is only moved goes there, or back again.
function put(p, {on, item, sheet, definition, alternate, move, rename}, there = true) {
  const by = there ? 1 : -1;
  if (rename) for (const d of p.documents) if (d.id === rename.id) d.name = there ? rename.to : rename.from;
  if (move) for (const x of p.documents.flatMap(d => [d, ...d.items])) if (x.id === move) { const points = x.points || x.outline; if (points) for (const at of points) at[1] += by; else x.y += by; }
  if (alternate) {
    const {parts} = (p.variants ||= [{id: "lite", name: "Lite", parts: {}}])[0];
    if (there) parts[alternate.id] = {alternate: {def: alternate.def}}; else delete parts[alternate.id];
  }
  for (const [listOf, object] of [[() => p.documents, sheet], [() => p.library, definition], [() => p.documents.find(d => d.id === on)?.items, item]]) if (object) {
    const list = listOf() || [], at = list.findIndex(i => i.id === object.id);
    if (there && at < 0) list.push(clone(object)); else if (!there && at >= 0) list.splice(at, 1);
  }
}
// What a design uses, as [user, definition ID]: its parts and its variants' alternates.
const uses = p => [...p.documents.flatMap(d => (d.items || []).filter(i => i.kind === "part").map(i => [i.id, i.def])),
  ...(p.variants || []).flatMap(v => Object.entries(v.parts || {}).filter(([, e]) => e.alternate?.def).map(([key, e]) => [key, e.alternate.def]))];
const orphans = (p, library = p.library) => { const here = new Set(library.map(d => d.id)); return uses(p).filter(([, def]) => !here.has(def)).map(([user, def]) => user + " uses " + def); };
// The sheet symbols without their sheet.
const unshown = p => { const here = new Set(p.documents.map(d => d.id)); return Array.from(p.documents).flatMap(d => (d.items || []).filter(i => i.kind === "sheetsymbol" && !here.has(i.sheet)).map(i => i.id + " shows " + i.sheet)); };
// What the edits placed and moved, each where it is.
const places = documents => clone(Array.from(documents, d => [d.id, d.name, d.outline, Array.from(d.items).filter(i => String(i.id).startsWith("tag-")).map(i => [i.id, i.x, i.y, i.points, i.def]).sort()]).sort());
// The mirrored copies a design uses, with their original there or not. (A window can hold a copy alone: it reads the
// original of none it shows.)
const mirrored = (p, whole) => {
  const here = new Map(p.library.map(d => [d.id, d]));
  return [...new Set(uses(p).map(([, def]) => def))].filter(id => here.get(id)?.mirrorOf && here.has(here.get(id).mirrorOf) === whole);
};
// The definitions and sheets something uses.
const inUse = p => { const used = new Set(uses(p).map(([, def]) => def)); return new Set([...used, ...p.library.filter(d => used.has(d.id)).map(d => d.mirrorOf), ...p.documents.filter(d => d.items.length).map(d => d.id)]); };

// The vias a dimension stands on, and that it is drawn there in every draft shown, every revision and every board saved.
const ENDS = ["base-via-a", "base-via-b"], followDimensions = p => globalThis.WaffleBoardEdit?.followDimensions(p);
function checkDimension(p, who) {
  const items = p.documents.flatMap(d => d.items), dimension = items.find(i => i.id === "base-dimension");
  if (dimension) assert.deepEqual(clone(dimension.points), ENDS.map(id => items.find(i => i.id === id)).map(v => [v.x, v.y]), who + " has the dimension where its vias are");
}

function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

// behind: another program left the dimension off its vias.
async function folder(fields, {behind} = {}) {
  const p = Object.assign(Waffle.project("Two windows"),fields);
  const board = p.documents.find(d => d.kind === "pcb");
  board.items.push({id: "base-track", kind: "track", points: [[0, 0], [5, 0]], width: 0.2, layer: "Top", net: ""});
  for (const [n, id] of ENDS.entries()) board.items.push({id, kind: "via", x: 10 * n, y: 30, diameter: 0.6, drill: 0.3, net: "", layer: "Multi"});
  board.items.push({...WafflePCBDraw.dimensionItem("aligned", [[0, 30], [behind ? 9 : 10, 30]], {offset: 2, refs: ENDS.map(id => ({id}))}), id: "base-dimension"});
  // (A stored layout block brings the definitions of its parts: the project's library has none of them.)
  p.layoutBlocks = [{format: "waffle-block", version: 2, id: "block", name: "Block", size: [1, 1], bounds: [0, 0, 1, 1], library: [{id: "def-block", name: "Block part", footprint: land("Block part")}],
    items: [{id: "block-part", kind: "part", def: "def-block", ref: "U1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}}]}];
  const m = M.fromEditor(p, {entryDocument: board.id});
  const storage = WaffleBrowserProject.create(m.manifestPath, new Map(m.files.map(x => [x.path, F.serialize(x.file)])), {temporary:false}), saves = {n: 0};
  return {...storage, host: attachments(storage.host, saves), files: storage.host, drafts: shelf(), saves};
}
// A host that keeps what a person pastes until a save writes it, as the desktop hosts do.
function attachments(host, saves) {
  const held = new Map();
  const stage = ({ownerId, assetRef, data}) => {
    const assetToken = "staged-" + (held.size + 1);
    held.set(assetToken, data);
    return {ownerId, assetRef, assetToken};
  };
  return {...host, stage, folderDropAsset() {},
    async folderReadAsset({grant, lease, assetRef, assetToken, offset, length}) {
      const file = assetToken ? {bytes: WaffleBase64.decode(held.get(assetToken))} : host.folderRead({grant, lease, paths: ["assets/" + assetRef.sha256]}).files[0];
      if (!file) throw Error("The attachment does not exist.");
      const bytes = file.bytes.subarray(offset, offset + length);
      return {data: WaffleBase64.encode(bytes), offset, eof: offset + bytes.length === file.bytes.length};
    },
    folderDraftAssetProof: ({ownerId, assetRef}) => ({proof: F.sha256(new TextEncoder().encode(ownerId + assetRef.sha256))}),
    folderRestoreDraftAsset(q) {
      assert.equal(q.proof, this.folderDraftAssetProof(q).proof);
      return stage(q);
    },
    folderCommit: q => (saves.n++, host.folderCommit)({...q, plan: q.plan.map(({assetToken, ...row}) => assetToken ? {...row, data: held.get(assetToken)} : row)})};
}

// One window: a folder session and what the editor keeps for it (its Undo and Redo, sealed where the editor seals).
// lazy: the window reads only the document it shows (the others stay unread, as a large project's do at first).
// away: a file of the folder is absent, so a document is read as the editor shows it, without what cannot be read.
async function window_(storage, name, {lazy = false, away} = {}) {
  const before = new Map();
  let engine;
  // A change read from disk goes into the document the window shows (by id: a draft operation or Undo may have given
  // it another object), as the editor's install does (folder-project-ui.js install, updateInPlace).
  const install = ({result, old, list, at}) => {
    const shown = list.find(d => d.id === result.id) || old, owner = shown || result.owner;
    enter(session?.project, () => {
      if (shown) { for (const k of Object.keys(shown)) delete shown[k]; Object.assign(shown, result.owner); }
      if (!list.includes(owner)) list.splice(at, 0, owner);
    }, shown);
    // A sheet or definition the folder brought, or a part it brought uses, is the project's from now on: no step here takes it out.
    const held = new Set([result.id, ...(result.owner.items || []).map(i => i.def)]);
    for (const step of [...w.undo, ...w.redo]) for (const key of ["definition", "sheet"]) if (held.has(step.object?.[key]?.id)) step.object = {...step.object, [key]: undefined};
    for (const id of held) w.shared?.undone.delete(id);
    return owner;
  };
  // What the folder puts into the project enters the journal of a hosting window as an outside change (folder-project-ui.js enter).
  const enter = (project, apply, doc) => {
    if (!w.shared) return apply();
    w.shared.last = null;
    w.shared.host.outside(project, apply, doc);
  };
  let session;
  const recovered = [];
  const restoreDraft = await captureRestore({project: () => session.project, info: text => w.notes.push(text), markUnsaved() {},
    edit(fn) { WaffleRevisionRecord.commit(session.project, () => edit(w, fn, {seal: true})); },
    replaceProject: async project => { recovered.push(project); return true; }}, () => session);
  const w = {name, recovered, before, undo: [], redo: [], deleted: new Set(), created: new Set(), opened: new Set(), removed: new Set(), hidden: new Set(), messages: [], notices: [], notes: [], diagnostics: [], seq: 0};
  session = await WaffleFolderProject.open(storage, {host: storage.host, draftStore: storage.drafts, restoreDraft, install, installSettings: enter, uninstall: (project, apply) => enter(project, apply), workerFactory: () => {
    const job = WaffleFolderProjectEngine.create(), losable = losableWorker();
    engine ??= job;
    return {run: (op, message, read, readBatch) => losable(op, job === engine, async () => {
      if (op === "restore" || op === "manifest" && message.install !== false) engine = job;   // (It takes the place of a lost one.)
      const once = before.get(op);
      if (once) { before.delete(op); await once(); }
      await meanwhile(w);
      const result = await job.run({op, ...message, read, readBatch});
      await meanwhile(w);
      const reply = "reply:" + op;
      if (before.has(reply)) {
        const once = before.get(reply); before.delete(reply); await once();
      }
      return result;
    }), close() {}};
  }});
  // (An operation that lost its worker twice says to try again, and the user does.)
  for (const name of ["save", "synchronize", "designFiles", "resolveConflict"]) {
    const ask = session[name];
    session[name] = async (...args) => {
      for (let left = 5;; left--) try { return await ask(...args); } catch (error) { if (!loss.count || error.code !== "worker-restarted" || !left) throw error; }
    };
  }
  Object.assign(w, {session}); Object.defineProperty(w, "engine", {get: () => engine});
  session.on((event, detail) => {
    if (event === "diagnostic") w.diagnostics.push(detail.message);
    if (process.env.DEBUG && event === "diagnostic") console.log("DIAG w" + name, detail.message);
    // Where the editor seals Undo: a change read from disk in a project with revisions (folder-project-ui.js outside).
    if (event === "outside" && detail.read) { w.undo = []; w.redo = []; }
    if (event === "outside" && loss.count) w.followed = true; // (A new worker reads the folder, and finds what the other window saved.)
    if (event === "revision-switched") w.messages.push(detail.message);
    if (event === "outside" && detail.notice) w.notices.push(detail.notice);
  });
  if (lazy) { const first = session.project.documents.find(d => d.kind === "pcb"); if (first) await session.ensureDocument(first.id, {purpose: away ? "view" : "test"}); return w; }
  if (!away) await session.requireClosure?.({purpose: "test"});
  for (const d of session.documents()) await session.ensureDocument(d.id, {purpose: away ? "view" : "test"});
  await session.revisionStore();
  return w;
}
// A folder worker that can be lost, as one that runs out of memory is: what it had not answered fails, whether it was done
// or not, and the session starts another. (Not another soon after: a second loss of one request is refused, see
// folder-worker-loss.cjs. Nor a worker made for one request.)
const loss = {share: 0, random: null, rest: 0, apart: Number(process.env.APART || 60), count: 0};
function losableWorker() {
  const waiting = new Set();
  let lost;
  return (op, held, work) => new Promise((resolve, reject) => {
    if (lost) { reject(lost); return; }
    waiting.add(reject);
    const crash = () => { lost = Object.assign(Error("The project worker stopped (test)."), {code: "worker-lost"}); loss.rest = loss.apart; loss.count++; for (const fail of waiting) fail(lost); };
    const at = held && op !== "restore" && --loss.rest < 0 && loss.random?.() < loss.share ? loss.random() < 0.5 ? "asked" : "answered" : null;
    if (at === "asked") { crash(); return; }
    work().finally(() => { waiting.delete(reject); if (at && !lost) { waiting.add(reject); crash(); } }).then(resolve, reject);
  });
}
// Runs what waits for a moment inside a folder operation of this window, once that many worker calls went by.
async function meanwhile(w) {
  const {waiting} = w;
  if (!waiting || waiting.calls--) return;
  w.waiting = null;
  await (w.running = waiting.run());
}
const snapshot = p => ({settings: settingsOf(p), docs: new Map(p.documents.map(d => [d.id, {kind: d.kind, name: d.name, doc: clone(d)}])), library: new Map(p.library.map(d => [d.id, JSON.stringify(d)]))});
// The session records of a change, from the project before and after (as folder-project-ui.js ownerChanges does).
function changesOf(before, p) {
  const out = [];
  for (const d of p.documents) {
    const was = before.docs.get(d.id);
    if (!was) { out.push({id: d.id, kind: d.kind, owner: clone(d), name: d.name, deleted: false}); continue; }
    const old = new Map(was.doc.items.map(i => [i.id, JSON.stringify(i)])), put = [], remove = [];
    for (const i of d.items) if (old.get(i.id) !== JSON.stringify(i)) put.push(JSON.stringify(i));
    const now = new Set(d.items.map(i => i.id));
    for (const id of old.keys()) if (!now.has(id)) remove.push(id);
    const {items, ...fields} = d, {items: wasItems, ...wasFields} = was.doc; void items; void wasItems;
    const change = {id: d.id, kind: d.kind, put, remove};
    if (JSON.stringify(fields) !== JSON.stringify(wasFields)) { change.settings = clone(fields); change.name = d.name; }
    if (put.length || remove.length || change.settings) out.push(change);
  }
  for (const [id, was] of before.docs) if (!p.documents.some(d => d.id === id)) out.push({id, kind: was.kind, deleted: true});
  for (const d of p.library) if (before.library.get(d.id) !== JSON.stringify(d)) out.push({id: d.id, kind: "library", owner: clone(d), name: d.name, deleted: false});
  for (const id of before.library.keys()) if (!p.library.some(d => d.id === id)) out.push({id, kind: "library", deleted: true});
  const settings = settingsOf(p);
  if (JSON.stringify(settings) !== JSON.stringify(before.settings)) out.push({id: p.id, kind: "project", settings});
  return out;
}
// An edit as the editor makes one, with its Undo: an object edit is taken back object by object (as the undo journal
// does, leaving changes read from disk since); a change of the revision records puts those fields back; a draft
// operation puts the whole state back. Undo is sealed where the editor seals it: at a release (editor.js sealHistory),
// at a follow and when board revisions saved in another window are read (folder-project-ui.js).
function edit(w, fn, {seal = false, object, there = true, fields} = {}) {
  const p = w.session.project, before = snapshot(p), whole = fields ? {fields: clone(settingsOf(p))} : {project: clone({...settingsOf(p), documents: p.documents, library: p.library})};
  let result;
  const make = () => { result = fn(p); followDimensions(p); };
  if (w.shared) { w.shared.last = null; w.shared.host.edit(make, {flush: false}); } else make();
  const changes = changesOf(before, p);
  if (changes.length) {
    w.session.record(changes, {atomic: true});
    w.undo.push(object ? {object, there} : whole); w.redo = [];
  }
  if (seal) { w.undo = []; w.redo = []; }
  return result;
}
function restore(w, from, to) {
  const step = from.pop();
  if (!step) return false;
  const p = w.session.project, before = snapshot(p);
  if (step.object) {
    put(p, step.object, !step.there);
    to.push({...step, there: !step.there});
  } else if (step.fields) {
    // (A change of the revision records only, as the journal records it: the project's fields, not its documents.)
    to.push({fields: clone(settingsOf(p))});
    for (const k of Object.keys(p)) if (!META.includes(k) && k !== "documents") delete p[k];
    Object.assign(p, clone(step.fields));
  } else {
    to.push({project: clone({...settingsOf(p), documents: p.documents, library: p.library})});
    for (const k of Object.keys(p)) if (!META.includes(k)) delete p[k];
    for (const [k, v] of Object.entries(step.project)) if (!META.includes(k)) p[k] = clone(v);
    // (Each document and definition keeps its object, as the session holds it: its fields and objects are put back in place.)
    for (const key of ["documents", "library"]) {
      const byId = new Map(p[key].map(d => [d.id, d]));
      p[key].splice(0, p[key].length, ...clone(step.project[key]).map(d => {
        const live = byId.get(d.id);
        if (!live) return d;
        for (const k of Object.keys(live)) delete live[k];
        return Object.assign(live, d);
      }));
    }
  }
  followDimensions(p);
  const changes = changesOf(before, p);
  if (changes.length) w.session.record(changes, {atomic: true, restored: true});
  return true;
}

// A live session hosted in this window, with one guest: an editor of its own that holds the shared project.
const inSession = w => !!w.shared?.host.Live.active();
async function share(w) {
  const net = live.network(), key = "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456";
  const derived = fn => {
    const p = w.session.project, before = snapshot(p);
    fn();
    const changes = changesOf(before, p);
    if (changes.length) w.session.record(changes, {atomic: true});
  };
  const host = live.editor(net, "Host", w.session.project, {journal: true, folder: w.session, derived});
  const guest = live.editor(net, "Guest", Waffle.project("Mine"), {journal: true});
  await host.Live.start("wss://relay.test", key);
  await guest.Live.join("wss://relay.test", key, {host: host.id, salt: "S".repeat(22)});
  await live.until(() => guest.session()?.r && guest.project.id === w.session.project.id, "the guest joined");
  w.shared = {host, guest, seen: tagsOf(guest.project), undone: new Set()};
}
// This person's last edit in the session: the object it placed or moved, as it is now, and what was there before.
const lastEdit = (w, id, was = null) => { if (inSession(w)) Object.assign(w.shared, {last: id, was, made: placed(w.session.project, id)}); };
const delivered = async () => { for (let i = 0; i < 3; i++) await live.tick(); };
// What the sessions of all runs did, so that a run without a live session cannot pass for one with it.
const seen = {"live sessions ended": 0, "guest edits in the folder": 0, "guest edits during a first read": 0, "edits of the other window at the guest": 0, "undone in the session": 0, "documents renamed for a save": 0, "ends of a dimension moved apart": 0, "edits right behind the other window's": 0, "guests on another draft": 0, "moves of what the guest holds": 0,
  "recovered in the window": 0, "recovered as the folder has them": 0, "recovered with files held in memory": 0, "recovered as a copy": 0, "copies saved": 0};
// An object with its document and its definition, as a project has it.
const placed = (p, id) => {
  const doc = p.documents.find(d => d.items.some(i => i.id === id)), item = doc?.items.find(i => i.id === id), alternate = p.variants?.[0]?.parts[id];
  return clone({on: doc?.id ?? null, item: item ?? null, alternate: alternate ?? null, definition: p.library.find(d => d.id === (item?.def ?? alternate?.alternate.def ?? "def-" + id)) ?? null});
};
const shown = p => clone({open: p.revision ?? null, documents: p.documents.map(d => d.id).sort(), library: p.library.map(d => d.id).sort(), uses: uses(p).map(String).sort(), tags: [...tagsOf(p)].sort()});
async function checkShared(w, run, op) {
  if (!w.shared || w.shared.over) return;
  const {host, guest} = w.shared;
  await w.running; // (a guest edit that came at the last worker call)
  if (run.away) return; // (the host can show a part whose definition is away, a guest cannot)
  // (What the folder brought goes to the guest without anything else happening here.)
  if (["deliver", "read"].includes(op) && inSession(w)) await live.until(() => !inSession(w) || isDeepStrictEqual(shown(guest.project), shown(w.session.project)), "the guest shows what the folder brought");
  else host.Live.flush();
  await delivered();
  assert.equal(guest.Live.active(), host.Live.active(), "the session is over for both or for nobody");
  checkDimension(guest.project, "the guest");
  if (inSession(w)) {
    for (const e of [host, guest]) assert.equal(e.session().r.stats().repairs, 0, "a session shares every change as it is made");
    assert.deepEqual(shown(guest.project), shown(w.session.project), "host and guest show the same design");
    const {library, documents} = shown(guest.project), used = new Set([...inUse(guest.project), ...run.disk.used, ...run.kept]);
    assert.deepEqual([...library, ...documents].filter(id => w.shared.undone.has(id) && !used.has(id)), [], "a definition or sheet Undo took away in the session stays only while something uses it");
    if (w.shared.last) {
      assert.ok(host.Live.historyAvailability().undo, "Undo in a session has this person's last edit");
      for (const p of [host.project, guest.project]) assert.deepEqual(placed(p, w.shared.last), w.shared.made, "host and guest have this person's last edit whole");
    }
    const tags = tagsOf(guest.project), other = "tag-" + (w.name === "1" ? 2 : 1) + "-";
    if ([...tags].some(t => t.startsWith(other) && !w.shared.seen.has(t))) seen["edits of the other window at the guest"]++;
    w.shared.seen = tags;
    return;
  }
  w.shared.over = true; seen["live sessions ended"]++;
  assert.ok(guest.unsaved, "the guest's copy is unsaved");
  assert.deepEqual([...w.shared.seen].filter(t => !tagsOf(guest.project).has(t) && !run.withdrawn.has(t)), [], "the guest keeps what it showed");
}
// The bytes of every image and 3D model the open design names can be read, each as its reference says.
async function readable(w) {
  const {session} = w, read = async (method, ownerId, ref) => {
    const got = await session[method]({ownerId, assetRef: ref, modelRef: ref});
    assert.equal(F.sha256(got.bytes ?? got), ref.sha256, "a window reads the file its design names");
  };
  for (const d of session.project.documents) for (const i of d.items) if (i.asset) await read("readAsset", d.id, i.asset);
  for (const d of session.project.library) if (d.footprint?.model3d?.model) await read("readModel", d.id, d.footprint.model3d.model);
}
// The definitions placed here that the folder has by now too, and that this window has not read.
const placedTwice = ({session}) => session.project.library.map(d => d.id).filter(id => session.modified(id) && !session.metrics().loaded.includes(id) && session.getDocumentRef(id));
// The window crashes and is opened again. Its private draft goes back into the window, or into a project of its own.
async function crash(w, storage, run) {
  if (w.shared) run.copies.push(...tagsOf(w.shared.guest.project));
  const {count} = loss, {session} = w, revisions = await heldBy(w), held = new Set([...union(revisions), ...(run.away ? [] : w.hidden)]);
  // (What the other window saved since this one read the folder shows beside the work.)
  const alike = w.saves === storage.saves.n && !session.conflicts.size && !run.away && !placedTwice(w).length;
  // (A settings row not saved yet is given its ID when it is written, and a new member its place among the others. A design not read in full has no files to compare.)
  const files = async s => (await s.designFiles().catch(error => { if (/not read in this window yet|is taken by another document/.test(error.message)) return {files: []}; throw error; })).files.map(f => [f.path, new TextDecoder().decode(f.bytes).replace(/("kind":"\w+Settings?","id":")[^"]+/g, "$1").replace(/("kind":"(?:library|document)",.*"order":")[^"]+/g, "$1")]).sort();
  // (A layout block is read when it is needed, and what was unreadable is read again.)
  const settings = p => ({revisions: [], ...settingsOf(p), layoutBlocks: null, revisionsUnavailable: null}), fields = settings(session.project), design = await files(session);
  const older = new Set((await session.listDrafts()).map(o => o.head.stamp)), {dirty} = session;
  // (A private draft and a separate copy hold every image and 3D model their design names. With one lost they are
  // refused, as on main: the window or its draft stays as it is.)
  const refused = async work => { try { await work(); } catch (error) { if (!lostAsset(run, error)) throw error; return true; } };
  if (await refused(() => session.flushDrafts({required: true}))) return false;
  if (loss.count !== count) return crash(w, storage, run); // (A new worker read the folder meanwhile, and the window can have followed it.)
  const next = await window_(storage, w.name, {away: run.away, lazy: !!run.away});
  next.followed = true;
  Object.assign(next, {run, created: w.created, opened: w.opened});
  const disk = run.disk = await run.readDisk(), work = new Set(disk.tags), ids = entryIds(session.project);
  Object.assign(next, {saves: storage.saves.n, read: disk, hidden: run.away ? w.hidden : new Set()});
  const lost = t => !work.has(t) && !run.withdrawn.has(t) && !run.left.has(t);
  // A revision whose frozen copy needs the absent file is left out, or comes back as the folder has it or as the open
  // draft, and a note names it. In the window none the folder holds, parked or open, is left out, and each keeps the label
  // and notes given here, but for one the other window gave another since.
  const leftOut = back => {
    const named = pattern => next.notes.flatMap(text => [...text.matchAll(pattern)]).flatMap(m => m[1].replaceAll("Rev ", "").split(", "));
    const letters = named(/Recovered without ([^:]+):/g), reverted = named(/Rev (\S+) is the folder's draft again/g), reopened = named(/Rev (\S+) is a draft again/g);
    if (!run.away) return assert.deepEqual([...letters, ...reverted, ...reopened], [], "every revision comes back");
    const ids = letters => new Set([...RV.list(session.project), RV.working(session.project)].filter(r => letters.includes(r?.letter)).map(r => r.id));
    const out = ids(letters), unread = ids([...letters, ...reverted, ...reopened]), rest = union(new Map([...revisions].filter(([id]) => !unread.has(id))));
    for (const t of [...held, ...w.hidden]) if (unread.size && !rest.has(t) && !disk.tags.has(t)) withdraw(run, t, w);
    if (reverted.length) seen["recovered as the folder has them"]++;
    if (!back) return;
    const {project} = next.session, inFolder = new Set([...disk.list, disk.working].map(r => r?.id));
    assert.deepEqual([...out].filter(id => id && inFolder.has(id)), [], "a restore leaves out no revision the folder holds");
    for (const id of out) w.deleted.add(id);
    assert.deepEqual([...ids(reverted)].filter(id => RV.find(project, id)?.status !== "draft"), [], "the folder's draft is a draft again");
    assert.deepEqual([...ids(reopened)].filter(id => project.revision?.id !== id || project.revision.status !== "draft"), [], "the open revision is a draft again");
    const inState = ({list, working}, id) => [...list, working].find(r => r?.id === id), asRead = id => inState(disk, id) && isDeepStrictEqual(inState(disk, id), inState(w.read, id));
    const labels = p => new Map(RV.list(p).map(r => [r.id, [r.letter, r.notes]])), before = labels(session.project), now = labels(project);
    assert.deepEqual([...before].filter(([id]) => !out.has(id) && asRead(id) && !isDeepStrictEqual(now.get(id), before.get(id)) && project.revision?.id !== id), [], "a draft that comes back keeps the label and notes given here");
  };
  for (const offer of await next.session.listDrafts()) {
    if (older.has(offer.head.stamp)) { await next.session.resolveDraft(offer, "discard"); continue; }
    assert.ok(dirty, "only unsaved work is offered");
    // (A window can stay on a draft without an ID when the folder's open one is another.)
    const {revision} = session.project;
    if (alike && (!revision || revision.id) && !WaffleRevisionRecord.locked(next.session.project)) assert.equal(offer.state, "matches", "work on the folder as it still is comes back in the window");
    if (offer.state === "matches") {
      await next.session.resolveDraft(offer, "restore");
      leftOut(true);
      if (alike) assert.deepEqual(settings(next.session.project), fields, "the settings come back");
      if (alike && design.length) assert.deepEqual(await files(next.session), design, "the design comes back");
      assert.deepEqual(orphans(next.session.project).filter(use => !disk.uses.includes(use)), [], "the work comes back with the definitions it uses");
      for (const t of union(await heldBy(next))) work.add(t);
      next.deleted = w.deleted;
      seen["recovered in the window"]++;
      if (next.session.project.revisionAssets) seen["recovered with files held in memory"]++;
      continue;
    }
    if (await refused(() => next.session.resolveDraft(offer, "separate"))) {
      assert.ok((await next.session.listDrafts()).some(o => o.head.stamp === offer.head.stamp), "a draft not recovered yet is still offered");
      return false;
    }
    leftOut();
    const copy = await copied(next, run.away);
    checkLabels("the recovered copy", copy);
    for (const t of copy.tags) work.add(t);
    // A revision only the copy has is work of this window: a release, or a draft that is not as this window read it (one
    // opened here and parked again is written anew, and counts as work). The open design is not in it twice.
    for (const r of copy.list) if (!disk.held.has(r.id) && !ids.has(r.id)) {
      assert.notEqual(r.fromId, session.project.revision?.id, "a copy has the open design twice");
      if (r.status === "draft" && !session.conflicts.size && !w.opened.has(r.fromId)) assert.notEqual(designIn(copy, r.id), designIn(w.read, r.fromId), "a copy has a draft nobody made");
    }
    assert.deepEqual([...held].filter(lost), [], "the copy holds what the folder does not");
    for (const t of held) if (!disk.tags.has(t)) withdraw(run, t, w);
    seen["recovered as a copy"]++;
  }
  assert.deepEqual([...held].filter(lost), [], "the window's work is back");
  run.wins[run.wins.indexOf(w)] = next;
  return true;
}
// Whether a refusal comes from the image or 3D model that is away.
const lostAsset = ({away, disk}, error) => !!away && disk.paths.assets.includes(away.path) && (error.path === away.path || error.message.includes(away.path) || /attachment|original|native model/i.test(error.message));
// A project written to a folder of its own, read back.
const COPY = "Copy.waffle";
const written = (plan, options) => onDisk(WaffleBrowserProject.create(COPY, new Map(plan.map(({path, data, bytes, text}) =>
  [path, bytes ?? (text === undefined ? WaffleBase64.decode(data) : new TextEncoder().encode(text))])), {temporary: false}), options);
// The recovered project saved to a folder (folder-project-ui.js create), from what an autosave keeps of it: plain JSON.
// (Without a sheet another window deleted, or a definition whose file is absent: the note says so.)
async function copied({recovered}, away) {
  const job = WaffleFolderProjectEngine.create();
  await job.run({op: "convert", project: clone(recovered.at(-1)), manifest: COPY});
  return written((await job.run({op: "conversionPlan"})).plan, {partial: true, away, lacks: away?.path});
}
const drafts = p => RV.list(p).filter(r => r.status === "draft");
const entryIds = p => new Set([...RV.list(p).map(r => r.id), ...(p.revision?.id ? [p.revision.id] : [])]);
// (Undo withdraws only what this window made: its own edits, and the drafts and releases its own steps created. One that
// takes away another window's work is a loss the checks report. Its Redo, and the Undo of a removal, bring edits back as its own.)
// In a live session Undo is the session's: this person's edits there. After it, the window's own steps are left alone:
// they would take back what came from the guest since.
const withdraw = (run, tag, w) => run.withdrawn.set(tag, new Set(run.withdrawn.get(tag)).add(w.name));
function step(w, from, to, run, redo) {
  const p = w.session.project, tags = tagsOf(p), ids = entryIds(p), step = from.at(-1), own = t => t.startsWith("tag-" + w.name + "-") || w.removed.has(t), last = !redo && w.shared?.last;
  if (inSession(w)) w.shared.host.Live.undo(redo);
  else if (w.shared || !restore(w, from, to)) return false;
  const now = tagsOf(p), nowIds = entryIds(p);
  for (const t of tags) if (!now.has(t) && own(t)) withdraw(run, t, w);
  if (redo || step?.there === false) for (const t of now) if (!tags.has(t) && run.withdrawn.get(t)?.delete(w.name) && !run.withdrawn.get(t).size) {
    run.withdrawn.delete(t);
    for (const x of run.wins) if (x !== w) x.shared?.seen.delete(t); // (it has to come again)
  }
  for (const id of ids) if (!nowIds.has(id) && w.created.has(id)) w.deleted.add(id);
  if (inSession(w)) {
    assert.deepEqual([...tags].filter(t => !now.has(t) && !own(t)), [], "Undo in a session takes back this person's edits only");
    if (last) assert.deepEqual([now.has(last), placed(p, last).item], [false, w.shared.was], "Undo in a session takes back this person's last edit");
    if (now.size !== tags.size) seen["undone in the session"]++;
    for (const kind of ["def-", "sheet-", "board-"]) {
      for (const t of tags) if (!now.has(t)) w.shared.undone.add(kind + t);
      for (const t of now) if (!tags.has(t)) w.shared.undone.delete(kind + t);
    }
    w.shared.last = null;
  }
  return true;
}

// The window could not keep its draft (a member of it was never read here): it can only save a copy.
const copyOnly = w => w.diagnostics.some(text => /is not read in this window yet/.test(text));
// The person gives a document made or named here another name when one of the other window's has it. False when none has.
function rename(w) {
  const taken = d => w.session.documents().some(x => x.id !== d.id && x.kind === d.kind && x.name.toLowerCase() === d.name.toLowerCase());
  const document = w.session.project.documents.find(d => w.session.getDocumentRef(d.id)?.name !== d.name && taken(d));
  if (!document) return false;
  const object = {rename: {id: document.id, from: document.name, to: freeName(w.session.documents(), document.name + " " + w.name)}};
  edit(w, p => put(p, object), {object});
  w.run.renamed.add(document.id); seen["documents renamed for a save"]++;
  return true;
}
const nameTaken = text => /is taken by another document\. Rename one/.test(text);
// Save a copy has kept its draft without the members this window never read.
const withoutUnread = w => w.messages.some(text => /the kept draft does not include/.test(text));
const unread = w => { const read = new Set(w.session.project.documents.map(d => d.id)); return w.session.documents().filter(d => !read.has(d.id)); };
// A first read. When the other window saved and its change has not reached this one yet, that comes first. False when
// that left a changed file to review, which every read waits for.
async function read(w, start) {
  const {waiting} = w, more = unread(w).length;
  try { await start(); if (more && waiting && !w.waiting) seen["guest edits during a first read"]++; }
  catch (error) {
    if (!/manifest changed/.test(error.message)) throw error;
    await w.session.synchronize([], true);
    w.followed = true;
    if (w.session.conflicts.size || copyOnly(w)) return false;
    await start();
  }
  return true;
}
// (The other window's save can take the document away before it is read.)
const readDocument = (w, id) => read(w, () => w.session.documents().some(d => d.id === id) && w.session.ensureDocument(id, {purpose: "test"}));
const readAll = w => read(w, () => w.session.requireClosure({purpose: "release"}));
// A draft operation reads the whole project first, then the frozen revisions (revisions-ui.js whole).
const whole = async w => await readAll(w) && (await w.session.revisionStore(), true);
// The files of the open design, planned again when a guest's edit came meanwhile (revisions-ui.js draftFiles).
async function designFiles(w) {
  const {waiting} = w, files = await w.session.designFiles();
  return w.waiting === waiting ? files : w.session.designFiles();
}

// What a person can take hold of in the open design: the objects the edits placed.
const objects = w => WaffleRevisionRecord.locked(w.session.project) ? [] : w.session.project.documents.flatMap(d => d.items).filter(i => String(i.id).startsWith("tag-"));
const mainBoard = w => w.session.project.documents.find(d => d.kind === "pcb");
const outlines = w => WaffleRevisionRecord.locked(w.session.project) ? [] : w.session.project.documents.filter(d => d.outline && madeDocument(d.id));
// The operations. Each takes the window, the RNG pick (a number in [0,1)) and the run's counter; returns a label.
const OPS = {
  async edit(w, pick, run, what) {
    // (Half of those in a session come right behind what the other window saved, before the session has sent it.)
    if (pick < 0.5 && inSession(w)) {
      const tags = tagsOf(w.session.project).size;
      await w.session.synchronize([], true);
      w.followed = true;
      if (inSession(w) && tagsOf(w.session.project).size > tags) seen["edits right behind the other window's"]++;
    }
    if (WaffleRevisionRecord.locked(w.session.project)) return null; // a released design is read-only (the editor refuses the edit)
    const id = "tag-" + w.name + "-" + (++run.tags), open = RV.working(w.session.project);
    if (open?.id && open.status === "draft") run.origin.set(id, {id: open.id, letter: open.letter, at: run.step});
    const object = newObject(w.session.project, id, {...run, documents: w.session.documents()}, what);
    if (what === "paste" && object.item.src && !w.shared) {
      const data = object.item.src.split(",")[1], bytes = WaffleBase64.decode(data);
      const asset = {sha256: F.sha256(bytes), mediaType: "image/png", byteLength: bytes.length};
      w.session.stageAttachment(run.storage.host.stage({ownerId: object.on, assetRef: asset, data}));
      delete object.item.src; object.item.asset = asset;
    }
    edit(w, p => {
      put(p, object);
      // (In a session another part of a definition comes with a change of that definition.)
      if (inSession(w) && object.item?.def && !object.definition) p.library.find(d => d.id === object.item.def).description = id;
    }, {object});
    lastEdit(w, id);
    return "edit " + id;
  },
  async move(w, pick, run) {
    const ids = [...objects(w), ...outlines(w)].map(i => i.id), at = pick * ids.length, id = ids[Math.floor(at)];
    if (!id) return null;
    const object = {move: id}, make = () => edit(w, p => put(p, object), {object});
    // In a session the guest holds half of them: such a move, right behind another edit, is taken back and the edit stays.
    if (at % 1 >= 0.5 || !inSession(w) || !tagsOf(w.shared.guest.project).has(id)) { make(); return "move " + id; }
    const {host, guest} = w.shared, hold = lock => { for (const p of host.session().peers.values()) Object.assign(p, {lock, lockAt: Date.now()}); };
    host.Live.flush(); await delivered(); // (the guest has what came from the folder)
    await OPS.edit(w, 1, run);
    const {last, was, made} = w.shared;
    make();
    hold([id]);
    host.Live.flush();
    hold([]);
    Object.assign(w.shared, {last, was, made});
    const where = p => { const {x, y, points} = placed(p, id).item; return {x, y, points}; };
    assert.deepEqual(where(w.session.project), where(guest.project), "what a guest holds stays where it is shared");
    await delivered(); // (what the folder changed in it goes to the guest)
    assert.deepEqual(placed(w.session.project, id).item, placed(guest.project, id).item, "what a guest holds stays as it is shared");
    seen["moves of what the guest holds"]++;
    return "edit " + last + " and move " + id + ", which the guest holds";
  },
  // One end of a dimension moves. In a session the guest moves the other end before it hears of it.
  async moveEnd(w, pick) {
    const p = w.session.project, at = +(pick * 2 % 1 < 0.5);
    if (WaffleRevisionRecord.locked(p) || !placed(p, ENDS[at]).item) return null;
    if (inSession(w)) await delivered();
    const object = {move: ENDS[at]}, was = placed(p, ENDS[at]).item;
    edit(w, p => put(p, object), {object});
    lastEdit(w, ENDS[at], was);
    if (inSession(w) && placed(w.shared.guest.project, ENDS[1 - at]).item) {
      w.shared.guest.edit(p => put(p, {move: ENDS[1 - at]}));
      w.shared.host.Live.flush(); await delivered();
      seen["ends of a dimension moved apart"]++;
    }
    return "move " + ENDS[at];
  },
  // Outside a session, whose Undo takes back only what this person placed.
  async remove(w, pick, run) {
    const items = inSession(w) ? [] : objects(w), {item, on} = placed(w.session.project, items[Math.floor(pick * items.length)]?.id);
    if (!item) return null;
    const object = {on, item};
    withdraw(run, item.id, w); w.removed.add(item.id);
    run.kept.add(on); // (a sheet changed here stays, also when the other window takes it out)
    edit(w, p => put(p, object, false), {object, there: false});
    return "delete " + item.id;
  },
  // A definition nothing shown here uses is deleted (library-panel.js remove). The window may not have read a document
  // that uses it.
  async unused(w) {
    const p = w.session.project, used = new Set([...uses(p).map(([, def]) => def), ...p.library.map(d => d.mirrorOf)]);
    const definition = clone(p.library.findLast(d => isMade(d) && !used.has(d.id)));
    if (!definition || WaffleRevisionRecord.locked(p)) return null;
    edit(w, p => put(p, {definition}, false), {object: {definition}, there: false});
    return "delete the unused " + definition.id;
  },
  async note(w, pick, run) {
    const r = RV.working(w.session.project);
    if (!r || r.status !== "draft") return null;
    const text = "note " + w.name + (++run.notes);
    edit(w, p => RV.setNotes(p, text), {fields: true});
    return "note";
  },
  // Work that waits on the person, held on the design open now. A draft with an ID can lose unsaved edits to a kept copy
  // and stay that draft; a design without one is told by what it holds.
  async hold(w) {
    const p = w.session.project, s = w.host ??= WaffleProjectSession.create(p, p.documents[0].id);
    const host = {activeProjectId: () => s.id, session: () => s, project: () => p};
    w.held = {current: WaffleProjectSession.holdDraft(host), captured: WaffleProjectSession.capture(host), tags: p.revision?.id ? new Set() : tagsOf(p)};
    return "hold";
  },
  // Waffle 0.8 releases and starts the next draft without giving the working record an ID.
  async olderRelease(w) {
    const r = RV.working(w.session.project);
    if (r?.status !== "draft" || r.id) return null;
    const files = await designFiles(w);
    try { edit(w, p => { RV.freeze(p, {files, checks: []}); delete p.revision.id; }, {seal: true}); } catch (e) { if (e.quiet) return null; throw e; }
    return "release " + r.letter + " without an ID";
  },
  async olderNext(w) {
    const r = RV.working(w.session.project);
    if (!r || r.status === "draft" || r.id) return null;
    edit(w, p => { RV.newFrom(p, null); delete p.revision.id; }, {seal: true});
    return "next draft without an ID";
  },
  async save(w) { return await save(w) ? "save" : null; },
  async saveBoard(w) {
    return (await save(w, {documentId: mainBoard(w).id})).saved ? "save the board" : null;
  },
  async copy(w, pick, run) {
    let copy;
    try { copy = await w.session.copyTo(COPY); }
    catch (error) { if (/changed on disk|changed while preparing the copy/.test(error.message) || run.away?.lost && /native file/.test(error.message) || w.session.conflicts.size) return null; throw error; }
    if (withoutUnread(w)) return "copy without what was never read";
    const {tags, saved} = await written(copy.plan, {lacks: run.away?.path}), held = union(await heldBy(w)), board = mainBoard(w);
    if (!run.away) checkDimension({documents: saved}, "the copy");
    // (The board as this window read it can be copied alone as well.)
    if (!run.away && !w.session.modified(board.id)) {
      const {path} = w.session.getDocumentRef(board.id), {data, bytes = WaffleBase64.decode(data)} = copy.plan.find(file => file.path === path);
      run.storage.standalone = {id: board.id, path};
      try { assert.deepEqual(Buffer.from(await w.session.copyStandalone()), Buffer.from(bytes), "the board copied alone is that of the copy"); }
      finally { delete run.storage.standalone; }
    }
    assert.deepEqual([...held].filter(t => !tags.has(t)), [], "a copy has what the window holds");
    if (!unread(w).length) assert.deepEqual([...tags].filter(t => !held.has(t)), [], "a copy has nothing else");
    seen["copies saved"]++;
    return "copy";
  },
  async crash(w, pick, run) {
    if (inSession(w) || run.disk.paths.documents.includes(run.away?.path) || copyOnly(w)) return null;
    return await crash(w, run.storage, run) ? "crash" : null;
  },
  // A file of the folder, a document, a definition, a pack of its revisions, an image or a 3D model, is absent, or cut
  // short, until it comes back (a Git checkout, a synced folder).
  async lose(w, pick, run) {
    if (run.away) return null;
    const {documents, library, revisions, assets} = run.disk.paths, paths = pick < 0.5 ? documents : library.concat(revisions, assets), path = paths[Math.floor(pick * 2 % 1 * paths.length)], now = path && run.file(path);
    if (!now) return null;
    run.away = {path, bytes: now.bytes, lost: run.file(path, pick * 100 % 1 < 0.5 ? null : now.bytes.subarray(0, now.bytes.length - 40))};
    return (run.away.lost ? "damage " : "lose ") + path;
  },
  async giveBack(w, pick, run) {
    const {away} = run;
    if (!away) return null;
    giveBack(run); run.away = null;
    for (const x of [...run.wins]) {
      await x.session.synchronize([away.path]);
      if (!x.session.conflicts.size) await read(x, () => x.session.requireClosure({purpose: "release", only: x.session.project.documents.map(d => d.id).filter(x.session.getDocumentRef)}));
      x.followed = true;
      await x.session.revisionStore();
      assert.deepEqual(RV.unavailable(x.session.project), [], "a revision is available again once its file is back and read");
    }
    return "the file is back";
  },
  // Don't Save on the board, once its changed file is reviewed.
  async discard(w, pick, run) {
    await OPS.review(w);
    const {session} = w, board = mainBoard(w);
    if (inSession(w) || WaffleRevisionRecord.locked(session.project) || !session.modified(board.id)) return null;
    const before = tagsOf(session.project);
    if (!await session.discardDocument(board.id, owner => { edit(w, () => WaffleFolderProject.update(board, clone(owner)), {seal: true}); return true; })) return null;
    const now = tagsOf(session.project);
    for (const t of before) if (!now.has(t)) withdraw(run, t, w);
    return "delete the unsaved edits of the board";
  },
  // The changed files are reviewed, and the person goes on before the save.
  async review(w) { await OPS.deliver(w); await review(w); return "review"; },
  // (A window with two documents of one name keeps its draft until the person has renamed one and saves.)
  async deliver(w) {
    await w.session.synchronize([], true);
    if (nameTaken(w.diagnostics.at(-1))) rename(w);
    await w.session.revisionStore();
    return "deliver";
  },
  // The rest of the project, or the next document of it, is read for the first time in this window.
  async read(w, pick) {
    const [next] = unread(w);
    if (!next || !await (pick < 0.5 ? readDocument(w, next.id) : readAll(w))) return null;
    assert.ok(!unread(w).some(d => d.id === next.id), "a document read stays in the window");
    return "read";
  },
  async newDraft(w) {
    if (!RV.working(w.session.project)) { edit(w, p => RV.start(p, {}), {fields: true}); return "start"; }
    const files = await designFiles(w);
    try { edit(w, p => RV.newFrom(p, null, {files})); } catch (e) { if (e.quiet) return null; throw e; }
    return "new draft";
  },
  async open(w, pick) {
    const list = drafts(w.session.project);
    if (!list.length) return null;
    const target = list[Math.floor(pick * list.length)], files = await designFiles(w);
    try { edit(w, p => RV.switchTo(p, target.id, {files})); } catch (e) { if (e.quiet) return null; throw e; }
    w.opened.add(target.id);
    return "open " + target.letter;
  },
  async startFrom(w, pick) {
    const list = RV.list(w.session.project).filter(r => !RV.unavailable(w.session.project).some(x => x.id === r.id));
    if (!list.length) return null;
    const target = list[Math.floor(pick * list.length)], files = await designFiles(w);
    try { edit(w, p => RV.newFrom(p, target.id, {files})); } catch (e) { if (e.quiet) return null; throw e; }
    return "start from " + target.letter;
  },
  async release(w) {
    const r = RV.working(w.session.project);
    if (!r || r.status !== "draft") return null;
    const files = await designFiles(w);
    try { edit(w, p => RV.freeze(p, {files, checks: []}), {seal: true}); } catch (e) { if (e.quiet) return null; throw e; }
    return "release " + r.letter;
  },
  async delete(w, pick, run) {
    const list = drafts(w.session.project);
    if (!list.length) return null;
    const target = list[Math.floor(pick * list.length)];
    // (What a deleted draft held may leave the folder with it, once the delete is saved.)
    let held;
    try { held = tagsOf(RV.designOf(w.session.project, target.id)); } catch { held = run.disk.held.get(target.id) || []; /* (unavailable: what the folder has in it) */ }
    for (const t of held) withdraw(run, t, w);
    edit(w, p => RV.remove(p, target.id), {fields: true});
    w.deleted.add(target.id);
    return "delete " + target.letter;
  },
  async relabel(w, pick) {
    const parked = drafts(w.session.project), r = pick * 8 % 1 < 0.5 && parked[Math.floor(pick * 16 % 1 * parked.length)] || RV.working(w.session.project);
    if (!r || r.status !== "draft" || inSession(w)) return null; // (a live session refuses a new label: revisions-ui.js)
    const letter = "ABCDEFGH"[Math.floor(pick * 8)];
    try { edit(w, p => RV.relabel(p, parked.includes(r) ? r.id : "working", letter), {fields: true}); } catch (e) { if (e.quiet) return null; throw e; }
    return "relabel " + r.letter + "→" + letter;
  },
  async obsolete(w, pick) {
    const list = RV.list(w.session.project).filter(r => r.status !== "draft");
    if (!list.length) return null;
    const target = list[Math.floor(pick * list.length)];
    edit(w, p => RV.setStatus(p, target.id, target.status === "released" ? "obsolete" : "released"), {fields: true});
    return "Rev " + target.letter + " is " + target.status;
  },
  async share(w) { if (w.shared) return null; await share(w); return "share"; },
  async guestEdit(w, pick, run, what) {
    if (!inSession(w) || !w.shared.guest.Live.active()) return null;
    // Half of them come while a folder operation of the hosting window is under way.
    if (pick < 0.5 && !w.waiting) { w.waiting = {calls: Math.floor(pick * 16), run: () => OPS.guestEdit(w, 1, run, what)}; return "a guest edit waits"; }
    const {guest} = w.shared, open = guest.project.revision;
    if (WaffleRevisionRecord.locked(guest.project)) return null;
    const id = "tag-G" + w.name + "-" + (++run.tags);
    if (open?.id) run.origin.set(id, {id: open.id, letter: open.letter, at: run.step});
    // (A guest and its host do not make two sheets of one name at the same moment here: the session has no rule for that.)
    const documents = [...guest.project.documents, ...w.session.documents()];
    // (Right after the host placed a part or something on a sheet, the guest places another of its definition or on its sheet.)
    const {item, on} = placed(guest.project, w.shared.last), object = newObject(guest.project, id, {...run, documents}, what ?? (item?.def ? "part" : on?.startsWith("sheet-") ? "sheet" : undefined));
    guest.edit(p => put(p, object));
    if (object.item) { w.shared.seen.add(id); run.guests.add(id); }
    else w.shared.last = null; // (the variants are one value: the last change of them stays)
    await delivered();
    return "guest edit " + id;
  },
  // A guest's own window goes on to another draft and is alone with it; a guest on an older Waffle sends its draft
  // to the others instead.
  async guestDraft(w, pick) {
    if (!inSession(w)) return null;
    const {host, guest} = w.shared, session = guest.session(), open = clone(w.session.project.revision ?? null);
    const other = {id: "0190a000-0000-7000-8000-000000000001", letter: "Z", status: "draft"};
    if (pick < 0.5) session.t.send("ops", session.r.commit({...clone(guest.project), revision: other}));
    else guest.edit(p => { p.revision = other; });
    host.Live.flush();
    await delivered();
    assert.deepEqual(clone(w.session.project.revision ?? null), open, "a guest does not change the open draft");
    if (pick >= 0.5) assert.ok(!guest.Live.active() && host.Live.active(), "the guest leaves, the others stay in the session");
    if (!guest.Live.active()) host.Live.leave();
    if (!inSession(w)) seen["guests on another draft"]++;
    return "the guest goes on to another draft";
  },
  // (Undo and Redo withdraw edits and drafts: what they take away may leave the folder too, once this window saves.)
  async undo(w, pick, run) { return step(w, w.undo, w.redo, run, false) ? "undo" : null; },
  async redo(w, pick, run) { return step(w, w.redo, w.undo, run, true) ? "redo" : null; },
};
// The edits by name, for the sequences that need one.
for (const what of ["track", "image", "paste", "sheetSymbol", "part", "newPart", "definition", "standardPart", "mirroredPart", "alternate", "sheet", "board"]) OPS[what] = (w, pick, run) => OPS.edit(w, pick, run, what);
OPS.guestPart = (w, pick, run) => OPS.guestEdit(w, pick, run, "part");
OPS.guestAlternate = (w, pick, run) => OPS.guestEdit(w, pick, run, "alternate");
// Puts the bytes back, unless a save has written the file since. Returns whether it did.
function giveBack({away: {path, bytes, lost}, file}) {
  if (file(path)?.sha256 !== lost?.sha256) return false;
  file(path, bytes);
  return true;
}
const WEIGHTS = [["edit", 6], ["paste", 1], ["save", 4], ["saveBoard", 1], ["copy", 1], ["crash", 2], ["lose", 1], ["deliver", 4], ["read", 2], ["newDraft", 2], ["open", 2], ["startFrom", 1], ["release", 1], ["delete", 1], ["relabel", 1], ["note", 1], ["unused", 2], ["undo", 2], ["redo", 1], ["move", 2], ["moveEnd", 2], ["remove", 1], ["review", 1], ["discard", 1], ["hold", 2], ["obsolete", 1], ["share", 2], ["guestEdit", 5], ["guestDraft", 1]];
const OLDER = [["olderRelease", 2], ["olderNext", 3]];
const FOLDERS = {open: undefined, none: undefined, older: {revision: {letter: "A", status: "draft"}}};

// Answers every changed file.
async function review(w) {
  const settings = w.session.project.id, seen = new Set(), same = new Set();
  // Accepting the manifest can reveal document conflicts. Follow the same
  // prompt queue as the editor, checking each version only once.
  while (w.session.conflicts.size) {
    const pending = w.session.conflicts;
    const prompt = pending.get(settings) || pending.values().next().value, id = prompt.id;
    assert.ok(!seen.has(prompt), "the same conflict kept prompting");
    const {waiting} = w;
    // (A definition offers no merge, and neither does a sheet taken out here. An edit changes a definition only while it
    // places a part of it, so the folder's will do.)
    const choice = id === settings || same.has(id) ? "keep" : w.session.project.documents.some(d => d.id === id) ? "merge" : "disk";
    try { await w.session.resolveConflict(id, choice); }
    catch (error) {
      // A new save replaces the prompt or parks these edits on another
      // draft. Only a decision about the prompt we saw may be retried, or one a guest's edit came into.
      if (/changed during review/.test(error.message) && (w.session.conflicts.get(id) !== prompt || w.waiting !== waiting)) continue;
      if (/settings conflict first/.test(error.message) && w.session.conflicts.has(settings)) continue;
      if (!/Choose which version to keep/.test(error.message)) throw error;
      same.add(id); continue;
    }
    seen.add(prompt);
  }
}
// A save as the user makes one: a changed file is reviewed and merged (the edits are uniquely named tracks, so a merge
// keeps both), then saved again. Any other refusal is a failure of the test.
async function save(w, what = {all: true}) {
  let refused;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await w.session.save(what);
      if (r?.saved === false && !r.needsSaveAll) throw Error("save refused: " + JSON.stringify(r));
      return r;
    } catch (error) {
      refused = error.message;
      if (nameTaken(refused) && rename(w)) { attempt--; continue; }
      // The other window saved first and its change has not reached this one yet: the host's change event would
      // bring it, as here, and the changed file is then reviewed.
      if (/changed before Save|changed on disk|This window reads it now/.test(error.message)) await OPS.deliver(w);
      if (/changed before Save|This window reads it now/.test(error.message) && !w.session.conflicts.size) continue;
      if (!/changed file|changed on disk|changed before Save|This window reads it now|Resolve/.test(error.message) || !w.session.conflicts.size) throw Object.assign(Error("save failed: " + error.message), {path: error.path});
      await review(w);
    }
  }
  throw Error("save failed after reviewing the changed files: " + refused);
}

// What a window holds: its open design and every entry's design, by tag.
async function heldBy(w) {
  while (loss.count && w.session.pendingSync) await new Promise(resolve => setImmediate(resolve)); // (A new worker reads the folder.)
  const p = w.session.project, out = new Map([["working", tagsOf(p)]]), whole = RV.backedRevisions(p.revisionStore), away = () => new Set(RV.unavailable(p).map(x => x.id)), before = away();
  assert.deepEqual(RV.unavailable(p).filter(x => !/an asset it names/.test(x.reason) && RV.list(p).some(r => r.id === x.id && whole(r))), [], "a revision whose content is here is available");
  const had = p.revisionStore && RV.list(p).filter(r => !before.has(r.id));
  await w.session.revisionStore();
  if (had) assert.deepEqual(had.filter(r => away().has(r.id)).map(r => r.letter), [], "a second read takes no revision away");
  // (One that only lacks an image or a 3D model still holds its edits.)
  const read = RV.backedRevisions(p.revisionStore), all = {...p, revisionsUnavailable: undefined};
  for (const r of RV.list(p)) {
    if (!read(r)) continue;
    const design = RV.designOf(all, r.id);
    out.set(r.id, tagsOf(design));
    checkDimension({documents: design.documents}, "Rev " + r.letter);
    assert.deepEqual(orphans(design), [], "Rev " + r.letter + " holds every definition its parts use");
    if (!w.partial) assert.deepEqual(unshown(design), [], "Rev " + r.letter + " holds every sheet a symbol shows");
    if (r.status !== "draft") for (const status of ["released", "obsolete"]) RV.readSnapshot(p.revisionStore, r.root, p.id, {...r, status});
  }
  return out;
}
// The edits in the files of the folder's open design that a window has not read yet.
const notRead = (w, disk) => tagsOf({documents: disk.design.filter(d => unread(w).some(x => x.id === d.id))});
// The edits in the revisions (the folder's, and the window's own as it held them) that a window cannot read since their
// file was away.
const unreadable = (w, ...held) => new Set(RV.unavailable(w.session.project).flatMap(r => held.flatMap(x => [...x.get(r.id) || []])));
const union = held => new Set([...held.values()].flatMap(s => [...s]));
// The documents that nothing here takes away: all but those that came with an edit.
const lasting = p => Array.from(p.documents, d => d.id).filter(id => !madeDocument(id));
// The folder as saved, read by a third session.
// lacks: a file that a copy lacks as the folder does.
async function onDisk(storage, {partial, away, lacks} = {}) {
  const w = Object.assign(await window_(storage, "disk", {away}), {partial}), p = w.session.project;
  assert.deepEqual(RV.unavailable(p).filter(x => !lacks || !x.reason.includes(lacks.slice(0, 19))), [], "the folder holds every file its revisions name");
  // (While a file is away, a definition no document shown needs is listed and not read.)
  const excused = use => { const def = use.split(" uses ")[1]; return away && (w.session.getDocumentRef(def) || def === path.basename(away.path, ".wlib")); };
  assert.deepEqual(orphans(p).filter(use => !excused(use)), [], "the folder holds every definition it uses");
  if (!partial) assert.deepEqual(unshown(p), [], "the folder holds every sheet a symbol shows");
  await readable(w);
  const held = await heldBy(w), paths = key => p[key].map(d => w.session.getDocumentRef(d.id).path);
  const images = new Set(WaffleFormat2Model.revisionAssetPaths(RV.list(p))), revisions = w.session.metrics().reads.filter(r => r.purpose === "revisions" && r.path.startsWith("assets/") && !images.has(r.path)).map(r => r.path);
  const named = [...p.documents.flatMap(d => d.items.map(i => i.asset)), ...p.library.map(d => d.footprint?.model3d?.model)].filter(Boolean);
  const assets = WaffleFormat2Model.revisionAssetPaths([...RV.list(p), {assets: named}]);
  const saved = (await Promise.all(p.documents.map(({id}) => w.engine.run({op: "savedOwner", id})))).filter(Boolean).map(({owner}) => owner);
  const state = {saved, paths: {documents: paths("documents"), library: paths("library"), revisions, assets}, whole: mirrored(p, true), cut: mirrored(p, false), used: inUse(p), uses: orphans(p, []), library: p.library.map(d => d.id), design: p.documents, documents: lasting(p).sort(), working: p.revision ? {id: p.revision.id, letter: p.revision.letter, status: p.revision.status, notes: p.revision.notes} : null,
    list: RV.list(p).map(({id, letter, status, notes, fromId}) => ({id, letter, status, notes, fromId})), tags: union(held), held};
  // (Not closed: closing a session closes the folder for every session on it, as a host's last window does.)
  return state;
}
// One revision in the folder: its edits and its notes.
function designIn({held, working, list}, id) {
  const open = working?.id === id, r = open ? working : list.find(r => r.id === id);
  return r && JSON.stringify([[...held.get(open ? "working" : id)].sort(), r.notes]);
}
function checkLabels(where, state) {
  // (A released working revision is its own entry in the list.)
  const {working} = state, own = r => working.id ? r.id === working.id : working.status !== "draft" && r.letter === working.letter;
  const open = working && !state.list.some(own) ? [working] : [];
  const ids = state.list.map(r => r.id).concat(open.map(r => r.id));
  assert.equal(new Set(ids).size, ids.length, where + ": no two entries share an id " + JSON.stringify(state.list));
  const labels = state.list.map(r => r.letter.toUpperCase()).concat(open.map(r => r.letter.toUpperCase()));
  assert.equal(new Set(labels).size, labels.length, where + ": no two live entries share a label " + JSON.stringify(labels));
}
const stateOf = (p, held) => ({working: p.revision ? {id: p.revision.id, letter: p.revision.letter, status: p.revision.status} : null,
  list: RV.list(p).map(r => ({id: r.id, letter: r.letter, status: r.status})), tags: union(held)});

// One run: the ops [{win, op, pick}] in order; throws with the step it failed at.
// A draft operation waits while a changed file waits for review here (revisions-ui.js reviewPending), and reads the
// whole project first.
const ended = {copyOnly: 0};
const DRAFT_OPS = new Set(["newDraft", "open", "startFrom", "release", "olderRelease"]);
async function run(ops, {log = false, after, from = "open"} = {}) {
  Object.assign(loss, {random: rng(loss.seed ?? 1), rest: 0});
  const storage = await folder(FOLDERS[from], {behind: true}), counter = {storage, copies: [], files: true, tags: 0, notes: 0, withdrawn: new Map(), left: new Set(), guests: new Set(), kept: new Set(), renamed: new Set(), origin: new Map(), parents: new Map(), created: new Map(), step: 0};
  const wins = counter.wins = [await window_(storage, "1", {lazy: true}), await window_(storage, "2", {lazy: true})];
  // A file of the folder as another program reads and writes it: file(path) reads, file(path, bytes) writes or, with null, removes it.
  counter.file = (path, bytes) => {
    const {files: host, grant, manifest} = storage, {lease} = host.folderReadLease({grant}), [now] = host.folderRead({grant, lease, paths: [path]}).files;
    host.folderRelease({grant, lease});
    if (bytes === undefined) return now;
    if (now || bytes) host.folderCommit({grant, manifest, plan: [{path, expected: now?.sha256 ?? null, ...(bytes ? {data: Buffer.from(bytes).toString("base64")} : {remove: true})}]});
    return bytes ? counter.file(path) : undefined;
  };
  // (Read with the absent file back in its place: that is the project the folder holds.)
  const readDisk = counter.readDisk = async () => {
    const {away} = counter, back = away && giveBack(counter);
    try { return await onDisk(storage); }
    finally { if (back) counter.file(away.path, away.lost?.bytes ?? null); }
  };
  let disk = counter.disk = await readDisk();
  for (const w of wins) Object.assign(w, {run: counter, saves: 0, read: disk});
  const done = [];
  try {
    for (const [n, step] of ops.entries()) {
      counter.step = n + 1;
      observe(wins, counter);
      let w = wins[step.win];
      const heldBefore = await heldBy(w), before = union(heldBefore), diskBefore = disk, idsBefore = entryIds(w.session.project), current = w.saves === storage.saves.n;
      const madeHere = Array.from(w.session.project.documents, d => [d.id, d.name]).filter(([id]) => !w.session.getDocumentRef(id));
      const openBefore = clone(w.session.project.revision ?? null), documents = lasting(w.session.project), complete = [...disk.whole, ...mirrored(w.session.project, true)];
      w.followed = ["deliver", "save", "saveBoard", "copy", "review", "giveBack"].includes(step.op); // (a save reads the folder first when the other window saved)
      let label;
      const make = async () => DRAFT_OPS.has(step.op) && (w.session.conflicts.size || !await whole(w)) ? null : await OPS[step.op](w, step.pick, counter);
      // (A crash too: private drafts are refused while two documents have one name, a known limit, as on main.)
      try { label = await make().catch(async error => { if (!nameTaken(error.message)) throw error; rename(w); await OPS.deliver(w); return make(); }); }
      catch (error) {
        // What needs the absent file can refuse until it is back, but not a crash's recovery, nor a save that writes a
        // definition placed again. (What needs an absent pack names the revision.)
        const {away} = counter, said = error.message + (counter.disk.paths.revisions.includes(away?.path) ? w.diagnostics.at(-1) : "");
        if (!away || step.op === "crash" || !(error.path === away.path || said.includes(path.basename(away.path, ".wlib")) || w.session.conflicts.size || /missing a chunk/.test(said) || lostAsset(counter, error))) throw error;
        if (step.op.startsWith("save") && /missing from the project folder/.test(error.message)) assert.ok(!placedTwice(w).some(id => w.session.getDocumentRef(id).path === away.path), "window " + w.name + " writes the definition placed in it: " + error.message);
        label = step.op + " refused: " + error.message;
        w.followed = true;
        do await new Promise(resolve => setImmediate(resolve)); while (w.session.pendingSync); // (a refused save reads the folder)
      }
      // (A session holds an edit back for a moment, so a peer's can come first.)
      if (step.pick < 0.5) for (const x of wins) await checkShared(x, counter, step.op);
      if (label == null) continue;
      w = wins[step.win];
      if (current || w.followed && !/^(save|giveBack)/.test(step.op)) w.saves = storage.saves.n;
      if (step.pick < 0.5 && !counter.away) await readable(w);
      done.push(w.name + ": " + label);
      if (log) console.log("  " + done.at(-1));
      if (withoutUnread(w)) { ended.copyOnly++; return; }
      if (!["deliver", "read", "save", "saveBoard", "copy", "review", "undo", "redo"].includes(step.op)) for (const id of entryIds(w.session.project)) if (!idsBefore.has(id)) w.created.add(id);
      if (process.env.DEBUG) for (const x of wins) for (const r of RV.list(x.session.project)) { try { console.log("      w" + x.name + " " + r.letter + ": " + [...tagsOf(RV.designOf(x.session.project, r.id))].join(",")); } catch (e) { console.log("      w" + x.name + " " + r.letter + " ERR " + e.message); } }
      if (process.env.DEBUG) for (const x of wins) { const p = x.session.project; console.log("    w" + x.name, JSON.stringify(p.revision ?? null), RV.list(p).map(r => r.letter + ":" + r.status).join(","), [...tagsOf(p)].join(","), "dirty:" + x.session.dirty, "msg:", (x.messages.at(-1) || "").slice(0, 160)); }
      const after = union(await heldBy(w)), now = new Set([...w.session.project.documents, ...(step.op === "crash" ? unread(w) : [])].map(d => d.id));
      assert.deepEqual(documents.filter(id => !now.has(id)), [], "window " + w.name + " lost a document on " + label);
      while (w.session.pendingSync) await new Promise(resolve => setImmediate(resolve)); // (a guest's sheet can meet one the guest does not see yet)
      if (loss.count) await w.session.revisionStore(); // (What a new worker read can have been the project file, and the revisions are read again when needed.)
      if (!["undo", "redo"].includes(step.op)) {
        const p = w.session.project, designs = [p, ...RV.list(p).filter(r => !RV.unavailable(p).some(x => x.id === r.id)).map(r => RV.designOf(p, r.id))];
        const names = new Map(designs.flatMap(p => p.documents.map(d => [d.id, d.name])).reverse());
        assert.deepEqual(madeHere.filter(([id, name]) => names.has(id) && names.get(id) !== name && !counter.renamed.has(id)).map(([id, name]) => name + " is " + names.get(id)), [], "a document made here keeps its name");
      }
      // A window keeps its work: only Undo, Redo, a delete, and a delete saved in the other window remove a design edit.
      if (!["undo", "redo"].includes(step.op) && !label.startsWith("delete")) {
        const lost = [...before].filter(t => !after.has(t));
        if (w.followed) {
          const allowed = new Set([...diskBefore.held].filter(([id]) => wins.some(x => x.deleted.has(id))).flatMap(([, s]) => [...s]));
          const hidden = unreadable(w, diskBefore.held, heldBefore), away = new Set([...notRead(w, diskBefore), ...hidden]), real = lost.filter(t => !allowed.has(t) && !away.has(t) && !counter.withdrawn.has(t) && !counter.left.has(t));
          assert.deepEqual(real, [], "window " + w.name + " lost design edits when it read the folder");
          for (const t of hidden) w.hidden.add(t); // (they have to come back with the file)
        } else assert.deepEqual(lost, [], "window " + w.name + " lost design edits on " + label);
      }
      for (const {name, held} of wins) if (held) {
        const now = tagsOf(wins[name - 1].session.project), current = !!held.current();
        assert.equal(held.captured(), current, "an editor and a result held on one design agree");
        if (!current) continue;
        assert.deepEqual([...held.tags].filter(t => !now.has(t) && !counter.withdrawn.has(t) && !counter.left.has(t)), [], "window " + name + " holds work on a design that is no longer open");
        // (An edit that left once tells the design no longer: the window has not read it again.)
        for (const t of held.tags) if (!now.has(t)) held.tags.delete(t);
      }
      for (const x of wins) checkDimension(x.session.project, "window " + x.name);
      const open = w.session.project.revision;
      if (WaffleRevisionRecord.locked(w.session.project)) assert.equal(RV.workingCopies(w.session.project).length, 1, "a released design has its frozen copy");
      if (step.op === "deliver" && openBefore && !openBefore.id && !open?.id && (open?.letter !== openBefore.letter || open?.status !== openBefore.status))
        assert.deepEqual([open?.letter, open?.status, [...tagsOf(w.session.project)].sort()], [disk.working?.letter, disk.working?.status, [...disk.held.get("working")].filter(t => !notRead(w, disk).has(t)).sort()],
          "window " + w.name + " shows a revision without an ID as the folder has it");
      checkLabels("window " + w.name, stateOf(w.session.project, await heldBy(w)));
      // A window whose list differs from the one it last saw saved has something to save.
      for (const x of wins) {
        const saved = new Set(x.session.savedRevisions().map(r => r.id)), extra = RV.list(x.session.project).filter(r => !saved.has(r.id));
        assert.ok(!extra.length || x.session.dirty, "window " + x.name + " holds unsaved revisions (" + extra.map(r => r.letter).join(", ") + ") and says it has nothing to save");
      }
      if (["save", "saveBoard"].includes(step.op)) {
        disk = counter.disk = await readDisk();
        if (!counter.away) checkDimension({documents: disk.saved}, "the folder"); // (a board whose file is missing is not written)
        if (disk.working?.id === diskBefore.working?.id && disk.working?.letter === diskBefore.working?.letter) assert.deepEqual(diskBefore.design.filter(({id, name}) => !counter.renamed.has(id) && disk.design.some(d => d.id === id && d.name !== name)).map(d => d.name), [], "a save renames no document");
        if (counter.away) for (const id of disk.library) counter.kept.add(id); // (the file that is away may use it)
        // (Saved without these; a Redo since is not in the folder until the folder has them again.)
        counter.left = new Set([...counter.left, ...counter.withdrawn.keys()].filter(t => !disk.tags.has(t)));
        assert.deepEqual(disk.cut.filter(id => complete.includes(id)), [], "a mirrored copy keeps its original when window " + w.name + " saves");
        checkLabels("the folder", disk);
        assert.deepEqual(disk.documents, diskBefore.documents, "the folder keeps its documents when window " + w.name + " saves");
        assert.ok(disk.working || !diskBefore.working || diskBefore.working.id, "the folder lost its open revision when window " + w.name + " saved");
        // A save writes this window's state: a draft the folder had stays, unless this window deleted it.
        const kept = new Set(disk.list.map(r => r.id).concat(disk.working ? [disk.working.id] : []));
        for (const r of diskBefore.list.concat(diskBefore.working?.id ? [diskBefore.working] : []))
          assert.ok(kept.has(r.id) || w.deleted.has(r.id), "the folder lost Rev " + r.letter + " when window " + w.name + " saved");
      }
      if (w.saves === storage.saves.n) w.read = disk; // the folder as this window last read it
    }
    await OPS.giveBack(wins[0], 0, counter);
    if (after) await after(wins);
    for (const x of wins) await checkShared(x, counter);
    // Both windows follow and save until the folder holds still; then they agree, and every edit either held is there.
    const live = new Set([...union(await heldBy(wins[0])), ...union(await heldBy(wins[1])), ...wins.flatMap(w => [...w.hidden])]);
    const complete = [disk, ...wins].flatMap(x => x.whole || mirrored(x.session.project, true));
    let still = false;
    for (let round = 0; round < 8 && !still; round++) {
      still = true;
      for (const w of wins) {
        await OPS.deliver(w);
        const show = tag => process.env.DEBUG && console.log("SETTLE w" + w.name + " " + tag, RV.list(w.session.project).map(r => r.letter + ":" + r.id.slice(-4) + ":" + r.status).join(","), "saved:", w.session.savedRevisions().map(r => r.letter + ":" + r.id.slice(-4)).join(","), "dirty", w.session.dirty, "|", (w.messages.at(-1) || "").slice(0, 200));
        show("deliver");
        if (w.session.dirty) { still = false; await save(w); show("save"); }
      }
    }
    disk = counter.disk = await readDisk();
    for (const x of wins) await checkShared(x, counter);
    assert.ok(still, "the windows settle: each has nothing left to save after reading the other's save");
    assert.deepEqual(disk.cut.filter(id => complete.includes(id)), [], "a mirrored copy keeps its original");
    checkLabels("the folder at the end", disk);
    if (process.env.DEBUG) for (const x of wins) console.log("END w" + x.name, JSON.stringify(x.session.project.revision), RV.list(x.session.project).map(r => r.letter + ":" + r.id.slice(-4) + ":" + r.status).join(","), "dirty", x.session.dirty, "unavail", JSON.stringify(x.session.project.revisionsUnavailable || []).slice(0, 300), "| disk", JSON.stringify(disk.working), disk.list.map(r => r.letter + ":" + r.id.slice(-4)).join(","));
    for (const w of wins) {
      const s = stateOf(w.session.project, await heldBy(w));
      assert.deepEqual([s.working?.id, s.list.map(r => r.id).sort()], [disk.working?.id, disk.list.map(r => r.id).sort()], "window " + w.name + " agrees with the folder");
    }
    const missing = [...live].filter(t => !disk.tags.has(t) && !counter.withdrawn.has(t));
    const copies = new Set([...counter.copies, ...wins.flatMap(w => w.shared?.over ? [...tagsOf(w.shared.guest.project)] : [])]);
    for (const t of counter.guests) {
      if (disk.tags.has(t)) seen["guest edits in the folder"]++;
      else assert.ok(copies.has(t) || counter.withdrawn.has(t), "guest edit " + t + " is in the folder or in the guest's copy");
    }
    // No edit lands in another draft: each is in the draft it was made on, or in a draft started from it after.
    observe(wins, counter);
    lineage("the folder", disk.held, disk.working, counter);
    for (const x of wins) lineage("window " + x.name, await heldBy(x), x.session.project.revision, counter);
    assert.deepEqual(missing, [], "every design edit the windows held is in some draft of the folder");
    for (const w of wins) {
      await readAll(w);
      const p = w.session.project;
      assert.deepEqual(orphans(p), [], "window " + w.name + " holds every definition its parts use");
      assert.deepEqual(unshown(p), [], "window " + w.name + " holds every sheet a symbol shows");
      if (!inSession(w)) assert.deepEqual(places(p.documents), places(disk.design), "window " + w.name + " and the folder hold the same objects in the same places");
      // (One another window deleted is shown as missing. A guest's edit can come even now.)
      assert.deepEqual([...p.library].map(d => d.id).filter(id => !disk.library.includes(id) && !w.session.getDocumentRef(id)?.missing && !w.session.modified(id)), [], "window " + w.name + " shows the definitions of the folder");
    }
  } catch (error) {
    // (The folder went on to another draft and holds no copy of what a window never read. Its edits can only go into a
    // copy of the project, and a review of a changed file is refused too, so the run ends there.)
    if (/save a copy to keep|changed during review/i.test(error.message) &&
      wins.some(w => copyOnly(w) || /changed during review/.test(error.message) && unread(w).length)) { ended.copyOnly++; return; }
    error.steps = done;
    throw error;
  } finally {
    for (const w of wins) for (const e of w.shared ? [w.shared.host, w.shared.guest] : []) e.Live.leave();
    await wins[0].session.close().catch(() => {});
  }
}

// Lineage (from the reviewer's copy): each draft's origin (fromId) and the step it was first seen. An edit made on
// draft X may be in X, or in a draft descended from X through a link made after the edit; never elsewhere.
function observe(wins, run) {
  for (const x of wins) {
    const p = x.session.project;
    for (const r of [...RV.list(p), ...(p.revision?.id ? [p.revision] : [])]) {
      if (!run.created.has(r.id)) run.created.set(r.id, run.step);
      if (r.fromId && !run.parents.has(r.id)) run.parents.set(r.id, r.fromId);
    }
  }
}
function lineage(where, held, working, run) {
  for (const [key, tags] of held) {
    const id = key === "working" ? working?.id : key;
    for (const t of tags) {
      const o = run.origin.get(t);
      if (!o || !id) continue;
      let ok = id === o.id, y = id;
      for (let guard = 0; !ok && guard < 200; guard++) {
        const parent = run.parents.get(y);
        if (!parent) break;
        if (parent === o.id) { ok = (run.created.get(y) ?? -1) >= o.at; break; }
        y = parent;
      }
      assert.ok(ok, where + ": edit " + t + " made on " + o.letter + " is in " + (key === "working" ? "the open draft " + working?.letter : "draft " + key.slice(-4)) + ", not in its lineage");
    }
  }
}

// Cases a random run does not reach, checked by name.
async function scenarios() {
  // Ask the worker for its saved base without overlaying the editor's changes.
  const savedFiles = w => w.engine.run({op:"designFiles",changes:[],attachments:[]});
  // The worker has parsed the incoming settings, but the editor has not received the reply.
  {
    const storage = await folder(), one = await window_(storage,"1"), two = await window_(storage,"2");
    const original = await savedFiles(two);
    edit(one, p => p.name = "Disk rename", {fields:true});
    await save(one);
    two.before.set("reply:manifest", () => edit(two, p => p.name = "Local rename", {fields:true}));
    await OPS.deliver(two);
    assert.equal(two.session.project.name,"Local rename");
    assert.ok(two.session.dirty && two.undo.length);
    assert.deepEqual(await savedFiles(two),original);
    const {manifestPath,files} = await two.session.designFiles();
    assert.equal(F.parse(files.find(f => f.path === manifestPath).bytes).header.name,"Local rename");
    await two.session.close();
  }
  // A replacement at the same path cannot take this window's edits or its saved cursors.
  {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2");
    await OPS.edit(two, 0, {tags:0, origin:new Map(), step:0});
    const before = snapshot(two.session.project), history = clone(two.undo), original = await savedFiles(two);
    const {host,grant,manifest} = storage, {lease} = host.folderReadLease({grant});
    const [root] = host.folderRead({grant,lease,paths:[manifest]}).files;
    host.folderRelease({grant,lease});
    const text = new TextDecoder().decode(root.bytes);
    const replace = (expected,text) => host.folderCommit({grant,manifest,plan:[{path:manifest,expected,text}]}).hashes[manifest];
    const hash = replace(root.sha256,text.replace(before.settings.id,"other-project").replace(before.settings.revision.id,"other-revision"));
    const board = two.session.project.documents.find(d => d.kind === "pcb");
    await two.session.synchronize([two.session.getDocumentRef(board.id).path]);
    await OPS.deliver(two);
    assert.deepEqual(snapshot(two.session.project),before);
    assert.deepEqual(two.undo,history);
    assert.deepEqual(await savedFiles(two),original);
    assert.ok(two.session.dirty);
    await assert.rejects(two.session.save({all:true}),/different project/);
    assert.ok(restore(two,two.undo,two.redo));
    assert.ok(!tagsOf(two.session.project).has("tag-2-1"));
    assert.ok(restore(two,two.redo,two.undo));
    replace(hash,text);
    await save(two);
    assert.ok((await onDisk(storage)).tags.has("tag-2-1"));
    await two.session.close();
  }
  // A delayed removal prompt for A must not remove a document with the same ID from B.
  {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session} = two, p = session.project, notices = [];
    const sheet = p.documents.find(d => d.kind === "schematic");
    session.on((event,detail) => { if (event === "outside") notices.push(...detail.edited); });
    edit(two,() => { sheet.name = "Local A"; });
    edit(one,q => { q.documents = q.documents.filter(d => d.id !== sheet.id); });
    await save(one); await OPS.deliver(two);
    assert.equal(notices.length,1);
    assert.equal(session.reviewRemoved(notices[0]),notices[0]);
    await OPS.newDraft(two);
    edit(two,q => { q.documents.find(d => d.id === sheet.id).name = "Local B"; });
    const history = two.undo.length;
    assert.equal(await session.discardRemoved(notices),null);
    assert.equal(session.reviewRemoved(notices[0]),null);
    assert.equal(two.undo.length,history);
    assert.ok(session.modified(sheet.id));
    assert.equal(p.documents.find(d => d.id === sheet.id).name,"Local B");
    await save(two);
    const reopened = await window_(storage,"3");
    assert.equal(reopened.session.project.documents.find(d => d.id === sheet.id).name,"Local B");
    await session.close();
  }
  // A worker reply can still belong to the right draft but predate an edit to one document.
  {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session, before} = two, p = session.project;
    const board = p.documents.find(d => d.kind === "pcb"), sheet = p.documents.find(d => d.kind === "schematic");
    before.set("savedOwners", () => OPS.edit(two,0,{tags:0,origin:new Map(),step:0}));
    const saved = await session.savedOwners();
    assert.ok(saved.has(sheet.id) && !saved.has(board.id) && session.modified(board.id));
    const frozen = RV.freeze(p,{saved});
    assert.deepEqual([...tagsOf(RV.designOf(p,frozen.id))],["tag-2-1"]);
    await two.session.close();
  }
  // A saved document belongs to its draft, even if switching leaves its ID and bytes unchanged.
  {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session, before} = two, p = session.project;
    const board = p.documents.find(d => d.kind === "pcb");
    assert.ok((await session.savedOwners()).has(board.id));
    before.set("savedOwners",() => OPS.newDraft(two));
    assert.equal((await session.savedOwners()).size,0);
    assert.equal(p.revision.letter,"B");
    assert.ok(restore(two,two.undo,two.redo));
    await OPS.edit(two,0,{tags:0,origin:new Map(),step:0});
    before.set("savedOwner",() => OPS.newDraft(two));
    const discard = () => session.discardDocument(board.id,() => assert.fail("discard crossed drafts"));
    assert.equal(await discard(),null);
    assert.equal(await discard(),null);
    assert.ok(session.modified(board.id) && tagsOf(p).has("tag-2-1"));
    assert.ok(restore(two,two.undo,two.redo));
    assert.equal(p.revision.letter,"A");
    assert.ok(await session.discardDocument(board.id,owner => Object.assign(board,owner)));
    assert.ok(!session.modified(board.id) && !tagsOf(p).size);
    await one.session.close();
  }
  // Don't Save and Save keep their order. A save started while the discard reads the saved owner writes the other
  // edits and none of the discarded ones; a discard behind a save of its edits refuses, and the edits stay saved.
  {
    const storage = await folder(), w = await window_(storage,"1"), {session, before} = w, p = session.project;
    const board = p.documents.find(d => d.kind === "pcb"), sheet = p.documents.find(d => d.kind === "schematic");
    const run = {tags:0,origin:new Map(),step:0};
    // (The editor's Don't Save puts the saved owner back with one edit, which the session records.)
    const putBack = owner => { edit(w,q => Object.assign(q.documents.find(d => d.id === board.id),clone(owner))); return true; };
    await OPS.edit(w,0,run);
    edit(w,() => { sheet.name = "Saved sheet"; });
    let saving;
    before.set("reply:savedOwner",() => { saving = session.save({all:true}); });
    assert.equal(await session.discardDocument(board.id,putBack),true);
    await saving;
    assert.ok(!session.dirty && !tagsOf(p).size);
    let disk = (await window_(storage,"2")).session.project;
    assert.deepEqual([...tagsOf(disk)],[],"the folder holds none of the discarded edits");
    assert.equal(disk.documents.find(d => d.id === sheet.id).name,"Saved sheet");
    await OPS.edit(w,0,run);
    saving = session.save({all:true});
    await assert.rejects(session.discardDocument(board.id,() => assert.fail("a discard behind a save of its edits")),/changed during review/);
    await saving;
    assert.ok(!session.dirty && tagsOf(p).has("tag-1-2"));
    disk = (await window_(storage,"3")).session.project;
    assert.deepEqual([...tagsOf(disk)],["tag-1-2"]);
    await session.close();
  }
  // A save started while Don't Save waits asks the editing locks only for the documents it still writes: a lock on the
  // discarded document does not refuse it.
  {
    const storage = await folder(), w = await window_(storage,"1"), {session, before} = w, p = session.project;
    const board = p.documents.find(d => d.kind === "pcb"), sheet = p.documents.find(d => d.kind === "schematic");
    const putBack = owner => { edit(w,q => Object.assign(q.documents.find(d => d.id === board.id),clone(owner))); return true; };
    const asked = [];
    const priorCollab = globalThis.WaffleKernelHost.provide("collab", {lockingActive: () => true, async beforeSave(api, ids) {
      asked.push([...ids]);
      if (ids.has(board.id)) throw Error("Someone holds the editing lock for " + board.name + ".");
    }});
    try {
      await OPS.edit(w,0,{tags:0,origin:new Map(),step:0});
      edit(w,() => { sheet.name = "Saved sheet"; });
      let saving;
      before.set("reply:savedOwner",() => { saving = session.save({all:true}); });
      assert.equal(await session.discardDocument(board.id,putBack),true);
      await saving;
      assert.deepEqual(asked,[[sheet.id]]);
      assert.equal(session.metrics().lastSave.ownerIds.join(),sheet.id);
      assert.ok(!session.dirty);
    } finally { globalThis.WaffleKernelHost.provide("collab", priorCollab); }
    assert.equal((await window_(storage,"2")).session.project.documents.find(d => d.id === sheet.id).name,"Saved sheet");
    await session.close();
  }
  // Discarding a document removed outside Waffle and a Save started at the same time: the save writes none of it back.
  {
    const storage = await folder(), one = await window_(storage,"1"), two = await window_(storage,"2");
    const {session} = two, p = session.project, sheet = p.documents.find(d => d.kind === "schematic"), notices = [];
    session.on((event,detail) => { if (event === "outside") notices.push(...detail.edited); });
    edit(two,() => { sheet.name = "Discarded name"; });
    edit(one,q => { q.documents = q.documents.filter(d => d.id !== sheet.id); });
    await save(one); await OPS.deliver(two);
    assert.equal(notices.length,1);
    const discarding = session.discardRemoved(notices), saving = session.save({all:true});
    assert.equal(await discarding,1);
    await saving;
    assert.ok(!session.dirty && !p.documents.some(d => d.id === sheet.id));
    assert.ok(!(await window_(storage,"3")).session.project.documents.some(d => d.id === sheet.id),"the discarded document stays out of the folder");
    await session.close();
  }
  // A library definition removed outside Waffle with edits here: Discard puts its saved owner back, and it stays out of
  // the folder. A later edit writes it back with that edit only.
  {
    const storage = await folder(), one = await window_(storage,"1");
    const lib = {id:"def",name:"Test land",footprint:{name:"Test land",shapes:[],
      pads:[{kind:"pad",number:"1",shape:"round",x:0,y:0,w:1,h:1,layer:"Top"}]}};
    one.session.project.library.push(lib);
    one.session.record([{id:lib.id,kind:"library",owner:lib,name:lib.name}]);
    await save(one);
    const two = await window_(storage,"2"), {session} = two, p = session.project, notices = [];
    session.on((event,detail) => { if (event === "outside") notices.push(...detail.edited); });
    const pad = () => p.library.find(d => d.id === lib.id).footprint.pads[0];
    pad().w = 2;
    session.record([{id:lib.id,kind:"library",owner:p.library.find(d => d.id === lib.id),name:lib.name}]);
    one.session.project.library.splice(one.session.project.library.indexOf(lib),1);
    one.session.record([{id:lib.id,kind:"library",deleted:true}]);
    await save(one); await OPS.deliver(two);
    assert.equal(notices.length,1);
    assert.equal(await session.discardRemoved(notices),1);
    assert.deepEqual([pad().w,session.modified(lib.id),session.dirty],[1,false,false],"the definition is back to its saved owner");
    assert.ok(session.getDocumentRef(lib.id).unlisted);
    await save(two);
    assert.ok(!(await window_(storage,"3")).session.project.library.some(d => d.id === lib.id),"a save does not write it back");
    pad().h = 3;
    session.record([{id:lib.id,kind:"library",owner:p.library.find(d => d.id === lib.id),name:lib.name}]);
    await save(two);
    const written = (await window_(storage,"4")).session.project.library.find(d => d.id === lib.id).footprint.pads[0];
    assert.deepEqual([written.w,written.h],[1,3]);
    await session.close();
  }
  // Even a window opened before the first draft must follow it before reading its board.
  {
    const storage = await folder(), one = await window_(storage,"1"), two = await window_(storage,"2");
    const run = {tags:0,origin:new Map(),step:0}, p = two.session.project;
    await OPS.edit(two,0,run);
    await OPS.newDraft(one); await OPS.edit(one,0,run); await save(one);
    const board = p.documents.find(d => d.kind === "pcb");
    await two.session.synchronize([two.session.getDocumentRef(board.id).path]);
    assert.equal(p.revision.letter,"A");
    assert.deepEqual([...tagsOf(p)],["tag-1-2"]);
    assert.ok(drafts(p).some(r => tagsOf(RV.designOf(p,r.id)).has("tag-2-1")));
    await one.session.close();
  }
  // A changed panel can point at a new board that needs a new library definition.
  // Both dependencies must be ready on the first paint, and neither may leak on failure.
  {
    const storage = await folder(), one = await window_(storage,"1");
    edit(one,p => p.documents.push({kind:"panel",id:"panel",name:"Panel",items:[],
      panel:{board:p.documents.find(d => d.kind === "pcb").id}}));
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), p = two.session.project;
    await OPS.newDraft(one);
    const lib = {id:"def",name:"Test land",footprint:{name:"Test land",shapes:[],
      pads:[{kind:"pad",number:"1",shape:"round",x:0,y:0,w:1,h:1,layer:"Top"}]}};
    one.session.project.library.push(lib);
    one.session.record([{id:lib.id,kind:"library",owner:lib,name:lib.name}]);
    edit(one,p => {
      const part = {kind:"part",id:"board-part",ref:"TP1",def:lib.id,x:5,y:2,angle:90,layer:"Bottom",
        designator:{x:0,y:-2,angle:0,height:.8}};
      p.documents.push({...clone(p.documents.find(d => d.kind === "pcb")),id:"new-board",name:"New board",items:[part]});
      p.documents.find(d => d.id === "panel").panel.board = "new-board";
    });
    await save(one);
    two.before.set("revisionPacks", () => { throw Error("Interrupted pack read"); });
    await assert.rejects(OPS.deliver(two),/Interrupted pack read/);
    assert.ok(!p.documents.some(d => d.id === "new-board") && !p.library.some(d => d.id === lib.id));
    await OPS.deliver(two);
    assert.equal(p.documents.find(d => d.id === "new-board").items[0].def,lib.id);
    assert.ok(p.library.some(d => d.id === lib.id));
    await one.session.close();
  }
  // A document-only save still requires restoring the manifest when this window
  // has started a different draft. Its variants belong only to the parked copy.
  {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2");
    await OPS.edit(one,0,{tags:0,origin:new Map(),step:0}); await save(one);
    await OPS.newDraft(two);
    edit(two,p => { p.variants = [{id:"local",name:"Local"}]; },{fields:true});
    const path = two.session.getDocumentRef(two.session.project.documents.find(d => d.kind === "pcb").id).path;
    const start = two.session.metrics().reads.length;
    await two.session.synchronize([path]);
    assert.equal(two.session.metrics().reads.slice(start).filter(row => row.path === path).length,1);
    await save(two);
    const p = (await window_(storage,"disk")).session.project;
    assert.equal(p.revision.letter,"A");
    assert.ok(!p.variants?.length);
    assert.ok(drafts(p).some(r => RV.designOf(p,r.id).variants?.[0]?.id === "local"));
    await one.session.close();
  }
  // Even without a draft switch, retain changes made while reading the manifest.
  for (const duringRead of [false,true]) {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2");
    await OPS.edit(one,0,{tags:0,origin:new Map(),step:0});
    edit(one,p => { p.name = "Renamed"; RV.relabel(p,"working","G"); },{fields:true});
    await save(one);
    const amend = () => edit(two,p => {
      RV.setNotes(p,"Local note");
      p.variants = [{id:"local",name:"Local"}];
    },{fields:true});
    if (duringRead) two.before.set("manifest",amend);
    else amend();
    await OPS.deliver(two);
    assert.ok(two.session.dirty);
    assert.equal(two.before.size,0);
    await save(two);
    const p = (await window_(storage,"disk")).session.project;
    assert.equal(p.name,"Renamed");
    assert.deepEqual([...tagsOf(p)],["tag-1-1"]);
    assert.equal(p.revision.letter,"G");
    assert.equal(p.revision.notes,"Local note");
    assert.equal(p.variants[0].id,"local");
    await one.session.close();
  }
  // A new conflict during discard invalidates it. A later undo on disk also
  // invalidates any decision about the version that no longer exists.
  for (const watcher of [true,false]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), session = two.session;
    const {id} = session.project.documents.find(d => d.kind === "pcb");
    await OPS.edit(two,0,run); await OPS.edit(one,0,run); await save(one);
    // (A read requested during the discard waits for it in the write queue: this one was already reading.)
    let reading, discarding;
    two.before.set("owner",() => { discarding = session.discardDocument(id,() => assert.fail("stale discard")); });
    two.before.set("savedOwner",() => reading);
    reading = session.synchronize([],true);
    await reading;
    await assert.rejects(discarding,/changed during review/);
    assert.ok(session.dirty && session.conflicts.has(id));
    assert.ok(restore(one,one.undo,one.redo)); await save(one);
    if (watcher) await OPS.deliver(two);
    else await assert.rejects(session.resolveConflict(id,"disk"),/changed during review/);
    assert.ok(!session.conflicts.has(id));
    assert.deepEqual([...tagsOf(session.project)],["tag-2-1"]);
    await save(two);
    assert.deepEqual([...(await onDisk(storage)).tags],["tag-2-1"]);
    await one.session.close();
  }
  // A replacement conflict only becomes visible once its bytes are ready.
  for (const operation of ["finishRead","reply:finishRead"]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session,before} = two;
    const {id} = session.project.documents.find(d => d.kind === "pcb");
    await OPS.edit(two,0,run);
    await OPS.edit(one,0,run); await save(one); await OPS.deliver(two);
    const prior = session.conflicts.get(id);
    await OPS.edit(one,0,run); await save(one);
    before.set(operation,() => { throw Error("worker failed"); });
    await assert.rejects(OPS.deliver(two),/worker failed/);
    assert.equal(session.conflicts.get(id),prior);
    await assert.rejects(session.resolveConflict(id,"disk"),/changed during review/);
    assert.deepEqual([...tagsOf(session.project)],["tag-2-1"]);
    assert.ok(session.modified(id) && two.undo.length);
    await session.resolveConflict(id,"disk");
    assert.deepEqual([...tagsOf(session.project)],["tag-1-2","tag-1-3"]);
    assert.deepEqual(await savedFiles(two),await savedFiles(one));
    await one.session.close();
  }
  // The caller of a read reports its failure, once. A read nobody waits for reports its own.
  {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session,before} = two;
    const {id} = session.project.documents.find(d => d.kind === "pcb");
    await OPS.edit(two,0,run);
    await OPS.edit(one,0,run); await save(one); await OPS.deliver(two);
    await OPS.edit(one,0,run); await save(one);
    before.set("finishRead",() => { throw Error("worker failed"); });
    await assert.rejects(session.resolveConflict(id,"disk"),/worker failed/);
    assert.deepEqual(two.diagnostics,[]);
    const three = await window_(storage,"3");
    edit(one,p => RV.setNotes(p,"Saved first"),{fields:true}); await save(one);
    await OPS.edit(three,0,run);
    three.before.set("manifest",() => { throw Error("manifest unreadable"); });
    await assert.rejects(three.session.save({all:true}),/save again/);
    do await new Promise(resolve => setImmediate(resolve)); while (three.session.pendingSync);
    assert.deepEqual(three.diagnostics,["manifest unreadable"]);
    await one.session.close();
  }
  // Neither a failed worker nor a later edit can accept the disk version.
  for (const operation of ["acceptExternal","finishRead","reply:finishRead"]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session, before} = two;
    const {id} = session.project.documents.find(d => d.kind === "pcb");
    await OPS.edit(two,0,run);
    const base = await savedFiles(two), history = clone(two.undo);
    await OPS.edit(one,0,run); await save(one); await OPS.deliver(two);
    const conflict = session.conflicts.get(id);
    const discard = () => session.discardDocument(id,() => assert.fail("expected a conflict"));
    before.set(operation,() => { throw Error("worker failed"); });
    await assert.rejects(discard(),/worker failed/);
    assert.deepEqual([...tagsOf(session.project)],["tag-2-1"]);
    assert.ok(session.modified(id) && session.conflicts.get(id) === conflict);
    assert.deepEqual(two.undo,history);
    assert.deepEqual(await savedFiles(two),base);
    before.set(operation,() => OPS.edit(two,0,run));
    await assert.rejects(discard(),/changed during review/);
    assert.deepEqual([...tagsOf(session.project)],["tag-2-1","tag-2-3"]);
    assert.ok(session.modified(id) && session.conflicts.get(id) === conflict);
    assert.equal(two.undo.length,history.length+1);
    assert.deepEqual(await savedFiles(two),base);
    assert.ok(await discard());
    assert.deepEqual([...tagsOf(session.project)],["tag-1-2"]);
    assert.ok(!session.modified(id) && !session.conflicts.has(id));
    assert.equal(two.undo.length,0);
    assert.deepEqual(await savedFiles(two),await savedFiles(one));
    await one.session.close();
  }
  // A conflict decision applies to just the fields shown, at the versions shown.
  for (const choice of ["keep","disk"]) {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), session = two.session, id = session.project.id;
    edit(one,p => { p.name = "Disk"; RV.setNotes(p,"Disk note"); RV.relabel(p,"working","F"); },{fields:true});
    edit(two,p => { p.name = "Mine"; RV.setNotes(p,"My note"); p.variants = [{id:"local",name:"Local"}]; },{fields:true});
    await save(one); await OPS.deliver(two);
    const first = session.conflicts.get(id);
    assert.match(first.message,/name/); assert.match(first.message,/revision notes/);
    await assert.rejects(session.save({all:true}),/settings conflict/);
    await assert.rejects(session.resolveConflict(id,"merge"),/Both windows/);
    if (choice === "disk") two.before.set("manifest",() => edit(two,p => RV.setNotes(p,"Later note"),{fields:true}));
    else { edit(one,p => RV.setNotes(p,"Later disk note"),{fields:true}); await save(one); }
    await assert.rejects(session.resolveConflict(id,choice),/changed during review/);
    assert.notEqual(session.conflicts.get(id),first);
    assert.equal(session.project.revision.notes,choice === "disk" ? "Later note" : "My note");
    await session.resolveConflict(id,choice);
    assert.equal(session.conflicts.size,0);
    await save(two);
    const p = (await window_(storage,"disk")).session.project;
    assert.equal(p.name,choice === "disk" ? "Disk" : "Mine");
    assert.equal(p.revision.notes,choice === "disk" ? "Disk note" : "My note");
    assert.equal(p.revision.letter,"F");
    assert.equal(p.variants[0].id,"local");
    await one.session.close();
  }
  // Each callback runs inside a worker wait, before the staged design is installed.
  // The incoming board differs too, so the last pack read follows an owner read.
  for (const change of ["release","newDraft"]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2");
    await OPS.edit(one,0,run); await OPS[change](one); await save(one);
    two.before.set("manifest", async () => {
      edit(two,p => { p.variants = [{id:"late",name:"Late"}]; },{fields:true});
      await OPS.edit(two,0,run);
    });
    two.before.set("owner", () => OPS.edit(two,0,run));
    two.before.set("revisionPacks", () => OPS.edit(two,0,run));
    let saving;
    two.before.set("followDesign", async () => {
      await OPS.edit(two,0,run);
      saving = two.session.save({all:true});
    });
    await OPS.deliver(two);
    assert.equal(two.before.size,0);
    await saving;
    const p = (await window_(storage,"disk")).session.project;
    assert.deepEqual([...tagsOf(p)], ["tag-1-1"]);
    assert.ok(!p.variants?.length);
    assert.deepEqual([...tagsOf(RV.designOf(p,"A"))], ["tag-1-1"]);
    assert.ok(drafts(p).some(r => {
      const design = RV.designOf(p,r.id);
      return design.variants?.[0]?.id === "late" && [2,3,4,5].every(n => tagsOf(design).has("tag-2-"+n));
    }),change + " parks every late edit together");
    await one.session.close();
  }
  // A manifest-only edit needs a home just as a board edit does, including after reopening.
  for (const [field,change,kept] of [
    ["variant", p => { p.variants = [{id:"var1",name:"v1"}]; }, p => drafts(p).some(r => RV.designOf(p,r.id).variants?.[0]?.id === "var1")],
    ["name", p => { p.name = "Local rename"; }, p => p.name === "Local rename" || drafts(p).some(r => RV.designOf(p,r.id).name === "Local rename")],
    ["notes", p => RV.setNotes(p,"Local note"), p => drafts(p).some(r => r.notes === "Local note")]
  ]) {
    const storage = await folder(), one = await window_(storage, "1");
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage, "2");
    edit(two, change, {fields:true});
    await OPS.newDraft(one); await save(one); await OPS.deliver(two);
    assert.equal(RV.working(two.session.project).letter, "B");
    assert.ok(two.session.dirty && kept(two.session.project), field + " survives the follow");
    await save(two);
    assert.ok(kept((await window_(storage, "disk")).session.project), field + " survives reopening");
    await one.session.close();
  }
  // A concurrent Save waits for the copy's lease. A cold revision read must
  // use that lease, or both operations wait for the other to finish.
  {
    const storage = await folder(), one = await window_(storage,"1");
    await OPS.newDraft(one); await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2",{lazy:true}), {session} = two;
    assert.equal(session.project.revisionStore,undefined);
    edit(two,p => p.name = "Renamed",{fields:true});
    let saving, timer;
    two.before.set("closure", () => { saving = session.save({all:true}); });
    try {
      const [copy,saved] = await Promise.race([
        session.copyTo("Copy.waffle").then(copy => Promise.all([copy,saving])),
        new Promise((_,reject) => { timer = setTimeout(() => reject(Error("Save and Save As deadlocked")),3000); })
      ]);
      assert.ok(saved.saved && copy.plan.some(row => row.path === "Copy.waffle"));
    } finally { clearTimeout(timer); }
    await session.close();
  }
  // Save As before the watcher arrives cannot graft local edits onto another
  // window's release, or mix in a separately changed sheet from the folder.
  for (const change of ["release","sheet","late edit","late refresh"]) {
    const storage = await folder(), one = await window_(storage,"1"), two = await window_(storage,"2");
    const {session} = two, run = {tags:0,origin:new Map(),step:0}, original = await savedFiles(two);
    await OPS.edit(two,0,run);
    const changeSheet = () => edit(one,p => p.documents.find(d => d.kind === "schematic").items.push({kind:"wire",id:"external",points:[[0,0],[5,0]]}));
    if (change === "release") {
      const files = await one.session.designFiles();
      edit(one,p => RV.freeze(p,{files,checks:[]}),{seal:true});
    } else if (change === "sheet") changeSheet();
    else if (change === "late edit") two.before.set("copy", () => OPS.edit(two,0,run));
    else two.before.set("copy", async () => {
      changeSheet(); await save(one); await OPS.deliver(two);
    });
    await save(one);
    const manifest = "Copy.waffle";
    await assert.rejects(session.copyTo(manifest),/changed/i,change);
    assert.ok(session.dirty && two.undo.length === run.tags);
    assert.ok(!session.project.revision && tagsOf(session.project).has("tag-2-" + run.tags));
    if (change !== "late refresh") assert.deepEqual(await savedFiles(two),original);
    await OPS.deliver(two);
    const copy = await session.copyTo(manifest);
    const target = WaffleBrowserProject.create(manifest);
    target.host.folderCommit({grant:target.grant,manifest,plan:copy.plan});
    const disk = await onDisk(target);
    if (change === "release") {
      assert.equal(disk.working.status,"released");
      assert.equal(disk.held.get("working").size,0);
    }
    assert.ok(disk.tags.has("tag-2-" + run.tags));
    await session.close();
  }
  // Cancel left a missing board open on A. A follow sees the file again even
  // when B uses exactly the bytes the window had already read on A.
  for (const changed of [true,false]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2"), {session} = two;
    const {id} = session.project.documents.find(d => d.kind === "pcb"), {path} = session.getDocumentRef(id);
    const {host,grant,manifest} = storage, {lease} = host.folderReadLease({grant});
    const [board] = host.folderRead({grant,lease,paths:[path]}).files;
    host.folderRelease({grant,lease});
    host.folderCommit({grant,manifest,plan:[{path,expected:board.sha256,remove:true}]});
    await OPS.deliver(two);
    const missing = session.conflicts.get(id);
    assert.ok(missing && session.getDocumentRef(id).missing);
    host.folderCommit({grant,manifest,plan:[{path,expected:null,text:new TextDecoder().decode(board.bytes)}]});
    await OPS.newDraft(one);
    if (changed) await OPS.edit(one,0,run);
    await save(one);
    two.before.set("revisionPacks", async () => {
      await OPS.edit(two,0,run);
      throw Error("Interrupted after board read");
    });
    await assert.rejects(OPS.deliver(two),/Interrupted after board read/);
    assert.equal(session.conflicts.get(id),missing);
    assert.ok(session.getDocumentRef(id).missing && session.dirty && two.undo.length);
    assert.equal(session.project.revision.letter,"A");
    await OPS.deliver(two);
    assert.equal(session.project.revision.letter,"B");
    assert.ok(!session.getDocumentRef(id).missing);
    assert.ok(!session.conflicts.has(id),"the restored board no longer blocks Save");
    const parked = "tag-2-" + run.tags;
    await OPS.edit(two,0,run);
    await session.save({all:true});
    const disk = await onDisk(storage);
    assert.ok(disk.tags.has(parked) && disk.held.get("working").has("tag-2-" + run.tags));
    await session.close();
  }
  // Refuse a partial installation even after the outgoing draft has been captured.
  {
    const storage = await folder(), one = await window_(storage, "1"), run = {tags:0, origin:new Map(), step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage, "2");
    await OPS.edit(two, 0, run);
    await OPS.newDraft(one); await OPS.edit(one, 0, run); await save(one);
    const before = snapshot(two.session.project), history = clone(two.undo), original = await savedFiles(two);
    two.before.set("owner", () => { throw Error("Failed board read"); });
    await assert.rejects(OPS.deliver(two), /Failed board read/);
    assert.deepEqual(snapshot(two.session.project),before);
    assert.deepEqual(two.undo,history);
    assert.deepEqual(await savedFiles(two),original);
    assert.ok(two.session.dirty, "the interrupted follow keeps unsaved work");
    await OPS.deliver(two);
    assert.ok(tagsOf(two.session.project).has("tag-1-2"));
    await save(two);
    assert.ok((await onDisk(storage)).tags.has("tag-2-1"), "the original edit survives a retry and reopen");
    await one.session.close();
  }
  // Three windows: windows 2 and 3 both keep their edits as Rev C; window 2 saves first, so window 3's draft takes the
  // next label, says so with that label, and saves without anything to open first.
  {
    const storage = await folder(), one = await window_(storage, "1");
    await OPS.newDraft(one); await OPS.newDraft(one); await save(one); // A parked, B open
    const two = await window_(storage, "2"), three = await window_(storage, "3"), run = {tags: 300, origin: new Map(), step: 0};
    await OPS.edit(two, 0, run); await OPS.edit(three, 0, run);
    await OPS.open(one, 0); await save(one); // window 1 opens A
    await OPS.deliver(two); await OPS.deliver(three);
    assert.deepEqual([RV.find(two.session.project, "C")?.status, RV.find(three.session.project, "C")?.status], ["draft", "draft"]);
    await save(two);
    await OPS.deliver(three);
    const mine = RV.list(three.session.project).find(r => r.status === "draft" && tagsOf(RV.designOf(three.session.project, r.id)).has("tag-3-302"));
    assert.equal(mine?.letter, "D", "window 3's kept draft takes the next label");
    assert.match(three.notices.join(" "), /Your draft Rev C is Rev D now/);
    await save(three);
    const disk = await onDisk(storage);
    assert.ok(disk.list.some(r => r.letter === "D") && disk.list.some(r => r.letter === "C"), "both kept drafts are in the project");
    await one.session.close();
  }
  // Selecting A parks B. Neither action alone should restore a deleted A or copy B.
  for (const change of ["selection", "notes", "board", "rename"]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await OPS.newDraft(one); await OPS.edit(one,0,run); await save(one);
    const two = await window_(storage,"2");
    if (change === "board") await OPS.edit(two,0,run);
    await OPS.open(two,0);
    if (change === "notes") edit(two,p => RV.setNotes(p,"Local note"),{fields:true});
    if (change === "rename") edit(two,p => { p.name = "Local"; },{fields:true});
    edit(one,p => RV.remove(p,drafts(p)[0].id),{fields:true});
    await OPS.edit(one,0,run); await save(one);
    await OPS.deliver(two);
    if (change === "selection") {
      assert.equal(two.session.dirty,false);
      assert.match(two.messages.at(-1),/deleted Rev A/);
      assert.doesNotMatch(two.messages.at(-1),/kept/);
    } else await save(two);
    const p = (await window_(storage,"disk")).session.project;
    assert.deepEqual([...tagsOf(p)],["tag-1-1",change === "board" ? "tag-1-3" : "tag-1-2"]);
    assert.equal(drafts(p).length,change === "selection" ? 0 : 1,change);
    const [kept] = drafts(p);
    if (change === "notes") assert.equal(kept.notes,"Local note");
    if (change === "rename") assert.equal(RV.designOf(p,kept.id).name,"Local");
    if (change === "board") assert.deepEqual([...tagsOf(RV.designOf(p,kept.id))],["tag-1-1","tag-2-2"]);
    await one.session.close();
  }
  // A private draft of the settings, restored here: a revision that another window deletes meanwhile leaves them as they
  // are, so the save that writes them retires both drafts.
  {
    const storage = await folder(), one = await window_(storage,"1"), left = () => storage.drafts.data.size;
    await OPS.newDraft(one); await OPS.newDraft(one); await save(one); // A parked, B open
    const lost = await window_(storage,"lost");
    edit(lost,p => { p.notes = "Mine"; },{fields:true});
    await lost.session.flushDrafts({required:true});
    const two = await window_(storage,"2"), [offer] = await two.session.listDrafts();
    await two.session.resolveDraft(offer,"restore");
    await two.session.flushDrafts({required:true});
    assert.equal(left(),2);
    edit(one,p => RV.remove(p,drafts(p)[0].id),{fields:true});
    await save(one); await OPS.deliver(two);
    assert.match(two.notices.join(" "),/no longer has Rev A/);
    await save(two); await two.session.flushDrafts();
    assert.equal((await window_(storage,"disk")).session.project.notes,"Mine");
    assert.equal(left(),0,"the restored draft is not offered again once its work is saved");
    await one.session.close();
  }
  // A draft relabelled and then parked here, unsaved, keeps its saved label when the window follows, and says so. A
  // draft the other window deleted has no label to keep.
  for (const change of ["open", "parked", "deleted"]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await OPS.newDraft(one); await save(one); // A parked, B open
    const two = await window_(storage,"2");
    edit(two,p => RV.relabel(p,"working","F"),{fields:true});
    await OPS.open(two,0);
    if (change === "open") await OPS.edit(one,0,run);
    else {
      const {id} = one.session.project.revision;
      await OPS.open(one,0);
      if (change === "deleted") edit(one,p => RV.remove(p,id),{fields:true});
    }
    await save(one); await OPS.deliver(two);
    assert.equal(two.session.dirty,false);
    assert.deepEqual([RV.working(two.session.project).letter,RV.list(two.session.project).map(r => r.letter)],
      [change === "open" ? "B" : "A",change === "open" ? ["A"] : change === "parked" ? ["B"] : []]);
    const said = /Rev B keeps its saved label: the new label here was not saved\./;
    if (change === "deleted") assert.doesNotMatch(two.messages.at(-1),said); else assert.match(two.messages.at(-1),said);
    await one.session.close();
  }
  // An older project's working record has no ID. Its documents are discarded and read from disk as any others.
  {
    const storage = await folder({revision:{letter:"A",status:"draft"}}), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    const two = await window_(storage,"2"), {session} = two, {id} = session.project.documents.find(d => d.kind === "pcb");
    assert.equal(session.project.revision.id,undefined);
    await OPS.edit(two,0,run);
    assert.ok(await session.discardDocument(id,() => restore(two,two.undo,two.redo)));
    assert.equal(session.dirty,false);
    await OPS.edit(one,0,run); await save(one); await OPS.deliver(two);
    assert.deepEqual([...tagsOf(session.project)],["tag-1-2"]);
    assert.deepEqual(two.messages,[],"another window's edit is no other draft");
    await one.session.close();
  }
  // Another window releases a revision without an ID, or starts the next: it is another revision, so an edit unsaved
  // here is kept beside it, and the folder keeps its open revision when this window saves.
  for (const next of [false, true]) {
    const storage = await folder(FOLDERS.older), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    const two = await window_(storage,"2");
    await OPS.edit(two,0,run); await OPS.hold(two);
    edit(two,p => RV.setNotes(p,"Kept note"),{fields:true});
    await OPS.olderRelease(one); if (next) await OPS.olderNext(one);
    await save(one); await OPS.deliver(two); await save(two);
    assert.equal(!!two.held.current(),false,"work held here does not reach it");
    const disk = await onDisk(storage), {letter,status} = disk.working;
    assert.deepEqual([letter,status],next ? ["B","draft"] : ["A","released"]);
    assert.deepEqual([...disk.held.get("working")],[]);
    assert.deepEqual(disk.list.filter(r => disk.held.get(r.id).has("tag-2-1")).map(r => r.status),["draft"]);
    const kept = drafts(two.session.project)[0];
    assert.deepEqual([kept.from,kept.notes],["A","Kept note"]);
    assert.match(two.messages.at(-1),/Your unsaved edits to Rev A are kept as a new draft/);
    await one.session.close();
  }
  // A Waffle that leaves dimensions as they are releases the design, then starts the next: the release is shown as it was
  // saved, and in a draft the dimension follows, though no board file changed.
  const follows = WaffleBoardEdit, older = async work => { globalThis.WaffleBoardEdit = undefined; try { return await work(); } finally { globalThis.WaffleBoardEdit = follows; } };
  {
    const storage = await folder(FOLDERS.older,{behind:true});
    const one = await older(() => window_(storage,"1")), two = await window_(storage,"2"), p = two.session.project;
    const shows = async (end, saved) => {
      const at = p.documents.find(d => d.kind === "pcb");
      assert.deepEqual([at.items.find(i => i.id === "base-dimension").points[1][0],(await two.session.savedOwners()).has(at.id)],[end,saved]);
      assert.ok(!two.session.dirty,"what follows is no edit");
    };
    await shows(10,false);
    for (const [step,...now] of [["olderRelease",9,true],["olderNext",10,false]]) {
      await older(async () => { await OPS[step](one); await save(one); });
      await OPS.deliver(two); await shows(...now);
    }
    await one.session.close();
  }
  // It saves a board edited here too. After a merge and Don't Save the dimension still follows, also in the next save.
  {
    const storage = await folder(undefined,{behind:true}), one = await older(() => window_(storage,"1")), two = await window_(storage,"2");
    const run = {tags:0,origin:new Map(),step:0,withdrawn:new Map()};
    await OPS.moveEnd(two,0);
    await older(async () => { await OPS.edit(one,0,run,"track"); await save(one); });
    assert.ok(await OPS.discard(two,0,run));
    checkDimension(two.session.project,"the window");
    await save(two);
    checkDimension({documents:(await onDisk(storage)).saved},"the folder");
    await one.session.close();
  }
  // Work held on a design under no revision does not reach this window's own first draft, parked before it.
  for (const elsewhere of [false, true]) {
    const storage = await folder(), one = await window_(storage,"1"), two = await window_(storage,"2"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(two); await OPS.edit(two,0,run);
    await OPS.edit(one,0,run); await save(one); await OPS.deliver(two);
    assert.deepEqual([two.session.project.revision,drafts(two.session.project).length],[undefined,1]);
    await OPS.hold(two);
    if (elsewhere) { await save(two); await OPS.deliver(one); await OPS.open(one,0); await save(one); await OPS.deliver(two); }
    else await OPS.open(two,0);
    assert.deepEqual([...tagsOf(two.session.project)],["tag-2-1"]);
    assert.deepEqual([!!two.held.current(),two.held.captured()],[false,false]);
    await one.session.close();
  }
  // A window that only opened a parked draft keeps nothing when it follows (the folder holds that design), and says
  // nothing about kept edits.
  {
    const storage = await folder(), one = await window_(storage, "1");
    await OPS.newDraft(one); await OPS.newDraft(one); await OPS.newDraft(one); await save(one); // A, B parked; C open
    const two = await window_(storage, "2");
    await OPS.open(two, 0); // opens A (C parked), no edit
    await OPS.open(one, 0.5); await save(one); // window 1 opens B
    const following = OPS.deliver(two);
    two.session.setParked(true);
    await following;
    assert.ok(two.undo.length, "a parked read does not seal the active project's Undo");
    two.session.setParked(false);
    assert.equal(two.undo.length, 0, "the returning project seals the change read from disk");
    const p = two.session.project;
    assert.equal(RV.working(p).letter, "B");
    assert.deepEqual(RV.list(p).map(r => r.letter).sort(), ["A", "C"], "nothing kept: the folder holds the design window 2 had open");
    assert.doesNotMatch(two.messages.at(-1) || "", /kept/);
    await two.session.close();
  }
  // A window that read only part of the design keeps its edits from the folder's copy of its draft; where the folder
  // holds none (window 1 deleted it), it keeps its draft, refuses to save over the project, and Save a copy follows
  // first and copies the project with its edits kept as a draft, naming the documents it took from the folder.
  {
    const storage = await folder(), one = await window_(storage, "1");
    await OPS.newDraft(one); await OPS.newDraft(one); await save(one); // A parked, B open
    const run = {tags: 100, origin: new Map(), step: 0};
    const two = await window_(storage, "2", {lazy: true});
    await OPS.edit(two, 0, run); // an edit on B's board; the schematic not read
    await OPS.open(one, 0); await save(one); // window 1 opens A: B parked
    two.before.set("manifest", () => { throw Error("Invalid manifest"); });
    await assert.rejects(OPS.deliver(two), /Invalid manifest/);
    assert.ok(two.session.dirty && tagsOf(two.session.project).has("tag-2-101"), "a failed manifest read leaves the original edit in place");
    two.before.set("designFiles", () => OPS.edit(two, 0, run));
    two.before.set("savedOwner", () => OPS.edit(two, 0, run));
    // Window 2 has never opened revision history. Load the store before parking
    // its edit, including the unread schematic from the other window's saved B.
    const lazy = globalThis.WaffleLazy;
    delete globalThis.WaffleRevisionStore;
    globalThis.WaffleLazy = {...lazy, async need(name) {
      assert.equal(name,"WaffleRevisionStore");
      return globalThis.WaffleRevisionStore = RV;
    }};
    try { await two.session.synchronize([], true); }
    finally { globalThis.WaffleLazy = lazy; globalThis.WaffleRevisionStore = RV; }
    let p = two.session.project;
    assert.equal(RV.working(p).letter, "A", "the folder's copy of B gave the documents window 2 had not read");
    const keptTags = drafts(p).map(r => tagsOf(RV.designOf(p, r.id)));
    assert.ok(keptTags.some(tags => tags.has("tag-2-101") && tags.has("tag-2-102") && tags.has("tag-2-103")),
      "the kept draft includes edits during the snapshot and the read of the saved owner");
    // Now the folder deletes the draft window 2 has open, so there is no copy of its unread documents.
    const three = await window_(storage, "3", {lazy: true});
    await OPS.edit(three, 0, {tags: 200, origin: new Map(), step: 0});
    await OPS.newDraft(one); await save(one); // A parked, C open
    edit(one, p => RV.remove(p, RV.find(p, "A").id), {fields: true}); await save(one); // the draft window 3 has open is deleted
    await OPS.deliver(three);
    assert.equal(RV.working(three.session.project).letter, "A", "window 3 keeps its draft: the folder holds no copy of what it did not read");
    await assert.rejects(() => three.session.save({all: true}), /Save a copy/);
    // It does not open a document it never read: the folder's is another draft's now.
    const unread = one.session.project.documents.find(d => d.kind !== "pcb"); // (window 3 never read it)
    await assert.rejects(() => three.session.ensureDocument(unread.id, {purpose: "test"}), /was not opened in this window/);
    const copy = await three.session.copyTo("Copy.waffle");
    assert.ok(copy.plan.some(e => e.path === "Copy.waffle"), "the copy is written");
    const kept = RV.list(three.session.project).find(r => r.status === "draft" && tagsOf(RV.designOf(three.session.project, r.id)).has("tag-3-201"));
    assert.ok(kept, "the copy holds window 3's edit, kept as a draft");
    const keptDesign = RV.designOf(three.session.project, kept.id);
    assert.deepEqual(keptDesign.documents.map(d => d.kind), ["pcb"], "the kept draft holds only what window 3 read: no other draft's schematic");
    assert.match(three.messages.at(-1) || "", /had not opened Schematic, Block, .*so the kept draft does not include them/);
    await two.session.close();
  }
  // The watcher can arrive late, fail on the board, or race a read of the
  // previous schematic. Only the owner actually installed supplies its cursor.
  for (const mode of ["failed","delayed","cancelled"]) {
    const storage = await folder(), one = await window_(storage,"1"), run = {tags:0,origin:new Map(),step:0};
    await OPS.newDraft(one); await save(one);
    const two = await window_(storage,"2",{lazy:true});
    const sheet = one.session.project.documents.find(d => d.kind === "schematic").id;
    let reading, release;
    const phases = [];
    if (mode === "cancelled") {
      const stop = new AbortController();
      two.before.set("owner",() => stop.abort());
      await assert.rejects(two.session.ensureDocument(sheet,{signal:stop.signal}),{name:"AbortError"});
    } else await OPS.edit(two,0,run);
    if (mode === "delayed") {
      const gate = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => two.before.set("owner", () => { resolve(); return gate; }));
      two.before.set("finishRead",() => phases.push("commit"));
      two.session.on((event,detail) => {
        if (event === "loaded" && detail.id === sheet && detail.purpose === "navigation") phases.push("refresh");
      });
      const start = two.session.metrics().reads.length;
      reading = two.session.ensureDocument(sheet);
      await started;
      assert.deepEqual(two.session.metrics().reads.slice(start).map(row => row.path),[two.session.getDocumentRef(sheet).path]);
    }
    await OPS.newDraft(one);
    edit(one,p => p.documents.find(d => d.id === sheet).items.push({kind:"wire",id:"tag-B-only",points:[[0,0],[5,0]]}));
    if (mode === "failed") await OPS.edit(one,0,run);
    await save(one);
    if (mode === "delayed") {
      const following = OPS.deliver(two);
      await new Promise(resolve => setImmediate(resolve));
      release();
      await Promise.all([reading,following]);
      assert.deepEqual(phases,["commit","refresh"],"the editor refreshes after the worker has the new owner");
    } else if (mode === "failed") {
      await assert.rejects(two.session.ensureDocument(sheet),/manifest changed/);
      two.before.set("owner",() => { throw Error("Failed incoming board"); });
      await assert.rejects(OPS.deliver(two),/Failed incoming board/);
      await assert.rejects(two.session.ensureDocument(sheet),/manifest changed/);
      await OPS.deliver(two);
    } else {
      // B's schematic is still unread when this B edit is parked. A cancelled
      // read of A must not substitute A's old bytes for B's saved schematic.
      await OPS.deliver(two); await OPS.edit(two,0,run);
      await OPS.newDraft(one); await save(one); await OPS.deliver(two);
    }
    await two.session.ensureDocument(sheet);
    assert.ok(tagsOf(two.session.project).has("tag-B-only"));
    await save(two);
    const parked = [...(await onDisk(storage)).held.values()].find(tags => tags.has("tag-2-1"));
    assert.equal(parked?.has("tag-B-only"),mode === "cancelled",mode + ": the parked board keeps its own schematic");
    await two.session.close();
  }

}

// A window crashes after another window's save it has not read: what it starts from, what it did, and what the other saved
// meanwhile (it opened a draft without a definition and a sheet used here and deleted the one with them, changed or
// released the open draft, or opened or released a parked one).
const LEFT = [["newDraft", "note"], ["track", "newDraft"], ["track", "release"]];
const OVERTAKEN = [[["newDraft", "newPart", "mirroredPart", "sheetSymbol"], ["part", "sheet", "paste"], ["open", "delete"]],
  [["newDraft"], ["open", "edit", "open"], ["open"]], ...LEFT.map(here => [[], here, ["edit"]]), ...[["note"], ...LEFT].map(here => [[], here, ["edit", "release"]]),
  ...[["note"], ["edit"], ["open", "edit", "open"], ["open", "edit", "release"]].map(here => [["newDraft"], here, ["open", "edit", "release"]])];
function generate(seed, steps, from) {
  const r = rng(seed), weights = from === "older" ? [...WEIGHTS, ...OLDER] : WEIGHTS, total = weights.reduce((n, [, x]) => n + x, 0), ops = [];
  const all = (win, ...names) => { for (const op of names) ops.push({win, op, pick: r()}); }, any = (...list) => list[Math.floor(r() * list.length)];
  const overtaken = (win, n, ...then) => {
    const [start, here, saved] = OVERTAKEN.at(n % OVERTAKEN.length);
    all(win, ...start, "save"); all(1 - win, "deliver"); all(win, ...here); all(1 - win, ...saved, "save"); all(win, ...then);
  };
  if (!(seed % 2)) {
    if (from === "none") all(0, "newDraft");
    overtaken(0, seed / 2 - 2, ...(from === "open" ? ["deliver", "copy"] : ["crash"]));
  }
  for (let i = 0; i < steps; i++) {
    let x = r() * total, op = weights[0][0];
    for (const [name, weight] of weights) { if ((x -= weight) < 0) { op = name; break; } }
    const win = any(0, 1);
    // Often a window reads an edit just saved in the other, and its user presses Undo.
    if (op === "deliver" && r() < 0.5) { all(1 - win, "edit", "save"); all(win, "deliver", "undo"); }
    else if (op === "undo" && r() < 0.5) all(win, any("edit", "moveEnd"), "undo");
    else if (op === "edit" && r() < 0.5) { all(1 - win, "edit", "save"); all(win, "edit"); }
    else if (op === "moveEnd" && r() < 0.5) { all(1 - win, "moveEnd", "save"); all(win, "moveEnd", "save"); }
    else if (op === "read") all(win, "guestEdit", "read");
    // Or a window takes out a definition while the other uses it, and each saves in either order. Half of those that take
    // it out have read the folder since, but perhaps not the document: they copy the project, or are taken to another draft.
    else if (op === "unused") {
      all(win, any("definition", "newPart", "standardPart"), "save"); all(1 - win, "deliver"); if (r() < 0.5) all(1 - win, "read");
      const [out, keeps] = r() < 0.7 ? [win, 1 - win] : [1 - win, win], told = r() < 0.5, next = r();
      all(keeps, any("part", "part", "mirroredPart", "alternate", "standardPart")); if (told) { all(keeps, "save"); all(out, "deliver"); }
      all(out, any("undo", "unused"), any("guestPart", "guestAlternate"));
      if (told && next < 0.3) all(out, "copy");
      else if (told && next < 0.6) { all(keeps, "newDraft", "unused", "save"); all(out, "deliver"); }
      const [first, second] = r() < 0.5 ? [out, keeps] : [keeps, out], lost = r() < 0.3;
      all(first, "save"); if (first === out && r() < 0.4) all(keeps, "deliver", any("copy", "crash"));
      if (lost) all(second, "lose"); all(second, "save"); if (lost) all(second, "giveBack");
      if (r() < 0.3) all(win, "deliver", "unused", "save"); // (perhaps both take it out)
    }
    // Or it leaves the folder's open draft, and a file of the revisions goes before a crash.
    else if (op === "lose" && r() < 0.4) { all(win, "newDraft", "edit", "save", any("relabel", "edit"), any("newDraft", "open"), any("relabel", "edit")); ops.push({win, op, pick: 0.5 + r() / 2}); all(win, "crash", "save", "giveBack"); }
    else if (op === "lose") { all(win, "lose"); all(any(win, 1 - win), any("definition", "newPart", "standardPart"), "save"); if (r() < 0.3) all(any(win, 1 - win), "crash"); if (r() < 0.3) all(win, "relabel"); all(win, "save", "giveBack"); }
    else if (op === "guestDraft") all(win, "note", "guestDraft", "undo");
    // Often a window leaves a draft with a file only it holds before it crashes or is copied, or another save comes first.
    else if (["crash", "copy"].includes(op) && r() < 0.3) all(win, "paste", "newPart", r() < 0.3 ? "open" : "newDraft", op);
    else if (op === "crash" && r() < 0.7) overtaken(win, Math.floor(r() * OVERTAKEN.length), op);
    else if (op === "copy" && r() < 0.7) overtaken(win, Math.floor(r() * OVERTAKEN.length), "deliver", op);
    else all(win, op);
  }
  // Every second run has a session from the start, in a window that has not read the whole project. The others start with
  // a crash or a copy.
  if (seed % 2) ops.unshift({win: from === "open" ? 1 : 0, op: "share", pick: 0});
  // Each window of an open folder starts with revisions on, saved (a draft open, as both windows read it).
  return from !== "open" ? ops : [{win: 0, op: "newDraft", pick: 0}, {win: 0, op: "save", pick: 0}, {win: 1, op: "deliver", pick: 0}, ...ops];
}
// Shrink a failing sequence: drop steps while it still fails the same way.
async function shrink(ops, message, from) {
  let best = ops;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = best.length - 1; i >= 0; i--) {
      const trial = best.filter((_, j) => j !== i);
      try { await run(trial, {from}); }
      catch (error) { if (error.message.split(/[:\n]/)[0] === message.split(/[:\n]/)[0]) { best = trial; changed = true; } }
    }
  }
  return best;
}
const named = list => list.map(([win, op, pick = 0]) => ({win, op, pick}));
// (Window 1 is 0, window 2 is 1.)
const FIXED = {
  "both windows relabel while a board conflict is open": named([[0,"newDraft"],[0,"save"],[1,"deliver"],[0,"edit"],[0,"save"],
    [1,"edit"],[1,"deliver"],[0,"relabel",0.78],[0,"save"],[1,"relabel",0.39],[1,"save"]]),
  "a release overtakes an outstanding board conflict": named([[0,"newDraft"],[0,"save"],[1,"deliver"],[0,"edit"],[1,"edit"],
    [0,"save"],[1,"deliver"],[0,"release"],[0,"save"],[1,"save"]]),
  "a new draft started in another window, then Undo there": named([[0, "newDraft"], [0, "edit"], [0, "newDraft"], [0, "open", 0], [0, "save"],
    [1, "deliver"], [0, "open", 0], [0, "save"], [1, "deliver"], [1, "newDraft"], [1, "edit"], [1, "save"], [0, "deliver"], [0, "undo"], [0, "save"], [1, "deliver"]]),
  "both windows switch at about the same time": named([[0, "newDraft"], [0, "newDraft"], [0, "newDraft"], [0, "save"], [1, "deliver"],
    [1, "edit"], [1, "open", 0.99], [0, "open", 0.5], [0, "save"], [1, "deliver"], [1, "save"]]),
  "Undo after a change read from disk": named([[0, "newDraft"], [0, "save"], [1, "deliver"], [1, "edit", 0.11], [1, "save", 0.98], [0, "deliver", 0.57],
    [1, "edit", 0.80], [1, "undo", 0.56], [0, "undo", 0.36], [0, "save", 0.58], [1, "deliver", 0.13]]),
  // (Window 2's edit to A must not land in Rev C, started from B in window 1: it is kept in a draft of its own.)
  "a new draft from another revision in another window": Object.assign(named([[0, "newDraft"], [0, "newDraft"], [0, "open", 0], [0, "save"], [1, "deliver"],
    [1, "edit"], [0, "startFrom", 0], [0, "save"], [1, "deliver"]]), {after: async wins => {
    const p = wins[1].session.project, mine = "tag-2-1";
    assert.equal(RV.working(p).letter, "C", "window 2 shows the folder's open draft");
    assert.ok(!tagsOf(p).has(mine), "window 2's edit to Rev A is not in Rev C");
    assert.ok(RV.list(p).some(r => tagsOf(RV.designOf(p, r.id)).has(mine)), "it is kept as a draft");
  }}),
  // (Both windows release Rev A without an ID. Window 2 follows the folder's: another design under the same label and status.)
  "a session on a release the other window's replaces": Object.assign(named([[1, "olderRelease"], [1, "share"], [0, "edit"], [0, "olderRelease"], [0, "save"], [1, "deliver"]]),
    {from: "older", after: wins => assert.ok(wins[1].shared && !inSession(wins[1]), "the session ends with the design it shared")}),
  ...Object.fromEntries([["newPart", "newPart"], ["newPart", "part"], ["sheet", "newPart"], ["sheet", "sheet"]].map(([held, behind]) => ["a " + behind + " right behind the removal of what held a " + held + " the host has undone",
    named([[0, "share"], [0, held], [0, "guestEdit", 0.9], [0, "undo"], [0, "save"], [1, "deliver"], [1, "read", 0.9], [1, "remove"], [1, "save"], [0, behind], [0, "undo"]])])),
  "a part right behind the return of a sheet the host has undone": named([[0, "share"], [0, "sheet"], [0, "save"], [1, "deliver"], [1, "read", 0.9], [1, "sheet"],
    [0, "undo"], [0, "save"], [1, "save"], [0, "deliver", 0.9], [0, "read", 0.9], [0, "newPart"], [0, "undo"]]),
  "a sheet edited and saved in one draft, then shown as another draft has it": Object.assign(named([[1, "newDraft"], [0, "sheet"], [0, "save"], [1, "deliver"], [1, "newDraft"], [1, "sheet"], [1, "save"], [1, "sheet"], [1, "open"], [1, "open"]]), {from: "older"}),
  ...Object.fromEntries(["sheet", "board"].map(what => ["a " + what + " left with its draft, brought back, and changed", named([[0, "newDraft"], [0, "newDraft"], [0, what], [0, "save"], [0, "open"], [0, "open"], [0, "save"], [0, "move", 0.99], [0, what], [0, "save"]])])),
  "a sheet brought back with its draft while the other window saved it": named([[0, "newDraft"], [0, "newDraft"], [0, "open"], [0, "sheet"], [0, "save"], [1, "deliver"], [1, "read", 0.9], [1, "sheet"], [1, "save"], [0, "sheet"], [0, "open"], [0, "open"], [0, "save"]]),
  "a sheet made and saved here that the other window then changes": named([[0, "sheet"], [0, "save"], [1, "deliver"], [1, "read", 0.9], [1, "sheet"], [1, "save"], [0, "sheet"], [0, "save"]]),
  "a guest places a part of a definition the host deletes": named([[0, "share"], [0, "definition"], [0, "save"], [0, "unused", 0.9], [0, "guestPart", 0.9], [0, "save"], [0, "definition"], [0, "unused", 0.9], [0, "guestAlternate", 0.9], [0, "save"]]),
  "Undo and an edit right behind the two ends of a dimension moved apart": named([[0, "share"], [0, "moveEnd"], [0, "undo"], [0, "moveEnd"], [0, "edit"], [0, "save"], [0, "undo"]]),
  "a move of what the guest holds right behind an edit": named([[0, "share"], [0, "edit"], [0, "move"], [0, "undo"]]),
  "a part placed again on a draft that does not have its definition": named([[0, "newDraft"], [0, "newDraft"], [0, "save"], [1, "deliver"], [1, "newPart"], [1, "save"],
    [0, "deliver"], [0, "open"], [0, "save"], [1, "deliver"], [1, "part"], [1, "save"]]),
  "a draft with an unsaved image opened again as the folder has it": named([[0, "newDraft"], [0, "newDraft"], [0, "save"], [1, "deliver"], [0, "image"], [0, "open"], [0, "open"],
    [1, "note"], [1, "save"], [0, "deliver"], [0, "save"]]),
  "a part undone after a review, its board read again, and placed again": named([[1, "edit"], [0, "edit"], [0, "save"], [1, "newPart"], [1, "save"], [1, "undo"], [1, "newDraft"], [1, "part"], [1, "save"]]),
  "a definition a save left out, then the board read again": named([[0, "newDraft"], [0, "newDraft"], [0, "save"], [1, "deliver"], [0, "newPart"], [0, "save"],
    [1, "deliver"], [1, "open"], [1, "save"], [1, "newDraft"]]),
  "a copy once the folder is again as this window read it": Object.assign(named([[1, "relabel", 0.31], [0, "definition"], [0, "save"], [1, "deliver"], [0, "undo"], [0, "save"], [1, "copy"]]), {from: "older"}),
  "a definition of a draft both windows left": named([[0, "newDraft"], [1, "definition"], [1, "save"], [0, "save"], [0, "startFrom", 0.22], [1, "open", 0.31], [1, "open", 0.34], [0, "save"], [1, "deliver"], [0, "newDraft"], [1, "open", 0.28]]),
  "a definition both windows place": named([[0, "newDraft"], [0, "save"], [1, "deliver"], [0, "standardPart"], [1, "standardPart"]]),
  "a crash while a definition used here is lost": Object.assign(named([[0, "read", 0.9], [0, "newPart"], [0, "save"], [0, "track"], [0, "part"], [0, "lose", 0.51], [0, "crash"], [0, "save"]]), {from: "none"}),
  "a crash while a definition is damaged, recovered as a copy": named([[1, "newDraft"], [1, "save"], [1, "newPart"], [1, "save"], [1, "newDraft"], [1, "lose", 0.535], [1, "crash"]]),
  "a crash while the file of a parked draft is lost": named([[0, "newDraft"], [0, "track"], [0, "newDraft"], [0, "save"], [0, "track"], [0, "lose", 0.51], [0, "crash"], [0, "save"]]),
  "a crash while the file the parked open draft of the folder needs is lost": named([[0, "newDraft"], [0, "newDraft"], [0, "track"], [0, "save"], [0, "newDraft"], [0, "track"], [0, "lose", 0.51], [0, "crash"], [0, "save"]]),
  "a crash while the file of a draft is lost whose label another has now": named([[0, "newDraft"], [0, "newDraft"], [0, "save"], [0, "relabel", 0.63], [0, "relabel", 0.1], [0, "lose", 0.51], [0, "crash"], [0, "save"]]),
  "a release and a crash while the file of the revisions is lost": named([[0, "newDraft"], [0, "track"], [0, "newDraft"], [0, "track"], [0, "newDraft"], [0, "save"], [0, "open", 0.6], [0, "release"], [0, "lose", 0.51], [0, "crash"], [0, "copy"], [0, "save"]]),
  ...Object.fromEntries([["released", ["release"]], ["parked again", ["note", "track", "open"]]].map(([how, then]) => ["a crash while the file is lost that a draft " + how + " here needs",
    named([[0, "newDraft"], [0, "newDraft"], [0, "newPart"], [0, "open"], [0, "save"], [0, "open"], ...then.map(op => [0, op]), [0, "lose", 0.51], [0, "crash"], [0, "save"]])])),
  "a release of a new draft and a crash while the file it needs is lost": named([[0, "newDraft"], [0, "newDraft"], [0, "track"], [0, "save"], [0, "newDraft"], [0, "remove", 0.1], [0, "release"], [0, "lose", 0.51], [0, "crash"], [0, "save"]]),
  "a crash while the file is lost that the folder's open draft without an ID needs": Object.assign(named([[0, "olderRelease"], [0, "olderNext"], [0, "track"], [0, "save"], [0, "startFrom", 0.86], [0, "lose", 0.877], [0, "crash"]]), {from: "older"}),
  "a crash while the file is lost of a draft only this window has": named([[0, "newDraft"], [0, "newPart"], [0, "newDraft"], [0, "remove"], [0, "save"], [0, "startFrom", 0], [0, "track"], [0, "newDraft"], [0, "lose", 0.7], [0, "crash"], [0, "save"], [0, "giveBack", 0.6]]),
  "a release of the folder's open draft and a crash while the file it needs is lost": named([[0, "newDraft"], [0, "newDraft"], [0, "track"], [0, "save"], [0, "undo", 0.9], [0, "release"], [0, "newDraft"], [0, "lose", 0.51], [0, "crash"], [0, "save"]]),
  ...Object.fromEntries([["new draft", ["newDraft", "save", "open"]], ["release", ["release"]]].map(([what, then]) => ["a " + what + " in a window opened while a 3D model is lost",
    named([[0, "newDraft"], [0, "newPart"], [0, "newDraft"], [0, "save"], [0, "lose", 0.99], [0, "crash"], ...then.map(op => [0, op, 0.99]), [0, "save"]])])),
  "a draft kept while a 3D model is lost": named([[0, "newDraft"], [0, "newPart"], [0, "newDraft"], [0, "save"], [1, "deliver"], [0, "track"], [0, "newDraft"], [0, "lose", 0.99], [1, "newDraft"], [1, "save"], [0, "deliver"], [0, "save"]]),
  "a copy while the file of the revisions is lost": named([[0, "newDraft"], [0, "newDraft"], [0, "sheet"], [0, "open"], [0, "save"], [0, "lose", 0.51], [0, "copy"]]),
  "a relabel after a definition was placed while the board was lost": Object.assign(named([[1, "lose", 0.38], [1, "newPart"], [1, "save"], [1, "relabel", 0.28]]), {from: "older"}),
  "a definition placed again whose file is lost": Object.assign(named([[0, "standardPart"], [1, "standardPart"], [1, "save"], [0, "lose", 0.56], [0, "save"]]), {from: "none"}),
  "an alternate of a definition the other window undoes": named([[0, "standardPart"], [0, "save"], [1, "deliver"], [1, "alternate"], [0, "undo"], [1, "save"]]),
  ...Object.fromEntries(["copy", "crash"].map(then => ["an alternate of a definition the folder no longer has, then a " + then, named([[0, "standardPart"], [0, "save"], [1, "deliver"], [1, "read", 0.9], [1, "alternate"], [0, "undo"], [0, "save"], [1, "deliver"], [1, then]])])),
  "a mirrored copy of a definition the other window undoes": named([[1, "newPart"], [1, "save"], [0, "deliver"], [0, "mirroredPart"], [1, "undo"], [1, "save"], [0, "save"]]),
  "a mirrored copy on a sheet this window has not read": Object.assign(named([[0, "newPart", 0.9], [0, "save", 0.9], [1, "deliver"], [1, "read", 0.9], [1, "track"], [1, "mirroredPart"], [1, "save", 0.9], [0, "undo", 0.9], [0, "save", 0.9]]), {from: "none"}),
  ...Object.fromEntries([["lost", 0.11], ["damaged", 0.115]].map(([how, pick]) => ["a definition deleted while a " + how + " sheet uses it",
    Object.assign(named([[0, "read", 0.9], [0, "mirroredPart"], [0, "save"], [1, "lose", pick], [1, "newDraft"], [1, "unused"], [1, "save"]]), {from: "none"})])),
  // (The first save of window 2 has the dimension that followed; its second leaves the board out, and must find the part there.)
  "a definition taken out once the other window placed it": Object.assign(named([[1, "definition"], [1, "save"], [0, "read", 0.9], [0, "part"], [1, "unused"], [0, "save"], [1, "save"]]), {from: "none"}),
  "only the board saved, with a definition placed before": named([[0, "definition"], [0, "part"], [0, "saveBoard"]]),
  "only the board saved, of a draft the folder does not have open": named([[0, "newDraft"], [0, "newDraft"], [0, "save"], [0, "undo"], [0, "part"], [0, "saveBoard"], [1, "open", 0.6], [1, "save"]]),
  "a draft kept with a sheet of the name another has": named([[0, "newDraft"], [0, "save"], [1, "deliver"], [1, "sheet"], [0, "sheet"], [0, "save"], [1, "deliver"], [0, "newDraft"], [0, "save"], [1, "deliver"], [1, "save"]]),
  "a draft kept without a sheet never read": named([[0, "newDraft"], [0, "save"], [1, "deliver"], [1, "note"], [0, "newPart"], [0, "newDraft"]]),
  "a draft kept with a new sheet this window never read": named([[0, "newDraft"], [0, "save"], [1, "deliver"], [1, "track"], [1, "sheet"], [0, "sheetSymbol"], [0, "definition"], [0, "sheet"], [0, "sheet"], [0, "save"], [0, "newDraft"], [0, "save"]]),
  "a draft kept without a sheet never read, whose name another has now": named([[0, "newDraft"], [0, "sheet"], [0, "save"], [1, "deliver"], [1, "track"], [0, "undo"], [0, "sheet"], [0, "newDraft"], [0, "save"]]),
  "a draft kept after a definition was undone that a sheet never read uses": named([[0, "newDraft"], [0, "save"], [1, "deliver"], [1, "standardPart"], [1, "save"], [0, "deliver"], [0, "track"], [0, "part"], [1, "undo", 0.9], [0, "newDraft"]]),
  "a model of a definition the folder no longer has": named([[0, "newPart"], [0, "save"], [1, "deliver"], [0, "undo"], [0, "save"], [1, "read"]]),
  "a crash with a pasted image in another draft": named([[0, "newDraft"], [0, "newDraft"], [0, "paste"], [0, "open"], [0, "crash"]]),
  "a crash of a released window": Object.assign(named([[1, "release"], [1, "crash"]]), {from: "older"}),
  "a crash after the other window released the draft edited here": Object.assign(named([[0, "newDraft"], [0, "newDraft"], [0, "save"], [0, "open"], [0, "edit"], [0, "open", 0.5], [1, "open", 0.73], [1, "release"], [1, "save"], [0, "crash"]]), {from: "none"}),
  "a crash after the other window saved over a release without an ID": Object.assign(named([[0, "share"], [0, "edit", 0.36], [0, "guestEdit", 0.47], [1, "olderRelease"], [0, "save"], [1, "deliver"], [0, "newDraft"], [0, "save"], [0, "release"], [1, "save"], [0, "crash"], [0, "save"]]), {from: "older"}),
  "a guest's alternate of a definition the host undoes": Object.assign(named([[1, "share", 0.9], [1, "standardPart", 0.9], [1, "save"], [1, "undo", 0.9], [1, "guestAlternate", 0.9]]), {from: "older"}),
  "a copy of a folder as another program left it": named([[0, "copy"]]),
  "a crash after an older Waffle released a line that had followed": Object.assign(named([[0, "share"], [0, "guestEdit", 0.92], [0, "olderRelease"], [0, "crash", 0.66]]), {from: "older"}),
  "a pasted image after a review": named([[0, "read"], [1, "read"], [1, "paste"], [0, "image"], [0, "save"], [1, "review"], [1, "save"]]),
  "an unsaved image moved after a review": named([[0, "read"], [1, "read"], [1, "image"], [0, "image"], [0, "save"], [1, "review"], [1, "move", 0.9], [1, "save"]]),
};

require("../support/async-suite.cjs")(async () => {
  // OPS='[[window, op, pick], …]' replays one sequence step by step (windows 0 and 1), for a shrunk failure.
  if (process.env.OPS) { await run(named(JSON.parse(process.env.OPS)), {log: true, from: process.env.FOLDER}); console.log("ok"); return; }
  loss.share = Number(process.env.LOSSES || 0); loss.seed = Number(process.env.SEED || 1);
  await scenarios();
  for (const [name, ops] of Object.entries(FIXED)) {
    try { await run(ops, {after: ops.after, from: ops.from}); }
    catch (error) { console.log("FAIL " + name + ": " + error.message + "\n  " + (error.steps || []).join("\n  ")); throw error; }
  }
  const steps = Number(process.env.STEPS || 24), seeds = process.env.SEED ? [Number(process.env.SEED)] : Array.from({length: Number(process.env.SEEDS || 24)}, (_, i) => i + Number(process.env.SEED_FROM || 1));
  // (And some with the worker lost now and then.)
  const lossy = loss.share || process.env.SEED ? [] : [1, 2, 3, 4, 5, 6];
  for (const [seed, share] of [...seeds.map(seed => [seed, loss.share]), ...lossy.map(seed => [seed, 0.3])]) for (const from of Object.keys(FOLDERS)) {
    const ops = generate(seed, steps, from);
    Object.assign(loss, {seed, share});
    try { await run(ops, {from}); }
    catch (error) {
      const small = await shrink(ops, error.message, from);
      let detail = "";
      try { await run(small, {log: true, from}); } catch (e) { detail = e.message; }
      throw Error("seed " + seed + (share ? " with losses" : "") + " from " + from + ": " + error.message + "\nshrunk to " + small.length + " steps (" + detail + "):\n  " +
        small.map(s => "window " + (s.win + 1) + " " + s.op + (s.pick ? " " + s.pick.toFixed(2) : "")).join("\n  "));
    }
  }
  if (seeds.length >= 24) for (const [what, n] of Object.entries(seen)) assert.ok(n, "no run had: " + what);
  if (seeds.length >= 24) assert.ok(ended.copyOnly <= seeds.length, "most runs go on to the end");
  console.log("folder-drafts-two-windows: ok (" + Object.keys(FIXED).length + " fixed sequences, " + seeds.length + " seeds from each of " + Object.keys(FOLDERS).length + " folders, " + steps + " steps; " + ended.copyOnly + " ended at a copy; " + Object.entries(seen).map(([what, n]) => n + " " + what).join(", ") + ")");
});
