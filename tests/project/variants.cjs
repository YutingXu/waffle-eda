"use strict";
// Assembly variants (variants.js) and the outputs, canvas overlay, BOM, STEP, and undo declarations that follow them.
const assert = require("node:assert/strict"), WaffleCommandsHeadless = require("../support/command-host.cjs");
const {loadApp, partByRef: part, withGlobals, checkThrows} = require("../support/project-test.cjs"); loadApp("model");
// Opening a project does not depend on variants.js being loaded yet.
{
  const p = Waffle.project("Variants"), first = {id: "a", name: "Lite"}, second = {id: "Lite", name: "Pro"}; p.variants = [first, second]; p.activeVariant = second.id; Waffle.validate(p);
  const vs = Waffle.variants; assert.deepEqual([vs.current(p), vs.current(p, "Lite"), vs.current(p, " lite "), vs.current(p, null)], [second, second, first, null]);
  const stale = {...p, variants: [first]}; Waffle.validate(stale); loadApp("@commands");
  assert.deepEqual([WaffleCommandsHeadless.run(stale, "list_variants", {}).active, vs.current(stale), vs.find(stale, second),
    vs.current(stale, second.id), vs.current({...p, variantApplied: second})], [null, null, null, first, null]);
  checkThrows([[() => vs.current(stale, second), /no assembly variant/], [() => vs.current(p, "missing"), /no assembly variant/],
    [() => Waffle.validate({...p, variants: [first, {...second, name: " lite "}]}), /two variants/]]);
  first.parts = {x: {fitted: "no"}}; assert.throws(() => Waffle.validate(p), /fitted must be/);
}
loadApp("parts", "zip", "bom", "variants"); const A = Waffle, B = WaffleBOM, V = WaffleVariants; for (const k of ["list", "find", "current", "validate"]) assert.equal(V[k], A.variants[k]);
const base = WaffleParts.example(), [sch, brd] = base.documents, key = ref => V.keyOf(part(sch, ref)); assert.ok(part(sch, "R1") && part(brd, "R1") && key("R1") === part(brd, "R1").link);

