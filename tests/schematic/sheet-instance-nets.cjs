"use strict";
// The net an object on a sheet is on, by its compiled name (WaffleHierarchy.sheetNets). On a sheet placed twice each
// instance names its nets (SIG_CH1, SIG_CH2): a reader showing instance 2 gives instance 2's name, and one that shows
// no instance gives the sheet's own name, never instance 1's. On a sheet placed once the compiled name holds, where a
// parent's net label renames a port's net. Readers: the owner, the List (pcb-list), Find Similar (sch-similar), Links
// and the native query's net.name (design-query-context).
// node tests/schematic/sheet-instance-nets.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "sch-objects", "hierarchy", "multichannel", "uuid-v7", "link-record", "calculation-records", "links", "pcb-edit", "pcb-list", "sch-similar",
  "design-query-record", "calculation-intent", "calculation-core", "note-fields", "query-fields", "design-query-parser",
  "design-query-geometry", "design-query-context", "design-query-index", "design-query"]) require(appFile(name + ".js"));
const A = Waffle, H = WaffleHierarchy, S = WaffleSchObjects, Q = WaffleDesignQuery, defs = new Map();
const sheetWith = (project, name, symbol) => {
  const [top] = project.documents, doc = {id: A.id(), kind: "schematic", name, items: []};
  project.documents.splice(1, 0, doc);
  top.items.push({...S.make("sheetsymbol", [100, 0], {sheet: doc.id, ...symbol}), id: A.id()});
  return {top, doc, symbol: top.items.at(-1)};
};
const matches = (project, doc, item, query, o) => { const c = Q.compile(query, Q.context(project, doc, o)); assert.ok(c.ok, query); return c.plan.matches(item); };

// A sheet placed twice: its label SIG is SIG_CH1 on instance 1 and SIG_CH2 on instance 2.
{
  const project = A.project("Repeated", []), {doc} = sheetWith(project, "Channel", {name: "Repeat(CH,1,2)"});
  const wire = {id: A.id(), kind: "wire", points: [[0, 0], [40, 0]]}, label = {id: A.id(), kind: "netlabel", x: 0, y: 0, text: "SIG"};
  doc.items.push(wire, label);
  const [one, two] = H.compileCached(project, {defs}).instances.filter(i => i.doc.id === doc.id);
  assert.ok(one && two, "the sheet is placed twice");
  const net = (item, instanceId) => A.itemNet(doc, item, () => H.sheetNets(project, doc, defs, undefined, instanceId));
  assert.deepEqual([net(label, one.id), net(label, two.id), net(wire, two.id)], ["SIG_CH1", "SIG_CH2", "SIG_CH2"], "the owner names each instance's net");
  assert.equal(net(label), "SIG", "with no instance the owner names the sheet's own net, not instance 1's");

  const cell = instanceId => WafflePCBList.rows(doc, defs, {project, instanceId}).find(r => r.id === wire.id).cells.schNet;
  assert.deepEqual([cell(two.id), cell()], ["SIG_CH2", "SIG"], "the List shows the net of the instance on view");

  const similar = instanceId => WaffleSchSimilar.props(project, doc, defs, label, {instanceId}).find(p => p.key === "net").value;
  assert.deepEqual([similar(two.id), similar()], ["SIG_CH2", "SIG"], "Find Similar shows the net of the instance on view");

  const plan = WaffleLinks.anchorPlan(project, {documentId: doc.id, ownerId: label.id, kind: "net"});
  project.linkAnchors = {[plan.anchor.id]: plan.anchor};
  const link = WaffleLinks.resolve(project, {projectId: project.id, objectId: plan.anchor.id}, WaffleLinks.fromProject(project));
  assert.equal(link.target?.net, "SIG", "a net link, which names no instance, resolves to the sheet's own net");

  assert.ok(matches(project, doc, label, 'netlabel where net.name = "SIG_CH2"', {instanceId: two.id}), "the query reads instance 2's net");
  assert.ok(matches(project, doc, label, 'netlabel where net.name = "SIG"'), "with no instance the query reads the sheet's own net");
}

// A sheet placed once: the parent's label TOPNET on the sheet entry names the net of the child's port IO.
{
  const project = A.project("Once", []), {top, doc, symbol} = sheetWith(project, "Child", {name: "Child", entries: [{id: "e0", name: "IO", io: "input", side: "left", offset: 2.54}]});
  const at = S.entryPoint(symbol, symbol.entries[0]);
  top.items.push({id: A.id(), kind: "wire", points: [[60, at[1]], at]}, {id: A.id(), kind: "netlabel", x: 60, y: at[1], text: "TOPNET"});
  const wire = {id: A.id(), kind: "wire", points: [[0, 0], [40, 0]]}, port = {...S.make("port", [0, 0], {text: "IO", io: "input"}), id: A.id()};
  doc.items.push(wire, port);
  assert.equal(A.itemNet(doc, wire, () => H.sheetNets(project, doc, defs)), "TOPNET", "the owner gives the compiled name");
  assert.ok(matches(project, doc, wire, 'wire where net.name = "TOPNET"'), "the query reads the compiled name, as the List does");
  assert.ok(!matches(project, doc, wire, 'wire where net.name = "IO"'), "not the sheet-local name");
}
console.log("PASS sheet instance nets: owner, List, Find Similar, Links and query on a repeated sheet and on a sheet placed once");
