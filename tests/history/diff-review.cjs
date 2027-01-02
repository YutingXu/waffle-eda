"use strict";
// Adversarial review of the design-diff engine (app/packages/history-diff-merge/diff.js).
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh diff-review).
const {ok, eq, deq, clone, mutate, loadDiff, cadDesign: base, itemOf: item, denseBoard} = require("../support/history-test.cjs");
loadDiff("altium-rules", "pcb-draw", "component-classes", "rules", "messages", "erc", "eco", "bom", "annotate", "multichannel", "rooms");
const D = WaffleDiff, sch = p => p.documents[0], pcb = p => p.documents[1], PIN_NETS = {schematicNets: "pinNets"};
const texts = r => r.changes.map(c => c.severity[0] + " " + c.kind + ": " + c.text).join("\n    ");
const setNet = (p, from, to, refs) => {
  for (const d of p.documents) for (const i of d.items)
    if (i.kind === "part" && (!refs || refs.includes(i.ref))) for (const k in i.pinNets) if (i.pinNets[k] === from) i.pinNets[k] = to;
};
const selfMoves = r => r.changes.filter(c => /^pin\./.test(c.kind) && c.before != null && c.before === c.after);
const slashIds = () => mutate(base(), a => { for (const d of a.documents) for (const i of d.items) if (i.kind === "part") i.id = d.kind + "/" + i.ref.replace("?", "1"); });
const edit = (fn, opts) => { const a = base(); return D.compare(a, mutate(a, fn), opts); };
const cls = (prep, mod, pred = r => r.changes.length > 0) => () => { const a = base(); prep(a); ok(pred(D.compare(a, mutate(a, mod), {validate: false}))); };
// How often `run` reads a field of the boards' objects: the work it does, which a busy machine does not change.
// Four times the objects give about four times the reads when the work is linear, sixteen times when it is quadratic.
function readsOf(projects, run) {
  let reads = 0;
  for (const p of projects) for (const i of p.documents[0].items) for (const k of Object.keys(i)) {
    const value = i[k]; Object.defineProperty(i, k, {enumerable: true, configurable: true, get() { reads++; return value; }});
  }
  run(); return reads;
}
const CASES = [
  ["R1 pcb-rotate-polarised-part-180", () => ok(edit(b => { item(pcb(b), "b-J2").angle = 180; }).changes.some(c => c.severity === "electrical"))],
  ["R2 pcb-track-pulled-off-pad", () => ok(edit(b => {
    const t = item(pcb(b), "amwmqqymdr2v9hhc58sf"); t.points = t.points.map(p => [p[0], p[1] + 1.5]);
  }).changes.some(c => c.severity === "electrical"))],
  ["R3 merge-into-smaller-named-net", () => {
    const r = edit(b => { setNet(b, "FILTER", "VIN"); for (const i of sch(b).items) if (i.kind === "netlabel" && i.text === "FILTER") i.text = "VIN"; });
    eq(selfMoves(r).length, 0, texts(r));
    ok(r.changes.some(c => c.kind === "net.merged" && c.after === "VIN" && c.before.includes("FILTER")) &&
      !r.changes.some(c => c.kind === "net.renamed" && c.before === "FILTER") && !r.changes.some(c => c.kind === "routing.changed" && c.target.net === "VIN"));
  }],
  ["R4 split-name-stays-on-smaller-piece", () => {
    const r = edit(b => setNet(b, "GND", "AGND", ["J1", "C1", "U1"]), PIN_NETS);
    ok(selfMoves(r).length === 0 && r.changes.some(c => c.kind === "net.split" && c.before === "GND"), texts(r));
  }],
  ["R5 merge-not-also-a-rename", () => deq(edit(b => { setNet(b, "VIN", "SIG"); setNet(b, "VOUT", "SIG"); }, PIN_NETS).changes
    .filter(c => c.target.domain === "schematic" && /^net\./.test(c.kind)).map(c => c.kind), ["net.merged"])],
  ["R6 same-design-reordered-gives-same-report", () => {
    const a = base(), b = mutate(a, q => { setNet(q, "VIN", "SIG"); setNet(q, "VOUT", "SIG"); }), c = mutate(b, q => { for (const d of q.documents) d.items.reverse(); });
    deq(D.compare(a, c, PIN_NETS).changes.map(z => z.kind + ": " + z.text), D.compare(a, b, PIN_NETS).changes.map(z => z.kind + ": " + z.text));
  }],
  ["R7 net-class-membership-change", cls(a => { a.rules = WaffleRules.defaults(); a.rules.netClasses = {Power: ["VDD"]}; },
    b => { b.rules.netClasses = {Power: ["VDD", "VIN", "GND"]}; }, r => r.changes.some(c => c.category === "rules" && c.severity === "electrical"))],
  ["R8 diff-pair-class-membership-change", cls(a => {
    a.rules = WaffleRules.defaults(); a.rules.diffPairs = [{name: "P", positive: "VIN", negative: "VOUT"}]; a.rules.diffPairClasses = {Fast: []};
  }, b => { b.rules.diffPairClasses = {Fast: ["P"]}; })],
  ["R9 component-class-membership-change", cls(a => { pcb(a).componentClasses = {Analog: ["U1"]}; }, b => { pcb(b).componentClasses = {Analog: ["U1", "R1", "R2"]}; })],
  ["R10 bom-parameters-are-electrical", () => deq(edit(b => { item(sch(b), "s-C2").parameters = {Comment: "1uF", Dielectric: "Y5V", LCSC: "C12345", Mfr: "Murata", DNP: "yes"}; })
    .changes.filter(c => c.kind === "part.parameter" && c.severity === "cosmetic").map(c => c.target.field), [])],
  ["R11 designator-swap-changes-bom", () => ok(edit(b => {
    item(pcb(b), "b-R1").ref = "R2"; item(pcb(b), "b-R2").ref = "R1"; item(sch(b), "s-R2").ref = "R1"; item(sch(b), "s-R1").ref = "R2";
  }).changes.some(c => c.severity !== "cosmetic"))],
  ["R12 part-id-with-slash-disconnect", () => {
    const a = slashIds();
    ok(D.compare(a, mutate(a, q => { delete item(pcb(q), "pcb/R2").pinNets["2"]; delete item(sch(q), "schematic/R2").pinNets["2"]; }), PIN_NETS)
      .changes.some(c => c.kind === "pin.disconnected"));
  }],
  ["R13 part-id-with-slash-no-cross-part-swap", () => {
    const a = slashIds();
    ok(!D.compare(a, mutate(a, q => { item(pcb(q), "pcb/R2").pinNets["2"] = "GND"; item(pcb(q), "pcb/C2").pinNets["2"] = "VOUT"; }), PIN_NETS)
      .changes.some(c => c.kind === "pin.swapped"));
  }],
  ["R14 multichannel-index-naming-keeps-every-channel", () => {
    const count = naming => {
      const a = WaffleParts.example(), child = a.documents[0], top = Waffle.sheet("schematic", "Top"); a.documents.unshift(top);
      top.items.push(WaffleSchObjects.make("sheetsymbol", [40, 0], {name: "Repeat(CH,1,4)", sheet: child.id})); if (naming) a.multichannel = {naming};
      return D.compare(a, mutate(a, q => { q.documents[1].items.find(i => i.kind === "part" && i.ref === "R2").x += 50.8; })).changes.filter(c => c.category === "connectivity").length;
    }; deq([count(null), count("index")], [8, 8]);
  }],
  ["R15 pour-reimport-other-start-vertex", () => ok(edit(b => {
    const g = item(pcb(b), "gndpour"); g.id = "reimported-pour"; g.points = g.points.slice(1).concat([g.points[0]]);
  }).summary.identical)],
  ["R16 collinear-track-split-is-noise", () => ok(edit(b => {
    const t = item(pcb(b), "amwmqqymdz6qwm82446"); t.points = [[3.8, 11], [6, 11]]; pcb(b).items.push({...t, id: "vin-b", points: [[6, 11], [9.1, 11]]});
  }).summary.identical)],
  ["R19 session-cached-netlist-after-replace", () => {
    const a = base(), b1 = clone(a), b2 = mutate(a, q => { const r2 = item(sch(q), "s-R2"); r2.id = "s-R2-new"; r2.x += 2.54; });
    const conn = r => r.changes.filter(c => c.category === "connectivity").map(c => c.text), fresh = conn(D.compare(a, b2));
    ok(fresh.length > 0); const s = D.session(a); s.compare(b1); deq(conn(s.compare(b2)), fresh);
  }],
  ["R17 added-board-is-linear", () => {
    const reads = n => { const {project: P} = denseBoard(n, {withNets: true}), E = mutate(P, q => { q.documents[0].items = []; });
      return readsOf([P], () => D.compare(E, P, {validate: false})); };
    const r1 = reads(160), r2 = reads(320); ok(r2 / r1 < 5, r1 + " -> " + r2);
  }],
  ["R18 geometry-stage-stacked-objects", () => {
    const reads = n => {
      const {project: P} = denseBoard(1);
      P.documents[0].items = Array.from({length: n}, (_, k) => ({id: "v" + k, kind: "via", x: 10, y: 10, diameter: .6, drill: .3, net: "N" + k, layer: "Multi"}));
      const Q = mutate(P, q => { for (const i of q.documents[0].items) { i.id = "w" + i.id; i.net = "M" + i.net; } });
      return readsOf([P, Q], () => D.compare(P, Q, {validate: false}));
    };
    const r1 = reads(1000), r2 = reads(4000); ok(r2 / r1 < 5, r1 + " -> " + r2);
  }]
];
const failures = [];
for (const [name, fn] of CASES) {
  try { fn(); console.log("ok    " + name); }
  catch (e) { failures.push(name); console.log("FAIL  " + name + "\n    " + String(e?.message || e).split("\n").slice(0, 14).join("\n    ")); }
}
if (failures.length) throw Error(failures.length + " diff review checks failed: " + failures.join(", "));