// Purchasing aliases, stale active ID shadowing name, reused parameter object invalidation
for (const names of [["MPN", "Manufacturer Part Number"], ["Manufacturer Part Number", "MPN"]]) {
  const q = A.clone(base), res = part(q.documents[0], "R1"), v = V.create(q, {name: "Tint"}); res.parameters = Object.fromEntries(names.map(k => [k, k === "MPN" ? "  " : "RC-10"]));
  const mpn = variant => B.collect(q, {variant}).parts.find(e => e.ref === "R1").mpn; V.setParts(q, v.id, [res.link], {params: {Color: "Red"}});
  assert.deepEqual([mpn(null), mpn(v.id)], ["RC-10", "RC-10"]); V.setParts(q, v.id, [res.link], {params: {MPN: null}}); assert.equal(mpn(v.id), "");
}
{
  const q = A.clone(base), other = V.create(q, {name: "gone"}); V.setParts(q, other.id, [key("R1")], {fitted: false}); q.activeVariant = "gone";
  assert.deepEqual([V.forOutput(q).variantApplied, V.forOutput(q, "gone").variantApplied.id, WaffleCommandsHeadless.run(q, "set_variant", {variant: "gone"})],
    [null, other.id, {before: null, active: "gone"}]);
  q.variantApplied = {id: "gone", name: "Former"}; assert.deepEqual([V.appliedParameters(q), V.appliedDescription(q)], [null, null]);
}
{
  const prj = A.clone(base), [sheet, board] = prj.documents, fp = part(board, "R1"), params = part(sheet, "R1").parameters = {bom_status: "DNP"};
  for (const status of ["DNP", "Fitted", "DNI"]) {
    params.bom_status = status; const fitted = status === "Fitted";
    assert.deepEqual([V.resolve(prj)[key("R1")].fitted, V.includer(prj)(fp), V.notFittedBoxes(prj, board, null, i => i === fp).length], [fitted, fitted, fitted ? 0 : 1]);
  }
}
// OrCAD ASSY_OPT / ASSEMBLY_OPTION base DNP detection, mayBeDnp fast-path, _NC stays fitted, variant {fitted: true} override
{
  const pp = A.partParameters, q = A.clone(base), [sheet, board] = q.documents, r1 = part(sheet, "R1"), r2 = part(sheet, "R2"), c1 = part(sheet, "C1");
  r1.value = "10K_NC";
  assert.deepEqual([pp.doNotPopulate(r1, r1.value), V.mayBeDnp(q), V.resolve(q, null)[key("R1")].fitted,
    V.includer(V.apply(q, null))(part(V.apply(q, null).documents[1], "R1"))], [false, false, true, true]);
  for (const val of ["", "STD"]) {
    r1.parameters = {ASSY_OPT: val};
    const ap = V.apply(q, null);
    assert.deepEqual([pp.doNotPopulate(r1, r1.value), V.resolve(q, null)[key("R1")].fitted, pp.isDnp(part(ap.documents[0], "R1"))], [false, true, false]);
  }
  r1.parameters = {ASSY_OPT: "DNP"};
  assert.equal(V.mayBeDnp(q), true);
  r2.parameters = {ASSEMBLY_OPTION: "DNI"};
  c1.parameters = {ASSY_OPT: "STD"};
  const apBase = V.apply(q, null);
  assert.deepEqual([pp.doNotPopulate(r1, r1.value), pp.doNotPopulate(r2, r2.value), pp.doNotPopulate(c1, c1.value),
    pp.isDnp(part(apBase.documents[0], "R1")), pp.isDnp(part(apBase.documents[0], "R2")), pp.isDnp(part(apBase.documents[0], "C1")),
    V.includer(apBase)(part(apBase.documents[1], "R1")), V.includer(apBase)(part(apBase.documents[1], "R2")), V.includer(apBase)(part(apBase.documents[1], "C1")),
    V.notFittedBoxes(q, board, null).length], [true, true, false, true, true, false, false, false, true, 2]);
  const full = V.create(q, {name: "Full"});
  V.setParts(q, full.id, [key("R1")], {fitted: true});
  assert.deepEqual(full.parts[key("R1")], {fitted: true});
  const resFull = V.resolve(q, full.id)[key("R1")], apFull = V.apply(q, full.id);
  assert.deepEqual([resFull.baseFitted, resFull.fitted, resFull.overridden, part(apFull.documents[0], "R1").dnp, part(apFull.documents[1], "R1").dnp,
    pp.isDnp(part(apFull.documents[0], "R1")), V.includer(q, full.id)(part(board, "R1")),
    B.collect(q, {variant: null}).dnp.some(e => e.ref === "R1"), B.collect(q, {variant: full.id}).dnp.some(e => e.ref === "R1")],
    [false, true, true, false, false, false, true, true, false]);
  // Definition-level ASSY_OPT also triggers mayBeDnp fast-path
  const qDef = A.clone(base), defR = {...A.clone(qDef.library.find(d => d.id === part(qDef.documents[0], "R1").def)), id: "d-assy", parameters: {ASSY_OPT: "DNP"}};
  qDef.library.push(defR); part(qDef.documents[0], "R1").def = defR.id;
  assert.deepEqual([V.mayBeDnp(qDef), V.resolve(qDef, null)[key("R1")].fitted], [true, false]);
}

