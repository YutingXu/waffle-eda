"use strict";
// Project links: URL formatting/parsing, incremental index & Undo parity, pin/net/datasheet anchors,
// Butter commands, 50k backlink performance & zero-alloc fast path, query backlinks, and native terminals/releases.
const assert = require("node:assert/strict"), {loadApp} = require("../support/project-test.cjs");
loadApp("uuid-v7", "model", "hierarchy", "link-record", "design-query-record", "calculation-records", "datasheet-record", "links", "undo-store", "proposal", "butter", "butter-links");
const A = Waffle, L = WaffleLinks, B = WaffleButter, U = WaffleUndoStore, J = WaffleJournal; const descriptors = require("../../app/shell/commands-keymap/descriptors/links.json").commands;
const project = A.project("Project links", []), [sheet, board] = project.documents; const part = {id: A.id(), kind: "part", ref: "U1", def: A.id(), x: 4, y: 8, pinNets: {}};
project.library.push({id: part.def, kind: "library", name: "Probe", symbol: {pins: [{id: A.id(), number: "1", name: "Input", x: 0, y: 2}], shapes: []}});
const wire = {id: A.id(), kind: "wire", points: [[2, 2], [3, 2]]}, track = {id: A.id(), kind: "track", net: "Rail", layer: "Top", width: .18, points: [[3, 4], [6, 4]]};
const note = {id: A.id(), kind: "textframe", x: 4, y: 12, w: 20, h: 6, size: 1.5, text: "Initial note"}; sheet.items.push(part, wire, note); board.items.push(track);

// 1. Address formatting, validation, authored record, live journal updates & rollback
const url = L.format({projectId: project.id, objectId: part.id}), address = L.parse(url);
assert.deepEqual([address, L.parse(url + "#datasheet:page=9007199254740991").fragment], [{projectId: project.id, objectId: part.id}, "datasheet:page=9007199254740991"]);
assert.throws(() => L.format({...address, fragment: "datasheet:page=1\n"}), /valid/);
for (const bad of ["?path=/tmp/project.waffle", "/", "\n", "#datasheet:page=0", "#datasheet:page=9007199254740992", "%00", "#file:///tmp"]) assert.equal(L.parse(url + bad), null, bad);
assert.deepEqual([L.parse(url.replace("waffle://", "waffle:///")), L.parse(url.replace("waffle://", "waffle://user@")), L.extract("Compare [" + url + "] with " + url + "?bad=true")],
  [null, null, [address]]);
const record = L.authoredRecord({objectId: note.id, documentId: sheet.id, kind: "richtext"}, address, " Input "); project.links = {[record.id]: record}; let index = L.fromProject(project);
assert.deepEqual([L.resolve(project, address, index).target.label, index.backlinks(address).length, L.resolve(A.project("A different folder", []), address).status],
  ["U1", 1, "missing-project"]);
const base = U.mark(project); let events = 0; const off = U.onAuthored((records, dir, live) => { events++; index = L.update(index, live, records, dir); });
note.text = "Read also " + url; J.record(project, {doc: sheet, items: [note]}); assert.equal(index.backlinks(address).length, 2);
part.ref = "U27"; J.record(project, {doc: sheet, items: [part]}); assert.equal(L.resolve(project, address, index).target.label, "U27");
sheet.items.splice(sheet.items.indexOf(part), 1); board.items.push(part);
J.record(project, [{doc: sheet, items: [part]}, {doc: board, items: [part]}]); assert.equal(L.resolve(project, address, index).target.documentId, board.id);
board.items.push({...part}); J.record(project, {doc: board, items: [part]}); index.put({owner: sheet.id, objectId: part.id, documentId: sheet.id, kind: "part", label: "Copy"});
assert.equal(L.resolve(project, address, index).status, "ambiguous"); index.remove(sheet.id, part.id); U.rollback(base); off(); assert.ok(events >= 4);
assert.deepEqual([L.resolve(project, address, index).target.documentId, L.resolve(project, address, index).target.label, index.backlinks(address).length], [sheet.id, "U1", 1]);

