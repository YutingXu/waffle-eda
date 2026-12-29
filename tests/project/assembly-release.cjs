"use strict";
// What a product assembly is built from and its release (app/packages/assemblies/assembly-release.js): quantities, PCB
// jobs, tables, the gate, the files with their record, and the order in which a host puts them away.
require("../support/utc.cjs");   // package names carry the local date of a fixed instant
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs"), {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["stackup-materials", "impedance", "viastack", "ipc2581", "panel", "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "part-models", "kicad-export", "assembly-cable-route", "assembly-fit", "assembly-cable-sheet", "assembly-build", "assembly-release"]) require(appFile(name + ".js"));
const S = globalThis.WaffleAssembly, X = globalThis.WaffleAssemblyRelease, R = globalThis.WaffleRevisions, V = globalThis.WaffleVariants, A = globalThis.Waffle, B = globalThis.WaffleBOM,
  L = globalThis.WaffleRelease, J = globalThis.WaffleOutputJobs, uuid = globalThis.WaffleUUID.next;
const {boardOf, idOf, load} = D, DATE = "2026-12-26T12:00:00Z";
const copy = v => JSON.parse(JSON.stringify(v)), text = data => typeof data === "string" ? data : new TextDecoder().decode(data);
const edited = (d, ...ops) => { const p = copy(d.product); for (const op of ops) S.edit(p, op, load(p, d.owners)); return p; };
const sourceOf = (p, name) => idOf(p, "source", name);
// The key of the order for a board of a project, and the row of the gate about one kind of finding.
const jobOf = p => p.id + "/" + boardOf(p).id, kindOf = (rows, kind) => rows.find(r => r.kind === kind);
const install = (p, child, name, revision, variant = null, pcb = boardOf(child).id) => { S.edit(p, {op: "add_board", name, project: D.about(child), pcb, revision, variant}); return idOf(p, "instance", name); };
// The children of a product after an edit.
const kids = (d, p) => load(p, d.owners);
const refused = (p, children, options, why) => { let error; try { X.release(p, children, {build: 1, date: DATE, ...options}); } catch (e) { error = e; } assert.match(error?.message ?? "released", why); return error; };
// Reasons for every check that fails and may be passed.
const reasons = (p, children, options = {}) => X.gate(p, children, {build: 1, ...options}).filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Accepted for the prototype."}));
// What the product of a record holds, for its first variant.
const heldBy = ({build: {things, variants}}) => things[variants[0].thing].holds.map(([id, name, at]) => ({id, name, thing: things[at]}));
const byName = (list, name) => list.find(x => x.name === name);

const demo = D.build(), card = sourceOf(demo.product, "Card"), host = sourceOf(demo.product, "Host"), cardKey = D.keyOf(demo.product, card), hostJob = jobOf(demo.host), cardJob = jobOf(demo.card);
const untouched = JSON.stringify([demo.product, demo.host, demo.card]);

// ---- five products: the parts, the boards and two PCB jobs, in any order of the rows
const shape = (p, children = demo.children, build = 5) => {
  const q = X.quantities(p, children, build), plan = X.plan(p, children, build);
  return {complete: [q.complete, plan.complete], parts: Object.fromEntries(q.parts.map(l => [l.comment, [l.each, l.quantity]])), boards: q.boards.map(b => [b.name, b.variant?.name ?? null, b.each, b.quantity]), leads: q.harness.map(h => h.quantity),
    jobs: plan.jobs.map(j => [j.folder, j.quantity, j.variants.map(v => [v.name, v.quantity])])};
};
{
  const five = shape(demo.product);
  assert.deepEqual(five, {complete: [true, true], parts: {"1k": [4, 20], Spring: [12, 60]}, boards: [["Host", null, 1, 5], ["Card", null, 4, 20]], leads: [5, 5, 5, 5],
    jobs: [["Host-A", 5, [["Base design", 5]]], ["Card-A", 20, [["Base design", 20]]]]});
  const keys = Object.keys(demo.product), all = X.quantities(demo.product, demo.children, 5), plan = X.plan(demo.product, demo.children, 5);
  for (const order of [[...keys].reverse(), [...keys.slice(4), ...keys.slice(0, 4)]]) {
    const p = Object.fromEntries(order.map(k => [k, demo.product[k]]));
    assert.deepEqual([X.quantities(p, demo.children, 5), X.plan(p, demo.children, 5)], [all, plan]);
  }
  const spring = all.parts.find(l => l.comment === "Spring");
  assert.deepEqual(spring.uses, [{instance: demo.instances.host, refs: Array.from({length: 12}, (_, k) => "X" + (k + 1))}]);
  assert.deepEqual(all.parts[0].uses.map(u => u.mate), demo.mates);
  assert.deepEqual(plan.jobs[1].facts, {layers: 2, size: [20, 40], thickness: null, finish: null}, "a board without a stored stack-up claims no thickness");
  for (const build of [0, -1, 1.5, "5", undefined]) assert.throws(() => X.quantities(demo.product, demo.children, build), /how many products/);
  // A decoded revision serves every later read of the same children, the parts too.
  const once = new Map([...demo.children].map(([id, {owner}]) => [id, {owner: copy(owner)}]));
  S.select(demo.product, once);
  for (const {owner} of once.values()) owner.revisionStore = {};
  assert.deepEqual(shape(demo.product, once), five);

  // The population without one spring needs no other bare board: two assembly packages in one job.
  const mixed = edited(demo), second = install(mixed, demo.host, "Spare host", demo.revisions.host, demo.noId);
  const two = shape(mixed);
  assert.deepEqual([two.parts.Spring, two.boards.slice(0, 2), two.jobs[0]], [[23, 115], [["Host", null, 1, 5], ["Host", "No ID", 1, 5]], ["Host-A", 10, [["Base design", 5], ["No ID", 5]]]]);
  assert.deepEqual(X.plan(mixed, demo.children, 5).jobs[0].variants[1].instances, [second]);

  // A harness part that is also on a board is one line.
  const same = edited(demo, {op: "set", id: demo.mates[0], values: {harness: {name: "Lead", parts: [{...demo.product["assembly." + demo.mates[0]].harness.parts[0], comment: " Spring ", footprint: "Spring", mpn: "", manufacturer: undefined, quantity: 2}]}}});
  assert.deepEqual(shape(same).parts, {"1k": [3, 15], Spring: [14, 70]});
}

