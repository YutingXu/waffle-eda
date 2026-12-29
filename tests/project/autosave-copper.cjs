"use strict";
// Recovery drafts of boards with poured copper held as runs (WafflePCBPours) and text-chunk compatibility.
//   node tests/project/autosave-copper.cjs [--dump f.json | --read f.json]
const assert = require("node:assert/strict"), fs = require("node:fs"), {loadApp, fakeIDB, fakeStorage} = require("../support/project-test.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
loadApp("model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance",
  "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals", "rules", "viastack", "polygon-pour", "eco", "save-cache", "autosave");
require("../pcb/dense-board.js"); const A = Waffle, ECO = WaffleECO, SC = WaffleSaveCache, PP = WafflePolygonPour, C = WafflePCBPours;
const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
function sameText(a, b, label) {
  if (a === b) return; let i = 0; while (i < a?.length && a[i] === b[i]) i++;
  assert.fail(label + ": len " + a?.length + "/" + b.length + " diff@" + i + ": " + JSON.stringify(a?.slice(i - 60, i + 60)) + " / " + JSON.stringify(b.slice(i - 60, i + 60)));
}
function board() {
  const {d, defs} = makeWaffleBenchmarkBoard(40);
  d.items.forEach((i, k) => { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 64), "2": "N" + ((k + 1) % 64)}; else if (i.kind !== "track") i.net = "N" + (k % 64); });
  const w = d.outline[1][0], h = d.outline[2][1], rect = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]];
  [["Top", "GND", rect(1, 1, w / 2, h - 1)], ["Bottom", "VCC", rect(1, 1, w - 1, h - 1)]]
    .forEach(([layer, net, o], j) => d.items.push({...PP.make(o, {layer, net, pourIndex: j, removeDeadCopper: false}), id: "poly" + j}));
  const p = A.project("Drafts"); p.documents = [d]; p.library = [...defs.values()]; PP.apply(d, defs, {project: p}); return {p, d, defs};
}
async function drafts(idb, p) {
  let clock = 1e12, rev = 1; const Au = WaffleAutosave.create({indexedDB: idb, localStorage: fakeStorage(), now: () => clock, schedule: cb => cb(), serializer: SC.create(), locks: null});
  const host = {p, project: () => host.p, isDirty: () => true, revision: () => rev, info() {}, registerAction() {}, async replaceProject(q) { host.p = q; return true; }};
  Au.attach(host); await Au.boot();
  return {Au, host, save: async () => { rev++; clock += 2 * 60000; const b = idb.bytes, m = await Au.save("auto", true); return {m, bytes: idb.bytes - b}; }};
}
require("../support/async-suite.cjs")(async () => {
  if (arg("--dump")) {
    const {p} = board(), idb = fakeIDB({typed: true}), {m} = await (await drafts(idb, p)).save(), store = {};
    for (const [n, st] of idb.data) store[n] = {keyPath: st.keyPath, rows: [...st.values()]}; fs.writeFileSync(arg("--dump"), JSON.stringify({id: m.id, text: ECO.serialize(p), store}));
    return console.log("wrote draft store: " + m.keys.length + " chunks");
  }
  if (arg("--read")) {
    const saved = JSON.parse(fs.readFileSync(arg("--read"), "utf8")), data = new Map();
    for (const [n, {keyPath, rows}] of Object.entries(saved.store)) { const m = new Map(rows.map(r => [r[keyPath], r])); m.keyPath = keyPath; data.set(n, m); }
    assert.equal((await (await drafts(fakeIDB({seed: data, typed: true}), A.project("Other"))).Au.read(saved.id)).text, saved.text);
    return console.log("PASS read draft (" + saved.store.data.rows.length + " records)");
  }
  const {p, d, defs} = board(), copper = d.pcbDrawing.pours.filter(r => C.copperOf(r)); assert.ok(copper.length > 0 && copper.some(r => C.dataLength(r) > 100000));
  const idb = fakeIDB({typed: true}), {Au, save} = await drafts(idb, p), first = await save(); assert.ok(first.m.runs?.length > 0);
  d.items.filter(i => i.kind === "part").find(i => i.x > 10 && i.x < 30 && i.y > 10).x += .7;
  PP.apply(d, defs, {project: p, only: PP.inspectCopper(d, defs, {project: p}).stale, derived: true});
  const second = await save(), island = Math.max(...d.pcbDrawing.pours.map(r => C.dataLength(r))); assert.ok(second.bytes < island / 4, second.bytes + " of " + island);
  sameText((await Au.read(second.m.id)).text, ECO.serialize(p), "draft text"); const text1 = (await Au.read(first.m.id)).text; assert.ok(text1.length > 0 && text1 !== ECO.serialize(p));
  await Au.remove([first.m.id]); const live = new Set((await Au.list()).flatMap(m => [...(m.keys || []), ...(m.runs || [])]));
  for (const k of idb.data.get("data").keys()) assert.ok(live.has(k)); assert.equal((await Au.read(second.m.id)).text, ECO.serialize(p));
  const plain = {...p, documents: [{...d, pcbDrawing: {...d.pcbDrawing, pours: d.pcbDrawing.pours.map(r => ({...r}))}}]};
  assert.ok(plain.documents[0].pcbDrawing.pours.every(r => !C.copperOf(r))); const t = await drafts(fakeIDB({typed: true}), plain), plainDraft = await t.save();
  assert.ok(!plainDraft.m.runs && (await t.Au.read(plainDraft.m.id)).text === ECO.serialize(plain)); sameText(ECO.serialize(plain), ECO.serialize(p), "text vs runs");
  // ArcsText lazy byte lengths from runs without calling copperArcs(), uncached rebuild parity, and edge numeric values.
  {
    let arcsReads = 0; const realC = globalThis.WafflePCBPours;
    globalThis.WafflePCBPours = Object.assign(Object.create(realC), {copperArcs(c) { arcsReads++; return realC.copperArcs(c); }});
    try {
      const S1 = SC.create(), j = S1.draft(p, null, {}); while (!j.step(0.5)) {}
      const dr = j.result(); S1.records(dr, dr, (() => { let k = 0; return () => "arc-" + (++k); })());
      assert.equal(arcsReads, 0, "draft() + records() must not call copperArcs()");
      const canonical = ECO.serialize(p); assert.equal(dr.total, SC.utf8(canonical)); sameText(SC.draftText(dr), canonical, "draftText");
      S1.reset(); const S2 = SC.create(), st2 = S2.state(p); assert.equal(st2.total, dr.total); sameText(S2.text(st2), canonical, "uncached rebuild");
      const edgeNums = [0, -0, 1, -1, 9, 10, 99, 100, 999999, 1e6, 999999999, 1e9, -1e9, 1e12, 1e21,
        0.1, 0.01, 0.001, 0.0001, 0.00001, 0.000001, -0.000001, 123456.123456, 999999.999999,
        9.999999e-7, 1e-7, -5e-8, 1 / 3, Math.PI, 0.30000000000000004, NaN, Infinity, -Infinity];
      const cases = [[], [0, 1, 2, 0.5, -0.25], edgeNums, Array.from({length: 300}, (_, i) => edgeNums[i % edgeNums.length])];
      for (const sampleArcs of cases) for (const withRuns of [true, false]) {
        const fakeCopper = {chars: 2048, arcs: true, toString: () => "X".repeat(2048)};
        const fakeRuns = sampleArcs.length % 5 === 0 ? [{n: 10, arcs: sampleArcs}] : null;
        const region = {id: "edge", data: "X".repeat(2048), arcs: sampleArcs};
        globalThis.WafflePCBPours = {
          copperOf: r => r === region ? fakeCopper : null, heldFields: r => r === region ? {data: "text", arcs: "arcs"} : null,
          copperArcs: () => sampleArcs, ...(withRuns && fakeRuns ? {copperRuns: () => fakeRuns} : {})
        };
        const probe = {documents: [{pcbDrawing: {pours: [region]}}]}, S3 = SC.create(), st3 = S3.state(probe);
        const got = S3.text(st3), want = ECO.serialize(probe);
        sameText(got, want, `edge arcs (len=${sampleArcs.length}, runs=${withRuns})`);
        assert.equal(st3.total, want.length, `edge arcs byte total (len=${sampleArcs.length}, runs=${withRuns})`);
      }
    } finally { globalThis.WafflePCBPours = realC; }
  }
  console.log("autosave-copper: ok");
});
