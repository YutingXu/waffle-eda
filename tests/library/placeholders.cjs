"use strict";
// Placeholder components (app/packages/library/placeholder-parts.js): deterministic
// definitions with function-tagged pins, provisional footprints, Resolve by function with nets kept,
// Revert, the BOM status and the Design Insight; a build without the placeholder module keeps them.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "component-families", "library-store", "board-edit","library-panel", "library-panel-ui", "footprint-wizard", "symbol-wizard", "generic-parts", "placeholder-parts"]) require(require("../support/app-source-paths.cjs").appFile(m));
const A = Waffle, GP = WaffleGenericParts, PH = WafflePlaceholders, L = WaffleLibrary, SW = WaffleSymbolWizard;
const clone = v => JSON.parse(JSON.stringify(v));

{
  // Every family and offered package builds; ids are deterministic; pins carry function tags.
  let n = 0;
  for (const family of PH.ORDER) {
    const F = PH.FAMILIES[family];
    for (const params of [{}, {units: 2}, {units: 4}, {shutdown: true}, {pg: true, fb: true}, {bus: "spi"}, {bus: "qspi"}, {function: "nand", units: 4}, {function: "not", units: 6}, {type: "spdt"}]) {
      const p = F.params(params);
      for (const pkg of ["", ...F.packages(p)]) {
        const def = GP.make({family, params, package: pkg});
        assert.ok(L.validateDef(def).ok, family + " " + pkg + ": " + L.validateDef(def).errors[0]);
        assert.equal(def.generic.role, "placeholder");
        assert.equal(GP.make({family, params, package: pkg}).id, def.id, "deterministic id");
        assert.deepEqual(GP.make({family, params, package: pkg}), def, "byte for byte");
        const tagged = def.symbol.pins.filter(q => q.fn);
        assert.ok(tagged.length >= 2, family + ": function tags");
        if (pkg) {
          assert.ok(def.footprint.provisional, "provisional footprint");
          const pads = new Set(def.footprint.pads.map(q => String(q.number))), pins = new Set(def.symbol.pins.map(q => String(q.number)));
          for (const k of pads) assert.ok(pins.has(k), family + " " + pkg + ": pad " + k + " has a pin");
        } else assert.equal(def.footprint, undefined, "symbol only");
        n++;
      }
    }
  }
  const dual = GP.make({family: "opamp", params: {units: 2}, package: "SOIC-8"});
  assert.equal(dual.symbol.parts, 2, "one gate per unit, power shared");
  assert.deepEqual(dual.symbol.pins.filter(q => q.fn === "OUT").map(q => q.number).sort(), ["1", "7"], "LM358 pinout");
  const separate = GP.make({family: "opamp", params: {units: 2, power: "separate"}, package: "SOIC-8"});
  assert.equal(separate.symbol.parts, 3, "a separate power unit");
  const mem = GP.make({family: "memory", params: {bus: "parallel", address: 16, data: 8}, package: ""});
  assert.deepEqual(mem.symbol.pins.map(q => q.fn).filter(f => /^A\d/.test(f)).length, 16);
  assert.ok(["CS#", "WE#", "OE#", "V+", "GND"].every(f => mem.symbol.pins.some(q => q.fn === f)));
  assert.throws(() => GP.make({family: "opamp", params: {units: 2}, package: "SOT-23-5"}), /no package/);
  console.log("PASS " + n + " placeholder definitions: deterministic, function-tagged, provisional or symbol-only footprints");
}
{
  // Function inference from library pin names.
  const f = (name, family) => { const r = PH.infer(name, family); return r ? r.fn + "/" + r.unit : null; };
  assert.equal(f("+INA", "opamp"), "IN+/1"); assert.equal(f("INB-", "opamp"), "IN-/2"); assert.equal(f("IN−", "opamp"), "IN-/0"); assert.equal(f("1IN+", "opamp"), "IN+/1"); assert.equal(f("OUT2", "opamp"), "OUT/2");
  assert.equal(f("OUTA", "opamp"), "OUT/1"); assert.equal(f("VCC", "opamp"), "V+/0"); assert.equal(f("GND", "opamp"), "V-/0");
  assert.equal(f("~{SHDN}", "opamp"), "EN/0"); assert.equal(f("2Y", "logic"), "OUT/2"); assert.equal(f("A", "logic"), "IN1/1");
  assert.equal(f("ADJ", "ldo"), "FB/0"); assert.equal(f("PA7", "mcu"), "GPIO/0"); assert.equal(f("A12", "memory"), "A12/0"); assert.equal(f("CS#", "memory"), "CS#/0");
  console.log("PASS function inference: channel forms, active-low marks, supply aliases");
}

