"use strict";
// Portable project ZIP, import sidecars, closure verification, transitive release assets,
// folder-project-engine archiveSaved, Python native verifier, and archive-ui saved export leases.
const assert = require("node:assert/strict"), {loadApp, encode, decode, withGlobals} = require("../support/project-test.cjs");
loadApp("model", "@format2", "revisions", "format-2-models", "format-2-closure", "import-sidecars", "zip", "project-archive", "folder-project-engine", "project-session");
const S = WaffleImportSidecars, Z = WaffleProjectArchive, F = WaffleFormat2, M = WaffleFormat2Model;
async function main() {
  // 1. Import sidecars: canonical sorting, dictionary compression, residuals, legacy binding
  const source = encode("(kicad_pcb (version 20240108) (generator pcbnew))\n"), sha = await S.sha(source);
  const origin = {name: "sample.kicad_pcb", bytes: source, sha256: sha, documents: ["pcb"], library: []};
  const entry = {scopeId: "scope-1", adopted: true, names: [origin.name], documents: ["pcb"], report: {translator: "kicad", version: 1, kinds: []},
    provenance: {version: 1, files: [origin, {...origin, path: "other/" + origin.name}],
      fields: [{type: "document", id: "pcb", values: {sourceRules: ["opaque rule"], kicadUuid: "old-id"}}]}};
  const git = {algorithm: "sha1", commit: "a".repeat(40), path: "sources/sample.kicad_pcb"}, p = await S.prepare([entry], {locate: async () => git});
  assert.equal(p.files.size, 1); const r = p.refs[0], binding = S.parse(p.files.get(r.path), r);
  assert.deepEqual([S.dependencies(binding).length, S.dependencies(binding)[0].path, binding.inputs[0].git.commit], [2, S.logical(sha), git.commit]);
  const restored = S.restore(binding), again = await S.prepare([restored]);
  assert.deepEqual([again.refs, [...again.files], restored.provenance.fields[0].values.sourceRules[0], S.removed([binding], [binding])], [p.refs, [...p.files], "opaque rule", []]);
  assert.ok(!decode(p.files.get(r.path)).includes("(kicad_pcb"));
  const copied = await S.prepare([{...entry, scopeId: "scope-2"}]), other = S.parse(copied.files.get(copied.refs[0].path), copied.refs[0]);
  assert.deepEqual([copied.files.size, S.removed([binding, other], [other])], [2, [r.path]]);
  const residuals = Array.from({length: 350}, (_, i) => {
    const row = {owner: "board", id: "stable-component-" + (i % 17), property: "/points/" + (i % 55) + "/x", nativeValue: (i % 30) - 9,
      unit: "nm", numerator: String((i % 3) + 1), denominator: "10", ...(i % 3 ? {recordKind: i % 2 ? "track" : "pad"} : {})};
    return {...row, fingerprint: F.sha256(encode(F.canonical({owner: row.owner, id: row.id, property: row.property, value: row.nativeValue})))};
  });
  const sortKeys = {"𐀀": 7, "\ue000": 6, "é": 5, "e\u0301": 4, "2": 3, "10": 2, id: "binding", kind: "fixture"};
  assert.equal(S.canonical(sortKeys), '{"kind":"fixture","id":"binding","10":2,"2":3,"e\u0301":4,"é":5,"\ue000":6,"𐀀":7}');
  const dict = ["𐀀-source-binding", "\ue000-source-binding", "é-source-binding", "e\u0301-source-binding"];
  const large = {...entry, residuals, report: {...entry.report, notes: ["🚀 parts", "🚀 spare", "different"]},
    provenance: {...entry.provenance, fields: Array.from({length: 180}, (_, i) => ({id: "stable-component-" + (i % 17), type: "item",
      values: {sourceRecord: "Pads6/Data#" + i, metadata: [i, null, "a", ["s", 2], {safe: false, ...sortKeys}], label: dict[i % dict.length]}}))}};
  const encoded = await S.prepare([large]), compactBytes = encoded.files.get(encoded.refs[0].path), output = S.parse(compactBytes, encoded.refs[0]);
  assert.deepEqual([await S.sha(compactBytes), S.prepareSync([large]).files.get(encoded.refs[0].path)], ["8f4b0281d6abcbd97760ed005b92225fd73a45570d4658799d6d804e28f9693e", compactBytes]);
  assert.match(decode(compactBytes), /"table":/);
  assert.deepEqual([output.metadata.residuals, output.metadata.provenance.fields, output.metadata.report], [residuals, large.provenance.fields, large.report]);
  assert.ok(compactBytes.length < S.canonical(residuals).length / 2); const ch = output.metadata.residuals[2];
  assert.notEqual(ch.fingerprint, F.sha256(encode(F.canonical({owner: ch.owner, id: ch.id, property: ch.property, value: ch.nativeValue + 1}))));
  assert.notEqual(ch.fingerprint, F.sha256(encode(F.canonical({owner: "other-scope", id: ch.id, property: ch.property, value: ch.nativeValue}))));
  const nested = {...large, binding: {residuals, modelDiagnostics: ["retained"]}}; delete nested.residuals;
  const older = await S.prepare([nested]), olderRef = older.refs[0], legacyEntry = S.restore(S.parse(older.files.get(olderRef.path), olderRef));
  const selected = S.exportProvenance(legacyEntry), prior = decode(compactBytes).trimEnd().split("\n"); prior[prior.length - 1] = S.canonical(output.metadata);
  assert.deepEqual([selected.precision.scopeId, selected.precision.documents, selected.precision.rows,
    (await S.prepare([legacyEntry])).files.get(olderRef.path), S.parse(encode(prior.join("\n") + "\n"), encoded.refs[0]).metadata.residuals],
    [nested.scopeId, nested.documents, residuals, older.files.get(olderRef.path), residuals]);

  // 2. Closure verification, transitive release assets, archive determinism & engine archiveSaved
  const project = Waffle.project("Board", []), [sheet, pcb] = project.documents; sheet.id = "sch"; pcb.id = "pcb"; pcb.name = "Layout";
  const photo = {id: "photo", kind: "image", x: 1, y: 1, w: 3, h: 2, src: "data:image/png;base64,AQIV"};
  sheet.items.push(photo); WaffleRevisions.freeze(project, {letter: "A", date: "2026-01-01", time: 1}); sheet.items = [];
  const native = M.fromEditor(project, {importIndexes: [r]}), assetPath = "assets/" + await S.sha(Uint8Array.of(1, 2, 21));
  const packPath = M.assetPath(M.manifest(native.manifest).revisionPacks[0]), pack = native.assets.find(a => a.path === packPath).bytes;
  assert.deepEqual(project.revisions[0].assets.map(a => "assets/" + a.sha256), [assetPath]); assert.ok(native.assets.some(a => a.path === assetPath));
  assert.match(process.versions.node ? decode(require("node:zlib").gunzipSync(pack)) : Object.values(M.revisionPackChunks(pack)).join("\n"), /"src":"assets\/|"sha256":"[0-9a-f]{64}"/);
  const all = new Map([...native.files.map(f => [f.path, F.serialize(f.file)]), ...native.assets.map(a => [a.path, a.bytes]), [r.path, p.files.get(r.path)],
    [S.IGNORE, encode(S.ignoreText + "# team comment\n")], [".waffle/cache/work", encode("repeat")], ["untracked.wsch", encode("repeat")]]);
  const read = async k => all.get(k), verify = () => Z.verifyClosure({manifestPath: "Board.waffle", read, original: async () => source}), checked = await verify();
  assert.ok(checked.files.has(packPath) && checked.files.has(assetPath) && checked.members.filter(k => k.path === S.logical(sha)).length === 1 && !checked.members.some(m => m.path === S.IGNORE));
  const origins = [], grouped = await WaffleFormat2Closure.verify(native.manifest,
    (fp, ref) => ref.kind !== "source" ? read(fp) : (origins.push({path: fp, bindingPath: ref.bindingPath, inputId: ref.inputId}), source),
    {readBatch: paths => { assert.ok(!paths.includes(S.logical(sha))); return Promise.all(paths.map(read)); }});
  assert.deepEqual([grouped.sha256, origins], [checked.version, [{path: S.logical(sha), bindingPath: r.path, inputId: binding.inputs[0].id}]]);
  const closed = {...checked, snapshotId: "opaque-lease", read: async k => checked.files.get(k) || read(k)};
  const a = await Z.archive(closed), b = await Z.archive(closed), z = Z.zipDirectory(a.bytes), found = await z.projects();
  assert.deepEqual([a.bytes, a.snapshotId, found], [b.bytes, "opaque-lease", [{manifest: "Board.waffle", prefix: "Board/", name: "Board"}]]);
  const got = await Z.extract(z, found[0], Z.verifyClosure);
  assert.deepEqual([got.version, [...got.files.keys()].sort(), got.files.get(S.logical(sha)), got.files.get(r.path), decode(got.files.get(S.IGNORE))],
    [checked.version, [...checked.files.keys(), S.IGNORE].sort(), source, all.get(r.path), S.ignoreText + "# team comment\n"]);
  assert.ok(!decode(got.files.get("Layout.wpcb")).includes("sourceRules") && (await S.originalFiles(binding, async f => got.files.get(f.sourcePath))).length === 2);
  const manifestPath = "Board.waffle", boardPath = "Layout.wpcb", converter = WaffleFolderProjectEngine.create();
  for (const shared of [false, true]) {
    if (shared) sheet.items.push(photo); await converter.run({op: "convert", project, manifest: manifestPath}); if (shared) sheet.items.pop();
    const {version, plan} = await converter.run({op: "conversionPlan"}), files = new Map(plan.map(row => [row.path, Buffer.from(row.data, "base64")]));
    const opened = await Z.verifyClosure({manifestPath, read: async fp => files.get(fp)});
    assert.deepEqual([opened.version, !!opened.members.find(m => m.path === assetPath).optional], [version, !shared]);
  }
  const receipts = new Map([...all, [S.logical(sha), source]].map(([fp, bytes]) => [fp, {path: fp, bytes}]));
  const archiveSaved = (opts = {}) => WaffleFolderProjectEngine.create().run({op: "archiveSaved", record: receipts.get(manifestPath), read: fp => receipts.get(fp),
    readBatch: paths => paths.map(fp => { assert.notEqual(fp, S.logical(sha)); return receipts.get(fp); }), ...opts});
  assert.deepEqual((await archiveSaved()).bytes, a.bytes);
  const olderBoard = encode(decode(all.get(boardPath)).replaceAll("\n", "\r\n")); receipts.set(boardPath, {path: boardPath, bytes: olderBoard});
  const legacyZip = Z.zipDirectory((await archiveSaved()).bytes), legacyProject = await Z.extract(legacyZip, (await legacyZip.projects())[0], Z.verifyClosure);
  assert.deepEqual([legacyProject.version, legacyProject.files.get(boardPath)], [checked.version, olderBoard]); receipts.set(packPath, {path: packPath, bytes: Uint8Array.of(1, 2, 20)});
  const without = Z.zipDirectory((await archiveSaved()).bytes), reread = await Z.extract(without, (await without.projects())[0], Z.verifyClosure);
  assert.ok(reread.version === checked.version && !reread.files.has(packPath));
  const PY_VERIFY = ["import base64,json,sys", "from native.project_archive import verified_digest", "m,rows,v,pk=json.load(sys.stdin)", "f={p:base64.b64decode(d) for p,d in rows}",
    "assert verified_digest(m,set(f),f.__getitem__)==v", 'f[pk]=b"damaged"', 'try: verified_digest(m,set(f),f.__getitem__)', 'except ValueError as e: assert "digest mismatch" in str(e)',
    'else: raise AssertionError("accepted damaged")'].join("\n") + "\n";
  if (process.versions.node) for (const {manifest, files, version} of [got, legacyProject, reread]) {
    const rows = [...files].map(([n, d]) => [n, Buffer.from(d).toString("base64")]);
    require("node:child_process").execFileSync("python3", ["-B", "-c", PY_VERIFY],
      {cwd: require("node:path").resolve(__dirname, "../.."), input: JSON.stringify([manifest, rows, version, packPath])});
  }

  // 3. ProjectArchiveUI: late-loading & leave-out importReports port, useOriginal/discard races, sidecarPlan, export snapshot lease, browser save, edge validation
  const expandedLF = encode(prior.join("\n") + "\n"), expandedCRLF = encode(prior.join("\r\n") + "\r\n");
  const phys = new Map([[olderRef.path, expandedCRLF], [S.IGNORE, encode(S.ignoreText)]]);
  WaffleKernelHost.provide("importReports", null);
  loadApp("project-archive-ui");
  await withGlobals({WaffleLazy: {forAction: () => null, need: async n => assert.fail("unexpected need: " + n)}}, async () => {
    const infos = [], sess = {};
    const leaveHost = {project: () => project, fileSession: () => sess, info: m => infos.push(m)};
    assert.equal(await WaffleProjectArchiveUI.discard({host: leaveHost}), false, "discard handles absent importReports port cleanly");
    assert.deepEqual(infos, ["This project has no retained import data."]);
    const emptyPlan = await WaffleProjectArchiveUI.sidecarPlan({fileSession: sess, prior: [], read: async () => null});
    assert.deepEqual([emptyPlan.refs, emptyPlan.plan, emptyPlan.members], [[], [], []], "sidecarPlan handles absent importReports port cleanly");
    // Leave-out data-loss guard: with non-empty prior indexes and no importReports module, preserve every prior index and original untouched.
    const leavePlan = await WaffleProjectArchiveUI.sidecarPlan({fileSession: sess, prior: [olderRef], read: async fp => phys.get(fp)});
    assert.equal(leavePlan.plan.some(x => x.remove), false, "leave-out sidecarPlan emits zero removals for prior import indexes or originals");
    assert.deepEqual(leavePlan.refs, [{kind: "importIndex", id: olderRef.id, path: olderRef.path}], "leave-out sidecarPlan preserves prior refs");
    assert.equal(leavePlan.members.find(x => x.path === olderRef.path)?.sha256, await S.sha(expandedLF), "leave-out sidecarPlan preserves prior index digest");
    for (const dep of S.dependencies(S.parse(expandedCRLF, olderRef)))
      assert.equal(leavePlan.members.find(x => x.path === dep.path)?.sha256, dep.sha256, "leave-out sidecarPlan preserves prior original " + dep.path);
  });
  const lateReports = {capture: () => null, retained: () => []};
  WaffleKernelHost.provide("importReports", lateReports);
  globalThis.WaffleImportReports = lateReports;
  {
    const shown = [], asked = [], sess = {}; let working = project; const host = {project: () => working, fileSession: () => sess, info: m => shown.push(m)};
    await withGlobals({WaffleLazy: {need: async () => [{import: async (_, o) => (asked.push(o.readings), {model: {documents: [{id: project.documents[0].id, notes: ["Said now."]}]}})}, {start: (a, b) => (shown.push(b.project), assert.deepEqual(a.project.documents[0].notes, b.project.documents[0].notes))}, {readOptions: d => d.id}]}}, async () => {
      const compare = () => WaffleProjectArchiveUI.useOriginal(entry, "compare", {host}), pending = compare();
      working = {...project}; await assert.rejects(pending, /project changed/); await compare(); assert.deepEqual(shown, [working]);
      // The original is read as the import read each design that it made.
      const made = entry.provenance.files.filter(f => f.documents.length);
      assert.ok(made.length); assert.deepEqual(asked[0], Object.fromEntries(made.map(f => [f.sha256, f.documents[0]])));
      host.folderProject = () => sess; sess.ensureImportReports = async () => {};
      const discard = WaffleProjectArchiveUI.discard({host}); working = project; await assert.rejects(discard, /project changed/); assert.equal(shown.length, 1);
    });
  }
  const sibling = await WaffleProjectArchiveUI.sidecarPlan({entries: [S.restore(S.parse(expandedCRLF, olderRef)), {...entry, scopeId: "next-scope"}],
    prior: [olderRef], read: async fp => phys.get(fp)});
  assert.ok(!sibling.plan.some(x => x.path === olderRef.path) && sibling.members.find(x => x.path === olderRef.path).sha256 === await S.sha(expandedLF));
  const used = [], archiveReads = [], raw = Uint8Array.of(1, 2, 21), ref = {sha256: assetPath.slice(7), byteLength: 3, mediaType: "image/png"};
  const fakeLease = {grant: "root", lease: "held", read: async paths => paths.map(fp => ({path: fp, bytes: all.get(fp)})),
    async readBatch(paths) { archiveReads.push(paths); return this.read(paths); }, release: async () => used.push("release")};
  const session = {readLease: async () => fakeLease, async requireClosure(o) {
    assert.ok(o.assets === false && o.lease === fakeLease); return {project, manifestPath, members: [{path: manifestPath, data: Buffer.from(all.get(manifestPath)).toString("base64")}]};
  }};
  let exported;
  await withGlobals({WaffleHost: {
    async folderReadAsset(q) { used.push(q.lease); assert.ok(q.ownerId === "sch" && q.grant === "root"); return {data: "AQIV", offset: 0, length: 3, eof: true}; },
    async folderReadImportSource(q) { used.push("original"); assert.equal(q.lease, "held"); return {data: Buffer.from(source).toString("base64")}; }
  }}, async () => {
    const saved = await WaffleProjectArchiveUI.acquireSavedExportSnapshot({project, host: {project: () => project, folderProject: () => session}}); assert.deepEqual(used, []);
    const img = await saved.resolveAsset({owner: "sch", ref, purpose: "PDF"}); assert.deepEqual([img.bytes, img.snapshotId, used, archiveReads], [raw, saved.snapshotId, ["held"], []]);
    exported = await saved.projectArchive(); assert.deepEqual([exported.snapshotId, exported.bytes, used], [saved.snapshotId, a.bytes, ["held", "original"]]);
    assert.ok(archiveReads.some(g => g.length > 1) && archiveReads.every(g => g.length <= 8 && !g.includes(S.logical(sha)))); await saved.release(); await saved.release();
    await assert.rejects(saved.projectArchive(), /stale/); await assert.rejects(saved.resolveAsset({owner: "sch", ref}), /stale/); assert.deepEqual(used, ["held", "original", "release"]);
  });
  for (const fp of [boardPath, packPath]) receipts.set(fp, {path: fp, bytes: all.get(fp)}); const downloads = [], infos = [], packed = [];
  const bFolder = {project, temporary: true, readLease: async () => assert.fail("no snapshot"), downloadSaved: d => d(() => true),
    async archiveSaved(o) { const res = await archiveSaved(o); packed.push(res); return res; }};
  const bHost = {project: () => project, folderProject: () => bFolder, isDirty: () => false, info: m => infos.push(m)};
  await withGlobals({WaffleIO: {exportFile: async (name, bytes) => (downloads.push({name, bytes}), true)}}, async () => {
    for (const current of [null, bFolder]) assert.equal(await WaffleProjectArchiveUI.save({host: bHost, current}), true);
    bHost.folderProject = () => ({temporary: true, archiveSaved: () => assert.fail("parked save")});
    assert.equal(await WaffleProjectArchiveUI.save({host: bHost, current: bFolder}), true); bHost.folderProject = () => bFolder;
  });
  assert.deepEqual([downloads.map(d => d.name), infos], [["Board.zip", "Board.zip", "Board.zip"], ["Saved Board.zip.", "Saved Board.zip."]]);
  for (const d of downloads) assert.deepEqual(d.bytes, a.bytes);
  for (const res of packed) assert.deepEqual([Object.keys(res).sort(), typeof res.snapshotId], [Object.keys(exported).sort(), "string"]);
  assert.notEqual(packed[0].snapshotId, packed[1].snapshotId); all.delete(packPath); const gone = await verify();
  assert.deepEqual([gone.version, gone.members.find(m => m.path === packPath).unavailable], [checked.version, "missing"]);
  for (const bad of ["../outside", "C:/a", "dir/.git/config", "one/CON.txt", "one/link."]) assert.throws(() => Z.portable(bad));
  assert.throws(() => Z.zipDirectory(WaffleZip.create([{name: "One.wsch", data: "a"}, {name: "one.wsch", data: "b"}])), /colliding/);
  const ab = new AbortController(); ab.abort(); await assert.rejects(Z.archive(closed, {signal: ab.signal})); console.log("project-archive: ok");
}
require("../support/async-suite.cjs")(main);