// ---- a variant with another part needs a bare board of its own
{
  const d = D.build(), other = D.component("Long spring", ["1"]);
  R.newFrom(d.host, d.revisions.host.id, {});
  d.host.library.push(other);
  V.create(d.host, {name: "Long"});
  V.setParts(d.host, V.find(d.host, "Long").id, [V.keyOf(boardOf(d.host).items[0])], {alternate: {def: other.id}});
  const revision = D.release(d.host, "B"), p = edited(d, {op: "update_revision", source: sourceOf(d.product, "Host"), revision});
  const long = V.find(d.host, "Long").id;
  install(p, d.host, "Second", revision, long);
  const {jobs} = X.plan(p, kids(d, p), 2);
  assert.deepEqual(jobs.map(j => [j.folder, j.fabrication, j.quantity]), [["Host-B", null, 2], ["Host-B-2", long, 2], ["Card-A", null, 8]]);
  assert.equal(new Set(jobs.map(j => j.key)).size, 3);
  // Each job has the reasons of its own checks, and its own bare board.
  const {files, record} = X.release(p, kids(d, p), {build: 2, date: DATE, overrides: reasons(p, kids(d, p))}), inner = at => JSON.parse(text(L.storedEntries(files.find(f => f.name.includes("/" + at + "/")).data).find(e => e.name.endsWith("/release.json")).data));
  assert.deepEqual([inner("Host-B").overrides.map(o => o.check), inner("Host-B-2").overrides.map(o => o.check), inner("Card-A").overrides], [["drc"], ["drc"], []]);
  assert.deepEqual(record.packages.map(k => k.variant), ["Host Rev B / Base", "Host Rev B / Long", "Card Rev A / Base", "Product"]);
}

// ---- stack-up facts, a second board of one child, and one board that two rows name
{
  const two = D.project("Pair", [D.land("1", 5, 5, "A")]), first = boardOf(two), second = {...copy(first), id: uuid(), name: "Small", outline: [[0, 0], [12.5, 0], [12.5, 8], [0, 8]], items: [D.land("1", 5, 5, "B")]};
  const stack = globalThis.WaffleStackup.get(first, new Map());
  first.stackup = {...stack, layers: [{type: "Surface Finish", name: "Top finish", material: "ENIG", thickness: .0001}, ...stack.layers]};
  two.documents.push(second);
  const only = D.component("Small part", ["1"]), both = D.component("Large part", ["1"]);
  two.library.push(only, both);
  second.items.push(D.placed(only, "S1", 3, 3, {}));
  first.items.push(D.placed(both, "L1", 9, 9, {}));
  J.save(two, {name: "Any board", outputs: [{kind: "gerber"}]});
  const revision = D.release(two, "A"), p = A.project("Both");
  install(p, two, "Large", revision); install(p, two, "Small", revision, null, second.id);
  const small = A.project("Small only");
  install(small, two, "Small", revision, null, second.id);
  assert.deepEqual(X.quantities(small, load(small, [two]), 3).parts.map(l => [l.comment, l.quantity]), [["Small part", 3]], "the parts of the installed board only");
  const {jobs} = X.plan(p, load(p, [two]), 3), {jobs: again} = X.plan(p, load(p, [two]), 3);
  assert.deepEqual(jobs, again);
  assert.deepEqual(jobs.map(j => j.jobSet), ["Any board", "Any board"], "a set that names no board is for each of them");
  assert.deepEqual(jobs.map(j => [j.pcb, j.quantity, j.facts.size]), [[first.id, 3, [100, 40]], [second.id, 3, [12.5, 8]]]);
  assert.ok(jobs[0].facts.thickness.length === 1 && Math.abs(jobs[0].facts.thickness[0] - 1.6) < .01, JSON.stringify(jobs[0].facts));
  assert.equal(jobs[0].facts.finish, "ENIG");
  assert.equal(jobs[1].facts.thickness, null);
  // "Only this bay" and back: two rows with one revision are one order.
  const q = copy(p), row = {...q["assembly." + sourceOf(q, "Pair")]}, extra = uuid();
  q["assembly." + extra] = {...row, name: "Twin"};
  q["assembly." + uuid()] = {...q["assembly." + idOf(q, "instance", "Large")], name: "Twin 1", source: extra};
  assert.deepEqual(X.plan(q, load(q, [two]), 3).jobs.map(j => j.quantity), [6, 3]);
}

