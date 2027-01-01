"use strict";
// Paste Special, Paste Array and the rubber stamp's plan (paste-special.js) on schematics
// and boards: designator modes, label increment, keep-net-names and array spacing.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "edit-selection", "sch-place", "paste-special"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, ES = WaffleEditSelection, PS = WafflePasteSpecial;
const R = WaffleParts.catalogue.find(d => d.id === "std-r");
const defsFor = p => new Map(p.library.map(d => [d.id, d]));
function setup() {
  const p = A.project("PS", WaffleParts.catalogue), sch = p.documents[0], pcb = p.documents[1];
  const r = {...A.instantiate(p, R, [10, 10]), ref:"R1"}; sch.items.push(r);
  const w = {id:A.id(), kind:"wire", points:[[0, 0], [5, 0]]}; sch.items.push(w);
  const lab = {id:A.id(), kind:"netlabel", x:5, y:0, text:"D0"}; sch.items.push(lab);
  const clip = ES.capture(sch, defsFor(p), new Set([r.id, w.id, lab.id]));
  return {p, sch, pcb, r, clip};
}
const parts = doc => doc.items.filter(i => i.kind === "part").map(i => i.ref);

// 1. Paste Special: re-annotate (default), keep, increment; labels keep or step.
{
  const {p, sch, clip} = setup();
  let plan = PS.build(p, sch, clip, defsFor(p), {});
  plan.commit([50, 0]);
  assert.deepEqual(parts(sch), ["R1", "R2"], "re-annotate takes the next free designator");
  assert.deepEqual(sch.items.filter(i => i.kind === "netlabel").map(i => i.text), ["D0", "D0"], "labels keep their names by default");
  plan = PS.build(p, sch, clip, defsFor(p), {designators:"keep", labels:"increment"});
  plan.commit([0, 50]);
  assert.deepEqual(parts(sch), ["R1", "R2", "R1"], "keep designators");
  assert.equal(sch.items.filter(i => i.kind === "netlabel").at(-1).text, "D1", "label stepped once");
  const ids = new Set(sch.items.map(i => i.id)); assert.equal(ids.size, sch.items.length, "every pasted object has a fresh id");
  A.validate(A.clone(p));
}

// 2. Paste Array: count, spacing and text increment; one commit adds every copy.
{
  const {p, sch, clip, r} = setup();
  const plan = PS.build(p, sch, clip, defsFor(p), {count:4, dx:20, dy:0, designators:"increment", labels:"increment", step:1});
  assert.equal(plan.copies, 4); assert.equal(plan.items.length, 12);
  const ids = plan.commit([0, 40]);
  assert.equal(ids.length, 12);
  const copies = sch.items.filter(i => i.kind === "part" && i.id !== r.id);
  assert.deepEqual(copies.map(i => i.ref), ["R2", "R3", "R4", "R5"], "R1 steps to R2…R5");
  assert.deepEqual(copies.map(i => i.x), [0, 20, 40, 60], "copies sit at the X spacing from the click");
  assert.ok(copies.every(i => i.y === 40));
  assert.deepEqual(sch.items.filter(i => i.kind === "netlabel").map(i => i.text), ["D0", "D1", "D2", "D3", "D4"]);
  // A step of 2 skips names and moves on past used designators.
  const plan2 = PS.build(p, sch, clip, defsFor(p), {count:2, dx:0, dy:10, designators:"increment", step:2});
  plan2.commit([0, 80]);
  assert.deepEqual(parts(sch).slice(-2), ["R7", "R9"], "R3 and R5 are taken, so each copy steps on by 2 to a free one");
  A.validate(A.clone(p));
}

