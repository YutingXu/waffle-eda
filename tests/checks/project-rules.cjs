"use strict";
// Project rules (app/kernel/records/project-rules.js): project.rules is the one
// rule store, for the schematic and the layout. Covered: the default book; each board's view (memoised, what
// WaffleRules.stored returns); per-board scoping through setBoard and imports (absorb); ERC settings from the
// ERC rules, a scoped ERC rule kept out of them; validation; a newer book version set aside and restored; a
// same-version book from a newer minor format set aside rule by rule and written back unchanged; every
// corpus file's boards read their view of the book.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const f of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "pcb-appearance", "pcb-pours", "altium-rules",
  "pcb-draw", "component-classes", "net-intent", "signals", "rules", "project-rules", "viastack", "polygon-pour", "import-link", "net-ties", "connectivity", "messages", "erc", "drc",
  "sch-appearance", "multichannel", "variants", "blocks", "pcb-text-rich", "pcb-text", "eco"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, R = WaffleRules, P = WaffleProjectRules, E = WaffleERC;
const clone = v => JSON.parse(JSON.stringify(v));
const boards = p => p.documents.filter(d => d.kind === "pcb");
const {nativeCAD} = require("../support/native-cad.cjs");
const F=WaffleFormat2, M=WaffleFormat2Model;

// ---------------------------------------------------------------- the default book and each board's view
{
  const p = A.project("Defaults"), b = boards(p)[0];
  const book = P.book(p);
  assert.equal(p.rules, undefined, "reading never writes the book");
  assert.equal(P.book(p), book, "the default book is one object until an edit");
  assert.deepEqual([book.format, book.version, book.units], ["atrium-rules", 3, "mm"]);
  const semantics = list => list.map(({id, ...rule}) => rule);
  assert.deepEqual(semantics(book.list), semantics(R.migrate(R.defaults()).list), "the default constraints and priorities");
  assert.deepEqual(book.list.map(rule => rule.id), P.book(A.project("Another unsaved view")).list.map(rule => rule.id), "viewing defaults does not allocate IDs");
  P.validate(book);
  const view = P.forBoard(p, b);
  assert.equal(P.forBoard(p, b), view, "a board's view is memoised by the book");
  assert.equal(R.stored(b, p), view, "and is what the rule engine reads");
  assert.equal(view.version, 2); R.validate(view);
  P.edit(p, bk => { bk.list.find(r => r.type === "clearance").gap = .3; });
  assert.ok(p.rules && p.rules !== book, "an edit stores a new book");
  const durable = M.fromEditor(p).manifest, ruleRows = [...durable.records()].filter(row => row.kind === "rule");
  assert.equal(ruleRows.length, book.list.length);
  assert.deepEqual(ruleRows.map(row => row.id).sort(), p.rules.list.map(rule => rule.id).sort());
  assert.ok(ruleRows.every(row => WaffleUUID.isV7(row.id)), "the first validated edit materializes real UUIDv7 records");
  assert.ok(ruleRows.every(row => row.id === row.value.id));
  assert.notEqual(P.forBoard(p, b), view, "a new book, a new view");
  assert.equal(R.stored(b, p).list.find(r => r.type === "clearance").gap, .3);
  assert.equal(b.rules, undefined, "nothing is written on the board");
  // R.store: one edit of the book; the result is the board's view.
  const set = clone(R.stored(b, p)); set.list.find(r => r.type === "width").min = .2;
  R.store(b, p, set);
  assert.equal(R.stored(b, p).list.find(r => r.type === "width").min, .2);
  A.validate(JSON.parse(JSON.stringify(p)));
}

