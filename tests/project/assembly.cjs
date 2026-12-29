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
const edited = (d, ...ops) => { const p = copy(d.product); for (const op of ops) S.edit(p, op, D.load(p, d.owners)); return p; };
const reported = (d, ...ops) => { const p = edited(d, ...ops); return S.report(p, D.load(p, d.owners)); };
const without = (d, id) => new Map([...d.children].filter(([key]) => key !== D.keyOf(d.product, id)));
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

  // The rows have no order.
  const keys = Object.keys(demo.product), rows = keys.filter(k => k.startsWith("assembly."));
  for (let turn = 0; turn < rows.length; turn++) {
    const order = [...rows.slice(turn), ...rows.slice(0, turn)], p = {};
    if (turn % 2) order.reverse();
    for (const k of [...order, ...keys.filter(k => !rows.includes(k))]) p[k] = demo.product[k];
    assert.deepEqual(S.report(p, demo.children), base, "the same report in every order of the rows");
  }

  // The population without the ID spring of bay 3 opens exactly that contact.
  const missing = reported(demo, {op: "set", id: demo.instances.host, values: {variant: demo.noId}}), open = only(missing, "contact-open");
  assert.equal(missing.findings.length, 1);
  assert.deepEqual([open.severity, open.reason, globalThis.WaffleAssemblyFindings.isWaivable(open), open.text], ["Error", "unfitted", true, "Bay 3: Host Bay 3 P3 to Centre right P3 is open. Host Bay 3 P3 is not fitted."]);
  assert.deepEqual(open.ends.map(e => e.instance), [demo.instances.host, demo.instances.cards[2]]);
  assert.deepEqual(S.changes(base, missing).map(c => [c.mate, c.before.state, c.after.state]), [[demo.mates[2], "through", "open"]]);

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
  assert.deepEqual(S.edit(copy(demo.product), {...accept, instances: []}).keys, [], "no bay, no change");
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
  assert.deepEqual(S.trace(base, instances.host, "nothing"), {group: null, rows: [], wires: [], through: []});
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

  // contact-open: unmated (W6: grouped to one finding per connector with counts)
  const loose = reported(direct, set(wires.slice(0, 2)));
  assert.deepEqual([loose.findings.map(f => [f.kind, f.reason, f.text])], [[["contact-open", "unmated", "Host Bay 1: 2 of 3 contacts have a partner."], ["contact-open", "unmated", "Left: 2 of 3 contacts have a partner."]]]);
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
  // child-obsolete. A board of a project that has an assembly of its own is that board, and nothing else
  const d = D.build({harness: false});
  R.setStatus(d.card, d.revisions.card.id, "obsolete");
  R.newFrom(d.host, d.revisions.host.id, {});
  S.edit(d.host, {op: "add_board", name: "Inner", project: D.about(d.card), pcb: boardOf(d.card).id, revision: "working", variant: null});
  const r = reported(d, {op: "update_revision", source: sourceOf(d, "Host"), revision: D.release(d.host, "B")});
  assert.deepEqual(r.findings.map(f => [f.kind, f.severity, f.text]), [["child-obsolete", "Hint", "Card Rev A is obsolete."]]);
  assert.deepEqual([r.complete, S.select(d.product, d.children, {release: true}).missing.map(m => m.reason)], [true, []], "it is frozen, so a release can use it when there is a reason");
}

