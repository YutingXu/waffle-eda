"use strict";
// Products inside products (app/packages/assemblies/assembly-tree.js and assembly.js), on an instrument with four sensor modules, each a
// product of two boards and a ribbon cable: the tree and its limits, contacts met from outside, what each variant decides down the tree and
// why, positions through the levels, and rows of a later Waffle.
const assert = require("node:assert/strict");
const N = require("../support/nested-demo.cjs"), {D} = N, {appFile} = require("../support/app-source-paths.cjs");
require(appFile("merge3.js"));
N.modules();
const S = globalThis.WaffleAssembly, T = globalThis.WaffleAssemblyTree, V = globalThis.WaffleVariants, R = globalThis.WaffleRevisions, A = globalThis.Waffle, Rows = globalThis.WaffleAssemblyRows, uuid = globalThis.WaffleUUID.next;
const {boardOf, idOf, faceOf, load} = D, copy = v => JSON.parse(JSON.stringify(v)), kinds = r => r.findings.map(f => f.kind);
const d = N.build(), kids = d.children, {ids, inside} = d, report = (variant, p = d.product, children = kids) => S.report(p, children, {variant});
const place = (r, path) => r.tree.find(t => t.path === path), row = (p, id) => p["assembly." + id];

// ---- one report over every level
{
  const r = report(null);
  assert.deepEqual([r.complete, r.findings.filter(f => f.severity === "Error")], [true, []]);
  assert.equal(kids.size, 5, "each project is read once for each revision, however often it is installed");
  assert.deepEqual(r.tree.map(t => [t.depth, t.name, t.title, t.revision?.letter]), [[0, "Power board", "Power board", "A"], ...N.count(4).flatMap(k => [[0, "Module " + k, "Sensor module", "A"], [1, "Carrier", "Carrier", "A"], [1, "Sensor", "Sensor board", "A"]]), [0, "Reference", "Sensor board", "B"]]);
  assert.deepEqual([r.wires.length, r.wires.filter(w => w.state === "joined").length], [90, 90], "five cables here and one in each module");
  // From the sensor of a module, over its own cable, the published contact and the cable of the instrument, to all the others.
  const link = r.modules.find(m => m.instance === ids.modules[0]).interfaces[0], sda = S.trace(r, ids.modules[0], link.contacts[2].id);
  assert.deepEqual([link.name, sda.group.members.length, sda.wires.length], ["Link", 10, 9]);
  assert.ok(sda.group.members.some(m => m.instance === ids.modules[3] + "/" + inside.sensor), "a net goes to a board two levels down");
  // The module on its own is the same product, and nothing in it is open there: what it publishes is met from outside.
  assert.deepEqual(S.report(d.module, load(d.module, d.owners), {variant: null}).findings.filter(f => f.severity === "Error"), []);
  // A finding of a module is told once, with the project where it is changed.
  const plug = r.findings.filter(f => f.kind === "child-newer");
  assert.deepEqual(plug.map(f => [f.text, f.owner.name]), [["Sensor module: Sensor board Rev B is released. This product uses Rev A. At 4 places.", "Sensor module"]]);
}
// ---- one board at two revisions is seen, and said with the places
{
  const two = report(null).findings.find(f => f.kind === "two-revisions");
  assert.match(two.text, /^Two revisions of Sensor board are in this product: Rev A at Module 1 › Sensor, .*Rev B at Reference\.$/);
  assert.equal(report(ids.us).findings.some(f => f.kind === "two-revisions"), false, "US takes Reference at Rev A");
  // The same module in a second product is read as it is released, whatever that product is.
  const other = A.project("Tester"), owners = [...d.owners], at = N.install(other, owners, "Probe", d.module, d.revisions.module, {product: true, variant: inside.lite});
  assert.deepEqual(S.report(other, load(other, owners), {variant: null}).tree.map(t => [t.depth, t.name]), [[0, "Probe"], [1, "Carrier"], [1, "Sensor"]]);
  // A tester of modules inside a bench: three levels, and the sensor board at two of them.
  const tester = D.release(other, "A"), bench = A.project("Bench");
  owners.push(other);
  const probe = N.install(bench, owners, "Tester", other, tester, {product: true});
  N.install(bench, owners, "Spare", d.sensor, d.revisions.sensor);
  const deep = S.report(bench, load(bench, owners), {variant: null});
  assert.deepEqual(deep.tree.map(t => [t.depth, t.title, t.variant?.name]), [[0, "Tester", undefined], [1, "Sensor module", "Lite"], [2, "Carrier", undefined], [2, "Sensor board", "Low cost"], [0, "Sensor board", undefined]]);
  assert.ok(place(deep, [probe, at, inside.sensor].join("/")));
}
// ---- what cannot be: a circle, too deep, a working design inside a revision
{
  const refused = (p, owners) => S.report(p, load(p, owners), {variant: null}).findings.filter(f => f.kind === "child-unavailable").map(f => f.reason);
  const a = A.project("A"), b = A.project("B"), about = D.about;
  S.edit(a, {op: "add_board", name: "b", project: about(b), pcb: null, revision: "working", variant: null});
  S.edit(b, {op: "add_board", name: "a", project: about(a), pcb: null, revision: "working", variant: null});
  const ring = S.report(a, load(a, [a, b]), {variant: null}).findings.find(f => f.reason === "circle");
  assert.match(ring.text, /A contains B contains A\. A product cannot contain itself/);
  assert.throws(() => S.edit(a, {op: "add_board", name: "self", project: about(a), pcb: null, revision: "working", variant: null}), /cannot contain itself/);
  const chain = Array.from({length: T.LIMIT.depth + 2}, (_, k) => A.project("L" + k));
  chain.forEach((p, k) => { if (k) S.edit(chain[k - 1], {op: "add_board", name: "next", project: about(p), pcb: null, revision: "working", variant: null}); });
  assert.deepEqual(refused(chain[0], chain), ["depth"], T.LIMIT.depth + " levels are read, and the next one is told");
  assert.deepEqual(refused(chain[2], chain), []);
  // A frozen product that names a working design does not say what it was made of.
  const loose = A.project("Loose"), top = A.project("Top");
  S.edit(loose, {op: "add_board", name: "Card", project: about(d.power), pcb: boardOf(d.power).id, revision: "working", variant: null});
  const frozen = D.release(loose, "A");
  S.edit(top, {op: "add_board", name: "Loose", project: about(loose), pcb: null, revision: frozen, variant: null});
  assert.deepEqual(refused(top, [loose, d.power]), ["unpinned"]);
  // One child that cannot be read leaves the rest readable, and the answer incomplete.
  const lost = report(null, d.product, load(d.product, d.owners.filter(p => p !== d.sensor)));
  assert.deepEqual([lost.complete, lost.tree.filter(t => t.name === "Carrier").length], [false, 4]);
}
// ---- one variant decides down the whole tree
{
  const named = v => Object.fromEntries(report(v).tree.map(t => [t.path, [t.installed, t.revision?.letter, t.variant?.name]])), [, , third] = ids.modules, base = named(null), us = named(ids.us), demo = named(ids.demo);
  assert.deepEqual([us[third], us[third + "/" + inside.sensor], us[ids.reference]], [[true, "A", "Lite"], [true, "A", "Low cost"], [true, "A", undefined]]);
  assert.deepEqual(Object.keys(base).filter(k => JSON.stringify(base[k]) !== JSON.stringify(us[k])).sort(), [third, third + "/" + inside.sensor, ids.reference].sort(), "and nothing else");
  assert.equal(demo[ids.modules[1]][0], false);
  // Leaving out the module and not its cable is said. With the cable gone too there is nothing to say.
  assert.ok(kinds(report(ids.demo)).includes("cable-loose"));
  assert.equal(report(null).findings.some(f => ["cable-loose", "end-free"].includes(f.kind)), false);
  const tidy = N.build({tidy: true});
  assert.equal(kinds(S.report(tidy.product, tidy.children, {variant: tidy.ids.demo})).includes("cable-loose"), false);
  // A product with variants has no population that nobody named.
  assert.throws(() => S.report(d.product, kids), /Say which variant/);
  // The table shows what each variant has of its own, and nothing that is as in the base design.
  const t = T.table(d.product, kids);
  assert.deepEqual(t.rows.map(r => [r.name, r.base, t.variants.map(v => r.cells[v.id] ?? "")]), [["Module 2", "Rev A", ["", "", "Not installed"]], ["Module 3", "Rev A", ["", "Lite", ""]], ["Reference", "Rev B", ["", "Rev A", ""]],
    ["W1", "RC10", ["", "RC10 long", ""]], ["Mains lead", "Not installed", ["Installed", "Installed, US mains lead US-1", "Installed"]]]);
  assert.deepEqual([t.total, T.table(d.product, kids, {all: true}).rows.length], [12, 12]);
}
// ---- why something deep is not there: the level that decided, what can be changed here first
{
  const said = (variant, path, object) => T.why(d.product, kids, {variant, path, object}).map(s => [s.product, s.variant, s.says, s.here]), third = ids.modules[2] + "/" + inside.sensor;
  assert.deepEqual(said(ids.us, third, "R5"), [["Instrument", "US", "uses Lite for Module 3", true], ["Sensor module", "Lite", "uses Low cost for Sensor", false], ["Sensor board", "Low cost", "leaves out R5", false]]);
  assert.deepEqual(said(ids.us, third, "R6"), []);
  assert.deepEqual(said(ids.demo, ids.modules[1] + "/" + inside.sensor), [["Instrument", "Demo", "leaves out Module 2", true]]);
}
// ---- what a variant chose follows the variant, and a merge
{
  const p = copy(d.product), twin = V.duplicate(p, ids.us, "Canada");
  assert.deepEqual(row(p, ids.modules[2]).choices[twin.id], {variant: inside.lite});
  assert.deepEqual(T.table(p, kids).rows.map(r => r.cells[twin.id]), T.table(p, kids).rows.map(r => r.cells[ids.us]));
  V.remove(p, ids.us);
  assert.equal(JSON.stringify(Object.entries(p).filter(([k]) => k.startsWith("assembly."))).includes(ids.us), false);
  const pick = (id, variant, values) => { const q = copy(d.product); S.edit(q, {op: "choose", id, variant, values}, kids); return q; }, M = globalThis.WaffleMerge3;
  const both = M.merge(d.product, pick(ids.modules[0], ids.us, {installed: false}), pick(ids.modules[0], ids.demo, {variant: inside.bare}));
  assert.deepEqual([both.conflicts, row(both.project, ids.modules[0]).choices], [[], {[ids.us]: {installed: false}, [ids.demo]: {variant: inside.bare}}]);
  assert.equal(M.merge(d.product, pick(ids.modules[0], ids.us, {installed: false}), pick(ids.modules[0], ids.us, {variant: inside.bare})).conflicts.length, 1, "two answers for one variant are one question");
  // As in the base design again: the row is what it was before.
  const back = pick(ids.modules[2], ids.us, undefined);
  assert.equal(Object.hasOwn(row(back, ids.modules[2]), "choices"), false);
}
// ---- a new revision of a child is a proposal: nothing here changes until it is taken, and then every variant is compared
{
  const p = copy(d.product), before = JSON.stringify(p), next = copy(d.module), owners = d.owners.map(o => o === d.module ? next : o);
  R.newFrom(next, d.revisions.module.id, {letter: "B"});
  N.choose(next, owners, inside.sensor, null, {revision: d.revisions.sensorB});
  const revision = D.release(next, "B"), children = load(p, owners);
  const newer = S.report(p, children, {variant: null}).findings.find(f => f.kind === "child-newer" && !f.owner);
  assert.match(newer.text, /^Sensor module Rev B is released\. This product uses Rev A\./);
  assert.equal(JSON.stringify(p), before);
  const source = row(p, ids.modules[0]).source, take = q => S.edit(q, {op: "update_revision", source, revision}, children), full = copy(p);
  take(full);
  const all = load(full, owners);
  for (const [key, child] of children) all.set(key, child);
  const {changes, gone, added, variants} = S.attempt(p, all, take);
  assert.deepEqual([changes, kinds({findings: added}), kinds({findings: gone})], [[], [], ["child-newer", "child-newer", "two-revisions"]], "every wire stays, and one sensor board is left at one revision");
  assert.deepEqual(variants.map(v => [v.name, kinds({findings: v.added}), kinds({findings: v.gone})]), [["US", ["two-revisions"], ["child-newer", "child-newer"]]], "in US, which has Reference at Rev A, it is the other way round");
  assert.equal(S.report(full, all, {variant: null}).tree.filter(t => t.title === "Sensor board" && t.revision.letter === "B").length, 5, "the new boards came with the module");
}
// ---- a product decides only about its own rows
{
  assert.throws(() => S.edit(copy(d.product), {op: "set", id: ids.modules[0] + "/" + inside.sensor, values: {name: "X"}}, kids), /Open that project/);
  assert.throws(() => S.edit(copy(d.product), {op: "choose", id: ids.power, variant: ids.us, values: {cable: ids.long}}, kids), /cable cannot be chosen/);
  assert.throws(() => S.edit(copy(d.product), {op: "publish", name: "X", on: [ids.modules[0], "nothing"]}, kids), /cannot be read/);
}
// ---- positions go through the levels: a module that is moved and turned takes its boards along
{
  const F = globalThis.WaffleAssemblyFit, at = (p, variant) => F.poses(p, load(p, d.owners), {variant}).matrices, spot = m => m.slice(12, 15).map(v => Math.round(v * 1e6) / 1e6 + 0);
  const deep = ids.modules[1] + "/" + inside.sensor;
  assert.deepEqual(spot(at(d.product, null).get(deep)), [60, 105, 0]);
  const p = copy(d.product);
  S.edit(p, {op: "place", instance: ids.modules[1], pose: {datum: null, on: null, at: [10, 20, 30], turn: [0, 0, 90]}}, kids);
  assert.deepEqual(spot(at(p, null).get(deep)), [-35, 20, 30], "45 mm along the turned module");
  assert.deepEqual(spot(at(p, null).get(ids.modules[2] + "/" + inside.sensor)), [120, 105, 0]);
  // Two modules in one place collide, board by board, and the finding names the places.
  S.edit(p, {op: "place", instance: ids.modules[1], pose: row(d.product, ids.modules[0]).pose}, kids);
  const hit = F.clearance(p, load(p, d.owners), {variant: null}).findings.filter(f => f.kind === "boards-collide");
  assert.ok(hit.length >= 2 && hit.every(f => /Module 1 › /.test(f.text) && /Module 2 › /.test(f.text)), hit.map(f => f.text).join("\n"));
  assert.deepEqual(F.clearance(p, load(p, d.owners), {variant: ids.demo}).findings.filter(f => f.kind === "boards-collide"), [], "Demo has no Module 2");
}
// ---- a row of a later Waffle is kept as it is: the product can be read, and says that it cannot be changed here
{
  const spots = {
    choice: p => row(p, ids.modules[2]).choices[ids.us], lead: p => row(p, ids.lead), part: p => row(p, ids.lead).part, "chosen part": p => row(p, ids.lead).choices[ids.us].part, run: p => row(p, ids.cables[0]), plug: p => row(p, ids.cables[0]).plugs[0],
    source: p => row(p, row(p, ids.power).source), "source project": p => row(p, row(p, ids.power).source).project, revision: p => row(p, row(p, ids.power).source).revision, pose: p => row(p, ids.power).pose, cable: p => row(p, ids.short), "cable end": p => row(p, ids.short).ends[0]
  };
  for (const [name, find] of Object.entries(spots)) {
    const p = copy(d.product);
    find(p).later = {of: "a newer Waffle"};
    const kept = D.reopen(p);
    assert.deepEqual(find(kept).later, {of: "a newer Waffle"}, name + " is saved and opened as it was");
    assert.equal(Rows.read(kept).readOnly, true, name);
    assert.throws(() => S.edit(kept, {op: "set", id: ids.power, values: {name: "X"}}, kids), /newer/i, name);
    assert.ok(report(null, kept).tree.length, name);
  }
  // A published contact of a product inside is of the same kind.
  const m = copy(d.module), face = m["interface." + faceOf(d.module, "Link").id];
  face.contacts[0].later = 1;
  assert.equal(Rows.read(m).readOnly, true);
  // Of what a later Waffle only tells, there is info: it changes nothing here.
  const told = copy(d.product);
  row(told, ids.power).info = {colour: "red"};
  assert.equal(Rows.read(told).readOnly, false);
  // Saved and opened, the product is the same.
  assert.deepEqual(report(ids.us, D.reopen(copy(d.product))), report(ids.us));
}
{
  // What a module says of itself is kept with its design, only while the children are the same ones: a board of it that is gone, and back.
  const set = load(d.product, d.owners), before = report(null, d.product, set), source = Object.values(d.module).find(r => r?.type === "source" && r.project?.name === d.sensor.name) ?? Object.values(d.module).find(r => r?.type === "source");
  const gone = T.beside(set, [[T.keyOf(source), {missing: "not-found", text: "There is nothing there."}]]), without = report(null, d.product, gone).findings.filter(f => f.kind === "child-unavailable");
  assert.ok(without.length && without.every(f => f.owner?.project === d.module.id), "the module has it, not the top: " + JSON.stringify(without.map(f => f.text)));
  assert.deepEqual(report(null, d.product, T.beside(gone, [...set])), before);
}
// ---- folded() keeps distinct reasons/texts from different variants of one sub-product apart, independent of instance UUID order
{
  const partDef = D.component("Spring", ["1"]);
  const bUnfit = D.project("BUnfit", [D.placed(partDef, "X1", 5, 5, {1: "SIG"})], [partDef]);
  const bOther = D.project("BOther", [D.placed(partDef, "X1", 5, 5, {1: "SIG"})], [partDef]);
  const vUnfit = V.create(bUnfit, {name: "Unfit"}).id;
  V.setParts(bUnfit, vUnfit, [V.keyOf(boardOf(bUnfit).items[0])], {fitted: false});
  for (const b of [bUnfit, bOther]) S.edit(b, {op: "publish", name: "Edge", pcb: boardOf(b).id, contacts: [{name: "P1", ownerId: boardOf(b).items[0].id, terminal: "1", required: true}]});
  const rUnfit = D.release(bUnfit, "A"), rOther = D.release(bOther, "A");
  const f1 = faceOf(bUnfit, "Edge"), f3 = faceOf(bOther, "Edge");
  R.newFrom(bUnfit, rUnfit.id, {letter: "B"});
  boardOf(bUnfit).items[0].pinNets = {};
  const rUnfitB = D.release(bUnfit, "B");
  const mod2 = A.project("SubModO2");
  const b1 = N.install(mod2, [bUnfit, bOther], "B1", bUnfit, rUnfit, {variant: null});
  const b3 = N.install(mod2, [bUnfit, bOther], "B3", bOther, rOther);
  S.edit(mod2, {op: "connect", name: "Link", from: [b1, f1.id], to: [b3, f3.id], pins: [{from: f1.contacts[0].id, to: f3.contacts[0].id}]}, load(mod2, [bUnfit, bOther]));
  const mv1 = V.create(mod2, {name: "MV1"}).id, mv2 = V.create(mod2, {name: "MV2"}).id;
  N.choose(mod2, [bUnfit, bOther], b1, mv1, {variant: vUnfit});
  N.choose(mod2, [bUnfit, bOther], b1, mv2, {revision: rUnfitB});
  const rMod = D.release(mod2, "A"), allOwners = [bUnfit, bOther, mod2];
  const runOrder = first => {
    const top = A.project("TopO");
    const [a, b] = first === "mv1" ? [mv1, mv2] : [mv2, mv1];
    N.install(top, allOwners, "Copy1", mod2, rMod, {product: true, variant: a});
    N.install(top, allOwners, "Copy2", mod2, rMod, {product: true, variant: b});
    return S.report(top, load(top, allOwners), {variant: null}).findings.filter(f => f.kind === "contact-open").map(f => [f.reason, f.text, f.places.length]);
  };
  const o1 = runOrder("mv1"), o2 = runOrder("mv2");
  assert.deepEqual(o1, o2, "folded findings are independent of instance creation order");
  assert.deepEqual(o1.map(x => x[0]).sort(), ["no-net", "unfitted"], "both causes are preserved instead of collapsed");
  assert.ok(o1.every(x => x[2] === 1), "each distinct cause stays at its own 1 place");
}
// ---- needs({work: true}) preserves alternate paths (also) across modules referencing a shared pinned child
{
  const cardRev = d.revisions.sensor, mA = A.project("ModA"), mB = A.project("ModB"), top = A.project("TopAlso");
  S.edit(mA, {op: "add_board", name: "Card", project: {id: d.sensor.id, name: d.sensor.name, path: "../OldCard/Sensor.waffle"}, pcb: boardOf(d.sensor).id, revision: cardRev, variant: null});
  S.edit(mB, {op: "add_board", name: "Card", project: {id: d.sensor.id, name: d.sensor.name, path: "../Card/Sensor.waffle"}, pcb: boardOf(d.sensor).id, revision: cardRev, variant: null});
  const rA = D.release(mA, "A"), rB = D.release(mB, "A");
  N.install(top, [mA, mB], "A", mA, rA, {product: true});
  N.install(top, [mA, mB], "B", mB, rB, {product: true});
  const loadedMods = new Map([[T.keyOf({project: D.about(mA), revision: rA}), {owner: mA, compared: true, saved: mA}], [T.keyOf({project: D.about(mB), revision: rB}), {owner: mB, compared: true, saved: mB}]]);
  const [nNoWork] = T.needs(top, loadedMods, {work: false}), [nWork] = T.needs(top, loadedMods, {work: true});
  assert.deepEqual([nWork.project.path, nWork.also], [nNoWork.project.path, nNoWork.also], "needs({work: true}) preserves also paths for unread shared child");
  assert.equal(nWork.also?.length, 1);
  // Also when the shared child is already loaded without compared: true, work: true preserves both paths.
  const withCard = T.beside(loadedMods, [[nWork.key, {owner: d.sensor}]]);
  const [nWorkCached] = T.needs(top, withCard, {work: true});
  assert.deepEqual([nWorkCached.work, nWorkCached.also], [true, nNoWork.also], "needs({work: true}) accumulates also paths before seen skips");
}
// ---- edit("choose") refuses a source of another board, and flat() never installs a corrupted cross-board source
{
  const p = copy(d.product), powerSrc = row(p, ids.power).source;
  assert.throws(() => S.edit(p, {op: "choose", id: ids.reference, variant: ids.us, values: {source: powerSrc}}, kids), /another board/);
  // Even if a file holds a corrupted cross-board source, flat() marks it dark and never installs/counts the wrong board.
  p["assembly." + ids.reference].choices[ids.us] = {source: powerSrc};
  const rUs = S.report(p, kids, {variant: ids.us});
  assert.ok(rUs.findings.some(f => f.kind === "variant-choice"));
  assert.equal(rUs.tree.filter(t => t.installed && t.project === d.power.id).length, 1, "Power board is not counted twice");
  assert.equal(rUs.tree.some(t => t.path === ids.reference && t.installed), false, "corrupt cross-board reference is not installed");
}
// ---- why() reports an explicit switch to base design and refuses unread children cleanly
{
  const optMod = A.project("OptMod"), optOwners = [d.sensor, d.power];
  const mSensor = N.install(optMod, optOwners, "Sensor", d.sensor, d.revisions.sensor, {variant: null});
  N.install(optMod, optOwners, "Power", d.power, d.revisions.power);
  const vFull = V.create(optMod, {name: "Full"}).id;
  N.choose(optMod, optOwners, mSensor, null, {installed: false});
  N.choose(optMod, optOwners, mSensor, vFull, {installed: true});
  const rOpt = D.release(optMod, "A"), topOpt = A.project("OptTop"), allOpt = [...optOwners, optMod];
  const m1 = N.install(topOpt, allOpt, "M1", optMod, rOpt, {product: true, variant: vFull});
  const vStripped = V.create(topOpt, {name: "Stripped"}).id;
  N.choose(topOpt, allOpt, m1, vStripped, {variant: null});
  const steps = T.why(topOpt, load(topOpt, allOpt), {variant: vStripped, path: m1 + "/" + mSensor});
  assert.deepEqual(steps.map(s => [s.product, s.variant, s.says, s.here]), [
    ["OptTop", "Stripped", "uses the base design for M1", true],
    ["OptMod", null, "leaves out Sensor", false]
  ]);
  // Unread child with object does not crash with FormatError.
  const withoutSensor = load(d.product, d.owners.filter(o => o !== d.sensor));
  assert.throws(() => T.why(d.product, withoutSensor, {variant: ids.us, path: ids.modules[2] + "/" + inside.sensor, object: "R5"}), /not found|cannot be read/i);
}
// ---- cable-loose blames omitted boards in canonical end order, invariant to row.plugs order, and handles 0 remaining ends
{
  const p = copy(d.product), runId = ids.cables[0];
  // Leave out both Power and Module 1 (the two ends of W1) in Demo.
  N.choose(p, d.owners, ids.power, ids.demo, {installed: false});
  N.choose(p, d.owners, ids.modules[0], ids.demo, {installed: false});
  const w1 = row(p, runId), pRev = copy(p);
  pRev["assembly." + runId].plugs = [...w1.plugs].reverse();
  const f1 = S.report(p, kids, {variant: ids.demo}).findings.find(f => f.kind === "cable-loose" && JSON.parse(f.key)[1] === runId);
  const f2 = S.report(pRev, kids, {variant: ids.demo}).findings.find(f => f.kind === "cable-loose" && JSON.parse(f.key)[1] === runId);
  assert.equal(f1.text, f2.text, "cable-loose warning is invariant to row.plugs array order");
  assert.match(f1.text, /Power board, Module 1 are not\..*with no board at either end\./);
}
// ---- Regression: cyclic nested products (A -> B -> A, A -> B -> C -> A, Top -> B -> C -> B) never stack-overflow report()
{
  const modA = A.project("CycleA"), modB = A.project("CycleB"), modC = A.project("CycleC"), topP = A.project("CycleTop");
  const aboutOf = p => ({id: p.id, path: p.name + "/" + p.name + ".waffle"});
  S.edit(modA, {op: "add_board", name: "CycleB", project: aboutOf(modB), pcb: null, revision: "working", variant: null});
  S.edit(modB, {op: "add_board", name: "CycleA", project: aboutOf(modA), pcb: null, revision: "working", variant: null});
  const map2 = new Map([
    [T.keyOf({project: aboutOf(modB), revision: "working"}), {owner: modB}],
    [T.keyOf({project: aboutOf(modA), revision: "working"}, "CycleB/"), {owner: modA}],
    [T.keyOf({project: aboutOf(modA), revision: "working"}), {owner: modA}],
    [T.keyOf({project: aboutOf(modB), revision: "working"}, "CycleA/"), {owner: modB}]
  ]);
  const rep2 = S.report(modA, map2, {variant: null});
  assert.equal(rep2.complete, false);
  const circle2 = rep2.findings.find(f => f.kind === "child-unavailable" && f.reason === "circle");
  assert.ok(circle2, "2-product cycle reports clean circle finding without RangeError");
  assert.match(circle2.text, /CycleA contains CycleB contains CycleA/);

  // 3-product cycle: Top -> B -> C -> B (sub-cycle folded cleanly without stack overflow)
  const subB = A.project("SubB"), subC = A.project("SubC");
  S.edit(topP, {op: "add_board", name: "SubB", project: aboutOf(subB), pcb: null, revision: "working", variant: null});
  S.edit(subB, {op: "add_board", name: "SubC", project: aboutOf(subC), pcb: null, revision: "working", variant: null});
  S.edit(subC, {op: "add_board", name: "SubB", project: aboutOf(subB), pcb: null, revision: "working", variant: null});
  const map3 = new Map([
    [T.keyOf({project: aboutOf(subB), revision: "working"}), {owner: subB}],
    [T.keyOf({project: aboutOf(subC), revision: "working"}, "SubB/"), {owner: subC}],
    [T.keyOf({project: aboutOf(subC), revision: "working"}), {owner: subC}],
    [T.keyOf({project: aboutOf(subB), revision: "working"}, "SubC/"), {owner: subB}],
    [T.keyOf({project: aboutOf(subB), revision: "working"}, "SubB/SubC/"), {owner: subB}]
  ]);
  const rep3 = S.report(topP, map3, {variant: null});
  assert.equal(rep3.complete, false);
  assert.ok(rep3.findings.some(f => f.kind === "child-unavailable" && f.reason === "circle"), "3-product sub-cycle reports clean circle finding without RangeError");

  // Tree.ladder() catches non-root cycles (Top -> SubB -> SubC -> SubB) even when SubB & SubC match released Rev A.
  D.release(subB, "A"); D.release(subC, "A");
  const ladCycle = T.ladder(topP, map3);
  assert.equal(ladCycle.ready, false, "ladder() must not report ready on a non-root cycle");
  assert.ok(ladCycle.steps.some(s => s.reason === "circle"), "ladder() emits blocking circle step for non-root cycle");

  // Tree.ladder() must not let a bought/none source shadow a Made source for the same child project.
  const mixP = A.project("MixSupply"), unRelBoard = D.project("UnrelB", [D.land("1", 10, 10, "SIG")], [], 20);
  S.edit(mixP, {op: "add_board", name: "BoughtCopy", project: D.about(unRelBoard), pcb: boardOf(unRelBoard).id, revision: "working", variant: null, supply: "bought", bought: {comment: "Off-shelf", mpn: "M1"}});
  S.edit(mixP, {op: "add_board", name: "MadeCopy", project: D.about(unRelBoard), pcb: boardOf(unRelBoard).id, revision: "working", variant: null});
  const ladMix = T.ladder(mixP, load(mixP, [unRelBoard]));
  assert.equal(ladMix.ready, false, "bought source must not shadow unreleased Made source in ladder()");
  assert.ok(ladMix.steps.some(s => s.state === "never"), "Made source emits blocking 'never' step alongside bought source");
}
console.log("assembly-nested: ok");