const {padNet} = require("../../app/kernel/geometry/resolved-land.js");
// 3. Boards: keep net names (on by default) or clear them.
{
  const p = A.project("PCB", WaffleParts.catalogue), pcb = p.documents[1];
  const t = {id:A.id(), kind:"track", points:[[0, 0], [5, 0]], width:.25, layer:"Top", net:"VCC"};
  const via = {id:A.id(), kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"VCC"};
  pcb.items.push(t, via);
  const clip = ES.capture(pcb, defsFor(p), new Set([t.id, via.id]));
  PS.build(p, pcb, clip, defsFor(p), {}).commit([10, 0]);
  assert.deepEqual(pcb.items.map(i => i.net), ["VCC", "VCC", "VCC", "VCC"], "paste keeps nets");
  PS.build(p, pcb, clip, defsFor(p), {keepNets:false, count:2, dx:0, dy:5}).commit([20, 0]);
  assert.deepEqual(pcb.items.slice(4).map(i => i.net), ["", "", "", ""], "keep net names off clears them");
  // An imported footprint names the nets of the part that it was read from. A new part has none of them, nor has a copy without its nets.
  const def = A.clone(p.library.find(d => d.footprint?.pads?.length > 1)), nets = part => A.placedFootprint(defsFor(p), part, pcb).pads.map(pad => padNet(pad, part));
  def.id = "imported"; for (const pad of def.footprint.pads) pad.net = "FOREIGN";
  p.library.push(def);
  const part = A.instantiate(p, def, [40, 0]), none = def.footprint.pads.map(() => "");
  assert.deepEqual(nets(part), none);
  part.pinNets[def.footprint.pads[0].number] = "VCC"; pcb.items.push(part);
  PS.build(p, pcb, ES.capture(pcb, defsFor(p), new Set([part.id])), defsFor(p), {keepNets:false}).commit([60, 0]);
  assert.deepEqual([nets(part)[0], nets(pcb.items.at(-1))], ["VCC", none]);
  A.validate(A.clone(p));
}

