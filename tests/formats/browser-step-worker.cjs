"use strict";

// STEP models are read in a Blob worker. Its script URL must outlive the Worker constructor: WebKit
// may still be fetching the script then, so the shared pool keeps it for 30 s (worker-pool.js).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function stepWorker(browser) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleLazy);
    const text = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/tray.step"), "utf8");
    const seen = await page.evaluate(async text => {
      await WaffleLazy.need("WaffleSTEPJobs");
      const revoked = [], started = [], revoke = URL.revokeObjectURL, Native = Worker;
      URL.revokeObjectURL = url => { revoked.push(url); return revoke.call(URL, url); };
      globalThis.Worker = class extends Native { constructor(url, o) { super(url, o); started.push(String(url)); } };
      try {
        const pending = WaffleSTEPJobs.load(text);
        const early = started.filter(url => revoked.includes(url)).length;
        const result = await pending;
        return {started: started.length, early, ok: !result.error, parts: result.parts?.length || 0};
      } finally { URL.revokeObjectURL = revoke; globalThis.Worker = Native; }
    }, text);
    assert.equal(seen.started, 1, "the model is read in a worker");
    assert.equal(seen.early, 0, "the worker's script URL is not revoked while the worker may still be loading it");
    assert.ok(seen.ok && seen.parts > 0, "the worker returns the tessellated model");
    const packed = require("node:zlib").deflateSync(text).toString("base64"), unread = notes => notes.map(n => n.replace(/\(.*\)/, "()")).sort(); // why, in the words of who unpacked it
    // The writer's worker: a board with its copper, a body that is read there and one that cannot be.
    const written = await page.evaluate(async bodies => {
      const p = Waffle.project("Bodies"), b = p.documents.find(d => d.kind === "pcb"), options = {deterministic: true, copper: true}, drawn = !!globalThis.WaffleFabOutputs;
      b.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
      for (const [n, zlib] of bodies.entries()) {
        p.library.push({id: "d" + n, name: "D" + n, prefix: "U", footprint: {name: "F", height: 2, shapes: [], pads: [{number: "1", x: 0, y: 0, w: 4, h: 4, shape: "rect", layer: "Top"}], model3d: {file: n + ".step", zlib, model: {}}}});
        b.items.push({id: "u" + n, kind: "part", def: "d" + n, ref: "U" + n, x: 15 + 30 * n, y: 15, angle: 0, layer: "Top", pinNets: {}});
      }
      const Native = Worker; let started = 0;
      globalThis.Worker = class extends Native { constructor(...given) { super(...given); started++; } };
      const made = await WaffleSTEPJobs.build(p, b, options); globalThis.Worker = Native;
      const here = WaffleSTEP.build(p, b, options);
      return {drawn, started, layers: made.stats.layers, same: made.data === here.data, notes: made.notes, here: here.notes};
    }, [packed, packed.slice(0, -12) + "AAAAAAAAAAA="]);
    assert.equal(written.started, 1, "the file is written in a worker"); assert.equal(written.drawn, false); assert.ok(written.layers > 0, "the copper's module is loaded for it");
    assert.ok(written.same, "the worker writes the file that the page would");
    assert.deepEqual(unread(written.notes), unread(written.here)); assert.match(written.notes.join(), /could not be read \(.+\)\. A body drawn from the footprint stands in for it\./);
    assert.deepEqual(errors, []);
    console.log("PASS STEP workers: the reader keeps its script URL while it loads, and the writer gives what the page would");
  } finally { await page.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, stepWorker, error => { console.error(error); process.exitCode = 1; });
module.exports = stepWorker;
