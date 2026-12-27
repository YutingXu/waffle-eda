"use strict";
// Copper that an earlier build of Waffle signed, through the files: the editor's folder session (folder-project.js) and
// the MCP saves (mcp/headless.js). A saved board keeps such evidence where the copper is current, with its row as it
// was, and loses it where it is not: the next Waffle to open the board must not take that copper for current.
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

// The project of these files with a parked Rev A, written while an earlier build had signed its copper, and an open Rev B.
function revised(change = () => {}, given = E.project()) {
  const {manifestPath, files} = written("pcb", given), p = open(files, manifestPath);
  P.stale(boardOf(p), defsOf(p), {project: p});
  WaffleRevisions.start(p, {letter: "A"});
  WaffleRevisions.newFrom(p, "", {letter: "B"});
  change(p);
  return p;
}
// A project whose pours connect as its sheets ask.
function asked() {
  const p = E.project();
  for (const row of boardOf(p).items) if (row.kind === "polygon") row.connectStyle = "auto";
  P.apply(boardOf(p), defsOf(p), {project: p, reuse: false});
  return p;
}
function withSecondSheet(given) {
  const p = structuredClone(given);
  p.documents.push(Object.assign(structuredClone(p.documents.find(d => d.kind === "schematic")), {id: "second", name: "Second sheet"}));
  return p;
}
// The files of this project as this build writes them.
const signedNow = p => new Map(M.fromEditor(p, {entryDocument: p.documents.find(d => d.kind === "schematic").id}).files.map(m => [m.path, F.serialize(m.file)]));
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
    pad() { S.define(owner => Object.assign(owner.footprint.pads[0], {x: 5, y: 5})); },
    // An edit of the library that no copper reads.
    name() { S.define(owner => { owner.description = "Another word"; }); },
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
  async "a library edit taken back after a save"() {
    for (const more of [false, true]) {
      const S = await (await folder(written())).load(), nudge = by => S.define(owner => { owner.footprint.pads[0].x += by; });
      assert.deepEqual(S.stale(), []);
      nudge(1);
      assert.deepEqual(evidence(await S.save()), [null, null]);
      nudge(-1);
      if (more) {
        // The board has an edit of its own: the library can still be saved alone, and the board takes its evidence later.
        S.grid(.5);
        assert.ok((await S.session.save({only: ["land"]})).saved);
        assert.deepEqual(evidence(await S.files()), [null, null]);
      }
      assert.deepEqual(S.stale(), []);
      assert.deepEqual(evidence(await S.save()), ["5:", "5:"]);
      assert.deepEqual((await S.reopen()).stale(), []);
    }
  },
  async "a draft from a revision, and a parked draft that is opened"() {
    // (Loading every module leaves the inert undo store of the workers.)
    const inert = globalThis.WaffleUndoStore, store = paths.appFile("undo-store.js");
    delete globalThis.WaffleUndoStore; delete require.cache[store]; require(store);
    const U = globalThis.WaffleUndoStore;
    for (const take of [p => WaffleRevisions.newFrom(p, "A"), p => WaffleRevisions.switchTo(p, "A")]) {
      // The board that both drafts hold, looked at in this one, then one that only Rev A holds. An edit is open, as in the editor.
      for (const change of [undefined, p => { p.documents = p.documents.filter(d => d.kind !== "pcb"); }]) {
        const p = revised(change);
        if (!change) assert.deepEqual(P.stale(boardOf(p), defsOf(p), {project: p}), []);
        U.reset(); U.mark(p);
        U.duringEdit(() => take(p));
        U.record(p);
        assert.ok(!WaffleCopper.isRead(boardOf(p)));
        assert.deepEqual(P.stale(boardOf(p), defsOf(p), {project: p}), []);
        assert.deepEqual(evidence(signedNow(p)), ["5:", "5:"]);
        U.reset();
      }
    }
    globalThis.WaffleUndoStore = inert;
  },
  async "the command that opens a draft loads first what its signatures read"() {
    const {WaffleRules, WaffleLength, WaffleLazy: lazy, WaffleNavCommon: nav} = globalThis, late = {WaffleRules, WaffleLength}, said = [];
    let p = null;
    // The part of a page that this module installs itself with.
    globalThis.document = {createElement: () => ({}), querySelector: () => null, getElementById: () => null};
    globalThis.WaffleNavCommon = {...nav, ready: install => install({project: () => p, edit: run => { run(); }, info: text => said.push(text)})};
    try { require(paths.appFile("revisions-ui.js")); } finally { delete globalThis.document; globalThis.WaffleNavCommon = nav; }
    for (const take of [() => WaffleRevisionsUI.newFrom({}, "A"), () => WaffleRevisionsUI.switchDraft({}, "A")]) {
      p = revised(p => { p.documents = p.documents.filter(d => d.kind !== "pcb"); }, E.longNets());
      globalThis.WaffleRules = globalThis.WaffleLength = undefined;
      globalThis.WaffleLazy = {...lazy, need: async name => { if (name in late) globalThis[name] = late[name]; }};
      try { assert.ok(await take(), said.at(-1)); } finally { Object.assign(globalThis, late, {WaffleLazy: lazy}); }
      assert.deepEqual(P.stale(boardOf(p), defsOf(p), {project: p}), []);
      assert.deepEqual(evidence(signedNow(p)), ["5:", "5:"]);
    }
    // So does the one that parks the open draft, whose board nobody has looked at.
    const {manifestPath, files} = written("pcb", E.longNets());
    p = open(files, manifestPath);
    WaffleRevisions.start(p, {letter: "A"});
    WaffleCopper.reads(boardOf(p));
    globalThis.WaffleRules = globalThis.WaffleLength = undefined;
    globalThis.WaffleLazy = {...lazy, need: async name => { if (name in late) globalThis[name] = late[name]; }};
    try { assert.ok(await WaffleRevisionsUI.newFrom({}, ""), said.at(-1)); } finally { Object.assign(globalThis, late, {WaffleLazy: lazy}); }
    WaffleRevisions.switchTo(p, "A");
    assert.deepEqual(P.stale(boardOf(p), defsOf(p), {project: p}), []);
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
  async "a change of the project that no copper reads, and one of its rules"() {
    const inert = globalThis.WaffleUndoStore, store = paths.appFile("undo-store.js");
    delete globalThis.WaffleUndoStore; delete require.cache[store]; require(store);
    const U = globalThis.WaffleUndoStore, change = (key, value) => p => { p[key] = value; return [{fields: [key]}]; }, kept = ["5:", "5:"], gone = [null, null], id = "01a2b581-1c4b-7166-81e9-103e97dfa2d6";
    const place = p => {
      const sheet = p.documents.find(d => d.kind === "schematic"), row = {id: "new", kind: "part", def: "fresh", ref: "U9", x: 60, y: 60, angle: 0};
      p.library.push({...structuredClone(p.library[0]), id: "fresh", name: "Fresh"});
      sheet.items.push(row);
      return [{library: true}, {doc: sheet, items: [row]}];
    };
    const rules = p => change("rules", E.longNets().rules)(p);
    const beside = {units: "mil", name: "Another name", variants: [{id: "lite", name: "Lite", parts: {}}], activeVariant: "lite", scripts: [{name: "Note", code: ""}],
      links: {[id]: {id, source: {objectId: id, kind: "library"}, target: {projectId: id, objectId: id, fragment: "datasheet:page=1"}, label: "Datasheet"}},
      linkAnchors: {[id]: {id, kind: "pin", documentId: id, ownerId: id, terminal: "1"}}, extensions: [{manifest: {id: "note"}, files: {}}],
      numericExpressions: [{version: 1, target: {scope: "project", path: ["parameters", "gap"]}, expression: "1 mm"}], ruleSets: {version: 1, sets: []}};
    const comment = n => p => { (p.review ??= {version: 1, records: {}}).records["note" + n] = {id: "note" + n, type: "thread", text: "Note"}; return [{fields: ["review"]}]; };
    const start = p => { WaffleRevisions.start(p, {letter: "A"}); return [{fields: ["revision"]}]; }, next = p => { WaffleRevisions.newFrom(p, "", {letter: "B"}); return [{fields: ["revision", "revisions"]}]; };
    const edits = {...Object.fromEntries(Object.entries(beside).map(([key, value]) => [key, [change(key, value), kept]])),
      comment: [comment(1), kept], "a second comment": [comment(1), kept, false, comment(2)], revision: [start, kept], "the next revision": [start, kept, false, next], part: [place, kept], rules: [rules, gone],
      "rules while another program renames the project": [rules, gone, true], "units while it does": [change("units", "mil"), kept, true],
      "rules and units": [p => [...rules(p), ...change("units", "mil")(p)], gone], "rules, then units": [rules, gone, false, change("units", "mil")]};
    try {
      for (const [name, [edit, left, renamed, then]] of Object.entries(edits)) for (const read of [true, false]) {
        const given = written("schematic"), S = await folder(given);
        await S.library();
        await S.session.ensureDocument(S.project.documents.find(d => d.kind === "schematic").id, {purpose: "test"});
        if (read) await S.load();
        U.reset(); U.record(S.project); U.prime();
        const off = U.onAuthored((records, dir, project) => { const changes = WaffleFolderProjectUI.ownerChanges(records, dir, project); if (changes.length) S.session.record(changes); });
        for (const run of [edit, then]) if (run) U.record(S.project, run(S.project));
        off();
        assert.ok(S.session.dirty, name);
        if (renamed) {
          const {manifestPath} = given, text = new TextDecoder().decode(given.files.get(manifestPath)).replace('"name":"Earlier copper"', '"name":"Renamed"');
          await S.outside(new Map([[manifestPath, new TextEncoder().encode(text)]]));
          assert.equal(S.project.name, "Renamed");
        }
        // No board is written, so nothing has to vouch for one.
        globalThis.WafflePolygonPour = undefined;
        try {
          if (read) assert.deepEqual(evidence(new Map((await S.session.designFiles()).files.map(f => [f.path, f.bytes]))), left, name + ", in a copy");
          assert.deepEqual(evidence(await S.save()), left, name + (read ? "" : ", the board not read"));
        } finally { globalThis.WafflePolygonPour = P; }
        await S.load();
        assert.deepEqual(S.stale(), left === kept ? [] : ["top", "bottom"], name);
      }
    } finally { U.reset(); globalThis.WaffleUndoStore = inert; }
  },
  async "a host that answers with base64, as the desktop does"() {
    const reads = answer => ({...answer, files: answer.files.map(({bytes, ...file}) => ({...file, data: WaffleBase64.encode(bytes)}))});
    const S = await folder(written("schematic"), {reads});
    await S.library();
    S.pad();
    assert.deepEqual(evidence(await S.save()), [null, null]);
  },
  async "a board not read here that an earlier build saves again meanwhile"() {
    const p = E.project(), given = written("schematic", p), S = await folder({...given, files: signedNow(p)});
    await S.library();
    S.name();
    assert.deepEqual(evidence(await S.save()), ["6:", "6:"]);
    await S.outside(new Map([[boardPath(given.files), given.files.get(boardPath(given.files))]]));
    assert.ok(!S.doc?.items?.length, "nothing reads it for that");
    S.pad();
    assert.deepEqual(evidence(await S.save()), [null, null]);
  },
  async "a board open here whose earlier file is put back"() {
    for (const looked of [true, false]) {
      const given = written(), S = await (await folder(given)).load(), {doc} = S;
      if (looked) assert.deepEqual(S.stale(), []);
      S.pad();
      assert.deepEqual(evidence(await S.save()), [null, null]);
      await S.outside(new Map([[boardPath(given.files), given.files.get(boardPath(given.files))]]));
      assert.equal(S.doc, doc);
      assert.deepEqual(S.stale(), ["top", "bottom"]);
      S.name();
      assert.deepEqual(evidence(await S.save()), [null, null]);
      assert.ok((await S.reopen()).stale().includes("top"));
    }
  },
  async "a sheet that arrives and is not read when the board is saved"() {
    const p = asked(), given = written("schematic", p), wider = written("schematic", withSecondSheet(p)).files, S = await (await folder(given)).load(), at = () => P.inspectCopper(S.doc, S.defs, {project: S.project});
    let revision = 1;
    S.defs = defsOf(S.project);
    globalThis.WaffleNavHost = {project: () => S.project, doc: () => S.doc, defs: () => S.defs, revision: () => revision, on() {}, onEdit() {}, info() {}, derive(fn) { fn(); }, edit(fn) { fn(); }, folderProject: () => S.session};
    P.live.reset(); P.live.setMode("manual"); P.live.attach(WaffleNavHost);
    try {
      assert.deepEqual(at().stale, []);
      await S.outside(new Map([...wider].filter(([name]) => name === given.manifestPath || !given.files.has(name))));
      S.grid(.5); revision++;
      assert.equal(at().reason, "project-members");
      assert.equal(S.session.completeFor("erc"), false);
      assert.deepEqual(evidence(await S.save()), ["5:", "5:"]);
    } finally { P.live.reset(); delete globalThis.WaffleNavHost; }
  },
  async "a second window that shows a board the main window never looked at"() {
    const [main, second] = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n), kept = {...globalThis};
    for (const late of [false, true]) {
      const S = await folder(written("schematic", late ? withSecondSheet(asked()) : E.project()), {more: {draftStore: shelf()}});
      await S.library();
      const sheet = S.project.documents.find(d => d.kind === "schematic").id;
      Object.assign(globalThis, {WafflePrefs: {get: () => true}, WaffleLazy: {need: async name => globalThis[name] = kept[name]},
        WaffleHost: {async workspaceWindow({operation}) { return operation !== "describe" || {writer: true, project: S.project.id, window: main, tab: sheet}; }},
        WaffleNavHost: {project: () => S.project, folderProject: () => S.session, authoredRevision: () => 1, afterWorkspaceGesture: run => run(), on() {}, onEdit() {}, currentId: () => sheet, info() {}}});
      if (late) { globalThis.WaffleRules = globalThis.WafflePolygonPour = undefined; WaffleCopper.engineFrom(() => WaffleLazy.need("WafflePolygonPour")); }
      try {
        await S.session.setView({projectWindows: {version: WaffleWindowWorkspace.version, project: S.project.id, owner: main, current: {focused: main, windows: [{id: main, tabs: [sheet], active: sheet}, {id: second, tabs: [S.id], active: S.id}]}, saved: []}}, {strict: true});
        delete require.cache[paths.appFile("project-window-client.js")];
        require(paths.appFile("project-window-client.js"));
        await WaffleProjectWindowClient.discardPending();
        const {project} = JSON.parse(JSON.stringify(await WaffleProjectWindowClient.serve({operation: "snapshot", from: second, value: {document: S.id}})));
        WaffleSignals.attach(project);
        assert.deepEqual(P.stale(boardOf(project), defsOf(project), {project}), [], "the second window has it as current");
      } finally { WaffleCopper.engineFrom(() => P); Object.assign(globalThis, {WaffleRules: kept.WaffleRules, WafflePolygonPour: P}); for (const name of ["WafflePrefs", "WaffleLazy", "WaffleHost", "WaffleNavHost"]) delete globalThis[name]; }
      // An edit made there arrives here as any other.
      S.grid(.5);
      assert.deepEqual(evidence(await S.save()), ["5:", "5:"]);
    }
  },
  async "a board that was looked at is the design it was"() {
    for (const name of ["output-jobs.js", "release.js", "history-session.js", "visual-history-commands.js"]) require(paths.appFile(name));
    const {files, manifestPath} = written(), p = open(files, manifestPath), native = JSON.stringify(p);
    // The comparison of the design with its commit, as MCP asks for it.
    const compared = () => WaffleButter.invoke("visualHistory", {id: "git-compare", kind: "read", properties: {}}, {}, {source: "mcp", surface: "mcp", mode: "read", scope: {}, enabled: () => true,
      isCurrent: () => true, signal: {aborted: false}, project: p, native}, output => output.result.total);
    const hash = WaffleRelease.designHash(p);
    p.documents.forEach(WaffleCopper.reads);
    WaffleCopper.look(p, P);
    assert.equal(Object.keys(boardOf(p).pcbDrawing.pourSignatures).length, 2);
    assert.equal(WaffleRelease.designHash(p), hash, "a release has the hash of one made before");
    assert.equal(await compared(), 0);
    boardOf(p).grid = .5;
    assert.notEqual(WaffleRelease.designHash(p), hash);
    assert.equal(await compared(), 1);
  },
  async "a saved design read from Git, and opened as a copy"() {
    const {files, manifestPath} = written("pcb", E.longNets()), {createHash} = require("node:crypto"), blobs = {}, objects = {}, {WaffleLength: length} = globalThis;
    const commit = "c".repeat(40), revisions = [commit, "index", "base", "ours", "theirs"].map(revision => ({revision, blob: null, manifest: manifestPath, files: blobs}));
    for (const [name, bytes] of files) { blobs[name] = createHash("sha1").update(bytes).digest("hex"); objects[blobs[name]] = Buffer.from(bytes).toString("base64"); }
    for (const row of revisions) row.blob = blobs[manifestPath];
    globalThis.document = {currentScript: null, baseURI: "https://waffle.test/", querySelector: () => null};
    try { for (const name of ["git-picker.js", "project-history-data.js"]) require(paths.appFile(name)); } finally { delete globalThis.document; }
    // The comparison worker, whose answer is a copy.
    const host = {gitQuery: async () => ({revisions, objects: {...objects}}), folderGitGrant: "grant", projectGeneration: 1};
    const pool = {script: () => ({terminate() {}, postMessage(m) { WaffleFormat2Git.run(m.folder).then(result => this.onmessage({data: {result: structuredClone(result)}})); }})};
    const given = {WaffleHost: globalThis.WaffleHost, WaffleWorkerPool: globalThis.WaffleWorkerPool};
    Object.assign(globalThis, {WaffleHost: host, WaffleWorkerPool: pool});
    const read = async (spec = {type: "commit", rev: commit}) => (await WaffleGit.readSpec(spec, {project: () => host})).project;
    try {
      for (const p of [await read(), await read({type: "index"}), ...(await WaffleGit.readStages([])).stages.map(side => side.project)]) assert.ok(WaffleCopper.isRead(boardOf(p)));
      // The measuring of nets is not loaded yet, or cannot be.
      for (const [edited, offline] of [[false, false], [true, false], [false, true]]) {
        let shown = null;
        globalThis.WaffleLength = undefined;
        globalThis.WaffleLazy = {need: async name => name !== "WaffleLength" ? globalThis[name] : offline ? assert.fail("offline") : globalThis.WaffleLength = length};
        try { assert.equal(await WaffleGit.openPrivateCopy({replaceProject: async p => { shown = p; return true; }}, await read(), commit), true); }
        finally { delete globalThis.WaffleLazy; globalThis.WaffleLength = length; }
        WaffleSignals.attach(shown);
        if (edited) Object.assign(shown.library.find(d => d.id === "land").footprint.pads[0], {x: 5, y: 5});
        assert.deepEqual(P.stale(boardOf(shown), defsOf(shown), {project: shown}), edited || offline ? ["top", "bottom"] : [], edited ? "edited before anything showed the board" : offline ? "nothing tells whether it was edited since" : "as the commit has it");
      }
    } finally { Object.assign(globalThis, given); }
  },
  async "a design merged from three files"() {
    const given = written(), note = (id, y) => p => boardOf(p).items.push({id, kind: "label", layer: "Top Overlay", x: 100, y, text: "Note", size: 1, angle: 0});
    const track = move => p => { const t = boardOf(p).items.find(i => i.id === "track"); t.points = t.points.map(move); };
    const mirrored = track(([x, y]) => [x, -y]), nothing = () => {};
    const merged = (sides, change = nothing) => {
      const sources = sides.map(edit => { const p = open(given.files, given.manifestPath); edit(p); return p; });
      const result = WaffleMerge3.merge(...sources), p = WaffleMerge3.resolve(result, {});
      WaffleSignals.attach(p);
      change(p);
      assert.equal(result.conflicts.length, 0);
      for (const source of sources) WaffleCopper.look(source, P);
      P.carryEvidence(p, sources);
      return p;
    };
    const stale = p => P.stale(boardOf(p), defsOf(p), {project: p});
    const notes = merged([nothing, note("ours", 100), note("theirs", 101)]);
    assert.deepEqual(stale(notes), []);
    assert.deepEqual(evidence(signedNow(notes)), ["5:", "5:"], "its rows keep what the earlier build wrote");
    // An edit from one side makes it stale, also a mirrored one, which that side's own file cannot tell.
    assert.deepEqual(stale(merged([nothing, note("ours", 100), track(([x, y]) => [x, y + 1])])), ["top"]);
    assert.deepEqual(stale(merged([nothing, note("ours", 100), mirrored])), ["top"]);
    // So does one that only the other side knows of: the base has another fill.
    const other = p => { boardOf(p).items.find(i => i.id === "top").copperBasis.inputs = "5:0"; };
    assert.deepEqual(stale(merged([other, mirrored, note("theirs", 101)])), ["top"]);
    assert.deepEqual(stale(merged([other, note("ours", 100), note("theirs", 101)])), []);
    // Evidence that came with other copper than its own does not count.
    assert.deepEqual(stale(merged([nothing, nothing, nothing], p => { const d = boardOf(p).pcbDrawing; d.pours = d.pours.filter(r => r.polygon !== "bottom"); })), ["bottom"]);
  },
  async "a script under Node, which loads what it needs itself"() {
    const {files, manifestPath} = written("pcb", E.longNets()), p = open(files, manifestPath), {WaffleLength: length} = globalThis;
    p.documents.forEach(WaffleCopper.reads);
    globalThis.WaffleLength = undefined;
    delete require.cache[paths.appFile("length-tuning.js")];
    try {
      await P.evidenceReady(p);
      assert.equal(P.inspectCopper(boardOf(p), defsOf(p), {project: p}).state, "current");
    } finally { globalThis.WaffleLength = length; }
  },
  async "a board new to the folder"() {
    const given = written(), S = await (await folder(given)).load(), back = open(given.files, given.manifestPath), owner = Object.assign(boardOf(back), {id: "other", name: "Other board"});
    await S.documents();
    S.project.documents.push(owner);
    S.session.record([{id: owner.id, kind: "pcb", name: owner.name, owner}]);
    const {files} = await S.session.designFiles(), saved = files.find(f => f.path === "Other board.wpcb");
    assert.deepEqual(evidence(new Map([["", saved.bytes]])), [null, null], "nothing has checked it");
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
      if (whole) assert.deepEqual(E.inputs(owner), [wrong ? null : "5:", "5:"], "an earlier build can recover the draft");
      const T = await window(), [offer] = await T.session.listDrafts();
      await T.session.resolveDraft(offer, "restore");
      assert.deepEqual(T.stale(), wrong ? ["top"] : []);
      // The library's pad moved after the draft was kept: what it says of the copper is not taken for true.
      T.pad();
      assert.deepEqual(T.stale(), ["top", "bottom"]);
    }
  },
  async "a private draft of the library alone, recovered here or in a copy"() {
    // (A copy holds what the draft has, and one document of the folder: here the board.)
    const p = E.project();
    p.documents = [boardOf(p)];
    const given = written("pcb", p), encoder = new TextEncoder(), all = ["top", "bottom"];
    const land = [...given.files.keys()].find(name => M.parse(given.files.get(name)).header.id === "land");
    // damage: what became of the folder's own file of that definition meanwhile. Nothing vouches for the copper then.
    const newer = new TextDecoder().decode(given.files.get(land)).replace(/"formatVersion":"[^"]*"/, '"formatVersion":"99.0"');
    for (const [how, edit, stale, damage] of [["restore", "name", []], ["restore", "pad", all], ["separate", "name", []], ["separate", "pad", all],
      ["separate", "name", all, "<<<<<<< ours\n"], ["separate", "name", all, ""], ["separate", "name", all, newer]]) {
      const store = shelf();
      let copy = null;
      const window = async (files = given.files) => {
        let S;
        const host = {project: () => S.project, info() {}, markUnsaved() {}, revision: () => 1, touchedAll() {}, async replaceProject(p) { copy = p; return true; },
          edit(fn) { fn(); S.whole({restored: true}); return true; }};
        const restoreDraft = await captureRestore(host, () => S.session);
        return S = await folder({...given, files}, {more: {draftStore: store, restoreDraft}});
      };
      const S = await (await window()).load();
      S[edit]();
      await S.session.flushDrafts({required: true});
      // Nobody has looked at the board there.
      const T = await window(damage === undefined ? given.files : new Map([...given.files, [land, encoder.encode(damage)]]));
      if (damage === undefined) await T.load();
      const [offer] = await T.session.listDrafts();
      await T.session.resolveDraft(offer, how);
      const project = how === "separate" ? copy : T.project;
      WaffleSignals.attach(project);
      assert.equal(project.library.length, 1);
      assert.deepEqual(P.stale(boardOf(project), defsOf(project), {project}), stale, [how, edit, damage?.slice(0, 7)].join());
    }
    // Beside the board, the folder's own definition is read for the copper of an earlier build alone.
    for (const [files, again] of [[given.files, true], [new Map(M.fromEditor(p).files.map(m => [m.path, F.serialize(m.file)])), false]]) {
      const store = shelf(), read = [], reads = answer => { read.push(...answer.files.map(f => f.path)); return answer; };
      let copy = null, T;
      const restoreDraft = await captureRestore({project: () => T.project, info() {}, markUnsaved() {}, revision: () => 1, touchedAll() {}, async replaceProject(p) { copy = p; return true; }}, () => T.session);
      const S = await (await folder({manifestPath: given.manifestPath, files}, {more: {draftStore: store}})).load(), path = [...files.keys()].find(name => M.parse(files.get(name)).header.id === "land");
      S.name();
      await S.session.flushDrafts({required: true});
      T = await folder({manifestPath: given.manifestPath, files}, {reads, more: {draftStore: store, restoreDraft}});
      read.length = 0;
      await T.session.resolveDraft((await T.session.listDrafts())[0], "separate");
      assert.equal(read.lastIndexOf(path) > read.indexOf(boardPath(files)), again);
      assert.ok(copy);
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
    await S.documents();
    const {files} = await S.session.designFiles();
    assert.deepEqual(evidence(new Map(files.map(f => [f.path, f.bytes]))), [null, "5:"]);
  },
  async "MCP: a part moved in the same pipeline that opens its board's draft"() {
    const call = (op, args = {}, body) => { const answer = WaffleHeadless(JSON.stringify({op, args}), body); return JSON.parse(answer.split("\n")[0]); };
    const given = E.project(), part = boardOf(given).items.find(i => i.id === "part");
    Object.assign(part, {x: 3, y: 3});
    P.apply(boardOf(given), defsOf(given), {project: given, reuse: false});
    const p = revised(p => { p.documents = p.documents.filter(d => d.kind !== "pcb"); }, given);
    try {
      call("load", {digest: "a"}, JSON.stringify(p));
      call("command", {command: "switch_revision", args: {revision: "A"}});
      call("move_component", {component: "U1", x: -3, y: -3});
      const {pours} = call("pour", {action: "list"});
      assert.deepEqual(pours.map(row => row.state), ["stale", "stale"]);
      assert.deepEqual(evidence(signedNow(JSON.parse(WaffleHeadless(JSON.stringify({op: "export", args: {}})).split("\n")[1]))), [null, null]);
    } finally { call("release"); }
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