// Data model, validation, editing, resolve, base DNP, compare, rows, unlinked & multi-board isolation
assert.deepEqual([V.list(base), V.current(base)], [[], null]); assert.throws(() => V.current(base, "Nope"), /no assembly variant called Nope/);
const p = A.clone(base), lite = V.create(p, {name: "Lite", description: "No output buffer"}), pro = V.create(p, {name: "Pro"});
assert.ok(p.variants.length === 2 && lite.id && pro.id && lite.id !== pro.id && V.create(p, {name: "lite"}).name === "lite 2");
V.remove(p, V.find(p, "LITE 2").id); assert.deepEqual([V.find(p, "pro"), V.find(p, pro.id)], [pro, pro]); V.validate(p.variants); A.validate(p);
for (const bad of [[{id: "a", name: "A"}, {id: "a", name: "B"}], [{id: "a", name: "A"}, {id: "b", name: " a "}], [{id: "a", name: ""}],
  [{id: "a", name: "A", parts: {x: {fitted: "no"}}}], [{id: "a", name: "A", parts: {x: {alternate: {def: 5}}}}],
  [{id: "a", name: "A", parts: {x: {params: {Value: 7}}}}], [{id: "a", name: "A", parts: {x: {colour: "red"}}}], [{id: "a", name: "A", extra: 1}]
]) assert.throws(() => V.validate(bad), /Assembly variants/);
V.validate([{id: "a", name: "A", parts: {x: {fitted: false}, y: {alternate: {def: "std-r", value: "1k", params: {MPN: "X", Old: null}}, params: {Note: "n"}}, z: {params: {}}}}]);
V.setParts(p, lite.id, [key("U1")], {fitted: false}); V.setParts(p, lite.id, [key("R2")], {alternate: {value: "4.7 kΩ", params: {"Manufacturer Part Number": "RC0603FR-074K7L"}}});
V.setParts(p, lite.id, [key("C1")], {params: {Tolerance: "5%"}}); V.setParts(p, pro.id, [key("R1")], {fitted: true});
assert.deepEqual([pro.parts, lite.parts[key("U1")], lite.parts[key("R2")]], [{}, {fitted: false}, {alternate: {value: "4.7 kΩ", params: {"Manufacturer Part Number": "RC0603FR-074K7L"}}}]);
const r = V.resolve(p, lite.id);
assert.deepEqual([r[key("U1")].fitted, r[key("U1")].baseFitted, r[key("U1")].items.length, r[key("R2")].fitted, r[key("R2")].alternate, r[key("R2")].value,
  r[key("R2")].params["Manufacturer Part Number"], r[key("C1")].params.Tolerance, r[key("C1")].alternate, r[key("R1")].overridden],
  [false, true, 2, true, true, "4.7 kΩ", "RC0603FR-074K7L", "5%", false, false]);
assert.ok(Object.values(V.resolve(p, null)).every(x => x.fitted));
V.setParts(p, pro.id, [key("R2")], {alternate: {def: "std-r", value: "1 kΩ"}}); assert.equal(V.resolve(p, pro.id)[key("R2")].value, "1 kΩ");
V.setParts(p, pro.id, [key("R2")], {fitted: false}); assert.deepEqual(pro.parts[key("R2")], {fitted: false});
V.setParts(p, pro.id, [key("R2")], {reset: true}); assert.deepEqual(pro.parts, {}); assert.throws(() => V.setParts(p, null, [key("R2")], {alternate: {value: "x"}}), /base design/);
V.setParts(p, null, [key("J2")], {fitted: false});
assert.deepEqual([part(sch, "J2").dnp, part(p.documents[0], "J2").dnp, part(p.documents[1], "J2").dnp,
  V.resolve(p, null)[key("J2")].fitted, V.resolve(p, lite.id)[key("J2")].fitted], [undefined, true, true, false, false]);
