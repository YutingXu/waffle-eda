"use strict";
// Copper that an earlier build of Waffle signed, through the files: the editor's folder session (folder-project.js) and
// the MCP saves (mcp/headless.js). A saved board keeps such evidence, with its row as it was, unless this session knows
// that the copper is not current any more. It then says what the copper was current with in the signature of now: the next
// Waffle to open the board could take the old evidence for true.
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict");
const path = require("node:path"), root = path.join(__dirname, "../.."), paths = require("../support/app-source-paths.cjs");
require("../e2e/modules.cjs").load(root);
for (const name of ["format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project", "proposal", "merge3", "collab-crdt", "pour-manager", "command-broker",
  "i18n", "leave-project", "project-session", "folder-drafts", "folder-project-ui", "revision-store", "revisions", "legacy-command-contract", "commands-headless", "wire-edit", "board-edit", "pcb-edit", "sch-author",
  "project-history-summary", "format-2-git", "window-workspace"])
  require(paths.appFile(name + ".js"));
require("../../mcp/folder-save.js");
const {shelf, captureRestore} = require("./folder-drafts.cjs");
const E = require("../support/earlier-copper.cjs"), F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour;
const {boardOf, defsOf, covers, open, written} = E;

const boardFile = files => [...files.values()].map(bytes => M.parse(bytes)).find(file => file.header.kind === "pcb");
const boardPath = files => [...files.keys()].find(name => name.endsWith(".wpcb"));
const evidence = files => ["top", "bottom"].map(id => boardFile(files).get(id).copperBasis?.inputs.slice(0, 2) ?? null);