// ---- the STEP files that a child only refers to: listed for the host when a file of the release holds them, and named while they are not read
{
  const post = D.component("Post", ["1"]), ref = {sha256: "a".repeat(64), byteLength: 9}, PM = globalThis.WafflePartModels;
  post.footprint.model3d = {file: "post.step", model: {mediaType: "model/step", ...ref}, offset: [0, 0, 0], rotation: [0, 0, 0]};
  const tall = D.project("Tall", [D.placed(post, "H1", 5, 5, {})], [post]), p = A.project("Holder");
  J.save(tall, {name: "Mechanical", outputs: [{kind: "step"}]});
  J.save(tall, {name: "Tables", outputs: [{kind: "bom"}]});
  install(p, tall, "Tall", D.release(tall, "A"));
  const children = load(p, [tall]), [key] = X.plan(p, children, 1).jobs.map(j => j.key), ask = set => ({build: 1, date: DATE, jobs: {[key]: set}, overrides: reasons(p, children, {jobs: {[key]: set}})});
  assert.deepEqual(X.models(p, children, ask("Tables")), []);
  assert.deepEqual(X.models(p, children, ask("Mechanical")), [{child: D.keyOf(p, sourceOf(p, "Tall")), ...ref, text: true}]);
  // The checks say it before the release and in its record, and neither is complete then.
  const lost = set => {
    const row = X.gate(p, children, ask(set)).find(r => r.id === key + "/models"), {notes, complete, record} = X.release(p, children, ask(set)), said = notes.filter(n => n.includes("could not be read"));
    assert.deepEqual([row?.status, row?.incomplete, complete, record.gates.find(g => g.id === key + "/models")?.summary], said.length ? ["warn", true, false, row.summary] : [undefined, undefined, true, undefined]);
    return said;
  };
  assert.deepEqual(lost("Tables"), []);
  assert.deepEqual(lost("Mechanical"), ["Tall-A: 1 3D model could not be read: post.step. The files show a body drawn from the footprint instead, or none."]);
  PM.keep([{key: ref.sha256 + "/" + ref.byteLength, bytes: new TextEncoder().encode("not STEP.")}]);
  assert.deepEqual(lost("Mechanical"), []);
  PM.clear();
  // Only the models of what is ordered count: not those of another board, of a part that is not fitted, or of an alternate in a
  // population that is not built.
  const plain = D.component("Plain", ["1"]), two = D.project("Two", [D.placed(plain, "H2", 5, 5, {})], [plain, post]), first = boardOf(two), second = {...copy(first), id: uuid(), name: "Second", items: [D.placed(post, "H1", 5, 5, {})]};
  two.documents.push(second);
  const variant = (name, board, entry) => { const {id} = V.create(two, {name}); V.setParts(two, id, [V.keyOf(board.items[0])], entry); return id; };
  const tallOne = variant("Tall", first, {alternate: {def: post.id}}), low = variant("Low", second, {alternate: {def: plain.id}}), bare = variant("Bare", second, {fitted: false});
  const both = globalThis.WafflePanel.create(two, {name: "Both", board: first.id, rows: 1, cols: 2, cells: {"0,1": {board: second.id}}});
  two.documents.push(both);
  J.save(two, {name: "Mechanical", outputs: [{kind: "step"}]});
  J.save(two, {name: "Array", panel: both.id, outputs: [{kind: "step"}]});
  J.save(two, {name: "KiCad", outputs: [{kind: "kicad"}]});
  J.save(two, {name: "Bare STEP", outputs: [{kind: "step", options: {components: false}}]});
  const revision = D.release(two, "A");
  for (const [label, {id: pcb}, populations, set, asked] of [["another board", first, [null], "Mechanical", 0], ["its board", second, [null], "Mechanical", 1], ["an alternate", first, [tallOne], "Mechanical", 1],
    ["replaced", second, [low], "Mechanical", 0], ["not fitted", second, [bare], "Mechanical", 0], ["fitted on one of two", second, [bare, null], "Mechanical", 1], ["its panel", first, [null], "Array", 1],
    ["KiCad only", second, [null], "KiCad", 0], ["STEP without components", second, [null], "Bare STEP", 0]]) {
    const q = A.project("Holder of two");
    populations.forEach((v, i) => install(q, two, "Two " + i, revision, v, pcb));
    const kids = load(q, [two]), jobs = Object.fromEntries(X.plan(q, kids, 1).jobs.map(j => [j.key, set])), options = {build: 1, date: DATE, jobs};
    const rows = X.gate(q, kids, options).filter(r => r.id.endsWith("/models"));
    assert.deepEqual([X.models(q, kids, options).length, rows.length, X.release(q, kids, {...options, overrides: reasons(q, kids, {jobs})}).complete], [asked, asked, !asked], label);
  }
  // When a board's rules measure bodies, models() asks for shapes on every board the job checks, including unfitted parts on another board of its panel.
  R.newFrom(two, revision.id, {});
  const rules = globalThis.WaffleRules.create();
  rules.list.push({id: "h", type: "componentHeight", name: "Low", comment: "", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), min: 0, preferred: 5, max: 5});
  globalThis.WaffleProjectRules.store(two, second, rules);
  const measured = D.release(two, "B");
  for (const [label, {id: pcb}, population, set, expected] of [
    ["unfitted on panel board", first, bare, "Array", {shape: true}],
    ["fitted with STEP", second, null, "Mechanical", {text: true, shape: true}],
    ["fitted with KiCad", second, null, "KiCad", {shape: true}]
  ]) {
    const q = A.project("Measured");
    install(q, two, "Two", measured, population, pcb);
    const kids = load(q, [two]), [jobKey] = X.plan(q, kids, 1).jobs.map(j => j.key);
    assert.deepEqual(X.models(q, kids, {build: 1, jobs: {[jobKey]: set}}), [{child: D.keyOf(q, sourceOf(q, "Two")), ...ref, ...expected}], label);
  }
}

// ---- the thickness of a flexible board is that of each of its stacks
{
  require(appFile("rigid-flex.js"));
  const T = globalThis.WaffleStackup, p = D.project("Flex", [D.land("1", 5, 5, "A")]), board = boardOf(p), stack = T.preset(4), q = A.project("Folded");
  delete stack.derived;
  board.stackup = {...stack, substacks: [{id: "flex", name: "Flex", flex: true, layers: T.flexLayers(["Top", "Bottom"], stack.layers.filter(T.isCopper))}],
    regions: [{id: "r1", name: "Rigid", stack: "main", points: [[0, 0], [50, 0], [50, 40], [0, 40]]}, {id: "r2", name: "Tail", stack: "flex", points: [[50, 0], [100, 0], [100, 40], [50, 40]]}]};
  install(q, p, "Flex", D.release(p, "A"));
  const [{facts}] = X.plan(q, load(q, [p]), 1).jobs;
  assert.ok(facts.thickness.length === 2 && facts.thickness[0] > 1 && facts.thickness[1] < .5, JSON.stringify(facts));
}

// ---- two folders at their saved designs are two orders, although nothing tells their boards apart
{
  const p = A.project("Two copies"), path = k => ({...D.about(demo.card), path: k + "/Card.waffle"});
  for (const k of ["a", "b"]) S.edit(p, {op: "add_board", name: k, project: path(k), pcb: boardOf(demo.card).id, revision: "working", variant: null});
  assert.deepEqual(X.plan(p, load(p, [demo.card]), 2).jobs.map(j => [j.folder, j.quantity]), [["Card-A", 4]], "both are what Rev A is");
  const card = structuredClone(demo.card);
  delete card.revision;
  boardOf(card).notes.push({id: "n", x: 1, y: 1, text: "Changed"});
  assert.deepEqual(X.plan(p, load(p, [card]), 2).jobs.map(j => [j.folder, j.quantity]), [["Card-working", 2], ["Card-working-2", 2]]);
}

