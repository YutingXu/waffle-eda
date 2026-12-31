"use strict";
// Real editor entry points with real session/codec and an in-memory native host (LinkeDOM).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const {Worker} = require("node:worker_threads"), {execFileSync} = require("node:child_process"); const {setup} = require("../integration/integration.cjs");
const H = require("../support/project-test.cjs"), {te, td, sha256: hash, applySplice, withGlobals} = H;
require("../support/async-suite.cjs")(async () => {
  const {document, window} = await setup({demo: false, coldScripts: ["packages/connectivity/connectivity.js", "packages/pcb-editing/pcb-draw.js"]});
  await WaffleLazy.need(["WaffleFormat2Closure", "WaffleAI"]); const C = WaffleFormat2, M = WaffleFormat2Model, NH = WaffleNavHost, native = WaffleHost;
  const writes = [], reads = [], acks = [], readGroups = [], closed = [], sentPlans = [], paths = new Map();
  let leases = 0, refuseBatch = false, cancelWrite = false, lastPlan, rejectTableProof = false;
  const benchTables = process.argv.includes("--benchmark-table-save"), manifest = "Folder.waffle";
  const entry = {grant: "root", manifest, name: "Folder"}, owner = {formatVersion: "2.0", kind: "project", name: "Folder", id: "abc", entryDocument: "sheet"};
  const mkRef = (id, name, kind) => ({kind: "document", id, docKind: kind, name, path: name + (kind === "pcb" ? ".wpcb" : ".wsch")});
  const sheet = mkRef("sheet", "One", "schematic"), board = mkRef("board", "Two", "pcb"); paths.set(manifest, C.serialize(C.create(owner, [sheet, board])));
  for (const ref of [sheet, board]) paths.set(ref.path, C.serialize(M.createDocument({...Waffle.sheet(ref.docKind, ref.name), id: ref.id,
    items: [{kind: "netlabel", id: "name-" + ref.id, x: 1.27, y: 2.54, text: "Design"}, ...(ref.docKind === "pcb" ? [
      {kind: "track", id: "track-a", layer: "Top", width: .2, net: "N", points: [[0, 0], [1, 0]]},
      {kind: "track", id: "track-b", layer: "Top", width: .2, net: "N", points: [[5, 0], [6, 0]]},
      {kind: "graphic", id: "left-behind", layer: "Mechanical", width: .1, points: [[1, 0], [4, 0]],
        dimension: {type: "aligned", offset: 2, refs: [{id: "track-a", vertex: 1, at: [1, 0]}, {id: "track-b", vertex: 0, at: [4, 0]}]}}
    ] : [])]})));
  const workerPool = globalThis.WaffleWorkerPool;
  const WORKER_SHIM = `const {workerData,parentPort}=require("node:worker_threads"),{dirname,resolve}=require("node:path");
    globalThis.self=globalThis; globalThis.importScripts=(...fs)=>{for(const f of fs){const x=require(resolve(dirname(workerData.entry),f));if(f==="../vendor/cfb.min.js")globalThis.CFB=x;}};
    globalThis.postMessage=(r,t)=>parentPort.postMessage(r,t); require(workerData.entry); parentPort.on("message",d=>globalThis.onmessage({data:d}));`;
  function startWorker(name) {
    const worker = new Worker(WORKER_SHIM, {eval: true, workerData: {entry: path.join(__dirname, "../../app", name)}});
    const browser = {postMessage(msg, ...args) {
      if (name === "shell/loader-workers/folder-project-worker.js" && msg.op === "plan") {
        sentPlans.push(msg.changes.map(({id, put, tableCells}) => ({id, owners: put.length, cells: tableCells?.length ?? 0})));
        if (rejectTableProof && msg.changes.some(c => c.tableCells?.length)) {
          rejectTableProof = false; msg = {...msg, changes: msg.changes.map(c => c.tableCells?.length ? {...c, tableBase: "stale-proof"} : c)};
        }
      }
      worker.postMessage(msg, ...args);
    }, terminate: () => worker.terminate()};
    worker.on("message", data => browser.onmessage?.({data})); worker.on("error", error => browser.onerror?.(error)); return browser;
  }
  globalThis.WaffleWorkerPool = {...workerPool, script: n => n === "shell/loader-workers/folder-project-worker.js" ? startWorker(n) : workerPool.script(n),
    get: (n, ...a) => n === "calculations" ? {run: async task => WaffleCalculationGraph.task(task)} : workerPool.get(n, ...a)};
  globalThis.Worker = function () { return startWorker("packages/translator-worker/import-worker.js"); };
  Object.assign(native, {
    open: async () => [{name: manifest, folderProject: entry}], finishedOpening: ok => acks.push(ok),
    folderReadLease: async () => ({lease: "reader-" + ++leases}), folderRelease: async () => {}, folderAdopt: async () => true,
    folderClose: async ({grant}) => closed.push(grant), folderLocalState: async () => ({}), async folderRead({lease, paths: list}) {
      readGroups.push({lease, paths: list}); if (refuseBatch && list.length > 1) throw Error("Mock native aggregate read byte limit.");
      if (list.some(p => !paths.has(p))) throw Error("A project member is missing.");
      reads.push(...list); return {files: list.map(p => ({path: p, bytes: paths.get(p), sha256: hash(paths.get(p)), length: paths.get(p).length}))};
    }, async folderCommit({plan}) {
      if (cancelWrite) { cancelWrite = false; throw Error("Cancelled write"); } lastPlan = plan; writes.push(plan.map(r => r.path)); const hashes = {};
      for (const item of plan) {
        const prev = paths.get(item.path); assert.equal(item.expected, prev ? hash(prev) : null);
        const bytes = te.encode(applySplice(td.decode(prev), item.splice.edits)); hashes[item.path] = hash(bytes); paths.set(item.path, bytes);
      }
      return {saved: true, transaction: "txn", hashes};
    }
  });
  const statusText = () => document.getElementById("status").textContent; const until = (f, msg) => H.until(f, () => msg + "; " + statusText(), 4000, 10);

  // 1. Cancelled drop, stale into-open, and WaffleNativeMemberUI open races.
  const initialPower = WafflePower.state(); WafflePower.host({occluded: true}); await WaffleLazy.need("WaffleEditorFiles");
  {
    const lazy = WaffleLazy, files = [{name: "board.gbr", arrayBuffer: async () => new ArrayBuffer(0)}]; let stale = false, views = 0;
    for (const cancel of [true, false]) await withGlobals({WaffleLazy: {...lazy, async need(n) { assert.equal(n, "WaffleGerberViewer"); stale = cancel; return {open() { views++; }}; }}},
      async () => {
        stale = false; const ok = await WaffleEditorFiles.open(files, {current() { if (stale) throw Object.assign(Error("drop cancelled"), {code: "cancelled"}); }}, {host: NH, info() {}});
        assert.equal(ok, !cancel);
      });
    assert.equal(views, 1);
    const bytes = paths.get(sheet.path), file = {name: sheet.path, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer}, before = NH.project().documents.length, msgs = [];
    assert.equal(await WaffleEditorFiles.open([file], {into: true, documentCurrent: () => false}, {host: NH, info: m => msgs.push(m)}), false);
    assert.match(msgs.join(" "), /project changed/i); assert.equal(NH.project().documents.length, before); document.querySelector("dialog[open]")?.close();
    const ui = await WaffleLazy.need("WaffleNativeMemberUI"), comp = {id: "lib", name: "Loose component", prefix: "R"}, libFile = new File([C.serialize(M.createLibrary(comp))], "Loose.wlib");
    let folder, loads = 0; const host = {fileSession: () => folder, folderProject: () => folder, project: NH.project, info() {}};
    for (const change of ["open", "load", "none"]) {
      const opened = await ui.open(libFile, {host, async openFolder({standalone}) {
        const other = {standalone: {...standalone}, ensureDocument: () => assert.fail("read replacement folder")};
        folder = change === "open" ? other : {standalone, async ensureDocument(id) { assert.equal(id, comp.id); loads++; if (change === "load") folder = other; return comp; }};
        return true;
      }});
      assert.equal(opened, change === "none"); const dialog = [...document.querySelectorAll("dialog[open]")].find(d => d.textContent.includes(comp.name));
      assert.equal(!!dialog, opened); dialog?.close();
    }
    assert.equal(loads, 2);
  }

  // 2. Normal File Open, lazy PCB hydration, saved closure, board materialization, scoped Save, Undo, AI proposal, outside reload.
  document.querySelector('[data-action="open"]').click(); await until(() => acks.length, "File Open acknowledged");
  assert.deepEqual([acks, !!NH.folderProject(), NH.currentId(), reads.slice(0, 2), NH.doc().items[0].text, NH.doc().items[0].x, NH.doc().items[0].y],
    [[true], true, sheet.id, [manifest, sheet.path], "Design", 1.27, 2.54]);
  const session = NH.folderProject();
  assert.deepEqual([session.loadedDocument(board.id), WaffleLazy.boardRenderers({documents: [{kind: "pcb", id: board.id}]}).includes("WaffleConnectivity"),
    globalThis.WaffleConnectivity, globalThis.WafflePCBDraw], [undefined, false, undefined, undefined]);
  {
    const power = WafflePower.state(), savedSnap = () => session.requireClosure({purpose: "explicit saved verification", saved: true}); WafflePower.host({occluded: true});
    try {
      const start = readGroups.length, saved = await savedSnap(), first = readGroups.slice(start), group = first.find(c => c.paths.length > 1);
      assert.deepEqual(new Set(group?.paths), new Set([sheet.path, board.path]));
      assert.ok(first.every(c => c.lease === group.lease) && saved.project.documents.length === 2 && NH.currentId() === sheet.id);
      refuseBatch = true; const again = await savedSnap(); assert.deepEqual([again.version, again.project], [saved.version, saved.project]);
      const orig = paths.get(board.path); paths.delete(board.path); try { await assert.rejects(savedSnap(), /member is missing/); } finally { paths.set(board.path, orig); }
    } finally { refuseBatch = false; WafflePower.host({occluded: power.occluded}); }
  }
  let atMat; const stopLoad = session.on((ev, d) => { if (ev === "loaded" && d.id === board.id) atMat = {selected: NH.currentId(), solver: globalThis.WaffleConnectivity}; });
  await NH.selectDocument(board.id); stopLoad(); assert.ok(atMat?.selected === sheet.id && typeof atMat?.solver?.inspectFull === "function" && NH.currentId() === board.id);
  assert.deepEqual([NH.doc().items.find(i => i.id === "left-behind").points, session.modified(board.id), session.dirty, NH.isDirty(), NH.undoSteps().history.length],
    [[[1, 0], [5, 0]], false, false, false, 0]);
  const graph = NH.view().boardConnectivity(NH.doc(), NH.defs()); assert.deepEqual([graph, graph.airwires.length], [atMat.solver.inspectFull(NH.doc(), NH.defs()), 1]);
  WafflePower.host({occluded: initialPower.occluded});
  const item = NH.doc().items[0]; NH.edit(() => { item.text = "Changed"; }, "Edit label", [item.id], {documents: [board.id], items: [item.id]});
  const docs = NH.project().documents, other = docs.findIndex(d => d.id === sheet.id), own = Object.getOwnPropertyDescriptor(docs, other);
  let unrelated = 0, readerRefreshes = 0; const wasOcc = WafflePower.state().occluded; WafflePower.host({occluded: true});
  NH.flushChrome(); await Promise.resolve(); assert.equal(session.modified(board.id), true);
  Object.defineProperty(docs, other, {configurable: true, get() { unrelated++; throw Error("Visited unrelated sheet"); }});
  const stopRR = NH.on("saved-write-pending", pending => { if (pending) { readerRefreshes++; NH.moduleLoaded("WaffleStackup"); } });
  try { assert.equal(await NH.saveProject(), true); } finally { stopRR(); Object.defineProperty(docs, other, own); WafflePower.host({occluded: wasOcc}); }
  assert.deepEqual([readerRefreshes, unrelated, writes, session.dirty], [1, 0, [[board.path]], false]);
  {
    const view = NH.view(), pending = view.saveWritePending, states = []; view.saveWritePending = f => { states.push(f); pending(f); };
    try {
      NH.edit(() => { item.text = "Abandoned"; }, "Before cancel", [item]); cancelWrite = true; const result = NH.saveProject(); assert.equal(states[0], true);
      assert.deepEqual([await result, states.at(-1), session.modified(board.id), writes], [false, false, true, [[board.path]]]);
      NH.act("undo"); assert.equal(item.text, "Changed"); await until(() => !session.modified(board.id), "undo returns to durable row");
    } finally { view.saveWritePending = pending; }
  }
  NH.act("undo"); assert.deepEqual([NH.doc().items[0].text, session.modified(board.id)], ["Design", true]);
  await NH.saveAll(); assert.deepEqual(writes, [[board.path], [board.path]]); assert.match(td.decode(paths.get(board.path)), /"text":"Design"/);
  const project = NH.project(), edited = structuredClone(project), origSheet = paths.get(sheet.path); edited.documents.find(d => d.id === board.id).items[0].text = "Proposal value";
  const saved = await NH.requireProjectClosure({saved: true, purpose: "proposal"});
  const {proposal} = WaffleProposal.build(project, edited, {source_sha256: saved.version, allowV1: false}); proposal.format2_base = {project_id: project.id};
  const reviewers = {folderProject: session, project, currentProject: NH.project, defs: NH.defs(), edit: NH.edit}; await WaffleAI.prepareFolderProposal(reviewers, proposal);
  const savedSheet = M.parse(origSheet, {kind: "schematic"}); paths.set(sheet.path, C.serialize(C.edit(savedSheet, {put: [{...savedSheet.get("name-sheet"), text: "New saved sibling"}]})));
  await assert.rejects(WaffleAI.prepareFolderProposal(reviewers, proposal), /saved project changed/i); assert.equal(NH.doc().items[0].text, "Design");
  paths.set(sheet.path, origSheet); await WaffleAI.prepareFolderProposal(reviewers, proposal);
  assert.deepEqual([WaffleAI.apply(reviewers, proposal), NH.doc().items[0].text], [1, "Proposal value"]);
  NH.act("undo"); assert.equal(NH.doc().items[0].text, "Design"); await until(() => !session.dirty, "Undo clears dirty"); const disk = M.parse(paths.get(board.path), {kind: "pcb"});
  paths.set(board.path, C.serialize(C.edit(disk, {put: [{...disk.get("name-board"), text: "External edit"}]})));
  let rereads = 0; NH.on("reread", () => rereads++); await session.synchronize([board.path]); assert.ok(rereads);
  rereads = 0; NH.moduleLoaded("WaffleStackup"); assert.equal(rereads, 1); rereads = 0; NH.edit(() => {}, "Nothing"); assert.equal(rereads, 0);
  NH.act("undo"); assert.deepEqual([NH.doc().items[0], item.text, NH.isDirty()], [item, "External edit", false]);
  {
    const settings = () => M.parse(paths.get(manifest), {kind: "project"}); NH.edit(() => { NH.project().units = "mil"; }, "Units"); await NH.saveAll();
    const s = settings(), units = [...s.records()].find(r => r.kind === "projectSetting" && r.key === "units"); assert.ok(units);
    paths.set(manifest, C.serialize(C.edit(s, {remove: [units.id], put: [{...units, id: "future-setting", key: "futureSetting"}]})));
    await session.synchronize([manifest]); assert.deepEqual([Object.hasOwn(NH.project(), "units"), NH.project().futureSetting], [false, "mil"]);
    NH.edit(() => { NH.project().description = "Edited here"; }, "Description"); await NH.saveAll();
    assert.deepEqual([...settings().records()].filter(r => r.kind === "projectSetting").map(r => r.key).sort(), ["description", "futureSetting"]);
  }

  // 3. Forward-compatible additive 2.1 transaction.
  const additive = JSON.parse(fs.readFileSync(path.join(__dirname, "../../native/tests/folder-transaction/additive.json"), "utf8"));
  for (const [n, t] of Object.entries(additive.files)) paths.set(n, te.encode(t)); const beforeAdd = reads.length; rereads = 0;
  assert.equal(await NH.openFiles([{name: additive.manifest, folderProject: {grant: "additive", manifest: additive.manifest, name: "Forward sensor"}}]), true);
  const sense = NH.doc().items[0]; assert.ok(rereads); assert.deepEqual([sense.x, sense.y, sense.text], [0.001, 0.002, "SENSE"]);
  NH.edit(() => Object.assign(sense, {x: 0.0011, y: 0.0022, text: "DRIVE"}), "Edit label", [sense.id], {documents: [NH.currentId()], items: [sense.id]});
  assert.equal(await NH.saveProject(), true); assert.deepEqual(writes.at(-1), [additive.member]);
  const moved = additive.files[additive.member], rowOffset = te.encode(moved.slice(0, moved.indexOf(additive.edit.from))).length;
  assert.deepEqual(lastPlan, [{path: additive.member, expected: additive.expected, splice: {base: additive.expected,
    edits: [{offset: rowOffset, remove: te.encode(additive.edit.from).length, insert: additive.edit.to}]}}]);
  assert.deepEqual([hash(paths.get(additive.member)), td.decode(paths.get(additive.manifest)), td.decode(paths.get(additive.opaque)), !reads.slice(beforeAdd).includes(additive.opaque)],
    [additive.desired, additive.files[additive.manifest], additive.files[additive.opaque], true]);

  // 4. Native table / numeric-field / link binding edits & certified cell splices.
  {
    for (const f of ["tables", "numericFields", "links"]) await WafflePrefs.set("butter." + f, true);
    await WaffleLazy.need(["WaffleButterEditor", "WaffleTableFormat", "WaffleSheetWidgets", "WaffleLinkRecord"]);
    const T = WaffleTableData, run = WaffleButterEditor.apply, proj = Waffle.project("Native binding edits");
    const a = Waffle.sheet("schematic", "Table A"), b = Waffle.sheet("schematic", "Table B"), untouched = proj.documents[1]; proj.documents = [a, b, untouched];
    const prepare = doc => {
      const it = WaffleSheetWidgets.make("table", [1, 1]), large = benchTables && doc === b;
      let st = T.create(large ? 1000 : 1, large ? 50 : 1, Waffle.id); const rowId = st.rows[0].id, columnId = st.columns[0].id;
      st = large ? T.batch(st, st.rows.flatMap(r => st.columns.slice(0, 32).map(c => ({rowId: r.id, columnId: c.id, content: {kind: "literal", text: "1"}}))))
        : T.change(st, rowId, columnId, {content: {kind: "literal", text: "1"}});
      it.widget = {...it.widget, state: st}; doc.items.push(it); return {target: T.target(doc.id, it.id, rowId, columnId), rowId, columnId};
    };
    const first = prepare(a), second = prepare(b), link = WaffleLinkRecord.authoredRecord({objectId: a.id, kind: "schematic"}, {projectId: proj.id, objectId: b.id}, "Check sheet");
    proj.links = {[link.id]: link}; const np = M.fromEditor(proj); for (const row of np.files) paths.set(row.path, C.serialize(row.file));
    const root = np.manifestPath, raw = td.decode(paths.get(root)).replace('"projectId":"' + proj.id + '"', '"projectId":"' + proj.id + '","x-opaque":9.1987e65');
    assert.match(raw, /"x-opaque":9\.1987e65/); paths.set(root, te.encode(raw));
    const refPath = id => np.files.find(r => r.file.header.id === id).path, unchanged = paths.get(refPath(untouched.id)); let opens = 0;
    const openB = () => NH.openFiles([{name: root, folderProject: {grant: "binding-" + ++opens, manifest: root, name: proj.name}}]);
    const savedB = async () => (await NH.folderProject().requireClosure({purpose: "saved table test", saved: true})).project;
    const verify = (sv, data, text, source) => assert.deepEqual([T.resolveTarget(sv, data.target)?.cell?.content?.text,
      sv.numericExpressions?.find(e => e.target.documentId === data.target.documentId)?.source], [text, source]);
    async function saveDeps(...expected) {
      const before = writes.length, saving = NH.saveProject(), approval = () => [...document.querySelectorAll("dialog[open] button")].find(n => n.textContent === "Save all");
      await until(approval, "Save approval"); assert.equal(writes.length, before); approval().click();
      assert.deepEqual([await saving, writes.length, new Set(writes.at(-1)), paths.get(refPath(untouched.id))], [true, before + 1, new Set([root, ...expected.map(refPath)]), unchanged]);
      return savedB();
    }
    const set = async ({target}, source) => assert.equal((await run("butter.numericFields.set", {target, source})).result.ok, true);
    assert.equal(await openB(), true); await NH.selectDocument(a.id);
    assert.equal((await run("butter.links.rebind", {recordId: link.id, url: `waffle://${proj.id}/${untouched.id}`})).changes, 1);
    assert.equal(await NH.saveAll(), true);
    assert.deepEqual([writes.at(-1), td.decode(paths.get(root)), (await savedB()).links[link.id].id],
      [[root], raw.replace('"objectId":"' + b.id + '"', '"objectId":"' + untouched.id + '"'), link.id]);
    await set(first, "=8+9"); verify(await saveDeps(a.id), first, "17", "8+9"); assert.equal(await openB(), true); await NH.selectDocument(a.id); verify(NH.project(), first, "17", "8+9");
    const cellEdit = {documentId: a.id, itemId: first.target.itemId, cells: [{rowId: first.rowId, columnId: first.columnId, content: {kind: "literal", text: "12"}}]};
    assert.equal((await run("butter.tables.edit-cells", cellEdit)).changes, 2);
    verify(await saveDeps(a.id), first, "12", undefined); NH.act("undo"); verify(await saveDeps(a.id), first, "17", "8+9"); NH.act("redo"); verify(await saveDeps(a.id), first, "12", undefined);
    await set(first, "=9+9"); await NH.selectDocument(b.id); await set(second, "=2+3"); assert.equal((await NH.folderProject().save({documentId: b.id})).needsSaveAll, true);
    await NH.selectDocument(a.id); const both = await saveDeps(a.id, b.id); verify(both, first, "18", "9+9"); verify(both, second, "5", "2+3");
    assert.equal(await openB(), true); await NH.selectDocument(a.id); await NH.selectDocument(b.id); verify(NH.project(), first, "18", "9+9"); verify(NH.project(), second, "5", "2+3");
    const active = NH.folderProject(), target = NH.doc().items.find(i => i.id === second.target.itemId);
    const editCell = (text, scoped = true) => {
      const prior = target.widget.state, state = T.change(prior, second.rowId, second.columnId, {content: text === null ? null : {kind: "literal", text}});
      return NH.edit(() => { T.clearReplacedNumericTargets(NH.project(), b.id, target, prior, state); target.widget = {...target.widget, state}; },
        "Edit table cell", scoped ? [T.cellUndoScope(NH.doc(), target, prior, state)] : [target]);
    };
    editCell("6"); verify(await saveDeps(b.id), second, "6", undefined); assert.deepEqual(sentPlans.at(-1), [{id: b.id, owners: 0, cells: 1}]);
    NH.act("undo"); verify(await saveDeps(b.id), second, "5", "2+3"); assert.deepEqual(sentPlans.at(-1), [{id: b.id, owners: 0, cells: 1}]);
    NH.act("redo"); verify(await saveDeps(b.id), second, "6", undefined); assert.deepEqual(sentPlans.at(-1), [{id: b.id, owners: 0, cells: 1}]);
    const manifestSaved = paths.get(root), ownerPath = refPath(b.id);
    for (const scoped of benchTables ? [true, false] : [true]) {
      const samples = [];
      await withGlobals(scoped ? {} : {WaffleJournal: {...WaffleJournal, tableCellEdit: () => null}}, async () => {
        for (let i = 0; i < (benchTables ? 30 : 1); i++) {
          const started = performance.now(), br = WaffleJournal.stats(); editCell(String(11 + i), scoped); const recordMs = performance.now() - started, ar = WaffleJournal.stats();
          assert.equal(ar.tableCells - br.tableCells, Number(scoped)); if (scoped) assert.equal(ar.tableSnapshots, br.tableSnapshots);
          assert.equal(await NH.saveProject(), true); const m = active.metrics().lastSave;
          samples.push({recordMs, editorMs: m.editorMs, planMs: m.planReady - m.started, ackMs: m.acknowledged - m.started});
          assert.deepEqual([sentPlans.at(-1), m.rowsEncoded, m.splices, writes.at(-1)], [[{id: b.id, owners: Number(!scoped), cells: Number(scoped)}], 1, 1, [ownerPath]]);
        }
      });
      if (benchTables) console.log("32,000 cells via Editor Save: " + JSON.stringify(samples.length));
    }
    const verifyDisk = (t, s) => verify({...NH.project(), documents: [M.document(M.parse(paths.get(ownerPath)))]}, second, t, s);
    rejectTableProof = true; editCell("100"); assert.equal(await NH.saveProject(), true);
    assert.deepEqual([sentPlans.slice(-2), paths.get(root)], [[[{id: b.id, owners: 0, cells: 1}], [{id: b.id, owners: 1, cells: 0}]], manifestSaved]); verifyDisk("100", undefined);
    editCell(null); assert.equal(await NH.saveProject(), true);
    assert.deepEqual([sentPlans.at(-1), active.metrics().lastSave.splices], [[{id: b.id, owners: 0, cells: 1}], 1]); verifyDisk(undefined, undefined);
    editCell("101"); assert.equal(await NH.saveProject(), true);
    assert.deepEqual([sentPlans.at(-1), active.metrics().lastSave.rowsEncoded], [[{id: b.id, owners: 0, cells: 1}], 1]); verifyDisk("101", undefined);
    const beforeU = WaffleJournal.stats().tableSnapshots; editCell("102");
    NH.act("undo"); assert.equal(active.modified(b.id), false); NH.act("redo"); assert.equal(active.modified(b.id), true);
    NH.act("undo"); assert.deepEqual([active.modified(b.id), WaffleJournal.stats().tableSnapshots], [false, beforeU]);
    if (!benchTables) {
      NH.edit(() => NH.doc().items.splice(NH.doc().items.indexOf(target), 1), "Remove table", [target]);
      assert.equal(await NH.saveProject(), true); assert.equal(M.document(M.parse(paths.get(ownerPath))).items.some(i => i.id === target.id), false);
      NH.act("undo"); assert.equal(await NH.saveProject(), true); verifyDisk("101", undefined);
    }
  }

  // 5. 1,000 dormant documents paging + invalid manifest isolation.
  {
    const large = {grant: "many-references", manifest: "Many.waffle", name: "Many"};
    const dormant = Array.from({length: 1000}, (_, i) =>
      ({...mkRef("dormant-" + i, "Dormant " + i, "schematic"), path: "Dormant/Dormant " + i + ".wsch", order: String(1000 - i).padStart(4, "0") + "1"}));
    const target = dormant[0]; paths.set(large.manifest, C.serialize(C.create(owner, [sheet, ...dormant])));
    paths.set(target.path, C.serialize(M.createDocument({...Waffle.sheet("schematic", target.name), id: target.id,
      items: [{kind: "netlabel", id: "dormant-label", x: 1.27, y: 2.54, text: "Opened by Explorer"}]})));
    const power = WafflePower.mode(); WafflePower.setMode("always");
    const tree = document.getElementById("documents"), rows = () => [...tree.querySelectorAll("button[data-doc]")].map(n => n.dataset.doc);
    let firstRows; const stopObs = NH.on("frame", () => { if (NH.folderProject()?.grant === large.grant) firstRows ??= rows(); });
    try {
      const before = reads.length; assert.equal(await NH.openFiles([{name: large.manifest, folderProject: large}]), true);
      const largeSession = NH.folderProject(), more = () => [...tree.querySelectorAll("button")].find(n => n.textContent === "Show more documents");
      await until(more, "first Explorer page"); assert.ok(rows().length <= 48);
      assert.deepEqual([firstRows, NH.currentId(), NH.project().documents.length, reads.slice(before)], [[sheet.id], sheet.id, 1, [large.manifest, sheet.path]]);
      for (let page = 0; more() && page < 25; page++) more().click(); assert.ok(!more());
      assert.deepEqual([rows(), reads.slice(before)], [[sheet.id, ...dormant.toReversed().map(r => r.id)], [large.manifest, sheet.path]]);
      const beforeNav = readGroups.length; tree.querySelector('[data-doc="' + target.id + '"]').click(); await until(() => NH.currentId() === target.id, "Explorer navigation");
      assert.deepEqual([NH.doc().items[0].text, readGroups.slice(beforeNav).map(g => g.paths)], ["Opened by Explorer", [[large.manifest, target.path]]]);
      for (const [name, ref, error] of [["Duplicate", {...dormant[1], name: "dOrmanT 0", path: "dormant/dOrmanT 0.wsch"}, /is taken by another document/],
        ["Private", {...target, path: ".WAFFLE/private/" + target.name + ".wsch"}, /Private paths/],
        ["Traversal", {...target, path: "../" + target.path}, /Invalid portable project path component/],
        ["Wrong name", {...target, path: "Dormant/Other.wsch"}, /Invalid manifest member path/]]) {
        const inv = {grant: "invalid-" + name, manifest: name + ".waffle", name}, bi = reads.length;
        paths.set(inv.manifest, C.serialize(C.create(owner, [sheet, ref, ...dormant.filter(r => r.id !== ref.id)])));
        assert.equal(await NH.openFiles([{name: inv.manifest, folderProject: inv}]), false); assert.match(statusText(), error);
        assert.deepEqual([reads.slice(bi), closed.at(-1), NH.folderProject(), NH.currentId()], [[inv.manifest], inv.grant, largeSession, target.id]);
        [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Close").click();
      }
    } finally { stopObs(); WafflePower.setMode(power); }
  }

  // 6. Explicit first Save of an imported Altium design into a sibling folder.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-sibling-proof-"));
  try {
    let source, published, copiedManifest, installs = 0, choice = "cancel", prompts = 0, drafts = 0, retired = 0, bound, failInstall = false, cancelLocation = false, locations = [];
    const PY = 'import json,pathlib,sys;from native.project_archive import install;j=json.load(sys.stdin);' +
      'print(json.dumps(str(install(pathlib.Path(j["parent"]).resolve(),j["manifest"],j["files"],j["version"]))))';
    Object.assign(globalThis, {
      WaffleImportSaveView: {hint() {}, clearHint() {}, async firstSave(v) { prompts++; assert.equal(v.file, source); return choice; }},
      WaffleImportExport: {async recall() { return null; }}, WaffleForeignDrafts: {...globalThis.WaffleForeignDrafts, needsReview: h => !!h.importSession(), schedule() {},
        async begin({pending, model, entries}) { assert.ok(NH.project() !== model && pending.id === entries[0].scopeId && pending.nativeKey === "source-proof"); drafts++; },
        async retire() { retired++; }}
    });
    Object.assign(native, {
      canConvertSibling: f => f === source, importSaveKey: f => f === source ? "source-proof" : null, folderLocateImportSource: async () => ({git: null}),
      bindImportSave({file, files}) { assert.ok(file === source && files.length === 3 && NH.importSession()?.sourceKey === "source-proof"); bound = file; return "source-proof"; },
      async folderConvertSibling({file, manifest: next, files, version, folderName, signal}) {
        assert.ok(file === source && !signal.aborted); locations.push(folderName); if (cancelLocation) return false; if (failInstall) throw Error("Test installation failure.");
        const input = JSON.stringify({parent: scratch, manifest: next, files, version});
        const verified = JSON.parse(execFileSync("python3", ["-c", PY], {cwd: path.join(__dirname, "../.."), input, encoding: "utf8"}));
        published = path.dirname(verified); copiedManifest = verified; for (const {path: m} of files) paths.set(m, new Uint8Array(fs.readFileSync(path.join(published, m))));
        const fp = {grant: "copy-" + ++installs, name: path.basename(published), manifest: next}; return installs === 1 ? fp : {name: next, folderProject: fp};
      }
    });
    const folder = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
    const originals = new Map(fs.readdirSync(folder).filter(n => /\.(PrjPcb|PcbDoc|SchDoc)$/i.test(n)).map(n => [n, fs.readFileSync(path.join(folder, n))]));
    const altium = [...originals].map(([n, b]) => { fs.writeFileSync(path.join(scratch, n), b); const f = new File([b], n); Object.defineProperty(f, "altiumPath", {value: n}); return f; });
    source = altium.find(f => /\.PrjPcb$/i.test(f.name)); assert.equal(await NH.openFiles(altium), true, statusText());
    assert.deepEqual([NH.folderProject(), NH.importSession().state, NH.isDirty(), installs, prompts, drafts, bound], [undefined, "unsaved", true, 0, 0, 1, source]);
    const pendingId = NH.importSession().id; assert.deepEqual([await NH.saveProject(), NH.importSession().id, NH.isDirty(), installs, retired], [false, pendingId, true, 0, 0]);
    await NH.selectDocument(NH.documentRefs().find(d => d.kind === "schematic").id);
    NH.edit(() => NH.doc().items.push({id: "first-save-edit", kind: "netlabel", x: 25.4, y: 12.7, text: "AFTER_IMPORT"}), "Place net label");
    choice = "waffle"; failInstall = true; assert.deepEqual([await NH.saveProject(), NH.importSession().id, NH.isDirty(), installs, retired], [false, pendingId, true, 0, 0]);
    assert.ok(NH.doc().items.some(i => i.id === "first-save-edit")); failInstall = false; cancelLocation = true; const scratchBefore = fs.readdirSync(scratch).sort();
    assert.deepEqual([await NH.saveProject(), NH.importSession().id, NH.isDirty(), NH.folderProject(), fs.readdirSync(scratch).sort(), installs, retired, locations.at(-1)],
      [false, pendingId, true, undefined, scratchBefore, 0, 0, "PCB-PiDP11IOExpander"]);
    cancelLocation = false; if (!globalThis.WaffleDocViews) await WaffleLazy.need("WaffleDocViews");
    let draftAsked = 0, draftClosed = 0; WaffleDocViews.open("first-save-draft", {title: "Draft", mayDiscard: () => (draftAsked++, false), onClose: () => draftClosed++});
    assert.deepEqual(await Promise.all([NH.saveProject(), NH.saveAll()]), [true, true]);
    assert.deepEqual([WaffleDocViews.isOpen("first-save-draft"), draftAsked, draftClosed], [true, 0, 0]); WaffleDocViews.close("first-save-draft");
    assert.deepEqual([prompts, installs, retired, NH.importSession(), NH.isDirty()], [4, 1, 1, null, false]);
    assert.ok(NH.doc().items.some(i => i.id === "first-save-edit" && i.text === "AFTER_IMPORT")); const s2 = NH.folderProject();
    assert.deepEqual([NH.currentId(), s2.documents().map(d => d.kind).sort(), s2.importIndexes().length > 0, fs.readdirSync(path.join(published, "models")).some(n => n.endsWith(".step.gz"))],
      [M.parse(fs.readFileSync(copiedManifest), {kind: "project"}).header.entryDocument, ["pcb", "schematic"], true, true]);
    for (const [n, b] of originals) assert.deepEqual([fs.readFileSync(path.join(scratch, n)), fs.readFileSync(path.join(published, ".waffle", "imports", hash(b), "source"))], [b, b]);
    await s2.close();
  } finally { fs.rmSync(scratch, {recursive: true, force: true}); }

  // 7-8. Parked folder import-index isolation; stale first saves & ZIP export / archive UI.
  {
    const [browser, sidecars, reports] = await WaffleLazy.need(["WaffleBrowserProject", "WaffleImportSidecars", "WaffleImportReports"]);
    const model = Waffle.project("Records", []), doc = model.documents[0].id;
    const report = n => ({report: {translator: "kicad", version: 1, kinds: []},
      provenance: {version: 1, files: [{name: n, bytes: te.encode(n), sha256: hash(te.encode(n)), documents: [doc], library: []}]}});
    const prior = await sidecars.prepare([{...report("prior.sch"), scopeId: "prior", adopted: true, names: ["prior.sch"], documents: [doc]}]);
    const stored = M.fromEditor(model, {importIndexes: prior.refs}), files = new Map(stored.files.map(r => [r.path, C.serialize(r.file)]));
    let committed, resume, held, checked = 0, released = false;
    const folder = browser.create(stored.manifestPath, new Map([...files, ...prior.files]), {temporary: false, commit(_o, next) { committed = next; }}), host = folder.host;
    folder.host = {...host, folderReadLease(o) {
        const r = host.folderReadLease(o); if (held || NH.folderProject()?.grant !== folder.grant) return r; held = r.lease; return new Promise(res => { resume = () => res(r); });
      }, folderRead(o) { if (o.lease === held) checked++; return host.folderRead(o); }, folderRelease(o) { if (o.lease === held) released = true; return host.folderRelease(o); }};
    assert.ok(await NH.openFiles([{name: stored.manifestPath, folderProject: folder}])); await until(() => resume, "diagnostic lease"); const parked = NH.folderProject();
    reports.remember(NH.fileSession(), report("parked.sch"), [doc], ["parked.sch"]); await NH.openProject(Waffle.clone(model), {forceNewSlot: true, dirty: false});
    reports.remember(NH.fileSession(), report("active.sch"), [doc], ["active.sch"]); resume(); await until(() => released, "parked lease released");
    assert.deepEqual([checked, (await parked.save({all: true})).saved], [0, true]); const hasSrc = n => committed.has(sidecars.logical(hash(te.encode(n))));
    assert.deepEqual([hasSrc("prior.sch"), hasSrc("parked.sch"), hasSrc("active.sch"), reports.retained().flatMap(e => e.names)], [true, true, false, ["active.sch"]]);
    await parked.close();
  }
  {
    await NH.openProject(Waffle.project("Reopen", []), {forceNewSlot: true, dirty: true}); const original = NH.project(), browser = await WaffleLazy.need("WaffleBrowserProject");
    const rename = n => NH.edit(() => { NH.doc().name = n; }, "Rename", [{doc: NH.doc(), fields: ["name"], items: []}]); let closedTemp = false, switchOnCommit = false;
    native.chooseProjectFolder = async ({name}) => browser.create(name, new Map(), {commit: async () => rename("During commit"), close: () => { closedTemp = true; }});
    assert.equal(await NH.saveProject(), false); assert.ok(closedTemp && NH.isDirty()); assert.match(statusText(), /Save again/);
    native.chooseProjectFolder = async ({name}) => browser.create(name, new Map(),
      {async commit() { if (switchOnCommit) await NH.openProject(Waffle.project("Other", []), {forceNewSlot: true, dirty: false}); }});
    const prevFP = WaffleFolderProject;
    await withGlobals({WaffleFolderProject: {...prevFP, async open(...args) { const sv = await prevFP.open(...args); rename("Later edit"); return sv; }}}, async () => {
      assert.deepEqual([await NH.saveProject({download: false}), NH.project(), NH.doc().name, NH.isDirty()], [false, original, "Later edit", true]);
    });
    NH.act("undo"); assert.equal(NH.doc().name, "During commit"); NH.act("redo"); assert.ok(NH.doc().name === "Later edit" && NH.isDirty()); const downloads = []; let deliver = false;
    await withGlobals({WaffleIO: {...WaffleIO, async exportFile(name, bytes) {
      assert.ok(name === "Reopen.zip" && bytes.length > 0); downloads.push(name); if (deliver === "fail") throw Error("Download failed"); return deliver;
    }}}, async () => {
      assert.equal(await NH.saveProject(), false); const reopened = NH.folderProject(), ownerId = NH.activeProjectId();
      assert.ok(NH.doc().name === "Later edit" && NH.isDirty() && reopened.dirty); deliver = true; assert.equal(await NH.saveProject(), true); assert.ok(!NH.isDirty() && !reopened.dirty);
      let choice = "Save all and zip";
      await withGlobals({WaffleShell: {...WaffleShell, dialog({actions}) { const s = actions.find(a => a.label === choice); assert.ok(s); return {done: Promise.resolve(s.value)}; }}},
        async () => {
          rename("Archive edit");
          for (deliver of [false, true]) { assert.equal(await WaffleProjectArchiveUI.save({host: NH}), deliver); assert.deepEqual([NH.isDirty(), reopened.dirty], [!deliver, !deliver]); }
          choice = "Save all"; rename("Smart PDF"); const snap = await WaffleProjectArchiveUI.chooseSavedExportSnapshot({host: NH, project: NH.project()});
          try { assert.ok((await snap.projectArchive()).bytes.length > 0); } finally { await snap.release(); }
          assert.deepEqual([downloads.length, NH.isDirty(), reopened.dirty], [4, true, true]);
          choice = "Zip last saved"; assert.equal(await WaffleProjectArchiveUI.save({host: NH}), true); assert.ok(!NH.isDirty() && !reopened.dirty);
        });
      for (const prev of [true, false, "fail"]) {
        let finish; deliver = new Promise((res, rej) => { finish = () => prev === "fail" ? rej(Error("Earlier download failed")) : res(prev); });
        const count = downloads.length; rename("Older snapshot " + prev); const older = NH.saveProject(); await until(() => downloads.length > count, "older ZIP awaiting");
        rename("Newer snapshot " + prev); deliver = prev !== true; assert.equal(await NH.saveProject(), deliver);
        const status = NH.lastInfo(); finish(); assert.deepEqual([await older, NH.lastInfo(), NH.isDirty()], [prev === true, status, !deliver]);
      }
      switchOnCommit = true;
      for (const outcome of ["fail", true]) {
        deliver = outcome; rename("Save " + outcome);
        assert.deepEqual([await NH.saveProject(), NH.project().name, NH.isDirty(), reopened.dirty], [outcome === true, "Other", false, outcome !== true]);
        await NH.activateProject(ownerId); assert.equal(NH.isDirty(), outcome !== true);
        if (outcome !== true) { deliver = true; assert.equal(await NH.saveProject(), true); assert.equal(NH.isDirty(), false); }
      }
      assert.equal(downloads.length, 14); await reopened.close();
    });
  }
  // WaffleFolderProjectUI regressions: ownerChanges keeps pours by reference, open() avoids duplicate prepareWorkbench, create() closes worker before folderCommit.
  {
    let getterReads = 0; const region = {polygon: "p1", layer: "Top", net: "GND"};
    Object.defineProperty(region, "data", {enumerable: true, get() { getterReads++; return "BASE64"; }});
    Object.defineProperty(region, "arcs", {enumerable: true, get() { getterReads++; return [0, 1, 2, 3, 4]; }});
    const insertedBoard = {id: "b-ins", kind: "pcb", name: "Board", items: [{id: "v1", kind: "via", x: 1, y: 2}], pcbDrawing: {pours: [region], pourSignatures: {p1: "sig"}}};
    const changes = WaffleFolderProjectUI.ownerChanges([{node: {t: "l", refs: [insertedBoard]}, t: "s", removed: [], inserted: [[0, insertedBoard]]}], 1, {id: "p"});
    assert.deepEqual([getterReads, changes.length], [0, 1]);
    assert.ok(changes[0].owner.pcbDrawing.pours[0] === region && changes[0].owner.items[0] !== insertedBoard.items[0]);
    let prepareCalls = 0; const origFP = globalThis.WaffleFolderProject, pcbDoc = {id: "b-one", kind: "pcb", name: "Board", items: []};
    await withGlobals({
      WaffleFolderProject: {...origFP, open: async (_folder, opts) => {
        await opts.prepareOwner(pcbDoc);
        return {project: {id: "p-one", name: "One", documents: [pcbDoc], library: []}, activeId: pcbDoc.id,
          dirty: false, readOnly: false, on: () => () => {}, hasImportIndexes: () => false, close: async () => {}};
      }},
      WaffleLazy: {...globalThis.WaffleLazy, forProject: async () => {}}
    }, async () => {
      const hostStub = {fileSession: () => ({}), project: () => null, revision: () => 1, isStarter: () => false, isDirty: () => false,
        authoredRevision: () => 1, prepareWorkbench: async () => { prepareCalls++; }, beginFolderAdoption: () => () => {}};
      const opened = await WaffleFolderProjectUI.open({grant: "g-prep", manifest: "One.waffle", host: {folderAdopt: async () => true, folderClose: async () => {}}}, {
        session: () => null, host: () => hostStub, project: () => null, current: () => pcbDoc.id, derived: () => false,
        leave: () => ({ask: async () => true, ready: async () => true, current: () => true, commit() {}, cancel() {}}),
        adopt() {}, dirty() {}, pending() {}, info() {}, updated() {}, explorer() {}
      });
      assert.deepEqual([opened, prepareCalls], [true, 1]);
    });
    let workerClosedBeforeCommit = false, workerClosed = false, rev = 1;
    await withGlobals({WaffleFolderProject: {...origFP, conversionWorker: async () => ({
      run: async op => op === "convert" ? {modelDiagnostics: []} : {plan: [{path: "T.waffle", expected: null, data: "e30="}], projectId: "p-c", version: 1},
      close() { workerClosed = true; }
    })}}, async () => {
      const hostStub = {fileSession: () => ({}), revision: () => rev, authoredRevision: () => 1};
      const targetHost = {folderCommit: async () => { workerClosedBeforeCommit = workerClosed; rev = 2; return {saved: true}; }, folderClose: async () => {}};
      const prevChoose = native.chooseProjectFolder;
      native.chooseProjectFolder = async () => ({grant: "g-create", manifest: "T.waffle", host: targetHost});
      try {
        await WaffleFolderProjectUI.create({host: () => hostStub, session: () => null,
          project: () => ({name: "Test", documents: [], library: []}), current: () => null, info() {}});
      } finally { native.chooseProjectFolder = prevChoose; }
      assert.equal(workerClosedBeforeCommit, true, "create() releases its conversion worker before folderCommit");
    });
  }
  console.log("PASS folder editor Open, 1,000 dormant documents, invalid manifest isolation, Save, Undo, reload, additive 2.1 and explicit first Save of an imported design"); void window;
}, {exit: true});
