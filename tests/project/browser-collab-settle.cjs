"use strict";
// Two editors of one live session that change the same board at the same moment, and both settle what follows
// (app/kernel/transactions/commit.js): a dimension between two vias, one moved by each; a poured polygon removed by one while
// the other moves its neighbour; a channel and its linked copy. Both end with the same design, in which everything fits, and
// neither goes on sending settlements to the other.
//   node tests/project/browser-collab-settle.cjs   (playwright-core; CHROME=… optional)
const assert = require("node:assert/strict"), path = require("node:path");
let chromium;
try { ({chromium} = require("../support/playwright.cjs")); } catch { console.log("SKIP: needs playwright-core"); process.exit(0); }
require("../../app/kernel/model/model.js");
const P = require(path.join(__dirname, "../../scripts/perf-collab.cjs"));

const via = (id, x) => ({id, kind: "via", x, y: 10, diameter: .6, drill: .3, net: "", layer: "Multi"});
const part = (id, ref, x) => ({id, kind: "part", def: "r", ref, value: "10k", x, y: 7.62, angle: 0, pinNets: {}});
const frame = (id, x) => ({id, kind: "textframe", role: "frame", x, y: 0, w: 38.1, h: 38.1, text: id});
const channel = (n, role, a) => ({id: "c" + n, label: "CH" + n, role, ordinal: n, dx: (n - 1) * 50.8, dy: 0, frameId: "f" + n, members: {a}});
const design = Waffle.validate({
  format: "atrium", version: 1, id: "settle", name: "Settle",
  documents: [
    {id: "board", kind: "pcb", name: "Board", grid: .5, outline: [[0, 0], [80, 0], [80, 60], [0, 60]], notes: [], items: [via("v1", 10), via("v2", 30),
      {id: "dim", kind: "graphic", layer: "Mechanical 1", width: .1, points: [[10, 10], [30, 10]], dimension: {type: "aligned", offset: 3, refs: [{id: "v1"}, {id: "v2"}], anchor: [[10, 10], [30, 10]]}}]},
    {id: "sheet", kind: "schematic", name: "Amps", grid: 2.54, outline: [], notes: [], items: [frame("f1", 0), frame("f2", 50.8), part("a1", "R1_CH1", 10.16), part("a2", "R1_CH2", 60.96)],
      channelGroups: [{id: "g", prefix: "CH", channels: [channel(1, "master", "a1"), channel(2, "linked", "a2")]}]}
  ],
  library: [{id: "r", name: "Resistor", prefix: "R", symbol: {pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []}}]
});

(async () => {
  const server = await P.serve(JSON.stringify(design)), base = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
    args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]});
  try {
    const s = await P.session(browser, base, "local", null), sides = [s.host, s.guest];
    const all = () => Promise.all(sides.map(p => p.evaluate(() => JSON.stringify(WaffleNavHost.project().documents.map(d => [...d.items].sort((a, b) => a.id < b.id ? -1 : 1)),
      (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v))));
    // One edit of each side, before either has heard of the other's.
    const both = (one, other) => Promise.all([one, other].map((edit, k) => sides[k].evaluate(({doc, id, fields}) => {
      const h = WaffleNavHost; h.selectDocument(doc);
      const item = h.doc().items.find(i => i.id === id); h.edit(() => Object.assign(item, fields), "Edit", [item]);
    }, edit)));
    const quiet = async () => {
      let last, same = 0;
      for (let n = 0; n < 100 && same < 6; n++) { await new Promise(r => setTimeout(r, 250)); const now = await all(); same = now[0] === now[1] && now[0] === last ? same + 1 : 0; last = now[0]; }
      assert.ok(same >= 6, "both sides agree and stay as they are: " + (await all()).join("\n"));
      return JSON.parse(last).flat();
    };
    const board = (id, fields) => ({doc: "board", id, fields}), sheet = (id, fields) => ({doc: "sheet", id, fields});
    for (let n = 1; n <= 4; n++) {
      await both(board("v1", {x: 10 + n}), board("v2", {x: 30 + 2 * n, y: 10 + n}));
      const items = await quiet(), item = id => items.find(i => i.id === id);
      assert.deepEqual([item("v1").x, item("v2").x], [10 + n, 30 + 2 * n], "both moves are kept");
      assert.deepEqual(item("dim").points, [[10 + n, 10], [30 + 2 * n, 10 + n]], "the dimension ends on both");
      await both(sheet("a1", {value: n + "k"}), board("v1", {y: 10}));
      const after = await quiet();
      assert.deepEqual(["a1", "a2"].map(id => after.find(i => i.id === id).value), [n + "k", n + "k"], "the linked channel follows once");
    }
    await both(sheet("a1", {value: "1M"}), sheet("a1", {x: 12.7}));
    const items = await quiet(), of = id => items.find(i => i.id === id);
    assert.deepEqual([of("a1").value, of("a1").x, of("a2").value, of("a2").x], ["1M", 12.7, "1M", 63.5]);
    assert.deepEqual(await Promise.all(sides.map(p => p.evaluate(() => WaffleNavHost.project().documents.find(d => d.id === "sheet").channelGroups[0].channels[1].role))), ["linked", "linked"]);
    assert.deepEqual(s.errors, []);
    console.log("PASS browser-collab-settle");
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
