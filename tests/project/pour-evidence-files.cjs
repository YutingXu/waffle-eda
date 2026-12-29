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
  "follow", "i18n", "leave-project", "project-session", "folder-drafts", "folder-project-ui", "revision-store", "revisions", "legacy-command-contract", "commands-headless", "wire-edit", "board-edit", "pcb-edit", "sch-author",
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
    const given = written(), S = await (await folder(given)).load();
    assert.deepEqual(S.stale(), []);
    S.move(12);
    assert.deepEqual(S.stale(), ["top"]);
    assert.deepEqual(evidence(await S.save()), ["6:", "5:"]);
    S.move(-12);
    assert.deepEqual(S.stale(), []);
    // The file is the one that was opened: nothing differs in the design, so nothing does in its history.
    assert.equal(boardFile(await S.save()).rawRecord("top"), boardFile(given.files).rawRecord("top"));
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
  async "a pour locked in its file meanwhile: what a save says of its copper is no edit of it"() {
    for (const choice of ["merge", "keep"]) {
      const given = written(), S = await (await folder(given)).load(), name = boardPath(given.files), file = M.parse(given.files.get(name));
      assert.deepEqual(S.stale(), []);
      S.move(12);
      assert.deepEqual(S.stale(), ["top"]);
      const locked = F.applyDelta(file, {put: [{...file.get("top"), locked: true}]}).file;
      await S.outside(new Map([[name, F.serialize(locked)]]));
      await S.session.resolveConflict(S.id, choice);
      const saved = await S.save(), again = await S.reopen();
      assert.deepEqual([boardFile(saved).get("top").locked, ...evidence(saved)], [true, "6:", "5:"], choice);
      assert.deepEqual(again.stale(), ["top"], choice);
    }
  },
  async "a board that nobody edited keeps its file when another copy of the design was read first"() {
    const given = written("schematic"), S = await (await folder(given)).load(), copy = structuredClone(S.project), track = boardOf(copy).items.find(i => i.id === "track");
    track.points = track.points.map(([x, y]) => [x, -y]);
    assert.deepEqual(P.stale(boardOf(copy), defsOf(copy), {project: copy}), [], "its copper cannot be told from the board's");
    assert.deepEqual(S.stale(), ["top"], "the limit: one signature, two boards");
    const row = () => S.files().then(files => boardFile(files).rawRecord("top")), was = await row();
    S.define(owner => { owner.name = "Edited"; });
    S.grid(.5);
    await S.save();
    assert.equal(await row(), was);
  },
  async "a save signs no board that its edits do not reach"() {
    const S = await (await folder(written("schematic"))).load(), sheet = S.session.documents().find(d => d.kind === "schematic");
    await S.documents();
    assert.deepEqual(S.stale(), []);
    const real = globalThis.WafflePCBPours;
    let signed = 0;
    globalThis.WafflePCBPours = {...real, signScopeLayers: (...a) => { signed++; return real.signScopeLayers(...a); }};
    try {
      S.session.record([{id: sheet.id, kind: "schematic", put: [JSON.stringify({id: "note", kind: "wire", points: [[0, 0], [10, 0]]})]}]);
      S.session.record([{id: "other", kind: "library", owner: {id: "other", kind: "component", name: "Other", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "Other", pads: [], shapes: []}}, name: "Other"}]);
      await S.save();
      assert.equal(signed, 0);
      S.pad();
      assert.deepEqual(evidence(await S.save()), ["6:", "6:"], "the library edit that does reach it");
      assert.ok(signed > 0);
    } finally { globalThis.WafflePCBPours = real; }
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
  async "a board that was looked at is the design it was"() {
    for (const name of ["output-jobs.js", "release.js", "history-session.js", "visual-history-commands.js"]) require(paths.appFile(name));
    const {files, manifestPath} = written(), p = open(files, manifestPath), native = JSON.stringify(p);
    // The comparison of the design with its commit, as MCP asks for it.
    const compared = () => WaffleButter.invoke("visualHistory", {id: "git-compare", kind: "read", properties: {}}, {}, {source: "mcp", surface: "mcp", mode: "read", scope: {}, enabled: () => true,
      isCurrent: () => true, signal: {aborted: false}, project: p, native}, output => output.result.total);
    const hash = WaffleRelease.designHash(p);
    assert.deepEqual(P.stale(boardOf(p), defsOf(p), {project: p}), []);
    assert.equal(WaffleRelease.designHash(p), hash, "a release has the hash of one made before");
    assert.equal(await compared(), 0);
    assert.equal(JSON.stringify(p), native, "so the lock's copy and a proposal see no change either");
    boardOf(p).grid = .5;
    assert.notEqual(WaffleRelease.designHash(p), hash);
    assert.equal(await compared(), 1);
  },
  async "a design merged from three files"() {
    const given = written(), note = (id, y) => p => boardOf(p).items.push({id, kind: "label", layer: "Top Overlay", x: 100, y, text: "Note", size: 1, angle: 0});
    const track = move => p => { const t = boardOf(p).items.find(i => i.id === "track"); t.points = t.points.map(move); }, stale = p => P.stale(boardOf(p), defsOf(p), {project: p});
    const merged = (...sides) => {
      const sources = [() => {}, ...sides].map(edit => { const p = open(given.files, given.manifestPath); edit(p); return p; });
      const result = WaffleMerge3.merge(...sources), p = WaffleMerge3.resolve(result, {});
      WaffleSignals.attach(p);
      assert.equal(result.conflicts.length, 0);
      return p;
    };
    const notes = merged(note("ours", 100), note("theirs", 101));
    assert.deepEqual([stale(notes), E.inputs(boardOf(notes))], [[], ["5:", "5:"]]);
    assert.deepEqual(stale(merged(note("ours", 100), track(([x, y]) => [x, y + 1]))), ["top"]);
    assert.deepEqual(stale(merged(note("ours", 100), track(([x, y]) => [x, -y]))), ["top"], "mirrored, after a look at the copper");
  },
  async "an export of a board that nobody has shown has the copper of its file"() {
    const end = require("../support/import-worker.cjs")({client: true}), client = WaffleTranslatorClient;
    const gerber = async p => {
      const {files} = await client.export("gerber", p, {documentId: boardOf(p).id});
      return files.find(file => file.name.endsWith(".GTL")).text.replace(/^%TF\.CreationDate.*$/m, "");
    };
    try {
      // The copper is less than this build would fill, so a refill shows in the film.
      const less = () => {
        const p = E.project(), d = boardOf(p);
        d.pcbDrawing.pours = d.pcbDrawing.pours.map(r => r.polygon === "top" ? {...WafflePCBPours.region([E.rect(-10, 2, 10, 12)], "Top", "GND"), polygon: "top"} : r);
        for (const [id, basis] of P.copperBases(d, P.polygonSignatures(d, defsOf(p), {project: p}), ["top"])) d.items.find(i => i.id === id).copperBasis = basis;
        return p;
      };
      const filled = p => { const q = structuredClone(p); P.apply(boardOf(q), defsOf(q), {project: q, reuse: false}); return q; };
      const p = less(), now = await gerber(p);
      assert.notEqual(await gerber(filled(p)), now);
      assert.equal(await gerber(E.sign(p)), now, "copper of an earlier build, not looked at");
      assert.deepEqual(P.stale(boardOf(p), defsOf(p), {project: p}), []);
      assert.equal(await gerber(p), now, "and looked at");
      // A board that the export worker sees for the first time after the edit.
      const q = E.sign(less()), t = boardOf(q).items.find(i => i.id === "track");
      assert.deepEqual(P.stale(boardOf(q), defsOf(q), {project: q}), []);
      t.points = t.points.map(([x, y]) => [x, -y]);
      assert.equal(await gerber(q), await gerber(filled(q)), "a track mirrored after the look: the copper is filled for the film");
    } finally { end(); }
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
      // A Butter edit that nothing follows (the project's name; the objects of a board with pours settle, as at any
      // edit) reads the files it wrote again and keeps the rest of the loaded project.
      load();
      const p = open(given.files, given.manifestPath), q = structuredClone(p);
      q.name = "Changed";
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
