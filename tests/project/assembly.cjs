"use strict";
// Product assemblies (app/packages/assemblies/assembly.js): the rows, the contacts of a child's frozen revision, the
// connection report, its comparison and its edits. First the walk through one product of a host and four cards, then
// every kind of finding from the state that causes it, then what a file, a fork or a merge can do to the rows.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
require(require("../support/app-source-paths.cjs").appFile("merge3.js"));
const S = globalThis.WaffleAssembly, R = globalThis.WaffleRevisions, V = globalThis.WaffleVariants, A = globalThis.Waffle, uuid = globalThis.WaffleUUID.next;
const {boardOf, idOf, load, reopen} = D;
const copy = v => JSON.parse(JSON.stringify(v));
const kinds = r => r.findings.map(f => f.kind);
const only = (r, kind) => { const found = r.findings.filter(f => f.kind === kind); assert.equal(found.length, 1, kind + ": " + JSON.stringify(r.findings.map(f => f.text))); return found[0]; };
const row = (p, id) => p["assembly." + id];
// A copy of the product after some edits, and its report.
const edited = (d, ...ops) => { const p = copy(d.product); for (const op of ops) S.edit(p, op, d.children); return p; };
const reported = (d, ...ops) => S.report(edited(d, ...ops), d.children);
const without = (d, id) => new Map([...d.children].filter(([source]) => source !== id));
const sourceOf = (d, name) => idOf(d.product, "source", name);
const ref = p => ({id: p.id, root: p.root, letter: p.letter});

const demo = D.build(), base = S.report(demo.product, demo.children);