// A schematic drawn with placeholders, then resolved to a real dual op-amp.
const p = A.project("Sketch", []);
const sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
const ua = GP.place(p, sch, [50.8, 50.8], {family: "opamp", params: {units: 2}, package: "SOIC-8"}).part;
ua.ref = "U1";
const ub = A.instantiate(p, p.library.find(d => d.id === ua.def), [101.6, 50.8]); ub.ref = "U1"; ub.unit = 2; ub.link = ua.link; ub.value = ua.value; sch.items.push(ub);
const phDef = p.library.find(d => d.id === ua.def);
const tip = (item, fn) => A.pins(item, phDef, "schematic").find(q => phDef.symbol.pins.find(x => x.number === q.number && (x.part || 0) === (q.part ?? x.part ?? 0))?.fn === fn)?.at;
const label = (at, text) => { sch.items.push({id: A.id(), kind: "wire", points: [at, [at[0] - 5.08, at[1]]]}, {id: A.id(), kind: "netlabel", text, x: at[0] - 5.08, y: at[1]}); };
const pinAt = (item, fn) => { const pin = phDef.symbol.pins.find(x => x.fn === fn && ((x.part || 0) === (item.unit || 1) || !x.part)); return A.pins(item, phDef, "schematic").find(q => String(q.number) === String(pin.number)).at; };
label(pinAt(ua, "IN+"), "SIG_IN"); label(pinAt(ua, "OUT"), "SIG_MID"); label(pinAt(ub, "IN+"), "SIG_MID"); label(pinAt(ub, "OUT"), "SIG_OUT");
void tip;
pcb.items.push({...A.instantiate(p, phDef, [10, 10]), ref: "U1", link: ua.link, pinNets: {"3": "SIG_IN", "1": "SIG_MID", "5": "SIG_MID", "7": "SIG_OUT"}});

// The real part: OPA2333-style dual op-amp with channel-named pins and no function tags, two gates.
const table = SW.detect("Pin\tName\tType\tGate\n1\tOUTA\toutput\tA\n2\t-INA\tinput\tA\n3\t+INA\tinput\tA\n4\tV-\tpower\t\n5\t+INB\tinput\tB\n6\t-INB\tinput\tB\n7\tOUTB\toutput\tB\n8\tV+\tpower\t");
const built = SW.build(SW.pinsOf(table).pins, {layout: "gates", name: "OPA2333", prefix: "U", footprint: GP.make({family: "opamp", params: {units: 2}, package: "SOIC-8"}).footprint});
const real = {...built.def, id: "opa2333", name: "OPA2333 · SOIC-8", parameters: {Manufacturer: "TI", MPN: "OPA2333AIDR"}};
delete real.footprint.provisional;
p.library.push(real);

