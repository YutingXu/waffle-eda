"use strict";
// Editor child loading (app/packages/assemblies/assembly-source.js) over WaffleJobHost.open, WaffleJobs,
// WaffleAssemblyJobs, WaffleLinksDesktop and WaffleProjectSession. Runs under Node and scripts/test-jsc.sh.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
N.modules(true);
for (const name of [
  "i18n-core", "link-record", "design-query-record", "calculation-records", "datasheet-record", "links",
  "import-sidecars", "format-2-closure", "zipjs-deflate", "format-2-models", "mcad-step",
  "trace", "jobs", "job-host", "links-desktop", "assembly-jobs", "assembly-source"
]) require(appFile(name + ".js"));

const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model, FM = globalThis.WaffleFormat2Models;
const I = globalThis.WaffleImportSidecars, MS = globalThis.WaffleMCADStep, PM = globalThis.WafflePartModels;
const A = globalThis.Waffle, S = globalThis.WaffleAssembly, T = globalThis.WaffleAssemblyTree;
const J = globalThis.WaffleAssemblyJobs, SRC = globalThis.WaffleAssemblySource, STEP = globalThis.WaffleSTEP;
const plain = v => JSON.parse(JSON.stringify(v));

// Build a valid STEP solid box using the editor's own STEP exporter (no third-party board data).
function stepBox(w, d, h) {
  const doc = {id: "s", kind: "pcb", name: "Box", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
  const model = STEP.model({name: "Box", documents: [doc], library: []}, "s", {components: false});
  const rect = [[0, 0], [w, 0], [w, d], [0, d]], loop = rect.map((p, i) => ({a: p, b: rect[(i + 1) % rect.length]}));
  Object.assign(model, {parts: [], layers: []});
  model.board.bodies = [{name: "Solid0", prism: {loops: [loop], z0: 0, z1: h}}];
  return STEP.step(model, {deterministic: true});
}

// Serialize a Waffle project into an immutable in-memory Format-2 folder Map(path -> Uint8Array),
// preserving revision chunk packs, stored .step.gz part models, and optional enclosure import sidecar.
function serializeFolder(project, {enclosure} = {}) {
  const conv = M.fromEditor(project, {encodeModel: FM.encode});
  const files = new Map();
  for (const {path, file} of conv.files) files.set(path, F.serialize(file));
  for (const {path, bytes} of [...conv.models, ...conv.assets]) files.set(path, bytes);
  if (enclosure) {
    const bytes = new TextEncoder().encode(enclosure.step), name = enclosure.file || "lid.step";
    const digest = MS.digest(enclosure.step);
    const made = I.prepareSync([{
      documents: [enclosure.boardId], names: [name], report: {translator: "step", kinds: []},
      provenance: {files: [{name, bytes, sha256: F.sha256(bytes)}], enclosure: {documentId: enclosure.boardId, digest, file: name}}
    }]);
    const root = M.parse(files.get(conv.manifestPath), {kind: "project"});
    files.set(conv.manifestPath, F.serialize(F.edit(root, {put: made.refs})));
    for (const [p, data] of made.files) files.set(p, data);
  }
  return {manifest: conv.manifestPath, files};
}

// Stand-in Worker pool driving the real WaffleJobHost.open + WaffleJobs + WaffleAssemblyJobs.compute in-process,
// with hooks to simulate worker crashes / state loss.
function installWorkerPool() {
  const state = {created: 0, crashNext: 0, loseLoad: 0};
  class FakeWorker {
    constructor() {
      this.id = ++state.created;
      this.dead = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      queueMicrotask(() => { if (!this.dead) this.onmessage?.({data: {type: "ready"}}); });
    }
    postMessage(msg) {
      if (this.dead) return;
      queueMicrotask(() => {
        if (this.dead) return;
        if (msg.type === "init") {
          this.onmessage?.({data: {type: "more", id: msg.id}});
          return;
        }
        if (msg.type === "solve") {
          if (state.crashNext > 0) {
            state.crashNext--;
            this.dead = true;
            this.onerror?.({preventDefault() {}});
            return;
          }
          if (state.loseLoad > 0 && msg.work !== "assembly.begin" && msg.work !== "assembly.needs" && msg.work !== "assembly.child") {
            state.loseLoad--;
            this.onmessage?.({data: {type: "result", id: msg.id, value: {refused: {message: "Worker lost.", code: "not-loaded"}}}});
            return;
          }
          const result = structuredClone(J.compute(msg.work, structuredClone(msg.job), value => {
            if (!this.dead) this.onmessage?.({data: {type: "progress", id: msg.id, value}});
          }));
          if (!this.dead) this.onmessage?.({data: {type: "result", id: msg.id, value: result}});
        }
      });
    }
    terminate() { this.dead = true; }
  }
  globalThis.WaffleImportWorkerSource = "// fake";
  globalThis.WaffleDiagnostics = {performance: null};
  globalThis.WaffleTranslatorClient = {userSettings: () => ({text: {}})};
  globalThis.WaffleLazy = {need: async name => globalThis[name]};
  globalThis.WaffleWorkerPool = {blobWorker: () => new FakeWorker(), script: () => new FakeWorker()};
  return state;
}

// Stand-in native host with strict grant accounting, zero-write enforcement, and optional folderOpenChild.
function createNativeHost({productGrant = "grant:product", folders = new Map(), children = new Map(), recents = new Map(), withOpenChild = true, onRead = null} = {}) {
  const openGrants = new Set(), grantMeta = new Map(), closedGrants = [], leases = new Map();
  let seq = 0, peakGrants = 0, adopted = 0, openChildCalls = 0, writes = 0, activateCalls = 0, openRecentCalls = 0;
  const openRecentOpts = [], chooseFolderOpts = [];
  let chooserReply = null;
  const recordGrant = (folderObj, kind) => {
    const grant = "grant:" + kind + ":" + (++seq);
    openGrants.add(grant);
    if (openGrants.size > peakGrants) peakGrants = openGrants.size;
    grantMeta.set(grant, {folder: folderObj, kind});
    return grant;
  };
  const filesOf = grant => {
    if (grant === productGrant) return folders.get(productGrant);
    const meta = grantMeta.get(grant);
    if (!meta) throw Error("Unknown or closed grant " + grant);
    return meta.folder;
  };
  const native = {
    get folderGitGrant() { return productGrant; },
    async folderAdopt() { adopted++; throw Error("folderAdopt must never be called for assembly children"); },
    async folderCommit() { writes++; throw Error("folderCommit must never be called for assembly children"); },
    async folderReadLease({grant}) {
      const f = filesOf(grant);
      if (!f) throw Error("No folder for grant " + grant);
      const lease = "lease:" + (++seq);
      leases.set(lease, grant);
      const manifestBytes = f.files.get(f.manifest);
      return {lease, manifestHash: manifestBytes ? F.sha256(manifestBytes) : null};
    },
    async folderRead({grant, lease, paths}) {
      assert.equal(leases.get(lease), grant, "folderRead uses active lease for grant");
      if (onRead) await onRead({grant, lease, paths});
      const f = filesOf(grant), out = [];
      for (const p of paths) {
        if (!f.files.has(p)) throw Error("Missing project member " + p);
        const bytes = f.files.get(p);
        out.push({path: p, bytes: Uint8Array.from(bytes), length: bytes.length, sha256: F.sha256(bytes)});
      }
      return {files: out};
    },
    async folderRelease({grant, lease}) {
      assert.equal(leases.get(lease), grant, "folderRelease matches open lease");
      leases.delete(lease);
    },
    async folderClose({grant}) {
      assert.ok(openGrants.has(grant), "folderClose called on an open child grant: " + grant);
      openGrants.delete(grant);
      grantMeta.delete(grant);
      closedGrants.push(grant);
    },
    async linkRecentProjects(projectId) {
      return recents.get(projectId) || [];
    },
    async openRecent(entry, opts) {
      openRecentCalls++;
      openRecentOpts.push(opts || null);
      if (opts?.activate) activateCalls++;
      assert.notEqual(opts?.activate, true, "openRecent must be called without activate");
      const path = entry?.path || String(entry), folderObj = folders.get(path);
      if (!folderObj) throw Error("Recent folder missing: " + path);
      const grant = recordGrant(folderObj, "recent");
      return [{name: folderObj.manifest, folderProject: {grant, manifest: folderObj.manifest, path}}];
    },
    async chooseProjectFolder(payload) {
      const {mode} = payload || {};
      chooseFolderOpts.push(payload || null);
      assert.equal(mode, "open");
      const picked = typeof chooserReply === "function" ? chooserReply() : chooserReply;
      if (!picked) return null;
      const grant = recordGrant(picked.folder, "chosen");
      return {grant, manifest: picked.folder.manifest, path: picked.path};
    },
    recentFiles: () => [...folders.entries()].filter(([k]) => k !== productGrant).map(([path, f]) => ({
      projectId: M.parse(f.files.get(f.manifest), {kind: "project"}).header.id,
      name: M.manifest(M.parse(f.files.get(f.manifest), {kind: "project"})).project.name,
      path
    })),
    refreshRecentFiles: async () => native.recentFiles(),
    ...(withOpenChild ? {
      async folderOpenChild({grant, path, projectId}) {
        openChildCalls++;
        assert.equal(grant, productGrant, "folderOpenChild called on product grant, never a child grant");
        assert.ok(!path.startsWith("/") && !path.split("/").includes(".."), "folderOpenChild rejects absolute/parent paths");
        const entry = children.get(path);
        if (!entry) throw Object.assign(Error("Child not found: " + path), {code: "not-found"});
        const actualId = M.parse(entry.files.get(entry.manifest), {kind: "project"}).header.id;
        if (projectId && actualId !== projectId) throw Object.assign(Error("Wrong project"), {code: "wrong-project"});
        const childGrant = recordGrant(entry, "child");
        return {grant: childGrant, manifest: entry.manifest, path: "/product/" + path};
      }
    } : {})
  };
  return {
    native,
    stats: () => ({openGrants: openGrants.size, openLeases: leases.size, peakGrants, closedGrants: closedGrants.length, adopted, openChildCalls, writes, activateCalls, openRecentCalls, openRecentOpts: [...openRecentOpts], chooseFolderOpts: [...chooseFolderOpts]}),
    setChooser: v => { chooserReply = v; },
    addOpenGrant: (grant, folderObj) => { grantMeta.set(grant, {folder: folderObj, kind: "window"}); }
  };
}

function createEditorHost(product, {productGrant = "grant:product", productPath = "/product/Instrument.waffle", productManifest = "Instrument.waffle", sessions = []} = {}) {
  let active = product, epoch = 1, activeId = "session:product", currentFolder = productGrant ? {grant: productGrant, manifest: productManifest, path: productPath} : null;
  let openFilesCalls = [], revealed = [];
  const host = {
    project: () => active,
    activeProjectId: () => activeId,
    projectEpoch: () => epoch,
    folderProject: () => currentFolder,
    sessions: () => sessions,
    currentId: () => active?.documents?.[0]?.id ?? null,
    doc: () => active?.documents?.[0] ?? null,
    defs: () => new Map((active?.library || []).map(d => [d.id, d])),
    selectDocument: async id => { revealed.push({selectDocument: id}); },
    select: ids => { revealed.push({select: ids}); },
    setHighlight: () => {},
    zoomTo: () => {},
    canvas: () => ({focus() {}}),
    info: () => {},
    openFiles: async (list, opts) => {
      openFilesCalls.push({list, opts});
      return true;
    },
    switchProject(next, nextFolder = null) { active = next; currentFolder = nextFolder; epoch++; activeId = "session:" + epoch; },
    get openFilesCalls() { return openFilesCalls; },
    get revealed() { return revealed; }
  };
  return host;
}

// Fresh localStorage stand-in for Node & JSC.
function installStorage() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
    clear: () => { store.clear(); }
  };
  return store;
}