// ---- the demonstration: one product, start to end
{
  assert.equal(base.complete, true);
  assert.deepEqual(base.findings, [], "a sound product has nothing to say");
  assert.deepEqual(base.rows.map(r => r.state), [1, 2, 3, 4].flatMap(() => ["joined", "joined", "through"]));
  assert.deepEqual(base.sources.map(s => [s.letter, s.status, s.from]), [["A", "released", "disk"], ["A", "released", "disk"]]);
  assert.equal(base.nets.find(n => n.members.some(m => m.net === "GND")).members.length, 5, "one ground through the host and four cards");
  const P3 = base.rows[2];
  assert.deepEqual([P3.from.ref, P3.from.terminal, P3.from.net, P3.from.side, P3.to.net, P3.to.side, P3.to.ref], ["X3", "1", "ID_1", "Top", "ID", "Bottom", undefined]);

  // The revision alone is read: the child's open documents do not matter.
  const pinned = new Map([...demo.children].map(([id, {owner}]) => [id, {owner: {...owner, documents: []}}]));
  assert.deepEqual(S.report(demo.product, pinned), base);
  // It is decoded once for all reads of the same loaded children.
  const design = children => S.select(demo.product, children).selected[0].source;
  assert.equal(design(demo.children), design(demo.children));
  assert.notEqual(design(demo.children), design(pinned));

  // Build of five: quantities and boards to order. (assembly-release.js will own these; the owners below are the ones it asks.)
  const quantities = p => {
    const {selected, missing} = S.select(p, demo.children, {release: true});
    assert.deepEqual(missing, []);
    const placed = selected.map(s => ({id: s.path[0], project: s.owner, revision: ref(s.revision), variant: s.variant?.id ?? null, board: s.board}));
    const lines = R.bom(p, {release: true, children: s => s.path.length ? [] : placed}).lines.map(l => [l.comment, l.quantity * 5]);
    for (const {harness} of S.read(p).mates.values()) for (const part of harness.parts) lines.push([part.comment, part.quantity * 5]);
    const total = {}, plan = {};
    for (const [name, n] of lines) total[name] = (total[name] || 0) + n;
    for (const s of selected) { const job = [s.owner.name, s.revision.root, s.board, WaffleRelease.fabricationVariant(s.source, s.variant?.id ?? null)].join("|"); plan[job] = (plan[job] || 0) + 5; }
    return {total, plan};
  };
  const five = quantities(demo.product);
  assert.deepEqual(five.total, {Spring: 60, "1k": 20});
  assert.deepEqual(Object.entries(five.plan).map(([job, n]) => [job.split("|")[0], n]), [["Host", 5], ["Card", 20]], "two PCB jobs");

  // The rows have no order.
  const keys = Object.keys(demo.product), rows = keys.filter(k => k.startsWith("assembly."));
  for (let turn = 0; turn < rows.length; turn++) {
    const order = [...rows.slice(turn), ...rows.slice(0, turn)], p = {};
    if (turn % 2) order.reverse();
    for (const k of [...order, ...keys.filter(k => !rows.includes(k))]) p[k] = demo.product[k];
    assert.deepEqual(S.report(p, demo.children), base, "the same report in every order of the rows");
    assert.deepEqual(quantities(p), five, "the same quantities and boards in every order of the rows");
  }

  // The population without the ID spring of bay 3 opens exactly that contact.
  const missing = reported(demo, {op: "set", id: demo.instances.host, values: {variant: demo.noId}}), open = only(missing, "contact-open");
  assert.equal(missing.findings.length, 1);
  assert.deepEqual([open.severity, open.reason, open.overridable, open.text], ["Error", "unfitted", true, "Bay 3: Host Bay 3 P3 to Centre right P3 is open. Host Bay 3 P3 is not fitted."]);
  assert.deepEqual(open.ends.map(e => e.instance), [demo.instances.host, demo.instances.cards[2]]);
  assert.deepEqual(S.changes(base, missing).map(c => [c.mate, c.before.state, c.after.state]), [[demo.mates[2], "through", "open"]]);
  const bare = quantities(edited(demo, {op: "set", id: demo.instances.host, values: {variant: demo.noId}}));
  assert.deepEqual([bare.total.Spring, bare.plan], [55, five.plan], "one spring less, and the same two PCB jobs");

  // Two wires of one lead changed over.
  const wires = row(demo.product, demo.mates[1]).pins, over = [{...wires[0], to: wires[1].to}, {...wires[1], to: wires[0].to}, wires[2]];
  const flipped = reported(demo, {op: "set", id: demo.mates[1], values: {pins: over}});
  assert.deepEqual(kinds(flipped).filter(k => k !== "nets-joined"), ["role-mismatch", "role-mismatch"]);
  assert.deepEqual(flipped.findings.find(f => f.kind === "role-mismatch").values.slice().sort(), ["return", "signal"]);
  assert.deepEqual(S.changes(base, flipped).map(c => [c.mate, c.before.to.name, c.after.to.name]), [[demo.mates[1], "P1", "P2"], [demo.mates[1], "P2", "P1"]], "only the rows of that bay");

  // A renamed bay after save and reopen: the same nets, and findings under the same keys.
  const renamed = reopen(edited(demo, {op: "set", id: demo.instances.cards[2], values: {name: "Port side"}}, {op: "set", id: demo.mates[2], values: {name: "Third bay"}}, {op: "set", id: demo.instances.host, values: {variant: demo.noId}}));
  const again = S.report(renamed, demo.children);
  assert.deepEqual(again.findings.map(f => f.key), missing.findings.map(f => f.key));
  assert.match(again.findings[0].text, /^Third bay: .*Port side P3/);
  assert.deepEqual([again.nets, again.rows], [missing.nets, missing.rows]);

  // A new revision of the card with another role on P3.
  const card = demo.card, edge = D.faceOf(card, "Edge"), source = sourceOf(demo, "Card"), before = JSON.stringify(demo.product);
  R.newFrom(card, demo.revisions.card.id, {});
  D.publish(card, "Edge", edge.contacts.map(c => c.name === "P3" ? {...c, role: "sense"} : c), {id: edge.id});
  const next = D.release(card, "B"), accept = {op: "update_revision", source, revision: next}, reviewed = reported(demo, accept);
  const review = S.changes(base, reviewed);
  assert.deepEqual(review.map(c => [c.mate, c.before.to.role, c.after.to.role]), demo.mates.map(m => [m, "identification", "sense"]), "four connections, with the old and the new role");
  assert.deepEqual(kinds(reviewed), Array(4).fill("role-mismatch"));
  assert.equal(JSON.stringify(demo.product), before, "keeping the old revision leaves the product as it was");
  const newer = S.report(demo.product, demo.children);
  assert.deepEqual([kinds(newer), newer.rows], [["child-newer"], base.rows], "the present revision gives the present rows");
  assert.deepEqual([newer.sources[1].newer, only(newer, "child-newer").text], [next, "Card Rev B is released. This product uses Rev A."]);
  const accepted = copy(demo.product), change = S.edit(accepted, accept);
  assert.deepEqual(change, {keys: ["assembly." + source], label: "change revision of Card"}, "accepting is one changed row");
  // Only one bay: a source of its own, and one instance on it.
  const one = copy(demo.product), part = S.edit(one, {...accept, instances: [demo.instances.cards[0]]}), owners = load(one, demo.owners);
  assert.equal(part.keys.length, 2);
  assert.deepEqual(S.changes(base, S.report(one, owners)).map(c => c.mate), [demo.mates[0]]);
  S.edit(one, {...accept, instances: [demo.instances.cards[1]]});
  assert.equal(S.read(one).sources.size, 3, "a second bay on that revision uses the same source");
  // Back again.
  S.edit(accepted, {op: "update_revision", source, revision: demo.revisions.card});
  assert.deepEqual(S.report(accepted, demo.children), newer);
}

