"use strict";
// Everything a project can hold, through the editor and the folder it is saved to: an entry added at the end and before
// others, changed, renamed, moved and deleted, each of them undone and redone, and several of them before one save.
// After each save the folder has what a complete save of the editor's project writes, a second window of the folder
// follows it, and it opens again the same. Random edits kept in a private draft come back in the order they had.
// Run: node tests/project/folder-save-every-field.cjs [name of one collection, or random (SEED, SEEDS)]
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {setup} = require("../integration/integration.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
const clone = value => JSON.parse(JSON.stringify(value));
// (nativeId: the row a pin or a pad was read from. atriumCompat: what this window says of the version it read.)
const plain = project => JSON.parse(JSON.stringify(project, (key, value) => key.startsWith("nativeId") || key === "atriumCompat" ? undefined : value));

require("../support/async-suite.cjs")(async () => {
  const {document, folders} = await setup({demo: false});
  await WaffleLazy.need(["WaffleFormat2Closure", "WaffleBlocks", "WaffleSavedViews"]);
  const A = Waffle, F = WaffleFormat2, M = WaffleFormat2Model, H = WaffleNavHost, native = WaffleHost;
  const uuid = n => "01900000-0000-7000-8000-" + String(n).padStart(12, "0");
  const step = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";

  const track = n => ({id: "track-" + n, kind: "track", points: [[n, 1], [n, 3]], width: .2, layer: "Top", net: "N" + n});
  const definition = n => ({id: "def-" + n, name: "Part " + n, prefix: "U", symbol: {pins: [{number: "1", name: "A", x: 0, y: 0}], graphics: []},
    footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], graphics: []}});
  const sheet = (n, kind = "schematic") => Object.assign(A.sheet(kind, "Page " + n), {id: "page-" + n});
  const block = n => ({format: "waffle-block", version: 2, id: "block-" + n, name: "Block " + n, size: [12, 4], items: [track(1), track(2)], library: [definition(50 + n)]});
  const view = n => WaffleSavedViews.capture(H.project(), {name: "View " + n, documentId: "board",
    camera: {center: [n, 0], scale: 1, referenceScale: 1, rotationRadians: 0, flipped: false}, viewport: {pixelWidth: 800, pixelHeight: 600}});
  const board = p => p.documents.find(d => d.id === "board"), schematic = p => p.documents.find(d => d.id === "sheet");
  const named = {rename: (entry, n) => { entry.name = "Renamed " + n; }};
  // Each list: where it is, a new entry, and what a change of one is.
  const lists = {
    documents: {of: p => p.documents, make: n => sheet(n, n % 2 ? "schematic" : "drawing"), ...named, change: d => { (d.items ||= []).push({kind: "netlabel", id: d.id + "-label-" + d.items.length, x: 1.27, y: 2.54, text: "L"}); }},
    library: {of: p => p.library, make: definition, ...named, change: d => { d.footprint.pads[0].w += .5; }},
    layoutBlocks: {of: p => p.layoutBlocks ||= [], make: block, ...named, change: b => { b.items.splice(1, 0, track(9 + b.items.length)); b.library[0].name += "'"; b.items.reverse(); b.size[0] += 1; }},
    "board objects": {owner: board, of: p => board(p).items, make: track, rename: (t, n) => { t.net = "NET" + n; }, change: t => { t.points[1][1] += 1; }},
    "sheet objects": {owner: schematic, of: p => schematic(p).items, make: n => ({id: "wire-" + n, kind: "wire", points: [[n * 2.54, 0], [n * 2.54, 2.54]]}), rename: (w, n) => { w.name = "W" + n; }, change: w => { w.points[1][1] += 2.54; }},
    variants: {of: p => p.variants ||= [], make: n => ({id: "variant-" + n, name: "Variant " + n, parts: {}}), ...named, change: v => { v.parts["track-1"] = {fitted: false}; }},
    outputJobs: {of: p => p.outputJobs ||= [], make: n => ({id: "job-" + n, name: "Job " + n, outputs: []}), ...named, change: j => { j.note = "N"; }},
    bomViews: {of: p => p.bomViews ||= [], make: n => ({id: "bom-" + n, name: "BOM " + n, columns: ["ref"]}), ...named, change: b => { b.columns.push("value"); }},
    savedQueries: {of: p => p.savedQueries ||= [], make: n => ({id: uuid(200 + n), name: "Query " + n, scope: {}, query: {languageVersion: 1, source: "object"}}), ...named, change: q => { q.columns = ["name"]; }},
    savedViews: {of: p => p.savedViews ||= [], make: view, ...named, change: v => { v.camera.scale *= 2; }},
    slides: {of: p => p.slides ||= [], make: n => ({id: uuid(300 + n), name: "Slide " + n, aspect: "16:9", notes: "", source: {kind: "frame", documentId: "sheet", frameId: "f" + n}}), ...named, change: s => { s.notes = "Say this"; }},
    datasheets: {unordered: true, of: p => p.datasheets ||= [], make: n => ({id: uuid(400 + n), sha256: String(n % 10).repeat(64), byteLength: 2048, title: "Sheet " + n}), rename: (d, n) => { d.title = "Renamed " + n; }, change: d => { d.pageCount = 12; }},
    datasheetAnnotations: {unordered: true, of: p => p.datasheetAnnotations ||= [], make: n => ({id: uuid(500 + n), datasheetId: uuid(401), page: n, region: [0, 0, 500000, 500000], type: "note", text: "Note " + n}), rename: (d, n) => { d.text = "Renamed " + n; }, change: d => { d.page += 20; }},
    rules: {of: p => p.rules.list, make: n => ({id: uuid(800 + n), name: "Rule " + n, type: "width", enabled: true, priority: n, scope: {languageVersion: 1, source: "object"}, min: .1, preferred: .2, max: 1}), ...named, change: r => { r.max += 1; }},
    signals: {of: p => p.signals.signals, make: n => ({id: uuid(900 + n), name: "Signal " + n, members: []}), ...named, change: s => { s.note = "N"; }},
    tags: {of: p => p.signals.tags, make: n => ({id: uuid(1000 + n), name: "Tag " + n}), ...named, change: t => { t.color = "#112233"; }},
    extensions: {of: p => p.extensions ||= [], make: n => ({manifest: {id: "example.e" + n, name: "Extension " + n, version: "1.0.0"}, files: {"main.js": "// " + n}}), rename: (e, n) => { e.manifest.name = "Renamed " + n; }, change: e => { e.files["main.js"] += "\n"; }},
    waivers: {of: p => p.waivers ||= [], make: n => ({id: "waiver-" + n, reason: "Reason " + n}), rename: (w, n) => { w.reason = "Renamed " + n; }, change: w => { w.rule = "width"; }},
    "a list this version does not know": {of: p => p.later ||= [], make: n => ({id: "later-" + n, name: "Later " + n}), ...named, change: e => { e.value = 1.25; }}
  };
  // The records kept by ID, which have no order.
  const maps = {
    links: {of: p => p.links ||= {}, make: n => ({id: uuid(600 + n), source: {objectId: uuid(1)}, target: {projectId: uuid(2), objectId: uuid(3)}, label: "Link " + n}), rename: (l, n) => { l.label = "Renamed " + n; }, change: l => { l.target.objectId = uuid(4); }},
    linkAnchors: {of: p => p.linkAnchors ||= {}, make: n => ({id: uuid(700 + n), kind: "net", documentId: uuid(1), ownerId: uuid(10 + n)}), rename: (a, n) => { a.ownerId = uuid(50 + n); }, change: a => { a.documentId = uuid(5); }},
    parameters: {of: p => p.parameters ||= {}, make: n => ({id: "P" + n, value: "V" + n}), rename: (v, n) => { v.value = "R" + n; }, change: v => { v.value += "!"; }}
  };
  for (const kind of Object.values(maps)) kind.unordered = true;
  // What is no list: before, and after.
  const settings = {
    name: [p => { p.name = "Another name"; }],
    "a setting": [p => { p.notes = "Read this"; }, p => { p.notes = "Read that"; }, p => { delete p.notes; }],
    "a board's settings": [p => { board(p).outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; }, p => { board(p).grid = 1.25; }],
    "a 3D model held once for the project": [p => {
      const sha256 = F.sha256(new TextEncoder().encode(step));
      (p.blobs ||= {})[sha256] = {name: "body.step", stepText: step};
      p.library[0].model3d = {file: "body.step", sha256};
    }, p => { p.library[0].model3d.z = 1; }],
    "an image": [p => { schematic(p).items.push({id: "image", kind: "image", x: 0, y: 0, w: 5, h: 5,
      src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="}); },
    p => { schematic(p).items.find(i => i.id === "image").w = 7; }],
    "the list of blocks itself": [p => { p.layoutBlocks = [block(70), ...p.layoutBlocks]; }, p => { delete p.layoutBlocks; }]
  };

  // Every collection the format keeps apart is in the tables above, or is one of these.
  const elsewhere = {revisions: "revision-snapshot-save.cjs", revisionStore: "revision-snapshot-save.cjs", revisionsUnavailable: "read only", revisionAssets: "folder-drafts.cjs",
    sourceDrillPlots: "an import's, never saved", source: "an import's, never saved"};
  const tested = new Set([...Object.keys(lists), ...Object.keys(maps), "blobs"]);
  const model = fs.readFileSync(appFile("format-2-model.js"), "utf8");
  const names = (constant, pattern) => [...model.slice(model.indexOf(constant + " = ")).split(";")[0].matchAll(pattern)].map(match => match[1]);
  const local = names("LOCAL", /(\w+)[ "]/g), kept = [...names("UNSTORED", /"(\w+)"/g), ...names("PROJECT_LISTS", /\["(\w+)"/g), ...names("LINK_MAPS", /\["(\w+)"/g)];
  assert.ok(local.length > 3 && kept.length > 15, "the fields the format keeps apart are found");
  for (const key of kept) assert.ok(tested.has(key) || local.includes(key) || Object.hasOwn(elsewhere, key), "how " + key + " is saved is not tested");

  function start() {
    const p = A.project("Every field");
    p.documents = [Object.assign(A.sheet("schematic", "Main"), {id: "sheet"}), Object.assign(A.sheet("pcb", "Board"), {id: "board"})];
    A.projectRules?.(p);
    p.rules ||= {}; p.rules.list ||= []; p.signals = {...p.signals, signals: [], tags: []};
    p.library = [definition(90)]; p.layoutBlocks = [block(90)];
    return p;
  }
  let session, other;
  // A second window of the folder, with nothing of its own.
  async function second() {
    const {grant, manifestPath} = session;
    other = await WaffleFolderProject.open({grant, manifest: manifestPath, name: "Every field"}, {host: {...native, folderClose() {}, folderAdopt: () => true}});
    await other.requireClosure({purpose: "second window"});
  }
  async function disk() {
    const {grant, manifestPath} = session, {lease} = await native.folderReadLease({grant});
    const read = async paths => new Map((await native.folderRead({grant, lease, paths})).files.map(f => [f.path, f.bytes]));
    try {
      const files = await read([manifestPath]), {members} = M.manifest(M.parse(files.get(manifestPath)));
      for (const [path, bytes] of await read(members.map(ref => ref.path))) files.set(path, bytes);
      return M.projectOfFiles(files, manifestPath);
    } finally { await native.folderRelease({grant, lease}); }
  }
  // The project as a complete save writes it, read back.
  function written(project) {
    const {files, manifestPath} = M.fromEditor(clone(project));
    return M.projectOfFiles(new Map(files.map(f => [f.path, F.serialize(f.file)])), manifestPath);
  }
  const lost = [];
  const difference = (a, b) => { try { assert.deepEqual(plain(a), plain(b)); return ""; } catch (error) { return error.message.split("\n").slice(0, 40).join("\n"); } };
  async function saved(what) {
    const ok = await H.saveAll();
    if (!ok || H.isDirty()) { lost.push(what + ": not saved: " + document.getElementById("status").textContent); return; }
    const full = M.fromEditor(clone(H.project())), expected = written(H.project()), project = await disk();
    const unlike = difference(project, expected);
    if (unlike) lost.push(what + ": the folder is not what a complete save writes\n" + unlike);
    const {grant} = session, parts = [...full.models, ...full.assets].map(f => f.path);
    if (parts.length) {
      const {lease} = await native.folderReadLease({grant});
      const there = new Set((await native.folderRead({grant, lease, paths: parts})).files.map(f => f.path));
      await native.folderRelease({grant, lease});
      for (const path of parts) if (!there.has(path)) lost.push(what + ": " + path + " is not in the folder");
    }
    await other.synchronize(folders.commits.splice(0).flatMap(commit => commit.paths)); // (as the folder's watcher names them)
    await other.requireClosure({purpose: "second window"});
    const followed = written(other.project), there = new Set(expected.library.map(d => d.id));
    // (A definition another window deleted stays in this one, and out of its saves unless a part uses it: folder-project.js unlist.)
    followed.library = followed.library.filter(d => there.has(d.id));
    const mirror = difference(followed, expected);
    if (mirror) lost.push(what + ": the second window has not followed\n" + mirror);
  }
  async function edit(what, fn) {
    assert.notEqual(H.edit(() => fn(H.project()), what, undefined, H.touchedAll), false, what);
    await saved(what);
    H.act("undo"); await saved(what + ", undone");
    H.act("redo"); await saved(what + ", redone");
  }
  // Edits and undos with no save between them.
  function apply(what, steps) {
    for (const step of steps) if (step === "undo") H.act("undo");
      else assert.notEqual(H.edit(() => step(H.project()), what, undefined, H.touchedAll), false, what);
  }
  // They are kept as a private draft, then saved.
  async function together(what, ...steps) {
    apply(what, steps);
    try { await session.flushDrafts({required: true}); }
    catch (error) { lost.push(what + ": no private draft: " + error.message); }
    await saved(what);
  }
  async function again(what) {
    const before = written(H.project());
    await other.close();
    await folders.snapshot(); await folders.reopen();
    session = H.folderProject();
    await session.requireClosure({purpose: "test"});
    const unlike = difference(written(H.project()), before);
    if (unlike) lost.push(what + ": opened again it is not the same\n" + unlike);
    await second();
  }
  // Unsaved work kept as a private draft, put back in the next window and saved there.
  async function drafted(what, ...steps) {
    apply(what, steps);
    const before = written(H.project());
    await session.flushDrafts({required: true});
    await other.close();
    // The window ends as in a crash: whatever it still does, its draft stays as it was kept.
    const {storage} = WaffleFolderDrafts, {write} = storage;
    storage.write = async () => {};
    const button = text => [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === text);
    const answer = setInterval(() => {
      button("Don’t save")?.click();
      if (button("Restore draft")) { storage.write = write; button("Restore draft").click(); }
    }, 5);
    try {
      await folders.reopen();
      session = H.folderProject();
      for (let end = Date.now() + 4000; !H.isDirty() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
    } finally { clearInterval(answer); storage.write = write; }
    assert.ok(H.isDirty(), what + ": the draft is restored");
    await session.requireClosure({purpose: "test"});
    const unlike = difference(written(H.project()), before);
    if (unlike) lost.push(what + ": the restored draft is not what was edited\n" + unlike);
    await second();
    await saved(what + ", restored");
  }
  const only = process.argv[2];
  // Each collection has a folder of its own.
  async function* each(table) {
    for (const [name, value] of Object.entries(table)) if (!only || only === name) {
      await folders.openModel(start());
      session = H.folderProject();
      await session.requireClosure({purpose: "test"});
      await second();
      yield [name, value];
      await other.close();
    }
  }
  for await (const [name, kind] of each(lists)) {
    const {of, make, rename, change} = kind;
    await edit(name + ": three added", p => of(p).push(make(1), make(2), make(3)));
    if (!kind.unordered) await edit(name + ": one added before others", p => of(p).splice(1, 0, make(4)));
    // (Enough of them that the one deleted stood before others that keep their places.)
    const all = p => of(p).forEach(entry => change(entry)), drop = p => of(p).splice(1, 1);
    await together(name + ": all changed, one deleted and two added", p => { all(p); drop(p); of(p)[kind.unordered ? "push" : "unshift"](make(7)); of(p).push(make(8)); });
    await together(name + ": one deleted and put back, all changed, another deleted", p => of(p).shift(), "undo", all, drop);
    if (kind.owner) await together(name + ": one deleted, then their document deleted and put back", drop,
      p => { p.documents = p.documents.filter(d => d !== kind.owner(p)); }, "undo");
    await edit(name + ": changed", p => change(of(p).at(-1)));
    await edit(name + ": renamed", p => rename(of(p).at(-2), 5));
    if (!kind.unordered) {
      await edit(name + ": moved to the front", p => of(p).unshift(of(p).pop()));
      await edit(name + ": moved to the end", p => of(p).push(of(p).shift()));
    }
    await edit(name + ": deleted", p => of(p).splice(-2, 1));
    await again(name);
    await drafted(name + ": one added, one changed, one deleted and one moved, in a draft", p => {
      const list = of(p);
      list.splice(1, 0, make(6)); change(list[0]); list.splice(2, 1);
      if (!kind.unordered) list.unshift(list.pop());
    });
  }
  for await (const [name, {of, make, rename, change}] of each(maps)) {
    const add = (p, n) => { const entry = make(n); of(p)[entry.id] = entry; }, last = p => Object.values(of(p)).at(-1);
    await edit(name + ": added", p => { add(p, 1); add(p, 2); });
    await edit(name + ": changed", p => change(last(p)));
    await edit(name + ": renamed", p => rename(last(p), 5));
    await edit(name + ": deleted", p => { delete of(p)[last(p).id]; });
    await again(name);
  }
  for await (const [name, steps] of each(settings)) {
    for (const [i, fn] of steps.entries()) await edit(name + ", step " + (i + 1), fn);
    await again(name);
  }
  // Several random edits of the lists of members in one draft: each list comes back in the order it had.
  if (!only || only === "random") for (let seed = +process.env.SEED || 1, end = seed + (+process.env.SEEDS || 6); seed < end; seed++) {
    let state = seed * 2654435761 >>> 0, count = 9;
    const random = n => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; };
    const p = start(), members = ["documents", "library", "layoutBlocks"].map(name => lists[name]);
    for (const {of, make} of members) of(p).push(make(1), make(2), make(3));
    await folders.openModel(p);
    session = H.folderProject();
    await session.requireClosure({purpose: "test"});
    await folders.snapshot();
    await second();
    for (let round = 0; round < 3; round++) {
      const said = [], length = 2 + random(5), steps = Array.from({length}, (_, i) => {
        const {of, make, change} = members[random(3)], act = i === length - 1 ? "add" : ["add", "move", "move", "change", "delete"][random(5)], n = ++count, a = random(1e6), b = random(1e6);
        return q => {
          const list = of(q), at = a % list.length;
          said.push(act + " " + (act === "add" ? make(n).id : list[at].id));
          if (act === "add") list.splice(b % (list.length + 1), 0, make(n));
          else if (act === "move") { const [entry] = list.splice(at, 1); list.splice(b % (list.length + 1), 0, entry); }
          else if (act === "change" || list.length < 3 || ["sheet", "board"].includes(list[at].id)) change(list[at]);
          else list.splice(at, 1);
        };
      });
      if (random(2)) steps.splice(-1, 0, "undo"); // (The last adds an entry: the draft holds something.)
      const before = lost.length;
      await drafted("random edits, seed " + seed + ", round " + round, ...steps);
      if (lost.length > before) lost[before] = said.join(", ") + "\n" + lost[before];
    }
    await other.close();
  }
  assert.equal(lost.length, 0, lost.length + " lost:\n" + lost.slice(0, process.env.ALL ? 200 : 12).join("\n"));
  if (!only) {
    // What this window has not read yet stays in the folder, whatever is added, moved and saved before it is read.
    await folders.openModel(start());
    session = H.folderProject();
    H.edit(() => { const p = H.project(); p.library.unshift(definition(1)); (p.layoutBlocks ||= []).unshift(block(1), block(2)); }, "Add", undefined, H.touchedAll);
    assert.equal(await H.saveAll(), true);
    const p = await disk();
    assert.deepEqual([p.documents, p.library, p.layoutBlocks].map(list => list.map(d => d.id).sort()),
      [["board", "sheet"], ["def-1", "def-90"], ["block-1", "block-2", "block-90"]], "what was not read is kept");

    // Two changes merged outside Waffle left one position key to two objects, twice: another still goes between them,
    // and one of the others can be deleted with it.
    const merged = start();
    board(merged).items = [track(1), track(2), track(3), track(4)];
    const full = M.fromEditor(merged), files = new Map(full.files.map(f => [f.path, F.serialize(f.file)]));
    const at = full.files.find(f => f.file.header.id === "board"), as = (n, m) => ({...at.file.get("track-" + n), order: at.file.get("track-" + m).order});
    files.set(at.path, F.serialize(F.applyDelta(at.file, {put: [as(2, 1), as(4, 3)], remove: []}).file));
    await folders.openFiles(full.manifestPath, files);
    session = H.folderProject();
    await session.requireClosure({purpose: "test"});
    const ids = p => board(p).items.map(i => i.id);
    assert.deepEqual(ids(H.project()), ["track-1", "track-2", "track-3", "track-4"]);
    H.edit(() => { const {items} = board(H.project()); items.splice(2, 1); items.splice(1, 0, track(5)); }, "Add", undefined, H.touchedAll);
    assert.equal(await H.saveAll(), true, document.getElementById("status").textContent);
    assert.deepEqual(ids(await disk()), ["track-1", "track-5", "track-2", "track-4"], "an object goes between two with one key");
  }
  console.log("PASS every collection and field of a project: saved, undone, redone, opened again, and followed by a second window");
});
