"use strict";
// Schematic | Board split with Follow (split-follow.js): counterpart resolution, follow target,
// in-view test & camera clamp, eased glide (full/reduced/off), end-to-end two-pane host, and multichannel/hierarchy.
const assert = require("node:assert/strict"), {loadApp, clone, partByRef: part, withGlobals, boardOf, sheetOf, defsOf} = require("../support/project-test.cjs");
loadApp("model", "parts", "import-link", "connectivity", "hierarchy", "counterparts", "nav-common", "crossprobe", "editor-motion", "split-follow");
const A = Waffle, C = WaffleNavCommon, X = WaffleCounterparts, F = WaffleSplitFollow, M = WaffleMotion;
const project = WaffleParts.example(), defs = defsOf(project), sch = sheetOf(project), pcb = boardOf(project);
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));

// 1. Counterpart resolution & board.sync.scope
assert.deepEqual([F.counterpartFor(project, defs, sch.id, []), F.counterpartFor(project, defs, pcb.id, []), F.counterpartFor({documents: [sch]}, defs, sch.id, [])],
  [pcb.id, sch.id, null]);
{
  const p = clone(project), s1 = sheetOf(p), b = boardOf(p), r1 = part(s1, "R1"); s1.items = s1.items.filter(i => i !== r1);
  p.documents.splice(1, 0, {...clone(s1), id: "sheet-2", name: "Power", items: [r1]}); p.documents.push({...clone(b), id: "board-2", name: "Spare board", items: [], outline: []});
  const d2 = defsOf(p), vin = b.items.find(i => i.kind === "track" && i.net === "VIN");
  assert.deepEqual([F.counterpartFor(p, d2, b.id, [part(b, "R1").id]), F.counterpartFor(p, d2, b.id, [part(b, "U1").id]), F.counterpartFor(p, d2, b.id, []),
    F.counterpartFor(p, d2, b.id, [vin.id]), F.counterpartFor(p, d2, s1.id, []), F.counterpartFor(p, d2, "sheet-2", [r1.id])], ["sheet-2", s1.id, s1.id, s1.id, b.id, b.id]);
  p.documents.find(d => d.id === "board-2").sync = {scope: ["sheet-2"]};
  assert.deepEqual([F.counterpartFor(p, d2, "sheet-2", []), F.counterpartFor(p, d2, "board-2", []), F.counterpartFor(p, d2, s1.id, [])], ["board-2", "sheet-2", b.id]);
}

