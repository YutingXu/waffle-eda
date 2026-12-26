"use strict";
// Copper that an earlier build of Waffle signed, through the files: the editor's folder session (folder-project.js) and
// the MCP saves (mcp/headless.js). A saved board keeps such evidence where the copper is current, with its row as it
// was, and loses it where it is not: the next Waffle to open the board must not take that copper for current.
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict");
const path = require("node:path"), root = path.join(__dirname, "../.."), paths = require("../support/app-source-paths.cjs");
require("../e2e/modules.cjs").load(root);
for (const name of ["format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project", "proposal", "collab-crdt", "pour-manager", "command-broker"])
  require(paths.appFile(name + ".js"));
require("../../mcp/folder-save.js");
const E = require("../support/earlier-copper.cjs"), F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour;
const {boardOf, defsOf, covers} = E;

// The files of a project as an earlier build wrote them: its evidence is of the project as read from them.
function written(entry = "pcb") {
  const p = E.project(), {manifestPath, files} = M.fromEditor(p, {entryDocument: p.documents.find(d => d.kind === entry).id});
  const read = E.sign(open(new Map(files.map(m => [m.path, F.serialize(m.file)])), manifestPath)), rows = boardOf(read).items.filter(i => i.kind === "polygon");
  const bytes = files.map(({path: name, file}) => [name, F.serialize(file.header.kind !== "pcb" ? file :
    F.applyDelta(file, {put: rows.map(row => ({...file.get(row.id), copperBasis: row.copperBasis}))}).file)]);
  return {manifestPath, files: new Map(bytes)};
}
function open(files, manifestPath) {
  const p = M.projectOfFiles(files, manifestPath);
  WaffleSignals.attach(p);
  return p;
}
const boardFile = files => [...files.values()].map(bytes => M.parse(bytes)).find(file => file.header.kind === "pcb");
const evidence = files => ["top", "bottom"].map(id => boardFile(files).get(id).copperBasis?.inputs.slice(0, 2) ?? null);