// 4. Errors: empty clipboard, and the cut clipboard pastes fresh copies.
{
  const {p, sch, clip} = setup();
  assert.throws(() => PS.build(p, sch, null, defsFor(p), {}), /Copy or cut/);
  const cut = {...clip, cut:true}; sch.items = sch.items.filter(i => !clip.items.some(c => c.id === i.id));
  const plan = PS.build(p, sch, cut, defsFor(p), {count:2, dx:10});
  plan.commit([0, 0]);
  assert.equal(new Set(sch.items.map(i => i.id)).size, 6, "two copies of a cut, each with its own ids");
}
// 5. Image markups sit in their image's coordinates: an array moves each image copy, never a markup
//    (no x/y to step), and a text markup's plain-string richText pastes with notebook features on.
{
  for (const m of ["note-fields", "notebook"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const p = A.project("Images", WaffleParts.catalogue), sch = p.documents[0];
  const photo = {id:"photo", kind:"image", x:6, y:9, w:8, h:5, src:"data:image/png;base64,iVBORw0KGgo="};
  const box = {id:"box", kind:"imageMarkup", imageId:"photo", shape:"box", at:[100000, 100000], to:[400000, 400000], width:4000, colour:"#aa3344"};
  const note = {...box, id:"note", shape:"text", richText:"Check the rail"};
  sch.items.push(photo, box, note);
  const clip = ES.capture(sch, defsFor(p), new Set(["photo", "box", "note"]));
  PS.build(p, sch, clip, defsFor(p), {count:3, dx:20, dy:0}).commit([0, 0]);
  const images = sch.items.filter(i => i.kind === "image"), marks = sch.items.filter(i => i.kind === "imageMarkup");
  assert.deepEqual(images.slice(1).map(i => i.x), [0, 20, 40], "each image copy steps by the spacing");
  assert.equal(marks.length, 8);
  assert.ok(marks.every(m => !("x" in m) && !("y" in m)), "no markup gains a position");
  assert.deepEqual(marks.slice(2).map(m => m.imageId), images.slice(1).flatMap(i => [i.id, i.id]), "each copy marks its own image");
  assert.deepEqual(marks.filter(m => m.shape === "text").map(m => m.richText), Array(4).fill("Check the rail"));
  A.validate(A.clone(p));
  // Moving a markup by itself leaves it where its image puts it.
  A.moveItem(box, 5, 5); assert.ok(!("x" in box));
}
// An array of calculation blocks: the rule book's checks are written with every copy in the document.
{
  const {p, sch} = setup(), calc = {id: A.id(), kind: "textframe", x: 0, y: 0, w: 10, h: 5, text: "", calculation: {primaryAssertionId: "a1", assertions: [{id: "a1"}]}};
  sch.items.push(calc);
  const clip = ES.capture(sch, defsFor(p), new Set([calc.id])), seen = [];
  const was = [globalThis.WaffleCalculations, globalThis.WaffleCalculationRecords];
  globalThis.WaffleCalculations = {syncRules: project => seen.push(project.documents[0].items.filter(i => i.calculation).length)};
  globalThis.WaffleCalculationRecords = {copyBindings() {}, projectToken: () => "here"};
  try { PS.build(p, sch, clip, defsFor(p), {count: 3, dx: 20, dy: 0}).commit([0, 30]); }
  finally { [globalThis.WaffleCalculations, globalThis.WaffleCalculationRecords] = was; }
  assert.equal(seen.at(-1), 4, "the last sync sees the original and the three copies");
}
// 6. The gates of one copied package keep one designator and one link: Paste and Duplicate (ES.prepare)
//    and every Paste Special mode (Altium keeps the gates of a pasted multi-part component together).
{
  const quad = {id:"quad", name:"LM324", prefix:"U", symbol:{parts:2, shapes:[], pins:[{number:"1", name:"A", x:0, y:0, part:1}, {number:"2", name:"B", x:0, y:10, part:2}]}};
  const gates = () => {
    const p = A.project("Gates", [quad]), sch = p.documents.find(d => d.kind === "schematic"), link = A.id();
    sch.items.push({id:A.id(), kind:"part", def:"quad", ref:"U1", unit:1, link, value:"LM324", x:0, y:0, angle:0, pinNets:{}}, {id:A.id(), kind:"part", def:"quad", ref:"U1", unit:2, link, value:"LM324", x:20, y:0, angle:0, pinNets:{}});
    return {p, sch, clip:ES.capture(sch, defsFor(p), new Set(sch.items.map(i => i.id)))};
  };
  const pasted = plan => plan.items.filter(i => i.kind === "part").map(i => i.ref + "/" + A.unitOf(i));
  const links = plan => plan.items.filter(i => i.kind === "part").map(i => i.link);
  let {p, sch, clip} = gates(), plan = ES.prepare(p, sch, clip, defsFor(p));
  assert.deepEqual(pasted(plan), ["U2/1", "U2/2"], "paste keeps the gates on one designator");
  assert.equal(new Set(links(plan)).size, 1, "and on one link"); assert.notEqual(links(plan)[0], sch.items[0].link);
  for (const [designators, want] of [["increment", ["U2/1", "U2/2", "U3/1", "U3/2"]], ["reannotate", ["U2/1", "U2/2", "U3/1", "U3/2"]], ["keep", ["U1/1", "U1/2", "U1/1", "U1/2"]]]) {
    ({p, sch, clip} = gates());
    plan = PS.build(p, sch, clip, defsFor(p), {designators, count:2, dx:40});
    assert.deepEqual(pasted(plan), want, designators);
    if (designators !== "keep") assert.deepEqual(new Set(links(plan)).size, 2, designators + ": a link per copy");
  }
  // Into another project, where every copy takes the first copy's new definition.
  const other = A.project("Other", []), into = other.documents.find(d => d.kind === "schematic");
  plan = PS.build(other, into, clip, defsFor(other), {designators:"increment", count:2, dx:40});
  assert.deepEqual(pasted(plan), ["U2/1", "U2/2", "U3/1", "U3/2"], "a definition new to the project");
  plan.commit([0, 0]); A.validate(A.clone(other));
  // A gate keeps its own value and parameters when it joins its package.
  ({p, sch, clip} = gates());
  sch.items[1].value = "LM324B"; sch.items[1].parameters = {Gate:"B only"};
  clip = ES.capture(sch, defsFor(p), new Set(sch.items.map(i => i.id)));
  plan = ES.prepare(p, sch, clip, defsFor(p));
  assert.deepEqual(plan.items.filter(i => i.kind === "part").map(i => [i.ref, i.value, i.parameters?.Gate]), [["U2", "LM324", undefined], ["U2", "LM324B", "B only"]]);
  // Unannotated gates are not one package: each takes its own designator and keeps what it is.
  ({p, sch} = gates());
  Object.assign(sch.items[0], {ref:"U?", link:A.id(), value:"TL072"}); Object.assign(sch.items[1], {ref:"U?", link:A.id(), value:"LM358"});
  clip = ES.capture(sch, defsFor(p), new Set(sch.items.map(i => i.id)));
  plan = ES.prepare(p, sch, clip, defsFor(p));
  const loose = plan.items.filter(i => i.kind === "part");
  assert.notEqual(loose[0].ref, loose[1].ref, "two unannotated gates stay two parts");
  assert.deepEqual(loose.map(i => i.value), ["TL072", "LM358"]); assert.notEqual(loose[0].link, loose[1].link);
  // Multi-part gates in "keep" mode still link each copy's gates together without scanning the project per copy.
  ({p, sch, clip} = gates());
  plan = PS.build(p, sch, clip, defsFor(p), {designators:"keep", count:3, dx:40});
  assert.deepEqual(pasted(plan), ["U1/1", "U1/2", "U1/1", "U1/2", "U1/1", "U1/2"]);
  assert.equal(new Set(links(plan)).size, 3, "keep mode still gives each copy one shared package link");
}

// 7. Oracle parity & scaling regression tests for Paste Array (O(N_proj + L + K + C*M)) and library dedup (O(K + L)).
{
  // Oracle for nextFree / designator assignment in reannotate and increment modes (with gaps and zero padding).
  function naiveRefs(existingRefs, srcRefs, count, mode, inc) {
    const used = new Set(existingRefs.map(r => r.toUpperCase()));
    const delta = inc > 0 ? inc : 1;
    const out = [];
    for (let k = 0; k < count; k++) {
      for (const ref of srcRefs) {
        let t;
        if (mode === "keep") t = ref;
        else {
          t = mode === "increment"
            ? WaffleSchPlace.increment(ref, (k + 1) * inc)
            : ((/^(.*?)\d+$/.exec(ref)?.[1] ?? ref.replace(/\?$/, "")) + "1");
          if (!/\d$/.test(t)) t += "1";
          for (let g = 0; used.has(t.toUpperCase()) && g < 100000; g++) t = WaffleSchPlace.increment(t, delta);
        }
        used.add(t.toUpperCase());
        out.push(t);
      }
    }
    return out;
  }
  const p = A.project("Parity", WaffleParts.catalogue), sch = p.documents[0];
  // Populate existing parts with gaps (R1..R30 except R5, R12, R25; C01..C09 except C04).
  const existing = [];
  for (let i = 1; i <= 30; i++) {
    if (i === 5 || i === 12 || i === 25) continue;
    const item = {...A.instantiate(p, R, [i * 10, 0]), ref: "R" + i};
    sch.items.push(item); existing.push(item.ref);
  }
  for (let i = 1; i <= 9; i++) {
    if (i === 4) continue;
    const item = {...A.instantiate(p, R, [i * 10, 20]), ref: "C0" + i};
    sch.items.push(item); existing.push(item.ref);
  }
  const srcParts = [
    {...A.instantiate(p, R, [0, 40]), ref: "R1"},
    {...A.instantiate(p, R, [10, 40]), ref: "R2"},
    {...A.instantiate(p, R, [20, 40]), ref: "C01"},
    {...A.instantiate(p, R, [30, 40]), ref: "TP?"}
  ];
  for (const sp of srcParts) { sch.items.push(sp); existing.push(sp.ref); }
  const clip = ES.capture(sch, defsFor(p), new Set(srcParts.map(i => i.id)));
  const srcRefList = srcParts.map(i => i.ref);
  for (const [mode, inc] of [["reannotate", 1], ["increment", 1], ["increment", 2], ["increment", 3], ["keep", 1]]) {
    const plan = PS.build(p, sch, clip, defsFor(p), {count: 15, dx: 5, designators: mode, step: inc});
    assert.deepEqual(plan.items.map(i => i.ref), naiveRefs(existing, srcRefList, 15, mode, inc), "oracle parity for " + mode + " step=" + inc);
  }
  // Leading-zero fallback without WaffleSchPlace (PCB-only/headless mode): when "R001" is used and "R1" is free,
  // fallback step("R001", 1) yields "R2" (not "R1"), matching the naive step loop.
  {
    const savedSchPlace = globalThis.WaffleSchPlace;
    globalThis.WaffleSchPlace = undefined;
    try {
      const np = A.project("NoSchPlace", WaffleParts.catalogue), nsch = np.documents[0];
      const existingR001 = {...A.instantiate(np, R, [0, 0]), ref: "R001"};
      const srcLeading = {...A.instantiate(np, R, [10, 0]), ref: "R00?"};
      nsch.items.push(existingR001, srcLeading);
      const lclip = ES.capture(nsch, defsFor(np), new Set([srcLeading.id]));
      const lplan = PS.build(np, nsch, lclip, defsFor(np), {count: 3, dx: 5, designators: "reannotate"});
      assert.deepEqual(lplan.items.map(i => i.ref), ["R2", "R3", "R4"], "leading-zero fallback without WaffleSchPlace steps past R001 to R2");
    } finally {
      globalThis.WaffleSchPlace = savedSchPlace;
    }
  }
  // Dynamic definition array paste: every copy's item.def is in project.library after commit and passes validation.
  const dynDef = {id: "dyn-1", name: "Dyn", prefix: "U", dynamic: true, symbol: {shapes: [], pins: [{number: "1", x: 0, y: 0}]}};
  const pd = A.project("DynArr", [dynDef]), sd = pd.documents[0];
  const dp = {id: A.id(), kind: "part", def: "dyn-1", ref: "U1", value: "Dyn", x: 0, y: 0, angle: 0, pinNets: {}};
  sd.items.push(dp);
  const dclip = ES.capture(sd, defsFor(pd), new Set([dp.id]));
  const dplan = PS.build(pd, sd, dclip, defsFor(pd), {count: 4, dx: 20});
  dplan.commit([0, 20]);
  const libIds = new Set(pd.library.map(d => d.id));
  assert.ok(sd.items.filter(i => i.kind === "part").every(i => libIds.has(i.def)), "dynamic array copies reference valid library defs");
  A.validate(A.clone(pd));

  // Deterministic scaling proof for Paste Array: project documents are scanned once (not per copy) and increment calls stay O(1).
  const bigP = A.project("Scale", WaffleParts.catalogue), bigSch = bigP.documents[0];
  for (let i = 1; i <= 400; i++) bigSch.items.push({...A.instantiate(bigP, R, [i * 2, 0]), ref: "R" + i});
  const seedPart = bigSch.items[0];
  const bigClip = ES.capture(bigSch, defsFor(bigP), new Set([seedPart.id]));
  const origSchPlace = globalThis.WaffleSchPlace;
  let incCalls = 0, itemReads = 0;
  globalThis.WaffleSchPlace = {...origSchPlace, increment: (...a) => (incCalls++, origSchPlace.increment(...a))};
  const countedSch = {...bigSch, get items() { itemReads++; return bigSch.items; }};
  const countedProj = {...bigP, documents: [countedSch, bigP.documents[1]]};
  try {
    const plan = PS.build(countedProj, countedSch, bigClip, defsFor(bigP), {count: 200, dx: 5, designators: "reannotate"});
    assert.equal(plan.items.length, 200);
    assert.equal(plan.items[0].ref, "R401");
    assert.equal(plan.items[199].ref, "R600");
  } finally {
    globalThis.WaffleSchPlace = origSchPlace;
  }
  // Old code scanned project documents inside ES.prepare on every copy (>= 200 scans) and called increment ~100,000 times.
  assert.ok(itemReads <= 5, "Paste Array scanned doc.items " + itemReads + " times (old scanned >= 200 times)");
  assert.equal(incCalls, 0, "cursor-based nextFree avoids O(C^2) increment regex loops");

  // Deterministic scaling proof for cross-project library deduplication in paste-plan.js (O(K + L) vs old O(K * L)).
  const targetLib = Array.from({length: 120}, (_, i) => ({id: "tdef-" + i, name: "Part_" + i, prefix: "U", symbol: {shapes: [], pins: [{number: "1", x: i, y: 0}]}}));
  const clipLib = Array.from({length: 40}, (_, i) => ({id: "cdef-" + i, name: "Part_" + (i * 2), prefix: "U", symbol: {shapes: [], pins: [{number: "1", x: i * 2, y: 0}]}}));
  let libElementReads = 0;
  const countedLib = new Proxy(targetLib, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) libElementReads++;
      return Reflect.get(target, prop, receiver);
    }
  });
  const targetProj = A.project("LibScale", targetLib), targetSch = targetProj.documents[0];
  targetProj.library = countedLib;
  const clipItems = clipLib.map((d, i) => ({id: "ci-" + i, kind: "part", def: d.id, ref: "U" + (i + 1), value: d.name, x: i * 5, y: 0, angle: 0, pinNets: {}}));
  const crossClip = {kind: "schematic", doc: "other", cut: false, origin: [0, 0], items: clipItems, library: clipLib};
  const crossPlan = ES.prepare(targetProj, targetSch, crossClip, new Map(targetLib.map(d => [d.id, d])));
  assert.equal(crossPlan.library.length, 0, "all 40 matching defs deduplicated against target library");
  assert.deepEqual(crossPlan.items.map(i => i.def), clipLib.map((_, i) => "tdef-" + (i * 2)));
  // Old project.library.find() read ~1,600+ library entries; indexed Map reads each targetLib entry once (<= 120).
  assert.ok(libElementReads <= targetLib.length, "library reads=" + libElementReads + " must be <= L=" + targetLib.length + " (old was O(K*L))");
}

console.log("PASS paste-special: designator modes, labels, arrays, keep-net-names, image markups, oracle parity & scaling");