// 2. Follow target, in-view test & camera clamp
const u1s = part(sch, "U1"), u1b = part(pcb, "U1");
{
  const t = F.followTarget(project, defs, sch.id, [u1s.id], {toId: pcb.id}), ib = C.itemBox(pcb, defs, u1b); assert.deepEqual([t.docId, t.ids, t.label], [pcb.id, [u1b.id], "U1"]);
  assert.ok(t.box[0] <= ib[0] && t.box[1] <= ib[1] && t.box[2] >= ib[2] && t.box[3] >= ib[3]); for (const pin of A.pins(u1b, defs.get(u1b.def), "pcb")) assert.ok(C.inside(pin.at, t.box));
  const back = F.followTarget(project, defs, pcb.id, [u1b.id], {toId: sch.id}); assert.deepEqual([back.docId, back.ids], [sch.id, [u1s.id]]);
  const pin = A.pins(u1s, defs.get(u1s.def), "schematic").find(p => !p.hidden), tp = F.followTarget(project, defs, sch.id, [u1s.id], {toId: pcb.id, point: pin.at});
  assert.deepEqual([tp.kind, tp.label], ["pin", "U1-" + pin.number]); assert.ok(tp.box[2] - tp.box[0] < ib[2] - ib[0] + 8);
  const vin = pcb.items.find(i => i.kind === "track" && i.net === "VIN"), tn = F.followTarget(project, defs, pcb.id, [vin.id], {toId: sch.id});
  const th = F.followTarget(project, defs, pcb.id, [], {toId: sch.id, highlight: "VIN"});
  assert.ok(tn.docId === sch.id && tn.kind === "net" && tn.ids.length > 0 && tn.box && th.label === "net VIN" && th.box && F.followTarget(project, defs, pcb.id, [], {toId: sch.id}) === null);
  const tm = F.followTarget(project, defs, sch.id, [part(sch, "R1").id, part(sch, "C1").id], {toId: pcb.id}); assert.deepEqual([tm.ids.length, tm.label], [2, "2 parts"]);
  assert.ok(C.inside(C.itemBox(pcb, defs, part(pcb, "R1")).slice(0, 2), tm.box) && C.inside(C.itemBox(pcb, defs, part(pcb, "C1")).slice(2), tm.box));
}
{
  const W = 800, H = 600, box = [10, 10, 14, 13], fit = F.cameraFor(box, W, H, {cx: 0, cy: 0, scale: 4, referenceScale: 4, flipped: true}, "pcb");
  assert.ok(fit.flipped && Math.min(W, H) / fit.scale >= F.MIN_SPAN.pcb - 1e-9 && near(fit.cx, 12) && near(fit.cy, 11.5));
  assert.ok(400 * F.cameraFor([0, 0, 400, 300], W, H, {cx: 0, cy: 0, scale: 1, referenceScale: 1}, "pcb").scale <= W * .7 + 1e-6);
  assert.deepEqual([F.inView(box, fit, W, H, "pcb"), F.inView(box, {cx: 100, cy: 100, scale: 10}, W, H, "pcb"),
    F.inView([79, 10, 83, 13], {cx: 12, cy: 11.5, scale: 10}, W, H, "pcb"), F.inView(box, {cx: 12, cy: 11.5, scale: .5}, W, H, "pcb"),
    F.inView([12, 11.4, 12.2, 11.6], {cx: 12, cy: 11.5, scale: Math.min(W, H) / F.MIN_SPAN.pcb}, W, H, "pcb")], [true, false, false, false, true]);
  // Of several objects the user went to, the smallest is to be large enough: the box round all of them tells nothing of that.
  const board = {cx: 40, cy: 30, scale: 8}, two = [38, 28, 42, 32];
  assert.deepEqual([F.inView([20, 20, 60, 40], board, W, H, "pcb", 40), F.inView([30, 24, 50, 36], board, W, H, "pcb", 40, 1), F.inView(two, F.cameraFor(two, W, H, board, "pcb"), W, H, "pcb", 40, .1)], [true, false, true]);
  assert.ok(Math.min(W, H) / F.cameraFor([0, 0, 2, 2], W, H, {cx: 0, cy: 0, scale: 1}, "schematic").scale >= F.MIN_SPAN.schematic - 1e-9);
}

