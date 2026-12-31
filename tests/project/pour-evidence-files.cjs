"use strict";
// Copper signed by an earlier Waffle build, through folder-project.js and mcp/headless.js.
if (!globalThis.process?.versions?.node) return; const assert = require("node:assert/strict"), path = require("node:path"), root = path.join(__dirname, "../..");
const H = require("../support/project-test.cjs"), {loadApp, withGlobals, shelf, captureRestore, openFolder} = H; require("../e2e/modules.cjs").load(root);
loadApp("format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project",
  "proposal", "merge3", "pour-manager", "command-broker", "follow", "i18n", "leave-project", "project-session", "folder-drafts",
  "folder-project-ui", "revision-store", "revisions", "legacy-command-contract", "commands-headless", "wire-edit", "board-edit",
  "pcb-edit", "sch-author", "project-history-summary", "format-2-git", "window-workspace");
require("../../mcp/folder-save.js"); const E = require("../support/earlier-copper.cjs"), F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour;
const {boardOf, defsOf, covers, open, written} = E; const boardFile = files => [...files.values()].map(b => M.parse(b)).find(f => f.header.kind === "pcb");
const boardPath = files => [...files.keys()].find(n => n.endsWith(".wpcb"));
const evidence = files => ["top", "bottom"].map(id => boardFile(files).get(id).copperBasis?.inputs.slice(0, 2) ?? null);
const inPlace = ({result, old, list, at}) => { if (!old) list.splice(at, 0, result.owner); return old ? WaffleFolderProject.update(old, result.owner) : result.owner; };
async function folder({files, manifestPath}, {reads, more = {}} = {}) {
  const storage = WaffleBrowserProject.create(manifestPath, files, {temporary: !more.draftStore, draftScope: "folder"});
  const host = {...storage.host, folderLocalState: async () => true, ...(reads && {folderRead: async ask => reads(await storage.host.folderRead(ask))})};
  const session = await openFolder(storage, {install: inPlace, ...more, host});
  const id = [...M.manifest(M.parse(files.get(manifestPath))).members].find(m => m.kind === "pcb").id, S = {
    session, id, project: session.project, get doc() { return session.loadedDocument(id); },
    async load() { await session.ensureDocument(id, {purpose: "test"}); await session.requireClosure({purpose: "copper scopes", only: [id, "land"], assets: false}); return S; },
    async documents() { for (const ref of session.documents()) await session.ensureDocument(ref.id, {purpose: "test"}); },
    library: () => session.requireClosure({purpose: "copper scopes", only: ["land"], assets: false}), stale: () => P.stale(S.doc, defsOf(session.project), {project: session.project}),
    films: () => P.outputCopper(structuredClone(S.doc), defsOf(session.project), {project: session.project, solve: false}).state,
    move(y) { const t = S.doc.items.find(i => i.id === "track"); t.points = [[-20, y], [20, y]]; session.record([{id, kind: "pcb", put: [JSON.stringify(t)]}]); },
    grid(g) { S.doc.grid = g; const {items, ...s} = S.doc; void items; session.record([{id, kind: "pcb", settings: structuredClone(s)}]); },
    whole(o) { const {items, ...s} = S.doc; session.record([{id, kind: "pcb", settings: structuredClone(s), put: items.map(r => JSON.stringify(r))}], o); }, define(fn) {
      const at = session.project.library.findIndex(d => d.id === "land"), o = structuredClone(session.project.library[at]);
      fn(o); session.project.library[at] = o; session.record([{id: "land", kind: "library", owner: o, name: o.name}]);
    }, pad(x = 5, y = 5) { S.define(o => Object.assign(o.footprint.pads[0], {x, y})); }, async files() {
      const {lease} = await storage.host.folderReadLease({grant: storage.grant});
      try { return new Map((await storage.host.folderRead({grant: storage.grant, lease, paths: [...files.keys()]})).files.map(f => [f.path, f.bytes])); }
      finally { await storage.host.folderRelease({grant: storage.grant, lease}); }
    }, async outside(changes) {
      const {lease} = await storage.host.folderReadLease({grant: storage.grant}), held = [...changes.keys()].filter(n => files.has(n));
      const {files: now} = await storage.host.folderRead({grant: storage.grant, lease, paths: held}); await storage.host.folderRelease({grant: storage.grant, lease});
      const plan = [...changes].map(([n, b]) => ({path: n, expected: now.find(f => f.path === n)?.sha256 ?? null, text: H.decode(b)}));
      await storage.host.folderCommit({grant: storage.grant, manifest: manifestPath, plan}); await session.synchronize([...changes.keys()]);
    }, async save() { assert.ok((await session.save({all: true})).saved); return S.files(); },
    async reopen() { const now = await S.files(); await session.close(); return (await folder({files: now, manifestPath})).load(); }
  };
  return S;
}
const cases = {
  async "opened, changed elsewhere and saved: no polygon row is written again, looked at or not"() {
    for (const looked of [true, false]) {
      const given = written(), S = await (await folder(given)).load(); if (looked) assert.deepEqual(S.stale(), []);
      assert.equal(S.session.dirty, false); S.grid(.5); const saved = await S.save();
      for (const id of ["top", "bottom"]) assert.equal(boardFile(saved).rawRecord(id), boardFile(given.files).rawRecord(id)); assert.deepEqual((await S.reopen()).stale(), []);
    }
  }, async "saved while stale, then put back and saved"() {
    const given = written(), S = await (await folder(given)).load();
    assert.deepEqual(S.stale(), []); S.move(12); assert.deepEqual([S.stale(), evidence(await S.save())], [["top"], ["6:", "5:"]]);
    S.move(-12); assert.deepEqual([S.stale(), boardFile(await S.save()).rawRecord("top")], [[], boardFile(given.files).rawRecord("top")]);
    let again = await S.reopen(); assert.deepEqual(again.stale(), []); again.move(12); await again.save(); again = await again.reopen();
    assert.deepEqual(again.stale(), ["top"]); again.move(-12); assert.deepEqual(again.stale(), []);
  }, async "a library edit reaches a board that has no edit of its own, and can be taken back"() {
    const S = await (await folder(written())).load(); assert.deepEqual(S.stale(), []); S.pad(); assert.deepEqual([S.stale(), evidence(await S.save())], [["top", "bottom"], ["6:", "6:"]]);
    S.pad(-5, -5); assert.deepEqual(S.stale(), []); await S.save(); assert.equal((await S.session.save({all: true})).clean, true); S.pad(); await S.save(); const again = await S.reopen();
    assert.ok(covers(again.doc, "Top", 5, 5) && again.films() !== "current"); assert.deepEqual(again.stale(), ["top", "bottom"]);
  }, async "a pour locked in its file meanwhile: what a save says of its copper is no edit of it"() {
    for (const choice of ["merge", "keep"]) {
      const given = written(), S = await (await folder(given)).load(), name = boardPath(given.files), file = M.parse(given.files.get(name));
      assert.deepEqual(S.stale(), []); S.move(12); assert.deepEqual(S.stale(), ["top"]);
      await S.outside(new Map([[name, F.serialize(F.applyDelta(file, {put: [{...file.get("top"), locked: true}]}).file)]]));
      await S.session.resolveConflict(S.id, choice); const saved = await S.save(), again = await S.reopen();
      assert.deepEqual([boardFile(saved).get("top").locked, ...evidence(saved), again.stale()], [true, "6:", "5:", ["top"]], choice);
    }
  }, async "a board that nobody edited keeps its file when another copy of the design was read first"() {
    const given = written("schematic"), S = await (await folder(given)).load(), copy = structuredClone(S.project), t = boardOf(copy).items.find(i => i.id === "track");
    t.points = t.points.map(([x, y]) => [x, -y]); assert.deepEqual([P.stale(boardOf(copy), defsOf(copy), {project: copy}), S.stale()], [[], ["top"]]);
    const row = () => S.files().then(f => boardFile(f).rawRecord("top")), was = await row();
    S.define(o => { o.name = "Edited"; }); S.grid(.5); await S.save(); assert.equal(await row(), was);
  }, async "a save signs no board that its edits do not reach"() {
    const S = await (await folder(written("schematic"))).load(), sheet = S.session.documents().find(d => d.kind === "schematic");
    await S.documents(); assert.deepEqual(S.stale(), []); const real = globalThis.WafflePCBPours; let signed = 0;
    await withGlobals({WafflePCBPours: {...real, signScopeLayers: (...a) => (signed++, real.signScopeLayers(...a))}}, async () => {
      S.session.record([{id: sheet.id, kind: "schematic", put: [JSON.stringify({id: "note", kind: "wire", points: [[0, 0], [10, 0]]})]}]);
      S.session.record([{id: "other", kind: "library", name: "Other",
        owner: {id: "other", kind: "component", name: "Other", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "Other", pads: [], shapes: []}}}]);
      await S.save(); assert.equal(signed, 0); S.pad(); assert.deepEqual(evidence(await S.save()), ["6:", "6:"]); assert.ok(signed > 0);
    });
  }, async "a copy of the project, with the board written whole"() {
    const S = await (await folder(written(), {more: {draftStore: shelf()}})).load(); assert.deepEqual(S.stale(), []); S.move(12); S.whole(); await S.documents();
    assert.deepEqual([evidence(new Map((await S.session.designFiles()).files.map(f => [f.path, f.bytes]))), evidence(await S.save())], [["6:", "5:"], ["6:", "5:"]]);
  }, async "a private draft"() {
    const large = E.project();
    for (let k = 0; k < 900; k++) boardOf(large).items.push({id: "note" + k, kind: "label", layer: "Top Overlay", x: 100, y: k, text: "Note " + k, size: 1, angle: 0});
    for (const [given, whole] of [[written(), true], [written("pcb", large), false]]) for (const wrong of [false, true]) {
      const store = shelf(), win = async () => {
        let S;
        const restoreDraft = await captureRestore({project: () => S.project, info() {}, markUnsaved() {}, revision: () => 1,
          replaceProject: async () => true, touchedAll() {}, edit(fn) { fn(); S.whole({restored: true}); return true; }}, () => S.session);
        return S = await (await folder(given, {more: {draftStore: store, restoreDraft}})).load();
      };
      const S = await win(); assert.deepEqual(S.stale(), []); if (wrong) S.move(12); else S.grid(.5); await S.session.flushDrafts({required: true});
      const [{members}] = store.data.values(), {owner, edits} = members.get(S.id); assert.deepEqual([!!owner, !!edits], [whole, !whole]);
      if (whole) assert.deepEqual(E.inputs(owner), [wrong ? "6:" : "5:", "5:"]); const T = await win(), [offer] = await T.session.listDrafts();
      await T.session.resolveDraft(offer, "restore"); assert.deepEqual(T.stale(), wrong ? ["top"] : []); T.pad(); assert.deepEqual(T.stale(), ["top", "bottom"]);
    }
  }, async "a board that was looked at is the design it was"() {
    loadApp("output-jobs", "release", "history-session", "visual-history-commands");
    const {files, manifestPath} = written(), p = open(files, manifestPath), native = JSON.stringify(p), hash = WaffleRelease.designHash(p);
    const ctx = {source: "mcp", surface: "mcp", mode: "read", scope: {}, enabled: () => true, isCurrent: () => true, signal: {aborted: false}, project: p, native};
    const compared = () => WaffleButter.invoke("visualHistory", {id: "git-compare", kind: "read", properties: {}}, {}, ctx, o => o.result.total);
    assert.deepEqual([P.stale(boardOf(p), defsOf(p), {project: p}), WaffleRelease.designHash(p), await compared(), JSON.stringify(p)], [[], hash, 0, native]);
    boardOf(p).grid = .5; assert.notEqual(WaffleRelease.designHash(p), hash); assert.equal(await compared(), 1);
  }, async "a design merged from three files"() {
    const given = written(), note = (id, y) => p => boardOf(p).items.push({id, kind: "label", layer: "Top Overlay", x: 100, y, text: "Note", size: 1, angle: 0});
    const trk = move => p => { const t = boardOf(p).items.find(i => i.id === "track"); t.points = t.points.map(move); }; const stale = p => P.stale(boardOf(p), defsOf(p), {project: p});
    const merged = (...sides) => {
      const res = WaffleMerge3.merge(...[() => {}, ...sides].map(fn => { const p = open(given.files, given.manifestPath); fn(p); return p; }));
      const p = WaffleMerge3.resolve(res, {}); WaffleSignals.attach(p); assert.equal(res.conflicts.length, 0); return p;
    };
    const notes = merged(note("ours", 100), note("theirs", 101));
    assert.deepEqual([stale(notes), E.inputs(boardOf(notes)), stale(merged(note("ours", 100), trk(([x, y]) => [x, y + 1]))),
      stale(merged(note("ours", 100), trk(([x, y]) => [x, -y])))], [[], ["5:", "5:"], ["top"], ["top"]]);
  }, async "an export of a board that nobody has shown has the copper of its file"() {
    const end = require("../support/import-worker.cjs")({client: true}), client = WaffleTranslatorClient;
    const gerber = async p => (await client.export("gerber", p, {documentId: boardOf(p).id})).files.find(f => f.name.endsWith(".GTL")).text.replace(/^%TF\.CreationDate.*$/m, "");
    try {
      const less = () => {
        const p = E.project(), d = boardOf(p);
        d.pcbDrawing.pours = d.pcbDrawing.pours.map(r => r.polygon === "top" ? {...WafflePCBPours.region([E.rect(-10, 2, 10, 12)], "Top", "GND"), polygon: "top"} : r);
        for (const [id, basis] of P.copperBases(d, P.polygonSignatures(d, defsOf(p), {project: p}), ["top"])) d.items.find(i => i.id === id).copperBasis = basis; return p;
      };
      const filled = p => { const q = structuredClone(p); P.apply(boardOf(q), defsOf(q), {project: q, reuse: false}); return q; }; const p = less(), now = await gerber(p);
      assert.notEqual(await gerber(filled(p)), now); assert.deepEqual([await gerber(E.sign(p)), P.stale(boardOf(p), defsOf(p), {project: p}), await gerber(p)], [now, [], now]);
      const q = E.sign(less()), t = boardOf(q).items.find(i => i.id === "track"); assert.deepEqual(P.stale(boardOf(q), defsOf(q), {project: q}), []);
      t.points = t.points.map(([x, y]) => [x, -y]); assert.equal(await gerber(q), await gerber(filled(q)));
    } finally { end(); }
  }, async "MCP: a copy that a tool works on before anything looked at the board"() {
    loadApp("canvas", "layout-transplant"); require("../../mcp/svg-canvas.js");
    const project = E.project(), call = (op, args = {}, body) => WaffleHeadless(JSON.stringify({op, args}), body);
    for (const x of [-25, 25]) boardOf(project).items.push({id: "via" + x, kind: "via", layer: "Multi", net: "GND", x, y: 10, diameter: .8, drill: .4});
    P.apply(boardOf(project), defsOf(project), {project, reuse: false}); const given = written("schematic", project), p = open(given.files, given.manifestPath);
    p.variants = [{id: "lite", name: "Lite", parts: {part: {fitted: false}}}];
    const block = {id: "block", format: "atrium-block", version: 1, name: "Block", size: [3, 2], library: [],
      items: [{id: "note", kind: "label", layer: "Top Overlay", x: 1, y: 1, text: "Note", size: 1, angle: 0}]};
    const beside = structuredClone(p); beside.documents.push({...boardOf(Waffle.project("")), id: "imported", name: "Imported", pcbDrawing: {annotations: {}, sourceFill: true}});
    const render = () => call("render", {variant: "Lite", format: "svg", document_id: boardOf(p).id});
    const transplant = () => JSON.parse(call("transplant_layout_block", {mode: "plan", at: [300, 300], verify: true}, JSON.stringify(block))).verification.drc;
    try {
      for (const [proj, tool] of [[p, render], [beside, render], [p, transplant]]) {
        const [first, shown] = [false, true].map(looked => {
          call("load", {digest: "a"}, JSON.stringify(proj));
          if (looked) assert.deepEqual(JSON.parse(call("pour", {action: "list", document_id: boardOf(proj).id})).pours.map(r => r.state), ["current", "current"]); return tool();
        });
        assert.deepEqual(first, shown);
      }
    } finally { call("release"); }
  }, async "MCP: a proposal, a folder save and what is read again after it"() {
    const given = written(), call = (op, args = {}, body) => {
      const ans = WaffleHeadless(JSON.stringify({op, args}), body), c = ans.indexOf("\n");
      return c < 0 ? {result: JSON.parse(ans)} : {result: JSON.parse(ans.slice(0, c)), body: ans.slice(c + 1)};
    };
    const states = () => Object.fromEntries(call("pour", {action: "list"}).result.pours.map(r => [r.id, r.state]));
    const files = new Map([...given.files].map(([n, b]) => [n, M.parse(b)])), rootFile = files.get(given.manifestPath); files.delete(given.manifestPath);
    globalThis.WaffleMCPFolder = {saved: () => ({root: rootFile, manifest: M.manifest(rootFile), version: "a", files})};
    const load = () => call("load", {digest: "a"}, JSON.stringify(open(given.files, given.manifestPath)));
    const edit = ch => { const p = JSON.parse(call("export").body); ch(p); call("adopt", {}, JSON.stringify(p)); };
    const planned = () => {
      const row = JSON.parse(call("save_folder", {manifest: given.manifestPath}).body).find(e => e.path.endsWith(".wpcb"));
      return row && (row.text ?? row.edits.map(e => e.insert).join(""));
    };
    try {
      load(); assert.deepEqual(states(), {top: "current", bottom: "current"});
      edit(p => { boardOf(p).grid = .5; }); assert.deepEqual(states(), {top: "current", bottom: "current"}); assert.doesNotMatch(planned(), /pourUnverified|"inputs"/);
      load(); edit(p => Object.assign(p.library.find(d => d.id === "land").footprint.pads[0], {x: 5, y: 5})); assert.deepEqual(states(), {top: "stale", bottom: "stale"});
      assert.match(call("proposal", {tool: "test"}).body, /"after": "6:/); assert.equal(planned().match(/"inputs":"6:/g).length, 2);
      // An edit that nothing follows (the project's name; the objects of a board with pours settle, as at any edit) reads the
      // files it wrote again and keeps the rest of the loaded project.
      load(); const p = open(given.files, given.manifestPath), q = structuredClone(p); q.name = "Changed";
      WaffleButter.register("evidence", {value: () => ({result: {}, ops: WaffleProposal.diff(p, q)})});
      const res = call("butter_command", {feature: "evidence", spec: {id: "value", kind: "edit", properties: {}}, args: {},
        mode: "write", allowWrite: true, sourceRevision: "a", enabled: ["evidence"], nested: {}}).result;
      assert.equal(res.changes, 1); call("commit_butter", {previous: "a", digest: "b"}, JSON.stringify({documents: [boardOf(q)]}));
      assert.deepEqual(states(), {top: "current", bottom: "current"});
    } finally { call("release"); delete globalThis.WaffleMCPFolder; }
  }
};
require("../support/async-suite.cjs")(async () => {
  for (const [name, run] of Object.entries(cases)) { await run(); console.log("ok - " + name); } console.log(Object.keys(cases).length + " pour-evidence-files tests passed");
}, {exit: true});
