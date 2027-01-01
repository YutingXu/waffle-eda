"use strict";
// Project net scope across ERC, compilation, Projects tree, incremental hierarchy/undo, and Altium manifest round-trip.
const assert = require("node:assert/strict"), {loadApp, defsOf} = require("../support/project-test.cjs");
loadApp("model", "parts", "sch-objects", "hierarchy", "multichannel", "rules", "project-rules", "erc",
  "undo-store", "project-tree", "import-link", "sch-appearance", "altium-rule-conversion", "altium-export");
const A = Waffle, H = WaffleHierarchy, P = WaffleProjectRules, U = WaffleUndoStore, J = WaffleJournal, T = WaffleProjectTree, S = WaffleSchObjects;
const project = A.project("Project tree"), [top, board] = project.documents;
const child = A.sheet("schematic", "Filter"), leaf = A.sheet("schematic", "Input"), other = A.sheet("schematic", "Other root"); project.documents.push(child, leaf, other);
const sym = (doc, name) => S.make("sheetsymbol", [0, 0], {name, sheet: doc.id}), repeat = sym(child, "Repeat(Left,2,1)"), plain = sym(child, "Right");
top.items.push(repeat, plain); other.items.push(sym(child, "Auxiliary")); child.items.push(sym(leaf, "Front")); const port = S.make("port", [0, 0], {text: "SIG", io: "input"});
child.items.push(port, {...port, id: "second", io: "output"}, {id: "imported", kind: "netlabel", text: "IMPORTED", x: 5, y: 5, schPaint: {type: "port"}});
P.setNetScope(project, "automatic"); const valid = H.scopeRule(project.rules);
project.rules.list.unshift({...valid, id: "disabled", enabled: false, netScope: "global"}, {...valid, id: "scoped", sheets: [child.id], netScope: "global"},
  {...valid, id: "later", priority: 200, netScope: "global"});
P.setNetScope(project, "automatic");
assert.deepEqual([H.scopeSetting(project), WaffleERC.settings(project).scope, H.effectiveScope(project, "automatic")], ["automatic", "automatic", "flat"]);
repeat.entries.push({id: "entry", name: "SIG", side: "left", offset: 2.54, io: "input"}); assert.equal(H.effectiveScope(project, "automatic"), "hierarchical");
const expanded = new Map(), roots = T.model(project); let rows = T.visible(roots, expanded); const group = rows.find(r => r.channels);
assert.deepEqual([group.channels, group.depth, rows.filter(r => r.doc === child).length], [3, 1, 2]); expanded.set(group.key, true); rows = T.visible(roots, expanded);
const channels = rows.filter(r => r.depth === 2 && r.doc === child);
assert.deepEqual([channels.map(r => r.label), channels.map(r => [r.pos, r.size])], [["Left2", "Left1", "Right"], [[1, 3], [2, 3], [3, 3]]]);
expanded.set(channels[1].key, true); rows = T.visible(roots, expanded);
assert.deepEqual(rows.filter(r => r.inst?.parent === channels[1].inst).map(r => [r.label, r.depth]), [["Input", 3]]);
// The row of what is on view: the board, the sheet the copies share, a copy, and the first place of a sheet in a copy.
const shown = (...at) => { const {key, branches} = T.place(roots, ...at), all = new Map(branches.map(k => [k, true])), row = T.visible(roots, all).find(r => r.key === key); return [row.label, row.depth, row.channels]; };
assert.deepEqual([shown(board.id), shown(child.id), shown(child.id, channels[1].inst.id), shown(leaf.id), shown(leaf.id, channels[2].inst.children[0].id)],
  [["Board layout", 0, undefined], ["Filter", 1, 3], ["Left1", 2, undefined], ["Input", 3, undefined], ["Input", 3, undefined]]);
assert.equal(T.place(roots, leaf.id, channels[2].inst.children[0].id).branches.at(-1), channels[2].key);
assert.equal(T.place(roots, "gone"), null);
assert.ok(rows.every(r => !r.item) && rows.at(-1).doc === board && new Set(rows.map(r => r.key)).size === rows.length);

// Incremental hierarchy cache, undo/redo, rollback
U.reset(); U.mark(project); J.sync(project); const history = [], future = [];
const compare = () => {
  const defs = defsOf(project), sum = h => [h.scope, h.effective, h.instances.map(i => [i.id, i.channel?.label]), h.issues.map(i => [i.kind, i.text]),
    h.nets.map(n => [n.name, n.local.map(m => m.inst.id), n.pins.map(p => [p.instance, p.pin.number])])];
  assert.deepEqual(sum(H.compileCached(project, {defs})), sum(H.compile(project, {defs})));
};
const stamp = () => J.hierarchyVersion(project), first = stamp(), structure = H.instancesCached(project); assert.equal(H.instancesCached(project), structure);
U.checkpoint(history, future, U.mark(project)); port.io = "output"; repeat.entries = []; J.record(project, [{doc: child, items: [port]}, {doc: top, items: [repeat]}]);
assert.ok(stamp() !== first && H.compileCached(project).effective === "flat"); compare();
U.jump(history, future, U.mark(project), -1); assert.equal(H.compileCached(project).effective, "hierarchical"); compare();
U.jump(history, future, U.mark(project), 1); assert.equal(H.compileCached(project).effective, "flat"); compare();
const unchanged = stamp(); port.x += 1; J.record(project, {doc: child, items: [port]}); assert.equal(stamp(), unchanged);
const mark = U.mark(project); port.text = "renamed"; U.rollback(mark); assert.equal(port.text, "SIG"); compare();

// Altium manifest scope round-trip + UTF-16LE BOM manifest
for (const [ordinal, mode] of ["automatic", "flat", "hierarchical", "global", "strict-hierarchical"].entries()) {
  P.setNetScope(project, mode); const f = WaffleAltiumExport.exportProject(project).files[0]; assert.ok(f.content.includes("HierarchyMode=" + ordinal));
  const parsed = {manifest: {}, notes: []}; WaffleImportLink.manifestScope(parsed, f.bytes); assert.equal(parsed.manifest.netScope, mode);
}
const strict = WaffleImportLink.manifestScope({manifest: {}, notes: []}, new Uint8Array(Buffer.from("\uFEFF[Design]\r\nHierarchyMode=4\r\n[Document1]\r\nHierarchyMode=1", "utf16le")));
assert.deepEqual([strict.manifest.netScope, strict.notes.length], ["strict-hierarchical", 0]); console.log("PASS project-connections");