// 3. Glide (full, reduced, off, system setting, interruption) & two-pane end to end
let frames = []; globalThis.requestAnimationFrame = f => (frames.push(f), frames.length);
const pump = (ms = 1000, step = 16) => { let t = 0; for (let i = 0; i < 500 && frames.length; i++) { const q = frames; frames = []; t += step; for (const f of q) f(t); if (t > ms) break; } };
function fakePane(cam, {w = 800, h = 600} = {}) {
  const log = {restores: 0, moving: 0, settle: 0, focus: 0, cams: []}; let c = {...cam};
  return {log, active: false, docId: null, canvas: {clientWidth: w, clientHeight: h, focus() { log.focus++; }, getBoundingClientRect: () => ({left: 0, top: 0}), parentElement: null},
    view: {camera: () => ({...c}), restoreCamera(n) { c = {...n}; log.restores++; log.cams.push({...n}); }, moving() { log.moving++; }, settle() { log.settle++; },
      worldToScreen: ([x, y]) => [(x - c.cx) * c.scale + w / 2, (y - c.cy) * c.scale + h / 2]}};
}
{
  const box = C.itemBox(pcb, defs, u1b), start = {cx: -200, cy: -200, scale: 2, referenceScale: 2}; let paints = 0;
  const p = fakePane(start); assert.deepEqual([F.glide(p, box, {kind: "pcb", level: "full", repaint: () => paints++}), p.log.restores], ["moved", 0]);
  pump(); const want = F.cameraFor(box, 800, 600, start, "pcb"), got = p.view.camera();
  assert.ok(p.log.restores >= 5 && near(got.cx, want.cx) && near(got.cy, want.cy) && near(got.scale, want.scale) && p.log.moving > 0 && p.log.settle >= 1 && paints === p.log.restores);
  const d = p.log.cams.map(c => Math.hypot(c.cx - want.cx, c.cy - want.cy));
  assert.ok(d.every((v, i) => !i || v <= d[i - 1] + 1e-9) && p.log.cams.every(c => c.scale > 0 && c.referenceScale === 2)); const q = fakePane(want), rp = fakePane(start);
  assert.deepEqual([F.glide(q, box, {kind: "pcb", level: "full"}), q.log.restores, frames.length, F.glide(q, box, {kind: "pcb", level: "reduced", force: true}),
    F.glide(rp, box, {kind: "pcb", level: "reduced"}), rp.log.restores, frames.length, F.glide(fakePane(start), box, {kind: "pcb", level: "off"}), frames.length],
    ["in-view", 0, 0, "jumped", "jumped", 1, 0, "jumped", 0]);
  assert.ok(near(rp.view.camera().scale, want.scale));
  withGlobals({document: {documentElement: {getAttribute: k => k === "data-motion" ? "reduce" : null}}}, () =>
    assert.deepEqual([M.level(), F.glide(fakePane(start), box, {kind: "pcb"}), frames.length], ["reduced", "jumped", 0]));
  const ip = fakePane(start); F.glide(ip, box, {kind: "pcb", level: "full"}); pump(48);
  const mid = ip.view.camera(), other = C.itemBox(pcb, defs, part(pcb, "J1")); F.glide(ip, other, {kind: "pcb", level: "full"}); pump();
  const w2 = F.cameraFor(other, 800, 600, mid, "pcb"); assert.ok(near(ip.view.camera().cx, w2.cx) && near(ip.view.camera().cy, w2.cy));
  // The same place asked for again at any moment of the flight: the view gets there, each who asked is told, and does not stop where the box first shows.
  for (let at = 1, flying = true, ends = 0; flying; at++) {
    const again = fakePane(start); let t = 0, done = 0; const step = () => { const q = frames; frames = []; t += 16; for (const f of q) f(t); };
    let first = 0; F.glide(again, box, {kind: "pcb", level: "full", near: true, done: () => first++}); for (let i = 0; i < at; i++) step();
    flying = F.gliding(again.view); F.glide(again, box, {kind: "pcb", level: "full", near: true, done: () => done++});
    while (frames.length) step(); const c = again.view.camera(), to = F.cameraFor(box, 800, 600, start, "pcb");
    assert.ok(near(c.cx, to.cx) && near(c.cy, to.cy) && near(c.scale, to.scale) && done === 1 && first === 1 && ++ends < 200, `asked again after ${at} frames`);
  }
}
{
  const actions = new Map(), listeners = new Map(), infos = [], shown = [], opened = []; let current = sch.id, selection = [], highlight = "", split = true;
  const active = Object.assign(fakePane({cx: 0, cy: 0, scale: 4, referenceScale: 4}), {active: true});
  const other = Object.assign(fakePane({cx: -300, cy: -300, scale: 1, referenceScale: 1}), {docId: pcb.id});
  F.attach({project: () => project, defs: () => defs, doc: () => project.documents.find(d => d.id === current), currentId: () => current,
    docById: id => project.documents.find(d => d.id === id), selection: () => [...selection], highlight: () => highlight, drag: () => null,
    panes: () => split ? [{...active, docId: current, active: true}, {...other, docId: other.docId, active: false}] : [{...active, docId: current, active: true}],
    showInOther: id => split ? (shown.push(id), other.docId = id, true) : false, openSplit: (o, id, f) => { opened.push([o, id, f]); split = true; other.docId = id; },
    hit: () => null, info: t => infos.push(t), act() {}, registerAction: (id, f) => actions.set(id, f), on: (t, f) => (listeners.get(t) || listeners.set(t, []).get(t)).push(f)});
  assert.ok(actions.has("split-counterpart") && actions.has("split-follow") && F.follow() && F.enabled()); selection = [u1s.id]; F._run(); pump();
  assert.ok(F.inView(C.itemBox(pcb, defs, u1b), other.view.camera(), 800, 600, "pcb") && !active.log.restores && !(active.log.focus + other.log.focus) && shown.every(id => id === pcb.id));
  const n = other.log.restores; F._run(); pump(); assert.equal(other.log.restores, n);
  selection = [part(sch, "R1").id]; other.view.restoreCamera(F.cameraFor(C.itemBox(pcb, defs, part(pcb, "R1")), 800, 600, other.view.camera(), "pcb"));
  const m = other.log.restores; F._run(); pump(); assert.equal(other.log.restores, m); F.setFollow(false, true); assert.equal(F.enabled(), false);
  selection = [part(sch, "J1").id]; other.view.restoreCamera({cx: -500, cy: -500, scale: 1, referenceScale: 1});
  const k = other.log.restores; F._run(); pump(); assert.equal(other.log.restores, k);
  F.setFollow(true, true); F._run(); pump(); assert.ok(F.inView(C.itemBox(pcb, defs, part(pcb, "J1")), other.view.camera(), 800, 600, "pcb"));
  selection = []; highlight = "VIN"; other.view.restoreCamera({cx: -500, cy: -500, scale: 1, referenceScale: 1});
  F._run(); pump(); assert.ok(F.inView(X.netObjects(pcb, defs, "VIN").box, other.view.camera(), 800, 600, "pcb")); highlight = ""; other.docId = sch.id; assert.equal(F.enabled(), false);
  F.setFollow(false, true); shown.length = 0; actions.get("split-counterpart")(); assert.deepEqual([shown[0], F.follow()], [pcb.id, true]);
  split = false; opened.length = 0; actions.get("split-counterpart")();
  assert.deepEqual([opened[0].slice(0, 2), opened[0][2].focus, infos.some(t => /Follow on/.test(t))], [["right", pcb.id], false, true]);
  current = pcb.id; split = true; other.docId = pcb.id; shown.length = 0; actions.get("split-counterpart")(); assert.equal(shown[0], sch.id);
}

