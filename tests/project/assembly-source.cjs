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
  const state = {created: 0, crashNext: 0, loseLoad: 0, loseNextChild: 0};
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
          if (state.loseNextChild > 0 && msg.work === "assembly.child") {
            state.loseNextChild--;
            this.onmessage?.({data: {type: "result", id: msg.id, value: {refused: {message: "Worker lost.", code: "not-loaded"}}}});
            return;
          }
          if (state.loseLoad > 0 && msg.work !== "assembly.begin" && msg.work !== "assembly.needs" && msg.work !== "assembly.child") {
            state.loseLoad--;
            state.onLose?.();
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

    // Lost while a load for a newer product is asked for: that load stays the last, and the worker has its boards.
    const newer = structuredClone(demo.product), older = structuredClone(newer);
    for (const [key, row] of Object.entries(older)) if (key.startsWith("assembly.") && row?.project) delete older[key];
    pool.loseLoad = 1;
    const asked = reader.ask("assembly.quantities", {product: J.given(older), build: 1});
    while (pool.loseLoad) await Promise.resolve();
    const latest = reader.load(J.given(newer), {fresh: true});
    await Promise.all([asked, latest]);
    assert.equal((await reader.ask("assembly.report", {product: J.given(newer)})).missing.length, 0, "every board of the newer product is read");
    // Lost with the newer product loaded: a question about the older one reads the newer one's boards again.
    pool.loseLoad = 1;
    await reader.ask("assembly.quantities", {product: J.given(older), build: 1});
    assert.equal((await reader.ask("assembly.report", {product: J.given(newer)})).missing.length, 0, "the boards of the newer product are read again");

    // Persistent loss (fails again after reload): rejects with code "worker-lost".
    pool.loseLoad = 2;
    await assert.rejects(reader.ask("assembly.report", {product: given}), err => err.code === "worker-lost");

    // A read for a later design that starts meanwhile stays the last one: the question for the older design reads nothing again.
    const later = structuredClone(given), row = Object.values(later).find(r => r?.revision && r.revision !== "working");
    row.revision = "working";
    let read;
    pool.loseLoad = 1; pool.onLose = () => { read = reader.load(later, {fresh: true}); };
    await reader.ask("assembly.report", {product: given});
    pool.onLose = null; await read;
    assert.deepEqual((await reader.ask("assembly.report", {product: later})).missing, [], "the boards of the later design are still read");
    await reader.load(given, {fresh: true});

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

    // 12b. A refusal of folderOpenChild is told as it is, never as not-found. The project is looked for at the other places it is
    //      known at only when the refusal is not about the project itself: a path is a hint.
    for (const [code, msg, elsewhere] of [
      ["damaged", "The child project has an unfinished save and cannot be read."],
      ["newer-format", "The child project was saved by a newer Waffle."],
      ["own-project", "A project cannot open itself as a child."],
      ["wrong-project", "The child project has a different identifier than expected.", true],
      ["no-access", "Symbolic links are not allowed in a child project path.", true]
    ]) for (const known of elsewhere ? [true, false] : [true]) {
      storage.set("waffle.assembly.located.v1", JSON.stringify(known ? {[demo.card.id]: [{path: cardPath, manifest: cardFolder.manifest}]} : {}));
      const {native, stats} = createNativeHost({folders, recents: known ? recents : [], children: new Map([["Host/Host.waffle", hostFolder]]), withOpenChild: true});
      const origOpenChild = native.folderOpenChild;
      native.folderOpenChild = async req => {
        if (req.path.startsWith("Card")) throw Object.assign(Error(msg), {code});
        return origOpenChild(req);
      };
      globalThis.WaffleHost = native;
      const reader = SRC.open(createEditorHost(demo.product));
      const given = J.given(demo.product);
      const res = await reader.load(given);
      if (elsewhere && known) { assert.deepEqual([res.read, res.missing], [2, 0], code + ": read where the user located it"); reader.close(); continue; }
      assert.deepEqual([res.read, res.missing], [1, 1], code + ": child refused");
      assert.equal(stats().openRecentCalls, 0, code + ": not looked for elsewhere");
      const rep = await reader.ask("assembly.report", {product: given});
      const miss = rep.missing.find(m => m.reason === code);
      assert.ok(miss, code + ": refusal code preserved in report.missing (not turned into not-found), got: " + JSON.stringify(rep.missing));
      assert.ok(miss.text.includes(msg.replace(/\.$/, "")), code + ": refusal detail preserved");
      reader.close();
    }
    storage.clear();
  }

  // ---- 13. Regression (P1-2): Desktop child STEP enclosure loading via folderReadImportSource & fallback to read([src.path]) ----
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
    const product = A.project("BoxedEncFallback", []);
    S.edit(product, {op: "add_board", name: "Base", project: D.about(base), pcb: D.boardOf(base).id, revision: revBase, variant: null});
    S.edit(product, {op: "add_board", name: "Lid", project: D.about(lid), pcb: D.boardOf(lid).id, revision: revLid, variant: null});
    S.edit(product, {op: "place", instance: D.idOf(product, "instance", "Base"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
    S.edit(product, {op: "place", instance: D.idOf(product, "instance", "Lid"), pose: {datum: null, on: null, at: [0, 0, 14], turn: [0, 0, 0]}});
    const baseFolder = serializeFolder(base, {enclosure: {boardId: D.boardOf(base).id, step: encStep, file: "lid.step"}});
    const lidFolder = serializeFolder(lid);

    // 13a. When desktop folderReadImportSource rejects on a read-only grant, readChildEnclosures safely falls back to read([src.path]).
    let importSourceCalls = 0;
    const {native, stats} = createNativeHost({
      folders: new Map([["grant:product", serializeFolder(product)]]),
      children: new Map([["Base/Base.waffle", baseFolder], ["Lid/Lid.waffle", lidFolder]]),
      withOpenChild: true
    });
    native.folderReadImportSource = async () => {
      importSourceCalls++;
      throw Object.assign(Error("This folder grant is read-only."), {code: "no-access"});
    };
    globalThis.WaffleHost = native;
    const reader = SRC.open(createEditorHost(product));
    const given = J.given(product);
    PM.forget(product); PM.clear();
    await reader.load(given);
    const shaped = await reader.models(given, {use: "shape"});
    assert.equal(importSourceCalls, 1, "tried folderReadImportSource first");
    assert.equal(shaped.enclosures, 1, "fell back to read([src.path]) and attached child enclosure");
    assert.equal(stats().openGrants, 0);
    const fitBefore = await reader.ask("assembly.clearance", {product: given, variant: null});
    assert.ok(fitBefore.findings.some(f => f.kind === "boards-collide" && /enclosure lid\.step/i.test(f.text)));
    assert.equal(fitBefore.diagnostics.length, 0);

    // 13b. Regression (P1-1 / Item 4): worker-lost recovery re-hydrates STEP part models AND enclosures.
    pool.loseLoad = 1;
    PM.clear();
    const fitAfterLoss = await reader.ask("assembly.clearance", {product: given, variant: null});
    assert.ok(fitAfterLoss.findings.some(f => f.kind === "boards-collide" && /enclosure lid\.step/i.test(f.text)),
      "clearance after worker-lost recovery still sees re-hydrated child enclosure");
    assert.equal(fitAfterLoss.diagnostics.length, 0, "no unassessed model/enclosure diagnostics after worker-lost recovery");
    // The same with another load asked for as the worker goes.
    let read;
    pool.loseLoad = 1; pool.onLose = () => { read = reader.load(given, {fresh: true}); };
    const fitAfterLoad = await reader.ask("assembly.clearance", {product: given, variant: null});
    pool.onLose = null; await read;
    assert.ok(fitAfterLoad.findings.some(f => f.kind === "boards-collide" && /enclosure lid\.step/i.test(f.text)), "the load that came after the question leaves it the enclosure");
    assert.equal(fitAfterLoad.diagnostics.length, 0);
    // And with a load of the product with one board more than the question was asked for: the models are read for that one.
    const without = structuredClone(product);
    S.edit(without, {op: "remove", id: D.idOf(product, "instance", "Base")});
    const older = J.given(without);
    await reader.load(older, {fresh: true});
    await reader.models(older, {use: "release", options: {build: 1}});
    pool.loseLoad = 1; pool.onLose = () => { read = reader.load(given, {fresh: true}); };
    await reader.ask("assembly.clearance", {product: older, variant: null});
    pool.onLose = null; await read;
    assert.deepEqual((await reader.ask("assembly.report", {product: given})).missing, [], "every board of the product loaded last is there");
    assert.equal(stats().openGrants, 0);
    reader.close();
  }

  // ---- 14. Regression (P1-3): Real desktop host contracts (no folder.path, opaque locator, bare-path fallback, projectId in recents) ----
  {
    storage.clear();
    const demo = D.build();
    const hostFolder = serializeFolder(demo.host), cardFolder = serializeFolder(demo.card);
    const locatedStore = new Map();
    let locSeq = 0, openLocatedCalls = 0, refreshOpts = [];
    const {native, stats, setChooser} = createNativeHost({
      folders: new Map([["grant:product", serializeFolder(demo.product)], ["/recents/Host/Host.waffle", hostFolder]]),
      children: new Map(),
      recents: new Map([[demo.host.id, [{path: "/recents/Host/Host.waffle"}]]]),
      withOpenChild: true
    });
    // Real desktop hosts reject bare manifest filenames ("Host.waffle") with code: "no-access",
    // NEVER return folder.path from chooseProjectFolder, and reject non-recent paths in openRecent!
    const origOpenChild = native.folderOpenChild;
    native.folderOpenChild = async req => {
      if (!req.path.includes("/") && /\.waffle$/i.test(req.path)) {
        throw Object.assign(Error("A child project must live in a subfolder below the parent project."), {code: "no-access"});
      }
      return origOpenChild(req);
    };
    const origChoose = native.chooseProjectFolder;
    native.chooseProjectFolder = async payload => {
      const sel = await origChoose(payload);
      if (!sel) return null;
      const locator = "loc-" + (++locSeq);
      locatedStore.set(locator, {folder: sel.path === "CARD" ? cardFolder : hostFolder});
      // Strip path to match real macOS/Linux/Windows selection shape: {grant, manifest, name, draftScope, locator}.
      return {grant: sel.grant, manifest: sel.manifest, name: sel.manifest.replace(/\.waffle$/i, ""), draftScope: "ds-" + locSeq, locator};
    };
    native.folderOpenLocated = async ({locator, projectId}) => {
      openLocatedCalls++;
      const hit = locatedStore.get(locator);
      if (!hit) throw Object.assign(Error("The located project folder is no longer available."), {code: "not-found"});
      const actualId = M.parse(hit.folder.files.get(hit.folder.manifest), {kind: "project"}).header.id;
      if (projectId && actualId !== projectId) throw Object.assign(Error("Wrong project"), {code: "wrong-project"});
      // Open through a child-like read-only grant via choose helper without modifying recents.
      const prev = native.chooseProjectFolder;
      setChooser({folder: hit.folder, path: "REOPEN"});
      const reopened = await origChoose({mode: "open", readOnly: true});
      native.chooseProjectFolder = prev;
      return {grant: reopened.grant, manifest: hit.folder.manifest, name: hit.folder.manifest.replace(/\.waffle$/i, ""), draftScope: "ds", locator};
    };
    native.refreshRecentFiles = async opts => {
      refreshOpts.push(opts || null);
      return [{name: "Host.waffle", path: "/recents/Host/Host.waffle", openedAt: 1, projectId: demo.host.id}];
    };
    globalThis.WaffleHost = native;

    // 14a. listProjects() fetches recentFiles with projectId and strips .waffle suffix.
    const host = createEditorHost(demo.product, {productPath: undefined});
    const reader = SRC.open(host);
    const listed = await reader.projects();
    assert.ok(listed.some(p => p.id === demo.host.id && p.name === "Host"), "listProjects() surfaces desktop recent projects with projectId");
    assert.notEqual(refreshOpts.at(-1)?.metadataOnly, true, "listProjects() refreshes recentFiles with availability/projectId check");

    // 14b. Add Board -> Choose Folder (no folder.path, not in recent-projects.json):
    //      persists opaque locator so follow-up offer({project}, {revision}) succeeds via folderOpenLocated!
    setChooser({folder: cardFolder, path: "CARD"});
    const offeredWorking = await reader.offer({choose: true}, {revision: "working"});
    assert.equal(offeredWorking.project.id, demo.card.id);
    assert.equal(stats().openGrants, 0);
    // Immediately inspect a released revision of that chosen folder (exactly what assembly-dialogs.js does).
    const offeredRev = await reader.offer({project: offeredWorking.project}, {revision: demo.revisions.card});
    assert.equal(offeredRev.project.id, demo.card.id);
    assert.ok(openLocatedCalls >= 1, "offer({project}) reopened chosen folder via opaque folderOpenLocated");
    assert.equal(stats().openGrants, 0);

    // 14c. Bare-path ("Host.waffle") must NOT short-circuit on no-access before falling through to recents/located!
    const bareProduct = structuredClone(demo.product);
    const hostSrc = [...S.read(bareProduct).sources.values()].find(s => s.project.id === demo.host.id);
    bareProduct["assembly." + hostSrc.id] = {...bareProduct["assembly." + hostSrc.id], project: {...hostSrc.project, path: "Host.waffle"}};
    const host2 = createEditorHost(bareProduct, {productPath: undefined});
    const reader2 = SRC.open(host2);
    const loaded = await reader2.load(J.given(bareProduct));
    assert.deepEqual([loaded.read, loaded.missing], [2, 0], "bare path falls through to recents and located Card resolves via folderOpenLocated");
    assert.equal(await reader2.current(), true, "current() works for opaque located children");
    assert.equal(stats().openGrants, 0);

    // 14d. Locate with opaque locator (no folder.path, not in recents) + worker-lost recovery during locate().
    storage.clear();
    const cardSrc = [...S.read(bareProduct).sources.values()].find(s => s.project.id === demo.card.id);
    setChooser({folder: cardFolder, path: "CARD"});
    pool.loseNextChild = 1;
    const hint = await reader2.locate(cardSrc);
    assert.equal(pool.loseNextChild, 0, "locate() actually encountered and recovered from not-loaded on assembly.child");
    assert.ok(typeof hint === "string" && hint.includes("Card.waffle"));
    assert.equal(await reader2.current(), true, "current() succeeds after locate() with opaque locator");
    assert.equal(stats().openGrants, 0);
    reader.close();
    reader2.close();
    storage.clear();
  }

  // ---- 15. Regression (P2-10): showSource grant leaks, uncaught per-child errors, concurrent load(), stale ctx.loaded pruning, browser checkCurrent() ----
  {
    storage.clear();
    const demo = D.build();
    const hostFolder = serializeFolder(demo.host), cardFolder = serializeFolder(demo.card);

    // 15a. showSource must NOT leak writable grant if host.openFiles or matchesFolder throws!
    {
      const {native, stats, setChooser} = createNativeHost({
        folders: new Map([["grant:product", serializeFolder(demo.product)]]),
        children: new Map(), recents: new Map(), withOpenChild: false
      });
      globalThis.WaffleHost = native;
      const throwingHost = createEditorHost(demo.product);
      throwingHost.openFiles = async () => { throw Error("UI openFiles failed"); };
      setChooser({folder: hostFolder, path: "/picked/Host.waffle"});
      const reader = SRC.open(throwingHost);
      const hostSrc = [...S.read(demo.product).sources.values()].find(s => s.project.id === demo.host.id);
      await assert.rejects(reader.show(hostSrc), /UI openFiles failed/);
      assert.equal(stats().openGrants, 0, "showSource closes writable grant when host.openFiles throws");
      reader.close();
    }

    // 15b. Single bad child (I/O error in folderRead OR non-UUIDv7 rejection from linkRecentProjects) must NOT abort load() for sibling children!
    {
      const {native, stats} = createNativeHost({
        folders: new Map([["grant:product", serializeFolder(demo.product)]]),
        children: new Map([["Host/Host.waffle", hostFolder], ["Card/Card.waffle", cardFolder]]),
        withOpenChild: true
      });
      const origRead = native.folderRead;
      native.folderRead = async req => {
        if (req.paths.includes(cardFolder.manifest)) throw Error("Simulated disk I/O failure");
        return origRead(req);
      };
      native.linkRecentProjects = async () => { throw Error("Choose a valid Waffle project identity."); };
      globalThis.WaffleHost = native;
      const reader = SRC.open(createEditorHost(demo.product));
      const res = await reader.load(J.given(demo.product));
      assert.deepEqual([res.read, res.missing], [1, 1], "healthy child still loads when sibling fails with I/O error and linkRecentProjects rejects");
      assert.equal(stats().openGrants, 0);
      reader.close();
    }

    // 15c. Concurrent load() serialization + pruning removed children from ctx.loaded on fresh: false!
    {
      const childMap = new Map([["Host/Host.waffle", hostFolder], ["Card/Card.waffle", cardFolder]]);
      const {native, stats} = createNativeHost({
        folders: new Map([["grant:product", serializeFolder(demo.product)]]),
        children: childMap,
        withOpenChild: true,
        onRead: async () => { await new Promise(r => setTimeout(r, 2)); }
      });
      globalThis.WaffleHost = native;
      const reader = SRC.open(createEditorHost(demo.product));
      const given = J.given(demo.product);
      const [r1, r2] = await Promise.all([reader.load(given, {fresh: true}), reader.load(given, {fresh: false})]);
      assert.equal(r1.missing, 0);
      assert.equal(r2.missing, 0);
      assert.equal(stats().openGrants, 0, "concurrent load() leaves zero leaked grants");
      assert.equal(await reader.current(), true);

      // Remove Card from product and load with fresh: false; then mutate Card on disk -> current() must stay true!
      const oneBoardProduct = structuredClone(demo.product);
      const cardSrc = [...S.read(oneBoardProduct).sources.values()].find(s => s.project.id === demo.card.id);
      for (const [k, v] of Object.entries(oneBoardProduct)) {
        if (!k.startsWith("assembly.")) continue;
        if (v.type === "mate" || v.type === "run" || (v.type === "instance" && v.source === cardSrc.id) || k === "assembly." + cardSrc.id) {
          delete oneBoardProduct[k];
        }
      }
      await reader.load(J.given(oneBoardProduct), {fresh: false});
      const oldCardBytes = cardFolder.files.get(cardFolder.manifest);
      cardFolder.files.set(cardFolder.manifest, new Uint8Array([...oldCardBytes, 10]));
      assert.equal(await reader.current(), true, "pruned removed child is no longer probed by current()");
      cardFolder.files.set(cardFolder.manifest, oldCardBytes);
      reader.close();
    }

    // 15d. Browser mode in-memory checkCurrent() detects edits to an open child tab!
    {
      delete globalThis.WaffleHost;
      const openChildSession = {project: demo.host, disposed: false, authoredRevision: 1, revision: 1, isDirty: () => false};
      const browserReader = SRC.open(createEditorHost(demo.product, {productGrant: null, sessions: [openChildSession]}));
      await browserReader.load(J.given(demo.product));
      assert.equal(await browserReader.current(), true, "browser current() is true before editing open child tab");
      openChildSession.authoredRevision = 2;
      assert.equal(await browserReader.current(), false, "browser current() returns false after open child tab is edited");
      browserReader.close();
    }

    // 15e. P0-18: compare: true must not keep uncompared cached children, and WaffleAssemblyUI.refresh({forceLoad: true}) passes fresh: true to re-read modified children from disk!
    {
      const hostCopy = plain(demo.host);
      let hostDisk = serializeFolder(hostCopy);
      const childMap = new Map([["Host/Host.waffle", hostDisk], ["Card/Card.waffle", cardFolder]]);
      const {native} = createNativeHost({
        folders: new Map([["grant:product", serializeFolder(demo.product)]]),
        children: childMap, withOpenChild: true
      });
      globalThis.WaffleHost = native;
      const host = createEditorHost(demo.product);
      const reader = SRC.open(host);
      const given = J.given(demo.product);
      const rInit = await reader.load(given, {compare: false});
      assert.equal(rInit.read, 2, "initial load reads both children");

      // Without fresh: true, switching to compare: true must re-read previously uncompared children (compared: false).
      const rComp = await reader.load(given, {compare: true});
      assert.equal(rComp.read, 2, "compare: true re-reads children that were cached with compare: false");
      reader.close();

      // Verify WaffleAssemblyUI refresh({compare: true}) passes fresh: true and actually re-reads a child modified on disk!
      globalThis.WaffleNavCommon = {ready() {}};
      for (const name of ["assembly-findings", "assembly-ui"]) require(appFile(name + ".js"));
      const loadCalls = [];
      let uiTab = null;
      const origOpen = SRC.open;
      globalThis.WaffleAssemblySource = Object.freeze({
        open(h) {
          const inner = origOpen(h);
          return Object.freeze({
            ...inner,
            async load(prod, opts) {
              const res = await inner.load(prod, opts);
              loadCalls.push({opts: {...opts}, read: res.read});
              return res;
            }
          });
        }
      });
      globalThis.WaffleDocViews = {isOpen: () => false, show() {}, open(_id, cfg) { cfg.mount({}); }};
      globalThis.WaffleAssemblyView = {mount(_box, tab) { uiTab = tab; return {close() {}}; }};
      globalThis.WaffleChecks = null;
      globalThis.WaffleFollow = {clients: () => [], cancel() {}};
      const origLazy = globalThis.WaffleLazy;
      globalThis.WaffleLazy = {need: async x => Array.isArray(x) ? x.map(n => globalThis[n]) : globalThis[x]};
      try {
        const uiHost = {...createEditorHost(demo.product), on: () => () => {}, info() {}, invalidate() {}};
        await globalThis.WaffleAssemblyUI.open(uiHost);
        await uiTab.refresh({compare: true});
        const prevQuantities = await uiTab.ensure("quantities");
        const prevJobs = await uiTab.ensure("jobs");
        const prevBefore = await uiTab.ensure("before");
        assert.ok(prevQuantities && prevJobs && prevBefore, "derived caches populated before refresh");
        // Modify Host on disk after it was already loaded with compare: true!
        hostCopy.name = "Host Modified On Disk";
        childMap.set("Host/Host.waffle", serializeFolder(hostCopy));
        loadCalls.length = 0;
        const refreshPromise = uiTab.refresh({compare: true});
        // As soon as refresh starts with needsLoad = true, stale derived caches must be cleared to null.
        for (const k of ["quantities", "jobs", "fit", "poses", "variants", "before"]) {
          assert.equal(uiTab.state[k], null, "refresh(needsLoad) clears stale cached " + k);
        }
        const ans = await refreshPromise;
        assert.ok(loadCalls.length >= 1, "refresh({compare: true}) triggers reader.load");
        assert.equal(loadCalls[0].opts.fresh, true, "refresh({forceLoad: true}) passes fresh: true to reader.load");
        assert.ok(loadCalls[0].read > 0, "refresh actually re-reads modified children from disk instead of reading 0 files");
        assert.ok(ans, "refresh produces updated report");
        assert.equal(uiTab.state.quantities, null, "non-active view cache stays null until re-fetched");
        const nextQuantities = await uiTab.ensure("quantities");
        assert.ok(nextQuantities && nextQuantities !== prevQuantities, "ensure('quantities') after refresh fetches fresh data instead of stale cache");

        // S4-7: stale refresh() failure after a newer refresh() started must not clobber error/reading or call host.info.
        const infos = [];
        let failFirst = true;
        let rejectFirstLoad = null;
        const raceHost = {...createEditorHost(demo.product), on: () => () => {}, info: m => infos.push(m), invalidate() {}};
        globalThis.WaffleAssemblyLive = {publish() {}, detachReader() {}};
        globalThis.WaffleChecks = {violations: () => [], on: () => () => {}, problemReport: () => ({active: [], waived: []}), meta: () => ({})};
        globalThis.WaffleAssemblySource = Object.freeze({
          open(h) {
            const inner = origOpen(h);
            return Object.freeze({
              ...inner,
              load(prod, opts) {
                if (failFirst) {
                  failFirst = false;
                  return new Promise((_res, rej) => { rejectFirstLoad = () => rej(Error("stale disk failure")); });
                }
                return inner.load(prod, opts);
              }
            });
          }
        });
        let raceTab = null;
        globalThis.WaffleAssemblyView = {mount(_box, tab) { raceTab = tab; return {close() {}}; }};
        await globalThis.WaffleAssemblyUI.open(raceHost);
        const r1 = raceTab.refresh({forceLoad: true});
        const r2 = raceTab.refresh({forceLoad: true});
        rejectFirstLoad();
        await r1;
        const r2Ans = await r2;
        assert.ok(r2Ans, "second refresh succeeds");
        assert.equal(raceTab.state.error, null, "stale refresh failure did not clobber newer refresh state.error");
        assert.equal(infos.length, 0, "stale refresh failure did not emit host.info toast");
        raceTab?.reader?.close?.();
        delete globalThis.WaffleAssemblyLive;
        globalThis.WaffleChecks = null;
      } finally {
        globalThis.WaffleLazy = origLazy;
        globalThis.WaffleAssemblySource = SRC;
        uiTab?.reader?.close?.();
      }
    }
  }

  // ------------------------------------------------------------------ 13. S4-7: askWorker waits for in-flight loadChain before dispatching non-load works
  {
    const demo = D.build({harness: false});
    let releaseRead = null;
    let firstReadBlocked = false;
    const {native} = createNativeHost({
      folders: new Map([["grant:product", serializeFolder(demo.product)]]),
      children: new Map([["Host/Host.waffle", serializeFolder(demo.host)], ["Card/Card.waffle", serializeFolder(demo.card)]]),
      withOpenChild: true,
      async onRead() {
        if (!firstReadBlocked) {
          firstReadBlocked = true;
          await new Promise(r => { releaseRead = r; });
        }
      }
    });
    globalThis.WaffleHost = native;
    const host = createEditorHost(demo.product);
    const reader = SRC.open(host);
    const given = J.given(demo.product);
    const loadP = reader.load(given, {fresh: true});
    // Yield a couple microtasks so loadChildren is mid-flight inside onRead before calling ask().
    await new Promise(r => setTimeout(r, 10));
    assert.ok(releaseRead, "loadChildren is paused mid-read");
    let askSettled = false;
    const askP = reader.ask("assembly.report", {product: given, variant: null}).then(v => { askSettled = true; return v; });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(askSettled, false, "askWorker waits for ctx.loadChain instead of racing mid-load");
    releaseRead();
    const [loaded, ans] = await Promise.all([loadP, askP]);
    assert.equal(loaded.read, 2, "load finished reading both children");
    assert.ok(ans?.report, "askWorker completed with full loaded children after loadChain settled");
    assert.equal(ans.missing?.length || 0, 0, "no children reported missing due to mid-load race");
    reader.close();
  }

  // ------------------------------------------------------------------ 14. S4-7: Releases dialog "Check again" reloads children with fresh: true before assembly.again
  {
    const saved = {
      K: globalThis.WaffleUIKit, F: globalThis.WaffleAssemblyForm,
      S: globalThis.WaffleShell, NC: globalThis.WaffleNavCommon
    };
    const mkNode = () => ({children: [], append(...a) { this.children.push(...a); }, replaceChildren(...a) { this.children = [...a]; }});
    const buttons = [];
    globalThis.WaffleUIKit = {
      el: () => mkNode(),
      section: (_t, _o, ...c) => ({children: c}),
      notice: opts => ({notice: opts}),
      analysisTable: (_cols, rows, makeRow) => { for (const r of rows) makeRow(r); return mkNode(); }
    };
    globalThis.WaffleAssemblyForm = {
      plural: (n, w) => n + " " + w,
      small: (label, opts) => { const b = {label, ...opts}; buttons.push(b); return b; },
      byName: () => 0, metaOf: () => ({}), numbers: () => [], runChecked: fn => fn(), named: s => s, titled: s => s
    };
    globalThis.WaffleNavCommon = {ready() {}, when: d => String(d)};
    let closeDlg = null;
    globalThis.WaffleShell = {dialog: () => ({done: new Promise(r => { closeDlg = r; })})};
    try {
      require(appFile("assembly-release-dialog.js"));
      const calls = [];
      const rec = {id: "rel-1", name: "Build 1", date: "2026-12-30", build: {format: "waffle-build-1", variants: []}};
      const ac = new AbortController();
      const tab = {
        host: {project: () => ({name: "Prod", releases: [rec]}), info() {}},
        signal: ac.signal,
        given: () => ({id: "prod-1"}),
        reader: {
          async load(prod, opts) { calls.push(["load", prod.id, opts]); return {read: 1, missing: 0}; },
          async ask(work, input, opts) { calls.push(["ask", work, input.record.id, !!opts?.signal]); return {same: true, lines: []}; }
        }
      };
      const dlgP = globalThis.WaffleAssemblyReleaseDialog.releases(tab);
      const checkBtn = buttons.find(b => b.label === "Check again");
      assert.ok(checkBtn, "Releases dialog renders 'Check again' button");
      await checkBtn.run();
      assert.equal(calls.length, 2, "'Check again' runs load before ask");
      assert.equal(calls[0][0], "load");
      assert.equal(calls[0][2].fresh, true, "'Check again' passes fresh: true to reader.load");
      assert.equal(calls[0][2].signal, ac.signal, "'Check again' forwards tab.signal to reader.load");
      assert.equal(calls[1][0], "ask");
      assert.equal(calls[1][1], "assembly.again");
      closeDlg();
      await dlgP;
    } finally {
      globalThis.WaffleUIKit = saved.K;
      globalThis.WaffleAssemblyForm = saved.F;
      globalThis.WaffleShell = saved.S;
      globalThis.WaffleNavCommon = saved.NC;
    }
  }

  console.log("PASS assembly-source: folderOpenChild, multi-round nested, also, recents fallback, 10-child 8-grant limit, compare/uncompared, local Locate, STEP models+enclosures, worker-lost, session capture, browser mode, readOnly & refusals");
});