{
  const m = PH.mapping(p, ua, real);
  assert.deepEqual(m.missing, [], "every connected function is covered");
  assert.equal(m.map["3"], "3"); assert.equal(m.map["7"], "7"); assert.ok(m.inferred.length >= 6, "tags inferred from names");
  const c = PH.candidates(p, ua, {sources: false});
  assert.equal(c[0].def_id, "opa2333");
  assert.ok(!PH.candidates(p, ua, {sources: false}).some(x => x.def_id === ua.def), "placeholders are never candidates");
  // A single op-amp cannot serve unit 2's connections.
  const single = {...GP.make({family: "opamp", params: {}, package: "SOT-23-5"}), id: "lmv321", name: "LMV321", generic: undefined};
  delete single.generic; single.symbol.pins.forEach(q => delete q.fn);
  const sm = PH.mapping(p, ua, single);
  assert.ok(sm.missing.length > 0, "unit 2 has nowhere to go");
  console.log("PASS mapping by function: units in order, inferred tags, coverage of connected pins, candidates ranked");
}
{
  // A library of 600 op-amps ahead of the placeholder: each call mapped every one after finding the placeholder
  // in the library again (361,802 visits here), and inferred every pin's function again on every call.
  const many = [];
  for (let k = 0; k < 600; k++) { const d = clone(real); d.id = "amp" + k; d.name = "AMP" + k; if (k % 3) d.symbol.pins[k % 8].name = "NC"; many.push(d); }
  const big = {...p, library: [...many, ...p.library]}, find = big.library.find;
  let visits = 0, inferred = 0;
  big.library.find = function (fn, self) { return find.call(this, (d, i, a) => (visits++, fn.call(self, d, i, a))); };
  const normalize = String.prototype.normalize;
  String.prototype.normalize = function (...a) { inferred++; return normalize.apply(this, a); };
  const names = list => list.map(c => c.def_id + ":" + c.score);
  let version = 1, unrecorded = false, held = big;
  try {
    const plain = names(PH.candidates(big, ua, {sources: false, complete: false})), bare = inferred;
    inferred = 0; PH.candidates(big, ua, {sources: false, complete: false});
    assert.ok(bare > 0 && inferred === bare, "without a change journal nothing is kept");
    globalThis.WaffleJournal = {libraryVersion: () => version, unrecorded: () => unrecorded, root: () => held};
    visits = 0; inferred = 0;
    assert.deepEqual(names(PH.candidates(big, ua, {sources: false, complete: false})), plain, "the same ranking");
    assert.ok(visits <= big.library.length, visits + " library visits for " + big.library.length + " definitions");
    inferred = 0; PH.candidates(big, ua, {sources: false, complete: false});
    assert.equal(inferred, 0, "the pins' functions are kept while the library is unchanged");
    held = p; inferred = 0; PH.candidates(big, ua, {sources: false, complete: false});
    assert.ok(inferred > 0, "nothing is kept for a project the journal does not hold"); held = big;
    // A library edit: the next call reads the pins again.
    many[0].symbol.pins[0].name = "NC"; version++;
    const edited = names(PH.candidates(big, ua, {sources: false, complete: false}));
    assert.ok(inferred > 0 && !edited.includes(plain.find(x => x.startsWith("amp0:"))), "an edited definition is mapped again");
    unrecorded = true; inferred = 0; PH.candidates(big, ua, {sources: false, complete: false}); const live = inferred;
    inferred = 0; PH.candidates(big, ua, {sources: false, complete: false});
    assert.ok(live > 0 && inferred === live, "nothing is kept while an edit is unrecorded");
  } finally { delete globalThis.WaffleJournal; String.prototype.normalize = normalize; }
}
{
  // MCP's persistent worker loads the change journal but records nothing in it, so its library version stays
  // put while a command edits a definition in place: the next ranking reads the edited pins.
  const had = globalThis.WaffleJournal;
  require(require("../support/app-source-paths.cjs").appFile("undo-store.js"));
  try {
    const amp = {...clone(real), id: "amp-live", name: "AMP-LIVE"}, q = {...p, library: [amp, ...p.library]};
    const rank = () => PH.candidates(q, ua, {sources: false, complete: false}).map(c => c.def_id + ":" + c.score).join();
    const before = rank();
    assert.ok(before.includes("amp-live:"));
    for (const pin of amp.symbol.pins) if (/IN/.test(pin.name)) pin.name = "NC";
    const fresh = PH.candidates(clone(q), ua, {sources: false, complete: false}).map(c => c.def_id + ":" + c.score).join();
    assert.notEqual(fresh, before);
    assert.equal(rank(), fresh, "the in-place edit is seen");
  } finally { if (had) globalThis.WaffleJournal = had; else delete globalThis.WaffleJournal; }
}
{
  // Library sources: their definitions are read through the store's cached parse, so the pins' functions are
  // kept for them too; Resolve adds the one asked for, not the first candidate.
  const store = new Map(), storage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)};
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});
  const q = clone(p), part = q.documents.flatMap(d => d.items).find(i => i.id === ua.id);
  q.library = q.library.filter(d => d.id !== real.id);
  storage.setItem("atrium.libraries.v1", JSON.stringify([{id: "src", name: "Shelf", defs: [{...clone(real), id: "src-a", name: "SRC-A"}, {...clone(real), id: "src-b", name: "SRC-B"}]}]));
  const normalize = String.prototype.normalize;
  let inferred = 0;
  String.prototype.normalize = function (...a) { inferred++; return normalize.apply(this, a); };
  globalThis.WaffleJournal = {libraryVersion: () => 1, unrecorded: () => false, root: () => q};
  try {
    const first = PH.candidates(q, part).map(c => c.def_id);
    assert.deepEqual(first.filter(id => id.startsWith("src-")), ["src-a", "src-b"]);
    inferred = 0; PH.candidates(q, part);
    assert.equal(inferred, 0, "a library source's pins are kept while its stored text is unchanged");
    const r = PH.headless("resolve", {part_id: part.id, resolve_def_id: "src-b"}, {project: () => q, mutable: () => q, touched() {}});
    assert.ok(!r.refused);
    assert.equal(q.library.find(d => d.id === part.def)?.name, "SRC-B", "the source definition asked for");
  } finally {
    String.prototype.normalize = normalize; delete globalThis.WaffleJournal;
    if (had) Object.defineProperty(globalThis, "localStorage", had); else delete globalThis.localStorage;
  }
  console.log("PASS candidate pins kept only for a project the change journal holds; library sources kept and resolved by id");
}
{
  // The kept pins are per family: one regulator's pins read as an LDO's (VIN, VOUT) and as an op-amp's (OUT, V-).
  const q = clone(p), s = q.documents.find(d => d.kind === "schematic"), amp = s.items.find(i => i.id === ua.id);
  const reg = GP.place(q, s, [150, 50], {family: "ldo", params: {}, package: null}).part;
  q.library.push({id: "reg", name: "REG", prefix: "U", symbol: {pins: ["VIN", "VOUT", "GND", "EN"].map((name, k) => ({number: String(k + 1), name, x: 0, y: k * 2.54, len: 2.54, dir: "left"})), shapes: []}});
  const maps = () => [reg, amp, reg].map(part => JSON.stringify(PH.candidates(q, part, {sources: false, complete: false}).find(c => c.def_id === "reg")?.map));
  const fresh = maps();
  assert.notEqual(fresh[0], fresh[1], "the two families map the regulator differently");
  globalThis.WaffleJournal = {libraryVersion: () => 1, unrecorded: () => false, root: () => q};
  try { assert.deepEqual(maps(), fresh, "each family reads its own kept pins"); } finally { delete globalThis.WaffleJournal; }
  console.log("PASS kept candidate pins are per family");
}
{
  const nets = () => { const c = A.connectivity(sch, new Map(p.library.map(d => [d.id, d]))).byPin; return [ua, ub].map(i => [...c].filter(([k]) => k.startsWith(i.id + "/")).map(([k, v]) => k.slice(i.id.length + 1) + "=" + v).sort()); };
  const before = nets(), snapshot = clone(p);
  const r = PH.resolve(p, ua, "opa2333");
  assert.ok(!r.refused, r.message); assert.equal(ua.def, "opa2333"); assert.equal(ub.def, "opa2333");
  // WaffleDiff: one semantic library.resolved change per placed unit, not "symbol changed".
  for (const m of ["sch-objects", "hierarchy", "altium-rules", "pcb-draw", "component-classes", "rules", "diff"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const diff = WaffleDiff.compare(snapshot, clone(p)), kinds = diff.changes.map(c => c.kind);
  assert.ok(kinds.filter(k => k === "library.resolved").length >= 2, kinds.join(", "));
  assert.ok(!kinds.includes("part.symbol") && !kinds.includes("part.footprint"), kinds.join(", "));
  assert.match(diff.changes.find(c => c.kind === "library.resolved").text, /U1 opamp placeholder → OPA2333 · SOIC-8, \d+ pins mapped/);
  assert.deepEqual(nets(), before, "every pin keeps its net");
  assert.equal(ua.resolvedFrom.family, "opamp"); assert.equal(ua.resolvedFrom.map["7"], "7");
  const board = pcb.items.find(i => i.ref === "U1");
  assert.equal(board.def, "opa2333"); assert.equal(board.pinNets["7"], "SIG_OUT");
  assert.ok(!p.library.some(d => PH.isPlaceholder(d)), "the unused placeholder definition is pruned");
  assert.ok(!Object.keys(ua.parameters || {}).some(k => /mpn/i.test(k)), "nothing is written onto the part's parameters");
  assert.equal(PH.unresolved(p).length, 0);
  // Revert to placeholder and back.
  const back = PH.revert(p, ua);
  assert.ok(PH.isPlaceholder(p.library.find(d => d.id === back.def_id)));
  assert.deepEqual(nets(), before, "revert keeps the nets");
  assert.equal(PH.unresolved(p)[0].ref, "U1");
  assert.equal(pcb.items.find(i => i.ref === "U1").pinNets["7"], "SIG_OUT");
  console.log("PASS resolve keeps every net on sheet and board, records resolvedFrom, prunes the placeholder; revert restores it");
}
{
  // BOM status and the Design Insight list unresolved placeholders.
  for (const m of ["variants", "multichannel", "zip", "bom"]) require(require("../support/app-source-paths.cjs").appFile(m));
  const rows = WaffleBOM.build(WaffleBOM.collect(p, {}), {});
  const line = rows.find(r => r.refs.includes("U1"));
  assert.ok(line.status.includes("placeholder") && !line.status.includes("missing-mpn"), JSON.stringify(line.status));
  assert.match(line.values.status, /Placeholder/);
  for (const m of ["sch-objects", "erc", "insights", "insights-sch"]) require(require("../support/app-source-paths.cjs").appFile(m));
  const ins = WaffleInsights.analyze(p, sch);
  const hit = (ins.insights || ins).filter(x => x.check === "placeholder");
  assert.equal(hit.length, 1, JSON.stringify((ins.insights || ins).map(x => x.check)));
  assert.match(hit[0].message, /U1/);
  console.log("PASS BOM Placeholder status (not No MPN) and the unresolved-placeholder Insight");
}
{
  // A build without the placeholder module (the 1.3 generic-parts code) keeps the definitions: check()
  // reports them as unknown instead of throwing, prune keeps them while placed, the file validates.
  const saved = JSON.parse(JSON.stringify(p));
  delete globalThis.WaffleGenericParts; delete require.cache[require.resolve("../../app/packages/library/generic-parts.js")];
  require("../../app/packages/library/generic-parts.js");
  const old = globalThis.WaffleGenericParts;
  assert.notEqual(old, GP);
  const states = old.check(saved).map(x => x.state);
  assert.ok(states.every(s => s === "unknown" || s === "customised"), states.join(","));
  assert.equal(old.prune(saved), 0);
  A.validate(clone(saved));
  globalThis.WaffleGenericParts = GP;
  console.log("PASS older generic-parts code keeps placeholders (unknown family: no throw, not pruned)");
}
{
  // Release pre-flight: an unresolved placeholder warns (a provisional footprint fabricates); one with
  // no footprint fails; the "Release (placeholders resolved)" set fails on any.
  if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
  for (const m of ["altium-rules", "rules", "connectivity", "drc", "messages", "spatial", "pcb-appearance", "pcb-pours", "stackup", "board-shape", "rigid-flex", "fab-outputs", "fab-presets",
    "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "step-export", "kicad-export", "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs", "release"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const gate = (proj, set) => WaffleRelease.preflight(proj, set).checks.find(c => c.id === "placeholders");
  assert.equal(gate(p, "Generic fab + assembly").status, "warn", "a provisional footprint only warns");
  assert.equal(gate(p, "Release (placeholders resolved)").status, "fail", "the release set blocks");
  const bare = clone(p), s = bare.documents.find(d => d.kind === "schematic");
  GP.place(bare, s, [150, 50], {family: "memory", params: {bus: "parallel"}, package: null}).part.ref = "U7";
  const g = gate(bare, "Generic fab + assembly");
  assert.equal(g.status, "fail"); assert.match(g.items.find(i => /^U7/.test(i.text)).text, /no footprint/);
  console.log("PASS release gate: provisional placeholders warn, footprint-less ones fail, the release set blocks on any");
}
{
  // Regression: Place Placeholder dialog radio group supports arrow-key navigation and retains focus.
  for (const m of ["nav-common", "generic-parts-ui", "placeholder-ui"]) require(require("../support/app-source-paths.cjs").appFile(m));
  const {withMiniDOM} = require("./support/mini-dom.cjs");
  withMiniDOM(({doc}) => {
    // The dialog builder and the kit it composes, loaded against this document.
    for (const m of ["dialog", "kit"]) require(require("../support/app-source-paths.cjs").appFile(m));
    globalThis.WaffleShell = {dialog: WaffleUI.dialog};
    const dlg = WafflePlaceholderUI.placeDialog({project: () => p});
    const first = dlg.querySelector('[role="radio"][aria-checked="true"]');
    assert.equal(first.textContent, PH.FAMILIES[PH.ORDER[0]].title);
    first.focus();
    first.dispatchEvent({type: "keydown", key: "ArrowDown", bubbles: true});
    const next = dlg.querySelector('[role="radio"][aria-checked="true"]');
    assert.equal(next.textContent, PH.FAMILIES[PH.ORDER[1]].title, "ArrowDown moves to the next placeholder family");
    assert.equal(doc.activeElement, next, "focus stays on the newly selected tile");
    dlg.close();
  }, {stubCanvas: true});
  console.log("PASS Place Placeholder radio-group keyboard navigation");
}
{
  // MCP's headless.js installs a change journal whose library version is the session's, moved by every edit
  // (touched()). Gate views are kept across read-only commands; a command that regates a symbol and
  // recompiles in one call, and the commands after it, read the new gates.
  const had = globalThis.WaffleJournal;
  delete globalThis.WaffleJournal; delete require.cache[require.resolve("../../app/kernel/journal/fixed-journal.js")];
  require("../../app/kernel/transactions/proposal.js");
  require("../../app/kernel/transactions/commit.js");require("../../app/kernel/transactions/headless-keeper.js"); require("../../mcp/headless.js");
  const H = (op, args = {}, body) => { const r = WaffleHeadless(JSON.stringify({op, args}), body), head = JSON.parse(r.split("\n")[0]); if (head.error) throw Error(op + ": " + head.error); return [head, r.slice(r.indexOf("\n") + 1)]; };
  try {
    const q = A.project("Gates", []), s = q.documents.find(d => d.kind === "schematic");
    const quad = {id: "quad", name: "QUAD", prefix: "U", symbol: {parts: 4, pins: [], shapes: []}};
    for (let u = 1; u <= 4; u++) for (let k = 0; k < 3; k++) quad.symbol.pins.push({number: String(u * 3 + k), name: "P" + k, part: u, x: 0, y: k * 2.54, len: 2.54, dir: "left", electrical: 1});
    q.library.push(quad);
    for (let i = 0; i < 50; i++) for (let u = 1; u <= 4; u++) s.items.push({...A.instantiate(q, quad, [u * 20, i * 20]), unit: u, ref: "U" + i});
    H("load", {digest: "gates"}, JSON.stringify(q));
    const live = () => WaffleJournal.root().library.find(d => d.id === "quad").symbol;
    let built = 0;
    const filter = Array.prototype.filter, count = pins => { pins.filter = function (...a) { built++; return filter.apply(this, a); }; };
    count(live().pins);
    const first = H("erc")[0];
    assert.equal(built, 4, "one command builds each of the four gate views once for 200 parts");
    built = 0; assert.deepEqual(H("erc")[0], first);
    assert.equal(built, 0, "a read-only command reuses them");
    // Regate: every unit-1 pin moves to unit 2, in one command that also updates the placed parts.
    const pins = quad.symbol.pins.map(p => ({number: p.number, name: p.name, part: p.part === 1 ? 2 : p.part, x: p.x, y: p.y, orientation: "left"}));
    H("library_create_symbol", {def_id: "quad", pins, gates: 4});
    assert.deepEqual(A.gate(live(), {unit: 1}).pins.length, 0, "gate 1 is empty after the regate");
    const after = H("erc")[0], saved = H("export")[1];
    H("load", {digest: "fresh"}, saved);
    assert.deepEqual(H("erc")[0], after, "the session's checks match a fresh load of the regated project");
  } finally { if (had) globalThis.WaffleJournal = had; else delete globalThis.WaffleJournal; }
  console.log("PASS headless change journal: gate views kept across read-only commands, a regate is seen");
}