// ---- schematic parts on no board are told, not counted
{
  const def = D.component("Resistor", ["1"]), part = (ref, x) => ({...D.placed(def, ref, x, 5, {}), link: uuid()}), [r1, r2, r3] = [part("R1", 5), part("R2", 9), part("R3", 13)];
  const p = D.project("Split", [r1], [def]), first = boardOf(p), second = {...copy(first), id: uuid(), name: "Second", items: [r2]};
  p.documents.push(second);
  p.documents.find(d => d.kind === "schematic").items.push(...[r1, r2, r3].map(i => ({...copy(i), id: uuid()})));
  const revision = D.release(p, "A"), q = A.project("Uses both");
  install(q, p, "One", revision); install(q, p, "Two", revision, null, second.id); install(q, p, "Three", revision, null, second.id);
  const out = X.quantities(q, load(q, [p]), 2);
  assert.deepEqual([out.parts.map(l => l.quantity), out.parts[0].uses.flatMap(u => u.refs).sort()], [[6], ["R1", "R2", "R2"]]);
  assert.deepEqual(out.unplaced.map(u => u.refs), [["R3"]], "once for the project");
  const said = X.gate(q, load(q, [p]), {build: 2}).find(r => r.id === "unplaced-parts");
  assert.deepEqual([said.status, said.summary], ["warn", "Split Rev A: R3. In the schematic but on no board, and not included."]);
  assert.deepEqual([out.complete, out.unlisted], [true, []]);
}

// ---- parts on a board that its schematic does not have are told, and the quantities are not complete. One that is no part to buy is not missed.
{
  const def = D.component("Resistor", ["1"]), r1 = {...D.placed(def, "R1", 5, 5, {}), link: uuid()}, bare = {...D.placed(def, "H1", 40, 5, {}), componentKind: "Mechanical"};
  const p = D.project("Pack", [r1, D.placed(def, "BT1", 25, 5, {}), bare], [def]), q = A.project("Kit");
  p.documents.find(d => d.kind === "schematic").items.push({...copy(r1), id: uuid()});
  install(q, p, "One", D.release(p, "A"));
  const children = load(q, [p]), out = X.quantities(q, children, 5), said = X.gate(q, children, {build: 5}).find(r => r.id === "unlisted-parts"), summary = "Pack Rev A: BT1. On the board but not in its schematic, and not included.";
  assert.deepEqual([out.complete, out.parts.map(l => l.quantity), out.unlisted.map(u => u.refs), out.unplaced], [false, [5], [["BT1"]], []]);
  assert.deepEqual([said.status, said.summary, said.incomplete], ["warn", summary, true]);
  assert.deepEqual(X.tables(q, children, {build: 5, date: DATE}).quantities.rows[0], ["Incomplete: " + summary]);
  assert.equal(X.release(q, children, {build: 5, date: DATE, overrides: reasons(q, children)}).complete, false);
}

// ---- a product is released with its assembly, from every door
{
  const p = copy(demo.product), row = L.preflight(p, "Generic fab + assembly", {reportOnly: true}).checks.find(c => c.id === "assembly"), asked = {letter: "A", overrides: [{check: "assembly", reason: "Only its own board."}]};
  assert.deepEqual([row.status, row.summary, row.overridable], ["fail", "Not checked. Release this product with its assembly.", true], "a reason counts for the board that the project has itself");
  assert.throws(() => R.headless("release_revision", copy(p), {letter: "A"}), /Release this product with its assembly.*release_assembly with freeze/);
  const {outputs} = R.headless("release_revision", copy(p), asked);
  assert.deepEqual([outputs.tool, outputs.args.build, outputs.args.dry_run], ["release_assembly", 1, true]);
  p.documents = p.documents.filter(d => d.kind !== "pcb");
  assert.throws(() => R.headless("release_revision", p, asked), /release_assembly/, "without a board of its own no reason counts");
  assert.ok(!L.preflight(demo.card, "Generic fab + assembly", {reportOnly: true}).checks.some(c => c.id === "assembly"), "a board of its own has no such check");
}

// ---- the letter is the one the child gives the revision, not what the product's row kept
{
  const p = edited(demo);
  for (const letter of ["Z", undefined]) {
    p["assembly." + card].revision = {...p["assembly." + card].revision, letter};
    const {files, record} = X.release(p, demo.children, {build: 1, date: DATE, overrides: reasons(p, demo.children)}), release = JSON.parse(text(L.storedEntries(files.find(f => f.name.includes("/Card-A/")).data).find(e => e.name.endsWith("/release.json")).data));
    assert.deepEqual([release.revision, record.packages[1].variant, (({letter, root}) => ({letter, root}))(heldBy(record)[1].thing), S.report(p, demo.children).sources[1].letter], ["A", "Card Rev A / Base", {letter: "A", root: demo.revisions.card.root}, "A"]);
    assert.match(text(files.at(-2).data), /^Board,Card Rev A,/m);
  }
  p["assembly." + card].revision.letter = {};
  assert.deepEqual(S.read(p).problems.map(x => x.reason), ["damaged"]);
}

// ---- a connector has the name its board's own revision gives it
{
  const d = D.build(), edge = D.faceOf(d.card, "Edge");
  R.newFrom(d.card, d.revisions.card.id, {});
  D.publish(d.card, "Rim", edge.contacts, {id: edge.id});
  const p = edited(d, {op: "update_revision", source: sourceOf(d.product, "Card"), revision: D.release(d.card, "B"), instances: [d.instances.cards[3]]});
  const csv = B.csv(X.tables(p, load(p, d.owners), {build: 1, date: DATE}).connections[0].table).split("\r\n").filter(l => /^Bay \d,Host,Bay \d,P1,/.test(l));
  assert.deepEqual(csv.map(l => l.split(",")[9]), ["Edge", "Edge", "Edge", "Rim"]);
}

// ---- parts of the product's own project, and a total that lacks a board
{
  const p = edited(demo), def = D.component("Screw", ["1"]);
  p.library.push(def);
  boardOf(p).items.push(D.placed(def, "H1", 1, 1, {}));
  assert.deepEqual([X.quantities(p, demo.children, 5).own, shape(p)], [1, shape(demo.product)]);
  assert.equal(X.gate(p, demo.children, {build: 5}).find(r => r.id === "own-parts").status, "warn");

  const half = new Map([...demo.children].filter(([id]) => id !== cardKey)), q = X.quantities(demo.product, half, 5), t = X.tables(demo.product, half, {build: 5, date: DATE});
  assert.deepEqual([q.complete, X.plan(demo.product, half, 5).complete, q.boards.length], [false, false, 1]);
  for (const table of [t.quantities, t.connections[0].table]) assert.match(B.csv(table).split("\r\n")[1], /^Incomplete: /, "every file says so");
  assert.match(B.csv(t.connections[0].table), /Not checked/);
  const broken = copy(demo.product);
  broken["assembly." + demo.mates[0]].pins = "text";
  assert.equal(X.quantities(broken, demo.children, 5).complete, false, "its harness may have parts");
}