// ---- a child that cannot be read: one finding for the child, and its connections are unknown
{
  const card = sourceOf(demo, "Card"), changed = change => { const owner = copy(demo.card); change(owner); return new Map(demo.children).set(D.keyOf(demo.product, card), {owner}); };
  const damaged = changed(p => { for (const h of Object.keys(p.revisionStore)) if (h !== demo.revisions.card.root) delete p.revisionStore[h]; });
  const cases = [["not-read", without(demo, card)], ["not-found", new Map(demo.children).set(D.keyOf(demo.product, card), {missing: "not-found", text: "Card/Card.waffle"})], ["no-access", new Map(demo.children).set(D.keyOf(demo.product, card), {missing: "no-access"})],
    ["wrong-project", new Map(demo.children).set(D.keyOf(demo.product, card), {owner: demo.host})], ["revision-missing", changed(p => { p.revisions = p.revisions.filter(r => r.id !== demo.revisions.card.id); })],
    ["revision-changed", changed(p => { p.revisions.find(r => r.id === demo.revisions.card.id).root = "0".repeat(32); })], ["damaged", damaged],
    ["newer-format", changed(p => { p.revisionsUnavailable = [{id: demo.revisions.card.id, letter: "A", reason: "Made by a newer Waffle (waffle-revision-9)."}]; })]];
  const check = (reason, r) => {
    assert.equal(r.complete, false, reason + " is not a complete report");
    assert.deepEqual(r.findings.filter(f => f.severity !== "Hint").map(f => [f.kind, f.reason, f.severity, globalThis.WaffleAssemblyFindings.isWaivable(f)]), [["child-unavailable", reason, "Error", false]], JSON.stringify(r.findings));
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
  check("circle", S.report((p => { row(p, card).project.id = p.id; return p; })(copy(demo.product)), demo.children));
  const host = reported(demo, {op: "set", id: demo.instances.host, values: {variant: "gone"}});
  check("variant-missing", host);
  assert.equal(host.sources[0].status, "released", "the board itself was read");
}

// ---- rows that cannot be read
{
  const mate = "assembly." + demo.mates[0], broken = (key, value) => { const p = copy(demo.product); p[key] = value; return p; };
  const unreadable = (p, reason, text) => {
    const r = S.report(p, demo.children), f = only(r, "row-unreadable");
    assert.deepEqual([r.complete, f.reason, f.severity, globalThis.WaffleAssemblyFindings.isWaivable(f)], [false, reason, "Error", false]);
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

  // A later version puts what may be ignored into info, which stays on a row that is edited. Another field may change what is ordered.
  const later = broken(mate, {...demo.product[mate], info: {torque: 3}});
  S.edit(later, {op: "set", id: demo.mates[0], values: {name: "First"}});
  assert.deepEqual([later[mate].name, later[mate].info], ["First", {torque: 3}]);
  unreadable(broken(mate, {...demo.product[mate], torque: 3}), "newer", /^The connection Bay 1 was made by a newer Waffle\.$/);

  // An interface of a child that cannot be read
  const d = D.build({harness: false}), edge = "interface." + D.faceOf(d.card, "Edge").id;
  R.newFrom(d.card, d.revisions.card.id, {});
  d.card[edge].contacts = "text";
  const child = reported(d, {op: "update_revision", source: sourceOf(d, "Card"), revision: D.release(d.card, "B")});
  assert.deepEqual([child.complete, only(child, "row-unreadable").text, [...new Set(child.rows.map(x => x.state))]], [false, "Card: The interface Edge has a damaged list of contacts.", ["unknown"]]);
}

// ---- damage of every field of every row, and of a child's interface: always a report, and a problem where the row cannot be read
{
  const BAD = [undefined, null, "", "x", 7, true, [], {}, [null], [{}], ["x", null], {id: null}];
  const paths = (v, at = []) => v && typeof v === "object" ? [...(Array.isArray(v) ? [[...at, v.length]] : []), ...Object.entries(v).flatMap(([k, x]) => [[...at, k], ...paths(x, [...at, k])])] : [];
  // Every copy of a row with one field replaced or taken away, or with one more entry in a list.
  const damages = v => paths(v).flatMap(path => BAD.map(bad => {
    const out = copy(v), at = path.slice(0, -1).reduce((x, k) => x[k], out);
    if (bad === undefined && !Array.isArray(at)) delete at[path.at(-1)]; else at[path.at(-1)] = bad ?? null;
    return {out, path, bad};
  }));
  const d = D.build(), p = d.product, cards = d.instances.cards, {pins} = row(p, d.mates[0]), edge = D.faceOf(d.card, "Edge");
  S.edit(p, {op: "place", instance: cards[0], pose: {datum: null, on: {instance: d.instances.host, contact: pins[0].from}, at: [0, 0, 3], turn: [180, 0, 0]}});
  D.publish(p, "Kept", edge.contacts, {pcb: edge.pcb, project: d.card.id});
  const one = new Set();
  const rows = Object.keys(p).filter(k => /^(assembly|interface)\./.test(k)).filter(k => { const kind = p[k].type ?? "interface"; return !one.has(kind) && one.add(kind); });
  assert.equal(rows.length, 4, "one row of every kind");
  const unread = new Set(["type", "format", "from", "to", "pins", "contacts", "pcb", "project", "revision", "source"]);
  for (const key of rows) for (const {out, path, bad} of damages(p[key])) {
    const what = key + " " + path.join(".") + " = " + JSON.stringify(bad), q = {...p, [key]: out}, r = S.report(q, d.children);
    // A list with an entry that is no row, or without a field that is needed, is a damaged row.
    if (p[key].type === "source" && path[0] === "pcb") continue; // null is the whole product of that project
    if (bad === null && path.length > 1 && typeof path.at(-1) === "number" || bad === null && unread.has(path[0]) && path.length === 1) assert.ok(r.findings.some(f => f.kind === "row-unreadable") && !r.complete, what);
  }
  // The same in a child's interface, of its working design: only the child is read again.
  const face = "interface." + edge.id, live = copy(p);
  S.edit(live, {op: "update_revision", source: sourceOf(d, "Card"), revision: "working"});
  for (const {out, path, bad} of damages(d.card[face])) {
    const r = S.report(live, new Map(d.children).set(D.keyOf(live, sourceOf(d, "Card")), {owner: {...d.card, [face]: out}}));
    if (bad === null && ["contacts", "pcb"].includes(path[0]) && (path.length === 1 || path.length === 2)) assert.ok(r.findings.some(f => f.kind === "row-unreadable") && !r.complete, "child " + path.join("."));
  }
}

// ---- a source no installed board uses is said, and holds nothing up
{
  const spare = uuid(), p = copy(demo.product), card = sourceOf(demo, "Card");
  p["assembly." + spare] = {...row(p, card), name: "Spare", revision: {id: "gone", root: "0".repeat(32), letter: "Z"}};
  const r = S.report(p, new Map(demo.children).set(D.keyOf(p, spare), {missing: "not-found"}));
  assert.deepEqual([r.complete, only(r, "source-unused").severity, only(r, "source-unused").text, kinds(r).includes("child-unavailable"), r.sources.find(s => s.source === spare).status],
    [true, "Hint", "Spare Rev Z is not installed anywhere in this product.", false, "unused"]);
  assert.deepEqual(S.select(p, D.load(p, demo.owners)).missing, []);
  // Its board may be the row that cannot be read.
  p["assembly." + uuid()] = {format: S.ROW, type: "instance", name: 7};
  assert.deepEqual(kinds(S.report(p, D.load(p, demo.owners))).filter(k => k !== "child-newer"), ["row-unreadable"]);
}

// ---- a pad is one contact, whichever interface names it
{
  const d = D.build({harness: false}), {instances, mates} = d, edge = D.faceOf(d.card, "Edge");
  R.newFrom(d.card, d.revisions.card.id, {});
  D.publish(d.card, "All", edge.contacts.map(({id, ...c}) => c));
  const all = D.faceOf(d.card, "All"), revision = D.release(d.card, "B"), next = edited(d, {op: "update_revision", source: sourceOf(d, "Card"), revision});
  assert.deepEqual(kinds(S.report(next, D.load(next, d.owners))), [], "the pads of the second interface are connected through the first");
  // A second spring on one land, by its other name.
  const twice = copy(next), mate = row(next, mates[1]);
  S.edit(twice, {op: "set", id: mates[1], values: {to: [instances.cards[0], all.id], pins: mate.pins.map((w, k) => ({...w, to: all.contacts[k].id}))}});
  assert.deepEqual(S.report(twice, D.load(twice, d.owners)).findings.filter(f => f.kind === "contact-twice").map(f => f.text), ["P1", "P2", "P3"].map(n => "Left Edge " + n + " touches 2 contacts at once."));
  // Unmated pads are grouped to one finding per connector, and deduplicated across interfaces sharing the same pads.
  const loose = copy(next);
  S.edit(loose, {op: "remove", id: mates[0]});
  assert.equal(S.report(loose, D.load(loose, d.owners)).findings.filter(f => f.text.startsWith("Left ")).length, 1);
}

// ---- one lead made twice
{
  const {mates, product, children} = demo, bay = row(product, mates[1]), before = JSON.stringify(product), again = {op: "copy_pairing", mate: mates[0], to: [{name: "Again", from: bay.from, to: bay.to}]};
  assert.throws(() => S.edit(product, again, children), /^Error: The contacts of Again are already connected by Bay 2\.$/);
  assert.throws(() => S.edit(product, {op: "connect", name: "Again", from: bay.to, to: bay.from, pins: [{from: bay.pins[0].to, to: bay.pins[0].from}]}), /already connected by Bay 2/, "from the other side");
  assert.throws(() => S.edit(edited(demo, {op: "remove", id: mates[1]}), {...again, to: [...again.to, {...again.to[0], name: "Third"}]}, children), /The contacts of Third are already connected by Again/);
  assert.equal(JSON.stringify(product), before);
  // Two branches that both made it.
  const p = copy(product), twin = uuid();
  p["assembly." + twin] = {...copy(bay), name: "Bay two"};
  const found = S.report(p, children).findings.filter(f => f.kind === "contact-twice");
  assert.deepEqual([found.length, found[0].severity, globalThis.WaffleAssemblyFindings.isWaivable(found[0]), found[0].ends.length], [3, "Error", true, 2]);
  assert.match(found[0].text, /^Host Bay 2 P1 and Centre left P1 are connected 2 times, by Bay (2 and Bay two|two and Bay 2)\.$/);
}

// ---- the source an added board uses
{
  const card = demo.card, saved = {name: "Two", pcb: boardOf(card).id, variant: null}, at = path => ({id: card.id, name: card.name, path}), paths = p => [...S.read(p).sources.values()].map(s => s.project.path);
  const add = (p, path, revision, children) => S.edit(p, {op: "add_board", ...saved, project: at(path), revision}, children);
  const live = A.project("Live");
  for (const path of ["a/Card.waffle", "b/Card.waffle", "a/Card.waffle"]) add(live, path, "working");
  assert.deepEqual([paths(live), S.read(live).instances.size], [["a/Card.waffle", "b/Card.waffle"], 3], "the saved designs of two folders are two sources");
  // A revision is the same in both folders. Its row stays with a path that reads, and takes the new one otherwise.
  const pinned = () => { const p = A.project("Pinned"); add(p, "a/Card.waffle", demo.revisions.card); return p; }, source = p => [...S.read(p).sources.keys()][0];
  for (const [child, path] of [[{owner: card}, "a/Card.waffle"], [{missing: "not-found"}, "b/Card.waffle"], [{owner: {...card, revisions: []}}, "b/Card.waffle"]]) {
    const p = pinned();
    add(p, "b/Card.waffle", demo.revisions.card, new Map([[D.keyOf(p, source(p)), child]]));
    assert.deepEqual(paths(p), [path]);
  }
}

// ---- one call of edits on the server decodes a revision once, and asks for what later edits name
{
  require("../../mcp/assembly.js");
  const d = D.build(), H = globalThis.WaffleAssemblyHeadless.headless, Store = globalThis.WaffleRevisionStore, folder = globalThis.WaffleMCPFolder, p = d.product, path = "../Card/Card.waffle", key = "add:" + path;
  const ctx = {project: () => p, mutable: () => p, touched() {}}, ask = edits => H("assembly_sources", {edits}, ctx).sources, board = {op: "add_board", project: path, revision: "A", variant: null};
  let decoded = 0;
  globalThis.WaffleRevisionStore = {...Store, designOf: (...a) => { decoded++; return Store.designOf(...a); }};
  globalThis.WaffleMCPFolder = {child: () => ({owner: d.card})};
  try {
    const edits = Array.from({length: 5}, (_, k) => ({...board, name: "Card " + k}));
    ask(edits);
    H("assembly_child", {keys: [key]}, ctx);
    H("assembly_edit", {edits}, ctx);
    assert.equal(decoded, 1);
  } finally { globalThis.WaffleRevisionStore = Store; globalThis.WaffleMCPFolder = folder; }
  const find = (edits, id) => ask(edits).find(s => s.key === id), source = D.keyOf(p, sourceOf(d, "Card"));
  const renamed = find([{op: "set", id: "Card", name: "Port"}, {op: "set", id: "port", path: "../New/Card.waffle"}, {op: "update_revision", id: "Port", revision: "B"}], source);
  assert.deepEqual([renamed.path, renamed.revisions], ["../New/Card.waffle", [d.revisions.card.id, "B"]], "by the name an earlier edit gave");
  assert.deepEqual(find([{...board, name: "One"}, {op: "update_revision", id: "Card", revision: "B"}], key).revisions, ["A", "B"], "the source an earlier edit added");
  assert.deepEqual(ask([{op: "remove", id: "Left"}]), [], "removing reads nothing");
}

// ---- edits check first and change nothing when refused
{
  const p = copy(demo.product), before = JSON.stringify(p), {instances, mates} = demo, m = row(p, mates[0]);
  const refuse = (op, why) => { assert.throws(() => S.edit(p, op, demo.children), error => why.test(String(error)) && error.quiet, String(why)); // an answer, not an error for the log
    assert.equal(JSON.stringify(p), before); };
  refuse({op: "explode"}, /no assembly edit called explode/);
  refuse({op: "add_board", name: "Self", project: D.about(p), pcb: "x", revision: "working", variant: null}, /cannot contain itself/);
  refuse({op: "add_board", name: "Card", project: D.about(demo.card), pcb: boardOf(demo.card).id, revision: "working"}, /Choose a variant/);
  refuse({op: "set", id: "gone", values: {}}, /no row gone/);
  refuse({op: "set", id: mates[0], values: {type: "instance"}}, /cannot be changed/);
  refuse({op: "set", id: mates[0], values: {name: " "}}, /has no name/);
  refuse({op: "set", id: instances.host, values: {name: "Host ".repeat(100)}}, /^Error: The installed board Host Host .*… has a name of more than 160 characters\.$/);
  refuse({op: "set", id: mates[0], values: {harness: null}}, /not in its list/);
  refuse({op: "set", id: instances.host, values: {source: uuid()}}, /no longer in this product/);
  refuse({op: "connect", from: [uuid(), m.from[1]], to: m.to, pins: []}, /no installed board/);
  refuse({op: "connect", from: m.from, to: m.to, pins: [m.pins[0], m.pins[0]]}, /connected twice/);
  refuse({op: "copy_pairing", mate: mates[0], to: [{from: m.from, to: [instances.cards[1], m.from[1]]}]}, /cannot be read/);
  refuse({op: "place", instance: instances.host, pose: {datum: null, on: {instance: instances.host, contact: "x"}, at: [0, 0, 0], turn: [0, 0, 0]}}, /cannot stand on itself/);
  const [near, far] = instances.cards, upon = {datum: null, at: [0, 0, 0], turn: [0, 0, 0]}, ring = edited(demo, {op: "place", instance: near, pose: {...upon, on: {instance: far, contact: null}}});
  assert.throws(() => S.edit(ring, {op: "place", instance: far, pose: {...upon, on: {instance: near, contact: null}}}, demo.children), /cannot stand on a board that stands on it/);
  refuse({op: "update_revision", source: sourceOf(demo, "Card"), revision: {id: "x"}}, /does not name a revision/);
  const c = copy(demo.card), edge = D.faceOf(c, "Edge");
  assert.throws(() => D.publish(c, "Edge", [...edge.contacts, edge.contacts[0]]), /same name/);
  assert.throws(() => D.publish(c, "Edge", [{...edge.contacts[0], ownerId: "gone"}]), /not on this board/);

  const changed = copy(p);
  S.edit(changed, {op: "connect", id: mates[0], from: m.from, to: m.to, pins: m.pins.slice(1), harness: m.harness});
  assert.deepEqual([row(changed, mates[0]).name, row(changed, mates[0]).pins.length], [m.name, m.pins.length - 1], "a connection keeps its name when none is given");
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
  const forked = S.read(p).instances.get(d.instances.cards[3]).source, r = S.report(p, new Map(d.children).set(D.keyOf(p, forked), {owner: fork}));
  assert.deepEqual([r.complete, r.rows.filter(x => x.from.name === "P1").map(x => x.to.net)], [true, ["SIG", "SIG", "SIG", "FORKED"]]);
  assert.equal(only(S.report(p, new Map(d.children).set(D.keyOf(p, forked), {owner: d.card})), "child-unavailable").reason, "revision-missing", "the other folder with that ID");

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
  // One row is one answer: two revisions of one board, or a new place and an offset from the old one, are a conflict and no mixture.
  const source = sourceOf(d, "Card"), next = D.release((R.newFrom(d.card, d.revisions.card.id, {}), d.card), "C"), listed = d.card.revisions.map(ref);
  const [x, y] = [next, listed.find(r => r.letter === "B")].map(revision => { const p = copy(d.product); S.edit(p, {op: "update_revision", source, revision}); return p; });
  const {conflicts} = M.merge(d.product, x, y);
  assert.deepEqual(conflicts.map(c => [c.path, c.fields, c.name]), [[["assembly." + source], ["revision"], "Card"]]);
  const left = d.instances.cards[0], placed = pose => { const p = copy(d.product); S.edit(p, {op: "place", instance: left, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0], ...pose}}); return p; };
  const on = placed({on: {instance: d.instances.host, contact: null}}), at = placed({at: [5, 5, 5]});
  S.edit(at, {op: "set", id: left, values: {name: "Far left"}});
  const both = M.merge(placed({}), on, at), asTheirs = M.resolve(both, {[both.conflicts[0].id]: "theirs"});
  assert.deepEqual(both.conflicts.map(c => c.fields), [["pose"]]);
  assert.deepEqual([row(both.project, left), row(asTheirs, left)], [{...row(on, left), name: "Far left"}, row(at, left)], "each choice is one side's place, and the new name stays with both");
  row(x, source).revision.root = row(y, source).revision.root;
  assert.equal(only(S.report(x, D.load(x, d.owners)), "child-unavailable").reason, "revision-changed");
}

