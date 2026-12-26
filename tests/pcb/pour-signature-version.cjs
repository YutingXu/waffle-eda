"use strict";
// A pour's signature (polygon-pour.js sumBasisSteps) is its head and sums over the rows near it, the
// same whatever order the board's items come in. Copper saved with version 4 (each pour's rows hashed
// in their order) is read as it was: a pour whose version 4 signature holds on the board as its file
// has it is current, and takes the signature of that moment (polygon-pour.js settleSteps), so opening
// an old board refills nothing; an edit afterwards stales the pours it reaches; a refill writes the
// version of now. (Version 5: tests/pcb/pour-signature-mixing.cjs.)
//   order      shuffling the items changes no signature and no stored byte of a full repour
//   version 4  a board saved with version 4 opens current; an edit stales its pour; a refill
//              writes version 6; a pour whose saved signature no longer holds reads stale
//   edge rule  so does copper of version 4 that lies nearer to the edge than its rule allows
//   cutout     copper filled before a board cutout beside a pour was kept clear reads stale, in either
//              version; with the cutout out of reach it stays current
//   record     the words fastHasher.record keeps for a value (rowTerms), mixed later, are value() of it
const assert = require("node:assert/strict");
for (const name of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const P = WafflePolygonPour;
const box = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const via = (id, x, y, net) => ({kind: "via", id, layer: "Multi", x, y, net, diameter: .9, drill: .4});
const clone = value => JSON.parse(JSON.stringify(value));
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

function board() {
  const doc = Waffle.sheet("pcb", "Signatures");
  doc.outline = box(0, 0, 60, 40);
  doc.items = [
    P.make(box(1, 1, 59, 39), {id: "ground", net: "GND", pourIndex: 0, removeDeadCopper: false}),
    P.make(box(30, 5, 55, 30), {id: "supply", net: "VCC", pourIndex: 1, removeDeadCopper: false}),
    P.make(box(2, 2, 20, 20), {id: "bottom", net: "GND", layer: "Bottom", pourIndex: 2, removeDeadCopper: false}),
    {id: "track", kind: "track", layer: "Top", net: "SIG", width: .25, points: [[5, 5], [25, 5], [26, 8]]}
  ];
  for (let k = 0; k < 24; k++) doc.items.push(via("via-" + k, 4 + (k % 8) * 6.5, 6 + Math.floor(k / 8) * 9.5, k % 3 ? "SIG" : "GND"));
  P.apply(doc, null, {reuse: false});
  return doc;
}

test("order: shuffled items sign and pour as before", () => {
  const doc = board(), before = P.polygonSignatures(doc, null), copper = JSON.stringify(doc.pcbDrawing.pours);
  const pours = doc.items.filter(i => i.kind === "polygon"), rest = doc.items.filter(i => i.kind !== "polygon").reverse();
  doc.items = [...rest.slice(0, 7), ...pours, ...rest.slice(7)];
  assert.deepEqual(P.polygonSignatures(doc, null), before, "the same signatures");
  assert.deepEqual(P.stale(doc, null), [], "nothing reads stale");
  assert.equal(JSON.stringify(P.repourAll(doc, null, {reuse: false}).regions), copper, "a full repour stores the same bytes");
});

test("version 4: an old board opens current, an edit stales its pour, a refill writes version 6", () => {
  const doc = board();
  // The board as version 4 saved it: its signatures in that version.
  const v4 = P.polygonSignatures(doc, null, {signatureVersion: 4});
  assert.ok(Object.values(v4).every(v => v.startsWith("4:")));
  const saved = clone(doc);
  saved.pcbDrawing.pourSignatures = v4; saved.pcbDrawing.pourSignatureVersion = 4;
  // (each pour's copper basis names the signature its copper was made from, in that version too)
  for (const p of saved.items) if (p.kind === "polygon" && p.copperBasis) p.copperBasis.inputs = v4[p.id];
  WaffleCopper.reads(saved);
  assert.deepEqual(P.stale(saved, null), [], "every pour of the old board is current");
  // A via near the supply pour moves: that pour and the ground pour under it read stale, the
  // bottom pour (another layer, a via reaches it too) as well; a far track change reaches only Top.
  const moved = saved.items.find(i => i.id === "via-7");
  moved.x += 1.3;
  const staleNow = P.stale(saved, null);
  assert.ok(staleNow.includes("supply") && staleNow.includes("ground"), "the edited pours read stale: " + staleNow);
  moved.x -= 1.3;
  assert.deepEqual(P.stale(saved, null), [], "and current again when the via is back");
  // A pour whose saved version 4 signature no longer holds reads stale.
  const wrong = clone(saved);
  Object.assign(wrong.pcbDrawing, {pourSignatures: {...v4, bottom: "4:0000000000000000"}, pourSignatureVersion: 4});
  WaffleCopper.reads(wrong);
  assert.deepEqual(P.stale(wrong, null), ["bottom"]);
  // A refill writes version 6, keeping the signatures of the pours it did not refill.
  moved.x += 1.3;
  P.apply(saved, null, {reuse: false, only: ["supply"]});
  assert.equal(saved.pcbDrawing.pourSignatureVersion, 6);
  assert.ok(Object.values(saved.pcbDrawing.pourSignatures).every(v => v.startsWith("6:")), "every stored signature is version 6");
  assert.equal(saved.pcbDrawing.pourSignatures.bottom, P.polygonSignatures(saved, null).bottom, "the bottom pour kept its signature, now in version 6");
  assert.ok(!P.stale(saved, null).includes("supply"), "the refilled pour is current");
});

// Fills once kept a pour's own Board edge distance, also where the Board Outline Clearance rule asks for more. The
// signatures below are those such a fill was saved with, as version 4, under a rule it keeps and under one it does not.
test("version 4: a pour nearer to the edge than its Board Outline Clearance rule allows reads stale", () => {
  const saved = (gap, signature) => {
    const doc = Waffle.sheet("pcb", "Edge");
    doc.outline = box(0, 0, 60, 40);
    doc.items = [P.make(box(1, 1, 20, 39), {id: "pour", net: "GND", removeDeadCopper: false})];
    P.apply(doc, null, {reuse: false});
    const rules = {...WaffleRules.create(), list: [{type: "boardOutlineClearance", id: "edge", name: "Edge", enabled: true, priority: 1, gap, scope: {languageVersion: 1, source: "object"}}]};
    doc.pcbDrawing.pourSignatures = {pour: signature}; doc.pcbDrawing.pourSignatureVersion = 4;
    doc.items[0].copperBasis.inputs = signature;
    WaffleCopper.reads(doc);
    doc.rules = rules;
    return P.stale(doc, null);
  };
  assert.deepEqual(saved(.5, "4:2b5f5923b9249e75"), []);
  assert.deepEqual(saved(2, "4:2adf5923bae49e75"), ["pour"]);
});

// Fills once took the Board edge distance from a board cutout only where the cutout met the pour's box. The
// signatures below are the ones they were saved with: the outline and the cutouts are signed either way, so
// only a word of its own tells that the copper beside a cutout is not what a refill gives.
test("cutout: copper filled before a cutout beside the pour was kept clear reads stale, in either version", () => {
  const saved = (x, signature) => {
    const doc = Waffle.sheet("pcb", "Cutout"), ring = box(x, 8, x + 3, 12), S = WaffleBoardShape;
    S.apply(doc, {...S.rect({x: 0, y: 30, width: 40, height: 30}), cutouts: [ring.map((q, k) => S.line(q, ring[(k + 1) % 4]))]});
    doc.items = [P.make(box(5, 5, 15, 15), {id: "pour", net: "GND", boardClearance: .4, removeDeadCopper: false})];
    P.apply(doc, null, {reuse: false});
    const copper = WafflePCBPours.contours(doc.pcbDrawing.pours[0])[0].length / 2;
    doc.pcbDrawing.pourSignatures = {pour: signature}; doc.pcbDrawing.pourSignatureVersion = +signature[0];
    if (doc.items[0].copperBasis) doc.items[0].copperBasis.inputs = signature;
    WaffleCopper.reads(doc);
    return {copper, stale: P.stale(doc, null)};
  };
  for (const [near, far] of [["4:cc55f938fcb02d4a", "4:fa020884ca8a5016"], ["5:cf5c2012c706f86a", "5:847395be0ef099b6"]]) {
    const beside = saved(15.1, near), away = saved(30, far);
    assert.deepEqual(away, {copper: 4, stale: []}, "out of reach, the old signature holds");
    assert.ok(beside.copper > 4, "a refill now cuts the copper beside the cutout");
    assert.deepEqual(beside.stale, ["pour"]);
  }
});

// A board mirror (live-pour-worker.js) replaces each row it edits and lists the changed rows with their
// boxes before and after; it keeps each pour's sums and its table of rows between passes.
test("mirror: kept sums equal a fresh signing, by difference, also after a pass that stopped", () => {
  const doc = board(), I = P._internal, mirror = new Map(), stats = {stood: 0, signed: 0};
  const index = () => new Map(doc.items.map((i, k) => [i.id, k]));
  let at = index();
  const area = {basis: new Map(), order: 1, position: id => at.get(id), narrowed: true, changedItems: new Set(), rowBoxes: true, dirtyBoxes: [], stats};
  const sign = (chunk = Infinity) => P.polygonSignatureSteps(doc, null, {area, mirrorSignatures: mirror}, chunk);
  const drain = g => { let r = g.next(); while (!r.done) r = g.next(); return r.value; };
  const fresh = () => P.polygonSignatures(doc, null);
  assert.deepEqual(drain(sign()), fresh(), "first pass");
  // One edit: the row replaced in place, listed with its boxes then and now.
  const edit = (id, dx, dy) => {
    const k = at.get(id), was = doc.items[k], now = {...was, x: was.x + dx, y: was.y + dy};
    doc.items[k] = now;
    area.changedItems = new Set([id]);
    area.dirtyBoxes = [I.itemBox(was, null), I.itemBox(now, null)];
  };
  const moves = [["via-3", .7, .2], ["via-12", -1.1, .4], ["via-3", -.7, -.2], ["via-20", 2.5, 1.5], ["via-12", 1.1, -.4]];
  moves.forEach(([id, dx, dy], n) => {
    edit(id, dx, dy);
    const before = stats.signed;
    assert.deepEqual(drain(sign()), fresh(), "kept sums after move " + n);
    if (n) assert.equal(stats.signed, before, "no pour signed whole again after move " + n + ": " + JSON.stringify(stats));
  });
  assert.ok(stats.summed > 0, "pours were signed by difference: " + JSON.stringify(stats));
  // A pass stops right after it wrote the table (the next check takes the same change again).
  edit("via-5", 1.9, -.6);
  sign(1).next();
  assert.deepEqual(drain(sign()), fresh(), "after a pass that stopped");
  edit("via-5", -1.9, .6);
  assert.deepEqual(drain(sign()), fresh(), "and the edit after it");
});

// A value as rows give them: connect keys and styles (strings), relief numbers (a list), gaps (numbers).
let seed = 4242;
const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296, pick = n => Math.floor(rnd() * n);
const styles = ["relief", "direct", "none", "polygon", "thermal"];
function someValue(depth = 0) {
  const k = pick(depth > 1 ? 4 : 7);
  if (k === 0) return +(rnd() * 3).toFixed(4);
  if (k === 1) return styles[pick(styles.length)];
  if (k === 2) return "U" + pick(40) + "." + pick(9);
  if (k === 3) return [true, false, null, undefined][pick(4)];
  if (k === 4) return Array.from({length: pick(4)}, () => someValue(depth + 1));
  if (k === 5) return {width: rnd(), entries: pick(5), style: styles[pick(5)], sourceDrillTool: "ignored " + pick(9)};
  return -pick(1e6) / 7;
}
test("record: the words kept for a value, mixed later, are value() of it", () => {
  for (const precise of [false, true]) for (let n = 0; n < 400; n++) {
    const v = n < 8 ? [0, -0, NaN, Infinity, "", "a", [], {}][n] : someValue();
    const a = P._internal.fastHasher(precise), b = P._internal.fastHasher(precise), out = [];
    a.mix(n); b.mix(n);
    const start = b.words();
    a.value(v); b.record(v, out);
    assert.deepEqual(b.words(), start, "record mixes nothing");
    for (const x of Int32Array.from(out)) b.mix(x);
    assert.deepEqual(b.words(), a.words(), "value " + JSON.stringify(v) + (precise ? " (project precision)" : ""));
  }
});

console.log(passed + " pour-signature-version tests passed");