// ---- the tables
{
  const {connections, quantities} = X.tables(demo.product, demo.children, {build: 5, date: DATE}), rows = B.csv(quantities).split("\r\n");
  assert.equal(rows[1], "Board,Host Rev A,,,,1,5,Host");
  assert.ok(rows.includes("Part,Spring,Spring,,,12,60,Host X1-X12"));
  assert.ok(rows.includes("Part,1k,0603,RC0603FR-071KL,Yageo,4,20,Bay 1; Bay 2; Bay 3; Bay 4"));
  assert.equal(B.csv(connections[0].table).split("\r\n")[3], "Bay 1,Host,Bay 1,P3,identification,X3.1,ID_1,1k,Left,Edge,P3,identification,,ID,Connected through a part,");
  const xlsx = B.xlsx(quantities);
  assert.deepEqual([...xlsx.subarray(0, 2)], [0x50, 0x4b]);
  assert.match(L.storedEntries(xlsx).map(e => text(e.data)).join(""), /Host X1-X12/);
}

// ---- the gate: one list, first the product, then each board's own checks
const gate = X.gate(demo.product, demo.children, {build: 5}), drc = hostJob + "/drc";
{
  const status = id => gate.find(r => r.id === id)?.status;
  assert.deepEqual([gate[0].id, status("connections"), status("fit"), status(drc), status(cardJob + "/drc")], ["connections", "pass", "skip", "fail", "pass"]);
  assert.equal(gate.find(r => r.id === drc).label, "Host Rev A: Design rules (DRC)");
  assert.equal(status(hostJob + "/git"), "skip");
  const fit = findings => X.gate(demo.product, demo.children, {build: 5, fit: {findings}}).filter(r => r.id === "fit" || r.kind?.startsWith("boards-")).map(r => [r.kind ?? r.id, r.status, r.overridable]);
  assert.deepEqual(fit([]), [["fit", "pass", true]]);
  assert.deepEqual(fit([{key: '["boards-collide","x"]', kind: "boards-collide", severity: "Error", overridable: true, text: "Left overlaps Host.", ends: []}, {key: '["boards-close","y"]', kind: "boards-close", severity: "Warning", overridable: true, text: "Close.", ends: []}]),
    [["boards-collide", "fail", true], ["boards-close", "warn", true]]);
  // Of boards that stand somewhere (assembly-fit.js): a collision stops the release; unplaced boards are not a finding.
  const {host: base, cards: [one]} = demo.instances, put = (instance, at) => ({op: "place", instance, pose: {datum: null, on: null, at, turn: [0, 0, 0]}});
  const rows = (p, children = demo.children) => X.gate(p, children, {build: 1, fit: globalThis.WaffleAssemblyFit.clearance(p, children)}).filter(r => r.id === "fit" || r.kind?.startsWith("boards-") || r.kind === "fit-unchecked").map(r => [r.kind ?? r.id, r.status, r.overridable]);
  assert.deepEqual(rows(demo.product), [["fit", "warn", true]]);
  assert.deepEqual(rows(edited(demo, put(base, [0, 0, 0]), put(one, [0, 0, 0.5]))), [["boards-collide", "fail", true], ["fit-unchecked", "warn", true]]);
  const alone = A.project("Alone");
  install(alone, demo.card, "Card", demo.revisions.card);
  assert.equal(X.gate(alone, load(alone, [demo.card]), {build: 1}).find(r => r.id === "connections").status, "skip", "nothing checked is not a pass");
  S.edit(alone, put(idOf(alone, "instance", "Card"), [0, 0, 0]));
  assert.deepEqual(rows(alone, load(alone, [demo.card])), [["fit", "pass", true]]);
  assert.ok(globalThis.WaffleAssemblyFindings.CHECKS.length >= 16);
}