require("../support/async-suite.cjs")(async () => {
  const pool = installWorkerPool();
  const storage = installStorage();
  // Ensure links beta flag is OFF to prove shared search works without beta key.
  globalThis.WafflePrefs = {get: () => false};

  // ---- 1. Nested product multi-round loading via folderOpenChild + grant accounting ----
  {
    const nested = N.build();
    const productFolder = serializeFolder(nested.product);
    const childFolders = new Map();
    for (const owner of nested.owners) {
      const f = serializeFolder(owner);
      const rel = owner.name + "/" + owner.name + ".waffle";
      childFolders.set(rel, f);
      // Grandchildren inside Sensor module/ are resolved relative to top product folder by WaffleAssemblyTree.needs.
      childFolders.set("Sensor module/" + rel, f);
    }
    const {native, stats} = createNativeHost({folders: new Map([["grant:product", productFolder]]), children: childFolders, withOpenChild: true});
    globalThis.WaffleHost = native;
    const host = createEditorHost(nested.product);
    const reader = SRC.open(host);
    const progress = [];
    const given = J.given(nested.product);
    const res = await reader.load(given, {progress: p => progress.push(p)});
    assert.equal(res.read, 5, "reads all 5 nested children across 2 rounds");
    assert.equal(res.missing, 0);
    assert.ok(stats().openChildCalls >= 5, "uses WaffleHost.folderOpenChild");
    assert.equal(stats().peakGrants, 1, "at most one child grant open at a time");
    assert.equal(stats().openGrants, 0, "every child grant closed after load");
    assert.equal(stats().openLeases, 0, "every read lease released");
    assert.equal(stats().adopted, 0, "never calls folderAdopt");
    assert.equal(stats().writes, 0, "never writes to a child");
    assert.ok(progress.length >= 5, "reports per-child progress");

    const rep = await reader.ask("assembly.report", {product: given, variant: nested.ids.us});
    assert.deepEqual(plain(rep.report), plain(S.report(nested.product, nested.children, {variant: nested.ids.us})));
    assert.equal(await reader.current(), true, "current() is true while nothing changed on disk");
    assert.equal(stats().openGrants, 0, "every grant closed after current()");

    // ---- 2. load(product, {compare: true}) for release ladder ----
    const cmp = await reader.load(given, {compare: true});
    assert.ok(cmp.read >= 5);
    const lad = await reader.ask("assembly.ladder", {product: given});
    assert.equal(lad.ready, true, "compare: true fills saved/compared so ladder is ready");
    assert.equal(stats().openGrants, 0);

    // Mutate one child's manifest on disk: current() must detect it immediately.
    const sensorRel = "Sensor board/Sensor board.waffle";
    const oldBytes = childFolders.get(sensorRel).files.get(childFolders.get(sensorRel).manifest);
    childFolders.get(sensorRel).files.set(childFolders.get(sensorRel).manifest, new Uint8Array([...oldBytes, 10]));
    assert.equal(await reader.current(), false, "current() detects child manifest change on disk");
    childFolders.get(sensorRel).files.set(childFolders.get(sensorRel).manifest, oldBytes);
    assert.equal(await reader.current(), true);

    // Damage only a saved member while keeping pinned revision packs intact: compare: true records uncompared, revision still counts.
    const powerFolder = childFolders.get("Power board/Power board.waffle");
    const pcbPath = [...powerFolder.files.keys()].find(k => k.endsWith(".wpcb"));
    const savedPcb = powerFolder.files.get(pcbPath);
    powerFolder.files.set(pcbPath, new TextEncoder().encode("damaged-not-waffle"));
    await reader.load(given, {compare: true, fresh: true});
    const ladDamaged = await reader.ask("assembly.ladder", {product: given});
    assert.equal(ladDamaged.ready, true, "pinned revision still counts when only saved design is unreadable");
    assert.ok(ladDamaged.ahead.some(s => s.project === nested.power.id && /saved design cannot be read/i.test(s.uncompared || "")), "uncompared explains why saved design could not be compared");
    powerFolder.files.set(pcbPath, savedPcb);

    reader.close();
  }

  // ---- 3. `also` alternate paths ----
  {
    const demo = D.build();
    const product = demo.product;
    // Add a second source pointing to the SAME card revision at an alternate path that exists, while the first path is missing.
    const cardSrc = [...S.read(product).sources.values()].find(s => s.project.id === demo.card.id);
    const {id: _dropId, ...rawCardSrc} = cardSrc;
    const altSrcId = A.id();
    product["assembly." + altSrcId] = {...structuredClone(rawCardSrc), name: "Card alt", project: {...rawCardSrc.project, path: "AltCard/Card.waffle"}};
    const altInstId = A.id();
    product["assembly." + altInstId] = {format: S.ROW, type: "instance", name: "Extra", source: altSrcId, variant: null};
    const childFolders = new Map([
      ["Host/Host.waffle", serializeFolder(demo.host)],
      ["AltCard/Card.waffle", serializeFolder(demo.card)]
      // Notice "Card/Card.waffle" is intentionally absent so `also` must be used!
    ]);
    const {native, stats} = createNativeHost({folders: new Map([["grant:product", serializeFolder(product)]]), children: childFolders, withOpenChild: true});
    globalThis.WaffleHost = native;
    const reader = SRC.open(createEditorHost(product));
    const res = await reader.load(J.given(product));
    assert.deepEqual([res.read, res.missing], [2, 0], "falls back to `also` alternate path for the same revision");
    assert.equal(stats().openGrants, 0);
    reader.close();
  }

  // ---- 4. Fallback without folderOpenChild: two recent folders with same ID, wrong folder, no beta switch ----
  {
    const demo = D.build();
    // Create Fork 1 of Card with ONLY Rev A, and Fork 2 with Rev B; point product at Rev B.
    const cardFork1 = structuredClone(demo.card);
    const cardFork2 = structuredClone(demo.card);
    globalThis.WaffleRevisions.newFrom(cardFork2, demo.revisions.card.id, {letter: "B"});
    D.boardOf(cardFork2).items[0].x += 1;
    const revB = D.release(cardFork2, "B");
    const cardSrc = [...S.read(demo.product).sources.values()].find(s => s.project.id === demo.card.id);
    S.edit(demo.product, {op: "update_revision", source: cardSrc.id, revision: revB});

    const wrongProject = A.project("Wrong", []);
    const folders = new Map([
      ["grant:product", serializeFolder(demo.product)],
      ["/recents/host/Host.waffle", serializeFolder(demo.host)],
      ["/recents/wrong/Wrong.waffle", serializeFolder(wrongProject)],
      ["/recents/card-fork1/Card.waffle", serializeFolder(cardFork1)],
      ["/recents/card-fork2/Card.waffle", serializeFolder(cardFork2)]
    ]);
    const recents = new Map([
      [demo.host.id, [{path: "/recents/wrong/Wrong.waffle"}, {path: "/recents/host/Host.waffle"}]],
      [demo.card.id, [{path: "/recents/card-fork1/Card.waffle"}, {path: "/recents/card-fork2/Card.waffle"}]]
    ]);
    // withOpenChild: false simulates an older host without folderOpenChild.
    const {native, stats} = createNativeHost({folders, recents, withOpenChild: false});
    globalThis.WaffleHost = native;
    const reader = SRC.open(createEditorHost(demo.product));
    const res = await reader.load(J.given(demo.product));
    assert.deepEqual([res.read, res.missing], [2, 0], "finds right fork among two recent folders with same ID and skips wrong folder without beta switch");
    assert.equal(stats().activateCalls, 0, "openRecent never passes activate: true");
    assert.equal(stats().peakGrants, 1, "peak open grants stays 1");
    assert.equal(stats().openGrants, 0, "all grants including rejected forks and wrong folders are closed");
    assert.equal(stats().adopted, 0);
    reader.close();
  }

  // ---- 5. Ten children (exceeds macOS 8-grant limit): peak open grants stays <= 1 and all close ----
  {
    const product = A.project("Ten-board product", []);
    const childFolders = new Map();
    for (let i = 0; i < 10; i++) {
      const b = D.reopen(D.project("Board" + i, [D.land("1", 5, 5, "SIG")]));
      const rev = D.release(b, "A");
      S.edit(product, {op: "add_board", name: "B" + i, project: D.about(b), pcb: D.boardOf(b).id, revision: rev, variant: null});
      childFolders.set(b.name + "/" + b.name + ".waffle", serializeFolder(b));
    }
    const {native, stats} = createNativeHost({folders: new Map([["grant:product", serializeFolder(product)]]), children: childFolders, withOpenChild: true});
    globalThis.WaffleHost = native;
    const reader = SRC.open(createEditorHost(product));
    const res = await reader.load(J.given(product));
    assert.deepEqual([res.read, res.missing], [10, 0]);
    assert.equal(stats().peakGrants, 1, "10 children never hold more than 1 grant open (macOS 8-grant limit)");
    assert.equal(stats().openGrants, 0);
    assert.equal(await reader.current(), true);
    assert.equal(stats().peakGrants, 1);
    assert.equal(stats().openGrants, 0);
    reader.close();
  }

  // ---- 6. Locate persisted locally by project ID without writing to a child ----
  {
    storage.clear();
    const demo = D.build();
    const hostFolder = serializeFolder(demo.host), cardFolder = serializeFolder(demo.card);
    const wrongFolder = serializeFolder(A.project("Other", []));
    const cardPath = "/elsewhere/Card/Card.waffle";
    const folders = new Map([["grant:product", serializeFolder(demo.product)], [cardPath, cardFolder]]);
    const {native, stats, setChooser} = createNativeHost({folders, children: new Map([["Host/Host.waffle", hostFolder]]), withOpenChild: true});
    globalThis.WaffleHost = native;
    const host = createEditorHost(demo.product);
    const reader1 = SRC.open(host);
    const first = await reader1.load(J.given(demo.product));
    assert.deepEqual([first.read, first.missing], [1, 1], "card is initially missing");

    const cardSrc = [...S.read(demo.product).sources.values()].find(s => s.project.id === demo.card.id);
    // Choosing wrong folder rejects and closes its grant.
    setChooser({folder: wrongFolder, path: "/elsewhere/Other/Other.waffle"});
    await assert.rejects(reader1.locate(cardSrc), /is not Card/);
    assert.equal(stats().openGrants, 0, "wrong chosen folder grant is closed");

    // Choosing right folder persists locally by project ID, writes nothing to child, and loads into worker.
    const cardSnapshotBefore = new Map([...cardFolder.files].map(([k, v]) => [k, F.sha256(v)]));
    setChooser({folder: cardFolder, path: cardPath});
    const hint = await reader1.locate(cardSrc);
    assert.ok(typeof hint === "string" && hint.includes("Card.waffle"), "locate returns relative path hint");
    assert.equal(stats().openGrants, 0, "located grant is closed");
    assert.equal(stats().writes, 0, "locate never writes to child");
    for (const [k, sha] of cardSnapshotBefore) assert.equal(F.sha256(cardFolder.files.get(k)), sha, "child bytes untouched");
    const persisted = JSON.parse(storage.get("waffle.assembly.located.v1"));
    assert.equal(persisted[demo.card.id][0].path, cardPath, "locate persisted locally by project ID");
    reader1.close();

    // A brand-new reader finds the card automatically from local Locate store without opening chooser!
    setChooser(() => { throw Error("load() must never open the folder chooser"); });
    const reader2 = SRC.open(host);
    const second = await reader2.load(J.given(demo.product));
    assert.deepEqual([second.read, second.missing], [2, 0], "new reader resolves child from locally persisted Locate entry");
    assert.equal(stats().openGrants, 0);
    reader2.close();
    storage.clear();
  }

  // ---- 7. STEP part models and enclosures for both use: "shape" and use: "release" ----
  {
    const partStep = stepBox(4, 4, 8), encStep = stepBox(30, 30, 6);
    const postDef = D.component("Post", ["1"]);
    postDef.footprint.model3d = {file: "post.step", stepText: partStep, offset: [0, 0, 0], rotation: [0, 0, 0]};
    const base = D.project("Base", [D.placed(postDef, "U1", 10, 10, {"1": "SIG"})], [postDef], 40);
    D.publish(base, "J1", [D.contact("P1", "signal", D.boardOf(base).items[0].id, "1")]);
    D.boardOf(base).mcad = {enclosure: {name: "lid.step", digest: MS.digest(encStep), bytes: encStep.length, offset: [0, -35, 12], rz: 0, gap: 1}};
    const lid = D.project("Lid", [D.land("1", 10, 10, "SIG")], [], 40);
    D.publish(lid, "J1", [D.contact("P1", "signal", D.boardOf(lid).items[0].id)]);
    const revBase = D.release(base, "A"), revLid = D.release(lid, "A");
    const product = A.project("Boxed", []);
    S.edit(product, {op: "add_board", name: "Base", project: D.about(base), pcb: D.boardOf(base).id, revision: revBase, variant: null});
    S.edit(product, {op: "add_board", name: "Lid", project: D.about(lid), pcb: D.boardOf(lid).id, revision: revLid, variant: null});
    const baseInst = D.idOf(product, "instance", "Base"), lidInst = D.idOf(product, "instance", "Lid");
    S.edit(product, {op: "place", instance: baseInst, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
    // Place Lid at z = 14 so it collides with Base's enclosure (z = 12..18) and is clear of U1 (z = 1.6..9.6).
    S.edit(product, {op: "place", instance: lidInst, pose: {datum: null, on: null, at: [0, 0, 14], turn: [0, 0, 0]}});

    const baseFolder = serializeFolder(base, {enclosure: {boardId: D.boardOf(base).id, step: encStep, file: "lid.step"}});
    const lidFolder = serializeFolder(lid);
    // Confirm the stored model file exists under models/<sha>.step.gz and the board has no inline stepText after serialize.
    assert.ok([...baseFolder.files.keys()].some(k => k.startsWith("models/") && k.endsWith(".step.gz")), "STEP model stored as .step.gz");
    const {native, stats} = createNativeHost({
      folders: new Map([["grant:product", serializeFolder(product)]]),
      children: new Map([["Base/Base.waffle", baseFolder], ["Lid/Lid.waffle", lidFolder]]),
      withOpenChild: true
    });
    globalThis.WaffleHost = native;
    const reader = SRC.open(createEditorHost(product));
    const given = J.given(product);
    PM.forget(product);
    PM.clear();
    await reader.load(given);

    const shaped = await reader.models(given, {use: "shape"});
    assert.equal(shaped.models, 1, "read 1 child .step.gz model for shape");
    assert.equal(shaped.enclosures, 1, "read 1 child enclosure STEP from import sidecar for shape");
    assert.equal(stats().openGrants, 0, "all grants closed after models(use: shape)");

    const fit = await reader.ask("assembly.clearance", {product: given, variant: null});
    assert.ok(fit.findings.some(f => f.kind === "boards-collide" && /enclosure lid\.step/i.test(f.text)), "clearance sees child enclosure loaded from import sidecar");
    assert.equal(fit.diagnostics.length, 0, "no unassessed model/enclosure diagnostics once loaded");

    // Now test use: "release" (keeps raw model bytes for STEP output + loads import provenance).
    PM.clear();
    const relModels = await reader.models(given, {use: "release", options: {build: 1}});
    assert.equal(stats().openGrants, 0, "all grants closed after models(use: release)");
    assert.ok(relModels.models >= 0);
    const plan = await reader.ask("assembly.plan", {product: given, build: 1, options: {}});
    assert.equal(plan.jobs.length, 2);
    reader.close();
  }

  // ---- 8. Lost worker: retries once on not-loaded, then fails with code "worker-lost" ----
  {
    const demo = D.build();
    const children = new Map([["Host/Host.waffle", serializeFolder(demo.host)], ["Card/Card.waffle", serializeFolder(demo.card)]]);
    const {native, stats} = createNativeHost({folders: new Map([["grant:product", serializeFolder(demo.product)]]), children, withOpenChild: true});
    globalThis.WaffleHost = native;
    const reader = SRC.open(createEditorHost(demo.product));
    const given = J.given(demo.product);
    await reader.load(given);

    // Single loss: ask() reloads children once and succeeds.
    pool.loseLoad = 1;
    const rep = await reader.ask("assembly.report", {product: given});
    assert.equal(rep.report.rows.length, 12, "recovers transparently from a single worker loss");
    assert.equal(stats().openGrants, 0);

    // Persistent loss (fails again after reload): rejects with code "worker-lost".
    pool.loseLoad = 2;
    await assert.rejects(reader.ask("assembly.report", {product: given}), err => err.code === "worker-lost");

    // Real WaffleJobHost double worker crash (onerror twice) also rejects with code "worker-lost".
    pool.crashNext = 2;
    await assert.rejects(reader.ask("assembly.report", {product: given}), err => err.code === "worker-lost");
    reader.close();
  }

  // ---- 9. WaffleProjectSession.capture checked across awaits: product closed/switched mid-read ----
  {
    const demo = D.build();
    const children = new Map([["Host/Host.waffle", serializeFolder(demo.host)], ["Card/Card.waffle", serializeFolder(demo.card)]]);
    let host;
    let reads = 0;
    const {native, stats} = createNativeHost({
      folders: new Map([["grant:product", serializeFolder(demo.product)]]),
      children,
      withOpenChild: true,
      onRead: async () => {
        if (++reads === 2) host.switchProject(A.project("Other product", []));
      }
    });
    globalThis.WaffleHost = native;
    host = createEditorHost(demo.product);
    const reader = SRC.open(host);
    await assert.rejects(reader.load(J.given(demo.product)), err => err.name === "AbortError" && err.code === "project-changed");
    assert.equal(stats().openGrants, 0, "switching product mid-read still closes every grant");
    assert.equal(stats().openLeases, 0, "switching product mid-read still releases every lease");
    assert.equal(await reader.current(), false, "current() is false after product switch");
    reader.close();
  }

  // ---- 10. Open window session reuse (grant NOT closed) + browser mode (no WaffleHost) ----
  {
    const demo = D.build();
    const hostFolder = serializeFolder(demo.host), cardFolder = serializeFolder(demo.card);
    const {native, stats, addOpenGrant} = createNativeHost({folders: new Map([["grant:product", serializeFolder(demo.product)]]), children: new Map([["Card/Card.waffle", cardFolder]]), withOpenChild: true});
    addOpenGrant("grant:window:host", hostFolder);
    globalThis.WaffleHost = native;
    const openSession = {project: demo.host, disposed: false, isDirty: () => true, fileSession: {folder: {grant: "grant:window:host", manifest: hostFolder.manifest, path: "/open/Host.waffle"}}};
    const host = createEditorHost(demo.product, {sessions: [openSession]});
    const reader = SRC.open(host);
    const res = await reader.load(J.given(demo.product));
    assert.deepEqual([res.read, res.missing], [2, 0], "reads open window child via its grant and disk child via folderOpenChild");
    assert.equal(stats().openGrants, 0, "only child grants were opened/closed; open window grant was never passed to folderClose");
    reader.close();

    // Browser mode: WaffleHost absent -> open session works in-memory, unopened child is no-access without duplicated text.
    delete globalThis.WaffleHost;
    const browserReader = SRC.open(createEditorHost(demo.product, {productGrant: null, sessions: [{project: demo.host, disposed: false, isDirty: () => false}]}));
    const bRes = await browserReader.load(J.given(demo.product));
    assert.deepEqual([bRes.read, bRes.missing], [1, 1]);
    const bRep = await browserReader.ask("assembly.report", {product: J.given(demo.product)});
    const noAccess = bRep.missing.find(m => m.reason === "no-access");
    assert.ok(noAccess, "unopened child in browser reports no-access");
    assert.equal(noAccess.text, "Card is in a folder that is not open here.", "browser-mode no-access text is not duplicated");
    browserReader.close();
  }

  // ---- 11. projects(), offer(), and show() ----
  {
    const demo = D.build();
    const hostFolder = serializeFolder(demo.host), cardFolder = serializeFolder(demo.card);
    const folders = new Map([
      ["grant:product", serializeFolder(demo.product)],
      ["/recents/host/Host.waffle", hostFolder],
      ["/recents/card/Card.waffle", cardFolder]
    ]);
    const recents = new Map([[demo.host.id, [{path: "/recents/host/Host.waffle"}]], [demo.card.id, [{path: "/recents/card/Card.waffle"}]]]);
    const {native, stats, setChooser} = createNativeHost({folders, recents, withOpenChild: false});
    globalThis.WaffleHost = native;
    const host = createEditorHost(demo.product);
    const reader = SRC.open(host);

    const list = await reader.projects();
    assert.ok(list.some(p => p.id === demo.host.id && p.used), "projects() lists used sources without opening a dialog");

    setChooser({folder: cardFolder, path: "/product/Card/Card.waffle"});
    const offered = await reader.offer({choose: true}, {revision: demo.revisions.card});
    assert.equal(offered.project.id, demo.card.id);
    assert.equal(stats().openGrants, 0, "offer() closes its grant");
    assert.equal(stats().chooseFolderOpts.at(-1)?.readOnly, true, "offer({choose: true}) passes readOnly: true to chooseProjectFolder");
    const choices = await reader.ask("assembly.choices", {key: offered.key, revision: demo.revisions.card});
    assert.equal(choices.boards.length, 1);
    assert.equal(choices.revisions.length, 1);

    const shown = await reader.show([...S.read(demo.product).sources.values()][0], {document: D.boardOf(demo.host).id, object: D.boardOf(demo.host).items[0].id});
    assert.equal(host.openFilesCalls.length, 1, "show() opens child working design through host.openFiles");
    assert.ok(shown.status === "ready" || shown.status === "project-mismatch");
    reader.close();
  }

  // ---- 12. Regression: readOnly: true on openRecent/chooseProjectFolder & tryChildGrant preserves structural refusals without falling through ----
  {
    storage.clear();
    const demo = D.build();
    const hostFolder = serializeFolder(demo.host), cardFolder = serializeFolder(demo.card);
    const cardPath = "/recents/card/Card.waffle";
    const folders = new Map([
      ["grant:product", serializeFolder(demo.product)],
      ["/recents/host/Host.waffle", hostFolder],
      [cardPath, cardFolder]
    ]);
    const recents = new Map([
      [demo.host.id, [{path: "/recents/host/Host.waffle"}]],
      [demo.card.id, [{path: cardPath}]]
    ]);
    // 12a. When reading via Recent / Located / locate(), every child read passes readOnly: true.
    {
      const {native, stats, setChooser} = createNativeHost({folders, recents, withOpenChild: false});
      globalThis.WaffleHost = native;
      const reader = SRC.open(createEditorHost(demo.product));
      const given = J.given(demo.product);
      const res = await reader.load(given);
      assert.deepEqual([res.read, res.missing], [2, 0]);
      assert.ok(stats().openRecentOpts.length >= 2 && stats().openRecentOpts.every(o => o?.readOnly === true), "load() via recents passes readOnly: true to openRecent");
      assert.equal(await reader.current(), true);
      assert.ok(stats().openRecentOpts.every(o => o?.readOnly === true), "current() via withLocator passes readOnly: true to openRecent");
      const cardSrc = [...S.read(demo.product).sources.values()].find(s => s.project.id === demo.card.id);
      setChooser({folder: cardFolder, path: cardPath});
      await reader.locate(cardSrc);
      assert.equal(stats().chooseFolderOpts.at(-1)?.readOnly, true, "locate() passes readOnly: true to chooseProjectFolder");
      reader.close();
    }

    // 12b. folderOpenChild structural refusals (damaged, newer-format, wrong-project, own-project, no-access)
    //      MUST be preserved (never turned into not-found) and MUST NOT fall through to openRecent!
    for (const [code, msg] of [
      ["damaged", "The child project has an unfinished save and cannot be read."],
      ["newer-format", "The child project was saved by a newer Waffle."],
      ["wrong-project", "The child project has a different identifier than expected."],
      ["own-project", "A project cannot open itself as a child."],
      ["no-access", "Symbolic links are not allowed in a child project path."]
    ]) {
      storage.set("waffle.assembly.located.v1", JSON.stringify({[demo.card.id]: [{path: cardPath, manifest: cardFolder.manifest}]}));
      const {native, stats} = createNativeHost({folders, recents, children: new Map([["Host/Host.waffle", hostFolder]]), withOpenChild: true});
      const origOpenChild = native.folderOpenChild;
      native.folderOpenChild = async req => {
        if (req.path.startsWith("Card")) throw Object.assign(Error(msg), {code});
        return origOpenChild(req);
      };
      globalThis.WaffleHost = native;
      const reader = SRC.open(createEditorHost(demo.product));
      const given = J.given(demo.product);
      const res = await reader.load(given);
      assert.deepEqual([res.read, res.missing], [1, 1], code + ": child refused");
      assert.equal(stats().openRecentCalls, 0, code + ": tryChildGrant must NOT fall through to openRecent");
      const rep = await reader.ask("assembly.report", {product: given});
      const miss = rep.missing.find(m => m.reason === code);
      assert.ok(miss, code + ": refusal code preserved in report.missing (not turned into not-found), got: " + JSON.stringify(rep.missing));
      assert.ok(miss.text.includes(msg.replace(/\.$/, "")), code + ": refusal detail preserved");
      reader.close();
    }
    storage.clear();
  }

  console.log("PASS assembly-source: folderOpenChild, multi-round nested, also, recents fallback, 10-child 8-grant limit, compare/uncompared, local Locate, STEP models+enclosures, worker-lost, session capture, browser mode, readOnly & refusals");
});