// Conversion also rebinds a board-local waiver to its rule when legacy input
// uses the same ordinal on multiple boards.
{
  const p = A.project("Legacy rule identity"), a = boards(p)[0], b = A.sheet("pcb", "Second board");
  p.documents.push(b);
  const clearance = R.migrate(R.defaults()).list.find(rule => rule.type === "clearance");
  p.rules = {...P.book(p),list:[{...clearance,boards:[a.id]}, {...clearance,gap:.35,boards:[b.id]}]};
  for (const d of [a,b]) d.drcWaivers = [{id:A.id(),rule:clearance.name,ruleId:clearance.id}];
  const converted = M.fromEditor(p), ruleRows = [...converted.manifest.records()].filter(row => row.kind === "rule");
  assert.equal(ruleRows.length, 2);
  assert.ok(ruleRows.every(row => WaffleUUID.isV7(row.id) && row.id === row.value.id));
  assert.notEqual(ruleRows[0].id, ruleRows[1].id);
  for (const doc of [a,b]) {
    const file = converted.files.find(member => member.file.header.id === doc.id).file;
    const expected = ruleRows.find(row => row.value.boards.includes(doc.id));
    assert.equal(M.document(file).drcWaivers[0].ruleId, expected.id);
    assert.equal(doc.drcWaivers[0].ruleId, clearance.id, "conversion copies the input model");
  }
}

// ---------------------------------------------------------------- two boards
{
  const p = A.project("Two"), b1 = boards(p)[0], b2 = {...clone(b1), id: "board-2", name: "Board 2", items: []};
  p.documents.push(b2);
  // A rule for Board 2 only; Board 1 keeps its rules.
  P.edit(p, bk => { bk.list.push({...clone(bk.list.find(r => r.type === "width")), id: "w-b2", name: "Narrow", priority: 1, boards: [b2.id], min: .1}); });
  assert.ok(R.stored(b2, p).list.some(r => r.name === "Narrow") && !R.stored(b1, p).list.some(r => r.name === "Narrow"));
  // setBoard edits Board 1's view; a rule shared with Board 2 is the project's, Board 2's own rule stays.
  { const set = clone(P.forBoard(p, b1)); set.list.find(r => r.type === "clearance").gap = .4; P.edit(p, bk => P.setBoard(bk, p, b1, set)); }
  assert.equal(R.stored(b1, p).list.find(r => r.type === "clearance").gap, .4);
  assert.equal(R.stored(b2, p).list.find(r => r.type === "clearance").gap, .4, "a shared rule edited from one board is edited for both");
  assert.ok(R.stored(b2, p).list.some(r => r.name === "Narrow"));
  // A rule scoped to one board through the editor's extras (Boards field).
  { const set = clone(P.forBoard(p, b1)); set.list.push({...clone(set.list.find(r => r.type === "width")), id: "w-b1", name: "Wide", priority: 1, min: .5});
    P.edit(p, bk => P.setBoard(bk, p, b1, set, new Map([["w-b1", {boards: [b1.id]}]]))); }
  assert.ok(R.stored(b1, p).list.some(r => r.name === "Wide") && !R.stored(b2, p).list.some(r => r.name === "Wide"));
  P.validate(p.rules);
}
{
  // Two imported boards (WaffleImportLink.reconcile → absorb): each keeps its own rules.
  const p = A.project("Imported"), mk = (id, gap) => {
    const set = R.migrate(R.defaults()); set.list.find(r => r.type === "clearance").gap = gap;
    return {...clone(boards(p)[0]), id, name: id, items: [], rules: R.validate(R.normalize(set))};
  };
  const a = mk("import-a", .15), b = mk("import-b", .35);
  p.documents = [...p.documents.filter(d => d.kind !== "pcb"), a, b];
  WaffleImportLink.reconcile(p, [a, b]);
  assert.equal(a.rules, undefined); assert.equal(b.rules, undefined);
  assert.equal(R.stored(a, p).list.find(r => r.type === "clearance").gap, .15);
  assert.equal(R.stored(b, p).list.find(r => r.type === "clearance").gap, .35);
  assert.ok(p.rules.list.every(rule => WaffleUUID.isV7(rule.id)));
  A.validate(JSON.parse(JSON.stringify(p)));
  // A net identifier scope hint becomes the ERC rule, once.
  const q = A.project("Hint"), sheet = {...clone(q.documents.find(d => d.kind === "schematic")), id: "hint-sheet", netScope: "hierarchical"};
  q.documents.push(sheet);
  WaffleImportLink.reconcile(q, [sheet]);
  assert.equal(E.settings(q).scope, "hierarchical");
  const scope = P.book(q).list.filter(r => r.type === "ercNetScope");
  assert.equal(scope.length, 1);
  assert.ok(WaffleUUID.isV7(scope[0].id));
  P.setNetScope(q, "flat");
  assert.equal(P.book(q).list.find(r => r.type === "ercNetScope").id, scope[0].id);
}

