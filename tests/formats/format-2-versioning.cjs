"use strict";
const fs = require("node:fs"), path = require("node:path");
const H0 = require("../support/format2-test.cjs"), {assert, eq, deq, ok, match, utf8, str, physText, makeRec, applySplices, errCode, clone, readFixture, readFixtureBytes, jsonLines, withGlobals} = H0;
const {F, M, C, E, I} = H0.loadFormat2("format-2-upgrades", "format-2-closure", "import-sidecars", "folder-project-engine",
  "proposal", "commit", "headless-keeper", "atrium-api", "theme", "extensions", "zip", "format-2-models", "folder-project");
require("../../mcp/folder-project.js");
const H = WaffleMCPFolder, load = (d, f) => readFixture("format-2", d, f), payload = s => E.dataOf(utf8(s));
async function corpus({directory, manifest, sha256}) {
  const contents = m => load(directory, m), bytes = m => readFixtureBytes("format-2", directory, m), rootText = contents(manifest), root = M.parse(utf8(rootText)), editor = E.create();
  const desktop = await editor.run({op: "manifest", record: makeRec(manifest, rootText)}), headless = H.run({action: "start"}, payload(rootText)), owners = new Map();
  deq([headless.format, headless.documents.map(d => d.id)], [root.header.formatVersion, desktop.members.filter(d => d.kind === "opaque" || F.documentSuffix[d.kind]).map(d => d.id)]);
  for (const ref of desktop.members) {
    if (ref.kind === "import-index") continue;
    const raw = contents(ref.path), file = M.parse(utf8(raw), ref.kind === "opaque" ? {opaque: true} : {}); eq(physText(file), raw);
    if (ref.kind === "opaque") continue;
    owners.set(ref.id, (await editor.run({op: "owner", ref, record: makeRec(ref.path, raw)})).owner); H.run({action: "owner", path: ref.path}, payload(raw));
  }
  const project = JSON.parse(H.run({action: "project"})[1]); for (const o of [...project.documents, ...project.library]) deq(o, clone(owners.get(o.id)));
  deq([(await editor.run({op: "plan", changes: [], attachments: []})).plan, (await C.verify(root, bytes)).sha256], [[], sha256]);
  let step = H.run({action: "start", full: true}, payload(rootText));
  while (step.request) { const ref = step.request, raw = bytes(ref.path);
    step = step.verify_model ? H.run({action: "feed", path: ref.path, model: await WaffleFormat2Models.verify(raw, ref)}) : H.run({action: "feed", path: ref.path}, E.dataOf(raw)); }
  eq(step.source_sha256, sha256);
  if (directory === "workshop") {
    deq([project.documents.map(d => d.kind), owners.get("top").items.find(i => i.id === "to-sensor").sheet, owners.get("board").items.map(i => i.id),
      owners.get("board").items[1].points, owners.get("board").stackup.layers.map(l => l.type), owners.get("draw").drawing.views[0].type,
      owners.get("panel").panel.cells["0,1"].rotation, owners.get("sense-pad").footprint.pads[0].number, project.layoutBlocks[0].items[0].id],
    [["schematic", "schematic", "pcb", "drawing", "panel"], "sub", ["probe", "run"], [[2.54, 4], [5.08, 4], [6, 5]],
      ["Overlay", "Solder Mask", "Signal", "Dielectric", "Signal", "Solder Mask", "Overlay"], "board", 180, "1", "stub-track"]);
  } else if (directory === "extension") {
    const [{manifest: em, files}] = project.extensions; WaffleExtensions.validateManifest(em, files);
    const plan = (await editor.run({op: "plan", changes: [{id: "es", kind: "schematic", put: [{...owners.get("es").items[0], text: "CAL"}], remove: []}], attachments: []})).plan;
    deq([em.contributes.commands[0].calibration, files["main.js"], files["calibration.json"], WaffleExtensions._digest(em, files), plan.map(t => t.path)],
      [{modes: [{range: [2, 7], unit: "μV"}]}, 'exports.activate = api => api.commands.register("example.hello.say", () => "μV");\r\n',
        '{"units":["μV","mV"],"range":[2,7]}\n', "sha256:545da37e2666c09f6c9ec9e9017d56a183c57ba41b647f7592b345c38480f203", ["Input.wsch"]]); return;
  } else if (directory === "butter-query") {
    const [g] = project.savedQueries, leg = F.parse(utf8(rootText), {knownKinds: new Set([...root.records()].filter(r => r.kind !== "savedQuery").map(r => r.kind))});
    deq([root.header.formatVersion, root.header.requires, project.atriumCompat, g.query.languageVersion, g.scope.documentId, g.id,
      M.parse(bytes("Power.wpcb")).header.formatVersion, leg.isOpaque(g.id), leg.rawRecord(g.id)],
    ["2.1", undefined, {newer: "2.1"}, 1, project.documents[0].id, root.get(g.id).value.id, "2.0", true, root.rawRecord(g.id)]); return;
  } else if (directory === "butter-project-metadata") {
    const [[q], [v], [sl], [ds], [ann]] = [project.savedQueries, project.savedViews, project.slides, project.datasheets, project.datasheetAnnotations];
    deq([root.header.formatVersion, root.header.requires, project.atriumCompat, q.query.bindings[0].target.itemId, v.camera,
      v.filter.scope.savedQueryId, sl.source.frameId, Object.values(project.linkAnchors)[0].terminalId, ann.datasheetId],
    ["2.1", undefined, {newer: "2.1"}, project.documents[0].items.find(r => r.kind === "part").id,
      {center: [1, 2.5], scale: 1.5, referenceScale: 2, flipped: false, rotationRadians: 0}, q.id, "input-frame", project.library[0].symbol.pins[0].nativeId, ds.id]);
    for (const {path: p} of desktop.members) eq(M.parse(bytes(p)).header.formatVersion, "2.0");
    const old = F.parse(utf8(rootText), {knownKinds: new Set(["document", "library"])}), name = "Preserved details";
    const oldEdit = F.edit(old, {header: {...old.header, name}}), modEdit = F.applyDelta(root, M.manifestEdits(root, {...project, name})).file;
    for (const item of root.records()) { if (F.isOptionalManifestKind(item.kind)) eq(old.isOpaque(item.id), true);
      deq([oldEdit.rawRecord(item.id), modEdit.rawRecord(item.id)], [root.rawRecord(item.id), root.rawRecord(item.id)]); }
    match(root.rawRecord(Object.keys(project.links)[0]), /Re\\u0076iew/); return;
  }
  if (directory !== "future") { eq(Object.hasOwn(project, "atriumCompat"), false); return; }
  const projected = M.createManifest(project, {previous: root}), exp = (a, u) => ({limits: [0, null, {exact: [a, u]}], mode: "μ"});
  const ref = desktop.members.find(r => r.id === "fs"), raw = contents(ref.path), label = owners.get("fs").items.find(i => i.id === "fa");
  const {plan} = await editor.run({op: "plan", changes: [{id: ref.id, kind: ref.kind, put: [{...label, text: "SENSE2"}], remove: []}], attachments: []});
  const rewritten = applySplices(utf8(raw), plan[0].splice.edits), updated = M.parse(utf8(rewritten));
  deq([project.atriumCompat, project.formatVersion, projected.header.formatVersion, Array.from(projected.records()).some(r => r.key === "atriumCompat"),
    project.rules.list[0].scope.future, project.signals.signals[0].legs[0].future, project.projectExtensions["org.example.calibration"].future,
    owners.get("fd").drawing.views[0].options.future, owners.get("fl").footprint.future, plan.map(t => t.path), plan[0].splice.edits.length,
    rewritten, updated.get("fa").future, updated.get("fz").future, H.saved().members.find(m => m.path === "Wave.wwave").sha256],
  [{newer: "2.2"}, Waffle.project("Live stamp").formatVersion, F.FORMAT, false, exp(11, "nm"), exp(13, "ohm"), exp(17, "pF"), exp(29, "nm"), exp(31, "μm"),
    [ref.path], 1, raw.replace('"text":"SENSE"', '"text":"SENSE2"'), exp(19, "nm"), exp(23, "nA"), F.sha256(utf8(contents("Wave.wwave")))]);
  assert.throws(() => F.applyDelta(updated, {remove: ["fz"]}), errCode("read-only-format"));
}
async function policy(test) {
  const changed = (file, header, unk) => { const [head, ...body] = jsonLines(load("golden", file));
    return [F.canonical({...head, ...header}), ...body.map(r => F.canonical(r)),
      ...(unk ? [F.canonical({kind: unk === "order" ? "netlabel" : "futureTerminal", id: "z", ...(unk === "order" && {order: "?", text: "SENSE"})})] : [])].join("\n") + "\n"; };
  const name = "Sensor Board.waffle", rootText = changed(name, test.root), rootRec = makeRec(name, rootText), editor = E.create();
  const deskRoot = () => editor.run({op: "manifest", record: rootRec}), headRoot = () => H.run({action: "start"}, payload(rootText));
  if (test.rootError && test.rootError !== "unsupported-feature" || test.continuation) {
    await assert.rejects(deskRoot, errCode(test.rootError), test.name); assert.throws(headRoot, errCode(test.rootError), test.name); return;
  }
  const desktop = await deskRoot(); headRoot();
  deq([desktop.readOnly, H.saved().root.readOnly], [!!(test.rootReadOnly || test.rootError), !!(test.rootReadOnly || test.rootError)], test.name);
  if (test.root.requires) { eq(desktop.formatDiagnostic, F.unsupportedMessage(H.saved().root));
    for (const r of test.root.requires) match(desktop.formatDiagnostic, new RegExp(r)); ok(desktop.formatDiagnostic.includes(test.minimum ?? test.root.formatVersion)); }
  const ref = desktop.members[0], raw = changed(ref.path, test.owner, test.unknownRecord), rec = makeRec(ref.path, raw);
  const deskOwner = () => editor.run({op: "owner", record: rec, ref}), headOwner = () => H.run({action: "owner", path: ref.path}, payload(raw));
  const closure = () => C.verify(M.parse(rootRec.bytes), () => rec.bytes);
  if (test.memberError && test.memberError !== "unsupported-feature" && test.unknownRecord !== true) {
    await assert.rejects(deskOwner, errCode(test.memberError), test.name); assert.throws(headOwner, errCode(test.memberError), test.name);
    await assert.rejects(closure, errCode(test.memberError), test.name);
    await assert.rejects(editor.run({op: "restoreMember", id: ref.id, bytes: rec.bytes}), errCode(test.memberError), test.name);
    deq([await editor.run({op: "savedOwner", id: ref.id}), H.saved().files.size], [null, 0]); return;
  }
  const owner = await deskOwner(); headOwner(); await closure(); const saved = H.saved().files.get(ref.path);
  deq([owner.readOnly, saved.readOnly], [!!(test.ownerReadOnly || test.memberError === "unsupported-feature"), owner.readOnly], test.name);
  if (test.owner?.requires) { eq(owner.formatDiagnostic, F.unsupportedMessage(saved)); for (const r of test.owner.requires) match(owner.formatDiagnostic, new RegExp(r)); }
  if (test.unknownRecord === true) { deq([saved.isOpaque("z"), str(F.serialize(saved))], [true, raw], test.name);
    assert.throws(() => F.edit(saved, {remove: ["z"]}), errCode("read-only-format"), test.name); }
  if (desktop.readOnly || owner.readOnly)
    await assert.rejects(editor.run({op: "plan", changes: [{id: ref.id, kind: ref.kind, deleted: true, put: [], remove: []}], attachments: []}), errCode("read-only-format"), test.name);
}
async function successiveUpgrade() {
  const upg = WaffleFormat2Upgrades.create("2.2", [["2.0", v => ({...v, records: v.records.map(r => ({...r, text: r.text + " one"}))})],
    ["2.1", v => { eq(v.header.formatVersion, "2.1"); v.records[0].text += " two"; return v; }]]);
  const src = F.create({kind: "schematic", id: "01991c5b-a000-7000-8000-000000000101", formatVersion: "2.0"},
    [{kind: "netlabel", id: "01991c5b-a000-7000-8000-000000000102", at: [0, 0], text: "Rail"}]), next = upg.project(src.header, src.records());
  deq([next.header.formatVersion, next.records[0].text, src.get(next.records[0].id).text, upg.project(next.header, next.records)], ["2.2", "Rail one two", "Rail", null]);
  assert.throws(() => WaffleFormat2Upgrades.create("2.2", [["2.1", v => v]]).project(src.header, src.records()), errCode("unsupported-version"));
  const activeId = src.header.id, otherId = "01991c5b-a000-7000-8000-000000000103", manifest = "Upgrade.waffle";
  const ownerRows = [{kind: "document", id: activeId, docKind: "schematic", name: "Active", path: "Active.wsch"},
    {kind: "document", id: otherId, docKind: "schematic", name: "Other", path: "Other.wsch"}];
  for (const rv of ["2.0", "2.2"]) {
    const root = F.create({kind: "project", id: "upgrade", formatVersion: rv, name: "Upgrade", entryDocument: activeId}, ownerRows);
    const another = F.create({...src.header, id: otherId}, [{...src.get(next.records[0].id), id: "01991c5b-a000-7000-8000-000000000104"}]);
    const disk = new Map([[manifest, F.serialize(root)], ["Active.wsch", F.serialize(src)], ["Other.wsch", F.serialize(another)]]);
    const orig = new Map(disk), commits = [], editor = E.create(F, M, upg); let planObserved;
    const host = {folderReadLease: async () => ({lease: "open"}), folderRelease: async () => {}, folderRead: async ({paths}) => ({files: paths.map(p => makeRec(p, disk.get(p)))}),
      async folderCommit({plan}) { commits.push(plan.map(r => r.path)); const hashes = {};
        for (const r of plan) { eq(r.expected, F.sha256(disk.get(r.path))); ok(r.data); const d = E.bytesOf(r); disk.set(r.path, d); hashes[r.path] = F.sha256(d); }
        return {saved: true, hashes}; }};
    const session = await WaffleFolderProject.open({grant: "upgrade", manifest}, {host,
      workerFactory: () => ({run(op, msg, r, rb) { if (op === "plan") planObserved?.(); return editor.run({op, ...msg, read: r, readBatch: rb}); }, close() {}})});
    try {
      deq([session.project.documents[0].items[0].text, disk, (await session.save({all: true})).clean, (await session.save({documentId: otherId})).clean, commits],
        ["Rail one two", orig, true, true, []]);
      if (rv === "2.0") { await assert.rejects(session.save(), errCode("invalid-member")); deq(disk, orig); continue; }
      let finish, resolvePlan, stop; const own = new Promise((_, rej) => { finish = rej; }), planned = new Promise(res => { resolvePlan = res; }); planObserved = resolvePlan;
      const priorCollab = globalThis.WaffleKernelHost.provide("collab", {lockingActive: () => true, beforeSave: () => own});
      try {
        const denied = assert.rejects(session.save(), /Someone else holds the editing lock/);
        try { eq(await Promise.race([planned.then(() => "plan"), new Promise(r => { stop = setTimeout(r, 1000, "timeout"); })]), "plan"); deq(commits, []); }
        finally { clearTimeout(stop); finish(Error("Someone else holds the editing lock")); await denied; planObserved = null; }
      } finally { globalThis.WaffleKernelHost.provide("collab", priorCollab); }
      deq(disk, orig); deq([(await session.save()).saved, (await session.save()).clean, commits], [true, true, [["Active.wsch"]]]);
      const pub = M.parse(disk.get("Active.wsch"));
      deq([pub.header.formatVersion, pub.get(next.records[0].id).text, disk.get(manifest), disk.get("Other.wsch")], ["2.2", "Rail one two", orig.get(manifest), orig.get("Other.wsch")]);
    } finally { await session.close(); }
  }
}
require("../support/async-suite.cjs")(async () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, "../../integrations/vscode/schema/waffle-folder-record.schema.json"), "utf8"));
  deq([M.parse(utf8(load("golden", "Sensor Board.waffle"))).header.formatVersion, I.FORMAT, schema.$defs.header.properties.kind.enum],
    [F.FORMAT, F.FORMAT, [...F.headerKinds, I.HEADER_KIND].sort()]);
  const fixtures = JSON.parse(load("", "projects.json")); for (const fx of fixtures) await corpus(fx);
  const proj = M.manifest(F.create({kind: "project", id: "p", name: "Test", formatVersion: F.FORMAT},
    [{kind: "projectSetting", id: "forged", key: "atriumCompat", value: {newer: "99.0", readOnly: "99.0"}}])).project;
  deq([Object.hasOwn(proj, "atriumCompat"), WaffleProposal.diff(proj, {...proj, atriumCompat: {newer: "99.0"}})], [false, []]);
  assert.throws(() => WaffleProposal.apply(proj, {format: "atrium-ai", version: 2, project: proj.name,
    ops: [{op: "set", target: "project", path: ["atriumCompat"], after: {newer: "99.0"}}]}), /protected field/);
  eq(Object.hasOwn(proj, "atriumCompat"), false);
  const cases = [...JSON.parse(load("", "version-cases.json")),
    {name: "declared minimum reader", minimum: "2.4", rootReadOnly: true, root: {formatVersion: "2.0", requires: ["future-constraint"], readerRequires: {"future-constraint": "2.4"}}, owner: {}},
    {name: "reserved continuation", continuation: true, rootError: "unsupported-feature", root: {formatVersion: "2.0", requires: ["continuation-parts-v1"]}}];
  for (const t of cases) await policy(t); await successiveUpgrade();
  console.log("format-2-versioning: " + fixtures.length + " immutable folder digests, bundled extension identity, 4 document kinds and " + cases.length + " version/feature cases passed");
});
