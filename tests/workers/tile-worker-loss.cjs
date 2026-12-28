"use strict";
// The worker that shows an edit's copper ahead of its refill (app/packages/pcb-pours/polygon-pour.js PourTiles) lost on
// each thing it is asked, before and after the work, silent, and blocked. What it held is gone with it, so the edit has
// no preview; its refill lands all the same, and the next edits have theirs from a new worker. After two losses in a row
// none is started until someone tries again. Nothing of it runs on this thread.
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "board-shape", "diagnostics", "idle", "power", "follow", "follow-host", "polygon-pour", "worker-pool", "live-pour-client"]) require(appFile(name + ".js"));
const limits = {}, threads = require("../support/worker-loss.cjs").install({limits, only: source => source.includes("const PourTiles=")}), {lose} = threads;
const P = WafflePolygonPour, T = P.tiles, A = Waffle, F = WaffleFaults, {warn} = console;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let told = 0;
F.on(({stopped}) => { if (stopped) told++; });
const op = name => m => m.op === name, answer = (data, m) => data.id === m.id && !data.partial;

require("../support/async-suite.cjs")(async () => {
  console.warn = (...said) => { assert.match(String(said[0]), /^A background worker was lost|^tile repour$/, said.map(String).join(" ")); };
  const project = A.project("Tiles", WaffleParts.catalogue), board = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d]));
  board.outline = rect(0, 0, 40, 25);
  board.rules = {format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: .2, trackWidth: .15, viaDrill: .3}, nets: {}};
  board.items = Array.from({length: 8}, (_, k) => ({id: "v" + k, kind: "via", x: 4 + k * 4, y: 10, net: k % 2 ? "SIG" : "GND", diameter: .6, drill: .3, layer: "Multi"}));
  board.items.push(P.make(rect(1, 1, 39, 24), {net: "GND", layer: "Top"}));
  P.apply(board, defs, {});
  const listeners = new Set(), change = (fn, detail) => { fn(); revision++; for (const f of listeners) f(detail); };
  let revision = 0, shown = 0;
  const H = {project: () => project, doc: () => board, defs: () => defs, revision: () => revision, info() {}, invalidate() {}, registerAction() {}, selection: () => [], drag: () => null,
    redraw() { if (T.patches.size) shown++; }, on(type, f) { if (type === "change") listeners.add(f); return () => listeners.delete(f); }, onEdit(f) { return this.on("change", f); }, edit: fn => change(fn), derive: fn => change(fn, {source: "pours"})};
  const until = async (done, label) => { for (const end = performance.now() + 30000; !done(); await wait(2)) assert.ok(performance.now() < end, label); };
  const copper = () => JSON.stringify(WaffleCopper.regions(board).map(r => P.rings(r)));
  // Moves a via, waits for its refill, and says whether its copper was shown before.
  async function edit(label) {
    shown = 0;
    H.edit(() => { board.items[1].x += .05; });
    await until(() => !P.live.busy && !T.busy && !P.stale(board, defs).length, label + ": nothing waits for ever");
    const here = copper(); P.apply(board, defs, {reuse: false}); assert.equal(copper(), here, label + ": the exact copper");
    return shown > 0;
  }
  const alive = async label => { await edit(label); await until(() => T.state && !T.busy, label + ": sessions"); assert.ok(await edit(label), label + ": a preview"); };
  P.live.useWorker(false); T.enable(true); P.live.setMode("live"); WaffleFollowHost.attach(H); P.live.attach(H); T.schedule();
  await alive("at first");
  assert.equal(threads.started.length, 1);

  // Lost on each message, before and after its work.
  for (const how of ["asked", "answered"]) for (const name of ["update", "clear", "init"]) {
    const label = name + " " + how, before = threads.started.length;
    lose(op(name), how, answer);
    if (name !== "update") { T.enable(false); T.enable(true); }   // (it is built again with the next edit)
    await edit(label);
    await until(() => !threads.left(), label + ": lost");
    await alive(label);
    assert.deepEqual([threads.started.length - before, threads.alive(), T.waiting], [1, 1, 0], label);
    const row = F.record().at(-1); assert.deepEqual([row.service, row.kind, row.attempt, row.outcome], ["tiles", "crash", 1, "restarted"], label);
  }
  // Lost while nothing is asked of it: known at once, and the next edits build again.
  threads.started.at(-1).die();
  await until(() => T.state === null, "what it held is gone");
  await alive("lost at rest");
  // Silent: what waits ends, and another worker takes over.
  limits[120000] = 300;
  lose(op("update"), "silent");
  await edit("silent");
  assert.equal(F.record().at(-1).kind, "silent");
  delete limits[120000];
  await alive("after silence");
  // Lost twice, and not started twice: failed. Edits and refills go on without a preview; Try Again brings it back.
  for (const fail of [() => { lose(op("update")); lose(op("clear")); }, () => { threads.started.at(-1).die(); threads.block(2); }]) {
    const count = told;
    fail();
    for (let k = 0; F.failed().length === 0; k++) { assert.ok(k < 5); await edit("failing"); }
    const before = threads.started.length;
    await wait(5);
    assert.equal(told, count + 1);
    for (let k = 0; k < 2; k++) assert.equal(await edit("failed"), false);
    assert.deepEqual([threads.started.length, threads.alive(), T.state, T.patches.size, T.busy], [before, 0, null, 0, false]);
    const [failed] = F.failed(); assert.equal(failed.id, "tiles");
    F.retry(failed.key);
    await until(() => T.state && !T.busy, "Try Again builds the sessions, with no edit");
    assert.ok(await edit("tried again"));
  }
  assert.equal(P._internal.keptState().tiles.engine, null, "no tile was made on this thread");
  P.live.reset(); T.enable(false);
  for (const worker of threads.started) worker.terminate();
  threads.restore(); console.warn = warn;
  console.log("tile-worker-loss: ok (" + threads.started.length + " workers)");
}, {exit: true});