// ---- refusals, and what a reason may pass
{
  const own = reasons(demo.product, demo.children);
  assert.deepEqual(own.map(o => o.check), [drc]);
  const error = refused(demo.product, demo.children, {}, /^Not released\. Fix or give a reason for Host Rev A: Design rules \(DRC\)\.$/);
  assert.ok(error.gates.some(r => r.id === drc), "with the list to show");
  refused(demo.product, demo.children, {overrides: [{check: drc, reason: "  "}]}, /give a reason/);
  refused(demo.product, demo.children, {overrides: [{check: "drc", reason: "Yes"}]}, /give a reason/);

  // An open contact stops before the boards are checked, and passes with a reason of its own.
  const open = edited(demo, {op: "set", id: demo.instances.host, values: {variant: demo.noId}}), told = [];
  assert.throws(() => X.release(open, demo.children, {build: 1, overrides: own}, e => told.push(e)), /give a reason for Open contacts/);
  assert.deepEqual(told, []);
  const {id, blocking_keys} = kindOf(X.gate(open, demo.children, {build: 1}), "contact-open"), passed = X.release(open, demo.children, {build: 1, date: DATE, overrides: [...own, {check: id, reason: "Bay 3 has no card."}]});
  assert.equal(id, "assembly.contact-open");
  assert.equal(blocking_keys.length, 1);
  assert.deepEqual([passed.ok, passed.record.overrides.map(o => o.check), passed.record.waivers.map(w => w.check)], [true, [drc], ["assembly.contact-open"]]);
  // The reason counts for what was found then, and for nothing that comes later.
  const more = copy(open);
  S.edit(more, {op: "set", id: demo.mates[2], values: {pins: more["assembly." + demo.mates[2]].pins.slice(1)}});
  refused(more, demo.children, {overrides: [...own, ...blocking_keys.map(check => ({check, reason: "Bay 3 has no card."}))]}, /give a reason for Open contacts/);
  assert.match(refused(more, demo.children, {overrides: own}, /./).message, /^Not released\. Fix or give a reason for Open contacts\.$/, "each kind is named once");
  assert.equal(passed.record.packages[0].variant, "Host Rev A / No ID");

  // These no reason can pass.
  const any = [...own, ...globalThis.WaffleAssemblyFindings.CHECKS.map(c => ({check: c.id, reason: "Please"}))], away = new Map([...demo.children].filter(([id]) => id !== cardKey)), every = (p, children) => [...any, ...X.gate(p, children, {build: 1}).map(r => ({check: r.id, reason: "Please"}))];
  refused(demo.product, away, {overrides: every(demo.product, away)}, /Card has not been read/);
  const damaged = copy(demo.product);
  damaged["assembly." + demo.mates[0]].from = null;
  refused(damaged, demo.children, {overrides: every(damaged, demo.children)}, /does not name two connectors/);
  // A working design that is not a released one. (One that is, is taken up: assembly-nested-release.cjs.)
  const d = D.build(), live = edited(d, {op: "update_revision", source: sourceOf(d.product, "Card"), revision: "working"});
  R.newFrom(d.card, d.revisions.card.id, {});
  boardOf(d.card).items[0].x += 1;
  refused(live, load(live, d.owners), {overrides: every(live, load(live, d.owners))}, /Card uses the working design, not a revision/);
  // An obsolete revision is frozen, so a reason can pass it.
  R.setStatus(d.card, d.revisions.card.id, "obsolete");
  refused(d.product, d.children, {overrides: [{check: "child-obsolete", reason: "Please"}]}, /give a reason for Obsolete revisions/);
  assert.equal(X.release(d.product, d.children, {build: 1, date: DATE, overrides: reasons(d.product, d.children)}).ok, true);
  refused(A.project("Empty"), new Map(), {overrides: any}, /has no boards/);
  refused(demo.product, demo.children, {overrides: own, jobs: {[cardJob]: "No such set"}}, /no output job set called No such set/);
  refused(demo.product, demo.children, {date: "soon"}, /ISO 8601/);
}

// ---- the release
const own = reasons(demo.product, demo.children), told = [];
const made = X.release(demo.product, demo.children, {build: 5, date: DATE, overrides: [...own, {check: "contact-open", reason: "Not needed"}], notes: "First build"}, e => told.push(e));
{
  assert.deepEqual([made.ok, made.name, made.record.ok], [true, "Instrument-1-2026-12-26", true]);
  assert.deepEqual(made.files.map(f => f.name.split("/").slice(1).join("/")), ["Host-A/Host-A-Base-2026-12-26.zip", "Card-A/Card-A-2026-12-26.zip", "Connections.csv", "Quantities.csv", "assembly.json"]);
  assert.ok(told.every((e, i) => e.total === 4 && e.index >= (told[i - 1]?.index ?? 0) && e.index < 4));
  const {record} = made, about = JSON.parse(text(made.files.at(-1).data));
  assert.deepEqual(record.overrides, own, "a reason for a check that passed is not recorded");
  const {things, variants: [built], orders} = record.build, top = things[built.thing];
  assert.deepEqual(top.holds.map(([id, name, at]) => [id, name, things[at].letter, things[at].variant]), [[demo.instances.host, "Host", "A", null], ...D.BAYS.map((n, i) => [demo.instances.cards[i], n, "A", null])]);
  assert.deepEqual([things.length, things[top.holds[0][2]].root, orders.map(o => [things[o.thing].name, o.quantity, o.release])], [3, demo.revisions.host.root, [["Host", 5, null], ["Card", 20, null]]], "each content once");
  assert.deepEqual([record.job, built.quantity, record.packages.map(p => p.variant)], ["Assembly", 5, ["Host Rev A / Base", "Card Rev A / Base", "Product"]]);
  assert.equal(new Set(record.packages.map(p => p.variantId)).size, 3);
  assert.deepEqual([about.build, about.jobs.map(j => j.quantity), about.about], [record.build, [5, 20], ["Children are referenced, not included."]]);
  for (const f of about.files) assert.equal(J.sha256(made.files.find(x => x.name === made.name + "/" + f.path).data), f.sha256, f.path);
  assert.match(text(made.files.at(-2).data), /Part,Spring,Spring,,,12,60/);
  assert.equal(JSON.stringify([demo.product, demo.host, demo.card]), untouched, "a release changes neither the product nor a child");

  // The same build on another day.
  const later = X.release(demo.product, demo.children, {build: 5, date: "2027-02-03T09:30:00Z", overrides: own, notes: "First build"}), {files, bom} = L.compare(record, later.record);
  assert.deepEqual([files.added, files.removed, files.changed.map(f => f.path.split("/").pop()), bom.incomplete, bom.changed], [[], [], ["RELEASE.md", "RELEASE.md"], undefined, []]);
  assert.notEqual(later.record.id, record.id);
  assert.deepEqual(later.record.build, record.build);
  // Another resistor in one lead shows as a changed part.
  const swap = edited(demo, {op: "set", id: demo.mates[1], values: {harness: {name: "Lead", parts: demo.product["assembly." + demo.mates[1]].harness.parts.map(p => ({...p, comment: "2k"}))}}});
  assert.deepEqual(L.compare(record, X.release(swap, demo.children, {build: 5, date: DATE, overrides: own}).record).bom.changed.map(c => [c.ref, c.before.comment, c.after.comment]), [["Bay 2 part 1", "1k", "2k"]]);
}

// ---- the package never has the name of one that is there, and what a child's import data lacks is said
{
  const named = taken => X.release(demo.product, demo.children, {build: 1, date: DATE, overrides: own, taken}).name;
  assert.deepEqual([named([]), named(["Other", "instrument-1-2026-12-26"]), named(["Instrument-1-2026-12-26", "Instrument-1-2026-12-26-2"])], ["Instrument-1-2026-12-26", "Instrument-1-2026-12-26-2", "Instrument-1-2026-12-26-3"]);
  const children = new Map(demo.children).set(cardKey, {owner: demo.card, notes: ["One import record is damaged."]});
  assert.deepEqual(X.release(demo.product, children, {build: 1, date: DATE, overrides: own}).notes, ["Children are referenced, not included.", "Card-A: One import record is damaged."]);
}