V.setParts(p, pro.id, [key("J2")], {fitted: true}); assert.deepEqual([pro.parts[key("J2")], V.resolve(p, pro.id)[key("J2")].fitted], [{fitted: true}, true]);
{ const q = A.clone(base); part(q.documents[0], "C2").parameters = {DNP: "Yes"}; assert.equal(V.resolve(q, null)[key("C2")].fitted, false); }
assert.deepEqual(V.compare(p, null, lite.id).map(x => x.ref + ":" + x.fields.join("+")), ["C1:params", "R2:value+params", "U1:fitted"]);
assert.ok(V.compare(p, lite.id, pro.id).some(x => x.ref === "J2" && x.fields[0] === "fitted")); const rows = V.rows(p);
assert.deepEqual([rows.map(x => x.ref), rows.find(x => x.ref === "U1").keys.length], [["C1", "C2", "J1", "J2", "R1", "R2", "U1"], 1]);
{
  const q = A.clone(base), pair = q.documents.map(d => part(d, "R1")); for (const item of pair) delete item.link;
  const row = V.rows(q).find(x => x.ref === "R1"); assert.equal(row.label, "R1"); V.setParts(q, null, row.keys, {fitted: false}); assert.ok(pair.every(i => i.dnp));
}
{
  loadApp("revisions"); const q = A.clone(base), [sheet, board] = q.documents, other = A.sheet("pcb", "Daughterboard"), local = {...part(board, "R1"), id: A.id()};
  delete local.link; other.items.push(local); q.documents.push(other); sheet.items.push({...part(sheet, "R1"), id: A.id()}); const v = V.create(q, {name: "Test"}); A.validate(q);
  const matches = V.rows(q).filter(x => x.ref === "R1"); assert.deepEqual(matches.map(x => [x.id, x.label]), [[key("R1"), "R1 · " + board.name], [local.id, "R1 · Daughterboard"]]);
  const edit = designators => WaffleCommandsHeadless.run(q, "variant_edit", {op: "set_parts", variant: v.id, designators, fitted: false});
  assert.throws(() => edit(["R2", "r1"]), /ambiguous/); assert.deepEqual(v.parts, {}); edit(["r2"]); assert.equal(v.parts[key("R2")].fitted, false);
  V.setParts(q, v.id, matches[0].keys, {fitted: false}); const restored = JSON.parse(JSON.stringify(q)); A.validate(restored); const inc = V.includer(restored, v.id);
  assert.ok(!inc(part(board, "R1")) && sheet.items.filter(i => i.ref === "R1").every(i => !inc(i)) && inc(local));
  assert.ok(B.collect(restored, {source: "pcb", board: other.id, variant: v.id}).parts.some(e => e.id === local.id));
}

// Rename, duplicate, active variant, apply / forOutput, alternate def, BOM, canvas overlay, parseParams
V.rename(p, lite.id, {name: "Lite edition", description: ""}); assert.deepEqual([lite.name, lite.description], ["Lite edition", undefined]);
assert.throws(() => V.rename(p, lite.id, {name: "pro"}), /already a variant/);
const copy = V.duplicate(p, lite.id); assert.ok(copy.name === "Lite edition copy" && copy.parts !== lite.parts); assert.deepEqual(copy.parts, lite.parts);
V.remove(p, copy.id); V.setActive(p, "Lite edition"); assert.deepEqual([p.activeVariant, V.current(p), V.current(p, null), V.current(p, "")], [lite.id, lite, null, null]); A.validate(p);
const applied = V.apply(p), ap = (d, ref) => part(applied.documents[d], ref);
assert.deepEqual([applied.activeVariant, applied.variantApplied, ap(0, "U1").dnp, ap(1, "U1").dnp, ap(0, "R2").value, ap(0, "R2").dnp,
  ap(0, "C1").parameters.Tolerance, part(p.documents[0], "U1").dnp], [undefined, {id: lite.id, name: "Lite edition"}, true, true, "4.7 kΩ", false, "5%", undefined]);
assert.equal(applied.documents[1].items.find(i => i.kind === "track"), p.documents[1].items.find(i => i.kind === "track"));
assert.deepEqual([V.forOutput(base), V.forOutput(applied), V.forOutput(p, null).variantApplied, part(V.forOutput(p, null).documents[0], "U1").dnp, V.current(applied)],
  [base, applied, null, undefined, null]);