// ---- the path of one contact
{
  const {instances, mates, product} = demo, bay = row(product, mates[0]), way = S.trace(base, instances.host, bay.pins[2].from);
  assert.deepEqual(way.through, [{mate: mates[0], part: bay.harness.parts[0].id}]);
  assert.deepEqual([way.rows.length, way.group.members.map(m => m.net)], [1, ["ID_1"]], "a resistor keeps its two nets apart");
  assert.equal(S.trace(base, instances.cards[0], bay.pins[1].to).rows.length, 4, "ground reaches every bay");
  // Two cards tied together at P3: the path goes through the resistor of one bay, over the tie and into the next bay.
  const edge = row(product, mates[0]).to[1], tie = {op: "connect", name: "Tie", from: [instances.cards[0], edge], to: [instances.cards[1], edge], pins: [{from: bay.pins[2].to, to: bay.pins[2].to}], harness: {name: "Tie", parts: []}};
  const far = S.trace(reported(demo, tie), instances.host, bay.pins[2].from);
  assert.deepEqual([far.rows.length, far.through.map(t => t.mate)], [3, [mates[0], mates[1]]]);
  assert.deepEqual(S.trace(base, instances.host, "nothing"), {group: null, rows: [], through: []});
}

// ---- every finding that needs no position, from the state that causes it
const direct = D.build({harness: false});
{
  assert.deepEqual(S.report(direct.product, direct.children).findings, []);
  const {instances, mates, product, host} = direct, wires = row(product, mates[0]).pins, set = pins => ({op: "set", id: mates[0], values: {pins}});

  // contact-twice, role-mismatch and nets-joined: two springs on one land
  const twice = reported(direct, set([wires[0], wires[1], {...wires[2], to: wires[0].to}]));
  assert.deepEqual([only(twice, "contact-twice").text, only(twice, "contact-twice").ends[0].contact], ["Left P1 touches 2 contacts at once.", wires[0].to]);
  assert.equal(only(twice, "role-mismatch").severity, "Error");
  assert.deepEqual([only(twice, "nets-joined").severity, only(twice, "nets-joined").values], ["Warning", ["ID_1", "SIG_1"]]);
  assert.equal(only(twice, "contact-open").reason, "unmated", "and the land that lost its spring");
  // A cable may feed two wires from one contact.
  assert.equal(kinds(reported(direct, {op: "set", id: mates[0], values: {pins: [wires[0], wires[1], {...wires[2], to: wires[0].to}], harness: {name: "Lead", parts: []}}})).includes("contact-twice"), false);

  // contact-open: unmated
  const loose = reported(direct, set(wires.slice(0, 2)));
  assert.deepEqual([loose.findings.map(f => [f.kind, f.reason, f.text])], [[["contact-open", "unmated", "Host Bay 1 P3 is required, but nothing connects to it."], ["contact-open", "unmated", "Left P3 is required, but nothing connects to it."]]]);
  // contact-missing: a contact, an interface and an installed board that are gone
  const gone = reported(direct, set([{...wires[0], from: "gone"}, wires[1], wires[2]]));
  assert.deepEqual([only(gone, "contact-missing").reason, gone.rows[0].state, gone.rows[0].reason], ["contact", "open", "missing"]);
  assert.equal(reported(direct, {op: "set", id: mates[0], values: {from: [instances.host, uuid()]}}).findings.find(f => f.kind === "contact-missing").reason, "interface");
  const cut = copy(product);
  delete cut["assembly." + instances.cards[0]];
  assert.deepEqual(S.report(cut, direct.children).findings.filter(f => f.kind === "contact-missing").map(f => f.reason), ["instance", "instance", "instance"]);

  // contact-open: no-net and mask. Optional contacts show the same rows and no finding.
  for (const [reason, change] of [["no-net", land => { land.net = ""; }], ["mask", land => { land.tent = {top: true, bottom: true}; }]]) {
    for (const required of [true, false]) {
      const d = D.build({harness: false}), p = d.card, face = D.faceOf(p, "Edge");
      R.newFrom(p, d.revisions.card.id, {});
      change(boardOf(p).items[0]);
      D.publish(p, "Edge", face.contacts.map(c => ({...c, required})), {id: face.id});
      if (!required) { R.newFrom(d.host, d.revisions.host.id, {}); for (const bay of ["Bay 1", "Bay 2", "Bay 3", "Bay 4"].map(n => D.faceOf(d.host, n))) D.publish(d.host, bay.name, bay.contacts.map(c => ({...c, required: false})), {id: bay.id}); }
      const revisions = [["Card", D.release(p, "B")], ...(required ? [] : [["Host", D.release(d.host, "B")]])];
      const r = reported(d, ...revisions.map(([name, revision]) => ({op: "update_revision", source: sourceOf(d, name), revision})));
      assert.deepEqual(r.rows.filter(x => x.state === "open").map(x => x.reason), Array(4).fill(reason));
      assert.deepEqual(r.findings.map(f => f.reason), required ? Array(4).fill(reason) : [], reason + (required ? "" : ", optional"));
    }
  }

  // pin-conflict: two outputs that meet through the connection
  const out = [2, 7, 4].map((electrical, k) => {
    const def = D.component("Driver", ["1"], electrical), p = D.project("Driver " + k, [D.placed(def, "U1", 5, 5, {"1": "OUT"})], [def]);
    D.publish(p, "Plug", [D.contact("1", "", boardOf(p).items[0].id, "1")]);
    return p;
  });
  const join = (a, b) => {
    const p = A.project("Drivers");
    for (const x of [a, b]) S.edit(p, {op: "add_board", name: x.name, project: D.about(x), pcb: boardOf(x).id, revision: "working", variant: null});
    const [f, t] = [a, b].map(x => D.faceOf(x, "Plug"));
    S.edit(p, {op: "connect", from: [idOf(p, "instance", a.name), f.id], to: [idOf(p, "instance", b.name), t.id], pins: [{from: f.contacts[0].id, to: t.contacts[0].id}]});
    return S.report(p, load(p, [a, b]));
  };
  const clash = join(out[0], out[1]);
  assert.deepEqual([only(clash, "pin-conflict").severity, only(clash, "pin-conflict").ends.map(e => [e.ref, e.terminal, e.type])], ["Error", [["U1", "1", "Output"], ["U1", "1", "Power"]]]);
  assert.equal(kinds(join(out[0], out[2])).includes("pin-conflict"), false, "an output and a passive pin");
  // child-unreleased: the working design, in the same product
  assert.deepEqual([clash.complete, kinds(clash).filter(k => k === "child-unreleased").length, clash.sources[0].status], [true, 2, "working"]);
}
{
  // child-unreleased (obsolete) and child-nested
  const d = D.build({harness: false});
  R.setStatus(d.card, d.revisions.card.id, "obsolete");
  R.newFrom(d.host, d.revisions.host.id, {});
  S.edit(d.host, {op: "add_board", name: "Inner", project: D.about(d.card), pcb: boardOf(d.card).id, revision: "working", variant: null});
  const r = reported(d, {op: "update_revision", source: sourceOf(d, "Host"), revision: D.release(d.host, "B")});
  assert.deepEqual(r.findings.map(f => [f.kind, f.severity, f.text]), [["child-nested", "Hint", "Host has an assembly of its own. Its boards are not included here."], ["child-unreleased", "Hint", "Card Rev A is not released: Obsolete."]]);
  assert.deepEqual([r.complete, S.select(d.product, d.children, {release: true}).missing.map(m => m.reason)], [true, ["unreleased"]], "a release refuses it");
}

