"use strict";
// The release of a product with products in it (app/packages/assemblies/assembly-release.js and assembly-build.js): what is made first, how many
// of each board and cable every variant needs, the files, the record and what it proves later, and two releases compared down the tree.
const assert = require("node:assert/strict");
require("../support/utc.cjs");
const N = require("../support/nested-demo.cjs"), {D} = N;
N.modules(true);
const S = globalThis.WaffleAssembly, T = globalThis.WaffleAssemblyTree, X = globalThis.WaffleAssemblyRelease, B = globalThis.WaffleAssemblyBuild, R = globalThis.WaffleRevisions, Store = globalThis.WaffleRevisionStore, L = globalThis.WaffleRelease;
const {boardOf, load} = D, copy = v => JSON.parse(JSON.stringify(v)), DATE = "2026-12-27T12:00:00Z", text = data => typeof data === "string" ? data : new TextDecoder().decode(data);
const d = N.build(), {ids, inside, owners} = d, BUILD = [{variant: ids.europe, quantity: 10}, {variant: ids.us, quantity: 5}, {variant: ids.demo, quantity: 1}];
const accept = (p, children, options) => X.gate(p, children, options).filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Accepted for the prototype."}));
const made = (p, more = {}) => { const children = load(p, owners), options = {build: BUILD, date: DATE, ...more}; return X.release(p, children, {...options, overrides: accept(p, children, options)}); };
const before = owners.map(p => JSON.stringify(p));

