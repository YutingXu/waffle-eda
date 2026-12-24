"use strict";
// A board whose stored copper an edit takes over the vertex cap of a followed drag and back
// (polygon-pour.js DRAG_DRAW_MAX), and what its tile sessions must do there. Run through both refill
// paths: the live worker (tests/workers/live-pour-worker.cjs) and the page (tests/pcb/live-pours.cjs).
const assert = require("node:assert/strict");
const CAP = 200000, ROW = 40, GRID = 2296;
const rect = (x, y, X, Y) => [[x,y],[X,y],[X,Y],[x,Y]];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const viaAt = (id, k) => ({id, kind:"via", layer:"Multi", net:"SIG", x:4 + k % ROW * 2, y:4 + Math.floor(k / ROW) * 2, diameter:1.1, drill:.4});

// 2,296 vias of 87 vertices each in a finely drawn pour: a few vias below the cap.
function board(doc) {
  const height = Math.ceil(GRID / ROW) * 2 + 8;
  doc.outline = rect(0, 0, 90, height);
  for (let k = 0; k < GRID; k++) doc.items.push(viaAt("grid" + k, k));
  doc.items.push({...WafflePolygonPour.make(rect(1, 1, 89, height - 1), {net:"GND", layer:"Top", arcApproximation:.0002, removeDeadCopper:false}), id:"plane"});
}
function vertices(doc) {
  const P = WafflePolygonPour;
  return WaffleCopper.regions(doc).reduce((n, r) => n + P.rings(r).reduce((m, ring) => m + ring.length / 2, 0), 0);
}
// host: doc(), edit(fn). settled(): no refill or tile pass under way. defs, options: of a full repour.
// With a stand-in tile worker: holdTiles() holds its replies until the function it returns is called;
// tileWorkers(): how many run; staged(): tile previews staged so far.
async function run({host, settled, defs, options, holdTiles = null, tileWorkers = null, staged = null}) {
  const P = WafflePolygonPour, T = P.tiles, doc = () => host.doc(), copper = () => WaffleCopper.regions(doc());
  const patched = () => P.displayPours(doc()) !== copper();
  const until = async (test, label) => { for (let k = 0; k < 6000 && !test(); k++) await wait(2); assert.ok(test(), label); };
  const strip = regions => JSON.stringify(regions.map(({layer, net, polygon, count, data, arcs, links}) => ({layer, net, polygon, count, data, arcs, links})));
  const exact = label => assert.equal(strip(copper()), strip(P.repourAll(JSON.parse(JSON.stringify(doc())), defs, {...options, reuse:false}).regions), label);
  // One edit through its refill. Returns whether a patch was shown on the way.
  async function edit(fn, label) {
    const before = copper();
    let shown = false;
    host.edit(() => fn(doc()));
    await until(() => { shown ||= patched(); return copper() !== before && settled(); }, label + ": refilled");
    assert.ok(!patched(), label + ": the stored copper alone once it is exact");
    exact(label + ": exact copper");
    return shown;
  }
  const nudge = dx => d => { d.items.find(i => i.id === "grid50").x += dx; };
  const extra = ["x0","x1","x2","x3","x4","x5"], add = d => extra.forEach((id, k) => d.items.push(viaAt(id, GRID + k)));
  const drop = d => { d.items = d.items.filter(i => !extra.includes(i.id)); };

  T.setPref("live");
  await edit(nudge(.05), "a first edit");
  assert.ok(vertices(doc()) <= CAP, "the board starts under the cap: " + vertices(doc()));
  await until(() => T.state && settled(), "sessions are kept under the cap");
  assert.ok(await edit(nudge(.05), "an edit under the cap"), "an edit under the cap shows its patch before the refill lands");
  await until(() => T.state && settled(), "the sessions stay");

  if (holdTiles) {
    // The refill that crosses the cap lands while a tile pass is still out.
    const release = holdTiles();
    host.edit(() => add(doc()));
    await until(() => vertices(doc()) > CAP, "the copper crosses the cap");
    assert.ok(T.busy, "with a tile pass in flight");
    release();
  } else await edit(add, "over the cap");
  await until(settled, "the crossing settles");
  assert.ok(vertices(doc()) > CAP, "the board is over the cap: " + vertices(doc()));
  assert.ok(T.state === null, "crossing the cap lets the sessions go");
  assert.equal(T.patches.size, 0, "and leaves no patch");
  if (tileWorkers) assert.equal(tileWorkers(), 0, "nor a tile worker");
  exact("over the cap: exact copper");

  const before = staged?.();
  assert.equal(await edit(nudge(.05), "an edit over the cap"), false, "no patch is shown over the cap");
  assert.equal(staged?.(), before, "and none takes a turn of the edit");
  await wait(200);
  assert.ok(T.state === null, "and no session is built");
  await T.rebuild();
  assert.ok(T.state === null, "not even when one is asked for");
  if (tileWorkers) assert.equal(tileWorkers(), 0, "no tile worker starts");

  T.setPref("always");
  await edit(nudge(-.05), "an edit with always");
  await until(() => T.state && settled(), "always keeps sessions over the cap");
  assert.ok(await edit(nudge(.05), "the next one"), "and shows their patch");
  T.setPref("drop");
  assert.equal(await edit(nudge(.05), "drop, over the cap"), false, "drop shows no patch over the cap");
  assert.ok(T.state === null, "and keeps no session there");
  T.setPref("live");

  assert.equal(await edit(drop, "back under the cap"), false, "the edit that crosses back has no session to show");
  assert.ok(vertices(doc()) <= CAP, "the board is under the cap again");
  await edit(nudge(.05), "the edit after it");
  await until(() => T.state && settled(), "sessions are built again under the cap");
  assert.ok(await edit(nudge(.05), "an edit under it"), "and show their patch");
  assert.ok(T.dragVisible(doc()), "and the pours follow a drag");

  T.setPref("drop");
  assert.ok(await edit(nudge(.05), "drop, under the cap"), "drop still shows the patch of an edit under the cap");
  await until(() => T.state && settled(), "and keeps the sessions");
  assert.equal(T.dragVisible(doc()), false, "but hides the pours during a drag");
  T.setPref("live");

  if (holdTiles && tileWorkers) {
    // (assert.ok, not equal, wherever a session may be there: a failure would print the whole of it.)
    const gone = async label => {
      await until(settled, label + ": settles");
      await wait(50);
      assert.ok(vertices(doc()) > CAP, label + ": the board is over the cap");
      assert.ok(T.state === null, label + ": no session is left");
      assert.equal(T.patches.size, 0, label + ": nor a patch");
      assert.equal(tileWorkers(), 0, label + ": nor a tile worker");
      assert.equal(T.waiting, 0, label + ": and nothing waits for a reply that cannot come");
      exact(label + ": exact copper");
    };
    const under = async label => {
      await edit(drop, label + ": back under the cap");
      await edit(nudge(.05), label + ": an edit under it");
      await until(() => T.state && settled(), label + ": sessions under the cap");
    };
    // A second edit while a pass is out, so the pass ends with another asked for; its refill crosses the cap.
    {
      const label = "an edit behind a pass in flight", release = holdTiles();
      host.edit(() => nudge(.05)(doc()));
      await until(() => T.pending, label + ": the pass is out");
      host.edit(() => add(doc()));
      await until(() => vertices(doc()) > CAP, label + ": the copper crosses the cap");
      await wait(30);
      release();
      await gone(label);
    }
    await under("after it");
    // The refill that crosses the cap lands while the sessions are being built: the build waits for its worker.
    {
      const label = "a crossing during a build";
      T.enable(false);T.enable(true);
      const release = holdTiles();
      T.rebuild();
      await until(() => T.waiting > 0, label + ": the build waits for its worker");
      host.edit(() => add(doc()));
      await until(() => vertices(doc()) > CAP, label + ": the copper crosses the cap");
      await wait(30);
      release();
      await gone(label);
    }
    await under("at the end");
  }
}
module.exports = {board, run};