// ---- a child that cannot be read: one finding for the child, and its connections are unknown
{
  const card = sourceOf(demo, "Card"), changed = change => { const owner = copy(demo.card); change(owner); return new Map(demo.children).set(card, {owner}); };
  const damaged = changed(p => { for (const h of Object.keys(p.revisionStore)) if (h !== demo.revisions.card.root) delete p.revisionStore[h]; });
  const cases = [["not-read", without(demo, card)], ["not-found", new Map(demo.children).set(card, {missing: "not-found", text: "Card/Card.waffle"})], ["no-access", new Map(demo.children).set(card, {missing: "no-access"})],
    ["wrong-project", new Map(demo.children).set(card, {owner: demo.host})], ["revision-missing", changed(p => { p.revisions = p.revisions.filter(r => r.id !== demo.revisions.card.id); })],
    ["revision-changed", changed(p => { p.revisions.find(r => r.id === demo.revisions.card.id).root = "0".repeat(32); })], ["damaged", damaged],
    ["newer-format", changed(p => { p.revisionsUnavailable = [{id: demo.revisions.card.id, letter: "A", reason: "Made by a newer Waffle (waffle-revision-9)."}]; })]];
  const check = (reason, r) => {
    assert.equal(r.complete, false, reason + " is not a complete report");
    assert.deepEqual(r.findings.filter(f => f.severity !== "Hint").map(f => [f.kind, f.reason, f.severity, f.overridable]), [["child-unavailable", reason, "Error", false]], JSON.stringify(r.findings));
    assert.deepEqual([...new Set(r.rows.map(x => x.state))], ["unknown"]);
    assert.deepEqual(r.nets, [], "no net is claimed");
  };
  for (const [reason, children] of cases) check(reason, S.report(demo.product, children));
  assert.equal(S.report(demo.product, cases[1][1]).findings[0].text, "Card was not found: Card/Card.waffle.");
  // The other child is still read, and what is known to be gone is still said.
  const half = copy(demo.product);
  row(half, demo.mates[0]).pins[0].from = "gone";
  assert.deepEqual(kinds(S.report(half, without(demo, card))), ["child-unavailable", "contact-missing", "contact-open"], "and that spring 1 of bay 1 has no wire now");
  check("pcb-missing", S.report((p => { row(p, card).pcb = "gone"; return p; })(copy(demo.product)), demo.children));
  check("own-project", S.report((p => { row(p, card).project.id = p.id; return p; })(copy(demo.product)), demo.children));
  const host = reported(demo, {op: "set", id: demo.instances.host, values: {variant: "gone"}});
  check("variant-missing", host);
  assert.equal(host.sources[0].status, "released", "the board itself was read");
}