const alt = {...A.clone(base.library.find(d => d.id === "std-r")), id: "alt-r", name: "Precision resistor", value: "10k 0.1%", parameters: {Manufacturer: "Vishay", MPN: "TNPW060310K0BEEA"}};
p.library.push(alt); V.setParts(p, lite.id, [key("R1")], {alternate: {def: "alt-r"}});
const a2 = V.apply(p, lite.id), r1s = part(a2.documents[0], "R1"), r1b = part(a2.documents[1], "R1"), inc = V.includer(p);
assert.deepEqual([r1s.def, r1s.value, r1s.parameters, r1b.def, r1b.value, r1b.parameters.MPN, V.resolve(p, lite.id)[key("R1")].def, inc(part(brd, "U1")), inc(part(brd, "R1"))],
  ["alt-r", "10k 0.1%", {Manufacturer: "Vishay", MPN: "TNPW060310K0BEEA"}, "std-r", "10k 0.1%", "TNPW060310K0BEEA", "alt-r", false, true]);
let c = B.collect(p); assert.ok(c.variant.name === "Lite edition" && c.dnp.some(e => e.ref === "U1") && c.dnp.some(e => e.ref === "J2"));
assert.deepEqual([c.parts.find(e => e.ref === "R2").comment, c.parts.find(e => e.ref === "R1").mpn, c.parts.find(e => e.ref === "R1").item],
  ["4.7 kΩ", "TNPW060310K0BEEA", part(p.documents[0], "R1")]);
c = B.collect(p, {variant: ""}); assert.ok(c.variant === null && !c.dnp.some(e => e.ref === "U1") && c.dnp.some(e => e.ref === "J2"));
c = B.collect(p, {variant: "Pro"}); assert.ok(c.variant.name === "Pro" && !c.dnp.some(e => e.ref === "J2")); assert.throws(() => B.collect(p, {variant: "Nope"}), /no assembly variant/);
assert.equal(B.collect(V.apply(p, "Pro")).variant.name, "Pro"); const now = "2026-01-02T00:00:00Z"; let rep = B.report(p, {now});
assert.ok(rep.variant === "Lite edition" && B.csv(rep).includes("Variant,Lite edition") && B.html(rep).includes("<dt>Variant</dt><dd>Lite edition</dd>"));
rep = B.report(p, {variant: "", now}); assert.ok(rep.variant === undefined && !B.csv(rep).includes("Variant,")); B.saveView(p, {name: "Pro build", variant: pro.id});
assert.deepEqual([B.findView(p, "Pro build").variant, B.report(p, {view: "Pro build", now}).variant, B.report(base, {now}).variant, B.collect(base).variant], [pro.id, "Pro", undefined, null]);
A.validate(p); const boxes = V.notFittedBoxes(p, p.documents[1]); assert.ok(boxes.length === 2 && boxes.every(b => b.length === 4 && b[2] > b[0] && b[3] > b[1]));
assert.deepEqual([V.notFittedBoxes(p, p.documents[1], "Pro").length, V.notFittedBoxes(p, p.documents[1], null).length], [0, 1]);
const calls = [], seen = {fill: [], stroke: [], width: [], alpha: []};
const ctxSeen = new Proxy({}, {get: (t, k) => k in t ? t[k] : () => calls.push(k),
  set: (t, k, v) => { ({fillStyle: seen.fill, strokeStyle: seen.stroke, lineWidth: seen.width, globalAlpha: seen.alpha})[k]?.push(v); t[k] = v; return true; }});