// ---- same-board incompatible supply short routed through another board (A:+5V -> B:BUS -> A:GND)
{
  const bA = D.project("BoardA", [D.land("1", 5, 5, "+5V"), D.land("2", 15, 5, "GND")], [], 30);
  const bB = D.project("BoardB", [D.land("1", 5, 5, "BUS"), D.land("2", 15, 5, "BUS")], [], 30);
  D.publish(bA, "J1", [D.contact("P1", "", boardOf(bA).items[0].id), D.contact("P2", "", boardOf(bA).items[1].id)]);
  D.publish(bB, "J1", [D.contact("P1", "", boardOf(bB).items[0].id), D.contact("P2", "", boardOf(bB).items[1].id)]);
  const rA = D.release(bA, "A"), rB = D.release(bB, "A"), sp = A.project("SupplyShort");
  S.edit(sp, {op: "add_board", name: "A", project: D.about(bA), pcb: boardOf(bA).id, revision: rA, variant: null});
  S.edit(sp, {op: "add_board", name: "B", project: D.about(bB), pcb: boardOf(bB).id, revision: rB, variant: null});
  const iA = D.idOf(sp, "instance", "A"), iB = D.idOf(sp, "instance", "B"), fA = D.faceOf(bA, "J1"), fB = D.faceOf(bB, "J1");
  S.edit(sp, {op: "connect", name: "Link", from: [iA, fA.id], to: [iB, fB.id], pins: [{from: fA.contacts[0].id, to: fB.contacts[0].id}, {from: fA.contacts[1].id, to: fB.contacts[1].id}]});
  const sRep = S.report(sp, D.load(sp, [bA, bB]));
  assert.ok(sRep.findings.some(f => f.kind === "supply" && f.severity === "Error" && /\+5V/.test(f.text) && /GND/.test(f.text)),
    "same-board supply short through another board emits blocking supply Error: " + JSON.stringify(sRep.findings));
}
console.log("assembly: ok");