// ---- two children with one name keep their files apart, in the order of their rows
{
  const [a, b] = ["SIG", "OTHER"].map(net => D.project("Card", [D.land("1", 5, 5, net)], [], 20)), p = A.project("Two cards");
  install(p, a, "First", D.release(a, "A")); install(p, b, "Second", D.release(b, "A"));
  const children = load(p, [a, b]), sources = [...S.read(p).sources.values()].sort((x, y) => x.id < y.id ? -1 : 1);
  const {files, record} = X.release(p, children, {build: 1, date: DATE, jobs: Object.fromEntries([a, b].map(x => [jobOf(x), "JLCPCB order"])), overrides: reasons(p, children, {jobs: Object.fromEntries([a, b].map(x => [jobOf(x), "JLCPCB order"]))})});
  assert.equal(new Set(files.map(f => f.name)).size, files.length);
  assert.deepEqual([...new Set(files.map(f => f.name.split("/")[1]))].slice(0, 2), ["Card-A", "Card-A-2"]);
  const plan = X.plan(p, children, 1);
  assert.deepEqual(plan.jobs.map(j => [j.child, j.project, j.folder]), sources.map((s, i) => [D.keyOf(p, s.id), s.project.id, ["Card-A", "Card-A-2"][i]]));
  assert.equal(new Set(record.packages.map(k => k.variantId)).size, 3);
}

// ---- the child's own job set: the product says which board and population, and a PDF is said to be missing
{
  const d = D.build(), h = d.host;
  R.newFrom(h, d.revisions.host.id, {});
  const other = {...copy(boardOf(h)), id: uuid(), name: "Other", items: []};
  h.documents.push(other);
  J.save(h, {name: "Other board", board: other.id, outputs: [{kind: "gerber"}]});
  J.save(h, {name: "Fab", package: {mode: "folder"}, gates: {drc: false}, outputs: [{id: "g", kind: "gerber"}, {id: "p", kind: "pnp", options: {variant: d.noId}}, {id: "b", kind: "bom"}, {id: "d", kind: "pdf"}, {id: "x", kind: "step", enabled: false}]});
  const revision = D.release(h, "B"), source = sourceOf(d.product, "Host"), p = edited(d, {op: "update_revision", source, revision});
  const before = globalThis.WafflePrint;
  globalThis.WafflePrint = {exportPDF: async () => new Uint8Array(1)};   // a page's renderer answers later
  const out = X.release(p, kids(d, p), {build: 1, date: DATE, overrides: []});
  if (before) globalThis.WafflePrint = before; else delete globalThis.WafflePrint;
  const at = out.name + "/Host-B/Host-B-Base-2026-12-26/", names = out.files.map(f => f.name).filter(n => n.startsWith(at)).map(n => n.slice(at.length));
  assert.ok(names.some(n => /^Gerber\/.*\.GTL$/.test(n)), names.join(" "));
  const pnp = text(out.files.find(f => f.name.startsWith(at + "Assembly/")).data);
  assert.match(pnp, /X9\b/, "the population of the product, not the one pinned in the set");
  // A set without fabrication files is never chosen. Asked for, it needs a reason, and the order says which set it is.
  const order = options => X.plan(p, kids(d, p), 1, options).jobs[0], fabrication = options => X.gate(p, kids(d, p), {build: 1, ...options}).find(r => r.id === jobOf(h) + "/fabrication");
  assert.deepEqual([order().jobSet, fabrication()], ["Fab", undefined]);
  assert.deepEqual([out.ok, out.notes.length, out.notes[1]], [true, 2, "Host-B: PDF documents: The release of a product does not make PDF documents. Release this board from its own project for them."]);
  assert.deepEqual(JSON.parse(text(out.files.at(-1).data)).about, out.notes);

  // A set without fabrication files is never chosen. Asked for, it needs a reason, and the order says which set it is.
  {
    const k = D.build(), c = k.card, key = jobOf(c);
    R.newFrom(c, k.revisions.card.id, {});
    J.save(c, {name: "Documents", outputs: [{kind: "bom"}, {kind: "gerber", enabled: false}, {kind: "odb"}]});
    const q = edited(k, {op: "update_revision", source: sourceOf(k.product, "Card"), revision: D.release(c, "B")}), look = more => [X.plan(q, kids(k, q), 1, more).jobs.find(j => j.key === key).jobSet, X.gate(q, kids(k, q), {build: 1, ...more}).find(r => r.id === key + "/fabrication")?.status];
    assert.deepEqual([look({odbEnabled: false}), look({odbEnabled: true}), look({odbEnabled: false, jobs: {[key]: "Documents"}})], [["Generic fab + assembly", undefined], ["Documents", undefined], ["Documents", "fail"]]);
    const drcOnly = reasons(q, kids(k, q)), asked = {jobs: {[key]: "Documents"}, odbEnabled: false};
    refused(q, kids(k, q), {...asked, overrides: drcOnly}, /give a reason for Card Rev B: Fabrication files/);
    const passed = X.release(q, kids(k, q), {build: 1, date: DATE, ...asked, overrides: [...drcOnly, {check: key + "/fabrication", reason: "Boards are in stock."}]});
    assert.equal(JSON.parse(text(passed.files.at(-1).data)).jobs.find(j => j.key === key).jobSet, "Documents");
    refused(q, kids(k, q), {jobs: {gone: "Documents"}}, /orders no board gone\. Its board orders are .*\(Card Rev B\)/);
  }

  // A set that makes a panel says that the quantity counts boards, and a panel without this board is refused.
  R.newFrom(h, revision.id, {});
  const [panel, elsewhere] = [boardOf(h), other].map(b => globalThis.WafflePanel.create(h, {name: "Array of " + b.name, board: b.id, rows: 1, cols: 2}));
  for (const [name, doc] of [["Array", panel], ["Elsewhere", elsewhere]]) h.documents.push(doc), J.save(h, {name, panel: doc.id, package: {mode: "folder"}, gates: {drc: false}, outputs: [{kind: "gerber"}]});
  const q = edited(d, {op: "update_revision", source, revision: D.release(h, "D")}), array = jobs => ({build: 3, date: DATE, jobs: {[jobOf(h)]: jobs}});
  assert.equal(X.release(q, kids(d, q), array("Array")).notes[1], "Host-C: Made as the panel Array of Board layout. Its quantity is in single boards, not panels: 3.");
  refused(q, kids(d, q), array("Elsewhere"), /does not include board Board layout/);

  // The release the child made of that revision itself is cited by its ID, when its files are the ones made here.
  const fab = J.find(h, "Fab"), unpinned = {...fab, outputs: fab.outputs.map(o => ({...o, options: {}}))};
  const cited = () => X.release(p, kids(d, p), {build: 1, date: DATE}).record.build.orders[0].release;
  const record = (letter, change = () => {}) => { const design = R.designOf(h, revision.id); change(design); return L.add(h, L.releaseSync(design, unpinned, {date: "2026-11-01T12:00:00Z", revision: letter, variants: [null], git: {available: false}, force: true}).record); };
  record("B", design => { boardOf(design).items[0].x += 1; });
  assert.equal(cited(), null, "a draft released under the same letter with other files");
  const mine = record("B");
  record("C");
  assert.equal(cited(), mine.id);
}