// ---- rows that cannot be read
{
  const mate = "assembly." + demo.mates[0], broken = (key, value) => { const p = copy(demo.product); p[key] = value; return p; };
  const unreadable = (p, reason, text) => {
    const r = S.report(p, demo.children), f = only(r, "row-unreadable");
    assert.deepEqual([r.complete, f.reason, f.severity, f.overridable], [false, reason, "Error", false]);
    assert.match(f.text, text);
    assert.equal(kinds(r).includes("contact-open"), false, "contacts of a row that was not read are not called open");
    return p;
  };
  unreadable(broken(mate, {...demo.product[mate], pins: [{from: 1}]}), "damaged", /^The connection Bay 1 has a damaged list of pins\.$/);
  unreadable(broken(mate, "text"), "damaged", /is damaged/);
  unreadable(broken("assembly.short", {format: S.ROW}), "damaged", /is damaged/);
  unreadable(broken(mate, {...demo.product[mate], from: null}), "damaged", /two connectors/);
  const newer = unreadable(broken(mate, {...demo.product[mate], format: "waffle-assembly-2"}), "newer", /made by a newer Waffle/);
  unreadable(broken("assembly." + uuid(), {format: S.ROW, type: "screw", name: "M3"}), "newer", /^The assembly row M3 was made/);
  const kept = JSON.stringify(newer);
  assert.throws(() => S.edit(newer, {op: "remove", id: demo.mates[1]}), /read-only/);
  assert.equal(JSON.stringify(newer), kept);
  assert.deepEqual(reopen(newer)[mate], newer[mate], "a newer row is saved as it was");

  const empty = broken("assembly." + uuid(), null), [{key, id}] = S.read(empty).problems;
  S.edit(empty, {op: "remove", id});
  assert.equal(key in empty, false, "a damaged row can be removed");

  // A row that names a board no longer in the product.
  const orphan = copy(demo.product);
  delete orphan["assembly." + sourceOf(demo, "Card")];
  const r = S.report(orphan, demo.children);
  assert.deepEqual([r.findings.map(f => f.reason), new Set(r.rows.map(x => x.state))], [Array(4).fill("orphan"), new Set(["unknown"])]);

  // Past a limit: on reading it is said, on editing it is refused.
  const full = copy(demo.product), instance = row(full, demo.instances.cards[0]);
  for (let n = 5; n < S.LIMIT.instance; n++) full["assembly." + uuid()] = {...instance, name: "Card " + n};
  assert.equal(S.read(full).problems.length, 0);
  assert.throws(() => S.edit(full, {op: "add_board", name: "One more", project: D.about(demo.card), pcb: boardOf(demo.card).id, revision: demo.revisions.card, variant: null}), /limit of 200/);
  full["assembly." + uuid()] = instance;
  assert.deepEqual(S.read(full).problems.map(p => p.reason), ["limit"]);

  // Fields a later version adds stay on a row that is edited.
  const later = broken(mate, {...demo.product[mate], torque: 3});
  S.edit(later, {op: "set", id: demo.mates[0], values: {name: "First"}});
  assert.deepEqual([later[mate].name, later[mate].torque], ["First", 3]);

  // An interface of a child that cannot be read
  const d = D.build({harness: false}), edge = "interface." + D.faceOf(d.card, "Edge").id;
  R.newFrom(d.card, d.revisions.card.id, {});
  d.card[edge].contacts = "text";
  const child = reported(d, {op: "update_revision", source: sourceOf(d, "Card"), revision: D.release(d.card, "B")});
  assert.deepEqual([child.complete, only(child, "row-unreadable").text, [...new Set(child.rows.map(x => x.state))]], [false, "Card: The interface Edge has a damaged list of contacts.", ["unknown"]]);
}

