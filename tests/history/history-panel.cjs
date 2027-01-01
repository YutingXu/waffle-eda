"use strict";
// History panel step labels (app/packages/history-diff-merge/history-panel.js).
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh history-panel).
const H = require("../support/history-test.cjs"), {ok, eq, deq, load} = H, {U, J} = H.loadUndo(64); load("history-panel");
const P = WaffleHistoryPanel, items0 = [
  ...Array.from({length: 600}, (_, i) => ({id: "t" + i, kind: "track", layer: "Top", width: .2, net: "N" + (i % 9), points: [[i, 0], [i + 1, 0]]})),
  ...Array.from({length: 20}, (_, i) => ({id: "p" + (i + 1), kind: "part", def: "r", x: (i + 1) * 3, y: 5, angle: 0, ref: "R" + (i + 1), value: "1k"})),
  {id: "poly1", kind: "polygon", name: "GND_TOP", net: "GND", layer: "Top", points: [[0, 0], [9, 0], [9, 9]]}
];
const p = {format: "atrium", name: "P", library: [{id: "r", name: "R"}], documents: [{id: "b", kind: "pcb", name: "Board", items: items0, outline: [[0, 0], [100, 0], [100, 50]],
  pcbDrawing: {annotations: {}, pours: [{polygon: "poly1", net: "GND", layer: "Top", bounds: [0, 0, 9, 9], count: 1, data: "AAAA"}]}}]};
let rev = 0; const h = [], f = []; U.reset(); const items = () => p.documents[0].items, part = ref => items().find(i => i.ref === ref);
const step = (fn, o = {}) => {
  const a = U.mark(p, {current: "b"}); if (o.action) U.action(o.action); fn(items(), p); U.checkpoint(h, f, a, o.label); J.touch(p); U.action(null); return P.label(a, U.live(++rev));
};
for (const [fn, o, want] of [
  [() => { part("R1").x += 1; part("R2").y += 2; }, {}, "Move R1, R2"], [() => { for (const r of ["R3", "R4", "R5", "R6"]) part(r).x += 1; }, {}, "Move R3, R4 +2"],
  [() => { part("R1").angle = 90; part("R1").x += 1; }, {}, "Rotate R1"],
  [it => it.push({id: "n1", kind: "track", net: "GND", layer: "Top", width: .2, points: [[0, 0], [1, 1]]},
    {id: "n2", kind: "track", net: "GND", layer: "Top", width: .2, points: [[1, 1], [2, 1]]},
    {id: "n3", kind: "track", net: "GND", layer: "Top", width: .2, points: [[2, 1], [3, 1]]}), {}, "Route GND (3 tracks)"],
  [it => it.push({id: "v1", kind: "via", net: "VCC", x: 1, y: 1}, {id: "n4", kind: "track", net: "VCC", points: [[0, 0], [1, 1]]}), {}, "Route VCC (1 track, 1 via)"],
  [(it, q) => { q.documents[0].items = it.filter(i => !/^t(1|2)\d$/.test(i.id)); }, {}, "Unroute N1, N2 +7 (20 tracks)"],
  [(it, q) => { q.documents[0].items = it.filter(i => !["R7", "R8"].includes(i.ref) && !/^t3\d$/.test(i.id)); }, {}, "Delete 12 objects"],
  [(it, q) => { q.documents[0].items = it.filter(i => i.ref !== "R9"); }, {}, "Delete R9"],
  [it => it.push({id: "p99", kind: "part", def: "r", x: 0, y: 0, ref: "R99"}), {}, "Place R99"],
  [(_it, q) => { q.documents[0].pcbDrawing.pours[0].data = "BBBB"; }, {}, "Repour GND_TOP"],
  [() => { part("R10").value = "2k"; }, {}, "Edit R10 (value)"],
  [() => { items().find(i => i.id === "t100").width = .5; items().find(i => i.id === "t101").width = .5; }, {}, "Change width of 2 tracks"],
  [(_it, q) => { q.documents[0].outline = [[0, 0], [1, 1], [2, 0]]; }, {}, "Change board outline"],
  [(_it, q) => { q.documents.push({id: "s2", kind: "schematic", name: "Power", items: []}); }, {}, "Add sheet Power"],
  [(_it, q) => { q.documents.pop(); }, {}, "Delete sheet Power"], [() => { part("R11").x += 1; }, {label: "Align left"}, "Align left"]
]) eq(step(fn, o).label, want); eq(step(() => { part("R10").value = "3k"; }, {action: "annotate"}).label.startsWith("annotate"), false);
globalThis.WaffleKeymap = {command: id => id === "find-replace" ? {title: "Find and replace…"} : null};
eq(step(() => { part("R12").value = "x"; part("R13").value = "y"; part("R14").value = "z"; }, {action: "find-replace"}).label, "Find and replace (3 objects)");
eq(step(() => { part("R12").x += 5; }, {action: "find-replace"}).label, "Move R12");
const big = {format: "atrium", name: "B", documents: [{id: "b", kind: "pcb", name: "B", items: Array.from({length: 25600}, (_, i) => ({id: "o" + i, kind: "via", x: i, y: 0, net: "N"}))}]};
U.reset(); h.length = f.length = 0; const a = U.mark(big, {}); big.documents[0].items[12345].x += 1; U.checkpoint(h, f, a); J.touch(big);
const t0 = Date.now(), info = P.label(a, U.live(++rev)); deq([info.label, info.changes.find(c => c.path === "items").modified.length], ["Move via", 1]); ok(Date.now() - t0 < 200);
console.log("PASS history panel labels");