// ---------------------------------------------------------------- ERC rules
{
  const p = A.project("Erc");
  P.edit(p, bk => {
    bk.list.push({id: "erc-unconnectedPins", type: "ercUnconnectedPins", name: "UnconnectedPins", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), severity: "error", where: "schematic"});
    bk.list.push({id: "erc-matrix", type: "ercPinMatrix", name: "ConnectionMatrix", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), where: "schematic", matrix: {"2,2": "warning"}});
    // A scoped ERC rule (no Altium equivalent): it applies per finding, not to the settings.
    bk.list.push({id: "erc-tp", type: "ercUnconnectedPins", name: "TestPointsUnconnected", enabled: true, priority: 2, scope: WaffleDesignQueryRecord.selector("componentclass", "TestPoints"), severity: "off", where: "schematic"});
  });
  const s = E.settings(p);
  assert.equal(s.checks.unconnectedPins, "Error");
  assert.equal(s.matrix["2,2"], "Warning");
  assert.deepEqual(P.erc(p), E.stored(s), "P.erc is the settings in WaffleERC.stored's shape");
  assert.ok(P.book(p).list.some(r => r.id === "erc-tp"), "the scoped rule stays in the book");
  P.edit(p, bk => { bk.list.find(r => r.id === "erc-unconnectedPins").severity = "fatal"; });
  assert.equal(E.settings(p).checks.unconnectedPins, "Fatal");
  assert.equal(R.stored(boards(p)[0], p).list.some(r => P.isErc(r.type)), false, "ERC rules are not board rules");
  assert.equal(P.erc(A.project("Plain")), null, "the default book gives the default settings");
}