// ---- edits check first and change nothing when refused
{
  const p = copy(demo.product), before = JSON.stringify(p), {instances, mates} = demo, m = row(p, mates[0]);
  const refuse = (op, why) => { assert.throws(() => S.edit(p, op, demo.children), why); assert.equal(JSON.stringify(p), before); };
  refuse({op: "explode"}, /no assembly edit called explode/);
  refuse({op: "add_board", name: "Self", project: D.about(p), pcb: "x", revision: "working", variant: null}, /cannot contain itself/);
  refuse({op: "add_board", name: "Card", project: D.about(demo.card), pcb: boardOf(demo.card).id, revision: "working"}, /Choose a variant/);
  refuse({op: "set", id: "gone", values: {}}, /no row gone/);
  refuse({op: "set", id: mates[0], values: {type: "instance"}}, /cannot be changed/);
  refuse({op: "set", id: mates[0], values: {name: " "}}, /has no name/);
  refuse({op: "set", id: mates[0], values: {harness: null}}, /not in its list/);
  refuse({op: "set", id: instances.host, values: {source: uuid()}}, /no longer in this product/);
  refuse({op: "connect", from: [uuid(), m.from[1]], to: m.to, pins: []}, /no installed board/);
  refuse({op: "connect", from: m.from, to: m.to, pins: [m.pins[0], m.pins[0]]}, /connected twice/);
  refuse({op: "copy_pairing", mate: mates[0], to: [{from: m.from, to: [instances.cards[1], m.from[1]]}]}, /cannot be read/);
  refuse({op: "place", instance: instances.host, pose: {datum: null, on: {instance: instances.host, contact: "x"}, at: [0, 0, 0], turn: [0, 0, 0]}}, /cannot stand on itself/);
  refuse({op: "update_revision", source: sourceOf(demo, "Card"), revision: {id: "x"}}, /does not name a revision/);
  const c = copy(demo.card), edge = D.faceOf(c, "Edge");
  assert.throws(() => D.publish(c, "Edge", [...edge.contacts, edge.contacts[0]]), /same name/);
  assert.throws(() => D.publish(c, "Edge", [{...edge.contacts[0], ownerId: "gone"}]), /not on this board/);

  assert.deepEqual(S.edit(reopen(p), {op: "connect", id: mates[0], name: m.name, from: m.from, to: m.to, pins: m.pins, harness: m.harness}).keys, [], "the same connection again changes nothing");

  // Removing the host takes its connections, what stands on it stays, and its source goes with the last board.
  const pose = {datum: null, on: {instance: instances.host, contact: m.pins[0].from}, at: [0, 0, 3.35], turn: [180, 0, -22.5]};
  S.edit(p, {op: "place", instance: instances.cards[0], pose});
  assert.deepEqual(reopen(p)["assembly." + instances.cards[0]].pose, pose, "a position survives the file, a negative angle too");
  S.edit(p, {op: "remove", id: instances.host});
  const left = S.read(p);
  assert.deepEqual([left.sources.size, left.instances.size, left.mates.size, left.instances.get(instances.cards[0]).pose, left.problems], [1, 4, 0, undefined, []]);
  S.edit(p, {op: "remove", id: [...left.sources.keys()][0]});
  assert.deepEqual(Object.keys(p).filter(k => k.startsWith("assembly.")), []);
}