V.paint(ctxSeen, boxes, 10, "pcb"); assert.deepEqual([calls.filter(k => k === "fillRect").length, calls.filter(k => k === "stroke").length], [2, 2]);
assert.ok(seen.alpha.every(a => a <= .5) && seen.width.every(w => Math.abs(w * 10 - 1.25) < 1e-9));
assert.ok([...seen.fill, ...seen.stroke].every(col => /^#(?:([0-9a-f])\1{5}|fffcf8)$/i.test(col)));
seen.width.length = 0; V.paint(ctxSeen, boxes, 200, "schematic"); assert.ok(seen.width.every(w => Math.abs(w * 200 - 1.25) < 1e-9));
assert.deepEqual([V.parseParams("Value = 4.7k\n\n -Supplier \nNote=a=b"), V.formatParams({Value: "4.7k", Supplier: null})], [{Value: "4.7k", Supplier: null, Note: "a=b"}, "Value = 4.7k\n-Supplier"]);
assert.throws(() => V.parseParams("just text"), /Name = value/);

// Integration: FabOutputs, STEP, declared undo edits, standalone baseDnp item override (#7)
{
  const broken = A.clone(p); broken.variants[0].parts.x = {fitted: "no"}; assert.throws(() => A.validate(broken));
  const notList = A.clone(p); notList.variants = {}; assert.throws(() => A.validate(notList)); loadApp("pcb-appearance", "pcb-pours", "stackup", "fab-outputs", "step-export");
  const F = WaffleFabOutputs, boardId = p.documents[1].id, m = F.analyse(p, boardId), pl = F.plan(m, {date: new Date(0)});
  const pnp = F.pickPlace ? F.generate(m, pl, pl.files.find(f => f.kind === "pnp")).content : ""; const svg = F.generate(m, pl, pl.files.find(f => f.kind === "assembly")).content;
  assert.ok([...m.dnp].some(i => i.ref === "U1") && !/\bU1\b/.test(pnp) && /\bR2\b/.test(pnp) && ![...F.analyse(p, boardId, {variant: "Pro"}).dnp].some(i => i.ref === "U1"));
  assert.ok(svg.includes("Variant Lite edition") && svg.includes("#d0281e")); const names = o => WaffleSTEP.model(p, boardId, o).parts.map(x => x.ref);
  assert.ok(!names().includes("U1") && names().includes("R1") && names({variant: "Pro"}).includes("U1") && names({include: () => true}).includes("J2"));
}
{
  loadApp("uuid-v7", "undo-store"); const {declared} = require("../support/declared-edit.cjs"), FIELDS = [{fields: ["variants", "activeVariant"]}];
  const q = A.clone(base), qkey = ref => V.keyOf(part(q.documents[0], ref)); const v = declared(q, () => V.create(q, {name: "Lite"}), {hint: FIELDS, label: "create"});
  for (const [id, ref, patch, label] of [[v.id, "U1", {fitted: false}, "not fitted"], [v.id, "R2", {alternate: {value: "4.7 kΩ"}}, "alternate"],
    [v.id, "C1", {params: {Tolerance: "5%"}}, "params"], [null, "J2", {fitted: false}, "base not fitted"]])
    declared(q, t => V.setParts(q, id, [qkey(ref)], patch, t), {label});
  assert.throws(() => declared(q, () => V.setParts(q, null, [qkey("J1")], {fitted: false}), {hint: FIELDS, label: "incomplete"}), /did not report/);
  declared(q, () => V.setActive(q, v.id), {hint: FIELDS, label: "active"}); declared(q, () => V.rename(q, v.id, {name: "Lite edition"}), {hint: FIELDS, label: "rename"});
  declared(q, () => V.remove(q, v.id), {hint: FIELDS, label: "remove"});
}
{
  const q = A.clone(base), r1 = part(q.documents[0], "R1"), r2 = part(q.documents[0], "R2");
  const d1 = {...A.clone(q.library.find(d => d.id === r1.def)), id: "d-dnp", parameters: {DNP: "Yes"}};
  const d2 = {...A.clone(q.library.find(d => d.id === r2.def)), id: "d-unfit", parameters: {Fitted: "No"}};
  q.library.push(d1, d2); r1.def = d1.id; r1.parameters = {DNP: "No"}; r2.def = d2.id; r2.parameters = {Fitted: "Yes"}; const prevPP = A.partParameters;
  try {
    withGlobals({WaffleBOM: undefined}, () => {
      let res = V.resolve(q, null); assert.deepEqual([res[V.keyOf(r1)].baseFitted, res[V.keyOf(r2)].baseFitted], [true, true]);
      delete A.partParameters; res = V.resolve(q, null); assert.deepEqual([res[V.keyOf(r1)].baseFitted, res[V.keyOf(r2)].baseFitted], [true, true]);
    });
  } finally { A.partParameters = prevPP; }
}
console.log("variants: ok");