// 4. Multichannel & hierarchical split-follow
{
  loadApp("sch-objects", "multichannel", "rooms", "rules", "board-edit");
  const S = WaffleSchObjects, MC = WaffleMultichannel, mc = WaffleParts.example(), [child, board] = mc.documents, top = A.sheet("schematic", "Top");
  mc.documents.unshift(top); top.items.push(S.make("sheetsymbol", [40, 0], {name: "Repeat(CH,1,4)", sheet: child.id}));
  const mcDefs = defsOf(mc); MC.applySync(mc, MC.syncPlan(mc, board.id, mcDefs)); MC.applyReplicate(mc, MC.replicatePlan(mc, board.id, mcDefs, {reference: "CH1"}), mcDefs);
  mc.documents.push({...clone(board), id: "spare-pcb", name: "Spare", items: [], rooms: []});
  const vinSch = F.followTarget(mc, mcDefs, board.id, [], {toId: child.id, highlight: "VIN_CH2"}), vinBrd = F.followTarget(mc, mcDefs, child.id, [], {toId: board.id, highlight: "VIN"});
  assert.ok(vinSch.docId === child.id && vinSch.net === "VIN_CH2" && vinSch.ids.some(id => child.items.find(i => i.id === id)?.text === "VIN"));
  assert.ok(vinBrd.docId === board.id && vinBrd.net === "VIN_CH1" && vinBrd.ids.length > 0);
  const trCh2 = board.items.find(i => i.kind === "track" && i.net === "VIN_CH2"), wVin = child.items.find(i => i.kind === "wire" && X.netOf(child, mcDefs, i) === "VIN");
  assert.deepEqual([F.counterpartFor(mc, mcDefs, board.id, [trCh2.id]), F.counterpartFor(mc, mcDefs, child.id, [wVin.id])], [child.id, board.id]);
  for (const it of [...child.items, ...board.items]) if (it.kind === "part") { delete it.link; delete it.sourceLink; } const r1Ch2 = part(board, "R1_CH2"), r1Sch = part(child, "R1");
  assert.deepEqual([F.counterpartFor(mc, mcDefs, board.id, [r1Ch2.id]), F.counterpartFor(mc, mcDefs, child.id, [r1Sch.id]), F.counterpartFor(mc, mcDefs, child.id, [])],
    [child.id, board.id, board.id]);
  mc.multichannel = {naming: "index"}; board.items.filter(i => i.kind === "part" && /^R1_CH\d$/.test(i.ref)).forEach((p, idx) => { p.ref = "R" + (idx + 1) + "01"; });
  assert.deepEqual([F.counterpartFor(mc, mcDefs, board.id, [part(board, "R201").id]), F.counterpartFor(mc, mcDefs, child.id, [r1Sch.id])], [child.id, board.id]);
  const flat = clone(project), fSch = sheetOf(flat), fPcb = boardOf(flat), fSpare = {...clone(fSch), id: "flat-spare", name: "Spare"};
  flat.documents.unshift(fSpare); for (const i of [...fSch.items, ...fPcb.items]) if (i.kind === "part") delete i.link;
  const fr1 = part(fPcb, "R1"); fr1.ref = "R1_CH1"; assert.equal(F.counterpartFor(flat, defsOf(flat), fPcb.id, [fr1.id]), fSpare.id);
  const hp = A.project("Hier follow", [clone(mc.library[0])]), [htop, hpcb] = hp.documents, hsub = A.sheet("schematic", "Sub"); hp.documents.splice(1, 0, hsub);
  const rDef = hp.library[0], hdefs = new Map([[rDef.id, rDef]]), rSub = {id: "hf-r1", kind: "part", def: rDef.id, ref: "R1", x: 0, y: 0}, rPin = A.pins(rSub, rDef, "schematic")[0];
  hsub.items.push(rSub, {id: "hf-sub-w", kind: "wire", points: [rPin.at, [rPin.at[0] + 10, rPin.at[1]]]},
    {...S.make("port", [rPin.at[0] + 10, rPin.at[1]], {text: "OUT_A", io: "output"}), id: "hf-sub-p"});
  const sym = {...S.make("sheetsymbol", [20, 0], {name: "U_Sub", sheet: hsub.id, entries: [{id: "e-out", name: "OUT_A", side: "left", offset: 5.08, io: "output"}]}), id: "hf-sym"};
  const ep = S.entryPoint(sym, sym.entries[0]);
  htop.items.push(sym, {id: "hf-top-w", kind: "wire", points: [ep, [ep[0] - 10, ep[1]]]}, {id: "hf-top-l", kind: "netlabel", text: "M1_OUT", x: ep[0] - 10, y: ep[1]});
  hpcb.items.push({id: "hf-pcb-t", kind: "track", net: "M1_OUT", layer: "Top", width: .2, points: [[0, 0], [5, 0]]}); hp.erc = {scope: "hierarchical"};
  assert.deepEqual([F.followTarget(hp, hdefs, hsub.id, [], {toId: hpcb.id, highlight: "OUT_A"}).net,
    F.followTarget(hp, hdefs, hpcb.id, [], {toId: hsub.id, highlight: "M1_OUT"}).ids.sort()], ["M1_OUT", ["hf-sub-p", "hf-sub-w"]]);
}
console.log("PASS split-follow");