// The project in the editor's folder session.
async function folder({files, manifestPath}) {
  const storage = WaffleBrowserProject.create(manifestPath, files), engine = WaffleFolderProjectEngine.create();
  const session = await WaffleFolderProject.open(storage, {host: storage.host, workerFactory: () => ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
  const id = [...M.manifest(M.parse(files.get(manifestPath))).members].find(m => m.kind === "pcb").id, S = {
    session, id, project: session.project, get doc() { return session.loadedDocument(id); },
    async load() { await session.ensureDocument(id, {purpose: "test"}); await session.requireClosure({purpose: "copper scopes", only: [id, "land"], assets: false}); return S; },
    library: () => session.requireClosure({purpose: "copper scopes", only: ["land"], assets: false}),
    stale: () => P.stale(S.doc, defsOf(session.project), {project: session.project}),
    films: () => P.outputCopper(structuredClone(S.doc), defsOf(session.project), {project: session.project, solve: false}).state,
    // The track to another height.
    move(y) { const t = S.doc.items.find(i => i.id === "track"); t.points = [[-20, y], [20, y]]; session.record([{id, kind: "pcb", put: [JSON.stringify(t)]}]); },
    grid(grid) { S.doc.grid = grid; const {items, ...settings} = S.doc; void items; session.record([{id, kind: "pcb", settings: structuredClone(settings)}]); },
    // The library's pad to the opposite quarter, which the signatures of version 5 do not see.
    pad() {
      const at = session.project.library.findIndex(d => d.id === "land"), owner = structuredClone(session.project.library[at]);
      Object.assign(owner.footprint.pads[0], {x: 5, y: 5});
      session.project.library[at] = owner;
      session.record([{id: "land", kind: "library", owner, name: owner.name}]);
    },
    async files() {
      const {lease} = await storage.host.folderReadLease({grant: storage.grant});
      try { return new Map((await storage.host.folderRead({grant: storage.grant, lease, paths: [...files.keys()]})).files.map(f => [f.path, f.bytes])); }
      finally { await storage.host.folderRelease({grant: storage.grant, lease}); }
    },
    async save() { assert.ok((await session.save({all: true})).saved); return S.files(); },
    async reopen() { const now = await S.files(); await session.close(); return (await folder({files: now, manifestPath})).load(); }
  };
  return S;
}

const cases = {
  async "opened, changed elsewhere and saved: no polygon row is written again"() {
    const given = written(), S = await (await folder(given)).load();
    assert.deepEqual(evidence(given.files), ["5:", "5:"]);
    assert.deepEqual(S.stale(), []);
    assert.equal(S.session.dirty, false, "looking at the board leaves the project saved");
    S.grid(.5);
    const saved = await S.save();
    for (const id of ["top", "bottom"]) assert.equal(boardFile(saved).rawRecord(id), boardFile(given.files).rawRecord(id));
    assert.deepEqual((await S.reopen()).stale(), []);
  },
  async "saved while stale, then put back and saved"() {
    const S = await (await folder(written())).load();
    assert.deepEqual(S.stale(), []);
    S.move(12);
    assert.deepEqual(S.stale(), ["top"]);
    assert.deepEqual(evidence(await S.save()), [null, "5:"]);
    S.move(-12);
    assert.deepEqual(S.stale(), []);
    assert.deepEqual(evidence(await S.save()), ["5:", "5:"]);
    S.move(12);
    await S.save();
    const again = await S.reopen();
    assert.deepEqual(again.stale(), ["top"]);
    again.move(-12);
    assert.deepEqual(again.stale(), ["top"], "the copper has no evidence left");
  },
  async "edited or saved before anything looked at the board"() {
    for (const edit of [S => S.move(12), S => S.grid(.5)]) {
      const S = await (await folder(written())).load();
      edit(S);
      assert.deepEqual(evidence(await S.save()), [null, null]);
      assert.deepEqual((await S.reopen()).stale(), ["top", "bottom"]);
    }
  },
  async "a library edit reaches the boards that are not in the save"() {
    for (const looked of [true, false]) {
      const S = await (await folder(written())).load();
      if (looked) assert.deepEqual(S.stale(), []);
      S.pad();
      if (looked) assert.deepEqual(S.stale(), ["top", "bottom"], "a part is in the signature of the pours on both faces");
      const saved = await S.save();
      assert.deepEqual(evidence(saved), [null, null]);
      const again = await S.reopen();
      assert.ok(covers(again.doc, "Top", 5, 5), "the stored copper runs over the pad");
      assert.ok(again.stale().includes("top"));
      assert.notEqual(again.films(), "current");
    }
  },
  async "a library edit reaches a board that is not read yet"() {
    for (const late of [true, false]) {
      const S = await folder(written("schematic"));
      await S.library();
      assert.ok(!S.doc?.items?.length, "the board is not read");
      S.pad();
      if (late) { await S.load(); assert.ok(S.stale().includes("top")); }
      assert.deepEqual(evidence(await S.save()), [null, null]);
      assert.ok((await S.reopen()).stale().includes("top"));
    }
  },
  async "a library edit leaves a board that this version signed unread"() {
    const {manifestPath, files} = M.fromEditor(E.project()), given = new Map(files.map(m => [m.path, F.serialize(m.file)]));
    assert.deepEqual(evidence(given), ["6:", "6:"]);
    const S = await folder({manifestPath, files: given});
    await S.library();
    S.pad();
    assert.deepEqual(evidence(await S.save()), ["6:", "6:"]);
    assert.ok(!S.doc?.items?.length);
  },
  async "a board written whole"() {
    const S = await (await folder(written())).load();
    assert.deepEqual(S.stale(), []);
    S.move(12);
    const owner = structuredClone(S.doc);
    S.session.record([{id: S.id, kind: "pcb", deleted: true}]);
    S.session.record([{id: S.id, kind: "pcb", deleted: false, name: owner.name, owner}]);
    assert.deepEqual(evidence(await S.save()), [null, "5:"]);
    assert.deepEqual((await S.reopen()).stale(), ["top"]);
  },
  async "a copy of the project"() {
    const S = await (await folder(written())).load();
    assert.deepEqual(S.stale(), []);
    S.move(12);
    for (const ref of S.session.documents()) await S.session.ensureDocument(ref.id, {purpose: "test"});
    const {files} = await S.session.designFiles();
    assert.deepEqual(evidence(new Map(files.map(f => [f.path, f.bytes]))), [null, "5:"]);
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
      assert.doesNotMatch(planned(), /pourUnverified/);
      load();
      edit(pad);
      assert.deepEqual(states(), {top: "stale", bottom: "stale"});
      assert.match(call("proposal", {tool: "test"}).body, /pourUnverified/);
      assert.match(planned(), /"pourUnverified":\["top","bottom"\]/);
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