// ---- children of other shapes
{
  // Two forks with one project ID, side by side: each row reads its own folder.
  const d = D.build({harness: false}), fork = copy(d.card), edge = D.faceOf(d.card, "Edge").id;
  R.newFrom(fork, d.revisions.card.id, {});
  boardOf(fork).items[0].net = "FORKED";
  const revision = D.release(fork, "B"), p = copy(d.product);
  S.edit(p, {op: "update_revision", source: sourceOf(d, "Card"), revision, instances: [d.instances.cards[3]]});
  const forked = S.read(p).instances.get(d.instances.cards[3]).source, r = S.report(p, new Map(d.children).set(forked, {owner: fork}));
  assert.deepEqual([r.complete, r.rows.filter(x => x.from.name === "P1").map(x => x.to.net)], [true, ["SIG", "SIG", "SIG", "FORKED"]]);
  assert.equal(only(S.report(p, new Map(d.children).set(forked, {owner: d.card})), "child-unavailable").reason, "revision-missing", "the other folder with that ID");

  // A child with two boards: each row installs the one it names.
  const two = D.project("Pair", [D.land("1", 5, 5, "FIRST")]), second = {...boardOf(two), id: uuid(), name: "Second", items: [D.land("1", 5, 5, "SECOND")]};
  two.documents.push(second);
  const ids = two.documents.filter(x => x.kind === "pcb").map(b => { D.publish(two, "Face", [D.contact("1", "", b.items[0].id)], {pcb: b.id}); return b.id; }), both = A.project("Both"), pinned = D.release(two, "A");
  for (const [k, pcb] of ids.entries()) S.edit(both, {op: "add_board", name: "Board " + k, project: D.about(two), pcb, revision: pinned, variant: null});
  const faces = ids.map(pcb => [...S.read(two).interfaces.values()].find(f => f.pcb === pcb));
  S.edit(both, {op: "connect", from: [idOf(both, "instance", "Board 0"), faces[0].id], to: [idOf(both, "instance", "Board 1"), faces[1].id], pins: [{from: faces[0].contacts[0].id, to: faces[1].contacts[0].id}]});
  const pair = S.report(both, load(both, [two]));
  assert.deepEqual([pair.complete, pair.findings, pair.nets.map(n => n.members.map(m => m.net))], [true, [], [["FIRST", "SECOND"]]]);

  // A child released without contacts: the product keeps them.
  const old = D.project("Old", [D.land("1", 5, 5, "SIG")]), at = D.release(old, "A"), holder = copy(d.product);
  const kept = D.publish(holder, "Pad", [D.contact("P1", "signal", boardOf(old).items[0].id)], {pcb: boardOf(old).id, project: old.id});
  S.edit(holder, {op: "add_board", name: "Old", project: D.about(old), pcb: boardOf(old).id, revision: at, variant: null});
  S.edit(holder, {op: "connect", name: "Extra", from: [idOf(holder, "instance", "Old"), kept], to: [d.instances.cards[0], edge], harness: {name: "Wire", parts: []},
    pins: [{from: S.read(holder).interfaces.get(kept).contacts[0].id, to: D.faceOf(d.card, "Edge").contacts[0].id}]});
  const extra = S.report(holder, load(holder, [d.host, d.card, old]));
  assert.deepEqual([extra.findings, extra.rows.at(-1).from.net, extra.rows.at(-1).state], [[], "SIG", "joined"]);
  assert.throws(() => S.edit(holder, {op: "remove", id: kept}), /used by Extra/);
}