// What the editor does with an owner that is read again: the object there is stays.
const inPlace = ({result, old, list, at}) => { if (!old) list.splice(at, 0, result.owner); return old ? WaffleFolderProject.update(old, result.owner) : result.owner; };
// The project in the editor's folder session. reads: how the host answers a read of files; more: the session's options.
async function folder({files, manifestPath}, {reads, more = {}} = {}) {
  const storage = WaffleBrowserProject.create(manifestPath, files, {temporary: !more.draftStore, draftScope: "folder"}), engine = WaffleFolderProjectEngine.create();
  const host = {...storage.host, folderLocalState: async () => true, ...(reads && {folderRead: async ask => reads(await storage.host.folderRead(ask))})};
  const session = await WaffleFolderProject.open(storage, {install: inPlace, ...more, host, workerFactory: () => ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
  const id = [...M.manifest(M.parse(files.get(manifestPath))).members].find(m => m.kind === "pcb").id, S = {
    session, id, project: session.project, get doc() { return session.loadedDocument(id); },
    async load() { await session.ensureDocument(id, {purpose: "test"}); await session.requireClosure({purpose: "copper scopes", only: [id, "land"], assets: false}); return S; },
    async documents() { for (const ref of session.documents()) await session.ensureDocument(ref.id, {purpose: "test"}); },
    library: () => session.requireClosure({purpose: "copper scopes", only: ["land"], assets: false}),
    stale: () => P.stale(S.doc, defsOf(session.project), {project: session.project}),
    films: () => P.outputCopper(structuredClone(S.doc), defsOf(session.project), {project: session.project, solve: false}).state,
    // The track to another height.
    move(y) { const t = S.doc.items.find(i => i.id === "track"); t.points = [[-20, y], [20, y]]; session.record([{id, kind: "pcb", put: [JSON.stringify(t)]}]); },
    grid(grid) { S.doc.grid = grid; const {items, ...settings} = S.doc; void items; session.record([{id, kind: "pcb", settings: structuredClone(settings)}]); },
    whole(options) { const {items, ...settings} = S.doc; session.record([{id, kind: "pcb", settings: structuredClone(settings), put: items.map(row => JSON.stringify(row))}], options); },
    define(edit) {
      const at = session.project.library.findIndex(d => d.id === "land"), owner = structuredClone(session.project.library[at]);
      edit(owner);
      session.project.library[at] = owner;
      session.record([{id: "land", kind: "library", owner, name: owner.name}]);
    },
    // The library's pad to the opposite quarter, which the signatures of version 5 do not see.
    pad(x = 5, y = 5) { S.define(owner => Object.assign(owner.footprint.pads[0], {x, y})); },
    async files() {
      const {lease} = await storage.host.folderReadLease({grant: storage.grant});
      try { return new Map((await storage.host.folderRead({grant: storage.grant, lease, paths: [...files.keys()]})).files.map(f => [f.path, f.bytes])); }
      finally { await storage.host.folderRelease({grant: storage.grant, lease}); }
    },
    // Another program writes these files, null where there is none yet.
    async outside(changes) {
      const {lease} = await storage.host.folderReadLease({grant: storage.grant}), held = [...changes.keys()].filter(name => files.has(name));
      const {files: now} = await storage.host.folderRead({grant: storage.grant, lease, paths: held});
      await storage.host.folderRelease({grant: storage.grant, lease});
      await storage.host.folderCommit({grant: storage.grant, manifest: manifestPath, plan: [...changes].map(([name, bytes]) =>
        ({path: name, expected: now.find(f => f.path === name)?.sha256 ?? null, text: new TextDecoder().decode(bytes)}))});
      await session.synchronize([...changes.keys()]);
    },
    async save() { assert.ok((await session.save({all: true})).saved); return S.files(); },
    async reopen() { const now = await S.files(); await session.close(); return (await folder({files: now, manifestPath})).load(); }
  };
  return S;
}

const cases = {
  async "opened, changed elsewhere and saved: no polygon row is written again, looked at or not"() {
    for (const looked of [true, false]) {
      const given = written(), S = await (await folder(given)).load();
      if (looked) assert.deepEqual(S.stale(), []);
      assert.equal(S.session.dirty, false, "looking at the board leaves the project saved");
      S.grid(.5);
      const saved = await S.save();
      for (const id of ["top", "bottom"]) assert.equal(boardFile(saved).rawRecord(id), boardFile(given.files).rawRecord(id));
      assert.deepEqual((await S.reopen()).stale(), []);
    }
  },
  async "saved while stale, then put back and saved"() {
    const S = await (await folder(written())).load();
    assert.deepEqual(S.stale(), []);
    S.move(12);
    assert.deepEqual(S.stale(), ["top"]);
    assert.deepEqual(evidence(await S.save()), ["6:", "5:"]);
    S.move(-12);
    assert.deepEqual(S.stale(), []);
    await S.save();
    let again = await S.reopen();
    assert.deepEqual(again.stale(), []);
    again.move(12);
    await again.save();
    again = await again.reopen();
    assert.deepEqual(again.stale(), ["top"]);
    again.move(-12);
    assert.deepEqual(again.stale(), [], "put back after it was opened again");
  },
  async "a library edit reaches a board that has no edit of its own, and can be taken back"() {
    const S = await (await folder(written())).load();
    assert.deepEqual(S.stale(), []);
    S.pad();
    assert.deepEqual(S.stale(), ["top", "bottom"], "a part is in the signature of the pours on both faces");
    assert.deepEqual(evidence(await S.save()), ["6:", "6:"]);
    S.pad(-5, -5);
    assert.deepEqual(S.stale(), []);
    await S.save();
    assert.equal((await S.session.save({all: true})).clean, true, "it is not written at each save");
    S.pad();
    await S.save();
    const again = await S.reopen();
    assert.ok(covers(again.doc, "Top", 5, 5), "the stored copper runs over the pad");
    assert.deepEqual(again.stale(), ["top", "bottom"]);
    assert.notEqual(again.films(), "current");
  },
  async "a copy of the project, with the board written whole"() {
    const store = shelf(), S = await (await folder(written(), {more: {draftStore: store}})).load();
    assert.deepEqual(S.stale(), []);
    S.move(12); S.whole(); await S.documents();
    const files = new Map((await S.session.designFiles()).files.map(f => [f.path, f.bytes]));
    assert.deepEqual(evidence(files), ["6:", "5:"]);
    assert.deepEqual(evidence(await S.save()), ["6:", "5:"]);
  },
  async "a private draft"() {
    // (The draft of a large file is that file and what changes in it.)
    const large = E.project();
    for (let k = 0; k < 900; k++) boardOf(large).items.push({id: "note" + k, kind: "label", layer: "Top Overlay", x: 100, y: k, text: "Note " + k, size: 1, angle: 0});
    for (const [given, whole] of [[written(), true], [written("pcb", large), false]]) for (const wrong of [false, true]) {
      const store = shelf(), window = async () => {
        let S;
        const host = {project: () => S.project, info() {}, markUnsaved() {}, revision: () => 1, replaceProject: async () => true, touchedAll() {}, edit(fn) { fn(); S.whole({restored: true}); return true; }};
        const restoreDraft = await captureRestore(host, () => S.session);
        return S = await (await folder(given, {more: {draftStore: store, restoreDraft}})).load();
      };
      const S = await window();
      assert.deepEqual(S.stale(), []);
      if (wrong) S.move(12); else S.grid(.5);
      await S.session.flushDrafts({required: true});
      const [{members}] = store.data.values(), {owner, edits} = members.get(S.id);
      assert.deepEqual([!!owner, !!edits], [whole, !whole]);
      if (whole) assert.deepEqual(E.inputs(owner), [wrong ? "6:" : "5:", "5:"], "an earlier build can recover the draft");
      const T = await window(), [offer] = await T.session.listDrafts();
      await T.session.resolveDraft(offer, "restore");
      assert.deepEqual(T.stale(), wrong ? ["top"] : []);
      // The library's pad moved after the draft was kept: what it says of the copper is not taken for true.
      T.pad();
      assert.deepEqual(T.stale(), ["top", "bottom"]);
    }
  },
  async "MCP: a copy that a tool works on before anything looked at the board"() {
    for (const file of [paths.appFile("canvas.js"), paths.appFile("layout-transplant.js"), "../../mcp/svg-canvas.js"]) require(file);
    // Two vias that the copper connects, a variant, and a layout block that goes beside the board.
    const project = E.project(), call = (op, args = {}, body) => WaffleHeadless(JSON.stringify({op, args}), body);
    for (const x of [-25, 25]) boardOf(project).items.push({id: "via" + x, kind: "via", layer: "Multi", net: "GND", x, y: 10, diameter: .8, drill: .4});
    P.apply(boardOf(project), defsOf(project), {project, reuse: false});
    const given = written("schematic", project), p = open(given.files, given.manifestPath);
    p.variants = [{id: "lite", name: "Lite", parts: {part: {fitted: false}}}];
    const block = {id: "block", format: "atrium-block", version: 1, name: "Block", size: [3, 2], library: [], items: [{id: "note", kind: "label", layer: "Top Overlay", x: 1, y: 1, text: "Note", size: 1, angle: 0}]};
    // Beside a board whose imported copper is not finished yet, tools read a view of the project (reading).
    const beside = structuredClone(p);
    beside.documents.push({...boardOf(Waffle.project("")), id: "imported", name: "Imported", pcbDrawing: {annotations: {}, sourceFill: true}});
    const render = () => call("render", {variant: "Lite", format: "svg", document_id: boardOf(p).id});
    const tools = [[p, render], [beside, render],
      [p, () => JSON.parse(call("transplant_layout_block", {mode: "plan", at: [300, 300], verify: true}, JSON.stringify(block))).verification.drc]];
    try {
      for (const [p, tool] of tools) {
        const [first, shown] = [false, true].map(looked => {
          call("load", {digest: "a"}, JSON.stringify(p));
          if (looked) assert.deepEqual(JSON.parse(call("pour", {action: "list", document_id: boardOf(p).id})).pours.map(row => row.state), ["current", "current"]);
          return tool();
        });
        assert.deepEqual(first, shown, "as after a look at the board");
      }
    } finally { call("release"); }
  },
  async "MCP: a proposal, a folder save and what is read again after it"() {
    const given = written(), call = (op, args = {}, body) => {
      const answer = WaffleHeadless(JSON.stringify({op, args}), body), cut = answer.indexOf("\n");
      return cut < 0 ? {result: JSON.parse(answer)} : {result: JSON.parse(answer.slice(0, cut)), body: answer.slice(cut + 1)};
    };
    const states = () => Object.fromEntries(call("pour", {action: "list"}).result.pours.map(row => [row.id, row.state]));
    const files = new Map([...given.files].map(([name, bytes]) => [name, M.parse(bytes)])), rootFile = files.get(given.manifestPath);
    files.delete(given.manifestPath);
    globalThis.WaffleMCPFolder = {saved: () => ({root: rootFile, manifest: M.manifest(rootFile), version: "a", files})};
    const load = () => call("load", {digest: "a"}, JSON.stringify(open(given.files, given.manifestPath)));
    const edit = change => { const p = JSON.parse(call("export").body); change(p); call("adopt", {}, JSON.stringify(p)); };
    const pad = p => Object.assign(p.library.find(d => d.id === "land").footprint.pads[0], {x: 5, y: 5});
    const planned = () => {
      const plan = JSON.parse(call("save_folder", {manifest: given.manifestPath}).body), row = plan.find(entry => entry.path.endsWith(".wpcb"));
      return row && (row.text ?? row.edits.map(e => e.insert).join(""));
    };
    try {
      load();
      assert.deepEqual(states(), {top: "current", bottom: "current"});
      edit(p => { boardOf(p).grid = .5; });
      assert.deepEqual(states(), {top: "current", bottom: "current"});
      assert.doesNotMatch(planned(), /pourUnverified|"inputs"/);
      load();
      edit(pad);
      assert.deepEqual(states(), {top: "stale", bottom: "stale"});
      assert.match(call("proposal", {tool: "test"}).body, /"after": "6:/);
      assert.equal(planned().match(/"inputs":"6:/g).length, 2);
      // A Butter edit of one object reads the boards it wrote again and keeps the rest of the loaded project.
      load();
      const p = open(given.files, given.manifestPath), q = structuredClone(p);
      boardOf(q).items.find(i => i.id === "part").value = "Changed";
      WaffleButter.register("evidence", {value: () => ({result: {}, ops: WaffleProposal.diff(p, q)})});
      assert.equal(call("butter_command", {feature: "evidence", spec: {id: "value", kind: "edit", properties: {}}, args: {}, mode: "write", allowWrite: true,
        sourceRevision: "a", enabled: ["evidence"], nested: {}}).result.changes, 1);
      call("commit_butter", {previous: "a", digest: "b"}, JSON.stringify({documents: [boardOf(q)]}));
      assert.deepEqual(states(), {top: "current", bottom: "current"});
    } finally { call("release"); delete globalThis.WaffleMCPFolder; }
  }
};
require("../support/async-suite.cjs")(async () => {
  for (const [name, run] of Object.entries(cases)) { await run(); console.log("ok - " + name); }
  console.log(Object.keys(cases).length + " pour-evidence-files tests passed");
}, {exit: true});
