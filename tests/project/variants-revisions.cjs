"use strict";
// Assembly variants + board revisions as one feature (app/packages/history-diff-merge/revisions.js, app/packages/editor-tools/variants.js):
// the revision model and its content-addressed store, native folder revisions, outputs per
// variant (BOM, pick and place, assembly drawing, STEP) and per revision (title block, {rev}),
// the released read-only gate, compare between revisions, and the headless commands.
const assert = require("node:assert/strict"), fs = require("node:fs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup",
  "board-shape", "rigid-flex", "zip", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "variants", "bom", "step-export", "kicad-export", "kicad-schematic", "ipc2581", "panel",
  "waivers", "drc-waivers", "output-jobs", "release", "sch-objects", "hierarchy", "sch-appearance", "diff",
  "legacy-command-contract", "commands-headless", "source-file", "sexpr", "translator-provenance", "format-2-codec", "format-2-upgrades", "format-2-units",
  "format-2-values", "format-2-model", "revisions", "proposal", "atrium-api", "scripting"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, V = WaffleVariants, RV = WaffleRevisions;
const example = () => WaffleParts.example();
const part = (doc, ref) => doc.items.find(i => i.kind === "part" && i.ref === ref);
const key = (p, ref) => V.keyOf(part(p.documents[0], ref));
const date = new Date(Date.UTC(2026, 10, 19, 12, 0, 0));

// Two designs are the same design (the visual diff finds nothing): a snapshot is read back through the native reader.
const same = (a, b) => WaffleDiff.compare(a, b, {validate: false, geometry: false}).summary.identical;
// Rev b shares every run of lines Rev a stored that it did not change: the runs it adds hold an edited object, or the
// manifest rows that name the revision.
function assertRunReuse(p, beforeStore, a, b, editedIds) {
  const afterStore = p.revisionStore, after = RV.reach(afterStore, b.root), runs = hashes => [...hashes].filter(h => afterStore[h]?.[0] === "r" || beforeStore[h]?.[0] === "r");
  const shared = runs(RV.reach(beforeStore, a.root)).filter(h => after.has(h));
  const added = runs(after).filter(h => !Object.hasOwn(beforeStore, h));
  assert.ok(shared.length > 0, "the new revision shares the runs it did not change");
  // An edited line can move the cut after it (the cut is the line's own hash), so the next run may change too.
  assert.ok(added.length >= editedIds.length && added.length <= 2 * editedIds.length + 2, added.length + " runs added for " + editedIds.length + " edits");
  for (const id of editedIds) assert.ok(added.some(h => afterStore[h].includes(id)), "the edited object " + id + " is in a new run");
  assert.ok(added.some(h => afterStore[h].includes("revision")), "and the manifest rows that name the revision");
}

require("../support/async-suite.cjs")(async () => {
  // A merge may retain two releases labelled A. A status change belongs to exactly one of them.
  {
    const q = example(), other = A.clone(q);
    const left = RV.freeze(q, {date}), right = RV.freeze(other, {date});
    q.revisions.push(right);
    Object.assign(q.revisionStore, other.revisionStore);
    A.validate(q);
    assert.throws(() => RV.setStatus(q, "A", "obsolete"), /ambiguous/);
    WaffleCommandsHeadless.run(q, "set_revision_status", {revision: right.id, status: "obsolete"});
    assert.deepEqual([q.revision.status, left.status, right.status], ["released", "released", "obsolete"]);
    RV.setStatus(q, left.id, "obsolete");
    assert.equal(q.revision.status, "obsolete");
    delete q.revision.id;
    RV.setStatus(q, right.id, "released");
    assert.equal(q.revision.status, "obsolete", "an ambiguous old label cannot identify the working release");
    q.revisions.pop();
    RV.setStatus(q, left.id, "released");
    assert.equal(q.revision.status, "released", "an unambiguous older release still follows its entry");
  }
  // Work held from a design under no revision follows it into its first draft and no other.
  {
    const PS = WaffleProjectSession, letters = p => RV.list(p).map(r => r.letter + ":" + r.status);
    const open = p => {
      const s = PS.create(p, p.documents[0].id);
      const host = {activeProjectId: () => s.id, session: () => s, projectEpoch: () => s.projectEpoch, project: () => s.project,
        currentId: () => s.current, doc: () => s.project.documents[0], edit: fn => fn()};
      const held = PS.holdDraft(host), command = PS.command(host);
      return {host, current: () => { const same = !!held(); assert.equal(command.isCurrent(), same, "an editor and a command agree"); return same; }};
    };
    const p = example(), {host, current} = open(p), untracked = WaffleRevisionRecord.draftState(p);
    const first = RV.start(p, {date}), tracked = PS.holdDraft(host);
    assert.ok(current(), "starting revisions opens no other draft");
    assert.deepEqual([untracked, WaffleRevisionRecord.draftState(p)].map(s => WaffleRevisionRecord.returnsToDraft(s, p)), [false, true],
      "the design from before the first draft is not that draft's");
    RV.newFrom(p, null, {date});
    assert.ok(!current() && !tracked(), "a second draft is another one");
    RV.switchTo(p, first.id, {date});
    assert.deepEqual([current(), tracked() !== null], [false, true], "only work held on the draft is current when it is opened again");
    const q = example(), releasing = open(q);
    RV.freeze(q, {date});
    assert.ok(releasing.current(), "a release keeps the draft");
    delete q.revision;
    const elsewhere = open(q);
    RV.newFrom(q, "A", {date});
    assert.ok(!elsewhere.current(), "a draft from a stored revision replaces the design");
    assert.deepEqual(letters(q), ["A:released", "B:draft"], "which is parked under its first ID");
    // Older projects have a working record without an ID.
    const old = example(); old.revision = {letter: "A", status: "draft"};
    const older = open(old);
    RV.relabel(old, "working", "C");
    const relabelled = open(old);
    RV.freeze(old, {date});
    RV.setStatus(old, old.revision.id, "obsolete");
    assert.ok(old.revision.id && older.current() && relabelled.current(), "a label, a release and its status leave the same draft");
    old.revision = {letter: "D", status: "draft"};
    assert.ok(!older.current(), "another revision without an ID is another draft");
  }
  // Independent selections at each level. A repeated source shares work, while
  // every physical position retains its own quantity and local designators.
  {
    const S = WaffleProjectSelection, instrument = A.project("Instrument"), main = A.project("Main"), card = example();
    const compact = V.create(instrument, {name: "Compact"}), low = V.create(main, {name: "Lite"});
    const lite = V.create(card, {name: "Lite"});
    V.setParts(card, lite.id, [key(card, "U1")], {fitted: false});
    V.setActive(card, lite.id);
    const a = RV.freeze(card, {date});
    RV.newFrom(card);
    part(card.documents[0], "R1").value = "22k";
    const b = RV.freeze(card, {date});
    RV.newFrom(card);
    const original = JSON.stringify(card);
    const root = {project: instrument, variant: compact.id};
    const child = {id: "main", project: main, variant: low.id};
    const links = version => ({owner}) => owner === instrument ? [child] : owner === main
      ? ["left", "right", "spare"].map(id => ({id, project: card, revision: version, variant: id === "spare" ? lite.id : null}))
      : [];
    const before = S.resolve(root, {children: links(a.id)}), after = S.resolve(root, {children: links(b.id)});
    assert.deepEqual(before.map(s => s.variant?.id ?? null), [compact.id, low.id, null, null, lite.id]);
    assert.equal(before[2].project, before[3].project, "the same state is resolved once");
    assert.equal(before[2].project.documents, before[4].project.documents, "one decoded snapshot across variants");
    assert.equal(part(before[2].project.documents[0], "R1").value, part(RV.designOf(card, a.id).documents[0], "R1").value);
    assert.equal(part(after[3].project.documents[0], "R1").value, "22k");
    const pairs = S.pairs(before, after);
    const repeated = pairs.find(g => g.positions.length === 3);
    const slots = [["main", "left"], ["main", "right"], ["main", "spare"]];
    assert.deepEqual(repeated.positions.map(x => x.path), slots);
    const swapped = S.resolve(root, {children: s => links(a.id)(s).map(l => l.id === "left" ? {...l, variant: lite.id} : l)});
    const unchanged = S.pairs(before, swapped).find(g => g.positions.length === 3);
    assert.ok(same(unchanged.before, unchanged.after));
    assert.deepEqual(unchanged.positions.filter(o => o.beforeVariant !== o.afterVariant),
      [{path: ["main", "left"], beforeVariant: null, afterVariant: lite.id}]);
    assert.ok(!same(repeated.before, repeated.after), "one compared source change affects both positions");
    const separate = S.pairs(before.slice(0, 3), after.slice(0, 2).concat(after.slice(3)));
    assert.deepEqual(separate.filter(g => !g.after).flatMap(g => g.positions.map(o => o.path)), [["main", "left"]]);
    assert.equal(separate.filter(g => !g.before).flatMap(g => g.positions).length, 2);

    const bill = RV.bom(instrument, {variant: compact.id, children: links(a.id)});
    const qty = RV.bom(card, {revision: a.id}).parts;
    assert.equal(bill.parts, 3 * qty - 1);
    assert.deepEqual(bill.lines.flatMap(l => l.occurrences).filter(o => o.ref === "U1").map(o => o.path), slots.slice(0, 2));
    assert.deepEqual(bill.notFittedOccurrences.filter(o => o.ref === "U1"), [{path: ["main", "spare"], ref: "U1"}]);
    assert.equal(RV.bom(card, {revision: a.id}).variant, null, "frozen snapshots never borrow a live active choice");
    assert.equal(RV.bom(card, {revision: "working"}).variant.id, lite.id);
    const frozen = args => WaffleCommandsHeadless.run(card, "variant_bom", {revision: a.id, ...args});
    const base = frozen({});
    assert.equal(base.variant, "base design");
    assert.deepEqual(frozen({variant: null}), base);
    assert.deepEqual(frozen({variant: ""}), base);
    const chosen = frozen({variant: lite.id});
    assert.equal(chosen.total, base.total - 1);
    assert.deepEqual(chosen.not_fitted, ["U1"]);
    assert.deepEqual(frozen({variant: "Lite"}), chosen);
    assert.equal(WaffleCommandsHeadless.run(card, "variant_bom", {}).variant, "Lite");
    const live = A.clone(card);
    V.setActive(live, null);
    V.setParts(live, lite.id, [key(live, "U1")], {fitted: true});
    assert.deepEqual(WaffleCommandsHeadless.run(live, "variant_bom", {revision: a.id, variant: lite.id}), chosen);
    const hasChip = s => WaffleSTEP.model(s.project, s.project.documents[1].id).parts.some(p => p.ref === "U1");
    assert.ok(hasChip(before[2]) && !hasChip(before[4]));
    const job = WaffleOutputJobs.run(before[4].project, {name: "Pinned base", outputs: [{kind: "pnp", options: {variant: null}}]}, {date});
    assert.ok(job.files.some(f => /\bU1\b/.test(typeof f.data === "string" ? f.data : new TextDecoder().decode(f.data))), "a saved output override still chooses base");
    assert.equal(JSON.stringify(card), original, "no selection updates another session's project");

    const pin = {id: "card", project: card, revision: a.id, variant: null};
    const inspect = (patch, release = true) => S.resolve(root, {release, children: s => s.owner === instrument ? [{...pin, ...patch}] : []});
    assert.equal(inspect({})[1].revision.root, a.root);
    for (const revision of ["working", a.letter, null]) assert.throws(() => inspect({revision}), /released revision ID/);
    for (const variant of [undefined, "Lite"]) assert.throws(() => inspect({variant}), /variant ID/);
    assert.throws(() => inspect({revision: {...a, root: b.root}}), /snapshot/);
    assert.throws(() => inspect({revision: "missing"}, false), /no revision/);
    assert.throws(() => inspect({variant: "missing"}, false), /no assembly variant/);
    assert.throws(() => inspect({project: null}), /Missing project/);
    assert.throws(() => S.resolve(root, {children: () => [child, child]}), /unique ID/);
    assert.throws(() => S.resolve(root, {children: s => s.owner === instrument ? [child] : [{...root, id:"back"}]}), /cycle/);
    assert.throws(() => S.resolve(root, {children: () => [{id: "reopened", project: {...instrument}}]}), /cycle/);
    const chain = Array.from({length: 200}, (_, i) => ({id: String(i), project: A.project("Stage")}));
    assert.equal(S.resolve(chain[0], {children: s => chain.slice(s.path.length + 1, s.path.length + 2)}).length, chain.length);

    // A parked draft stays selectable by ID alongside the open draft, but
    // releasing the assembly still requires a released revision of each card.
    const first = RV.working(card).id, second = RV.newFrom(card, null, {date}).id;
    part(card.documents[0], "R1").value = "33k";
    RV.newFrom(card, null, {date});
    part(card.documents[0], "R1").value = "47k";
    const drafts = S.resolve(root, {children: s => s.owner === instrument
      ? [{...pin, id: "one", revision: first}, {...pin, id: "two", revision: second}, {...pin, id: "live", revision: "working"}] : []});
    assert.deepEqual(drafts.slice(1).map(s => s.revision?.id ?? null), [first, second, null]);
    assert.deepEqual(drafts.slice(1).map(s => part(s.project.documents[0], "R1").value), ["22k", "33k", "47k"]);
    assert.throws(() => inspect({revision: first}), /released revision ID/);
    const forged = A.clone(card), mislabelled = RV.find(forged, first);
    mislabelled.status = "released";
    assert.throws(() => inspect({project: forged, revision: {id: first, root: mislabelled.root}}), /not released/i);
    card.revisionsUnavailable = [{id: b.id, reason: "missing pack"}];
    assert.throws(() => RV.bom(instrument, {children: links(b.id)}), /missing pack/);
  }

  // Compare each occurrence with a direct leaf collection. Paths that look identical
  // when joined must stay distinct, even when the same card and carrier repeat.
  {
    const root = A.project("Rack"), carrier = A.project("Carrier"), card = example();
    const lite = V.create(card, {name:"Lite"}), pro = V.create(card, {name:"Pro"});
    pro.id = "Lite"; // An exact ID wins over another variant's name.
    V.setParts(card, lite.id, [key(card, "U1")], {fitted:false});
    V.setParts(card, pro.id, [key(card, "R1")], {fitted:false});
    V.setActive(card, lite.id);
    const revision = RV.freeze(card, {date}).id, frozen = RV.designOf(card, revision);
    RV.newFrom(card);
    part(card.documents[0], "R2").value = "470k";
    const choices = [
      [{}, card, lite.id], [{variant:null}, card, null],
      [{revision}, frozen, null], [{revision, variant:"Lite"}, frozen, pro]
    ].map(([options, source, variant]) => {
      const {parts, dnp} = WaffleBOM.collect(source, {variant});
      return {options, expected: [...parts.map(e => [e.ref, e.comment]), ...dnp.map(e => [e.ref])]};
    });
    for (const left of choices) for (const right of choices) {
      const slots = [["a/b", "c", left], ["a", "b/c", right]];
      const bill = order => RV.bom(root, {children: s => {
        if (s.owner === root) return order.map(([id]) => ({id, project:carrier}));
        if (s.owner !== carrier) return [];
        const [, id, choice] = slots.find(([parent]) => parent === s.path[0]);
        return [{id, project:card, ...choice.options}];
      }});
      const result = bill(slots);
      assert.deepEqual(bill([...slots].reverse()), result);
      const rows = result.lines.flatMap(l => l.occurrences.map(o => [o.path, [o.ref, l.comment]]));
      for (const o of result.notFittedOccurrences) rows.push([o.path, [o.ref]]);
      const expected = slots.flatMap(([a, b, choice]) => choice.expected.map(row => [[a, b], row]));
      const sorted = entries => entries.map(row => JSON.stringify(row)).sort();
      assert.deepEqual(sorted(rows), sorted(expected));
    }
  }

  // A part number is scoped to its manufacturer, even across repeated placements.
  {
    const parent = A.project("Instrument");
    const placements = ["Alpha", "Beta"].map(id => {
      const project = example(), source = V.create(project, {name: "Source"});
      V.setParts(project, source.id, [key(project, "R1")], {params: {Manufacturer: id, MPN: "Shared-123"}});
      V.setParts(project, source.id, [key(project, "U1")], {fitted: false});
      return {id, project, variant: source.id, revision: RV.freeze(project, {date}).id};
    });
    placements.push({...placements[0], id: "Spare"});
    const combined = links => RV.bom(parent, {release: true, children: s => s.owner === parent ? links : []});
    const bill = combined(placements);
    assert.deepEqual(bill.lines.filter(l => l.mpn === "Shared-123").map(l => [l.manufacturer, l.quantity]),
      [["Alpha", 2], ["Beta", 1]]);
    assert.deepEqual(combined([...placements].reverse()), bill);
  }

  // ------------------------------------------------------------ hashing and letters
  assert.equal(RV.sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(RV.sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(RV.sha256("Ω µ 😀"), "598b851eaefcf3b4a2c4abc1247b2a15b92bd3a1e6da3e5d5a3ba6bfc0a62010", "multi-byte text hashes as UTF-8");
  assert.equal(RV.sha256("a".repeat(1000)), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3");
  assert.deepEqual([0, 1, 7, 8, 19, 20, 21].map(RV.letterAt), ["A", "B", "H", "J", "Y", "AA", "AB"], "I, O, Q, S, X and Z are skipped");
  // The next label, whichever revision is the working one: letters, numbers in any order, and patterns such as 1.1 and A-1.
  {
    const labelled = (working, frozen, legacy = []) => ({revision: working ? {letter: working, status: "draft"} : undefined,
      revisions: frozen.map((letter, i) => ({id: "r" + i, letter, status: "released", root: "0".repeat(32)})),
      ...(legacy.length ? {releaseDescriptors: legacy.map((letter, i) => ({id: "old" + i, letter}))} : {})});
    for (const [working, frozen, next, legacy] of [
      [null, [], "A"], ["A", [], "B"], ["B", ["1", "A"], "C"], ["Y", ["W"], "AA"],
      ["3", ["1", "2"], "4"], ["2", ["1", "3"], "4"], ["1", ["3", "2"], "4"], ["9", ["10"], "11"],
      ["1.1", [], "1.2"], ["1.2", ["1.10", "1.9"], "1.11"], ["1.9", ["2.1"], "2.2"], ["A-1", [], "A-2"], ["A.9", ["A.8"], "A.10"],
      ["B", [], "D", ["C"]], [null, [], "2", ["1"]]]) {
      const q = labelled(working, frozen, legacy);
      assert.equal(RV.nextLetter(q), next, JSON.stringify({working, frozen, legacy}));
      assert.equal(RV.start({...q, revision: undefined}, {letter: next}).letter, next, "the next label is free: " + next);
    }
    assert.throws(() => RV.start(labelled(null, [], ["C"]), {letter: "c"}), /Rev C already exists.*\(D\)/, "a release saved by an older Waffle keeps its letter");
  }

  // ------------------------------------------------------------ model: start, freeze, store
  // Array chunk boundaries depend on item IDs. Use the archived Sensor board so the
  // two edits address the same chunks on every run.
  const p = A.validate(require("../support/native-cad.cjs").nativeCAD("sample-sensor"));
  assert.equal(RV.working(p), null);
  assert.equal(WaffleRevisionRecord.locked(p), false);
  assert.equal(RV.nextLetter(p), "A");
  assert.deepEqual(RV.fields(p), {});
  RV.start(p, {notes: "First board", date});
  const {id: openId, ...open} = RV.working(p);
  assert.ok(openId, "the open draft has its own id");
  assert.deepEqual(open, {letter: "A", status: "draft", date: "2026-11-19", notes: "First board"});
  assert.throws(() => RV.start(p), /started already/);
  assert.equal(RV.fields(p).Revision, "A");
  assert.equal(RV.fields(p).RevisionStatus, "Draft");
  const designBefore = A.clone(RV.frozenDesign(p, date));
  const a = RV.freeze(p, {date, time: date});
  assert.equal(a.letter, "A"); assert.equal(a.status, "released"); assert.equal(a.date, "2026-11-19");
  assert.ok(WaffleRevisionRecord.locked(p), "a released working revision is locked");
  assert.equal(p.revision.status, "released");
  assert.ok(/^[0-9a-f]{32}$/.test(a.root));
  RV.validate(p);
  A.validate(p);
  const storeA = RV.storeStats(p);
  assert.equal(storeA.chunks, a.stored.chunks);
  assert.ok(storeA.chunks > 3, "the design is split into chunks");
  // The snapshot reads back as the design (its native files, read by the native reader), verified chunk by chunk.
  assert.ok(same(RV.designOf(p, "A"), designBefore));
  assert.ok(same(RV.designOf(p, a.id), designBefore));
  {
    const snap = RV.decode(p.revisionStore, a.root);
    const kinds = [...snap.files.keys()].map(f => f.replace(/.*\./, "."));
    assert.deepEqual([...new Set(kinds)].sort(), [".waffle", ".wlib", ".wpcb", ".wsch"], "a manifest, its documents and its libraries");
    assert.equal(kinds.filter(k => k === ".wlib").length, p.library.length);
    assert.ok(!new TextDecoder().decode(snap.files.get(snap.manifestPath)).includes("boardRevision."), "a snapshot holds no revision");
  }
  assert.ok(!("revisions" in RV.designOf(p, "A")) && !("revisionStore" in RV.designOf(p, "A")), "snapshots hold the design only");
  // A snapshot is read as a project of its own format version: a reader whose native format is a later minor raises it
  // with the registered upgrades (format-2-upgrades.js), as it raises an old project's members.
  {
    const raised = WaffleFormat2Upgrades.create("2.1", [["2.0", value => ({...value,
      records: value.records.map(row => row.kind === "part" && typeof row.ref === "string" ? {...row, ref: row.ref + "-up"} : row)})]]);
    const snap = RV.decode(p.revisionStore, a.root);
    const design = WaffleFormat2Model.projectOfFiles(snap.files, snap.manifestPath, {upgrades: raised});
    assert.ok(part(design.documents.find(d => d.kind === "pcb"), "R1-up"), "the upgrade raised the board's parts");
    assert.ok(part(RV.designOf(p, "A").documents.find(d => d.kind === "pcb"), "R1"), "this build reads its own version as it is");
  }
  // Damage is reported, never shown as the design.
  {
    const q = A.clone(p), h = Object.keys(q.revisionStore).find(k => q.revisionStore[k][0] === "r" && q.revisionStore[k].includes("R1"));
    q.revisionStore[h] = q.revisionStore[h].replace("R1", "R9");
    assert.throws(() => RV.designOf(q, "A"), /damaged/);
    delete q.revisionStore[h];
    assert.throws(() => RV.designOf(q, "A"), /missing a chunk/);
  }
  // Freezing twice, or reusing a letter, is refused.
  assert.throws(() => RV.freeze(p), /already released/);
  assert.throws(() => RV.setNotes(p, "x"), /frozen/);

  // ------------------------------------------------------------ new revision and efficient storage
  assert.throws(() => RV.newFrom(p, null, {letter: "A"}), /already exists/);
  const b = RV.newFrom(p, null, {notes: "Swap R2", date});
  assert.deepEqual({letter: b.letter, status: b.status, from: b.from}, {letter: "B", status: "draft", from: "A"});
  assert.equal(WaffleRevisionRecord.locked(p), false, "the next revision is editable");
  const boardR2 = part(p.documents[1], "R2"), sheetR2 = part(p.documents[0], "R2");
  boardR2.x += 2.54;
  sheetR2.value = "4.7k";
  const afterEdit = A.clone(RV.frozenDesign(p, date)), previousStore = {...p.revisionStore};
  const bytesBefore = RV.storeStats(p).bytes;
  const rb = RV.freeze(p, {date});
  const added = RV.storeStats(p).bytes - bytesBefore;
  assert.ok(rb.stored.chunks < storeA.chunks, "Rev B stores only the chunks it changed (" + rb.stored.chunks + " of " + storeA.chunks + ")");
  assert.ok(added < storeA.bytes / 2, "Rev B adds " + added + " bytes, not a full copy (" + storeA.bytes + ")");
  assert.ok(same(RV.designOf(p, "A"), designBefore));
  assert.ok(same(RV.designOf(p, "B"), afterEdit));
  assert.ok(!same(RV.designOf(p, "A"), afterEdit), "Rev B has its own design");
  assertRunReuse(p, previousStore, a, rb, [boardR2.id, sheetR2.id]);
  // Both 2 and REV2 are valid labels. Compare the selected design through the command as well as by ID.
  {
    const q = example(), first = RV.freeze(q, {letter: "2", date});
    RV.newFrom(q, null, {letter: "REV2", date});
    part(q.documents[0], "R2").value = "4.7k";
    const second = RV.freeze(q, {date});
    const compare = after => RV.headless("compare_revisions", q, {before: first.id, after});
    assert.ok(compare("REV2").total > 0);
    assert.equal(require("../support/native-cad.cjs").nativeRoundTrip(p, rb.id).revision.letter, "B");
    assert.deepEqual(compare(" rev2 "), compare(second.id));
    for (const ref of ["Rev 2", "revision2", "Revision 2"]) assert.equal(RV.find(q, ref), first);
    assert.equal(RV.find(q, {id: "deleted", letter: "REV2"}), null);
    const draft = {...first, id: "REV2", status: "draft"};
    q.revisions.push(draft);
    assert.equal(RV.find(q, "REV2"), draft, "an exact ID wins over a different entry's label");
    assert.throws(() => compare("2"), /ambiguous/);
    assert.throws(() => RV.newFrom(q, "Rev 2"), /ambiguous/);
    assert.equal(RV.find(q, first.id), first);
    draft.letter = "rev2";
    assert.equal(RV.find(q, "Rev REV2"), second, "exact label case wins over a folded match");
    assert.throws(() => compare("Rev2"), /ambiguous/);
  }
  // The open draft participates in the same ID and literal lookup as parked drafts.
  {
    const q = example();
    RV.start(q, {letter: "2", date});
    const open = RV.newFrom(q, null, {letter: "REV2", date}), parked = q.revisions[0];
    part(q.documents[0], "U1").dnp = true;
    const run = (name, revision) => WaffleCommandsHeadless.run(q, name, {revision});
    const live = run("variant_bom");
    assert.equal(live.total, 6);
    assert.equal(run("variant_bom", "Rev 2").total, 7);
    for (const ref of ["REV2", " rev2 ", "Revision REV2", open.id, {id: open.id}, {letter: "REV2"}]) {
      assert.deepEqual(run("variant_bom", ref), live);
      for (const name of ["delete_revision", "switch_revision"]) assert.throws(() => run(name, ref), /open draft/);
    }
    assert.throws(() => run("variant_bom", {id: open.id, root: parked.root}), /no longer matches/);
    assert.deepEqual(q.revisions, [parked]);
    open.id = "2";
    assert.deepEqual(run("variant_bom", "2"), live, "the open ID wins over a parked label");
    assert.deepEqual(run("delete_revision", parked.id), {deleted: "2"});
  }
  // Big boards: moving one track costs a few chunks.
  {
    const big = A.clone(p);
    const board = big.documents[1];
    for (let i = 0; i < 4000; i++) board.items.push({id: "t" + i, kind: "track", layer: "Top", width: 0.2, net: "N" + (i % 50), points: [[i * 0.1, 0], [i * 0.1, 5]]});
    delete big.revision; delete big.revisions; delete big.revisionStore;
    RV.start(big, {date});
    const oldDesign = A.clone(RV.frozenDesign(big, date)), r1 = RV.freeze(big, {date});
    const oldStore = {...big.revisionStore};
    RV.newFrom(big, null, {date});
    const track = board.items.find(item => item.id === "t2000");
    track.points = [[1, 1], [2, 2]];
    const newDesign = A.clone(RV.frozenDesign(big, date)), r2 = RV.freeze(big, {date});
    assert.ok(r2.stored.chunks <= 8, "one changed track: " + r2.stored.chunks + " chunks (of " + r1.stored.chunks + ")");
    assert.ok(r2.stored.bytes < r1.stored.bytes / 20);
    assert.ok(same(RV.designOf(big, r1.id), oldDesign));
    assert.ok(same(RV.designOf(big, r2.id), newDesign));
    assertRunReuse(big, oldStore, r1, r2, [track.id]);
  }

  // ------------------------------------------------------------ status, obsolete, start from an older revision
  RV.setStatus(p, "A", "obsolete");
  assert.equal(RV.find(p, "A").status, "obsolete");
  assert.throws(() => RV.setStatus(p, "A", "draft"), /released or obsolete/);
  RV.setStatus(p, "A", "released");
  RV.newFrom(p, null, {date});
  assert.equal(RV.working(p).letter, "C");
  part(p.documents[0], "R1").value = "draft edit";
  // A new draft from Rev A parks Rev C with its edit; nothing is discarded.
  RV.newFrom(p, "A", {date});
  assert.deepEqual([RV.working(p).letter, RV.working(p).from], ["D", "A"], "a new draft starts from Rev A");
  assert.equal(part(p.documents[0], "R1").value, part(example().documents[0], "R1").value, "Rev A's design is back");
  assert.equal(part(p.documents[0], "R2").value, part(example().documents[0], "R2").value);
  assert.equal(RV.find(p, "C").status, "draft", "Rev C is parked");
  assert.equal(part(RV.designOf(p, "C").documents[0], "R1").value, "draft edit", "with its edit");
  assert.equal(RV.list(p).length, 3, "history is kept");
  A.validate(p);
  assert.equal(RV.gc(p), 0, "nothing unreferenced");
  {
    const q = A.clone(p); q.revisions.pop(); assert.ok(RV.gc(q) > 0, "gc drops chunks only Rev B used"); RV.designOf(q, "A");
  }
  // A folder project reads the chunks on demand: until then the revisions are valid, and reading or freezing one says so.
  {
    const q = A.clone(p); delete q.revisionStore;
    RV.validate(q);
    for (const f of [() => RV.designOf(q, "A"), () => RV.compare(q, "A"), () => RV.newFrom(q, "A"), () => RV.newFrom(q), () => RV.switchTo(q, "C"), () => RV.freeze(q), () => RV.packPlan(q)])
      assert.throws(f, /not loaded yet/);
  }
  // What a save writes: the chunks no kept pack holds; a pack less than half live is dropped and its live chunks rewritten.
  {
    const line = (q, h) => h.length + q.revisionStore[h].length + 2;
    const packOf = (q, hashes) => ({ref: {sha256: RV.sha256(hashes.join()), mediaType: "application/vnd.waffle.revision-chunks+gzip",
      byteLength: hashes.reduce((n, h) => n + line(q, h), 0)}, hashes});
    const kept = plan => ({chunks: plan.chunks, keep: plan.keep, drop: plan.drop});
    const first = RV.packPlan(p);
    const live = new Set(); for (const r of RV.list(p)) RV.reach(p.revisionStore, r.root, live);
    assert.deepEqual(first.chunks.map(([h]) => h), [...live].sort());
    assert.deepEqual([first.keep, first.drop], [[], []]);
    const saved = Object.freeze(packOf(p, first.chunks.map(([h]) => h)));
    assert.deepEqual(kept(RV.packPlan(p, [saved])), {chunks: [], keep: [saved.ref], drop: []}, "nothing new: the pack stays and nothing is written");
    // Each revision is told the packs it reads.
    assert.deepEqual(Object.values(RV.packPlan(p, [saved]).entries), RV.list(p).map(() => ({keep: [saved.ref.sha256], fresh: false})));
    assert.deepEqual(Object.values(first.entries), RV.list(p).map(() => ({keep: [], fresh: true})));
    // Rev B goes (its chunks die): the saved pack keeps more than half its bytes live, so it stays.
    const q = A.clone(p); q.revisions.pop(); RV.gc(q);
    assert.deepEqual(kept(RV.packPlan(q, [saved])), {chunks: [], keep: [saved.ref], drop: []});
    // A pack that is mostly dead goes, and its live chunks move into the save's new pack.
    const extra = Object.keys(p.revisionStore).slice(0, 3), withDead = A.clone(p), dead = [];
    for (let i = 0; i < 40; i++) { const t = "v" + JSON.stringify("dead " + i + " ".repeat(2000)); const h = RV.chunkHash(t); withDead.revisionStore[h] = t; dead.push(h); }
    const mostlyDead = packOf(withDead, [...extra, ...dead]);
    const plan = RV.packPlan(withDead, [mostlyDead]);
    assert.deepEqual([plan.keep, plan.drop], [[], [mostlyDead.ref]]);
    assert.deepEqual(plan.chunks.map(([h]) => h), [...live].sort(), "every live chunk is in the new pack");
    // A chunk a revision reaches but the store lacks: nothing is planned, so no manifest names a revision no pack holds.
    const broken = A.clone(p); delete broken.revisionStore[RV.list(p)[0].root];
    assert.throws(() => RV.packPlan(broken, [saved]), /missing a chunk/);
  }

  // Repacking a scattered revision retires its old packs. Feed the retained index into
  // a second save, just as a folder session does before the next reopen.
  {
    const q = Waffle.project("Scattered", []);
    q.documents = Array.from({length: 20}, (_, i) => Waffle.sheet("pcb", "Board " + i));
    RV.freeze(q, {date});
    const chunks = RV.packPlan(q).chunks, stage = rows => WaffleFormat2Model.stageRevisionPacks({payloads: new Map()}, rows);
    const split = Array.from({length: 32}, (_, i) => stage(chunks.filter((_, j) => j % 32 === i))[0]);
    const repack = RV.packPlan(q, split), next = stage(repack.chunks);
    assert.equal(next.length, 1);
    assert.deepEqual(repack.drop, split.map(pack => pack.ref));
    const retained = split.filter(pack => repack.keep.includes(pack.ref)).concat(next);
    assert.deepEqual(RV.packPlan(q, retained).chunks, [], "an unchanged second save writes no new packs");
  }

  // ------------------------------------------------------------ several drafts at once
  {
    const q = example();
    RV.start(q, {letter: "1", date}); RV.freeze(q, {date});
    // A save after every operation (folder-project.js revisionPlan): the packs it lists hold every chunk a revision
    // needs, also after an undo (the entries go back; the chunks, outside the undo journal, stay).
    let packs = [];
    const save = () => {
      const plan = RV.packPlan(q, packs), keep = new Set(plan.keep.map(r => r.sha256));
      packs = packs.filter(x => keep.has(x.ref.sha256));
      if (plan.chunks.length) packs.push({ref: {sha256: RV.sha256(plan.chunks.map(([h]) => h).join()) + RV.sha256("x"), mediaType: "application/vnd.waffle.revision-chunks",
        byteLength: plan.chunks.reduce((n, [h, t]) => n + h.length + t.length + 2, 0)}, hashes: plan.chunks.map(([h]) => h)});
      const saved = new Set(packs.flatMap(x => x.hashes)), store = Object.fromEntries([...saved].map(h => [h, q.revisionStore[h]]));
      for (const r of RV.list(q)) RV.reach(store, r.root, new Set(), true);
      for (const r of RV.list(q)) RV.designOf({...q, revisionStore: store}, r.id);
      RV.validate(q);
    };
    save();
    const r1 = part(q.documents[0], "R1"), value = () => part(q.documents[0], "R1").value;
    RV.newFrom(q, null, {date}); r1.value = "two"; save();
    const two = RV.working(q).id;
    RV.newFrom(q, null, {date}); save();
    assert.deepEqual([RV.working(q).letter, RV.find(q, "2").status, value()], ["3", "draft", "two"], "a new draft parks the open one and copies its design");
    part(q.documents[0], "R1").value = "three";
    const sheet = q.documents[0], untouched = part(sheet, "R2");
    q.name = "Renamed board";
    const before = A.clone(q);
    RV.switchTo(q, "2"); save();
    assert.deepEqual([RV.working(q).letter, RV.working(q).id, value()], ["2", two, "two"], "the parked draft opens with its own design and id");
    assert.deepEqual([RV.find(q, "3").status, part(RV.designOf(q, "3").documents[0], "R1").value], ["draft", "three"], "and the other is parked with its edit");
    assert.equal(q.name, "Renamed board", "the project keeps its own name");
    assert.equal(q.id, before.id);
    assert.ok(q.documents[0] === sheet && part(sheet, "R2") === untouched, "what did not change stays the same object (the undo journal records the difference)");
    assert.equal(RV.nextLetter(q), "4");
    assert.throws(() => RV.switchTo(q, "1"), /not a draft/);
    assert.throws(() => RV.relabel(q, "working", "3"), /already exists/);
    RV.relabel(q, "working", "2.1"); assert.equal(RV.working(q).letter, "2.1");
    RV.relabel(q, "3", "3.1"); assert.equal(RV.find(q, "3.1").status, "draft"); RV.relabel(q, "3.1", "3"); RV.relabel(q, "working", "2");
    assert.throws(() => RV.relabel(q, "1", "9"), /not a draft/);
    // Compare two drafts, and a draft with a released revision.
    const c = RV.compare(q, "3", "working");
    assert.deepEqual([part(c.before.documents[0], "R1").value, part(c.after.documents[0], "R1").value, c.from.startsWith("Rev 3 · Draft"), c.to], ["three", "two", true, "Rev 2 (open draft)"]);
    assert.ok(!WaffleDiff.compare(RV.designOf(q, "1"), RV.designOf(q, "3"), {validate: false}).summary.identical);
    // An undo of the switch: the entries and the open draft go back; the store keeps its chunks.
    const undone = A.clone(before); undone.revisionStore = q.revisionStore; Object.assign(q, undone);
    for (const k of Object.keys(q)) if (!(k in undone)) delete q[k];
    save();
    assert.deepEqual([RV.working(q).letter, value()], ["3", "three"]);
    RV.switchTo(q, "2"); save();
    // Release a parked draft where it is (its own design), then the open one; delete a draft.
    RV.newFrom(q, null, {date}); save();
    assert.equal(RV.working(q).letter, "4");
    const r3 = RV.freezeEntry(q, "3", {date, notes: "Bench"}); save();
    assert.deepEqual([r3.status, r3.notes, RV.designOf(q, "3").revision.status, part(RV.designOf(q, "3").documents[0], "R1").value], ["released", "Bench", "released", "three"]);
    assert.throws(() => RV.freezeEntry(q, "3"), /not a draft/);
    assert.throws(() => RV.remove(q, "3"), /not a draft/);
    assert.equal(RV.remove(q, "2").letter, "2"); save();
    assert.throws(() => RV.switchTo(q, "2"), /no revision 2/);
    RV.freeze(q, {date}); save();
    assert.deepEqual(RV.list(q).map(r => r.letter + " " + r.status), ["1 released", "3 released", "4 released"]);
    assert.equal(RV.nextLetter(q), "5");
    // The same through the headless commands (MCP run_command).
    RV.headless("new_revision", q, {});
    assert.deepEqual(RV.headless("new_revision", q, {notes: "Second"}), {before: "5 (draft)", working: "6", status: "draft", from: "5", parked: "5"});
    assert.deepEqual(RV.headless("switch_revision", q, {revision: "5"}), {working: "5", status: "draft", parked: "6"});
    assert.deepEqual(RV.headless("list_revisions", q, {}).revisions.filter(r => r.status === "draft").map(r => r.letter), ["6"]);
    assert.deepEqual(RV.headless("delete_revision", q, {revision: "6"}), {deleted: "6"});
    RV.headless("new_revision", q, {});
    const rel = RV.headless("release_revision", q, {revision: "5", overrides: []});
    assert.deepEqual([rel.revision, rel.status, RV.working(q).letter], ["5", "released", "7"],
      "a parked draft is released where it is and the open one stays open; a deleted draft leaves a gap: the series goes on past its label");
    // Second review of the drafts (P2, P3): a refusal is quiet (a user's input, never a crash); the open draft named
    // is said to be open, and release_revision names it to release it; a refused label parks nothing; the label mark
    // goes back with Undo of a new draft; a draft from a deleted draft says so.
    {
      const k = A.clone(q), open = RV.working(k).letter;
      const refusal = (() => { try { RV.relabel(k, "working", "no good!"); } catch (error) { return error; } })();
      assert.equal(refusal.quiet, true, "a refused label is a quiet error");
      assert.throws(() => RV.switchTo(k, open), new RegExp("Rev " + open + " is the open draft"));
      assert.throws(() => RV.headless("switch_revision", k, {revision: open}), /is the open draft/);
      const before = JSON.stringify(k.revisions);
      assert.throws(() => RV.newFrom(k, null, {letter: "5"}), /already exists/);
      assert.equal(JSON.stringify(k.revisions), before, "a refused label parks nothing");
      const prior = A.clone(k.revision), made = RV.newFrom(k, open, {});
      assert.equal(made.from, open, "new_revision from the open draft starts from its design");
      assert.equal(made.fromId, prior.id);
      RV.remove(k, prior.id);
      assert.equal(RV.fromLabel(k, RV.working(k)), "a deleted draft", "its origin is gone");
      const next = RV.nextLetter(k);
      k.revision = prior; // Undo of the new draft brings back the record it replaced, and with it the mark it had
      assert.notEqual(RV.nextLetter(k), next);
      const named = RV.headless("release_revision", A.clone(q), {revision: open, overrides: []});
      assert.equal(named.revision, open, "release_revision naming the open draft releases it");
    }
    save();
    // A parked draft's chunks gone (its pack missing): it is unavailable; it can still be deleted, not opened.
    RV.headless("new_revision", q, {});
    const parked = RV.list(q).find(r => r.status === "draft");
    q.revisionsUnavailable = [{id: parked.id, letter: parked.letter, reason: "its frozen copy is missing."}];
    assert.throws(() => RV.switchTo(q, parked.letter), /unavailable: its frozen copy is missing/);
    assert.throws(() => RV.newFrom(q, parked.letter), /unavailable/);
    RV.remove(q, parked.letter); delete q.revisionsUnavailable; save();
    // The history rule holds for drafts too: a draft may go or change, a released revision may not.
    RV.checkHistory([{...parked}], []);
    assert.throws(() => RV.checkHistory(RV.list(q).filter(r => r.status === "released"), []), /never deleted/);
  }

  // ------------------------------------------------------------ the rule every writer keeps (review P1)
  {
    const before = A.clone(p.revisions), change = fn => { const after = A.clone(before); fn(after); return () => RV.checkHistory(before, after); };
    assert.throws(change(x => x.splice(0)), /never deleted/, "a released revision cannot be removed");
    assert.throws(change(x => { x[0].letter = "Q"; }), /frozen: only its status/);
    assert.throws(change(x => { x[0].notes = "rewritten"; }), /frozen: only its status/);
    assert.throws(change(x => { x[0].root = "f".repeat(32); }), /frozen: only its status/);
    assert.throws(change(x => { x[0].status = "draft"; }), /frozen: only its status/);
    change(x => { x[0].status = "obsolete"; })();
    change(x => { x.push({id: "new", letter: "Z", status: "released", root: "0".repeat(32)}); })();
    assert.throws(() => RV.checkChunks({["0".repeat(32)]: "v1"}), /not named by its content/);
    RV.checkChunks({[RV.chunkHash("v1")]: "v1"});
    // A proposal that deletes or rewrites one is refused before anything is written.
    require(require("../support/app-source-paths.cjs").appFile("proposal.js")); const P = globalThis.WaffleProposal;
    // A release is applied as AI review and Git merge apply one once it is confirmed: as reviewed, which lets it lock the design.
    const reviewed = (q, proposal, options) => P.applyReviewed(q, proposal, {validate: A.validate, edit: fn => fn(), ...options});
    // A working draft must never overwrite the release whose ID it borrowed.
    {
      const q = example(), release = RV.freeze(q, {date});
      RV.newFrom(q);
      const bad = A.clone(q), before = RV.canon(q);
      bad.revision.id = release.id;
      const {proposal} = P.build(q, bad), duplicate = /open draft.*unique id/i;
      assert.throws(() => A.validate(bad), duplicate);
      assert.throws(() => P.inspect(proposal, q), duplicate);
      assert.throws(() => P.applyChecked(q, proposal, {validate: A.validate}), duplicate);
      assert.equal(RV.canon(q), before);
      assert.throws(() => RV.newFrom(bad), duplicate);
      assert.throws(() => RV.freeze(bad, {date}), duplicate);
      assert.deepEqual(bad.revisions, q.revisions);
    }
    for (const edit of [q => { q.revisions = []; }, q => { q.revisions[0].letter = "Q"; }, q => { q.revisions[0].root = "f".repeat(32); }]) {
      const q = A.clone(p), after = A.clone(p); edit(after);
      const ops = P.diff(q, after);
      assert.ok(ops.length, "the proposal has an edit");
      assert.throws(() => P.apply(q, {format: "atrium-ai", version: 2, project: q.name, ops}), /never deleted|frozen: only its status/);
      assert.equal(RV.canon(q.revisions), RV.canon(p.revisions), "nothing was written");
    }
    // ...even with the chunks not read yet (a folder project).
    {
      const q = A.clone(p); delete q.revisionStore;
      const after = A.clone(q); after.revisions[0].root = "f".repeat(32);
      assert.throws(() => P.apply(q, {format: "atrium-ai", version: 2, project: q.name, ops: P.diff(q, after)}), /frozen: only its status/);
    }
    // A first parked draft binds a legacy project. The selection must include the matching owner.
    {
      const draft = example();
      delete draft.id;
      RV.start(draft, {date});
      const parked = A.clone(draft), original = JSON.stringify(draft);
      RV.newFrom(parked);
      const {proposal} = P.build(draft, parked);
      const select = proposal.ops.flatMap((op, i) => op.path[0] === "id" ? [] : [i]);
      const apply = (proposal, select) => P.applyChecked(draft, proposal, {select, validate: A.validate});
      assert.throws(() => apply(proposal, select), /project ID/);
      const foreign = {...parked, id: A.id()};
      assert.throws(() => apply(P.build(draft, foreign).proposal), /different project/);
      assert.equal(JSON.stringify(draft), original);
      apply(proposal);
      assert.equal(RV.designOf(draft, "A").id, parked.id);
      assert.doesNotThrow(() => WaffleFormat2Model.fromEditor(draft));
      RV.freeze(draft, {date});
      RV.newFrom(draft);
      const updated = {...draft, id: A.id()};
      assert.throws(() => apply(P.build(draft, updated).proposal), /project ID|protected field/);
      assert.equal(RV.designOf(draft, "B").id, parked.id);
    }
    // An older release with the same label need not have its pack loaded. Only the new ID is being released.
    {
      const draft = example();
      RV.start(draft, {date});
      const released = A.clone(draft);
      RV.freeze(released, {date});
      const old = {...released.revisions[0], id:"old", root:"f".repeat(32)};
      draft.revisions = [old];
      released.revisions.unshift(old);
      const stale = A.clone(released);
      stale.revision.id = old.id;
      assert.throws(() => P.applyChecked(draft, P.build(draft, stale).proposal, {validate:A.validate}), /needs its frozen copy/);
      reviewed(draft, P.build(draft, released).proposal);
      assert.deepEqual(draft, released);
    }
    // Older drafts can lack an ID. Their first release must include the assigned ID and the full title block.
    {
      const draft = example();
      RV.start(draft, {date});
      delete draft.revision.id;
      A.validate(draft);
      const released = A.clone(draft);
      part(released.documents[0], "R1").value = "88k";
      RV.freeze(released, {date: "2026-11-20", notes: "Production"});
      const {proposal} = P.build(draft, released);
      const modified = A.clone(released);
      modified.revisions[0].notes = "Changed after release";
      assert.throws(() => P.applyChecked(draft, P.build(draft, modified).proposal, {validate:A.validate}), /does not match its frozen copy/);
      for (const field of ["id", "date", "notes"]) {
        const omit = op => op.path.join(".") === "revision." + field || field === "id" && op.target === "item";
        const select = proposal.ops.flatMap((op, i) => omit(op) ? [] : [i]);
        assert.throws(() => P.applyChecked(draft, proposal, {select, validate: A.validate}), /frozen copy/);
        assert.equal(WaffleRevisionRecord.locked(draft), false);
      }
      reviewed(draft, proposal);
      assert.deepEqual(draft.revision, RV.designOf(draft, "A").revision);
      // History and the open release change status together, even without a legacy working ID. A proposal to a
      // released design is refused by the lock first, and no caller lifts it for one (revision operations edit the
      // project directly): these lift it by hand to hold the revision checks behind it as unit coverage.
      for (const legacy of [false, true]) {
        const open = A.clone(draft), unlocked = fn => WaffleRevisionRecord.allow(fn, open);
        if (legacy) delete open.revision.id;
        for (const field of ["date","notes","from","fromId"]) {
          const changed = A.clone(open);
          changed.revision[field] = field === "date" ? "2026-12-01" : "Changed";
          assert.throws(() => unlocked(() => P.applyChecked(open, P.build(open,changed).proposal, {validate:A.validate})), /frozen copy/);
          assert.equal(open.revision[field],draft.revision[field]);
        }
        const obsolete = A.clone(open);
        RV.setStatus(obsolete, "A", "obsolete");
        const change = P.build(open, obsolete).proposal;
        assert.throws(() => P.applyChecked(open, change, {validate:A.validate}), /Rev A is released and read-only/);
        for (const field of ["revision", "revisions"]) {
          const select = change.ops.flatMap((op, i) => op.path[0] === field ? [i] : []);
          assert.throws(() => unlocked(() => P.applyChecked(open, change, {select, validate:A.validate})), /frozen copy/);
          assert.equal(open.revision.status, "released");
          assert.equal(open.revisions[0].status, "released");
        }
        unlocked(() => P.applyChecked(open, change, {validate:A.validate}));
        assert.deepEqual(open, obsolete);
      }
    }
    // #655: accepting just the status of a release must never lock a draft without its frozen copy.
    {
      const draft = A.clone(p), released = A.clone(p);
      RV.freeze(released, {date});
      const {proposal} = P.build(draft, released);
      const status = proposal.ops.findIndex(o => o.path?.join(".") === "revision.status");
      assert.ok(status >= 0);
      const only = {...proposal, ops: [proposal.ops[status]]};
      // Preview, staging and application work before the history extension has loaded.
      delete globalThis.WaffleRevisions;
      try {
        assert.throws(() => P.inspect(only, draft), /frozen copy/);
        assert.throws(() => P.prepare(draft, only, A.validate), /frozen copy/);
        assert.throws(() => P.applyChecked(draft, proposal, {select: [status], validate: A.validate}), /frozen copy/);
        const wrongId = A.clone(released);
        wrongId.revision.id = "other-release";
        assert.throws(() => P.inspect(P.build(draft, wrongId).proposal, draft), /frozen copy/);
        assert.throws(() => P.applyChecked(A.clone(released), P.build(released, wrongId).proposal, {validate: A.validate}), /frozen copy/);
        const corrupt = A.clone(draft);
        corrupt.revisionStore[corrupt.revisions[0].root] += "changed";
        assert.throws(() => P.apply(draft, P.build(draft, corrupt).proposal), /not named by its content/);
        const copy = A.clone(draft);
        P.apply(copy, proposal);
        assert.ok(same(WaffleRevisionStore.designOf(copy, copy.revision.letter), released));
      } finally {
        globalThis.WaffleRevisions = RV;
      }
      const fields = proposal.ops.flatMap((op, i) => op.path[0] === "revisionStore" ? [] : [i]);
      assert.throws(() => P.apply(draft, proposal, {select: fields}), /missing a chunk/);
      assert.throws(() => P.apply(draft, proposal, {select: fields.filter(i => i !== status)}), /missing a chunk/);
      // A file chunk is reachable and has a valid hash, but it isn't a snapshot.
      const wrong = A.clone(released);
      wrong.revisions.at(-1).root = Object.keys(wrong.revisionStore).find(h => wrong.revisionStore[h][0] === "f");
      assert.throws(() => P.applyChecked(draft, P.build(draft, wrong).proposal, {validate: A.validate}), /frozen copy/);
      // A valid manifest and every reachable chunk still don't prove its board file is present.
      const incomplete = A.clone(p), files = WaffleFormat2Model.revisionFiles(RV.frozenDesign(incomplete, date));
      files.files = files.files.filter(file => !file.path.endsWith(".wpcb"));
      const entry = RV.freeze(incomplete, {date, files});
      assert.equal(RV.snapshotReadable(incomplete.revisionStore, entry.root), null);
      const missing = P.build(draft, incomplete).proposal;
      assert.throws(() => P.inspect(missing, draft), /\.wpcb is missing/);
      assert.throws(() => P.applyChecked(draft, missing, {validate: A.validate}), /\.wpcb is missing/);
      // Omitting just the status would leave a draft that can never be released under its own letter.
      const select = proposal.ops.map((_, i) => i).filter(i => i !== status);
      assert.throws(() => P.applyChecked(draft, proposal, {select, validate: A.validate}), /still a draft/);
      const clash = A.clone(released);
      clash.revision = {...draft.revision, letter: draft.revision.letter.toLowerCase()};
      assert.throws(() => P.prepare(draft, P.build(draft, clash).proposal, A.validate), /still a draft/);
      assert.deepEqual(draft, p);
      // Valid chunks can still describe another board if the move is omitted or the draft drifted.
      const moved = A.clone(draft), chip = q => q.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "U1");
      chip(moved).x += 3;
      RV.freeze(moved, {date, notes:"Approved"});
      const plan = P.build(draft, moved).proposal, mismatch = /does not match its frozen copy/;
      const releaseOnly = plan.ops.flatMap((op, i) => P.revisionEdit(op) ? [i] : []);
      const metadata = releaseOnly.filter(i => plan.ops[i].path[1] !== "notes");
      assert.throws(() => P.applyChecked(draft, plan, {select:metadata, validate:A.validate}), mismatch);
      const truncated = {...plan, ops: plan.ops.filter(P.revisionEdit)};
      assert.throws(() => P.inspect(truncated, draft), mismatch);
      assert.throws(() => P.prepare(draft, truncated, A.validate), mismatch);
      assert.throws(() => P.applyChecked(draft, plan, {select: releaseOnly, validate: A.validate}), mismatch);
      assert.deepEqual(draft, p);
      const drift = A.clone(draft);
      chip(drift).y += 1;
      assert.throws(() => P.apply(drift, plan), mismatch);
      assert.equal(WaffleRevisionRecord.locked(drift), false);
      const complete = A.clone(draft);
      const stale = {op:"set", target:"item", document:draft.documents[0].id, id:"gone", path:["meta","k"], after:1};
      const mixed = {...plan, ops:[...plan.ops, stale]};
      assert.equal(reviewed(complete, mixed, {select:plan.ops.map((_, i) => i)}), plan.ops.length,
        "the release preview never forks deselected stale owners");
      assert.equal(chip(complete).x, chip(RV.designOf(complete, complete.revision)).x);
      // A reviewed proposal can release one revision and start the next draft; unreviewed, it is refused as the release
      // alone is (the history seals at the release either way).
      const next = A.clone(released), other = A.clone(draft);
      RV.newFrom(next, null, {date});
      const releaseAndNext = P.build(other, next).proposal, unreviewed = A.clone(draft);
      assert.throws(() => P.applyChecked(unreviewed, releaseAndNext, {validate: A.validate, edit: fn => fn()}),
        {message: "Rev " + released.revision.letter + " is released and read-only. Start a new revision to edit it."});
      reviewed(other, releaseAndNext);
      assert.deepEqual(other.revision, next.revision);
      assert.ok(same(RV.designOf(other, released.revision.letter), released));
      reviewed(draft, proposal);
      assert.ok(same(RV.designOf(draft, draft.revision.letter), released));
    }
    // A parked draft released by its status alone (no release time, no checks, a frozen copy that still says Draft) is
    // refused; its complete release (freezeEntry) is accepted.
    {
      const base = A.clone(p);
      RV.newFrom(base, null, {date}); RV.newFrom(base, null, {date}); // a parked draft and an open one
      const parked = RV.list(base).find(r => r.status === "draft");
      assert.ok(parked, "a parked draft");
      const flipped = A.clone(base); RV.find(flipped, parked.id).status = "released";
      assert.throws(() => P.applyChecked(A.clone(base), P.build(base, flipped).proposal, {validate: A.validate}), /frozen copy is not released/);
      const whole = A.clone(base); RV.freezeEntry(whole, parked.id, {date});
      for (const field of ["letter", "date", "from", "fromId", "notes"]) {
        const changed = A.clone(whole);
        RV.find(changed, parked.id)[field] = "Z";
        assert.throws(() => P.applyChecked(base, P.build(base, changed).proposal, {validate:A.validate}), /does not match its frozen copy/);
      }
      const q = A.clone(base), parkedRelease = P.build(base, whole).proposal;
      assert.throws(() => P.applyChecked(A.clone(base), parkedRelease, {validate: A.validate}), /is released and read-only/, "unreviewed");
      reviewed(q, parkedRelease);
      assert.equal(RV.find(q, parked.id).status, "released");
      assert.equal(RV.designOf(q, parked.id).revision.status, "released", "its frozen copy says released");
    }
    // A kept draft's free label is stored as every writer stores it ("z " is Rev Z), and a design the project already
    // holds is not kept again.
    {
      const q = A.clone(p);
      RV.newFrom(q, null, {date});
      q.documents[0].name += " kept";
      const files = WaffleFormat2Model.revisionFiles(RV.frozenDesign(q, date));
      const kept = RV.keepDraft(q, files, {record: {letter: "z "}});
      assert.equal(kept.letter, "Z");
      assert.equal(RV.keepDraft(q, files, {record: {letter: "y"}}), null, "the same design is not kept twice");
    }
    // Deleting just the snapshot of a release would leave the same unreadable, locked project.
    {
      const draft = A.clone(p), broken = A.clone(p);
      delete broken.revisionStore[broken.revisions[0].root];
      const {proposal} = P.build(draft, broken);
      assert.throws(() => P.applyChecked(draft, proposal, {validate: A.validate}), /missing a chunk/);
      assert.deepEqual(draft, p);
    }
    // Obsolete through a proposal is allowed.
    {
      const q = A.clone(p), after = A.clone(p); after.revisions[0].status = "obsolete";
      P.apply(q, {format: "atrium-ai", version: 2, project: q.name, ops: P.diff(q, after)});
      assert.equal(q.revisions[0].status, "obsolete");
    }
  }
  // What the window found unreadable, and bytes waiting for a save, are no proposal's to set (review 2, P1).
  {
    require(require("../support/app-source-paths.cjs").appFile("proposal.js"));
    const P = globalThis.WaffleProposal;
    for (const field of ["revisionsUnavailable", "revisionAssets"]) {
      const q = A.clone(p), after = A.clone(p); after[field] = field === "revisionAssets" ? {"assets/x": {mediaType: "image/png", data: ""}} : [{key: "boardRevision.Z", value: {}}];
      assert.throws(() => P.apply(q, {format: "atrium-ai", version: 2, project: q.name, ops: P.diff(q, after)}), /protected field/, field);
    }
  }
  // An edit that releases a revision seals Undo, so a proposal, a merge or a restore that would make one says so in its
  // confirmation first: each finds the letters it releases (fourth review of #577, P3).
  {
    require(require("../support/app-source-paths.cjs").appFile("proposal.js"));
    require(require("../support/app-source-paths.cjs").appFile("history-edits.js"));
    const P = globalThis.WaffleProposal, H = globalThis.WaffleHistoryEdits;
    const before = A.clone(p), after = A.clone(p), released = after.revisions.find(r => r.status === "released");
    assert.ok(released, "the fixture holds a released revision");
    after.revisions.push({...A.clone(released), id: "rev-merged", letter: "M"});
    assert.deepEqual(RV.releasesAdded(before.revisions, after.revisions), ["M"]);
    assert.deepEqual(RV.releasesAdded(after.revisions, after.revisions), [], "nothing new, nothing sealed");
    assert.deepEqual(RV.releasesAdded(before.revisions, [...before.revisions, {...A.clone(released), id: "d", letter: "N", status: "draft"}]), [], "a draft seals nothing");
    const proposal = {format: "atrium-ai", version: 2, project: before.name, ops: P.diff(before, after)};
    assert.deepEqual(P.releasesAdded(before, proposal), ["M"], "a proposal that brings it");
    assert.deepEqual(P.releasesAdded(before, proposal, []), [], "unless that change is left out");
    assert.deepEqual(H.releasesAdded(before, H.plan(before, after)), ["M"], "a restore that brings it");
    assert.deepEqual(H.releasesAdded(before, H.plan(before, before)), []);
  }
  // A native line longer than a chunk may be (a 9 Mi-character line): stored as pieces, read back as the line, and the
  // store stays valid and packs (third review of #577).
  {
    let text = ""; for (let i = 0; text.length < 9 * 1048576; i++) text += i.toString(36) + " ";
    const long = JSON.stringify({kind: "note", id: "n", text});
    const file = {path: "Big.wsch", bytes: new TextEncoder().encode('{"kind":"schematic","id":"s"}\n' + long + "\nshort\n")};
    const enc = RV.encode({manifestPath: "P.waffle", files: [file, {path: "P.waffle", bytes: new TextEncoder().encode("{}\n")}], refs: []}, {});
    assert.ok([...enc.chunks.values()].every(t => t.length <= RV.LIMIT.chunk), "no chunk over the limit");
    assert.ok([...enc.chunks.values()].filter(t => t[0] === "p").length >= 8, "the long line is in pieces");
    const back = RV.decode(Object.fromEntries(enc.chunks), enc.root);
    assert.equal(new TextDecoder().decode(back.files.get("Big.wsch")), new TextDecoder().decode(file.bytes));
    const q = {revisions: [{id: "r", letter: "A", status: "released", root: enc.root}], revisionStore: Object.fromEntries(enc.chunks)};
    RV.validate(q);
    const plan = RV.packPlan(q, []), packs = WaffleFormat2Model.stageRevisionPacks({payloads: new Map(), models: new Map()}, plan.chunks);
    assert.ok(packs.length >= 1, "it packs");
  }
  // Pieces are cut in UTF-16 code units, never between the halves of a surrogate pair: through a real pack (written as
  // a save writes it, read back as a reader does), every line comes back byte for byte (fourth review of #577, P1).
  {
    const M = WaffleFormat2Model, PIECE = 1 << 20, utf8 = new TextEncoder(), emoji = "\u{1F600}";
    const roundTrip = (label, text) => {
      const bytes = utf8.encode(text), files = [{path: "P.waffle", bytes: utf8.encode("{}\n")}, {path: "Big.wsch", bytes}];
      const enc = RV.encode({manifestPath: "P.waffle", files, refs: []}, {});
      const state = {payloads: new Map(), models: new Map()}, packs = M.stageRevisionPacks(state, [...enc.chunks]), store = {};
      for (const pack of packs) {
        Object.assign(store, M.revisionPackChunks(state.payloads.get(M.assetPath(pack.ref)).bytes, pack.ref));
      }
      assert.deepEqual(Buffer.from(RV.decode(store, enc.root).files.get("Big.wsch")), Buffer.from(bytes), label + " comes back byte for byte");
      return {enc, packs, state};
    };
    for (let at = PIECE - 3; at <= PIECE + 2; at++) {
      roundTrip("an emoji at code unit " + at, "x".repeat(at) + emoji + "x".repeat(100) + "\n");
      roundTrip("a line of emoji after " + (at - PIECE + 3) + " units", "x".repeat(at - PIECE + 3) + emoji.repeat(PIECE / 2 + 7) + "\n");
    }
    roundTrip("a 2-byte character at the cut", "x".repeat(PIECE - 1) + "\u00e9" + "x".repeat(100) + "\n");
    // Packs are bounded in UTF-8 bytes, as a reader bounds them: 18 MB of 3-byte characters is under the code-unit
    // bound and over the byte bound, so it is written as two packs, each of which a reader takes.
    const wide = Array.from({length: 6}, (_, i) => String.fromCharCode(0x4e00 + i).repeat(1048576 - 2 * i)).join("\n") + "\n";
    const {enc, packs} = roundTrip("18 MB of CJK text", wide);
    assert.ok(packs.length >= 2, "it is written as more than one pack");
    for (const pack of packs) assert.ok(pack.hashes.reduce((n, h) => n + 34 + utf8.encode(enc.chunks.get(h)).length, 0) <= 16 * 1048576, "each pack is at most 16 MiB of UTF-8");
    // Record text bounded by length is cut the same way.
    const q = Waffle.project("Notes", []);
    RV.start(q, {letter: "A", notes: "n".repeat(RV.LIMIT.notes - 1) + emoji});
    assert.equal(q.revision.notes, "n".repeat(RV.LIMIT.notes - 1), "a note is never cut inside a character");
  }
  // Start from puts a design back whole, as Undo does: a locked object goes back to the revision's state, which the
  // lock rule (Waffle.locks) counts a restore, not an edit of a locked object.
  {
    const L = Waffle.locks, q = example(), lock = q.documents[0].items.find(i => i.kind === "part");
    lock.locked = true;
    RV.start(q, {date}); RV.freeze(q, {date}); RV.newFrom(q, null, {date});
    lock.x += 2.54; // (moved while it was unlocked, then locked again)
    const held = L.held(q);
    L.begin();
    RV.newFrom(q, "A", {replaceDraft: true, date});
    assert.ok(L.changes(held, q).length > 0, "the locked part goes back");
    assert.deepEqual(L.refused(L.changes(held, q)), [], "Start from is not refused by it");
    // Opening a parked draft is the same: its locked part goes back to where that draft has it.
    const d = example(), pin = d.documents[0].items.find(i => i.kind === "part");
    pin.locked = true;
    RV.start(d, {date}); RV.newFrom(d, null, {date});
    d.documents[0].items.find(i => i.id === pin.id).x += 2.54;
    const kept = L.held(d);
    L.begin();
    RV.switchTo(d, "A");
    assert.ok(L.changes(kept, d).length > 0 && L.refused(L.changes(kept, d)).length === 0, "Open is not refused by a locked part either");
  }
  // A snapshot saved by a newer Waffle (a newer major format) is listed as unavailable before anyone opens it.
  {
    const enc = (head) => RV.encode({manifestPath: "P.waffle", files: [{path: "P.waffle", bytes: new TextEncoder().encode(head + "\n")}], refs: []}, {});
    const newer = enc('{"kind":"project","formatVersion":"3.0","id":"p","name":"P"}'), ours = enc('{"kind":"project","formatVersion":"2.0","id":"p","name":"P"}');
    assert.match(RV.snapshotReadable(Object.fromEntries(newer.chunks), newer.root), /newer Waffle \(format 3\.0\)/);
    assert.equal(RV.snapshotReadable(Object.fromEntries(ours.chunks), ours.root), null);
    assert.match(RV.snapshotReadable({}, ours.root), /damaged or incomplete/);
  }
  // 500 releases, one save each, each changing one scattered track: no revision ever reads more packs than the writer's
  // limit (32; the reader takes 64), and every revision reads back from its own packs (review 2, P1).
  {
    const q = Waffle.project("Fan-in", []), board = q.documents.find(d => d.kind === "pcb");
    for (let i = 0; i < 400; i++) board.items.push({id: "t" + String(i).padStart(4, "0"), kind: "track", points: [[i, 0], [i + 1, 1]], width: 0.15, layer: "Top", net: "N" + (i % 20)});
    RV.start(q, {letter: "1", date});
    let packs = [], packsOf = {}, most = 0;
    const M = WaffleFormat2Model;
    for (let k = 0; k < 500; k++) {
      if (k) { RV.newFrom(q, null, {date}); board.items[(k * 7919) % 400].width = 0.2 + k / 10000; }
      RV.freeze(q, {date, time: k + 1});
      const plan = RV.packPlan(q, packs), fresh = M.stageRevisionPacks({payloads: new Map(), models: new Map()}, plan.chunks), keep = new Set(plan.keep.map(r => r.sha256));
      packs = [...packs.filter(x => keep.has(x.ref.sha256)), ...fresh];
      const byId = new Map(packs.map(x => [x.ref.sha256, x]));
      packsOf = M.revisionPacksOf(plan, fresh);
      most = Math.max(most, ...Object.values(packsOf).map(x => x.length));
      for (const [id, refs] of Object.entries(packsOf)) for (const ref of refs) assert.ok(byId.has(ref.sha256), "a revision reads only listed packs");
    }
    assert.ok(most <= 32 && most > 8, "at most 32 packs per revision, and the case reaches the limit (" + most + ")");
    // A save that keeps all packs must not walk each pack once for every revision.
    // Count work on the real history instead of relying on a machine-specific timing threshold.
    let reads = 0;
    const retained = packs.map(({ref, hashes}) => Object.freeze({ref, hashes: new Proxy(hashes, {
      get(values, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return values[key];
      }
    })}));
    const saved = RV.packPlan(q, retained);
    assert.ok(reads <= 3 * packs.reduce((n, p) => n + p.hashes.length, 0), "retained hashes scanned " + reads + " times");
    assert.deepEqual(saved, RV.packPlan(q, packs), "the same inputs always give the same plan");
    assert.equal(RV.list(q).length, 500);
    assert.throws(() => { RV.newFrom(q, null, {date}); RV.freeze(q, {date}); }, /at most 500 revisions/, "the 501st revision is refused");
    const chunksOf = new Map(packs.map(x => [x.ref.sha256, x.hashes]));
    for (const r of RV.list(q).filter((_, i) => i % 50 === 0 || i === 499)) {
      const own = {};
      for (const ref of packsOf[r.id]) for (const h of chunksOf.get(ref.sha256)) own[h] = q.revisionStore[h];
      RV.decode(own, r.root);
    }
  }
  // A label longer than eight characters says so.
  assert.throws(() => RV.newFrom(A.clone(p), null, {letter: "REVISION9", replaceDraft: true}), /longer than 8 characters/);
  // Revisions this build cannot read: listed with the reason, their letters taken, never shown as a design.
  {
    const q = A.clone(p);
    q.revisionsUnavailable = [{id: q.revisions[0].id, letter: "A", reason: "its frozen copy is missing."}, {letter: "K", reason: "Made by a newer Waffle (waffle-revision-9)."}];
    assert.throws(() => RV.designOf(q, "A"), /Rev A is unavailable: its frozen copy is missing/);
    assert.deepEqual(RV.summary(q).unavailable.map(x => x.letter), ["A", "K"]);
    assert.throws(() => RV.newFrom(q, null, {letter: "K", replaceDraft: true}), /already exists/);
    const plan = RV.packPlan(q, []);
    assert.ok(!(q.revisions[0].id in plan.entries), "an unavailable revision keeps its saved packs");
  }
  // Recovery: the folder's frozen revisions stay as saved (a status change survives), one only the draft names whose
  // chunks are gone is left out, and the rest is recovered.
  {
    const saved = A.clone(p.revisions), q = A.clone(p);
    q.revisions[0].status = "obsolete"; q.revisions[0].notes = "tampered";
    q.revisions.push({id: "lost", letter: "Z", status: "released", root: "e".repeat(32), date: "2026-12-01"});
    assert.deepEqual(RV.recover(q, saved), ["Z"]);
    assert.deepEqual(q.revisions.map(r => [r.letter, r.status, r.notes ?? null]), saved.map((r, i) => [r.letter, i ? r.status : "obsolete", r.notes ?? null]));
    const r = A.clone(p); r.revisions.shift();
    assert.deepEqual(RV.recover(r, saved), []);
    assert.equal(r.revisions.length, saved.length, "a revision saved after the draft was written comes back");
  }

  // ------------------------------------------------------------ validation
  for (const bad of [
    q => { q.revision = {status: "draft"}; },
    q => { q.revision.status = "frozen"; },
    q => { q.revisions[0].root = "nope"; },
    q => { q.revisions[1].id = q.revisions[0].id; },
    q => { q.revisionStore = []; },
    q => { q.revisionStore[q.revisions[0].root] = 5; },
  ]) { const q = A.clone(p); bad(q); assert.throws(() => RV.validate(q), /Board revisions/); }
  { const q = A.clone(p); q.revisions[0].status = "frozen"; assert.throws(() => A.validate(q), /Board revisions|Invalid Waffle editor model/); }

  // Independent native revision files retain their original placements after later edits.
  {
    const {nativeCAD} = require("../support/native-cad.cjs");
    const working = nativeCAD("design-diff"), prior = nativeCAD("design-diff", "move-rotate-flip");
    const baseU1 = part(working.documents[1], "U1"), frozenU1 = part(prior.documents[1], "U1");
    assert.equal(frozenU1.x - baseU1.x, 2.5);
    baseU1.x += 100;
    assert.equal(part(nativeCAD("design-diff", "move-rotate-flip").documents[1], "U1").x, frozenU1.x);
  }

  // ------------------------------------------------------------ outputs per variant
  const q = example();
  const lite = V.create(q, {name: "Lite"}), pro = V.create(q, {name: "Pro"});
  V.setParts(q, lite.id, [key(q, "U1")], {fitted: false});
  V.setParts(q, lite.id, [key(q, "R2")], {alternate: {value: "4.7k", params: {"Manufacturer Part Number": "RC0603FR-074K7L"}}});
  V.setParts(q, pro.id, [key(q, "C1")], {params: {Tolerance: "5%"}});
  {
    const base = RV.bom(q, {variant: null}), l = RV.bom(q, {variant: "Lite"}), pr = RV.bom(q, {variant: "Pro"});
    const refs = r => r.lines.flatMap(x => x.designators);
    assert.ok(refs(base).includes("U1") && refs(pr).includes("U1"));
    assert.ok(!refs(l).includes("U1") && l.notFitted.includes("U1"), "Lite leaves U1 out of the BOM");
    assert.equal(l.variant.name, "Lite");
    const r2 = l.lines.find(x => x.designators.includes("R2"));
    assert.equal(r2.comment, "4.7k"); assert.equal(r2.mpn, "RC0603FR-074K7L", "the alternate part's MPN");
    assert.equal(base.parts - 1, l.parts);
    assert.equal(RV.bom(q, {}).variant, null, "omitted: the active variant (none)");
    V.setActive(q, lite.id);
    assert.equal(RV.bom(q, {}).variant.name, "Lite");
    V.setActive(q, null);
  }
  {
    const F = WaffleFabOutputs, boardId = q.documents[1].id;
    const pnpOf = variant => { const m = F.analyse(q, boardId, {variant}), plan = F.plan(m, {date: new Date(0)}); return F.generate(m, plan, plan.files.find(f => f.kind === "pnp")).content; };
    assert.ok(/\bU1\b/.test(pnpOf(null)) && !/\bU1\b/.test(pnpOf("Lite")), "pick and place follows the variant");
    const m = F.analyse(q, boardId, {variant: "Lite"}), plan = F.plan(m, {date: new Date(0)});
    const svg = F.generate(m, plan, plan.files.find(f => f.kind === "assembly")).content;
    assert.ok(svg.includes("Lite"), "the assembly drawing names the variant");
    const S = WaffleSTEP, names = o => S.model(q, boardId, o).parts.map(x => x.ref);
    assert.ok(names({variant: null}).includes("U1") && !names({variant: "Lite"}).includes("U1"), "3D/STEP follows the variant");
    // Output jobs take options.variant per output.
    const J = WaffleOutputJobs;
    const applied = V.apply(q, "Lite");
    assert.equal(WaffleSchAppearance.resolveSpecialStrings("=VariantName", applied, applied.documents[0]), "Lite",
      "title blocks name the variant actually rendered, even after applying it clears activeVariant");
    const set = {name: "Per variant", outputs: [{kind: "bom", enabled: true, options: {variant: "Lite", formats: ["csv"]}}, {kind: "pnp", enabled: true, options: {variant: "Lite"}}]};
    const run = J.run(q, set, {date});
    const files = run.files || run.entries || [];
    const text = f => typeof f.data === "string" ? f.data : new TextDecoder().decode(f.data);
    const pnpFile = files.find(f => /pick|pnp|place/i.test(f.name || f.path || ""));
    assert.ok(pnpFile && !/\bU1\b/.test(text(pnpFile)), "an output job's pick and place uses its variant");
  }

  // ------------------------------------------------------------ revision fields feed title blocks and outputs
  {
    const r = example(); RV.start(r, {letter: "C", date});
    r.parameters = {Revision: "7"};
    assert.equal(WaffleRelease.revisionOf(r, {}), "C", "release package names use the revision");
    for (const [revision, letter, status] of [[r.revision, "C", "Draft"], [" A ", "A", "Draft"], [{letter: "B", status: "review"}, "B", "review"]]) {
      const project = {...r, revision};
      const title = WaffleSchAppearance.resolveSpecialStrings("Rev =Revision (=RevisionStatus)", project, project.documents[0]);
      assert.equal(title, "Rev " + letter + " (" + status + ")", "revision fields win over a stale project parameter");
      const F = WaffleFabOutputs, m = F.analyse(project, project.documents[1].id), plan = F.plan(m, {date: new Date(0)});
      const pnp = F.generate(m, plan, plan.files.find(f => f.kind === "pnp")).content;
      assert.equal(/^Revision:\s+(.+)$/m.exec(pnp)?.[1], letter, "pick and place header carries the revision");
    }
  }

  // ------------------------------------------------------------ release read-only enforcement
  {
    const r = example(); RV.start(r); RV.freeze(r);
    assert.ok(RV.guard(r), "edits to a released revision are refused");
    WaffleRevisionRecord.allow(() => {
      assert.equal(RV.guard(r), false, "except the revision operations themselves");
      assert.ok(RV.guard({...r}), "the exception does not cover another window with the same IDs");
    }, r);
    assert.ok(RV.guard(r), "the exception ends with the operation");
    assert.match(RV.message(r), /Rev A is released and read-only.*Rev B/);
    RV.setStatus(r, "A", "obsolete");
    assert.ok(WaffleRevisionRecord.locked(r) && RV.guard(r), "obsolete is read-only too");
    RV.newFrom(r);
    assert.equal(RV.guard(r), false);
    // scripts/test-undo-editor.cjs exercises the editor transaction gate and direct Add Schematic checkpoints.
    // Headless: an edit command on a released design is refused by the command runner.
    const s = example(); RV.start(s); RV.freeze(s);
    assert.throws(() => WaffleCommandsHeadless.run(s, "variant_edit", {op: "create", name: "X"}), /read-only/);
    assert.throws(() => WaffleCommandsHeadless.run(s, "rename_document", {document_id: s.documents[0].id, name: "Y"}), /read-only/);
    // Non-revision commands can run before the optional revisions package loads.
    try {
      delete globalThis.WaffleRevisions;
      const doc = s.documents[0], original = doc.name;
      assert.throws(() => WaffleCommandsHeadless.run(s, "rename_document", {document_id: doc.id, name: "Late"}), /Rev A is released and read-only/);
      assert.equal(doc.name, original);
    } finally { globalThis.WaffleRevisions = RV; }
    assert.ok(WaffleCommandsHeadless.run(s, "list_revisions", {}).working.locked, "read commands still run");
    const rename = 'const d = await api.documents.active(); return api.transaction(tx => tx.setDocument(d.id, {name:"Late"}));';
    const blocked = await WaffleScripting.runHeadless(s, rename);
    assert.equal(blocked.result?.blocked, true);
    assert.equal(blocked.result.applied, 0);
    assert.equal(blocked.transactions, 0);
    assert.deepEqual(blocked.project.documents, s.documents);
    // Every host applies proposals through WaffleProposal.applyChecked, which answers to the lock. A script or extension
    // that submits a release as a proposal is refused in every host as an edit to a released design is: {applied:0,
    // blocked:true} and the read-only notice once (tests/project/browser-drafts-switch.cjs: the editor). MCP apply_proposal
    // with write applies the proposal file its own plan returned (automation.py asks for that hash) through applyReviewed,
    // as AI review and Git merge do, so a release it holds may lock the design, but an edit to a released design is
    // refused. The revision checks behind the lock refuse a partial or a mismatched release in every host.
    {
      for (const m of ["headless", "folder-save"]) require("../../mcp/" + m + ".js");
      const READ_ONLY = "Rev A is released and read-only. Start a new revision to edit it.";
      const mcp = (op, args, body = "") => WaffleHeadless(JSON.stringify({op, args}), body).split("\n");
      const proposalFor = (p, after) => ({...WaffleProposal.build(p, after, {allowV1: false, tool: "test", summary: "Test"}).proposal, source_sha256: "saved"});
      const changed = (p, change) => { const after = A.clone(p); change(after); return after; };
      const track = p => p.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track");
      const widen = proposalFor(s, changed(s, p => { track(p).width += 0.1; }));
      mcp("load", {digest: "saved"}, JSON.stringify(s));
      assert.equal(JSON.parse(mcp("apply_proposal", {write: false, offset: 0, limit: 10}, JSON.stringify(widen))[0]).total, 1, "a released design can still be reviewed");
      // The engine keeps nothing; automation.py's revision gate answers read_only_revision (tests/automation/mcp-locks.py).
      assert.deepEqual(JSON.parse(mcp("apply_proposal", {write: true}, JSON.stringify(widen))[0]), {});
      // A proposal the revision checks refuse says why, before the lock does.
      const forget = proposalFor(s, changed(s, p => { p.revisions = []; }));
      assert.throws(() => mcp("apply_proposal", {write: true}, JSON.stringify(forget)), /never deleted/);
      const [head, saved] = mcp("export", {});
      assert.deepEqual([JSON.parse(head).working, track(JSON.parse(saved)).width], [false, track(s).width], "the working copy is not written");
      assert.deepEqual(WaffleCommandsHeadless.run(s, "set_variant", {variant: null}), {before: null, active: null}, "viewing a variant is not a design edit");
      const t = example(); RV.start(t, {date});
      const frozen = changed(t, p => RV.freeze(p, {date})), release = proposalFor(t, frozen);
      const submit = "return api.proposals.submit(args, \"Release Rev A\");", script = args => WaffleScripting.runHeadless(t, submit, {args});
      const headless = await script(release);
      assert.deepEqual([headless.ok, headless.result, headless.steps], [true, {applied: 0, blocked: true}, []]);
      assert.deepEqual(headless.log.filter(l => l.level === "status").map(l => l.text), [READ_ONLY], "the notice, once");
      assert.equal(WaffleRevisionRecord.locked(headless.project), false);
      // Released and the next draft opened in one proposal: the history seals at the release all the same.
      const andNext = proposalFor(t, changed(frozen, p => RV.newFrom(p, null, {date})));
      const next = await script(andNext);
      assert.deepEqual([next.result, next.steps, next.project.revisions ?? []], [{applied: 0, blocked: true}, [], []]);
      // Partial: the status without its frozen copy. Mismatched: a frozen copy of another design.
      const partial = {...release, ops: release.ops.filter(o => o.path?.join(".") === "revision.status")};
      const mismatched = proposalFor(t, changed(frozen, p => { track(p).width += 0.1; }));
      for (const [bad, reason] of [[partial, /needs its frozen copy/], [mismatched, /does not match its frozen copy/]]) {
        assert.match((await script(bad)).error.message, reason);
        mcp("load", {digest: "saved"}, JSON.stringify(t));
        assert.throws(() => mcp("apply_proposal", {write: true}, JSON.stringify(bad)), reason);
        assert.equal(JSON.parse(mcp("export", {})[0]).working, false);
      }
      mcp("load", {digest: "saved"}, JSON.stringify(t));
      mcp("apply_proposal", {write: true}, JSON.stringify(release));
      const written = JSON.parse(mcp("export", {})[1]);
      assert.deepEqual([written.revision.status, WaffleRevisionRecord.locked(written), written.revisions.map(r => r.letter)], ["released", true, ["A"]]);
      // One decision for every status, in the command runner and in what the MCP gate (automation.py) reads at load.
      for (const [status, locked] of [["draft", false], [undefined, false], ["released", true], ["obsolete", true], ["approved", true]]) {
        const u = example();
        if (status) u.revision = {letter: "A", status};
        if (status === "approved") u.atriumCompat = {newer: true}; // a status only a newer Waffle writes
        const loaded = JSON.parse(mcp("load", {digest: "saved"}, JSON.stringify(u))[0]).working_revision;
        assert.deepEqual([WaffleRevisionRecord.locked(u), loaded?.locked ?? false], [locked, locked], String(status));
        const rename = () => WaffleCommandsHeadless.run(u, "rename_document", {document_id: u.documents[0].id, name: "Renamed"});
        if (locked) assert.throws(rename, /read-only/, String(status)); else rename();
        WaffleCommandsHeadless.run(u, "set_variant", {variant: null});
      }
    }
    WaffleCommandsHeadless.run(s, "new_revision", {});
    assert.equal((await WaffleScripting.runHeadless(s, rename)).result.applied, 1);
    WaffleCommandsHeadless.run(s, "rename_document", {document_id: s.documents[0].id, name: "Y"});
  }

  // A literal open label wins over the friendly "Rev 2" spelling of a parked draft.
  {
    const q = example();
    RV.start(q, {letter: "2"});
    RV.newFrom(q, null, {letter: "REV2"});
    assert.throws(() => WaffleCommandsHeadless.run(q, "delete_revision", {revision: "REV2"}), /open draft/);
    assert.equal(RV.find(q, "Rev 2").id, q.revisions[0].id);
    assert.equal(RV.isWorkingRef(q, "rev2"), true);
  }

  // ------------------------------------------------------------ compare between revisions
  {
    const r = example(); RV.start(r); RV.freeze(r); RV.newFrom(r);
    part(r.documents[1], "R1").x += 5;
    part(r.documents[0], "C1").value = "22u";
    RV.freeze(r);
    const c = RV.compare(r, "A", "B");
    assert.equal(c.from.slice(0, 5), "Rev A"); assert.equal(c.to.slice(0, 5), "Rev B");
    const res = WaffleDiff.compare(c.before, c.after, {validate: false});
    const kinds = res.changes.map(x => x.kind);
    assert.ok(kinds.includes("part.moved") && kinds.includes("part.value"), "R1 moved and C1's value changed: " + kinds.join(", "));
    { const d = WaffleDiff.compare(RV.designOf(r, "B"), RV.designOf(r, "working"), {validate: false}); assert.ok(d.summary.identical, "B equals the working design: " + JSON.stringify(d.changes.slice(0, 3)).slice(0, 800)); }
    const h = WaffleCommandsHeadless.run(r, "compare_revisions", {before: "A", after: "B"});
    assert.equal(h.identical, false); assert.ok(h.total >= 2);
    assert.throws(() => RV.compare(r, "Q"), /no revision Q/);
  }

  // A batch resolves the physical rows once, keeping the first unannotated match.
  {
    const r = example(), edit = args => WaffleCommandsHeadless.run(r, "variant_edit", args);
    const first = key(r, "R1"), second = key(r, "R2");
    for (const doc of r.documents) for (const ref of ["R1", "R2"]) part(doc, ref).ref = "R?";
    let scans = 0;
    globalThis.WaffleVariants = {...V, rows(p) { scans++; return V.rows(p); }};
    try {
      const {id} = edit({op: "create", name: "Batch"});
      assert.equal(scans, 0);
      edit({op: "set_parts", variant: id, designators: ["u1", "R?", "U1"], fitted: false});
      assert.equal(scans, 1);
      const parts = V.find(r, id).parts;
      assert.equal(parts[key(r, "U1")].fitted, false);
      assert.equal(parts[first].fitted, false);
      assert.equal(parts[second], undefined);
      assert.throws(() => edit({op: "rename", variant: id, name: "Bad", designators: ["U1", "missing"]}), /no component missing/);
      assert.equal(V.find(r, id).name, "Batch");
    } finally { globalThis.WaffleVariants = V; }
  }

  // Saved variant IDs must stay pinned both at freeze and in the suggested release command.
  for (const id of ["legacy", "base"]) {
    const q = example(), job = "Pinned";
    q.variants = [{id, name: "Former", parts: {}}];
    WaffleOutputJobs.save(q, {name: job, variants: [id], variantIds: true, gates: {drc: false, erc: false, bom: false, git: false}, outputs: [{kind: "pnp"}]});
    const freeze = args => RV.headless("release_revision", q, {job, ...args});
    const pinned = freeze().outputs.args;
    assert.ok(!Object.hasOwn(pinned, "variants"));
    RV.newFrom(q);
    V.remove(q, id);
    if (id === "legacy") q.variants = [{id: "other", name: id, parts: {[key(q, "R1")]: {fitted: false}}}];
    A.validate(q);
    const plan = WaffleRelease.headless("release_plan", pinned, {project: () => q, dateOf: () => date});
    assert.equal(plan.ready, false);
    assert.equal(plan.packages.length, 0);
    assert.throws(() => freeze(), /no assembly variant/);
    assert.throws(() => freeze({overrides: [{check: "variants", reason: "reviewed"}]}), /no assembly variant/);
    assert.equal(WaffleRevisionRecord.locked(q), false);
    assert.equal(freeze({variants: "base"}).outputs.args.variants, "base");
  }

  // ------------------------------------------------------------ headless commands
  {
    const H = WaffleCommandsHeadless, r = example();
    for (const n of ["list_revisions", "variant_bom", "compare_revisions", "new_revision", "release_revision", "set_revision_status", "variant_edit"]) assert.ok(H.names().includes(n), n);
    assert.equal(H.kind("variant_bom"), "read"); assert.equal(H.kind("release_revision"), "edit");
    assert.equal(H.run(r, "list_revisions", {}).working, null);
    H.run(r, "variant_edit", {op: "create", name: "Lite"});
    H.run(r, "variant_edit", {op: "set_parts", variant: "Lite", designators: ["U1"], fitted: false});
    const vb = H.run(r, "variant_bom", {variant: "Lite"});
    assert.equal(vb.variant, "Lite"); assert.ok(vb.not_fitted.includes("U1"));
    // A missing output selection cannot be waived as a failed validation check.
    {
      const draft = example(), overrides = [{check: "variants", reason: "Reviewed"}];
      draft.outputJobs = [{name: "Assembly", variants: ["Deleted"], gates: {variants: false}, outputs: [{kind: "bom"}]}];
      RV.start(draft);
      const before = JSON.stringify(draft);
      assert.throws(() => H.run(draft, "release_revision", {job: "Assembly", overrides}), /no assembly variant called Deleted/i);
      assert.equal(JSON.stringify(draft), before);
    }
    // A stale active ID may equal a different variant's name. Only explicit strings accept names.
    r.activeVariant = "Lite";
    A.validate(r);
    const before = JSON.stringify(r), base = vb.total + 1;
    require("../../mcp/headless.js");
    const dispatch = (op, body) => JSON.parse(WaffleHeadless(JSON.stringify({op}), body).split("\n", 1)[0]);
    function checkActive(project, active, total) {
      dispatch("load", JSON.stringify(project));
      assert.equal(dispatch("info").active_variant, active);
      const exported = dispatch("bom");
      assert.deepEqual([exported.variant, exported.total_parts], [active, total]);
      assert.equal(WaffleBOM.collect(project).parts.length, total);
      assert.equal(H.run(project, "list_variants", {}).active, active);
      assert.equal(H.run(project, "variant_bom", {}).total, total);
      assert.equal(WaffleRelease.targets(project)[0].ref, active ? project.activeVariant : null);
    }
    checkActive(r, null, base);
    assert.equal(WaffleBOM.collect(r, {variant: "lite"}).parts.length, vb.total);
    assert.throws(() => WaffleBOM.collect(r, {variant: {id: "Lite"}}), /no assembly variant/);
    assert.equal(JSON.stringify(r), before);
    checkActive(require("../support/native-cad.cjs").nativeRoundTrip(r), null, base);
    assert.deepEqual(H.run(r, "set_variant", {variant: "Lite"}), {before: null, active: "Lite"});
    checkActive(r, "Lite", vb.total);
    for (const variant of [null, ""]) {
      assert.equal(WaffleBOM.collect(r, {variant}).parts.length, base);
      assert.equal(H.run(r, "variant_bom", {variant}).total, base);
    }
    H.run(r, "set_variant", {variant: null});
    const release = globalThis.WaffleRelease;
    try {
      delete globalThis.WaffleRelease;
      assert.throws(() => H.run(r, "release_revision", {}), /preflight is unavailable/);
      assert.equal(RV.working(r), null);
    } finally { globalThis.WaffleRelease = release; }
    const rel = H.run(r, "release_revision", {notes: "Proto", job: "Generic fab + assembly", overrides: [{check: "drc", reason: "sample board"}, {check: "erc", reason: "sample"}, {check: "bom", reason: "sample"}]});
    assert.equal(rel.revision, "A"); assert.equal(rel.outputs.args.output_dir, "A"); assert.equal(RV.find(r, "A").outputs, "Sensor_interface-outputs/A/");
    // A saved project's outputs are named after its file, as the MCP server names them (automation.py output_base).
    globalThis.WaffleNavHost = {folderProject: () => ({manifestPath: "Sensor Board.waffle"})};
    try { assert.equal(RV.outputsFolder(r, "B"), "Sensor_Board-outputs/B"); } finally { delete globalThis.WaffleNavHost; }
    assert.ok(rel.checks_ran && rel.checks.some(c => c.id === "drc"), "release runs the configured checks");
    assert.equal(RV.find(r, "A").notes, "Proto");
    const ls = H.run(r, "list_revisions", {});
    assert.equal(ls.revisions.length, 1); assert.equal(ls.working.locked, true); assert.equal(ls.next, "B");
    assert.equal(H.run(r, "variant_bom", {variant: "Lite", revision: "A"}).revision.slice(0, 5), "Rev A");
    H.run(r, "set_revision_status", {revision: "A", status: "obsolete"});
    assert.equal(RV.find(r, "A").status, "obsolete");
    // A blocking check without an override stops the release.
    const s = example(); RV.start(s);
    s.library.find(d => d.footprint?.name === "SOT-23-5").footprint.shapes.find(x => x.kind === "circle").x = -0.44;
    let blocked = null; try { H.run(s, "release_revision", {job: "Generic fab + assembly"}); } catch (e) { blocked = e.message; }
    if (blocked) assert.match(blocked, /blocked/); else assert.ok(WaffleRevisionRecord.locked(s));
  }

  // ------------------------------------------------------------ saved file stays small and line-oriented
  if (globalThis.WaffleECO?.serialize) {
    const r = example(); RV.start(r); RV.freeze(r);
    const text = WaffleECO.serialize(r);
    assert.ok(text.split("\n").some(l => /^    "[0-9a-f]{32}": "/.test(l)), "one chunk per line");
  }
  console.log("variants-revisions: ok");
});