// ---- a reason recorded with the child's revision is carried over, while the check finds the same
{
  const d = D.build(), rows = gate.filter(r => r.job === hostJob).map(r => ({id: r.id.slice(hostJob.length + 1), status: r.status, summary: r.summary}));
  const again = summary => {
    R.newFrom(d.host, d.revisions.host.id, {});
    const {id, root, letter} = R.freeze(d.host, {date: "2026-12-26", checks: rows.map(c => c.id === "drc" ? {...c, summary: summary ?? c.summary} : c), overrides: [{check: "drc", reason: "Ground joins in the case."}]});
    return edited(d, {op: "update_revision", source: sourceOf(d.product, "Host"), revision: {id, root, letter}});
  };
  const same = again(), key = jobOf(d.host) + "/drc", carried = X.release(same, kids(d, same), {build: 1, date: DATE});
  assert.deepEqual(carried.record.overrides, [{check: key, reason: "Ground joins in the case.", from: "Host Rev B"}]);
  assert.deepEqual([carried.ok, X.gate(same, kids(d, same), {build: 1}).find(r => r.id === key).carried.from], [true, "Host Rev B"]);
  assert.deepEqual(X.release(same, kids(d, same), {build: 1, date: DATE, overrides: [{check: key, reason: "Mine"}]}).record.overrides, [{check: key, reason: "Mine"}]);
  const other = again("1 violation on Board layout.");
  refused(other, kids(d, other), {}, /give a reason for Host Rev C: Design rules/);
}

// ---- putting it away: look again, write, then record
require("../support/async-suite.cjs")(async () => {
  const p = copy(demo.product), host = (unchanged, write) => { const calls = []; return {calls, unchanged: async () => { calls.push("look"); return unchanged; }, write: async files => { calls.push("write " + files.length); if (write) throw Error(write); }, apply: edit => { calls.push("record"); return X.apply(p, edit); }}; };
  const changed = host(false), full = host(true, "The disk is full."), fine = host(true);
  await assert.rejects(X.finish(made, changed), /changed while the release was made\. Nothing was written/);
  await assert.rejects(X.finish(made, full), /disk is full/);
  assert.deepEqual([changed.calls, full.calls, p.releases], [["look"], ["look", "write 5"], undefined]);
  // A child that is another design when the release reads it again is refused.
  const swapped = copy(demo.card);
  swapped.revisions[0].root = "0".repeat(32);
  refused(demo.product, new Map(demo.children).set(cardKey, {owner: swapped}), {overrides: own}, /another design under the chosen revision/);

  await X.finish(made, fine);
  assert.deepEqual(fine.calls, ["look", "write 5", "record"]);
  A.validate(p);
  const [kept] = L.list(D.reopen(p));
  assert.deepEqual(kept, copy(made.record), "the record after save and reopen");
  // A later edit of the board, or of the product, leaves it as it was.
  S.edit(p, {op: "set", id: demo.instances.cards[0], values: {name: "Port"}});
  assert.equal(heldBy(L.list(p)[0])[1].name, "Left");

  // 3-end Y-harness table cable omits spurious Open/no-pad rows in Connections.csv when a wire omits an end.
  {
    const mkB = (name, nets) => {
      const def = D.component("J", ["1", "2"]);
      const b = D.project(name, [D.placed(def, "J1", 10, 10, nets)], [def], 20);
      D.publish(b, "J1", [D.contact("P1", "signal", boardOf(b).items[0].id, "1"), D.contact("P2", "signal", boardOf(b).items[0].id, "2")]);
      return {b, rev: D.release(b, "A")};
    };
    const b1 = mkB("B1", {1: "S1", 2: "S2"}), b2 = mkB("B2", {1: "S1", 2: "S2"}), b3 = mkB("B3", {1: "S1", 2: "S2"});
    const yp = A.project("YProd"), e1 = A.id(), e2 = A.id(), e3 = A.id();
    for (const [nm, x] of [["B1", b1], ["B2", b2], ["B3", b3]]) install(yp, x.b, nm, x.rev);
    const yKids = load(yp, [b1.b, b2.b, b3.b]);
    S.edit(yp, {op: "connect_cable", name: "YRun", cable: {name: "YCab", kind: "table", supply: "ready", ends: [{id: e1, along: 0}, {id: e2, along: 50}, {id: e3, along: 100}],
      wires: [{[e1]: "P1", [e2]: "P1"}, {[e2]: "P2", [e3]: "P2"}]},
      plugs: [{on: [idOf(yp, "instance", "B1"), D.faceOf(b1.b, "J1").id]}, {on: [idOf(yp, "instance", "B2"), D.faceOf(b2.b, "J1").id]}, {on: [idOf(yp, "instance", "B3"), D.faceOf(b3.b, "J1").id]}]}, yKids);
    const yCsv = B.csv(X.tables(yp, yKids, {build: 1, date: DATE}).connections[0].table).split("\r\n").slice(1).filter(Boolean);
    assert.equal(yCsv.length, 2, "3-end Y-harness table cable emits exactly 2 connected wire rows (no spurious Open/no-pad): " + JSON.stringify(yCsv));
    assert.ok(yCsv.every(line => line.endsWith(",Connected,")), "both Y-harness wires are Connected without no-pad: " + JSON.stringify(yCsv));
  }
  console.log("assembly-release: ok");
});
