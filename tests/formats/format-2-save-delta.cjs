"use strict";
const {assert, eq, deq, ok, match, load, loadFormat2, utf8, str, fileText, makeRec, applySplices, clone, spyParse} = require("../support/format2-test.cjs");
const {F, M, E} = loadFormat2("folder-project-engine");
function owner(kind, name, count) {
  const doc = {...Waffle.sheet(kind, name), id: "owner-" + kind};
  if (kind === "drawing") doc.drawing = {views: [{id: "drawing-view", at: [3.81, 5.08]}]};
  if (kind === "panel") doc.panel = {cells: [{id: "panel-cell", x: 3.81, y: 5.08}]};
  doc.items = Array.from({length: count}, (_, i) => kind === "pcb"
    ? {kind: "part", id: "part-" + i, ref: "R" + i, def: "definition", x: i / 10, y: 3.81} : {kind: "label", id: kind + "-label-" + i, x: i / 10, y: 3.81, text: "Étude"});
  return doc;
}
async function objectsUnread() {
  const board = owner("pcb", "Settings board", 64), basis = "a".repeat(64); for (const item of board.items) item.id = "-" + item.id;
  board.items.push({kind: "polygon", id: "pour", layer: "Top", net: "GND", points: [[0, 0], [9, 0], [9, 9]], copperBasis: basis});
  const design = Waffle.project("Objects unread"); design.documents = [board];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(r => r.file.header.kind === "pcb"), engine = E.create();
  const root = await engine.run({op: "manifest", record: makeRec(manifestPath, manifest)});
  const {owner: open} = await engine.run({op: "owner", record: makeRec(path, file), ref: root.members.find(r => r.id === board.id)});
  const objects = new Set([...file.records()].filter(r => r.kind === "part").map(r => r.id)), settings = {...open, memo: "A new memo"}, pour = open.items.find(i => i.id === "pour");
  delete settings.items; deq([objects.size, pour.copperBasis], [64, basis]);
  for (const [change, wanted] of [[{put: [], settings, copperBases: []}, /A new memo/], [{put: [{...pour, net: "VCC"}]}, /VCC/]]) {
    const read = [], planned = await spyParse(() => engine.run({op: "plan", changes: [{id: open.id, kind: "pcb", remove: [], ...change}], attachments: []}),
      (_t, v) => { if (objects.has(v?.id)) read.push(v.id); });
    eq(planned.plan.length, 1); match(planned.plan[0].splice.edits.map(e => e.insert).join(""), wanted); deq(read, []);
  }
}
async function boardModels() {
  load("revisions", "proposal", "sexpr", "zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models"); require("../../mcp/folder-save.js");
  const board = owner("pcb", "Board", 1), design = Waffle.project("Models"); design.documents = [board];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(r => r.file.header.kind === "pcb"), engine = E.create();
  await engine.run({op: "manifest", record: makeRec(manifestPath, manifest)});
  const model = M.manifest(manifest), {owner: open} = await engine.run({op: "owner", record: makeRec(path, file), ref: model.members.find(r => r.id === board.id)});
  const text = "ISO-10303-21;\nbody\nEND-ISO-10303-21;", latin = Uint8Array.from("ISO-10303-21;\nK\u00f6rper\nEND-ISO-10303-21;", c => c.charCodeAt(0));
  const bodyModels = [{id: "text", file: "text.step", stepText: text}, {id: "packed", file: "packed.step", zlib: WaffleZip.stepZlib(latin)}];
  const {items, ...settings} = {...open, bodyModels}, wanted = [utf8(text), latin].map(F.sha256); void items;
  const saved = {root: manifest, manifest: model, version: "2.1", files: new Map([[path, file]])}, project = doc => ({...model.project, documents: [doc], library: []});
  const before = project(M.document(file)), after = project({...M.document(file), bodyModels});
  const writes = [WaffleMCPFolderSave.plan(saved, before, after, manifestPath, WaffleProposal.diff(before, after)),
    (await engine.run({op: "plan", changes: [{id: open.id, kind: "pcb", put: [], remove: [], settings}], attachments: []})).plan];
  for (const plan of writes) {
    deq(plan.map(r => r.path), [...plan.slice(0, 2).map(r => r.path), path]);
    for (const bytes of [utf8(text), latin]) {
      const sha256 = F.sha256(bytes), row = plan.find(r => r.path === "models/" + sha256 + ".step.gz");
      deq([...WaffleFormat2Models.decode(E.bytesOf(row), {sha256, byteLength: bytes.length})], [...bytes]);
    }
  }
  const inserted = writes.map(p => p.at(-1)).map(r => (r.splice?.edits ?? r.edits).map(e => e.insert).join(""));
  for (const row of inserted) for (const sha of wanted) ok(row.includes(sha));
  eq(await engine.run({op: "matchesSaved", change: {id: open.id, kind: "pcb", put: [], remove: [], settings}}), false);
}
async function sharedDocumentSettings() {
  load("revisions", "proposal", "widget-fallback", "widget-catalogue", "sheet-widgets", "table-data", "table-format");
  require("../../mcp/folder-save.js"); const T = WaffleTableData, P = WaffleProposal, S = WaffleMCPFolderSave;
  const design = Waffle.project("Shared settings"), sheet = owner("schematic", "Shared sheet", 1), sibling = owner("pcb", "Untouched board", 0);
  const table = T.upgrade(WaffleSheetWidgets.make("table", [1, 2])), state = table.widget.state, {id: row} = state.rows[0], {id: col} = state.columns[0];
  table.widget.state = T.change(state, row, col, {content: {kind: "literal", text: "Before cell"}});
  sheet.sheet = {size: "A4", titleBlock: "ansi"}; sheet.items.push(table); design.documents = [sheet, sibling];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(e => e.file.header.id === sheet.id);
  const board = files.find(e => e.file.header.id === sibling.id), manifestModel = M.manifest(manifest), ref = manifestModel.members.find(r => r.id === sheet.id);
  const settings = [...file.records()].find(r => r.kind === "documentSettings");
  const rawSettings = '{"kind":"documentSettings","id":' + JSON.stringify(settings.id) + ',"value":{"memo":"Before metadata","x-settings":[3.40e-6]}}\n';
  const opaque = '{"kind":"futureOwnerRecord","id":"zz-future-owner","unrecognized":[1.2300e-4,"\\u0061"]}\n';
  const raw = fileText(file).replace(file.rawRecord(settings.id), rawSettings)
    .replace('"sheet":{"size":"A4","titleBlock":"ansi"}', '"sheet":{"infinite":false,"size":"A4","titleBlock":"ansi","x-print":[1.20e-4]}') + opaque;
  for (const useCRLF of [false, true]) {
    const eol = useCRLF ? "\r\n" : "\n", original = raw.replaceAll("\n", eol), origEntry = makeRec(path, original);
    const engine = E.create(), savedFiles = new Map(files.map(e => [e.path, e.file])); savedFiles.set(path, M.parse(origEntry.bytes));
    const saved = {root: manifest, manifest: manifestModel, version: "2.1", files: savedFiles};
    await engine.run({op: "manifest", record: makeRec(manifestPath, manifest)}); const {owner: desktop} = await engine.run({op: "owner", record: origEntry, ref});
    const project = doc => ({...manifestModel.project, documents: [doc, M.document(board.file)], library: []});
    const edit = (before, after, stored, put = []) => { const {items, ...s} = after; void items;
      const hb = project({...before, headlessDefault: false}), ha = project({...after, headlessDefault: false});
      return {cli: () => S.plan(saved, hb, ha, manifestPath, P.diff(hb, ha)),
        plan: () => engine.run({op: "plan", changes: [{id: after.id, kind: after.kind, put, remove: [], settings: s}], attachments: []}), stored}; };
    async function compare({cli, plan, stored}, wanted) {
      const fromMCP = cli(), fromDesktop = await plan(), [mcp] = fromMCP, [ed] = fromDesktop.plan; deq([fromMCP.map(e => e.path), fromDesktop.plan.map(e => e.path)], [[path], [path]]);
      if (useCRLF) deq([mcp.text, str(Uint8Array.from(atob(ed.data), c => c.charCodeAt(0)))], [wanted, wanted]);
      else deq([applySplices(stored.bytes, mcp.edits), ed.splice], [wanted, {base: stored.sha256, edits: mcp.edits}]);
      const committed = makeRec(path, wanted); await engine.run({op: "accepted", token: fromDesktop.token, hashes: {[path]: committed.sha256}});
      const reopened = M.parse(committed.bytes); savedFiles.set(path, reopened);
      deq([reopened.rawRecord("zz-future-owner"), reopened.get(settings.id).value.grid, reopened.get(settings.id).value.headlessDefault],
        [opaque.replaceAll("\n", eol), undefined, undefined]); return {record: committed, doc: M.document(reopened)};
    }
    const paperText = original.replace('"size":"A4"', '"size":"A3"'), updated = await compare(edit(desktop, {...desktop, sheet: {...desktop.sheet, size: "A3"}}, origEntry), paperText);
    const moved = structuredClone(updated.doc), item = moved.items.find(i => i.id === table.id);
    item.widget.state = T.change(item.widget.state, row, col, {content: {kind: "literal", text: "After cell"}}); moved.memo = "After metadata";
    const mixed = await compare(edit(updated.doc, moved, updated.record, [JSON.stringify(item)]), paperText.replace('"Before cell"', '"After cell"').replace('"Before metadata"', '"After metadata"'));
    eq(mixed.doc.sheet.size, "A3"); const rollback = await compare(edit(mixed.doc, desktop, mixed.record, [table]), original);
    const malformed = edit(rollback.doc, {...rollback.doc, sheet: {...rollback.doc.sheet, "x-print": [2]}}, rollback.record);
    assert.throws(malformed.cli, /extension value requires/); await assert.rejects(malformed.plan(), /extension value requires/); eq(savedFiles.get(path).header.sheet.size, "A4");
    if (!useCRLF) {
      const before = JSON.parse(JSON.stringify(project(rollback.doc), (k, v) => k.startsWith("x-") ? undefined : v));
      for (const [after, wanted] of [[{...before, id: "another-project"}, /id, format/], [{...before, formatVersion: "9.9"}, /id, format/]]) {
        const ops = P.diff(before, after), msg = S.unsaved(ops); match(msg, wanted);
        assert.throws(() => S.plan(saved, before, after, manifestPath, ops), e => e.code === "read-only-revision" && e.message === msg);
      }
      const released = clone(before); WaffleRevisions.freeze(released, {letter: "D", date: "2026-12-19", time: 1});
      const ops = P.diff(before, released), plan = S.plan({...saved, packIndex: []}, before, released, manifestPath, ops);
      deq([S.unsaved(ops), plan.length, plan[1].path], [null, 2, manifestPath]); match(plan[0].path, /^assets\/[0-9a-f]{64}$/);
      const pack = Buffer.from(plan[0].data, "base64"), text = applySplices(F.serialize(manifest), plan[1].edits), read = M.manifest(M.parse(utf8(text)));
      deq([read.project.revisions, Object.keys(M.revisionPackChunks(pack, read.revisionPacks[0])).sort(), read.revisionPacksOf],
        [released.revisions, Object.keys(released.revisionStore).sort(), {[released.revisions[0].id]: read.revisionPacks}]);
      const unread = {...released}; delete unread.revisionStore; assert.throws(() => S.plan(saved, before, unread, manifestPath, P.diff(before, unread)), /has no saved frozen copy/);
      const nextRoot = M.parse(utf8(text)), next = {...saved, root: nextRoot, manifest: M.manifest(nextRoot)};
      for (const mut of [q => { q.revisions = []; }, q => { q.revisions[0].letter = "Q"; }, q => { q.revisions[0].notes = "rewritten"; }]) {
        const after = clone(released); mut(after); assert.throws(() => S.plan(next, released, after, manifestPath, P.diff(released, after)), /never deleted|frozen: only its status/);
      }
      const forged = clone(released); delete forged.revisionStore; forged.revisions.push({...forged.revisions[0], id: "forged", letter: "F", root: "f".repeat(32)});
      assert.throws(() => S.plan(next, released, forged, manifestPath, P.diff(released, forged)), /has no saved frozen copy/);
      const draft = {...before, revision: {letter: "E", status: "draft", date: "2026-12-19"}}, draftOps = P.diff(before, draft);
      deq([S.unsaved(draftOps), S.plan(saved, before, draft, manifestPath, draftOps).map(e => e.path)], [null, [manifestPath]]);
    }
  }
  console.log("desktop and MCP share sheet/header/metadata and table writes, with exact LF/CRLF recovery");
}
require("../support/async-suite.cjs")(async () => {
  const def = {id: "definition", name: "Library", footprint: {name: "Fixture", pads: [
    {id: "pad-a", number: "1", x: 1.2, y: 0, w: 1, h: 1, shape: "rect"}, {id: "pad-b", number: "2", x: 2.4, y: 0, w: 1, h: 1, shape: "rect"}]}};
  const design = Waffle.project("Deltas", [def]), counts = [512, 2048, 12, 12];
  design.documents = ["schematic", "pcb", "drawing", "panel"].map((k, i) => owner(k, k[0].toUpperCase() + k.slice(1), counts[i]));
  const {manifest, files} = M.fromEditor(design), engine = E.create(), root = await engine.run({op: "manifest", record: makeRec("Deltas.waffle", manifest)});
  const opened = [];
  for (const ref of root.members) {
    const file = files.find(r => r.path === ref.path).file, phys = makeRec(ref.path, file);
    opened.push({ref, file, phys, proj: await engine.run({op: "owner", record: phys, ref})});
  }
  await new Promise(r => setTimeout(r, 20)); // (the worker packs the rows of what it read after it answered)
  for (const {ref, file, phys, proj} of opened) {
    const existing = new Set(Array.from(F.lines(file), t => t.trimEnd())), moved = Waffle.clone(proj.owner), change = {id: moved.id, kind: ref.kind, put: [], remove: []}; let full;
    if (ref.kind === "library") { moved.footprint.pads[1].x += 0.127; change.owner = moved; full = fileText(M.createLibrary(moved, {previous: file, allocate: id => id})); }
    else { const mid = Math.floor(moved.items.length / 2); moved.items[mid].x += 0.127; change.put.push(JSON.stringify(moved.items[mid]));
      const ids = [...file.records()].filter(r => ["drawingView", "panelCell"].includes(r.kind)).map(r => r.id);
      ids.push([...file.records()].find(r => r.kind === "documentSettings").id); full = fileText(M.createDocument(moved, {allocate: () => ids.shift()})); }
    const written = new Set(full.split("\n").filter(t => !existing.has(t))), decoded = [], encoded = [];
    const planned = await spyParse(() => engine.run({op: "plan", changes: [change], attachments: []}), (t, v) => {
      if (typeof t === "string" && existing.has(t)) decoded.push(v.id); if (written.has(t)) encoded.push(v.id); });
    const [entry] = planned.plan, prior = str(phys.bytes).trimEnd().split("\n"), next = full.trimEnd().split("\n");
    deq([planned.plan.length, entry.path, entry.splice.base, entry.splice.edits.length, planned.metrics.rowsEncoded, planned.metrics.unrelatedVisits,
      encoded.length, applySplices(phys.bytes, entry.splice.edits), prior.length, prior.filter((l, i) => l !== next[i]).length], [1, phys.path, phys.sha256, 1, 1, 0, 1, full, next.length, 1]);
    if (ref.kind !== "library") deq(decoded, [JSON.parse(change.put[0]).id]);
    await engine.run({op: "accepted", token: planned.token, hashes: {[entry.path]: F.sha256(utf8(full))}});
    console.log(ref.kind + ": 1 encoded row, " + decoded.length + " decoded, " + planned.metrics.transferBytes + " bytes of splice text for " + file.byteLength + " authored bytes");
  }
  await objectsUnread(); await boardModels(); await sharedDocumentSettings();
});