// ---- a footprint replaced between revisions: a contact is its part and pad number, not a place in the footprint
{
  const def = D.component("Plug", ["1", "2", "3"]), part = D.placed(def, "J1", 10, 10, {"1": "SIG", "2": "GND", "3": "ID"}), cable = D.project("Cable", [part], [def]);
  D.publish(cable, "Plug", ["1", "2", "3"].map((n, k) => D.contact("P" + n, D.ROLES[k], part.id, n)));
  const face = D.faceOf(cable, "Plug"), a = D.release(cable, "A"), p = A.project("Lead");
  S.edit(p, {op: "add_board", name: "Cable", project: D.about(cable), pcb: boardOf(cable).id, revision: a, variant: null});
  S.edit(p, {op: "add_board", name: "Other", project: D.about(cable), pcb: boardOf(cable).id, revision: a, variant: null});
  S.edit(p, {op: "connect", name: "Lead", from: [idOf(p, "instance", "Cable"), face.id], to: [idOf(p, "instance", "Other"), face.id], pins: face.contacts.map(c => ({from: c.id, to: c.id}))});
  const was = S.report(p, load(p, [cable]));
  assert.deepEqual(was.rows.map(r => [r.from.net, r.from.at]), [["SIG", [10, 10]], ["GND", [12, 10]], ["ID", [14, 10]]]);
  const next = (letter, pads, change = () => {}) => {
    R.newFrom(cable, a.id, {});
    const other = D.component("Plug " + letter, pads);
    cable.library.push(other);
    boardOf(cable).items[0].def = other.id;
    change(other.footprint.pads, boardOf(cable).items[0]);
    const q = copy(p);
    S.edit(q, {op: "update_revision", source: idOf(p, "source", "Cable"), revision: D.release(cable, letter)});
    return S.report(q, load(q, [cable]));
  };
  const turned = next("B", ["3", "2", "1"]);
  assert.deepEqual([turned.findings, turned.rows.map(r => [r.from.terminal, r.from.net, r.from.at])], [[], [["1", "SIG", [14, 10]], ["2", "GND", [12, 10]], ["3", "ID", [10, 10]]]]);
  assert.equal(S.changes(was, turned).length, 2, "the two contacts that moved are shown");
  assert.deepEqual(next("C", ["1", "2", "A"]).findings.map(f => [f.kind, f.reason, f.text]), [["contact-missing", "pad", "Lead: Cable P3 no longer has its pad on the board, and Other P3 no longer has its pad on the board."]]);

  // Several pads of one number are one contact on one net, and none when they are on several.
  const split = next("D", ["1", "2", "3", "3"]);
  assert.deepEqual([split.findings, split.rows[2].from.at], [[], [14, 10]]);
  const torn = next("E", ["1", "2", "3", "3"], (pads, part) => { delete part.pinNets["3"]; pads[2].net = "ID"; pads[3].net = "OTHER"; });
  assert.deepEqual(torn.findings.map(f => [f.kind, f.reason]), [["contact-missing", "nets"]]);
}

// ---- two branches of one product
{
  const M = globalThis.WaffleMerge3, d = demo, ours = copy(d.product), theirs = copy(d.product), extra = name => ({op: "add_board", name, project: D.about(d.card), pcb: boardOf(d.card).id, revision: d.revisions.card, variant: null});
  S.edit(ours, extra("Fifth")); S.edit(ours, {op: "set", id: d.mates[0], values: {name: "First bay"}});
  S.edit(theirs, extra("Sixth")); S.edit(theirs, {op: "set", id: d.instances.cards[3], values: {name: "Far right"}});
  const merged = M.merge(d.product, ours, theirs);
  assert.deepEqual(merged.conflicts, []);
  const model = S.read(merged.project), names = [...model.instances.values()].map(i => i.name);
  assert.deepEqual([model.problems, names.includes("Fifth") && names.includes("Sixth") && names.includes("Far right"), model.mates.get(d.mates[0]).name], [[], true, "First bay"]);
  // Two revisions chosen for one board are conflicts, one per field, and a mixture of the two is refused, not read.
  const source = sourceOf(d, "Card"), next = D.release((R.newFrom(d.card, d.revisions.card.id, {}), d.card), "C"), listed = d.card.revisions.map(ref);
  const [x, y] = [next, listed.find(r => r.letter === "B")].map(revision => { const p = copy(d.product); S.edit(p, {op: "update_revision", source, revision}); return p; });
  const {conflicts} = M.merge(d.product, x, y);
  assert.deepEqual(conflicts.map(c => c.path.slice(1).join(".")).sort(), ["revision.id", "revision.letter", "revision.root"]);
  row(x, source).revision.root = row(y, source).revision.root;
  assert.equal(only(S.report(x, d.children), "child-unavailable").reason, "revision-changed");
}
console.log("assembly: ok");
