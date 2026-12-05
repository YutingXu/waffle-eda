"use strict";
// Differential-pair pad entry: routing into fine-pitch pads finishes with a short uncoupled
// breakout from the coupled gap to each pad (neck-down to the rule minimum when needed),
// within the max uncoupled length, instead of stopping "Blocked".
const assert = require("node:assert/strict");
const {segSeg} = require("../support/segment-distance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/diffpair.js");
const DP = globalThis.WaffleDiffPair;
const cases = [];
const test = (name, run) => cases.push({name, run});

// Edge gap from a track piece to a rectangular pad (axis aligned), sampled along the piece.
function trackToPad(pts, w, pad) {
  let m = Infinity;
  for (let i = 1; i < pts.length; i++) for (let k = 0; k <= 40; k++) {
    const t = k / 40, p = [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
    const dx = Math.max(0, Math.abs(p[0] - pad.x) - pad.w / 2), dy = Math.max(0, Math.abs(p[1] - pad.y) - pad.h / 2);
    m = Math.min(m, Math.hypot(dx, dy) - w / 2);
  }
  return m;
}
const len = pts => pts.reduce((s, p, i) => i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0, 0);

// A 0.5 mm-pitch QFN edge (0.8 x 0.28 mm pads at x = 20) with USB_P/USB_N on adjacent pins and
// other nets on both sides; the pair starts at two round pads 20 mm to the left.
const PITCH = .5;
function qfn() {
  const items = [
    {id:"sp", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
    {id:"sn", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"}];
  ["G1", "G2", "G3", "USB_P", "USB_N", "G4", "G5", "G6"].forEach((net, k) =>
    items.push({id:"q" + k, kind:"pad", x:20, y:-1.5 + k * PITCH, w:.8, h:.28, shape:"rect", layer:"Top", net}));
  return {kind:"pcb", items, outline:[[-3, -8], [26, -8], [26, 11], [-3, 11]]};
}
// 0.35 mm traces with a 0.15 mm gap cannot run coupled between the QFN's neighbouring pads.
const RULE = {net:"USB_P", layer:"Top", start:[0, -.5], width:.35, gap:.15, minWidth:.2, minGap:.15, rules:{clearance:.2}, autoShrink:false};

test("fine-pitch QFN pair: finishes with an uncoupled pad entry instead of Blocked", () => {
  const board = qfn(), s = DP.begin(board, new Map(), {...RULE, maxUncoupled:2});
  const r = s.move([20, 0]);
  assert.notEqual(r.status, "blocked");
  assert.equal(r.status, "ok");
  assert.ok(r.reached, "the pair reaches the pads");
  assert.ok(r.entry, "a pad entry section is reported");
  assert.ok(r.entry.length > 0 && r.entry.length <= 2 + 1e-9, "within the max uncoupled length: " + r.entry.length);
  assert.ok(r.uncoupledOk, "total uncoupled within the rule");
  assert.ok(r.notes.some(n => /^Pad entry \d+\.\d{3} mm uncoupled/.test(n)), r.notes.join(" | "));
  assert.ok(r.entry.width < .35 - 1e-9 && r.entry.width >= .2 - 1e-9, "necks down to fit between the pads: " + r.entry.width);
  // Both traces end on their pad centres.
  const P = r.preview.filter(p => p.net === "USB_P"), N = r.preview.filter(p => p.net === "USB_N");
  const end = list => list.at(-1).points.at(-1);
  assert.ok(Math.hypot(end(P)[0] - 20, end(P)[1]) < 1e-9 && Math.hypot(end(N)[0] - 20, end(N)[1] - .5) < 1e-9);
  // Clearance: every trace piece keeps 0.2 mm from the other nets' pads, P keeps the gap rule from N's copper.
  for (const piece of r.preview) for (const pad of board.items.filter(i => i.kind === "pad" && i.shape === "rect" && i.net !== piece.net))
    assert.ok(trackToPad(piece.points, piece.width, pad) >= .2 - 1e-6, piece.net + " to " + pad.net + ": " + trackToPad(piece.points, piece.width, pad));
  let pn = Infinity;
  for (const a of P) for (const b of N) for (let i = 1; i < a.points.length; i++) for (let j = 1; j < b.points.length; j++)
    pn = Math.min(pn, segSeg(a.points[i - 1], a.points[i], b.points[j - 1], b.points[j]) - a.width / 2 - b.width / 2);
  assert.ok(pn >= .15 - 1e-6, "pair gap " + pn);
  // The coupled section stops outside the pad row (its end is the pad entry start).
  const c = r.centre[0].at(-1);
  assert.ok(c[0] < 20 - .4 - 1e-9, "coupled end outside the pads: " + c[0]);
  // Reported entry length is the length of each end fan.
  assert.ok(Math.abs(r.entry.P - r.entry.N) < 1e-6);
  // Clicking finishes the route; the commit has neck-down pieces for both nets.
  assert.ok(s.click().done);
  const plan = s.commit();
  assert.ok(plan.add.length >= 4, "full-width and neck-down pieces per net");
  assert.deepEqual([...new Set(plan.add.map(t => t.width))].sort(), [.2, .35]);
  assert.ok(plan.pairOk);
  assert.ok(Math.abs(len(P.flatMap((p, i) => i ? p.points.slice(1) : p.points)) - r.lengthP) < 1e-6);
});

test("pad entry respects the max uncoupled length", () => {
  const s = DP.begin(qfn(), new Map(), {...RULE, maxUncoupled:.2});
  const r = s.move([20, 0]);
  assert.ok(!r.entry || r.entry.length <= .2 + 1e-9);
  assert.ok(!r.reached, "no pad entry fits within 0.2 mm, so the route does not finish there");
});

test("pads the coupled pair fits between need no pad entry", () => {
  const s = DP.begin(qfn(), new Map(), {...RULE, width:.2, gap:.2, minWidth:.2, minGap:.2});
  const r = s.move([20, 0]);
  assert.equal(r.status, "ok"); assert.ok(r.reached); assert.equal(r.entry, null);
});

test("a pair that arrives crossed says so", () => {
  const board = qfn();
  for (const i of board.items) if (i.id === "q3") i.net = "USB_N"; else if (i.id === "q4") i.net = "USB_P";
  const s = DP.begin(board, new Map(), {...RULE, width:.2, gap:.2, minWidth:.2, minGap:.2});
  const r = s.move([20, .5]);
  assert.ok(r.notes.some(n => /arrive crossed/.test(n)), r.notes.join(" | "));
});

test("pad entry triggers when centreline reaches eb.c0 but end fans clip an adjacent pad", () => {
  // Start pads 1 mm apart; end pads 1 mm apart so eb.c0 sits at x=19.75 where the coupled
  // centreline reaches cleanly, while an adjacent pad beside ep's end fan clips a full-width
  // (0.35 mm) fan but clears a necked-down (0.20 mm) fan.
  const board = {kind:"pcb", items:[
    {id:"sp", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
    {id:"sn", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"},
    {id:"ep", kind:"pad", x:20, y:-.5, w:.4, h:.24, shape:"rect", layer:"Top", net:"USB_P"},
    {id:"en", kind:"pad", x:20, y:.5, w:.4, h:.24, shape:"rect", layer:"Top", net:"USB_N"},
    // Placed right above ep's fan: bottom edge at y=-0.84, x in [19.8, 20.2].
    // Distance from ep (y=-0.5) to y=-0.84 is 0.34 mm:
    //   at width=0.35 (hw=0.175): gap = 0.165 < 0.20 (clips full-width fan)
    //   at width=0.20 (hw=0.10):  gap = 0.240 >= 0.20 (clears necked-down fan)
    // Meanwhile coupled centreline at eb.c0=(19.75, 0) has hw=0.425 => top edge y=-0.425, distance to y=-0.84 is 0.415 >= 0.20!
    {id:"blk", kind:"pad", x:20, y:-.96, w:.4, h:.24, shape:"rect", layer:"Top", net:"GND"}
  ], outline:[[-3, -8], [26, -8], [26, 11], [-3, 11]]};
  const s = DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], width:.35, gap:.15, minWidth:.2, minGap:.15, rules:{clearance:.2}, autoShrink:false, maxUncoupled:3});
  const r = s.move([20, -.5]);
  assert.equal(r.status, "ok", JSON.stringify(r.notes));
  assert.ok(r.reached, "reaches pads via necked-down pad entry");
  assert.ok(r.entry && r.entry.width < .35 - 1e-9, "necked down end fan: " + JSON.stringify(r.entry));
  const blk = board.items.find(i => i.id === "blk");
  for (const piece of r.preview) assert.ok(trackToPad(piece.points, piece.width, blk) >= .2 - 1e-6, "clears adjacent pad");
});

test("pad entry accounts for start-breakout uncoupled length against maxUncoupled", () => {
  // Start pads at y=±1.0 (large start breakout ~1.06 mm uncoupled each side); with maxUncoupled=1.5
  // only ~0.44 mm remains for the QFN pad entry, which needs > 0.7 mm — so padEntry must not exceed the total cap.
  const board = qfn();
  board.items[0].y = -1.0; board.items[1].y = 1.0;
  const s = DP.begin(board, new Map(), {...RULE, start:[0, -1.0], maxUncoupled:1.5});
  const r = s.move([20, 0]);
  assert.ok(!r.entry || r.uncoupledOk, "pad entry must respect remaining maxUncoupled budget: uncoupled=" + r.uncoupled);
  assert.ok(!r.reached, "exceeding total maxUncoupled refuses pad entry");
});

test("rounded fan fillets are vetoed when they would clip an adjacent pad", () => {
  const board = qfn();
  const s = DP.begin(board, new Map(), {...RULE, maxUncoupled:2, transition:"rounded"});
  const r = s.move([20, 0]);
  assert.equal(r.status, "ok", JSON.stringify(r.notes));
  assert.ok(r.reached);
  for (const piece of r.preview) for (const pad of board.items.filter(i => i.kind === "pad" && i.shape === "rect" && i.net !== piece.net))
    assert.ok(trackToPad(piece.points, piece.width, pad) >= .2 - 1e-6, "rounded fan clears " + pad.net);
});

test("computeHead preserves auto-shrink zones on padEntry reuse and restores W.scene shoves on padEntry failure", () => {
  // 1. Auto-shrink zones preserved when padEntry reuses existingR at eb.c0:
  // A constriction slot at x=8 forces auto-shrink (width 0.35/gap 0.15 -> shrunk through slot, back to full width),
  // while the end pads at x=20 have an adjacent pad blk that blocks a full-width 0.35 fan but clears a 0.20 fan at eb.c0.
  const boardReuse = {kind:"pcb", items:[
    {id:"sp", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
    {id:"sn", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"},
    {id:"w1", kind:"track", points:[[8, -8], [8, -.72]], width:.25, layer:"Top", net:"GND"},
    {id:"w2", kind:"track", points:[[8, .72], [8, 11]], width:.25, layer:"Top", net:"GND"},
    {id:"ep", kind:"pad", x:20, y:-.5, w:.4, h:.24, shape:"rect", layer:"Top", net:"USB_P"},
    {id:"en", kind:"pad", x:20, y:.5, w:.4, h:.24, shape:"rect", layer:"Top", net:"USB_N"},
    {id:"blk", kind:"pad", x:20, y:-.96, w:.4, h:.24, shape:"rect", layer:"Top", net:"GND"}
  ], outline:[[-3, -8], [26, -8], [26, 11], [-3, 11]]};
  const s1 = DP.begin(boardReuse, new Map(), {
    net:"USB_P", layer:"Top", start:[0, -.5], width:.35, gap:.15, minWidth:.2, minGap:.15,
    rules:{clearance:.2}, autoShrink:true, maxUncoupled:3
  });
  const r1 = s1.move([20, -.5]);
  assert.equal(r1.status, "ok", JSON.stringify(r1.notes));
  assert.ok(r1.reached, "reaches end pads");
  assert.ok(r1.entry && r1.entry.width < .35 - 1e-9, "pad entry necked down end fan: " + JSON.stringify(r1.entry));
  assert.ok(r1.shrink.active && r1.shrink.zones >= 1, "auto-shrink zones preserved when padEntry reuses existingR: " + JSON.stringify(r1.shrink));
  const blk = boardReuse.items.find(i => i.id === "blk");
  for (const piece of r1.preview) assert.ok(trackToPad(piece.points, piece.width, blk) >= .2 - 1e-6, "end fan clears blk");

  // 2. W.scene shoves preserved when padEntry calls restoreScene() and returns null:
  // A constriction slot at x=8 blocks full-size c, so shrinkRoute passes the slot, shoves movable via `mov`
  // at x=14 in push mode, and reaches eb.c0. In corner:"any", `wall` blocks the fan at b0 while a farther-back
  // straight fan clears it, so padEntry calls restoreScene() and retries full-size centreRoute(c, a, qa), which
  // is blocked by the slot and returns null. computeHead must restore `mov`'s shove in W.scene.
  const boardFail = {kind:"pcb", items:[
    {id:"sp", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
    {id:"sn", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"},
    {id:"w1", kind:"track", points:[[8, -8], [8, -.72]], width:.25, layer:"Top", net:"GND"},
    {id:"w2", kind:"track", points:[[8, .72], [8, 11]], width:.25, layer:"Top", net:"GND"},
    {id:"mov", kind:"via", x:14, y:.1, diameter:.6, drill:.3, layer:"Multi", net:"VCC"},
    {id:"ep", kind:"pad", x:20, y:-1.2, w:.4, h:.4, shape:"round", layer:"Top", net:"USB_P"},
    {id:"en", kind:"pad", x:20, y:1.2, w:.4, h:.4, shape:"round", layer:"Top", net:"USB_N"},
    {id:"wall", kind:"pad", x:19.5, y:-.6, w:.1, h:.1, shape:"round", layer:"Top", net:"GND"}
  ], outline:[[-3, -8], [26, -8], [26, 11], [-3, 11]]};
  const s2 = DP.begin(boardFail, new Map(), {
    net:"USB_P", layer:"Top", start:[0, -.5], mode:"push", corner:"any", width:.35, gap:.15, minWidth:.2, minGap:.15,
    rules:{clearance:.2}, autoShrink:true, maxUncoupled:3.5
  });
  let sceneResets = 0;
  const origReset = s2.world.scene.reset;
  s2.world.scene.reset = () => { sceneResets++; return origReset(); };
  let r2;
  try { r2 = s2.move([20, -1.2]); } finally { s2.world.scene.reset = origReset; }
  assert.ok(!r2.entry, "padEntry fails because full-size route cannot cross the x=8 slot");
  assert.ok(sceneResets >= 5, "padEntry actually executed restoreScene() before failing: " + sceneResets);
  assert.ok(r2.pushed.some(p => p.id === "mov"), "W.scene shove of mov is restored when padEntry fails");
  assert.ok(s2.world.scene.mods.size > 0, "W.scene.mods preserved after padEntry returns null");
});

test("padEntry honors real diffPairsRouting neckLength and impedance profile neck budget", () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const m of ["rules", "impedance", "stackup", "rigid-flex"]) require(appFile(m + ".js"));
  const A = globalThis.Waffle, R = globalThis.WaffleRules, S = globalThis.WaffleStackup, RT = globalThis.WaffleRouter;
  const makeBoard = (dpExtra, profileNeck) => {
    const b = A.sheet("pcb", "QFN");
    const st = S.preset(4); delete st.derived;
    b.outline = [[-3, -8], [26, -8], [26, 11], [-3, 11]];
    b.items = qfn().items;
    b.diffPairs = [{name:"USB", positive:"USB_P", negative:"USB_N"}];
    b.stackup = {...st, impedanceProfiles:[
      {id:"d90", name:"USB 90", type:"diff", target:90, tolerance:10, window:5, policy:"fab",
        ...(profileNeck != null ? {neck:{maxLength:profileNeck}} : {}),
        layers:{Top:{enabled:true, width:.35, gap:.15}}}
    ]};
    const set = R.create();
    const clr = set.list.find(r => r.type === "clearance"); if (clr) clr.gap = .2;
    const wd = set.list.find(r => r.type === "width"); if (wd) { wd.min = .15; wd.preferred = .35; wd.max = .5; }
    const dp = set.list.find(r => r.type === "diffPairsRouting");
    Object.assign(dp, {widthMin:.2, widthPreferred:.35, widthMax:.5, gapMin:.15, gapPreferred:.15, gapMax:.3, maxUncoupled:3, ...dpExtra});
    b.rules = R.normalize(set);
    RT.invalidate(b);
    return b;
  };
  // 1. Explicit diffPairsRouting neckLength caps neck-down pad entry length.
  const bShort = makeBoard({neckLength:.4}, null);
  const rShort = DP.begin(bShort, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], autoShrink:false}).move([20, 0]);
  assert.ok(!rShort.reached && !rShort.entry, "tight diffPairsRouting neckLength=0.4 blocks 0.9+ mm neck-down pad entry");

  const bLong = makeBoard({neckLength:2.0}, null);
  const rLong = DP.begin(bLong, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], autoShrink:false}).move([20, 0]);
  assert.equal(rLong.status, "ok", JSON.stringify(rLong.notes));
  assert.ok(rLong.reached && rLong.entry && rLong.entry.width < .35 - 1e-9, "diffPairsRouting neckLength=2.0 allows neck-down pad entry");

  // 2. Impedance profile neck.maxLength caps neck-down pad entry when rule has no explicit neckLength.
  const bProfShort = makeBoard({impedanceProfile:"d90"}, .4);
  const rProfShort = DP.begin(bProfShort, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], autoShrink:false}).move([20, 0]);
  assert.ok(!rProfShort.reached && !rProfShort.entry, "impedance profile neck.maxLength=0.4 blocks neck-down pad entry");

  const bProfLong = makeBoard({impedanceProfile:"d90"}, 2.0);
  const rProfLong = DP.begin(bProfLong, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], autoShrink:false}).move([20, 0]);
  assert.equal(rProfLong.status, "ok", JSON.stringify(rProfLong.notes));
  assert.ok(rProfLong.reached && rProfLong.entry && rProfLong.entry.width < .35 - 1e-9, "impedance profile neck.maxLength=2.0 allows neck-down pad entry");

  // 3. Impedance profile neck.maxLength=0 forbids neck-down (must not degenerate to Infinity).
  const bZero = makeBoard({impedanceProfile:"d90"}, 0);
  const rZero = DP.begin(bZero, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], autoShrink:false}).move([20, 0]);
  assert.ok(!rZero.reached && !rZero.entry, "impedance profile neck.maxLength=0 forbids neck-down pad entry");
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.message)); }
}
if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " dp-entry test(s) failed"); }
console.log("dp-entry: " + cases.length + " tests passed");