// 2. Pin/net anchors, git references, Butter commands, point-lookup parity, git paging, datasheets, proposal/journal parity
const pin = L.anchorPlan(project, {kind: "pin", documentId: sheet.id, ownerId: part.id, terminal: "1"});
const net = L.anchorPlan(project, {kind: "net", documentId: board.id, ownerId: track.id}); const unnamed = L.anchorPlan(project, {kind: "net", documentId: sheet.id, ownerId: wire.id});
assert.ok(pin.created && net.created && unnamed.created); project.linkAnchors = Object.fromEntries([pin, net, unnamed].map(r => [r.anchor.id, r.anchor]));
assert.equal(L.anchorPlan(project, {kind: "pin", documentId: sheet.id, ownerId: part.id, terminal: "1"}).anchor.id, pin.anchor.id);
track.net = "Power"; Object.assign(project.library[0].symbol.pins[0], {number: "A", name: "Signal"});
assert.deepEqual([L.resolve(project, pin.url).target.label, L.resolve(project, net.url).target.label, L.resolve(project, unnamed.url).target.kind], ["U1 · Signal", "Power", "net"]);
project.library[0].symbol.pins.length = 0; assert.equal(L.resolve(project, pin.url).status, "missing-object"); const indexed = L.fromProject(project);
L.gitReferences(indexed, [{revision: "d".repeat(40), subject: "Review", message: "Body " + url}]); assert.ok(indexed.backlinks(address).some(r => r.source.kind === "commit"));
L.gitReferences(indexed, [{revision: "d".repeat(40), message: "Replacement with no link"}]); assert.ok(indexed.backlinks(address).every(r => r.source.kind !== "commit"));
const run = (id, args, mode) => B.invoke("links", descriptors.find(s => s.id === id), args,
  {project, source: "mcp", mode, allowWrite: mode === "write", scope: project, documentId: sheet.id, selection: [part.id]}, (r, res) => ({...r, ...res}));
assert.deepEqual([run("resolve", {url}, "read").result.status, run("backlinks", {url}, "read").result.rows[0].source,
  run("copy-link", {}, "plan").result.url, run("copy-link", {}, "write").result.copied,
  run("open", {url}, "write").result.opened, run("list", {}, "read").result.total, run("status", {recordId: record.id}, "read").result.status],
  ["found", record.source, url, false, false, 1, "found"]);