// ---------------------------------------------------------------- validation
{
  const p = A.project("Valid"); P.edit(p, () => {});
  const ok = clone(p.rules);
  assert.throws(() => P.validate({...clone(ok), list: [...ok.list, {id: "x", type: "ercNoSuchCheck", name: "X", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all")}]}), /Unknown schematic rule type/);
  assert.throws(() => P.validate({...clone(ok), list: [{...ok.list[0], severity: "loud"}]}), /severity/);
  assert.throws(() => P.validate({...clone(ok), version: 2}), /pre-release/);
  assert.throws(() => P.validate({...clone(ok), mirror: {}}), /unsupported setting mirror/);
  assert.throws(() => P.validate({...clone(ok), keys: {netClasses: {X: ["A"]}}}), /rule sets and currents only/, "class keys are the signal model's");
  assert.throws(() => A.validate({...clone(p), documents: p.documents.map(d => d.kind === "pcb" ? {...d, rules: R.defaults()} : d)}), /pre-release Waffle format/);
}

// Native future records carry the original nested bytes across edits of unrelated rules.
{
  const p=WaffleParts.example();
  P.edit(p,book=>{book.keys={...book.keys,ruleSets:[{name:"Default",enabled:true}]};});
  const manifest=M.fromEditor(p).manifest, rows=Array.from(manifest.records(),r=>clone(r));
  const settings=rows.find(row=>row.kind==="projectSetting"&&row.key==="rules");
  const clearance=rows.find(row=>row.kind==="rule"&&row.value.type==="clearance");
  const width=rows.find(row=>row.kind==="rule"&&row.value.type==="width");
  settings.value.wireBondProfiles=[{name:"low"}];
  settings.value.keys.ruleSets[0].colour="#3366ff";
  clearance.value.dieAware=true;
  const extra={kind:"futureDieAttach",id:"zz-future-rule",value:{fillet:100000}};
  rows.push(extra);
  const encoded=header=>[F.canonical({...manifest.header,formatVersion:"2.1",...header}),
    ...rows.slice().sort((a,b)=>F.compare(a.id,b.id)).map(r=>F.canonical(r))].join("\n")+"\n";
  const future=M.parse(encoded({}));
  assert.equal(future.isOpaque(extra.id),true);
  const amended=F.edit(future,{put:[{...width,value:{...width.value,min:200000}}]});
  const saved=M.parse(F.serialize(amended));
  for(const row of [settings,clearance,extra]) assert.deepEqual(saved.get(row.id),row);
  assert.equal(saved.get(width.id).value.min,200000);
  assert.throws(()=>F.edit(saved,{remove:[extra.id]}),e=>e.code==="read-only-format");

  const current=M.manifest(saved).project.rules;
  const aside=P.setAside(clone(current));
  assert.ok(aside.fields[clearance.value.id] && aside.keys.wireBondProfiles && aside.entries["keys.ruleSets"].default,
    "the rule editor classifies fields it cannot evaluate");
  const guarded=M.parse(encoded({compatibleWith:"2.0",requires:["rule-store-v4"]}));
  assert.equal(guarded.readOnly,true);
  assert.throws(()=>F.edit(guarded,{remove:[width.id]}),e=>e.code==="read-only-format");
}

for (const design of [nativeCAD("sample-sensor"),nativeCAD("signal-board"),nativeCAD("eco-benchmark"),
  nativeCAD("families"),nativeCAD("design-diff"),...["reroute","pin-swap","reannotate","merge-nets","delete-add"].map(r=>nativeCAD("design-diff",r))]) {
  for(const d of boards(design)) {
    assert.equal(d.rules,undefined,design.name);
    assert.equal(R.stored(d,design),P.forBoard(design,d),d.name);
    R.validate(R.stored(d,design));
  }
  if(design.rules) P.validate(design.rules);
}

// ---------------------------------------------------------------- a view read inside edit() is not kept stale
{
  const p = A.validate(A.project("Memo")), b1 = boards(p)[0];
  P.edit(p, bk => { const s = clone(P.forBoard(p, b1, bk)); s.list.find(r => r.type === "clearance").gap = .4; P.setBoard(bk, p, b1, s); });
  assert.equal(R.stored(b1, p).list.find(r => r.type === "clearance").gap, .4);
}
{
  // What a rule edit declares to the undo journal itself (wrote): the book and, on every board, the waivers that
  // follow a rule's new id. The first edit of a project without a stored book gives the default rules their
  // own ids, and a waiver on ANOTHER board follows. Recorded as the editor records it, with the journal's
  // strict verification, then undo and redo (support/declared-edit.cjs).
  require(require("../support/app-source-paths.cjs").appFile("uuid-v7.js")); require(require("../support/app-source-paths.cjs").appFile("undo-store.js"));
  const {declared} = require("../support/declared-edit.cjs");
  const make = () => {
    const p = A.project("Two boards", WaffleParts.catalogue), b1 = boards(p)[0], b2 = A.sheet("pcb", "Second board");
    p.documents.push(b2);
    const rule = P.book(p).list.find(r => r.type === "clearance");
    b2.drcWaivers = [{id: "w1", key: "k", check: "layout.clearance", holds: "until-changed", objects: [], geometry: {}, note: "", created: "2026-01-01", title: "", ruleId: rule.id, rule: rule.name}];
    return {p, b1, b2, rule};
  };
  const widen = (p, b1) => P.edit(p, bk => { const s = clone(P.forBoard(p, b1, bk)); s.list.find(r => r.type === "clearance").gap = .4; P.setBoard(bk, p, b1, s); });
  const a = make();
  assert.equal(a.p.rules, undefined, "the book is implicit until the first edit");
  declared(a.p, () => widen(a.p, a.b1), {hint: [{fields: ["rules"]}], label: "the first rule edit"});
  assert.notEqual(a.b2.drcWaivers[0].ruleId, a.rule.id, "the other board's waiver follows the rule's new id");
}
// Two rules saved with the same priority change places like any others.
{
  const p = A.project("Ties"), d = boards(p)[0], add = name => ({...R.make("clearance", name, {id: A.id()}), priority: 1});
  P.edit(p, b => { b.list = b.list.filter(r => r.type !== "clearance").concat(add("One"), add("Two")); });
  const names = () => P.forBoard(p, d).list.filter(r => r.type === "clearance").map(r => r.name), set = clone(P.forBoard(p, d));
  assert.deepEqual(names(), ["One", "Two"]);
  R.placeRule(set.list, set.list.find(r => r.name === "Two"), 1); R.store(d, p, set);
  assert.deepEqual(names(), ["Two", "One"]);
}
// ---------------------------------------------------------------- one to four boards, edited at random
// The reference is each board's own view before the step: what is one board's choice (a fab preset or profile, a
// rule set, a class name, a board rule set) leaves every other view as it was, to the byte; an edit of a shared rule
// changes that rule there and nothing else.
{
  for (const f of ["board-shape", "rigid-flex", "zip", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "rule-sets", "rule-groups", "legacy-command-contract", "proposal", "commit", "headless-keeper", "commands-headless", "panel", "drawing"])
    require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  const FP = WaffleFabPresets, FF = WaffleFabProfiles, H = WaffleCommandsHeadless, Q = WaffleDesignQueryRecord, {declared} = require("../support/declared-edit.cjs");
  const J = JSON.stringify, body = list => list.map(({id, ...r}) => r);
  let seed = 20261224;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff, pick = a => a[Math.floor(rnd() * a.length)];
  const presets = FP.list().map(p => p.id), profiles = FF.list().map(p => p.id), done = {};
  const NETS = ["VBUS", "GND", ""];
  // A refusal says so: the editor shows its reason, not an internal error.
  const refusal = p => { const d = boards(p)[0], set = clone(P.forBoard(p, d)); set.list[0].gap = -1; return () => R.store(d, p, set); };
  assert.throws(refusal(A.project("Refused")), e => e.quiet === true && /Clearance/.test(e.message));
  assert.throws(() => FP.apply(A.project("Refused"), null, "none"), e => e.quiet === true);
  for (let run = 0; run < 40; run++) {
    let p = A.project("Random"), names = 0;
    const add = () => { const d = A.sheet("pcb", "Board " + ++names); d.outline = [[0, 0], [60, 0], [60, 30], [0, 30]]; d.componentClasses = {Power: []}; p.documents.push(d); return d; };
    p.documents = p.documents.filter(d => d.kind !== "pcb");
    for (let n = 1 + Math.floor(rnd() * 4); n; n--) add();
    P.edit(p, () => {}); // the default rules have their own ids from the first edit
    const log = [], say = m => m + "\n  " + log.join("\n  ");
    for (let step = 0; step < 14; step++) {
      const all = boards(p), d = pick(all), others = all.filter(x => x !== d), op = pick(["preset", "preset", "profile", "edit", "own", "add", "move", "remove", "scope", "class", "set", "group", "import", "board", "delete", "reload"]);
      const before = new Map(all.map(x => [x, clone(P.forBoard(p, x))])), set = clone(P.forBoard(p, d)), rule = pick(set.list.filter(r => ["clearance", "width"].includes(r.type)));
      const gaps = x => J(NETS.map(net => R.query(x, "clearance", {net}, {project: p}))), was = new Map(all.map(x => [x, gaps(x)]));
      const net = (name, gap) => ({...R.make("clearance", name, {id: A.id(), scope: Q.selector("net", "VBUS")}), gap});
      const wanted = (list, note) => assert.deepEqual(body(P.forBoard(p, d).list), body(list), say(note + ": the board reads what it was given"));
      const again = fn => { const saved = J(p); fn(); assert.equal(J(p), saved, say("a second time changes nothing")); };
      // The types a board added now would read.
      const later = () => [...new Set(P.book(p).list.filter(P.layoutRule({id: "later"})).map(r => r.type))].sort(), types = later();
      let alone = true, expect = null;
      log.push(op + " " + d.name + (rule ? " " + rule.name : ""));
      if (op === "preset") { const id = pick(presets); log.push(id); const plan = FP.plan(p, d, id); FP.apply(p, d, plan); wanted(plan.rules.rules.list, id); again(() => FP.apply(p, d, id)); assert.ok(FP.plan(p, d, id).noop, say("no-op")); }
      else if (op === "profile") {
        const id = pick(profiles), o = {project: p, mode: pick(["merge", "replace"]), priority: pick(["lowest", "highest"])}, r = FF.applyProfile(d, id, o);
        log.push(id + J(o.mode + o.priority)); FF.install(d, r, p); wanted(r.rules.list, id);
        if (o.mode === "replace") again(() => FF.install(d, FF.applyProfile(d, id, o), p));
      } else if (op === "set") { const name = pick(WaffleRuleSets.starters()).name; WaffleRuleSets.activate(p, d, name); assert.equal(WaffleRuleSets.active(p, d).modified, false, say(name)); }
      else if (op === "import") {
        const from = clone(P.forBoard(A.project("Source"), null)).list.filter(r => ["clearance", "width", "holeSize"].includes(r.type)).map(r => ({...r, id: A.id(), name: r.name + " in"}));
        const kept = set.list.filter(r => !from.some(q => q.type === r.type)), extras = new Map(from.map(r => [r.id, {boards: [d.id], origin: {kind: "import", tool: "Altium", board: d.id}}]));
        R.store(d, p, {...set, list: [...kept, ...from]}, extras); wanted(R.normalize({...set, list: [...kept, ...from]}).list, op);
      } else if (op === "group") { const name = "Group " + step; WaffleRuleGroups.edit(d, p, r => { WaffleRuleGroups.create(r, name); if (rule) WaffleRuleGroups.assign(r, [rule.id], name);
        const old = r.ruleSets.find(x => x.name !== name && x.name !== "Default"); if (old && rnd() < .3) WaffleRuleGroups.remove(r, old.name, {keepRules: rnd() < .5}); }); }
      else if (op === "own") { set.list.push({...net("VBUS " + run + "." + step, 1 + step / 10), priority: 1}); for (const r of set.list.slice(0, -1)) if (r.type === "clearance") r.priority++; R.store(d, p, set, undefined, {alone: true}); wanted(R.normalize(set).list, op); again(() => R.store(d, p, clone(P.forBoard(p, d)), undefined, {alone: true})); }
      else if (op === "class") {
        if (!d.componentClasses.Power) continue;
        set.list.push({...net("Class " + run + "." + step, .7), scope: Q.selector("componentclass", "Power")}); R.store(d, p, set);
        for (const x of others) before.set(x, clone(P.forBoard(p, x))), was.set(x, gaps(x));
        WaffleComponentClasses.rename(d, "Power", "Supply", p); assert.ok(P.forBoard(p, d).list.every(r => !/Power/.test(J(r.scope))), say("renamed"));
        WaffleComponentClasses.rename(d, "Supply", "Power", p);
      } else if (op === "board") add();
      else if (op === "reload") { p = clone(p); A.validate(p); for (const x of boards(p)) assert.equal(J(P.forBoard(p, x)), J(before.get(all.find(y => y.id === x.id))), say("reload")); continue; }
      else if (op === "delete") {
        if (!p.documents.some(x => x !== d)) continue;
        const kept = J(p);
        declared(p, () => H.run(p, "delete_document", {document_id: d.id}), {hint: [{fields: ["documents", "rules"]}], label: say("delete")});
        const lists = (p.rules?.list || []).flatMap(r => [r.boards, r.exceptBoards]).flat();
        assert.ok(!lists.includes(d.id) && !p.rules?.boardKeys?.[d.id], say("the book names the board no more"));
        assert.deepEqual(later(), types, say("the project keeps its rules"));
        if (!others.length) add();
        else if (rnd() < .3) { p = JSON.parse(kept); continue; }
      } else {
        alone = false;
        if (!rule) continue;
        if (op === "edit") { const key = rule.type === "width" ? "max" : "gap", v = 2 + step / 10; rule[key] = v; R.store(d, p, set); wanted(set.list, op); expect = list => list.map(r => r.id === rule.id ? {...r, [key]: v} : r); }
        else if (op === "add") { const fresh = net("Shared " + run + "." + step, .4); R.placeRule(set.list, fresh, 1 + Math.floor(rnd() * 3)); R.store(d, p, set); wanted(R.normalize(set).list, op); expect = list => list; }
        else if (op === "remove") { set.list = set.list.filter(r => r !== rule); R.store(d, p, set); wanted(R.normalize(set).list, op); expect = list => list.filter(r => r.id !== rule.id); }
        else if (op === "move") {
          R.placeRule(set.list, rule, 1 + Math.floor(rnd() * 3)); R.store(d, p, set); wanted(R.normalize(set).list, op);
          // A board that reads at most one of the rules that changed places keeps its order.
          const order = l => l.filter(r => r.type === rule.type).map(r => r.id), mine = order(before.get(d).list);
          for (const x of others) if (order(before.get(x).list).filter(id => mine.includes(id)).length < 2) assert.equal(J(P.forBoard(p, x)), J(before.get(x)), say(x.name));
          expect = list => list.slice().sort((a, b) => a.id < b.id ? -1 : 1);
        } else {
          const some = all.filter(x => x === d || rnd() < .5).map(x => x.id); log.push(rule.name + " on " + some.length);
          R.store(d, p, set, new Map([[rule.id, {boards: some, exceptBoards: null}]])); wanted(set.list, op);
          for (const x of others) {
            assert.equal(P.forBoard(p, x).list.some(r => r.name === rule.name && r.type === rule.type), some.includes(x.id) || P.forBoard(p, x).list.some(r => r.name === rule.name && r.id !== rule.id), say("shared with " + x.name));
            // It comes after what that board reads, unless it comes before one of those rules here.
            const reads = new Set(before.get(x).list.map(r => r.id)), had = JSON.parse(was.get(x)), now = JSON.parse(gaps(x));
            if (some.includes(x.id) && !set.list.some(r => r.type === rule.type && r.priority > rule.priority && reads.has(r.id)))
              had.forEach((h, i) => { if (h) assert.equal(now[i]?.gap, h.gap, say("sharing a rule leaves what " + x.name + " answers")); });
          }
          expect = null;
        }
        if (expect) for (const x of others) {
          const known = new Set(before.get(x).list.map(r => r.id)), sort = op === "move" ? expect : l => l, strip = l => sort(l).map(({priority, ...r}) => r);
          assert.equal(J(strip(P.forBoard(p, x).list.filter(r => known.has(r.id)))), J(strip(op === "move" ? before.get(x).list : expect(before.get(x).list))), say("the others follow a shared edit: " + x.name));
        }
      }
      done[op] = (done[op] || 0) + 1;
      const reads = new Set(P.forBoard(p, d).list.map(r => r.type)), now = later();
      if (alone) assert.deepEqual(types.filter(t => reads.has(t) && !now.includes(t)), [], say("a board added later still has a rule of each type"));
      if (alone) for (const x of others) { assert.equal(J(P.forBoard(p, x)), J(before.get(x)), say(x.name + " is as it was")); assert.equal(gaps(x), was.get(x)); }
      if (p.rules) { P.validate(p.rules); const ids = p.rules.list.map(r => r.id); assert.equal(new Set(ids).size, ids.length, say("a rule id is one rule's")); }
      for (const x of boards(p)) R.validate(clone(P.forBoard(p, x)));
    }
  }
  assert.ok(Object.values(done).every(n => n >= 4) && Object.keys(done).length === 14, J(done));
}
console.log("Project rules pass on ten native design states.");
