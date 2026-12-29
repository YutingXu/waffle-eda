"use strict";
// IPC-2152 current capacity (app/packages/thermal/ipc2152.js): the chart fits against NinjaCalc's published worked
// example, the Brooks & Adam and IPC-2221 closed forms at well-known points, round trips of the
// width ↔ current ↔ rise solver, via barrels, the direction of every modifier, and the
// Current Capacity design rule (positive and negative cases, PDN-driven currents).
const assert = require("node:assert/strict");
for (const m of ["model", "stackup", "pcb-pours", "pdn", "thermal", "rules", "ipc2152", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const C = WaffleIPC2152, R = WaffleRules, S = WaffleStackup, P = WafflePDN, TH = WaffleThermal, U = WaffleUndoStore, Jn = WaffleJournal, MIL = .0254, UM2 = 1e6 * MIL * MIL;
const rel = (a, b) => Math.abs(a - b) / Math.abs(b);
const near = (a, b, tol, m) => assert.ok(rel(a, b) <= tol, (m || "") + ": " + a + " vs " + b + " (" + (rel(a, b) * 100).toFixed(3) + " %)");
const log = s => globalThis.print ? print(s) : console.log(s);

// ---- 1. the chart fits at NinjaCalc's published example (blog.mbedded.ninja, "How To Calculate
// Maximum Track Current"): 1 A, 40 °C rise, 1 oz, 1.6 mm board, plane 1.6 mm away, k 0.2 W/m·K →
// unadjusted 3361 µm², modifiers 0.903 · 1.092 · 0.602 · 1.032, adjusted 2058 µm², width 0.05880 mm.
{
  near(C.chartArea(1, 40) * UM2, 3361, .003, "universal chart area (1 A, 40 °C)");
  const m = C.modifiers({oz: 1, current: 1, board: 1.6, plane: 1.6, k: .2});
  near(m.copper, .903, .001, "copper-weight modifier"); near(m.board, 1.092, .001, "board-thickness modifier");
  near(m.plane, .602, .001, "plane modifier"); near(m.conductivity, 1.032, .001, "conductivity modifier");
  const r = C.conductor({current: 1, rise: 40, thickness: .035, board: 1.6, plane: 1.6, k: .2, method: "ipc2152"});
  near(r.area * 1e6, 2058, .003, "adjusted area"); near(r.width, .0588, .003, "width");
  assert.equal(r.warnings.length, 0);
  log("IPC-2152 chart (NinjaCalc example): area " + (C.chartArea(1, 40) * UM2).toFixed(0) + " µm² (3361), modifiers " + [m.copper, m.board, m.plane, m.conductivity].map(x => x.toFixed(3)).join(" · ") +
    " (0.903 · 1.092 · 0.602 · 1.032), width " + r.width.toFixed(5) + " mm (0.05880)");
  // 3 oz in a 1.78 mm (70 mil) board without a plane at k ≈ 0.2 is the chart's own baseline: modifiers ≈ 1.
  const b = C.modifiers({oz: 3, current: 1, board: 70 * MIL, plane: 0, k: .2});
  near(b.copper, 1, .002, "baseline copper"); near(b.board, 1, .02, "baseline board"); assert.equal(b.plane, 1);
}
// ---- 2. closed forms at well-known points
{
  // IPC-2221 external, 1 A, 10 °C, 1 oz: 11.8 mil (the long-quoted chart value), internal twice the area.
  const ext = C.conductor({current: 1, rise: 10, thickness: .035, method: "ipc2221"}), int = C.conductor({current: 1, rise: 10, thickness: .035, internal: true, method: "ipc2221"});
  near(ext.width / MIL, 11.8, .01, "IPC-2221 external 1 A 10 °C");
  near(int.area / ext.area, Math.pow(2, 1 / .725), 1e-9, "IPC-2221 internal factor");
  // Brooks & Adam external: ΔT = 215.3·I²·W^-1.15·Th^-1 at 1 A, 1 oz, 10 °C → 10.92 mil (as KiCad).
  const ba = C.conductor({current: 1, rise: 10, thickness: .035, method: "brooksAdam"});
  near(ba.width / MIL, Math.pow(10 / (215.3 / (.035 / MIL)), 1 / -1.15), 1e-9, "Brooks & Adam closed form");
  near(ba.width / MIL, 10.92, .005, "Brooks & Adam 1 A 10 °C 1 oz");
  // The three methods agree within about a factor of two at modest currents (10–30 °C, ≤ 3 A, 1 oz external; at 10 A IPC-2221 asks for less than half the IPC-2152 width).
  for (const I of [.5, 1, 3]) for (const dT of [10, 20, 30]) {
    const w = Object.values(C.compare({current: I, rise: dT, thickness: .035, board: 1.6})).map(x => x.width);
    assert.ok(Math.max(...w) / Math.min(...w) < 2.2, "methods agree at " + I + " A " + dT + " °C: " + w.map(x => x.toFixed(3)).join(", "));
  }
  // IPC-2152 lets inner layers carry far more than IPC-2221's halved inner chart.
  const i52 = C.conductor({width: 1, rise: 10, thickness: .035, internal: true, board: 1.6, method: "ipc2152"}).current, i21 = C.conductor({width: 1, rise: 10, thickness: .035, internal: true, method: "ipc2221"}).current;
  assert.ok(i52 > 1.4 * i21, "inner layer: IPC-2152 " + i52.toFixed(2) + " A vs IPC-2221 " + i21.toFixed(2) + " A");
  log("closed forms: IPC-2221 " + (ext.width / MIL).toFixed(2) + " mil (11.8), Brooks & Adam " + (ba.width / MIL).toFixed(2) + " mil (10.92); 1 mm inner track at 10 °C: IPC-2152 " + i52.toFixed(2) + " A, IPC-2221 " + i21.toFixed(2) + " A");
}
// ---- 3. round trips and modifier directions
for (const method of Object.keys(C.METHODS)) for (const internal of [false, true]) {
  const base = {thickness: .035, internal, board: 1.6, plane: .4, k: .25, method};
  const w = C.conductor({...base, current: 2.5, rise: 20}).width;
  near(C.conductor({...base, width: w, rise: 20}).current, 2.5, 1e-6, method + " current from width");
  near(C.conductor({...base, width: w, current: 2.5}).rise, 20, 1e-6, method + " rise from width");
}
{
  const at = o => C.conductor({current: 3, rise: 20, thickness: .035, board: 1.6, plane: 0, k: .2, method: "ipc2152", ...o}).width;
  assert.ok(at({plane: .5}) < at({}), "a plane nearby lets the track be narrower");
  assert.ok(at({plane: .3}) < at({plane: 1.5}), "a closer plane helps more");
  assert.ok(at({board: 2.3}) < at({board: .8}), "a thicker board spreads more heat");
  assert.ok(at({k: .33}) < at({k: .19}), "a more conductive board helps");
  assert.ok(at({thickness: .070}) < at({thickness: .035}), "2 oz is narrower than 1 oz");
  assert.ok(C.conductor({current: 3, rise: 20, thickness: .035, board: 5}).warnings.some(w => /board-thickness/.test(w)), "out-of-range board is clamped with a warning");
}
// ---- 4. vias: plated barrel π(d + t)t
{
  const v = C.via({drill: .3, plating: .025, rise: 10, method: "ipc2221"});
  near(v.area, Math.PI * .325 * .025, 1e-12, "barrel area");
  near(v.current, .048 * Math.pow(10, .44) * Math.pow(v.area / (MIL * MIL), .725), 1e-12, "IPC-2221 via");
  const c = C.via({drill: .3, plating: .025, rise: 10});
  near(C.chartArea(c.current, 10), v.area / (MIL * MIL), 1e-6, "IPC-2152 via inverts the chart");
  near(C.via({drill: .3, plating: .025, current: c.current}).rise, 10, 1e-6, "via rise at its capacity");
  assert.ok(C.via({drill: .5, rise: 10}).current > c.current, "a bigger hole carries more");
  log("via 0.3 mm / 25 µm at 10 °C: IPC-2152 " + c.current.toFixed(2) + " A, IPC-2221 " + v.current.toFixed(2) + " A");
  // Non-default hole. Pitch is not an input: 0.35×1.27 mm and 1.27×0.35 mm are the same barrel.
  const drill = .8, tp = .035, rise = 20;
  const annulus = Math.PI * ((drill / 2 + tp) ** 2 - (drill / 2) ** 2);
  const hole = C.via({drill, plating: tp, rise, method: "ipc2221"});
  near(hole.area, annulus, 1e-12, "non-default barrel area");
  near(C.barrelArea(drill, tp), P.core.platedBarrelArea(drill, tp), 1e-15, "IPC barrel area is the PDN barrel");
  near(hole.current, .048 * Math.pow(rise, .44) * Math.pow(annulus / (MIL * MIL), .725), 1e-12, "non-default IPC-2221 current");
  near(hole.current, 6.52816662691, 1e-9, "witness current");
  log("non-default via 0.8 mm / 35 µm at 20 °C: IPC-2221 " + hole.current.toFixed(4) + " A");
}
// ---- 5. the Current Capacity rule: negative (fails) and positive (passes) cases
const pad = (n, x, y, w, h) => ({number: String(n), x, y, w, h, shape: "rect"});
const defs = new Map([["p2", {id: "p2", name: "p2", footprint: {pads: [pad(1, 0, 0, 3, 3)], shapes: []}}]]);
const part = (id, ref, x, y, net) => ({id, kind: "part", ref, def: "p2", value: "", x, y, angle: 0, layer: "Top", pinNets: {1: net}});
const board = (width, extra = []) => ({kind: "pcb", id: "b", name: "B", outline: [[0, 0], [60, 0], [60, 30], [0, 30]], notes: [], stackup: {version: 1, layers: S.build(["Signal", "Signal"]).layers},
  items: [{id: "t1", kind: "track", net: "VBUS", layer: "Top", width, points: [[10, 15], [50, 15]]}, part("j1", "J1", 10, 15, "VBUS"), part("u1", "U1", 50, 15, "VBUS"), ...extra]});
const rules = (props, extra = {}) => {
  const set = R.create();
  set.list.push({id: "cc1", type: "currentCapacity", name: "VBUS_3A", comment: "", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("net", "VBUS"),
    current: 3, maxRise: 10, method: "ipc2152", source: "rule", checkVias: true, checkPads: true, plating: 25, ...props});
  return Object.assign(set, extra);
};
{
  R.validate(rules({}));
  const thin = R.drc(board(.25), defs, rules({}), {types: ["currentCapacity"]}).violations;
  assert.equal(thin.length, 1, "a 0.25 mm track fails 3 A at 10 °C");
  assert.equal(thin[0].id, "t1"); assert.equal(thin[0].type, "currentCapacity");
  assert.ok(thin[0].current.rise > 10 && thin[0].current.allowed < 3 && /raises this 0.25 mm track/.test(thin[0].detail), thin[0].detail);
  const narrowScope = WaffleDesignQueryRecord.create("track where width < 0.3mm");
  assert.deepEqual(R.drc(board(.25), defs, rules({scope:narrowScope}), {types:["currentCapacity"]}).violations.map(v => v.id), ["t1"]);
  assert.deepEqual(R.drc(board(.6), defs, rules({scope:narrowScope}), {types:["currentCapacity"]}).violations, []);
  const wide = R.drc(board(2.5), defs, rules({}), {types: ["currentCapacity"]}).violations;
  assert.equal(wide.length, 0, "a 2.5 mm track passes (pads are 3 mm wide)");
  // A neck: a 2.5 mm track into a 0.6 mm pad.
  defs.set("p2", {id: "p2", name: "p2", footprint: {pads: [pad(1, 0, 0, .6, 3)], shapes: []}});
  const neck = R.drc(board(2.5), defs, rules({}), {types: ["currentCapacity"]}).violations;
  const placedPad = WaffleDesignQueryRecord.create('pad where pin.number = "1" and x > 40mm');
  assert.deepEqual(R.drc(board(2.5),defs,rules({scope:placedPad}),{types:["currentCapacity"]}).violations.map(v=>v.id),["u1"]);
  assert.equal(neck.length, 2, "both 0.6 mm pads are necks"); assert.ok(neck.every(v => /pad \(0.6 mm wide\)/.test(v.detail)));
  const ofNet = net => R.drc(board(2.5), defs, rules({}), {types: ["currentCapacity"], netFilter: [net]}).total;
  assert.deepEqual([ofNet("VBUS"), ofNet("GND")], [2, 0], "a check of the net finds its components' pads");
  assert.equal(R.drc(board(2.5), defs, rules({checkPads: false}), {types: ["currentCapacity"]}).violations.length, 0, "pads off");
  defs.set("p2", {id: "p2", name: "p2", footprint: {pads: [pad(1, 0, 0, 3, 3)], shapes: []}});
  // A via in the path: 0.3 mm barrel cannot take 3 A at 10 °C; a 1 mm hole can.
  const via = d => ({id: "v1", kind: "via", net: "VBUS", x: 30, y: 15, diameter: d + .4, drill: d});
  const smallHoles = WaffleDesignQueryRecord.create("via where hole < 0.4 mm");
  assert.deepEqual(R.drc(board(2.5, [via(.3)]), defs, rules({scope:smallHoles}), {types:["currentCapacity"]}).violations.map(v=>v.id), ["v1"]);
  assert.equal(R.drc(board(2.5, [via(.3)]), defs, rules({}), {types: ["currentCapacity"]}).violations.map(v => v.id).join(), "v1", "small via fails");
  assert.equal(R.drc(board(2.5, [via(1.0)]), defs, rules({}), {types: ["currentCapacity"]}).violations.length, 0, "large via passes");
  // Current from Net currents when the rule's current is 0; a relaxed rise passes the thin track.
  assert.equal(R.drc(board(.25), defs, rules({current: 0}, {netCurrents: {VBUS: 3}}), {types: ["currentCapacity"]}).violations.length, 1, "Net currents");
  assert.equal(R.drc(board(.25), defs, rules({current: 0}), {types: ["currentCapacity"]}).violations.length, 0, "no current, nothing to check");
  const relaxed = C.conductor({width: .25, current: 3, thickness: .035, board: S.thickness(board(.25)), method: "ipc2152"}).rise;
  assert.equal(R.drc(board(.25), defs, rules({maxRise: Math.min(100, Math.ceil(relaxed) + 1)}), {types: ["currentCapacity"]}).violations.length, relaxed < 99 ? 0 : 1, "relaxed rise");
  // Other scopes are untouched.
  assert.equal(R.drc(board(.25), defs, rules({scope: WaffleDesignQueryRecord.selector("net", "OTHER")}), {types: ["currentCapacity"]}).violations.length, 0, "scope");
  // The text summary and the editor field kind.
  assert.match(R.constraintText(rules({}).list.at(-1)), /Current=3A/);
  assert.throws(() => R.validate(rules({current: -1})), /current from 0 to 1000 A/);
  log("Current Capacity rule: 0.25 mm track at 3 A fails (rise " + thin[0].current.rise + " °C, allows " + thin[0].current.allowed + " A); 2.5 mm passes; 0.6 mm pad necks and a 0.3 mm via fail");
}
// ---- 6. PDN-driven: the analysed current per object (only the branch that carries it fails)
{
  const doc = board(.25, [{id: "t2", kind: "track", net: "VBUS", layer: "Top", width: .25, points: [[10, 15], [10, 25], [20, 25]]}, part("u2", "U2", 20, 25, "VBUS")]);
  doc.pdn = P.normalize({nets: [{net: "VBUS", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 3}, {ref: "U2", current: .2}]}]});
  const v = R.drc(doc, defs, rules({source: "pdn", current: 0}), {types: ["currentCapacity"]}).violations;
  assert.deepEqual(v.map(x => x.id), ["t1"], "the 3 A branch fails, the 0.2 A branch passes");
  near(v[0].current.actual, 3, 1e-3, "PDN current through t1");
  const chk = C.check(doc, defs, {source: "pdn", max_rise: 10});
  assert.ok(chk.summary.pdn && chk.rows.some(r => r.id === "t2" && r.ok && Math.abs(r.current - .2) < .01), "check rows carry the PDN currents");
  // Without rules, check() uses its options for every net with a current.
  const noRules = {...doc, rules: undefined};
  const ck = C.check(noRules, defs, {currents: {VBUS: 3}, source: "rule", max_rise: 10});
  assert.ok(ck.violations.some(x => x.id === "t1") && ck.summary.checked >= 3);
  const host = {project: () => ({documents: [doc], library: [], rules: null}), board: p => p.documents[0], defsOf: () => defs};
  const mcp = C.headless({source: "pdn", only_failing: true}, host);
  assert.equal(mcp.rows.length, 1); assert.equal(mcp.rows[0].id, "t1"); assert.equal(mcp.rows[0].current_basis, "pdn");
  log("PDN-driven: t1 carries " + v[0].current.actual + " A (fails), t2 0.2 A (passes); check() " + chk.summary.ms + " ms");
}
// ---- 6b. rails that share a track or feed each other: the larger of each rail alone and the signed sum of all rails
{
  // Two rails between parts at x 10 and x 60, returning over one 1 mm GND track g. The second supply's return point is
  // reached by gl only, the second load's by gr. fed: the second supply is a regulator fed by 5V.
  const pads = [pad(1, 0, 0, 2, 2), pad(2, 0, 6, 2, 2), pad(3, 6, 0, 2, 2)], defs3 = new Map([["c", {id: "c", name: "c", footprint: {pads, shapes: []}}]]);
  const place = (ref, x, y, pinNets) => ({...part(ref, ref, x, y, ""), def: "c", pinNets}), track = (id, net, width, points) => ({id, kind: "track", net, layer: "Top", width, points});
  const rails = fed => {
    const x2 = fed ? 40 : 10, d = {...board(.25), outline: [[0, 0], [70, 0], [70, 35], [0, 35]], items: [place("J1", 10, 10, {1: "5V", 2: "GND"}), place("U1", 60, 10, {1: "5V", 2: "GND"}),
      place("J2", x2, 22, {1: "3V3", 2: "GND", ...(fed ? {3: "5V"} : {})}), place("U2", 60, 22, {1: "3V3", 2: "GND"}),
      track("s1", "5V", 3, [[10, 10], [60, 10]]), track("s2", "3V3", 3, [[x2, 22], [60, 22]]), track("g", "GND", 1, [[10, 16], [60, 16]]), track("gr", "GND", 4, [[60, 16], [65, 16], [65, 28], [60, 28]]),
      ...(fed ? [track("in", "5V", 1, [[46, 22], [46, 10]]), track("gl", "GND", 2, [[40, 28], [40, 16]])] : [track("gl", "GND", 4, [[10, 16], [5, 16], [5, 28], [10, 28]])])]};
    d.pdn = P.normalize({nets: [["5V", 5, "J1", "U1"], ["3V3", 3.3, "J2", "U2"]].map(([net, voltage, ref, load]) => ({net, voltage, source: {ref}, loads: [{ref: load, current: 1.5}], returnNet: "GND"}))});
    return d;
  };
  const checked = d => { const r = C.check(d, defs3, {source: "pdn", max_rise: 10}); return {...r, by: Object.fromEntries(r.rows.map(x => [x.id, x]))}; };
  const two = checked(rails(false));
  near(two.by.g.current, 3, .01, "a track that two rails share carries both");
  assert.deepEqual([two.by.g.ok, two.by.g.together, two.violations.map(v => v.id)], [false, true, ["g"]]);
  assert.match(two.violations[0].detail, /^3\.00 A \(PDN, all rails together\) raises/);
  assert.ok(two.by.gl.current > 1.5 && !two.by.gl.together, "the return to the second supply keeps its own rail's current, the only one there (" + two.by.gl.current + " A)");
  assert.equal(two.by.s1.together, false, "a supply that feeds no other is as it is alone");
  const fed = checked(rails(true)), iin = 1.5 * 3.3 / (.88 * 5);
  near(fed.by.in.current, iin, .01, "the track into a regulator carries its input current");
  assert.deepEqual([fed.by.s1, fed.by.in].map(r => r.together), [true, true]);
  assert.ok(fed.by.s1.current > 1.5 + iin, "and the supply before it both");
  near(fed.by.g.current, 3.05, .02, "a shared return in a cascade"); assert.equal(fed.by.g.ok, false);
  // Solves: rails 4, plus the feeding supply's full solve (the cascade's per-rail return basis sums directly to the shared return, needing no extra return solve).
  const run = (d, refuse) => { const said = []; let act = WaffleJobs.start("thermal.capacity", {doc: d, defs: defs3, opts: {source: "pdn"}}); while (act.do === "ask") { said.push(act.progress.done + "/" + act.progress.total); act = WaffleJobs.answer(act.id, act.request.id, said.length === refuse ? {error: Error("Too many cells.")} : {value: P.core.compute(act.request.input)}); } return {said, value: act.value}; }, solves = d => run(d).said;
  assert.deepEqual(solves(rails(false)), ["0/4", "1/4", "2/4", "3/4"], "the sum of two supplies' own returns needs no solve more"); assert.equal(solves(rails(true)).length, 5);
  const apart = rails(false); apart.pdn.nets[1].returnNet = ""; assert.equal(solves(apart).length, 3, "rails that share nothing need no more solves");
  const refused = run(rails(false), 3), g = refused.value.rows.find(r => r.id === "g"); // the second supply
  assert.deepEqual([refused.said.length, g.together, g.ok, refused.value.summary.railsNotSolved], [3, false, true, [{net: "3V3", reason: "Too many cells."}]], "a rail the solver refuses adds no current to the shared track");
  assert.equal(run(rails(true), 3).value.rows.find(r => r.id === "s1").together, false, "nor to the supply that feeds it");
  const host = {project: () => ({documents: [rails(false)], library: [], rules: null}), board: p => p.documents[0], defsOf: () => defs3};
  assert.deepEqual(Object.fromEntries(C.headless({source: "pdn"}, host).rows.map(r => [r.id, r.pdn_rails])), {g: "together", gl: "alone", gr: "alone", s1: "alone", s2: "alone"});

  // Supplies on the left (or right, side 1) of a GND trunk g, loads on the other side. By hand: the currents in g and gl are sums of 1.5 A and 1 A.
  const bank = (list, items) => { const d = {...board(.25), outline: [[0, 0], [70, 0], [70, 50], [0, 50]], items: [], pdn: null}; d.pdn = P.normalize({minPitch: .25, nets: list.map(([net, voltage, ref, load, current]) => ({net, voltage, source: {ref}, loads: [{ref: load, current}], returnNet: "GND"}))});
    for (const [net,, ref, load] of list) for (const [r, x] of [[ref, items[ref][0]], [load, items[load][0]]]) { const y = items[r][1], old = d.items.find(i => i.ref === r); if (old) old.pinNets[3] = net; else d.items.push(place(r, x, y, {1: net, 2: "GND"})); }
    for (const [net,, ref, load] of list) d.items.push(track("s" + net, net, 3, [items[ref], items[load]].map(([x, y], k) => [x + (k === 0 && d.items.find(i => i.ref === ref).pinNets[3] === net ? 6 : 0), y])));
    d.items.push(...items.gnd.map(([id, width, ...points]) => track(id, "GND", width, points))); return d; };
  const says = (d, id) => { const r = checked(d); return [+r.by[id].current.toFixed(1), r.by[id].ok, r.by[id].together]; }, notes = d => C.pdnCurrents(d, defs3).notes;
  // Three supplies, the second and third behind one 1 mm branch gl: 3.0 A of 2.0 A allowed. With all supplies' return points tied, gl would show none.
  const three = {J1: [10, 10], J2: [10, 22], J3: [10, 34], U1: [60, 10], U2: [60, 22], U3: [60, 34], gnd: [["g", 4, [10, 16], [60, 16]], ["gj", 4, [10, 16], [5, 16]], ["gl", 1, [5, 16], [5, 28]], ["gb", 4, [10, 28], [5, 28], [5, 40], [10, 40]], ["gr", 4, [60, 16], [65, 16], [65, 40], [60, 40]], ["gu", 4, [65, 28], [60, 28]]]};
  const v3 = [["5V", 5, "J1", "U1", 1], ["3V3", 3.3, "J2", "U2", 1.5], ["1V8", 1.8, "J3", "U3", 1.5]], branch = checked(bank(v3, three)).by.gl;
  near(branch.current, 3, .02, "two supplies' returns add in the branch they share"); near(branch.allowed, 2, .01, "which may carry 2 A");
  assert.deepEqual([branch.ok, branch.together], [false, true]);
  assert.deepEqual(says(bank(v3.slice(0, 2), three), "gl"), [1.5, true, false], "with one supply behind it, the branch is that rail's alone");
  // Two supplies whose returns run against each other in g: none in the sum, and each rail alone still counts.
  const against = {J1: [10, 10], U2: [10, 22], U1: [60, 10], J2: [60, 22], gnd: [["g", 1, [10, 16], [60, 16]], ["gl", 4, [10, 16], [5, 16], [5, 28], [10, 28]], ["gr", 4, [60, 16], [65, 16], [65, 28], [60, 28]]]}, pair = (v, a = 1.5) => [["5V", 5, "J1", "U1", 1.5], ["3V3", v, "J2", "U2", a]];
  const all = d => { const saved = P.read(d), sum = P.solveCurrents(P.prepareSystem(d, defs3, saved, {currents: true}), {tell: label => label}); let step = sum.next(); while (!step.done) step = sum.next(step.value?.work ? P.core.compute(step.value.input) : undefined); return step.value; };
  const inTrunk = f => { const g = f.layers[0].grid, x = Math.floor((35 - g.x0) / g.h); let a = 0; for (let y = Math.floor((14 - g.y0) / g.h); y < (18 - g.y0) / g.h; y++) a += g.jx[y * g.nx + x] * g.h * .035 * g.cov[y * g.nx + x] / 255; return a; };
  assert.deepEqual(says(bank(pair(3.3), against), "g"), [1.5, true, false]);
  near(inTrunk(all(bank(pair(3.3), against)).fields.at(-1)) + 1, 1, .001, "equal and opposite currents cancel");
  near(Math.abs(inTrunk(all(bank(pair(3.3, 1), against)).fields.at(-1))), .5, .005, "1.5 A against 1 A leaves 0.5 A");
  const thin = bank(pair(3.3, 1), against); thin.items.find(i => i.id === "g").width = .5; // a track narrow enough to be solved as a wire
  near(Math.max(...all(thin).fields.at(-1).chain.i.map(Math.abs)), .5, .005, "and in a narrow track too");
  // A rail below 0 V returns the other way: against each other becomes with each other.
  assert.deepEqual(says(bank(pair(-3.3), against), "g"), [3, false, true]);
  const beside = {...against, J1: [10, 10], J2: [10, 22], U1: [60, 10], U2: [60, 22]};
  assert.deepEqual([says(bank(pair(3.3), beside), "g"), says(bank(pair(-3.3), beside), "g")], [[3, false, true], [1.5, true, false]]);
  const bipolar = [["5V", 5, "J1", "U1", 1.5], ["N5", -5, "J1", "U2", 1]];
  near(Math.abs(inTrunk(all(bank(bipolar, beside)).fields.at(-1))), .5, .005, "one supply with a rail on each side of 0 V");
  // The sum itself: two rails of one supply, solved apart and added, are their solve in one, in tracks, areas, vias and heat.
  {
    const d = bank([["5V", 5, "J1", "U1", 1.5], ["3V3", 3.3, "J1", "U2", 1]], beside); Object.assign(d.items.find(i => i.id === "gr"), {layer: "Bottom", width: .1});
    d.items.push(...[[60, 16], [60, 28]].map(([x, y], k) => ({id: "v" + k, kind: "via", net: "GND", x, y, diameter: .6, drill: .3})));
    const saved = P.read(d), plan = P.prepareSystem(d, defs3, saved, {currents: true}), r = plan.returnJobs[0], whole = P.solve(r.job);
    assert.equal(r.flows[0].job, r.job); r.flows = r.rails.map(n => ({rails: [n], job: P.job(d, defs3, n, saved, "return"), sign: 1}));
    const sum = P.currentsOf(plan), parts = r.flows.map(f => sum.add(f.job, P.solve(f.job))), f = parts.at(-1), same = (a, b, m) => { let top = 0, off = 0; b.forEach((v, k) => { if (v !== v) { assert.ok(a[k] !== a[k], m + " NaN at " + k); return; } top = Math.max(top, Math.abs(v)); off = Math.max(off, Math.abs(a[k] - v)); }); assert.ok(top > 0 && off < 1e-5 * top, m + ": " + off + " of " + top); };
    assert.equal(parts[0], null, "no field before the last solve");
    same(f.chain.i, whole.chain.i, "narrow tracks"); same(f.chain.j, whole.chain.j, "narrow track density");
    same(f.layers[0].grid.j, whole.layers[0].grid.j, "areas"); same(f.layers[0].grid.u, whole.layers[0].grid.u, "potential");
    same(f.pads.map(x => x.i), whole.pads.map(x => x.i), "vias"); same(f.pads.flatMap(x => x.sections.map(s => s.power)), whole.pads.flatMap(x => x.sections.map(s => s.power)), "heat in vias");
    near(f.power, whole.power, 1e-5, "exact superposed copper power");
  }
  // One supply: the return job itself, so the same answer to the last digit. No pin on the return net: said, and what is assumed.
  for (const d of [bank(v3.slice(0, 1), three), rails(true)]) { const plan = P.prepareSystem(d, defs3, P.read(d), {autoUpstream: true, currents: true}), sum = P.currentsOf(plan), last = sum.jobs.at(-1), res = {unreached: []}; assert.ok(last === plan.returnJobs[0].job && sum.add(last, res) === res); }
  const lost = bank(v3, three); delete lost.items.find(i => i.ref === "J3").pinNets[2];
  assert.deepEqual(notes(lost), ["1V8: J3 has no pin on GND, so the return current is assumed to go to J1, J2."]);
  const cut = bank(v3, three); cut.items = cut.items.filter(i => i.id !== "gl"); assert.match(notes(cut).join(), /3V3: part of the return current has no copper path on GND to its supply and is not counted\./);
  // Heat, uncoupled and coupled (its first round is at the PDN's temperature) and from MCP: GND + supplies, in mW, from the signed sum of the rails' own returns by a separate script.
  const heat = (d, coupled) => TH.analyze(d, defs3, {pitch: 1, includeParts: false, coupled, maxCoupledIter: 2}, {}), w = (id, width, d) => { d.items.find(i => i.id === id).width = width; d.pdn = P.normalize({...d.pdn, minPitch: .25}); return d; };
  const trio = () => { const d = rails(false); d.outline = [[0, 0], [70, 0], [70, 45], [0, 45]]; d.items.push(place("J3", 10, 34, {1: "1V8", 2: "GND"}), place("U3", 60, 34, {1: "1V8", 2: "GND"}), track("s3", "1V8", 3, [[10, 34], [60, 34]]), track("gl3", "GND", 4, [[10, 28], [10, 40]]), track("gr3", "GND", 4, [[60, 28], [60, 40]]));
    d.pdn = P.normalize({...d.pdn, nets: [{...d.pdn.nets[0], loads: [{ref: "U1", current: 1}]}, d.pdn.nets[1], {net: "1V8", voltage: 1.8, source: {ref: "J3"}, loads: [{ref: "U3", current: 1.5}], returnNet: "GND"}]}); d.items.find(i => i.id === "g").width = 4; return w("gl", 1, d); };
  for (const [name, d, gnd, supplies] of [["gl 4 mm", w("gl", 4, rails(false)), 223, 36.2], ["gl 1 mm", w("gl", 1, rails(false)), 241.5, 36.2], ["gl 0.5 mm", w("gl", .5, rails(false)), 265.2, 36.2], ["three supplies", trio(), 203.6, 44.3]]) {
    const map = heat(d), mw = 1000 * map.report.summary.pdnPower; near(mw, gnd + supplies, .002, name + ": heat with all rails on");
    near(1000 * heat(d, true).coupled.history[0].pdnPowerW, mw, .001, name + ": the coupled map starts from the same currents");
    const works = {"pdn.solve": P.core, "thermal.solve": TH.core()}, said = [];
    for (let act = WaffleJobs.start("thermal.map", {doc: d, defs: defs3, setup: TH.normalize({pitch: 1})}); act.do === "ask"; act = WaffleJobs.answer(act.id, act.request.id, {value: works[act.request.work].compute(act.request.input)})) said.push(act.progress.done + 1 + "/" + act.progress.total);
    assert.deepEqual(said, said.map((_, k) => k + 1 + "/" + (2 * d.pdn.nets.length + 1)), name + ": a solve for each rail's supply and return, one for the map, and progress counts them");
    near(1000 * TH.headless({pitch: 1, include_pdn: true}, {project: () => ({documents: [d], library: []}), board: p => p.documents[0], defsOf: () => defs3}).summary.pdnPower, mw, .001, name + ": and so does MCP");
  }
  // Two setups of one net, saved with one id: both are judged, in the check, the rule, the map, the PDN analyser and MCP, in any order.
  const twice = amps => { const d = rails(false); d.pdn = {minPitch: .25, nets: amps.map(current => ({id: "a", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current}], returnNet: "GND"}))}; return d; };
  for (const amps of [[.5, 1.8], [1.8, .5]]) for (const id of ["s1", "g"]) near(checked(twice(amps)).by[id].current, 2.3, .06, id + ": two setups of 5V, " + amps);
  assert.deepEqual(P.read(twice([1, 1, 1])).nets.map(n => n.id), ["a", "a-2", "a-3"]); assert.deepEqual(P.normalize({nets: [{id: "a"}, {id: "a"}, {id: "a-2"}, {}, {id: "pdn4"}]}).nets.map(n => n.id), ["a", "a-3", "a-2", "pdn4-2", "pdn4"], "a saved id that is no repeat stays");
  assert.match(notes(twice([.5, 1.8])).join(), /5V has more than one setup: their currents are added/);
  const same = rails(false); same.items.forEach(i => { if (i.net === "3V3") i.net = "5V"; if (i.pinNets?.[1] === "3V3") i.pinNets[1] = "5V"; }); same.pdn = {...same.pdn, minPitch: .25, nets: same.pdn.nets.map(n => ({...n, id: "a", net: "5V"}))}; // the board of two rails, both now 5V
  const both = checked(same); for (const id of ["s1", "s2", "g"]) near(both.by[id].current, two.by[id].current, .02, id + " with both supplies on one net");
  assert.ok(R.drc(same, defs3, rules({source: "pdn", current: 0, scope: WaffleDesignQueryRecord.selector("net", "GND")}), {types: ["currentCapacity"]}).violations.some(v => v.id === "g"), "the DRC judges both");
  near(heat(same).report.summary.pdnPower, heat(w("gl", 4, rails(false))).report.summary.pdnPower, .001, "the map has the heat of both"); assert.equal(heat(same, true).pdnReports.length, 2);
  const mcp = P.headless({multi_stage: true}, {project: () => ({documents: [same], library: []}), board: p => p.documents[0], defsOf: () => defs3}); assert.deepEqual(mcp.results.map(r => r.loads[0].ref).sort(), ["U1", "U2"]); assert.deepEqual(mcp.stages.map(x => [x?.net, x?.totalCurrent]), [["5V", 1.5], ["5V", 1.5]]); assert.match(mcp.results[0].notes.join(), /more than one setup/);
  const feedsOne = rails(true); feedsOne.pdn.nets.push({...feedsOne.pdn.nets[0], id: "b", source: {ref: "U1", pins: []}, loads: [{ref: "J1", current: .5}]}); near(checked(feedsOne).by.in.current, iin, .01, "a regulator on a net with two setups is counted once"); assert.match(notes(feedsOne).join(), /3V3 is fed by 5V, which has more than one setup: its input current is counted in the first, with source J1\./);
  // With a part in series: its current is the sum too, and so is its heat. Set to another resistance in one setup, the two are not one network and are kept apart, which is said.
  const bead = other => { const d = twice([1, 1.5]); d.items = d.items.filter(i => i.id !== "s1"); d.items.push({...place("FB1", 30, 10, {1: "5V", 3: "5VF"}), params: {DCR: "0.05"}}, track("s1", "5V", 3, [[10, 10], [30, 10]]), track("s3", "5VF", 3, [[36, 10], [60, 10]])); d.items.find(i => i.ref === "U1").pinNets[1] = "5VF"; if (other) d.pdn.nets[1].series = [{ref: "FB1", r: .1}]; return d; };
  near(heat(bead()).report.summary.pdnSeriesPower, 2.5 ** 2 * .05, 1e-3, "a ferrite's heat at both setups' current"); near(checked(bead()).by.s1.current, 2.5, .06, "the track before it");
  near(checked(bead()).by.s3.current, 2.5, .06, "the track behind the ferrite in a multi-setup sum"); assert.equal(checked(bead()).by.s3.net, "5VF", "downstream track keeps its own sub-net");
  near(heat(bead(true)).report.summary.pdnSeriesPower, 1 * .05 + 1.5 ** 2 * .1, 1e-3, "each at its own"); near(checked(bead(true)).by.s1.current, 1.5, .06, "apart"); near(checked(bead(true)).by.s3.current, 1.5, .06, "behind ferrite apart"); assert.match(notes(bead(true)).join(), /5VF is reached by 5V and by 5V through different series parts: the two currents in it are not added\./);
  // #857: copper behind a series part (ferrite bead, fuse, shunt) — wide grid track, narrow 1D track, and via — is judged under its own sub-net across check, DRC and MCP.
  for (const [ref, extra] of [["FB1", {params: {DCR: "0.05"}}], ["F1", {}], ["R1", {value: "0.01R"}]]) {
    const d = {...board(.25), outline: [[0, 0], [70, 0], [70, 35], [0, 35]], items: [
      place("J1", 10, 10, {1: "5V", 2: "GND"}), {...place(ref, 30, 10, {1: "5V", 3: "5VF"}), ...extra}, place("U1", 60, 10, {1: "5VF", 2: "GND"}),
      track("s_in", "5V", 4, [[10, 10], [30, 10]]), track("g_ret", "GND", 4, [[10, 16], [60, 16]]),
      track("t_wide", "5VF", .25, [[36, 10], [48, 10]]),
      {id: "v_after", kind: "via", net: "5VF", x: 48, y: 10, diameter: .6, drill: .3},
      {...track("t_narrow", "5VF", .1, [[48, 10], [54, 10]]), layer: "Bottom"},
      {id: "v_back", kind: "via", net: "5VF", x: 54, y: 10, diameter: 1.6, drill: 1.2},
      track("t_wide2", "5VF", 4, [[54, 10], [60, 10]])
    ]};
    d.pdn = P.normalize({minPitch: .05, nets: [{net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 3}], returnNet: "GND"}]});
    const pc = C.pdnCurrents(d, defs3);
    assert.ok(pc.nets.has("5V") && pc.nets.has("5VF"), ref + ": pdnCurrents records sub-net 5VF");
    assert.equal(pc.tracks.get("t_wide")?.net, "5VF", ref + ": wide grid track behind series part attributed to 5VF");
    assert.equal(pc.tracks.get("t_narrow")?.net, "5VF", ref + ": narrow 1D track behind series part attributed to 5VF");
    assert.equal(pc.vias.get("v_after")?.net, "5VF", ref + ": via behind series part attributed to 5VF");
    const chk = checked(d);
    for (const id of ["t_wide", "t_narrow", "v_after"]) {
      assert.ok(chk.by[id], ref + ": " + id + " present in check()");
      assert.equal(chk.by[id].net, "5VF", ref + ": " + id + " net");
      assert.equal(chk.by[id].ok, false, ref + ": undersized " + id + " fails at 3 A");
      near(chk.by[id].current, 3, .08, ref + ": " + id + " current");
    }
    const drcIds = R.drc(d, defs3, rules({source: "pdn", current: 0, scope: WaffleDesignQueryRecord.selector("all", "")}), {types: ["currentCapacity"]}).violations.map(v => v.id);
    for (const id of ["t_wide", "t_narrow", "v_after"]) assert.ok(drcIds.includes(id), ref + ": DRC flags " + id + " behind series part");
    const mcpS = C.headless({source: "pdn", only_failing: true}, {project: () => ({documents: [d], library: [], rules: null}), board: p => p.documents[0], defsOf: () => defs3});
    for (const id of ["t_wide", "t_narrow", "v_after"]) assert.ok(mcpS.rows.some(r => r.id === id && r.net === "5VF" && !r.ok), ref + ": MCP flags " + id + " on 5VF");
  }
  // A regulator listed as a load of its input rail: one part, one current, the larger.
  for (const [listed, amps] of [[1, iin], [1.4, 1.4]]) { const d = rails(true); d.pdn.nets[0].loads.push({ref: "J2", pins: [], current: listed, mode: "total"}); near(checked(d).by.in.current, amps, .01, "a regulator listed at " + listed + " A"); assert.match(notes(d).join(), /J2 is listed as a load of 5V and feeds 3V3: it is counted once, at the larger current/); }
  // A regulator from 5V to -3.3 V: its load draws its current out of GND and it puts back that and its input. So none in gx, from the loads to it, with all rails on, and U1's and the input before it.
  const minus = rails(true); minus.pdn.nets[1].voltage = -3.3; Object.assign(minus.items.find(i => i.id === "g"), {points: [[10, 16], [40, 16]]}); minus.items.push(track("gx", "GND", 1, [[40, 16], [60, 16]])); minus.pdn = P.normalize({...minus.pdn, minPitch: .25});
  const below = checked(minus).by; near(below.g.current, 1.5 + iin, .04, "before a regulator to a negative rail"); assert.deepEqual([below.g.together, below.gx.together], [true, false]); near(below.gx.current, 1.5, .05, "beyond it each rail alone");
  // A rail that is not solved still ends the one that reaches it through a ferrite: U1, on both, draws 5V's current from 5V only.
  const joined = rails(false); joined.items.find(i => i.id === "s1").points[1][0] = 30; joined.items.push(track("s1b", "5V", 3, [[30, 10], [60, 10]]), {...place("FB1", 30, 10, {1: "5V", 3: "3V3"}), params: {DCR: "0.05"}}, track("b", "3V3", 1, [[36, 10], [36, 22]])); joined.items.find(i => i.ref === "U1").pinNets[3] = "3V3"; joined.items.push(track("b2", "3V3", 1, [[66, 10], [66, 22], [60, 22]]));
  for (const ref of ["J2", "J9"]) { joined.pdn.nets[1].source.ref = ref; const r = checked(joined); near(r.by.s1b.current, 1.5, .06, "5V past the ferrite, beside " + ref); assert.deepEqual([r.summary.railsNotSolved?.map(x => x.net), !!r.by.b], ref === "J9" ? [["3V3"], false] : [undefined, true]); }
  // What is left out of an answer is said in the check, in the map and in MCP.
  const everywhere = d => { const h = {project: () => ({documents: [d], library: []}), board: q => q.documents[0], defsOf: () => defs3}, sparse = {pitch: 2, includeParts: false}; return [checked(d), TH.analyze(d, defs3, sparse, {}).report, C.headless({source: "pdn"}, h), TH.headless({pitch: 2, include_pdn: true}, h)]; };
  const nowhere = rails(false), alone = "J2 has no pin on GNDX.", none = "No root source pin carries copper of shared return net GND."; nowhere.pdn.nets[1].returnNet = "GNDX";
  const pinless = rails(false); for (const i of pinless.items) if (/^J/.test(i.ref)) delete i.pinNets[2];
  const unnamed = rails(false); unnamed.pdn.nets.push({...unnamed.pdn.nets[0], id: "c", net: ""});
  const through = bead(); through.pdn.nets.push({id: "c", net: "3V3", voltage: 3.3, source: {ref: "J2"}, loads: [{ref: "U2", current: 1}], returnNet: "5VF"});
  const unpinned = rails(false); delete unpinned.items.find(i => i.ref === "J2").pinNets[2];
  for (const [d, note, returns, railsLost] of [[nowhere, "Return net GNDX not analysed: " + alone, [{net: "GNDX", reason: alone}]], [pinless, "Return net GND not analysed: " + none, [{net: "GND", reason: none}]], [unnamed, /Choose the power net\./, undefined, ["Choose the power net."]],
    [through, /5VF is a supply of 5V through series parts and a return net too: the two currents in it are not added\./, null], [unpinned, /3V3: J2 has no pin on GND, so the return current is assumed to go to J1\./]]) for (const [k, r] of everywhere(d).entries()) {
    const label = k + ": " + note; assert.ok(r.notes.some(n => note.test ? note.test(n) : n === note), label + " in " + JSON.stringify(r.notes));
    if (returns !== null) assert.deepEqual([r.summary.returnsNotSolved, r.summary.railsNotSolved?.map(x => x.reason)], [returns, railsLost], label);
  }
  const back = run(rails(false), 4).value; // the second return, refused by the solver
  assert.deepEqual([back.summary.returnsNotSolved, back.summary.railsNotSolved, back.rows.some(r => r.together)], [[{net: "GND", reason: "Too many cells.", alone: ["5V"]}], undefined, false]); assert.ok(back.notes.includes("Return net GND checked for single rails only (5V), not for all rails together: Too many cells."));
  // J1 has no pin on GND, so GND has no sum; J2 makes 3V3 and takes its 3 A back over g. That rail alone is over in g, and is judged. Without gl its return cannot reach J2, and that is said.
  const sumless = rails(true); delete sumless.items.find(i => i.ref === "J1").pinNets[2]; sumless.pdn.nets[1].loads[0].current = 3;
  const lone = checked(sumless), over = lone.by.g; near(over.current, 3, .02, "a rail alone, where the net has no sum"); assert.deepEqual([over.ok, over.together, lone.summary.returnsNotSolved], [false, false, [{net: "GND", reason: none, alone: ["3V3"]}]]);
  assert.ok(lone.notes.includes("Return net GND checked for single rails only (3V3), not for all rails together: " + none));
  assert.ok(R.drc(sumless, defs3, rules({source: "pdn", current: 0, scope: WaffleDesignQueryRecord.selector("net", "GND")}), {types: ["currentCapacity"]}).violations.some(v => v.id === "g"), "and by the design rule");
  sumless.items = sumless.items.filter(i => i.id !== "gl"); const cutOff = checked(sumless); assert.deepEqual(cutOff.summary.returnsNotSolved, [{net: "GND", reason: none}]); assert.ok(cutOff.notes.some(n => /^3V3: part of the return current has no copper path on GND/.test(n)));
  // J2 is a header that supplies 5V, beside J1, and 3V3: it does not make 3V3 from 5V. Without its 5V setup that is assumed, and said once.
  const header = rails(true); header.pdn.nets.push({...header.pdn.nets[0], id: "b", source: {ref: "J2", pins: []}, loads: [{ref: "U1", current: .1}]});
  const linked = d => P.detectTree(d, defs3, P.read(d)).map(n => n.upstream?.net || null); assert.deepEqual([linked(header), linked(rails(true))], [[null, null, null], [null, "5V"]]);
  near(checked(header).by.s1.current, 1.6, .06, "no input current of a regulator that is not there");
  const allRails = d => P.headless({multi_stage: true}, {project: () => ({documents: [d], library: []}), board: p => p.documents[0], defsOf: () => defs3}).results.flatMap(r => r.notes), assumed = "No upstream net is chosen for 3V3. Its source J2 also has a pin on 5V, so J2 is assumed to make 3V3 from 5V, and its input current is counted in 5V.";
  const chosen = rails(true); chosen.pdn = P.normalize({...chosen.pdn, nets: chosen.pdn.nets.map((n, i) => i ? {...n, upstream: {net: "5V", ref: "J2", topology: "buck", efficiency: .88}} : n)});
  // #864: explicit upstream: "none" (None (root supply)) persists and refuses auto-assumed regulator links across check, DRC, thermal, and MCP.
  const rootNone = rails(true); rootNone.pdn = P.normalize({...rootNone.pdn, nets: rootNone.pdn.nets.map((n, i) => i ? {...n, upstream: "none"} : n)});
  assert.equal(P.read(JSON.parse(JSON.stringify(rootNone))).nets[1].upstream, "none", "upstream: 'none' round-trips through doc.pdn");
  assert.equal(P.read(rails(true)).nets[1].upstream, undefined, "omitted upstream stays Automatic for backward compatibility");
  assert.deepEqual(linked(rootNone), [null, null], "detectTree does not assume a regulator when upstream is 'none'");
  near(checked(rootNone).by.s1.current, 1.5, .06, "upstream: 'none' keeps 5V at 1.5 A without derived 3V3 input current");
  assert.equal(checked(rootNone).by.s1.together, false, "5V has no derived regulator current when 3V3 upstream is 'none'");
  assert.equal(R.drc(rootNone, defs3, rules({source: "pdn", current: 0, scope: WaffleDesignQueryRecord.selector("net", "5V")}), {types: ["currentCapacity"]}).violations.length, 0, "DRC sees no false violation when upstream is 'none'");
  assert.ok(heat(rootNone).report.summary.pdnPower < heat(rails(true)).report.summary.pdnPower, "thermal map omits assumed regulator heat when upstream is 'none'");
  for (const [d, times] of [[rails(true), 1], [chosen, 0], [header, 0], [rootNone, 0]]) for (const [k, list] of [...everywhere(d).map(r => r.notes), heat(d, true).report.notes, allRails(d)].entries()) assert.equal(list.filter(n => n === assumed).length, times, k + ": the assumed link is said " + times + " times");
  const hlNone = P.headless({multi_stage: true, setups: rootNone.pdn.nets.map(n => ({net: n.net, voltage: n.voltage, source: n.source, loads: n.loads, return_net: n.returnNet, ...(n.upstream ? {upstream: n.upstream} : {})}))}, {project: () => ({documents: [rootNone], library: []}), board: p => p.documents[0], defsOf: () => defs3});
  near(hlNone.results.find(r => r.net === "5V").current, 1.5, 1e-4, "MCP inline setups honor upstream: 'none'");
  // A load's return pad 0.1 mm from its supply's, so on one node of the grid. By hand: the tracks between the pads, with the signed current in each.
  {
    const x = 12.1, d = {...board(.25), outline: [[0, 0], [70, 0], [70, 50], [0, 50]], items: [place("J1", 60, 10, {1: "5V", 2: "GND"}), place("U1", 30, 10, {1: "5V", 2: "GND"}), place("J2", 10, 10, {1: "3V3", 2: "GND"}), place("U2", x, 10, {1: "3V3", 2: "GND"}), place("U3", 45, 30, {1: "3V3", 2: "GND"}),
      track("s1", "5V", 3, [[30, 10], [60, 10]]), track("s2", "3V3", 1, [[10, 10], [10, 30], [45, 30]]), track("g", "GND", 1, [[x, 16], [60, 16]]), track("g0", "GND", .5, [[10, 16], [x, 16]]), track("g3", "GND", 1, [[45, 36], [45, 16]])]};
    d.pdn = P.normalize({minPitch: .25, nets: [["5V", 5, "J1", [["U1", 1]]], ["3V3", 3.3, "J2", [["U2", 2], ["U3", .5]]]].map(([net, voltage, ref, loads]) => ({net, voltage, source: {ref}, loads: loads.map(([ref, current]) => ({ref, current})), returnNet: "GND"}))});
    const mm = 1000 * P.rhoAt(25) / .035, gnd = .5 ** 2 * (29 - x - 1) + .5 ** 2 * 14 + 1 ** 2 * 14 + .5 ** 2 * 18.5, supplies = 28 / 3 + .5 ** 2 * (19 + 34);
    near(1000 * heat(d).report.summary.pdnPower, mm * (gnd + supplies), .03, "heat with two return pads on one node");
  }
  // ---- 6c. #856 Part 1: worst-case partial-rail subsets (opposing rails on shared tracks, vias, connectors & cascades)
  {
    // Exact #856 3-rail opposing-return scenario: 5V and 3V3 return right-to-left (+1.5 A each) through 1 mm track g,
    // while 1V8 returns left-to-right (-1.5 A). Each rail alone carries 1.5 A (<= 2.0 A allowed) and all-on cancels to
    // 1.5 A (<= 2.0 A allowed), but with 1V8 off g carries 3.0 A and must fail across check, DRC and MCP headless.
    const opp3 = {J1: [10, 10], J2: [10, 22], U3: [10, 34], U1: [60, 10], U2: [60, 22], J3: [60, 34],
      gnd: [["g", 1, [10, 16], [60, 16]], ["gl", 4, [10, 16], [5, 16], [5, 40], [10, 40]], ["gl2", 4, [5, 28], [10, 28]],
        ["gr", 4, [60, 16], [65, 16], [65, 40], [60, 40]], ["gr2", 4, [65, 28], [60, 28]]]};
    const r3 = [["5V", 5, "J1", "U1", 1.5], ["3V3", 3.3, "J2", "U2", 1.5], ["1V8", 1.8, "J3", "U3", 1.5]];
    const dWide = bank(r3, opp3);
    near(Math.abs(inTrunk(all(dWide).fields.at(-1))), 1.5, .02, "#856 wide: all-on cancels to 1.5 A in g");
    assert.equal(solves(dWide).length, 6, "#856 wide: zero redundant solves (2 per rail)");
    const chkWide = checked(dWide), gw = chkWide.by.g;
    near(gw.current, 3, .03, "#856 wide: partial subset {5V, 3V3} carries 3.0 A");
    assert.deepEqual([gw.ok, gw.together, gw.partial, gw.rails], [false, false, true, ["5V", "3V3"]], "#856 wide: flags partial state");
    assert.match(chkWide.violations.find(v => v.id === "g").detail, /^3\.\d\d A \(PDN, some rails off: 5V, 3V3\) raises/);
    const drcWide = R.drc(dWide, defs3, rules({source: "pdn", current: 0, scope: WaffleDesignQueryRecord.selector("net", "GND")}), {types: ["currentCapacity"]}).violations;
    assert.deepEqual(drcWide.map(v => v.id), ["g"], "#856 wide: DRC flags g");
    near(drcWide[0].current.actual, 3, .03, "#856 wide: DRC reports 3.0 A");
    const hostOf = d => ({project: () => ({documents: [d], library: [], rules: null}), board: p => p.documents[0], defsOf: () => defs3});
    const mcpWide = C.headless({source: "pdn", only_failing: true}, hostOf(dWide));
    assert.deepEqual(mcpWide.rows.map(r => [r.id, r.pdn_rails, r.pdn_subset, r.ok]), [["g", "partial", ["5V", "3V3"], false]], "#856 wide: MCP reports partial subset");
    near(mcpWide.rows[0].current_a, 3, .03, "#856 wide: MCP reports 3.0 A");

    // Narrow 1D chain track (width 0.5 mm < 3 * 0.25 mm): same 3-rail opposing scenario (1.0 A each vs ~1.35 A limit).
    const dNarrow = bank([["5V", 5, "J1", "U1", 1], ["3V3", 3.3, "J2", "U2", 1], ["1V8", 1.8, "J3", "U3", 1]], opp3);
    dNarrow.items.find(i => i.id === "g").width = .5;
    near(Math.max(...all(dNarrow).fields.at(-1).chain.i.map(Math.abs)), 1, .01, "#856 narrow: all-on cancels to 1.0 A");
    const gn = checked(dNarrow).by.g;
    near(gn.current, 2, .01, "#856 narrow: partial subset carries 2.0 A");
    assert.deepEqual([gn.ok, gn.together, gn.partial, gn.rails], [false, false, true, ["5V", "3V3"]], "#856 narrow: flags partial state");

    // Diagonal (45°) wide 2D grid track: verifies signed axial projection (tx, ty) catches 3.0 A overload.
    const dDiag = {...board(.25), outline: [[0, 0], [70, 0], [70, 70], [0, 70]], items: [
      place("J1", 10, 10, {1: "5V", 2: "GND"}), place("U1", 40, 40, {1: "5V", 2: "GND"}),
      place("J2", 10, 22, {1: "3V3", 2: "GND"}), place("U2", 40, 52, {1: "3V3", 2: "GND"}),
      place("U3", 10, 34, {1: "1V8", 2: "GND"}), place("J3", 40, 64, {1: "1V8", 2: "GND"}),
      track("s5V", "5V", 3, [[10, 10], [40, 40]]), track("s3V3", "3V3", 3, [[10, 22], [40, 52]]), track("s1V8", "1V8", 3, [[40, 64], [10, 34]]),
      track("g", "GND", 1, [[10, 16], [40, 46]]),
      track("gl", "GND", 4, [[10, 16], [5, 16], [5, 40], [10, 40]]), track("gl2", "GND", 4, [[5, 28], [10, 28]]),
      track("gr", "GND", 4, [[40, 46], [45, 46], [45, 70], [40, 70]]), track("gr2", "GND", 4, [[45, 58], [40, 58]])]};
    dDiag.pdn = P.normalize({minPitch: .25, nets: r3.map(([net, voltage, ref, load, current]) => ({net, voltage, source: {ref}, loads: [{ref: load, current}], returnNet: "GND"}))});
    const gd = checked(dDiag).by.g;
    near(gd.current, 3, .05, "#856 diagonal wide track: axial projection catches 3.0 A");
    assert.deepEqual([gd.ok, gd.together, gd.partial], [false, false, true], "#856 diagonal wide track: flags partial state");

    // Opposing-return via: 3 rails (1.0 A each) share one 0.3 mm GND via v1 (limit 1.68 A at 10 °C) between Top and Bottom.
    // 5V and 3V3 return Bottom -> Top (+1.0 A each), 1V8 returns Top -> Bottom (-1.0 A). All-on = 1.0 A, partial = 2.0 A -> FAILS!
    const dVia = {...board(.25), outline: [[0, 0], [70, 0], [70, 50], [0, 50]], items: [
      place("J1", 10, 10, {1: "5V", 2: "GND"}), place("U1", 60, 10, {1: "5V", 2: "GND"}),
      place("J2", 10, 22, {1: "3V3", 2: "GND"}), place("U2", 60, 22, {1: "3V3", 2: "GND"}),
      place("U3", 10, 34, {1: "1V8", 2: "GND"}), place("J3", 60, 34, {1: "1V8", 2: "GND"}),
      track("s5V", "5V", 3, [[10, 10], [60, 10]]), track("s3V3", "3V3", 3, [[10, 22], [60, 22]]), track("s1V8", "1V8", 3, [[60, 34], [10, 34]]),
      // Left side (J1, J2, U3) on Top up to via v1 at (35, 16); right side (U1, U2, J3) goes down via v2 at (60, 16) to Bottom and returns to v1.
      track("gl", "GND", 4, [[10, 16], [5, 16], [5, 40], [10, 40]]), track("gl2", "GND", 4, [[5, 28], [10, 28]]),
      track("gt", "GND", 4, [[10, 16], [35, 16]]),
      {id: "v1", kind: "via", net: "GND", x: 35, y: 16, diameter: .6, drill: .3},
      {id: "gb", kind: "track", net: "GND", layer: "Bottom", width: 4, points: [[35, 16], [60, 16]]},
      {id: "v2", kind: "via", net: "GND", x: 60, y: 16, diameter: 1.6, drill: 1.2},
      track("gr", "GND", 4, [[60, 16], [65, 16], [65, 40], [60, 40]]), track("gr2", "GND", 4, [[65, 28], [60, 28]])]};
    dVia.pdn = P.normalize({minPitch: .25, nets: [["5V", 5, "J1", "U1", 1], ["3V3", 3.3, "J2", "U2", 1], ["1V8", 1.8, "J3", "U3", 1]].map(([net, voltage, ref, load, current]) => ({net, voltage, source: {ref}, loads: [{ref: load, current}], returnNet: "GND"}))});
    const allVia = all(dVia).fields.at(-1), v1Idx = allVia.meta.ids.pads.findIndex(p => p.id === "v1");
    near(Math.abs(allVia.pads[v1Idx].i), 1, .01, "#856 via: all-on cancels to 1.0 A in v1");
    const chkVia = checked(dVia), v1 = chkVia.by.v1;
    near(v1.current, 2, .01, "#856 via: partial subset {5V, 3V3} puts 2.0 A through v1");
    assert.deepEqual([v1.ok, v1.together, v1.partial, v1.rails], [false, false, true, ["5V", "3V3"]], "#856 via: v1 fails under partial subset");
    assert.deepEqual(R.drc(dVia, defs3, rules({source: "pdn", current: 0, scope: WaffleDesignQueryRecord.selector("net", "GND")}), {types: ["currentCapacity"]}).violations.map(v => v.id), ["v1"], "#856 via: DRC flags v1");
    assert.deepEqual(C.headless({source: "pdn", only_failing: true}, hostOf(dVia)).rows.map(r => [r.id, r.pdn_rails, r.pdn_subset]), [["v1", "partial", ["5V", "3V3"]]], "#856 via: MCP flags v1");

    // Same-direction rails: worst-case equals all-on, labelled "together" (not "partial").
    const same3 = {J1: [10, 10], J2: [10, 22], J3: [10, 34], U1: [60, 10], U2: [60, 22], U3: [60, 34], gnd: opp3.gnd};
    const dSame = bank([["5V", 5, "J1", "U1", 1], ["3V3", 3.3, "J2", "U2", 1], ["1V8", 1.8, "J3", "U3", 1]], same3);
    const gs = checked(dSame).by.g;
    near(gs.current, 3, .03, "#856 same-direction: 3.0 A equals all-on");
    assert.deepEqual([gs.ok, gs.together, gs.partial], [false, true, false], "#856 same-direction: stays 'together', not 'partial'");
    assert.equal(C.headless({source: "pdn"}, hostOf(dSame)).rows.find(r => r.id === "g").pdn_rails, "together");

    // Multi-rail single connector J1 supplying +5V, +3V3 and -5V on shared GND: all-on cancels to 1.5 A, partial {5V, 3V3} hits 3.0 A.
    const pads4 = [pad(1, 0, 0, 2, 2), pad(2, 0, 6, 2, 2), pad(3, 6, 0, 2, 2), pad(4, 6, 6, 2, 2)];
    const defs4 = new Map([["c", {id: "c", name: "c", footprint: {pads: pads4, shapes: []}}]]);
    const dConn = {...board(.25), outline: [[0, 0], [70, 0], [70, 50], [0, 50]], items: [
      place("J1", 10, 10, {1: "5V", 2: "GND", 3: "3V3", 4: "N5"}),
      place("U1", 60, 10, {1: "5V", 2: "GND"}), place("U2", 60, 22, {1: "3V3", 2: "GND"}), place("U3", 60, 34, {1: "N5", 2: "GND"}),
      track("s5V", "5V", 3, [[10, 10], [60, 10]]), track("s3V3", "3V3", 3, [[16, 10], [16, 22], [60, 22]]), track("sN5", "N5", 3, [[16, 16], [16, 34], [60, 34]]),
      track("g", "GND", 1, [[10, 16], [60, 16]]), track("gr", "GND", 4, [[60, 16], [65, 16], [65, 40], [60, 40]]), track("gr2", "GND", 4, [[65, 28], [60, 28]])]};
    dConn.pdn = P.normalize({minPitch: .25, nets: [["5V", 5, "U1"], ["3V3", 3.3, "U2"], ["N5", -5, "U3"]].map(([net, voltage, load]) => ({net, voltage, source: {ref: "J1"}, loads: [{ref: load, current: 1.5}], returnNet: "GND"}))});
    const gc = C.check(dConn, defs4, {source: "pdn", max_rise: 10}).rows.find(r => r.id === "g");
    near(gc.current, 3, .03, "#856 single connector bipolar: partial {5V, 3V3} hits 3.0 A");
    assert.deepEqual([gc.ok, gc.together, gc.partial, gc.rails], [false, false, true, ["5V", "3V3"]]);

    // Regulator cascade: (a) 5V -> 3V3 alone has NO double-counting (same as all-on: ~3.0 A, together: true, partial: false).
    assert.deepEqual([fed.by.g.together, fed.by.g.partial], [true, false], "#856 cascade alone: no false partial or double-counting");
    // (b) 5V -> 3V3 cascade (+1.5 A + +1.5 A on g) plus opposing 1V8 (-1.5 A): all-on cancels to 1.5 A, partial {5V, 3V3} hits 3.0 A (NOT 4.5 A!).
    const dCasOpp = rails(true);
    dCasOpp.outline = [[0, 0], [70, 0], [70, 45], [0, 45]];
    dCasOpp.pdn = P.normalize({minPitch: .25, nets: [...dCasOpp.pdn.nets, {net: "1V8", voltage: 1.8, source: {ref: "J3"}, loads: [{ref: "U3", current: 1.5}], returnNet: "GND"}]});
    dCasOpp.items.push(place("U3", 10, 34, {1: "1V8", 2: "GND"}), place("J3", 60, 34, {1: "1V8", 2: "GND"}), track("s3", "1V8", 3, [[60, 34], [10, 34]]),
      track("gl3", "GND", 4, [[10, 16], [5, 16], [5, 40], [10, 40]]), track("gr3", "GND", 4, [[65, 28], [65, 40], [60, 40]]));
    const gco = checked(dCasOpp).by.g;
    near(gco.current, 3, .05, "#856 cascade + opposing rail: exact 3.0 A with zero double-counting");
    assert.deepEqual([gco.ok, gco.together, gco.partial, gco.rails], [false, false, true, ["5V", "3V3"]], "#856 cascade + opposing rail: flags {5V, 3V3}");

    // (c) Inverting cascade 5V -> -3V3 plus 1V8 (+1.5 A): on gx (40..60), 5V (+1.5) and 1V8 (+1.5) oppose -3V3 (-1.5).
    // All-on cancels to 1.5 A on gx, partial {5V, 1V8} with -3V3 off fails gx at 3.0 A.
    const dInv = structuredClone(minus);
    dInv.outline = [[0, 0], [70, 0], [70, 45], [0, 45]];
    dInv.pdn = P.normalize({minPitch: .25, nets: [...dInv.pdn.nets, {net: "1V8", voltage: 1.8, source: {ref: "J3"}, loads: [{ref: "U3", current: 1.5}], returnNet: "GND"}]});
    dInv.items.push(place("J3", 10, 34, {1: "1V8", 2: "GND"}), place("U3", 60, 34, {1: "1V8", 2: "GND"}), track("s3", "1V8", 3, [[10, 34], [60, 34]]),
      track("gl3", "GND", 4, [[10, 16], [5, 16], [5, 40], [10, 40]]), track("gr3", "GND", 4, [[65, 28], [65, 40], [60, 40]]));
    const ginv = checked(dInv).by.gx;
    near(ginv.current, 3, .05, "#856 inverting cascade + 3rd rail: partial {5V, 1V8} hits 3.0 A on gx");
    assert.deepEqual([ginv.ok, ginv.together, ginv.partial, ginv.rails], [false, false, true, ["5V", "1V8"]]);

    // (d) externalDerived basis return job (3V3 fed by 5V with returnNet: "") opposing 1V8 on GND:
    // - when the single external-derived rail wins alone (5V own load doesn't cross g, 1V8 cancels all-on), label is "alone" (together: false, partial: false);
    // - when 5V's own load aligns with external-derived 3V3 against opposing 1V8, label is "partial" with ["5V", "3V3"].
    const extDerived = (u1AtRight, i3v3) => {
      const u1x = u1AtRight ? 60 : 5, d = {...board(.25), outline: [[0, 0], [70, 0], [70, 45], [0, 45]], items: [
        place("J1", 10, 10, {1: "5V", 2: "GND"}), place("U1", u1x, 10, {1: "5V", 2: "GND"}),
        place("J2", 60, 22, {1: "3V3", 2: "GND", 3: "5V"}), place("U2", 60, 22, {1: "3V3"}),
        place("U3", 10, 34, {1: "1V8", 2: "GND"}), place("J3", 60, 34, {1: "1V8", 2: "GND"}),
        track("s1", "5V", 3, [[u1x, 10], [10, 10], [66, 10], [66, 22]]), track("s2", "3V3", 3, [[60, 22], [60, 24]]),
        track("s3", "1V8", 3, [[60, 34], [10, 34]]), track("g", "GND", 1, [[10, 16], [60, 16]]),
        track("gl", "GND", 4, [[10, 16], [5, 16], [5, 40], [10, 40]]),
        track("gr", "GND", 4, [[60, 16], [65, 16], [65, 40], [60, 40]]), track("gr2", "GND", 4, [[65, 28], [60, 28]])]};
      d.pdn = P.normalize({minPitch: .25, nets: [
        {net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 1.5}], returnNet: "GND"},
        {net: "3V3", voltage: 3.3, source: {ref: "J2"}, loads: [{ref: "U2", current: i3v3}], returnNet: "", upstream: {net: "5V", ref: "J2", topology: "buck", efficiency: .88}},
        {net: "1V8", voltage: 1.8, source: {ref: "J3"}, loads: [{ref: "U3", current: 1.5}], returnNet: "GND"}]});
      return d;
    };
    // iin = 2.5 A (i3v3 = 2.5 * 0.88 * 5 / 3.3 = 10/3 A) alone wins over all-on (2.5 - 1.5 = 1.0 A): must report "alone", NOT "together"!
    const dExtSingle = extDerived(false, 2.5 * .88 * 5 / 3.3), gExtSingle = checked(dExtSingle).by.g;
    near(gExtSingle.current, 2.5, .04, "#856 externalDerived single winner: carries 2.5 A");
    assert.deepEqual([gExtSingle.ok, gExtSingle.together, gExtSingle.partial], [false, false, false], "#856 externalDerived single winner: not mislabelled together/partial");
    assert.equal(C.headless({source: "pdn"}, hostOf(dExtSingle)).rows.find(r => r.id === "g").pdn_rails, "alone");
    // Aligning 5V own load (+1.5 A) + externalDerived 3V3 (+1.5 A) vs opposing 1V8 (-1.5 A) -> partial ["5V", "3V3"] at 3.0 A.
    const dExtPart = extDerived(true, 1.5 * .88 * 5 / 3.3), gExtPart = checked(dExtPart).by.g;
    near(gExtPart.current, 3, .05, "#856 externalDerived partial: 5V + 3V3 hits 3.0 A");
    assert.deepEqual([gExtPart.ok, gExtPart.together, gExtPart.partial, gExtPart.rails], [false, false, true, ["5V", "3V3"]]);

    // (e) Consistent 1e-4 threshold in readSubset: negligible (< 1e-4) aligning or opposing rails never emit
    // contradictory single-rail partial states or overwrite together: true with partial: true.
    const dTinyAlign = bank([["5V", 5, "J1", "U1", 1.5], ["3V3", 3.3, "J2", "U2", 1e-4], ["1V8", 1.8, "J3", "U3", 1.5]], opp3);
    dTinyAlign.items.find(i => i.id === "g").width = .5;
    const gta = checked(dTinyAlign).by.g;
    near(gta.current, 1.5, 1e-3, "#856 negligible aligning rail stays at 1.5 A");
    assert.deepEqual([gta.together, gta.partial], [false, false], "#856 negligible aligning rail does not emit single-rail partial");
    const dTinyOpp = bank([["5V", 5, "J1", "U1", 1.5], ["3V3", 3.3, "J2", "U2", 1.5], ["1V8", 1.8, "J3", "U3", 1e-4]], opp3);
    dTinyOpp.items.find(i => i.id === "g").width = .5;
    const gto = checked(dTinyOpp).by.g;
    near(gto.current, 3, 1e-3, "#856 negligible opposing rail stays at 3.0 A");
    assert.deepEqual([gto.together, gto.partial], [true, false], "#856 negligible opposing rail does not overwrite together with partial");
  }
  log("Shared tracks: two 1.5 A rails over one GND track are checked at " + two.by.g.current.toFixed(2) + " A, a regulator's input at " + fed.by.in.current.toFixed(2) + " A");
}
// ---- 7. the PDN current cache is keyed on the solver input: any edit the solve sees misses it
{
  // J1 and U1 have a VBUS pin and a GND pin; each net has a direct track and a detour, and GND is the return net.
  const defs2 = new Map([["p2", {id: "p2", name: "p2", footprint: {pads: [pad(1, 0, 0, 3, 3), pad(2, 0, 6, 3, 3)], shapes: []}}]]);
  const both = (id, ref, x) => ({...part(id, ref, x, 15, "VBUS"), pinNets: {1: "VBUS", 2: "GND"}});
  const track = (id, net, points) => ({id, kind: "track", net, layer: "Top", width: .25, points});
  const doc = {...board(.25), items: [track("t1", "VBUS", [[10, 15], [50, 15]]), track("t3", "VBUS", [[10, 15], [10, 5], [50, 5], [50, 15]]), both("j1", "J1", 10), both("u1", "U1", 50),
    track("g1", "GND", [[10, 21], [50, 21]]), track("g2", "GND", [[10, 21], [10, 27], [50, 27], [50, 21]])]};
  doc.pdn = P.normalize({nets: [{net: "VBUS", returnNet: "GND", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 3}]}]});
  const item = (d, id) => d.items.find(i => i.id === id);
  const amps = r => JSON.stringify([[...r.tracks].map(([id, v]) => [id, v.current]), [...r.vias].map(([id, v]) => [id, v.current]), r.notes]);
  const split = C.pdnCurrents(doc, defs2);
  assert.equal(C.pdnCurrents(doc, defs2), split, "an unchanged board is a cache hit");
  assert.ok(split.tracks.get("t1").current < 2.5 && split.tracks.get("t3").current > .5, "two parallel tracks share the 3 A");
  assert.ok(split.tracks.get("g1").current < 2.5 && split.tracks.get("g2").current > .5, "and the return current splits over the GND tracks");
  const edits = [["detour track moved to Bottom", d => { item(d, "t3").layer = "Bottom"; }],
    ["load part flipped to Bottom", d => { item(d, "u1").layer = "Bottom"; }],
    ["load pin moved to another net", d => { item(d, "u1").pinNets = {1: "OTHER", 2: "GND"}; }],
    ["Top copper thickened", d => { d.stackup.layers.find(l => l.key === "Top").thickness = .07; }],
    ["return detour moved to Bottom", d => { item(d, "g2").layer = "Bottom"; }],
    ["return track widened", d => { item(d, "g1").width = 1; }]];
  for (const [label, edit] of edits) {
    const d = structuredClone(doc);
    C.pdnCurrents(d, defs2);
    edit(d);
    assert.equal(amps(C.pdnCurrents(d, defs2)), amps(C.pdnCurrents(d, defs2, {fresh: true})), label + ": the cached currents are the fresh solve");
  }
  const moved = structuredClone(doc);
  C.pdnCurrents(moved, defs2); item(moved, "t3").layer = "Bottom";
  near(C.pdnCurrents(moved, defs2).tracks.get("t1").current, 3, 1e-3, "the disconnected detour leaves all 3 A on t1");
  assert.deepEqual(R.drc(moved, defs2, rules({source: "pdn", current: 0}), {types: ["currentCapacity"]}).violations.map(v => v.id), ["t1"], "the DRC flags t1 only");
  // On a board in the undo journal's project, a hit builds no job and serialises nothing; a committed
  // edit misses, and so does an edit the journal has not synced yet (the jobs are the key then).
  const p = Waffle.project("PDN cache"), d = structuredClone(doc);
  p.documents = [...p.documents.filter(x => x.kind !== "pcb"), d];
  U.reset(); Jn.touch(p); Jn.sync(p);
  let built = 0, serialised = 0;
  const stringify = JSON.stringify, counted = fn => {
    built = serialised = 0;
    globalThis.WafflePDN = {...P, job: (...a) => (built++, P.job(...a)), prepareSystem: (...a) => { const plan = P.prepareSystem(...a); built += plan.solves; return plan; }};
    JSON.stringify = (...a) => (serialised++, stringify(...a));
    try { return fn(); } finally { globalThis.WafflePDN = P; JSON.stringify = stringify; }
  };
  const first = counted(() => C.pdnCurrents(d, defs2)), missCost = [built, serialised];
  assert.equal(counted(() => C.pdnCurrents(d, defs2)), first, "the journal key hits");
  assert.deepEqual([built, serialised], [0, 0], "a hit builds no job and serialises nothing");
  assert.deepEqual(missCost, [2, 0], "a miss builds the supply and return jobs once and serialises nothing");
  item(d, "g2").layer = "Bottom"; Jn.touch(p); Jn.sync(p);
  assert.equal(amps(C.pdnCurrents(d, defs2)), amps(C.pdnCurrents(d, defs2, {fresh: true})), "a committed edit misses the journal key");
  // The journal versions alone do not say which defs or which items array: another of either misses.
  const moved2 = new Map([["p2", {...defs2.get("p2"), footprint: {pads: [pad(1, 0, 0, 3, 3), pad(2, 0, -6, 3, 3)], shapes: []}}]]);
  assert.equal(amps(C.pdnCurrents(d, moved2)), amps(C.pdnCurrents(d, moved2, {fresh: true})), "other defs miss the journal key");
  C.pdnCurrents(d, defs2);
  d.items = d.items.map(i => i.id === "t3" ? {...i, layer: "Bottom"} : i);
  assert.equal(amps(C.pdnCurrents(d, defs2)), amps(C.pdnCurrents(d, defs2, {fresh: true})), "another items array misses the journal key");
  // A drag moves items outside the journal: while it runs the jobs are the key.
  Jn.touch(p); Jn.sync(p); C.pdnCurrents(d, defs2);
  globalThis.WaffleNavHost = {doc: () => d, drag: () => ({before: []})};
  item(d, "g2").layer = "Top";
  assert.equal(amps(C.pdnCurrents(d, defs2)), amps(C.pdnCurrents(d, defs2, {fresh: true})), "a drag in progress misses the journal key");
  delete globalThis.WaffleNavHost;
  item(d, "g1").width = 1; Jn.touch(p);
  assert.equal(Jn.documentVersions(d, undefined, true), null, "the journal has not synced the edit yet");
  assert.equal(amps(C.pdnCurrents(d, defs2)), amps(C.pdnCurrents(d, defs2, {fresh: true})), "an edit before the journal syncs misses the job key");
  // In the DRC worker the undo store has no root. The DRC engine's own journal (WaffleDRCOnline.snapshots;
  // the board mirror's in the worker) reaches the cache through WaffleRules.drc, so a pass over an
  // unchanged board builds no job, and a recorded edit misses.
  U.reset();
  for (const m of ["nav-common", "spatial", "connectivity", "drc", "drc-findings", "checks", "drc-online", "kernel/transactions/edit-summary"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const J = WaffleDRCOnline.snapshots(), set = rules({source: "pdn", current: 0});
  const drc = () => counted(() => R.drc(d, defs2, set, {types: ["currentCapacity"], journal: J}).violations.map(v => v.id + " " + v.current.actual));
  J.record(d, null, null, "k");
  const before = drc(), passCost = built;
  assert.deepEqual([drc(), built], [before, 0], "a pass over an unchanged board builds no job");
  assert.ok(passCost > 0, "the first pass solves");
  item(d, "g2").layer = "Bottom"; item(d, "t3").layer = "Bottom"; J.record(d, null, null, "k");
  const after = drc();
  assert.ok(built > 0, "a recorded edit misses");
  assert.deepEqual(after, R.drc(d, defs2, set, {types: ["currentCapacity"]}).violations.map(v => v.id + " " + v.current.actual), "and gives the fresh findings");
  // The online engine passes the journal it reads: a second engine's whole-board pass over the same board hits.
  const engine = () => WaffleDRCOnline.create({budget: 30}).update(d, defs2, set, {journal: J}).violations.filter(v => v.type === "currentCapacity").map(v => v.id);
  const online = counted(engine), onlineCost = built;
  assert.deepEqual([counted(engine), built], [online, 0], "the online engine's pass builds no job on a hit (first pass built " + onlineCost + ")");
  log("PDN cache: " + edits.length + " edits each miss the cache; t1 " + split.tracks.get("t1").current.toFixed(3) + " A → 3 A after the detour leaves Top; a journal hit builds 0 jobs (a miss " + missCost[0] + ")");
}
// ---- 8. one conductor solve per distinct input: rows are bit-identical to a direct solve
{
  // The same widths on two nets with different currents: the memo keys on the current too.
  const tracks = ["VBUS", "V5"].flatMap((net, n) => [.25, .5, .25, 1, .5, .25].map((w, k) => ({id: net + k, kind: "track", net, layer: k % 2 ? "Bottom" : "Top", width: w, points: [[10, 15 + k + 7 * n], [50, 15 + k + 7 * n]]})));
  const doc = board(.25, tracks), {layers, board: thick} = C.layersOf(doc, defs);
  const ck = C.check(doc, defs, {currents: {VBUS: 3, V5: 1}, source: "rule", max_rise: 10});
  assert.ok(ck.rows.filter(r => r.kind === "track").length === 13 && ck.rows.some(r => r.kind === "pad"), "tracks and pads are checked");
  assert.deepEqual([...new Set(ck.rows.map(r => r.current))].sort(), [1, 3], "two currents");
  for (const r of ck.rows) {
    if (r.kind === "via") continue;
    const L = layers.get(r.layer), o = {width: r.width, thickness: L.t, internal: L.internal, board: thick, plane: L.plane, k: .2, method: r.method};
    assert.ok(Object.is(r.allowed, C.conductor({...o, rise: r.maxRise}).current) && Object.is(r.rise, C.conductor({...o, current: r.current}).rise), r.id + " is bit-identical to a direct solve");
  }
  // Four layers, Bottom copper twice as thick, two maximum rises: the same width on Top and Inner 1 differs
  // only in being internal, on Top and Bottom only in thickness, on nets A and B only in the rise.
  const four = board(.25, ["A", "B"].flatMap((net, n) => ["Top", "Inner 1", "Bottom"].map((layer, k) => ({id: net + k, kind: "track", net, layer, width: .5, points: [[10, 5 + 3 * k + 10 * n], [50, 5 + 3 * k + 10 * n]]}))));
  four.stackup = {version: 1, layers: S.build(["Signal", "Signal", "Signal", "Signal"]).layers.map(l => S.isCopper(l) ? {...l, thickness: l.key === "Bottom" ? .07 : .035} : l)};
  // IPC-2221 derates internal layers (the IPC-2152 chart does not), so both methods are checked.
  const L4 = C.layersOf(four, defs);
  let checked = 0;
  for (const method of ["ipc2152", "ipc2221"]) {
    const rows = C.evaluate(four, defs, {ruleFor: o => ({maxRise: o.net === "A" ? 10 : 20, current: 2, method, source: "rule"}), set: null}).rows.filter(r => /^[AB]\d$/.test(r.id));
    assert.deepEqual(rows.map(r => [r.id, r.internal, r.thickness, r.maxRise]).sort(), [["A0", false, .035, 10], ["A1", true, .035, 10], ["A2", false, .07, 10], ["B0", false, .035, 20], ["B1", true, .035, 20], ["B2", false, .07, 20]]);
    for (const r of rows) {
      const L = L4.layers.get(r.layer), o = {width: r.width, thickness: L.t, internal: L.internal, board: L4.board, plane: L.plane, k: .2, method: r.method};
      assert.ok(Object.is(r.allowed, C.conductor({...o, rise: r.maxRise}).current) && Object.is(r.rise, C.conductor({...o, current: r.current}).rise), method + " " + r.id + " is bit-identical to a direct solve");
    }
    checked += rows.length;
  }
  log("Conductor memo: " + (ck.rows.length + checked) + " rows bit-identical to direct solves");
}
// Equal physical cross-sections, one in mil² and one in mm², plus the internal/external ratio.
{
  const ext = (aMil2, dT) => .048 * Math.pow(dT, .44) * Math.pow(aMil2, .725);
  for (const [aMil2, dT] of [[120, 10], [480, 25]]) {
    near(C.ipc2221.current(aMil2, dT, false), ext(aMil2, dT), 1e-12, "mil² " + aMil2);
    near(P.ipc2221(aMil2 * MIL * MIL, dT), ext(aMil2, dT), 1e-12, "equal independently calculated physical cross-sections must yield equal current");
    near(C.ipc2221.current(aMil2, dT, true) / C.ipc2221.current(aMil2, dT, false), .5, 1e-12, "internal/external " + aMil2);
  }
  log("IPC-2221 current: 120 and 480 mil² match their mm² sections; internal/external is 1/2");
}
log("ipc2152: ok");