const proposal = run("create", {sourceId: note.id, url}, "proposal"), newTarget = L.format({projectId: project.id, objectId: track.id});
assert.ok(proposal.ops.length === 1 && L.validRecord(proposal.result.record));
assert.deepEqual([run("rebind", {recordId: record.id, url: newTarget}, "proposal").ops[0].after.target.objectId,
  run("remove", {recordId: record.id}, "proposal").ops[0].after, run("anchor", {kind: "net", documentId: board.id, ownerId: track.id}, "proposal").ops.length], [track.id, undefined, 0]);
{
  const dupName = {id: A.id(), kind: "part", ref: part.ref}, dupText = {id: A.id(), kind: "textframe", text: "Unrelated"}; board.items.push(dupName, dupText);
  const probes = [address, L.parse(net.url), {projectId: project.id, objectId: dupName.id}];
  const parity = () => {
    const full = L.fromProject(project);
    for (const t of probes) assert.deepEqual([L.backlinkPage(project, t), L.backlinkPage(project, t, {offset: 1, limit: 1}), L.resolve(project, t),
      L.resolve(project, t, undefined, {complete: false})], [full.backlinkPage(t), full.backlinkPage(t, {offset: 1, limit: 1}),
      L.resolve(project, t, full), L.resolve(project, t, full, {complete: false})]);
  };
  parity(); const linked = L.backlinkPage(project, address).total; dupText.text = "See " + url; parity(); assert.equal(L.backlinkPage(project, address).total, linked + 1);
  dupText.text = "Unrelated"; assert.equal(L.resolve(project, address).target.label, L.resolve(project, probes.at(-1)).target.label);
  dupName.id = part.id; parity(); assert.equal(run("resolve", {url}, "read").result.status, "ambiguous"); dupName.id = A.id(); const oldId = part.id; part.id = A.id(); parity();
  assert.deepEqual([run("resolve", {url}, "read").result.status, run("status", {recordId: record.id}, "read").result.status], ["missing-object", "missing-object"]);
  part.id = oldId; Object.defineProperty(dupText, "text", {get() { throw Error("read unrelated note"); }});
  assert.deepEqual([run("resolve", {url}, "read").result.status, run("status", {recordId: record.id}, "read").result.status,
    run("copy-link", {}, "plan").result.url, run("open", {url}, "plan").result.status], ["found", "found", url, "found"]);
  board.items.splice(-2, 2);
}
{
  const commits = ["b", "a"].map(l => ({revision: l.repeat(40), subject: l, recordLinks: [url]}));
  const fix = L.fromProject(project), git = L.createIndex(project.id); git.importCommits(commits);
  const expected = [...fix.backlinks(address), ...git.backlinks(address)], cmd = descriptors.find(r => r.id === "backlinks");
  for (const offset of [0, 1, 2, 3, 12]) {
    const page = B.invoke("links", cmd, {url, offset, limit: 2, includeGit: true}, {project, source: "mcp", scope: project, native: {status: "ready", commits}}, r => r.result);
    assert.deepEqual([page.total, page.rows], [expected.length, expected.slice(offset, offset + 2)]);
  }
}
{
  const ds = {id: A.id(), title: "Input ratings", sha256: "a".repeat(64), byteLength: 400, pageCount: 2}; project.datasheets = [ds];
  const link = pg => ({projectId: project.id, objectId: ds.id, fragment: "datasheet:page=" + pg}), other = {...project, id: A.id()};
  const [pg, missing] = L.resolveTargets(project, [link(2), link(3)]);
  assert.deepEqual([pg, pg.target.page, pg.target.verification, missing.status, run("resolve", {url: L.format(link(2))}, "read").result.target.page,
    run("resolve", {url: L.format({...link(2), projectId: other.id})}, "read").result.status],
    [L.resolve(project, link(2), L.fromProject(project)), 2, "known", "missing-fragment", 2, "missing-project"]);
  const src = {projectId: project.id, objectId: part.id}, [located] = L.resolveTargets(project, [src]); located.target.point[0] = -99;
  assert.deepEqual([L.resolve(project, src).target.point[0], L.resolve(project, src, L.fromProject(other))], [part.x, L.resolve(project, src)]); delete project.datasheets;
  B.register("linksAuthorityProbe", {inspect(_, ctx) {
    assert.equal(ctx.services.resolveLinkTargets, undefined); assert.throws(() => { ctx.project.documents[0].name = "Modified"; }, /read-only/); return {};
  }});
  B.invoke("linksAuthorityProbe", {id: "inspect", kind: "read", properties: {}}, {}, {project, scope: project, source: "mcp"}, r => r);
}
{
  const P = WaffleProposal, history = [], future = []; let cached = L.fromProject(project); const stop = U.onAuthored((rows, dir, live) => { cached = L.update(cached, live, rows, dir); });
  const step = (cmd, args) => {
    const b = U.mark(project); P.apply(project, P.guarded(project, "butter.links." + cmd, run(cmd, args, "proposal").ops)); U.checkpoint(history, future, b); J.record(project);
  };
  const checked = (o, n) => {
    const fresh = L.fromProject(project), t = L.parse(newTarget);
    assert.deepEqual([cached.backlinks(address), cached.backlinks(t), cached.backlinks(address).length, cached.backlinks(t).length], [fresh.backlinks(address), fresh.backlinks(t), o, n]);
  };
  step("rebind", {recordId: record.id, url: newTarget}); checked(0, 1); step("remove", {recordId: record.id}); checked(0, 0);
  assert.ok(U.jump(history, future, U.mark(project), -1)); checked(0, 1); assert.ok(U.jump(history, future, U.mark(project), -1)); checked(1, 0);
  assert.ok(U.jump(history, future, U.mark(project), 2)); checked(0, 0); stop();
}