// ---- quantities over the whole tree, for each variant and all together
{
  const q = X.quantities(d.product, d.children, BUILD);
  assert.equal(q.complete, true);
  assert.deepEqual(q.boards.map(b => [b.name, b.revision.letter, b.variant?.name, b.by, b.quantity]), [["Sensor board", "A", undefined, [40, 20, 3], 63], ["Sensor board", "A", "Low cost", [0, 5, 0], 5],
    ["Sensor board", "B", undefined, [10, 0, 1], 11], ["Carrier", "A", undefined, [40, 20, 3], 63], ["Power board", "A", undefined, [10, 5, 1], 16]]);
  // Five cables for a Europe: one in each of four modules, of another length, is another cable.
  assert.deepEqual(q.cables.map(c => [c.name, c.by, c.quantity]), [["RC10", [50, 20, 5], 75], ["RC10 long", [0, 5, 0], 5], ["RC10 short", [40, 20, 3], 63]]);
  assert.deepEqual(q.parts.filter(l => /mains/.test(l.comment)).map(l => [l.mpn, l.by]), [["EU-1", [10, 0, 1]], ["US-1", [0, 5, 0]]]);
  // One order for each bare board, whatever variant it is populated for.
  assert.deepEqual(X.plan(d.product, d.children, BUILD, {}).jobs.map(j => [j.folder, j.quantity, j.variants.map(v => v.quantity)]), [["Sensor board-A", 68, [63, 5]], ["Sensor board-B", 11, [11]], ["Carrier-A", 63, [63]], ["Power board-A", 16, [16]]]);
  assert.throws(() => X.quantities(d.product, d.children, 5), /Say how many of each variant to build: Europe, US, Demo, or null for the base design\./);
  // A child without variants of its own needs one number, as before.
  assert.deepEqual(X.quantities(d.power, new Map(), 3).boards.length, 0);
}
// ---- the checks: one for each cause, with the variants that have it and the product where it is changed
let first;
{
  const rows = X.gate(d.product, d.children, {build: BUILD}).filter(r => !r.job), of = kind => rows.filter(r => r.kind === kind);
  assert.deepEqual(of("child-newer").map(r => [r.owner?.name, r.variants]), [["Sensor module", undefined], [undefined, ["US"]]]);
  assert.deepEqual(of("end-free").map(r => [r.variants, /because Module 2 is not installed/.test(r.summary)]), [[["Demo"], true]]);
  // A variant that is not built is looked at too, and stops nothing. It is named when it has an error.
  const unbuilt = p => X.gate(p, load(p, owners), {build: BUILD.slice(0, 2)}).filter(r => r.id.startsWith("variant-unbuilt/")).map(r => [r.id, r.status]), wrong = copy(d.product);
  wrong["assembly." + ids.reference].choices[ids.demo] = {source: globalThis.WaffleUUID.next()};
  assert.deepEqual([unbuilt(d.product), unbuilt(wrong)], [[], [["variant-unbuilt/Demo", "warn"]]]);
}
// ---- the release, which also releases the product itself
{
  const p = d.product, out = made(p, {freeze: {letter: "A", notes: "First"}}), names = out.files.map(f => f.name.split("/").slice(1).join("/")), about = JSON.parse(text(out.files.find(f => f.name.endsWith("/assembly.json")).data));
  assert.deepEqual([out.ok, out.name], [true, "Instrument-A-2026-12-27"]);
  for (const name of ["Sensor board-A/Sensor board-A-Low cost-2026-12-27.zip", "Sensor board-B/Sensor board-B-Base-2026-12-27.zip", "Connections/US.csv", "Quantities.csv", "Cables/RC10 short.html"]) assert.ok(names.includes(name), name + "\n" + names.join("\n"));
  assert.equal(p.revisions?.length ?? 0, 0, "nothing is changed until the files are written");
  X.apply(p, out.edit);
  first = p.releases[0];
  assert.deepEqual([p.revision.letter, p.revision.status, p.revisions[0].notes, p.revisions[0].release, first.revision], ["A", "released", "First", first.id, "A"]);
  // The record: every product, board and variant once, and who holds what.
  const {things, variants} = first.build, tree = n => { const t = things[n]; return [t.name + " " + t.letter + (t.variant ? " " + t.variant.name : ""), ...(t.holds ?? []).map(([, , inner]) => tree(inner))]; };
  assert.deepEqual(variants.map(v => [v.name, v.quantity]), [["Europe", 10], ["US", 5], ["Demo", 1]]);
  const module = lite => ["Sensor module A" + (lite ? " Lite" : ""), ["Carrier A"], ["Sensor board A" + (lite ? " Low cost" : "")]];
  assert.deepEqual(tree(variants[1].thing), ["Instrument A US", ["Power board A"], module(), module(), module(true), module(), ["Sensor board A"]]);
  assert.deepEqual(tree(variants[2].thing).length, 1 + 1 + 3 + 1);
  assert.equal(things.length, 10, "a module that is there eleven times is written once for each variant of it");
  assert.deepEqual(JSON.parse(JSON.stringify(first.build)), about.build, "the file says the same as the record");
  assert.ok(JSON.stringify(first.build).length < 9000);
  // It is still what it was after save and open, and nothing was written to a child.
  assert.deepEqual(L.list(D.reopen(p))[0].build, JSON.parse(JSON.stringify(first.build)));
  assert.deepEqual(owners.map(o => JSON.stringify(o)), before);
}
// ---- the proof: made again from the revision and its children, also after the children went on
{
  const frozen = Store.designOf(d.product, d.product.revisions[0]), again = B.again(frozen, load(frozen, owners), first);
  assert.deepEqual(again, {same: true, lines: [], report: "same", missing: []});
  const sensor = copy(d.sensor), others = owners.map(o => o === d.sensor ? sensor : o);
  R.newFrom(sensor, d.revisions.sensorB.id, {letter: "C"});
  boardOf(sensor).items.pop();
  D.release(sensor, "C");
  assert.equal(B.again(frozen, load(frozen, others), first).same, true, "a newer revision of a child changes nothing about this one");
  // Without a child nobody can say that it is the same. A record that is tampered with is told.
  const lost = B.again(frozen, load(frozen, owners.filter(o => o !== d.carrier)), first);
  assert.deepEqual([lost.same, lost.missing.length > 0], [false, true]);
  const false_ = copy(first), board = false_.build.things.find(t => t.name === "Carrier");
  board.root = "0".repeat(board.root.length);
  assert.deepEqual(B.again(frozen, load(frozen, owners), false_).lines.map(l => [l.change, l.title, l.places.length]), [["moved", "Carrier", 4]]);
}
// ---- a child is released again: what the parent proposes, takes and records
{
  const next = d.module, power = d.product.releases.length;
  R.newFrom(next, d.revisions.module.id, {letter: "B"});
  N.choose(next, owners, inside.sensor, null, {revision: d.revisions.sensorB});
  const p = d.product, was = JSON.stringify(p["assembly." + p["assembly." + ids.modules[0]].source]);
  // Not released yet: the parent uses Rev A, and says that the module went on.
  const compared = (q, only) => new Map([...load(q, owners)].map(([key, child]) => [key, {...child, compared: true, saved: only ? undefined : child.owner}])), told = T.ladder(p, compared(p));
  assert.deepEqual([told.ready, told.steps, told.ahead.map(s => s.name)], [true, [], ["Sensor module"]]);
  const revision = D.release(next, "B");
  assert.deepEqual(T.ladder(p, compared(p)).newer.map(s => [s.name, s.letter, s.newer.letter]).filter(([name]) => name === "Sensor module"), [["Sensor module", "A", "B"]]);
  assert.equal(JSON.stringify(p["assembly." + p["assembly." + ids.modules[0]].source]), was, "a child never changes its parent");
  R.newFrom(p, p.revision.id, {letter: "B"});
  S.edit(p, {op: "update_revision", source: p["assembly." + ids.modules[0]].source, revision}, load(p, owners));
  const out = made(p, {freeze: {letter: "B"}});
  X.apply(p, out.edit);
  assert.equal(p.releases.length, power + 1);
  const diff = B.compare(...p.releases), lines = diff.lines.map(l => [l.change, l.title, l.before, l.after, l.places.length, l.only]);
  assert.deepEqual(lines, [["changed", "Sensor module", "Rev A", "Rev B", 4, undefined], ["changed", "Sensor board", "Rev A", "Rev B", 4, undefined],
    ["changed", "Sensor module", "Rev A, Lite", "Rev B, Lite", 1, ["US"]], ["changed", "Sensor board", "Rev A, Low cost", "Rev B, Low cost", 1, ["US"]]]);
  assert.deepEqual(diff.variants.map(v => [v.name, v.before, v.after]), [["Europe", 10, 10], ["US", 5, 5], ["Demo", 1, 1]]);
  assert.deepEqual(diff.orders.map(o => [o.title, o.variant, o.before, o.after]).filter(([title]) => title === "Carrier"), []);
  assert.deepEqual(B.compare(p.releases[0], p.releases[0]).lines, []);
}
// ---- what must be released first, the deepest first, and a working design that is what was released
{
  const n = N.build(), p = n.product, open = (q, owner) => { for (const row of Object.values(q)) if (row?.type === "source" && row.project.id === owner.id) { row.revision = "working"; row.project.path = D.about(owner).path; } };
  const ladder = () => { const kids = load(p, n.owners); for (const child of kids.values()) if (child.owner) Object.assign(child, {compared: true, saved: child.owner}); return T.ladder(p, kids); };
  open(p, n.module);
  const same = ladder();
  assert.deepEqual([same.ready, same.takes.map(t => [t.name, t.revision.letter])], [true, [["Sensor module", "A"]]], "it is what Rev A is, so Rev A is taken");
  // The module goes on, and in it a board that goes on too.
  R.newFrom(n.module, n.revisions.module.id, {letter: "B"});
  R.newFrom(n.carrier, n.revisions.carrier.id, {letter: "B"});
  boardOf(n.carrier).items[0].x += 1;
  open(n.module, n.carrier);
  const first = ladder();
  assert.deepEqual([first.ready, first.steps.map(s => [s.name, s.state, s.after])], [false, [["Carrier", "changed", undefined], ["Sensor module", "waits", ["Carrier"]]]]);
  const one = {build: [{variant: null, quantity: 1}]}, stop = X.gate(p, load(p, n.owners), one).filter(r => r.status === "fail" && !r.overridable);
  assert.deepEqual(stop.map(r => [r.kind, r.owner?.name, r.summary]), [["child-unreleased", "Sensor module", "Sensor module: Carrier uses the working design, not a revision. At 4 places."], ["child-unreleased", undefined, "Sensor module uses the working design, not a revision."]], "and no reason lets it pass");
  // Released in that order, there is nothing left to do first.
  const carrierB = D.release(n.carrier, "B");
  assert.deepEqual(ladder().steps.map(s => [s.name, s.state]), [["Sensor module", "changed"]]);
  S.edit(n.module, {op: "update_revision", source: n.module["assembly." + n.inside.carrier].source, revision: carrierB}, load(n.module, n.owners));
  D.release(n.module, "B");
  assert.deepEqual([ladder().ready, ladder().takes.map(t => t.revision.letter)], [true, ["B"]]);
}
// ---- referenced 3D models across nested products and product variants (text vs shape, panel boards, KiCad / STEP without components)
{
  const {appFile} = require("../support/app-source-paths.cjs");
  require(appFile("kicad-export.js"));
  const A = globalThis.Waffle, V = globalThis.WaffleVariants, J = globalThis.WaffleOutputJobs, uuid = globalThis.WaffleUUID.next;
  const ref = {sha256: "b".repeat(64), byteLength: 11};
  const post = D.component("Post", ["1"]), plain = D.component("Plain", ["1"]);
  post.footprint.model3d = {file: "post.step", model: {mediaType: "model/step", ...ref}, offset: [0, 0, 0], rotation: [0, 0, 0]};
  const two = D.project("NestedTwo", [D.placed(plain, "H2", 5, 5, {})], [plain, post]), first = boardOf(two), second = {...copy(first), id: uuid(), name: "Second", items: [D.placed(post, "H1", 5, 5, {})]};
  two.documents.push(second);
  const bare = V.create(two, {name: "Bare"}).id;
  V.setParts(two, bare, [V.keyOf(second.items[0])], {fitted: false});
  const both = globalThis.WafflePanel.create(two, {name: "Both", board: first.id, rows: 1, cols: 2, cells: {"0,1": {board: second.id}}});
  two.documents.push(both);
  J.save(two, {name: "Mechanical", outputs: [{kind: "step"}]});
  J.save(two, {name: "Array", panel: both.id, outputs: [{kind: "step"}]});
  J.save(two, {name: "KiCad", outputs: [{kind: "kicad"}]});
  J.save(two, {name: "Bare STEP", outputs: [{kind: "step", options: {components: false}}]});
  const rules = globalThis.WaffleRules.create();
  rules.list.push({id: "h", type: "componentHeight", name: "Low", comment: "", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), min: 0, preferred: 5, max: 5});
  globalThis.WaffleProjectRules.store(two, second, rules);
  const twoRev = D.release(two, "A");
  // Sub-product installs first (base) or second (with fitted or bare population); top product chooses which variant to build.
  const sub = A.project("Sub"), subFirst = N.install(sub, [two], "First", two, twoRev);
  S.edit(sub, {op: "add_board", name: "Second", project: D.about(two), pcb: second.id, revision: twoRev, variant: null}, load(sub, [two]));
  const subSecond = D.idOf(sub, "instance", "Second");
  const subArrayOnly = V.create(sub, {name: "Array only"}).id, subArrayBare = V.create(sub, {name: "Array bare"}).id, subBare = V.create(sub, {name: "Bare second"}).id;
  N.choose(sub, [two], subSecond, subArrayOnly, {installed: false});
  N.choose(sub, [two], subSecond, subArrayBare, {installed: false});
  N.choose(sub, [two], subFirst, subArrayBare, {variant: bare});
  N.choose(sub, [two], subFirst, subBare, {installed: false});
  N.choose(sub, [two], subSecond, subBare, {variant: bare});
  const subRev = D.release(sub, "A"), plainBoard = D.project("BaseOnly", [D.placed(plain, "P1", 5, 5, {})], [plain]), plainRev = D.release(plainBoard, "A");
  const top = A.project("Top"), allOwners = [two, sub, plainBoard];
  N.install(top, allOwners, "Base", plainBoard, plainRev);
  const mod = N.install(top, allOwners, "Mod", sub, subRev, {product: true});
  const [vFull, vArray, vArrayBare, vBare, vEmpty] = ["Full", "Array", "Array bare", "Bare", "Empty"].map(name => V.create(top, {name}).id);
  N.choose(top, allOwners, mod, vArray, {variant: subArrayOnly});
  N.choose(top, allOwners, mod, vArrayBare, {variant: subArrayBare});
  N.choose(top, allOwners, mod, vBare, {variant: subBare});
  N.choose(top, allOwners, mod, vEmpty, {installed: false});
  const kids = load(top, allOwners), twoChild = T.keyOf({project: D.about(two), revision: twoRev});
  const jobKey = (build, pcb) => X.plan(top, kids, build).jobs.find(j => j.project === two.id && j.pcb === pcb).key;
  assert.deepEqual(X.models(top, kids, {build: [{variant: vEmpty, quantity: 1}]}), [], "omitted nested sub-product asks for no models");
  // Variant Array builds only first, on panel Array: second's height rule asks for shape, and post is fitted in Base (text + shape) vs unfitted in Bare (shape only).
  const arrayKey = jobKey([{variant: vArray, quantity: 1}], first.id);
  assert.deepEqual(X.models(top, kids, {build: [{variant: vArray, quantity: 1}], jobs: {[arrayKey]: "Array"}}), [{child: twoChild, ...ref, text: true, shape: true}]);
  const arrayBareKey = jobKey([{variant: vArrayBare, quantity: 1}], first.id);
  assert.deepEqual(X.models(top, kids, {build: [{variant: vArrayBare, quantity: 1}], jobs: {[arrayBareKey]: "Array"}}), [{child: twoChild, ...ref, shape: true}]);
  // Variant Bare builds second with H1 unfitted: STEP wants neither text nor /models warning, only shape for the height rule.
  const bareKey = jobKey([{variant: vBare, quantity: 1}], second.id);
  for (const [label, set, expected] of [
    ["nested unfitted STEP", "Mechanical", {shape: true}],
    ["nested unfitted KiCad", "KiCad", {shape: true}],
    ["nested unfitted bare STEP", "Bare STEP", {shape: true}]
  ]) {
    const opts = {build: [{variant: vBare, quantity: 1}], jobs: {[bareKey]: set}};
    assert.deepEqual(X.models(top, kids, opts), [{child: twoChild, ...ref, ...expected}], label);
    assert.equal(X.gate(top, kids, opts).some(r => r.id.endsWith("/models")), false, label + " has no /models warning");
  }
  // Variant Full fits H1 on second; KiCad and bare STEP still ask only for shape and never warn on /models, while Mechanical asks for both text and shape.
  const fullKey = jobKey([{variant: vFull, quantity: 1}], second.id);
  for (const [label, set, expected, warns] of [
    ["nested fitted Mechanical", "Mechanical", {text: true, shape: true}, true],
    ["nested fitted KiCad", "KiCad", {shape: true}, false],
    ["nested fitted bare STEP", "Bare STEP", {shape: true}, false]
  ]) {
    const opts = {build: [{variant: vFull, quantity: 1}], jobs: {[fullKey]: set}};
    assert.deepEqual(X.models(top, kids, opts), [{child: twoChild, ...ref, ...expected}], label);
    assert.equal(X.gate(top, kids, opts).some(r => r.id.endsWith("/models")), warns, label);
  }
  // Building Bare + Full together merges both populations into one job and deduplicates the model with both text and shape.
  const mixedOpts = {build: [{variant: vBare, quantity: 2}, {variant: vFull, quantity: 1}], jobs: {[fullKey]: "Mechanical"}};
  assert.deepEqual(X.models(top, kids, mixedOpts), [{child: twoChild, ...ref, text: true, shape: true}]);
}
// ---- carried overrides check every contributing module revision in the actual built variants, never Base alone
{
  const V = globalThis.WaffleVariants, A = globalThis.Waffle;
  const partDef = D.component("Spring", ["1"]);
  const bA = D.project("BA", [D.placed(partDef, "X1", 5, 5, {1: "SIG"})], [partDef]);
  const bB = D.project("BB", [D.placed(partDef, "X1", 5, 5, {1: "SIG"})], [partDef]);
  S.edit(bA, {op: "publish", name: "Edge", pcb: boardOf(bA).id, contacts: [{name: "P1", ownerId: boardOf(bA).items[0].id, terminal: "1", role: "power", required: true}]});
  S.edit(bB, {op: "publish", name: "Edge", pcb: boardOf(bB).id, contacts: [{name: "P1", ownerId: boardOf(bB).items[0].id, terminal: "1", role: "signal", required: true}]});
  const rBA = D.release(bA, "A"), rBB = D.release(bB, "A");
  const fA = D.faceOf(bA, "Edge"), fB = D.faceOf(bB, "Edge");

  // ModK: Rev A has role-mismatch WITH recorded override; Rev B has role-mismatch WITHOUT override; Rev C has role-mismatch WITH its own override.
  const modK = A.project("ModK"), mkOwners = [bA, bB];
  const k1 = N.install(modK, mkOwners, "Left", bA, rBA), k2 = N.install(modK, mkOwners, "Right", bB, rBB);
  S.edit(modK, {op: "connect", name: "Join", from: [k1, fA.id], to: [k2, fB.id], pins: [{from: fA.contacts[0].id, to: fB.contacts[0].id}]}, load(modK, mkOwners));
  const mkKids = load(modK, mkOwners), mkFail = X.gate(modK, mkKids, {build: 1}).find(r => r.kind === "role-mismatch");
  assert.ok(mkFail);
  const mkOutA = X.release(modK, mkKids, {build: 1, date: DATE, freeze: {letter: "A"}, overrides: [{check: mkFail.id, reason: "Rev A override reason"}]});
  X.apply(modK, mkOutA.edit);
  const revKA = {id: modK.revisions[0].id, root: modK.revisions[0].root, letter: "A"};
  // Rev B: frozen directly without waivers (removing Rev A's design waiver before freezing).
  R.newFrom(modK, revKA.id, {letter: "B"});
  delete modK.waivers;
  const revKB = D.release(modK, "B");
  // Rev C: released with its own recorded override reason.
  R.newFrom(modK, revKB.id, {letter: "C"});
  const mkOutC = X.release(modK, mkKids, {build: 1, date: DATE, freeze: {letter: "C"}, overrides: [{check: mkFail.id, reason: "Rev C override reason"}]});
  X.apply(modK, mkOutC.edit);
  const revKC = {id: modK.revisions[2].id, root: modK.revisions[2].root, letter: "C"};

  // Case 1 (bypass blocked): Base uses Rev A (override), variant Prod uses Rev B (no override) -> gate must NOT carry Rev A's override onto Rev B.
  const top1 = A.project("TopK1"), allK = [bA, bB, modK];
  const m1 = N.install(top1, allK, "M1", modK, revKA, {product: true});
  const vProd = V.create(top1, {name: "Prod"}).id;
  N.choose(top1, allK, m1, vProd, {revision: revKB});
  const g1 = X.gate(top1, load(top1, allK), {build: [{variant: vProd, quantity: 1}]}).find(r => r.kind === "role-mismatch");
  assert.equal(g1.carried, undefined, "Rev A override must not leak onto unapproved Rev B");
  assert.throws(() => X.release(top1, load(top1, allK), {build: [{variant: vProd, quantity: 1}], date: DATE}), /Not released/);

  // Case 2 (valid override preserved & attributed to built revision): Base leaves out M1 (or uses clean Rev), variant UseC uses Rev C (override).
  const top2 = A.project("TopK2");
  const m2 = N.install(top2, allK, "M1", modK, revKA, {product: true});
  N.install(top2, allK, "BaseCard", bA, rBA);
  const vUseC = V.create(top2, {name: "UseC"}).id;
  N.choose(top2, allK, m2, null, {installed: false});
  N.choose(top2, allK, m2, vUseC, {installed: true, revision: revKC});
  const g2 = X.gate(top2, load(top2, allK), {build: [{variant: vUseC, quantity: 1}]}).find(r => r.kind === "role-mismatch");
  assert.deepEqual(g2.carried, {reason: "Rev C override reason", from: "ModK Rev C"});
  // And when Base has Rev A (override A) and variant UseC has Rev C (override C), building UseC attributes Rev C's reason.
  N.choose(top2, allK, m2, null, {installed: true});
  const g2b = X.gate(top2, load(top2, allK), {build: [{variant: vUseC, quantity: 1}]}).find(r => r.kind === "role-mismatch");
  assert.deepEqual(g2b.carried, {reason: "Rev C override reason", from: "ModK Rev C"});

  // Case 3 (mixed revisions in one variant): Mod 1 (Rev A, override) + Mod 2 (Rev B, no override) -> must NOT carry override.
  const top3 = A.project("TopK3");
  N.install(top3, allK, "M1", modK, revKA, {product: true});
  N.install(top3, allK, "M2", modK, revKB, {product: true});
  const g3 = X.gate(top3, load(top3, allK), {build: 1}).find(r => r.kind === "role-mismatch");
  assert.equal(g3.carried, undefined, "mixed Rev A (override) and Rev B (no override) in one variant must stay blocked");

  // Case 4 (unbuilt variant with unpinned working child blocks release/freeze per nested.md §6 rule 1).
  const extra = D.project("Extra", [D.placed(partDef, "X1", 5, 5, {1: "SIG"})], [partDef]); // never released
  const subUnpin = A.project("SubUnpin"), uOwners = [bA, extra];
  N.install(subUnpin, uOwners, "Card", bA, rBA);
  const ex = N.install(subUnpin, uOwners, "Extra", extra, "working");
  const vWith = V.create(subUnpin, {name: "WithExtra"}).id;
  N.choose(subUnpin, uOwners, ex, null, {installed: false});
  N.choose(subUnpin, uOwners, ex, vWith, {installed: true});
  const uGate = X.gate(subUnpin, load(subUnpin, uOwners), {build: [{variant: null, quantity: 1}]});
  const uRow = uGate.find(r => r.kind === "child-unreleased");
  assert.ok(uRow && uRow.status === "fail" && uRow.overridable === false, "unbuilt variant's working child must block release");
  assert.deepEqual(uRow.variants, ["WithExtra"]);
  assert.throws(() => X.release(subUnpin, load(subUnpin, uOwners), {build: [{variant: null, quantity: 1}], date: DATE, freeze: {letter: "A"}}), /Not released/);

  // Case 5 (designHash after takes): releasing a product with a working child taken up to Rev A hashes now.product, not pre-take product.
  const takeProd = A.project("TakeProd");
  N.install(takeProd, [bA], "Card", bA, "working");
  const tKids = load(takeProd, [bA]), beforeHash = L.designHash(takeProd), pinnedHash = L.designHash(X.taken(takeProd, tKids).product);
  const tOut = X.release(takeProd, tKids, {build: 1, date: DATE, overrides: accept(takeProd, tKids, {build: 1})});
  assert.notEqual(tOut.record.designHash, beforeHash, "record.designHash must reflect pinned now.product, not pre-take working product");
  if (!tOut.edit.waivers) assert.equal(tOut.record.designHash, pinnedHash);
  X.apply(takeProd, tOut.edit);
  assert.equal(tOut.record.designHash, L.designHash(takeProd), "record.designHash matches the applied pinned design");

  // Case 6 (always-uninstalled working/unread/obsolete child matches ladder() in gate() and release(), and never lets an unpinned revision freeze).
  const extraUnused = D.project("ExtraUnrel", [D.placed(partDef, "X1", 5, 5, {1: "SIG"})], [partDef]); // never released
  const subUnused = A.project("SubUnusedWorking"), suOwners = [bA, extraUnused];
  N.install(subUnused, suOwners, "Card", bA, rBA);
  const suEx = N.install(subUnused, suOwners, "ExtraUnrel", extraUnused, "working");
  N.choose(subUnused, suOwners, suEx, null, {installed: false});
  const suKids = load(subUnused, suOwners);
  const suLad = T.ladder(subUnused, suKids);
  assert.deepEqual([suLad.ready, suLad.steps.map(s => [s.name, s.state])], [false, [["ExtraUnrel", "never"]]]);
  const suGate = X.gate(subUnused, suKids, {build: 1});
  const suUnrel = suGate.find(r => r.kind === "child-unreleased");
  assert.ok(suUnrel && suUnrel.status === "fail" && suUnrel.overridable === false && suUnrel.variants === undefined, "always-uninstalled working child must block gate");
  assert.throws(() => X.release(subUnused, suKids, {build: 1, date: DATE, freeze: {letter: "A"}}), /Not released/);

  // Unread always-uninstalled child blocks gate as child-unavailable and marks incomplete.
  const suMissingKids = new Map([...suKids].filter(([, c]) => c.owner !== extraUnused));
  const suMissRow = X.gate(subUnused, suMissingKids, {build: 1}).find(r => r.kind === "child-unavailable");
  assert.ok(suMissRow && suMissRow.status === "fail" && suMissRow.overridable === false && suMissRow.incomplete === true);
  assert.throws(() => X.release(subUnused, suMissingKids, {build: 1, date: DATE, freeze: {letter: "A"}}), /Not released/);

  // Pre-existing frozen sub-product with an always-uninstalled working child is blocked as unpinned in a parent's gate & release.
  const badSub = copy(subUnused);
  const badRev = D.release(badSub, "A");
  const topBad = A.project("TopBad");
  N.install(topBad, [badSub, bA, extraUnused], "Sub", badSub, badRev, {product: true});
  const badKids = load(topBad, [badSub, bA, extraUnused]);
  assert.deepEqual(T.ladder(topBad, badKids).steps.map(s => [s.name, s.state, s.after]), [["SubUnusedWorking", "unpinned", ["ExtraUnrel"]]]);
  const badRow = X.gate(topBad, badKids, {build: 1}).find(r => r.kind === "child-unavailable");
  assert.ok(badRow && badRow.status === "fail" && badRow.overridable === false && badRow.incomplete === true);
  assert.throws(() => X.release(topBad, badKids, {build: 1, date: DATE, freeze: {letter: "A"}}), /Not released/);

  // Once ExtraUnrel is released (matching working), taken() pins it, freeze succeeds, and a parent sees ready: true (not unpinned).
  const rExtra = D.release(extraUnused, "A");
  const suReadyKids = load(subUnused, suOwners);
  assert.equal(T.ladder(subUnused, suReadyKids).ready, true);
  const suRel = X.release(subUnused, suReadyKids, {build: 1, date: DATE, freeze: {letter: "A"}, overrides: accept(subUnused, suReadyKids, {build: 1})});
  X.apply(subUnused, suRel.edit);
  const topGood = A.project("TopGood");
  N.install(topGood, [subUnused, bA, extraUnused], "Sub", subUnused, {id: subUnused.revisions[0].id, root: subUnused.revisions[0].root, letter: "A"}, {product: true});
  const goodLad = T.ladder(topGood, load(topGood, [subUnused, bA, extraUnused]));
  assert.deepEqual([goodLad.ready, goodLad.steps], [true, []]);

  // Always-uninstalled child on an obsolete revision produces an overridable child-obsolete check.
  Store.setStatus(extraUnused, rExtra.id, "obsolete");
  const subObs = A.project("SubObs");
  N.install(subObs, [bA, extraUnused], "Card", bA, rBA);
  const obsEx = N.install(subObs, [bA, extraUnused], "ExtraUnrel", extraUnused, rExtra);
  N.choose(subObs, [bA, extraUnused], obsEx, null, {installed: false});
  const obsKids = load(subObs, [bA, extraUnused]);
  const obsRow = X.gate(subObs, obsKids, {build: 1}).find(r => r.kind === "child-obsolete");
  assert.ok(obsRow && obsRow.status === "fail" && obsRow.overridable === true);
  assert.throws(() => X.release(subObs, obsKids, {build: 1, date: DATE}), /Not released/);
  assert.ok(X.release(subObs, obsKids, {build: 1, date: DATE, overrides: accept(subObs, obsKids, {build: 1})}).ok);
}
console.log("assembly-nested-release: ok");