// 3. 50,000-source incremental update & zero-alloc fast path on plain board
{
  const large = A.project("50,000 backlink sources", []), doc = large.documents[0];
  for (let i = 0; i < 50000; i++) doc.items.push({id: A.id(), kind: "textframe", text: i % 500 === 0 ? url : "Unrelated"});
  const largeIdx = L.fromProject(large), before = largeIdx.stats(), first = doc.items[0]; Object.defineProperty(doc.items.at(-1), "text", {get() { throw Error("unrelated note read"); }});
  L.update(largeIdx, large, [{t: "e", node: {path: "items", doc: {ref: doc}}, ref: first, before: JSON.stringify(first), after: JSON.stringify({...first, text: "One edited source"})}], 1);
  assert.deepEqual([largeIdx.stats().records - before.records, largeIdx.backlinks(address).length], [1, 99]); require("node:v8").setFlagsFromString("--expose-gc");
  const gc = require("node:vm").runInNewContext("gc"), plain = A.project("Plain board", []), plainBoard = plain.documents[1];
  for (let i = 0; i < 50000; i++) plainBoard.items.push({id: A.id(), kind: "track", net: "N", layer: "Top", width: .2, points: [[i, 0], [i + 1, 0]]});
  const target = {projectId: plain.id, objectId: plainBoard.items[7].id}; for (let i = 0; i < 3; i++) L.backlinkPage(plain, target); gc();
  const heap = process.memoryUsage().heapUsed, page = L.backlinkPage(plain, target), grown = process.memoryUsage().heapUsed - heap;
  assert.ok(page.total === 0 && grown < 1 << 20, "allocated " + grown);
}
async function authoredBacklinkParity() {
  loadApp("design-query", "query-service"); const Q = WaffleQueryService, P = WaffleProposal, design = A.project("Query backlink parity", []), doc = design.documents[0];
  const def = {id: A.id(), name: "Resistor", prefix: "R", symbol: {shapes: [], pins: []}}; design.library.push(def);
  const [r1, r2] = [1, 2].map(n => ({id: A.id(), kind: "part", x: n, y: 0, def: def.id, ref: "R" + n, value: (n * 10) + " Ω"})); doc.items.push(r1, r2);
  const target = id => ({projectId: design.id, objectId: id}), targets = [r1.id, r2.id, doc.id], history = [], future = []; U.reset(design); let live = L.fromProject(design);
  const stop = U.onAuthored((rows, dir, prj) => { live = L.update(live, prj, rows, dir); });
  const edit = (ops, hint) => { const b = U.mark(design); P.apply(design, P.guarded(design, "butter.query.save-query", ops)); U.checkpoint(history, future, b); J.record(design, hint); };
  const parity = () => { const cold = L.fromProject(design); for (const id of targets) assert.deepEqual(live.backlinks(target(id)), cold.backlinks(target(id))); };
  const kinds = id => live.backlinks(target(id)).map(e => e.source.kind).sort(), opts = {project: design, enabled: true};
  const first = await Q.save({name: "Reference R1", query: "resistor where value < R1.Value", scope: {documentId: doc.id}}, opts);
  assert.equal(first.result.status, "complete"); const savedId = first.result.record.id; edit(first.ops); parity();
  assert.deepEqual([kinds(r1.id), kinds(doc.id), Q.references(design, {enabled: false}).status, L.fromProject(design).backlinks(target(r1.id)).length],
    [["savedQuery"], ["savedQuery"], "disabled", 1]);
  const savedQuery = first.result.record.query, binding = savedQuery.bindings[0];
  const view = {id: A.id(), name: "Inspect R1", documentId: doc.id, selection: [r1.id], filter: {scope: {savedQueryId: savedId}}};
  const inlineView = {id: A.id(), name: "Inline filter", documentId: doc.id, selection: [], filter: {scope: savedQuery}};
  const callout = {id: A.id(), kind: "textframe", text: "Callout", callout: {anchor: {docId: doc.id, itemId: r1.id, at: [1, 0]}}};
  const calc = {id: A.id(), kind: "textframe", text: "R1.Value", calculation: {languageVersion: 1, bindings: [binding],
    assertions: [{id: A.id(), source: "R2.Value > 5 Ω", bindings: [{...binding, target: {...binding.target, itemId: r2.id}}]}]}};
  const rich = {id: A.id(), kind: "textframe", text: "Field", richText: {blocks: [{runs: [{type: "field", expression: "R1.Value", binding: binding.target}]}]}};
  doc.items.push(callout, calc, rich); design.rules = {list: [{id: A.id(), type: "width", name: "Reference", scope: savedQuery}]}; design.savedViews = [view, inlineView];
  J.record(design); parity();
  assert.deepEqual([kinds(r1.id), kinds(r2.id), kinds(savedId), live.backlinks(target(r1.id)).find(r => r.source.objectId === callout.id).field,
    live.backlinks(target(r1.id)).find(r => r.source.objectId === inlineView.id).field, live.backlinks(target(r2.id))[0].field],
    [["calculation", "callout", "richtext", "rule", "savedQuery", "savedView", "savedView"], ["calculation"], ["savedView"], "anchor", "filter", "assertion"]);
  const rebound = await Q.save({id: savedId, query: "resistor where value < R2.Value"}, opts); assert.equal(rebound.result.status, "complete"); edit(rebound.ops); parity();
  assert.deepEqual([kinds(r1.id).includes("savedQuery"), kinds(r2.id).includes("savedQuery")], [false, true]);
  assert.ok(U.jump(history, future, U.mark(design), -1)); parity(); assert.equal(kinds(r1.id).includes("savedQuery"), true);
  assert.ok(U.jump(history, future, U.mark(design), 1)); parity(); assert.equal(kinds(r2.id).includes("savedQuery"), true);
  doc.items.splice(doc.items.indexOf(r2), 1); J.record(design, {doc, items: [r2]}); parity();
  assert.deepEqual([L.resolve(design, target(r2.id), live).status, kinds(r2.id).includes("savedQuery")], ["missing-object", true]);
  edit(Q.remove(savedId, opts).ops); parity(); assert.equal(kinds(r2.id).includes("savedQuery"), false);
  assert.ok(U.jump(history, future, U.mark(design), -1)); parity(); assert.equal(kinds(r2.id).includes("savedQuery"), true); stop();
}
async function nativeTerminalAndRelease() {
  loadApp("@revisions", "folder-project-engine", "revisions", "library-panel"); const F = WaffleFormat2, M = WaffleFormat2Model, p = A.project("Native links", []), doc = p.documents[0];
  const def = {id: A.id(), name: "Terminal", symbol: {shapes: [], pins: [{number: "1", name: "Original", x: 0, y: 2}]}};
  const instance = {id: A.id(), kind: "part", ref: "U1", def: def.id, x: 0, y: 0}; doc.items.push(instance);
  let stored = M.parse(F.serialize(M.createLibrary(def))); p.library.push(M.library(stored));
  const anchor = L.anchorPlan(p, {kind: "pin", documentId: doc.id, ownerId: instance.id, terminal: "1"}).anchor;
  assert.equal(anchor.terminalId, [...stored.records()].find(r => r.kind === "pin").id); p.linkAnchors = {[anchor.id]: anchor};
  assert.notEqual([...M.createLibrary({...structuredClone(p.library[0]), id: A.id(), name: "Copied terminal"}).records()].find(r => r.kind === "pin").id, anchor.terminalId);
  const target = {projectId: p.id, objectId: anchor.id}; assert.equal(L.resolve(p, target).target.label, "U1 · Original");
  const model = WaffleLibrary.symbolModel(p.library[0].symbol); model.pins[0].number = "2"; p.library[0].symbol = WaffleLibrary.buildSymbol(model).symbol;
  p.library[0].symbol.pins.unshift({number: "1", name: "Replacement", x: 2, y: 3, nativeId: A.id(), nativeIdOwner: def.id});
  stored = M.parse(F.serialize(F.applyDelta(stored, M.libraryEdits(stored, p.library[0])).file)); p.library[0] = M.library(stored);
  assert.deepEqual([L.resolve(p, target).target.label, L.anchorPlan(p, {kind: "pin", documentId: doc.id, ownerId: instance.id, terminal: "2"}).anchor.id], ["U1 · Original", anchor.id]);
  p.library[0].symbol.pins.pop(); stored = M.parse(F.serialize(F.applyDelta(stored, M.libraryEdits(stored, p.library[0])).file)); p.library[0] = M.library(stored);
  assert.deepEqual([L.resolve(p, target).status, L.resolve(p, {projectId: p.id, objectId: def.id}).target.kind], ["missing-object", "library"]);
  const legacyTerminal = "native-library/pin/1";
  const legacy = F.create(stored.header, [...stored.records()].map(r => r.kind === "pin" ? {...r, id: legacyTerminal} : r), M.readOptions("library", def.id));
  p.library[0] = M.library(legacy); const legacyAnchor = L.anchorPlan(p, {kind: "pin", documentId: doc.id, ownerId: instance.id, terminal: "1"}).anchor;
  assert.equal(legacyAnchor.terminalId, legacyTerminal); p.linkAnchors[legacyAnchor.id] = legacyAnchor; p.library[0].symbol.pins[0].number = "3";
  assert.deepEqual([F.applyDelta(legacy, M.libraryEdits(legacy, p.library[0])).file.get(legacyTerminal).value.number,
    L.resolve(p, {projectId: p.id, objectId: legacyAnchor.id}).target.label], ["3", "U1 · Replacement"]);
  const rev = WaffleRevisions.freeze(p, {letter: "A", date: "2026-01-01", time: 1}), snap = M.fromEditor(p), bytes = F.serialize(snap.manifest);
  const open = await WaffleFolderProjectEngine.create().run({op: "manifest", record: {path: snap.manifestPath, sha256: F.sha256(bytes), bytes}});
  const release = {projectId: p.id, objectId: rev.id}; assert.deepEqual([open.project.documents, L.resolve(open.project, release).target.label], [[], "A"]);
  require("../../mcp/folder-project.js"); WaffleMCPFolder.run({action: "start"}, WaffleFolderProjectEngine.dataOf(bytes));
  assert.equal(L.resolve(JSON.parse(WaffleMCPFolder.run({action: "project"})[1]), release).target.label, "A");
}
require("../support/async-suite.cjs")(async () => { await authoredBacklinkParity(); await nativeTerminalAndRelease(); console.log("links: ok"); });
