"use strict";
// Component Clearance while a saved project is edited: the online check reads the 3D models in the background, tells what it
// has not looked at yet in Problems and in the status bar, finds what Run DRC finds, and follows a moved part and its undo.
// Run: node tests/formats/browser-drc-bodies.cjs [folder for screenshots]
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const {StepModel} = require("../support/step-model.cjs");
const ROOT = path.join(__dirname, "../.."), FIXTURE = path.join(ROOT, "tests/fixtures/mcad/native"), SHOTS = process.argv[2];
const cube = (size, at) => { const m = new StepModel(); m.product(m.shape([m.cube(size, at)]), "Body"); return m.text(); };

// A board with a schematic, both open in one window: what is edited in the schematic, and what else is asked of the board's worker.
async function linked(browser, url) {
  const page = await browser.newPage({viewport: {width: 1280, height: 900}}), errors = [];
  page.setDefaultTimeout(20000);
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(url);
  await page.waitForFunction(() => !!globalThis.WaffleNavHost);
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleProjectRules", "WaffleUndoStore"]);
    const H = WaffleNavHost, p = Waffle.project("Linked", []), board = Waffle.sheet("pcb", "Board"), sheet = Waffle.sheet("schematic", "Sheet");
    p.library = [{id: "u", name: "u", prefix: "U", height: 2, symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {name: "u", pads: [{number: "1", x: 0, y: 0, w: .8, h: .8}], shapes: [{kind: "path", layer: "Mechanical 13", closed: true, points: [[-2, -1], [2, -1], [2, 1], [-2, 1]]}]}}];
    const part = (doc, n, x, y) => ({id: doc + n, kind: "part", def: "u", ref: "U" + n, value: "", x, y, angle: 0, link: "L" + n});
    board.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
    board.items = [...[10, 13, 40].map((x, k) => ({...part("b", k + 1, x, 10), layer: "Top"})), {id: "t", kind: "track", layer: "Top", net: "N1", width: .2, points: [[20, 20], [30, 20]]}];
    sheet.items = [0, 30, 60].map((x, k) => part("s", k + 1, x, 0));
    p.documents = [board, sheet];
    const rules = WaffleRules.create();
    rules.list = [{id: "cc", type: "componentClearance", name: "Bodies", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: .3, vertical: .3}];
    WaffleProjectRules.store(p, board, WaffleRules.migrate(rules));
    await H.replaceProject(p, {force: true, dirty: false});
    const id = kind => H.project().documents.find(d => d.kind === kind).id;
    window.idOf = id;
    window.show = kind => H.selectDocument(id(kind));
    window.change = (kind, item, fields) => H.edit(() => { Object.assign(H.project().documents.find(d => d.kind === kind).items.find(i => i.id === item), fields); }, "Change");
    window.pairs = () => WaffleDRCView.netWide(id("pcb")).filter(v => v.type === "componentClearance").map(v => [v.id, v.otherId].sort().join()).sort().join(" ");
    window.problemPairs = () => WaffleChecks.violations({doc: id("pcb"), source: "drc-net"}).map(v => v.raw).filter(v => v?.type === "componentClearance").map(v => [v.id, v.otherId].sort().join()).sort().join(" ");
    window.asked = [];
    window.meanwhile = {}; // by operation: what to do as soon as it is asked of the worker
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, ...rest) {
      if (m?.type === "drc") { window.asked.push(m.operation); const then = window.meanwhile[m.operation]; delete window.meanwhile[m.operation]; if (then) queueMicrotask(new Function(then)); }
      return post.call(this, m, ...rest);
    };
    show("pcb");
  });
  // (a check that hangs is told by the pairs it leaves)
  const found = (want, what) => page.waitForFunction(want => WaffleDRCView.status() === null && !WaffleDRCView.unchecked()?.busy && pairs() === want, want)
    .catch(async () => assert.deepEqual(await page.evaluate(() => [pairs(), WaffleDRCView.status(), WaffleDRCView.unchecked()]), [want, null, null], what));
  await found("b1,b2", "U1 and U2 collide");
  await page.evaluate(() => change("pcb", "b3", {x: 41}));
  await found("b1,b2", "an edit elsewhere");

  // Not fitted, and fitted again, in the schematic only, with the board on screen and with the schematic there.
  await page.evaluate(() => change("schematic", "s1", {dnp: true}));
  await found("", "U1 is not fitted");
  await page.evaluate(() => change("schematic", "s1", {dnp: undefined}));
  await found("b1,b2", "U1 is fitted again");
  await page.evaluate(async () => { show("schematic"); await new Promise(done => setTimeout(done, 100)); change("schematic", "s1", {dnp: true}); await new Promise(done => setTimeout(done, 300)); show("pcb"); });
  await found("", "U1 is not fitted, seen when the board comes back");
  await page.evaluate(() => change("schematic", "s1", {dnp: undefined}));
  await found("b1,b2", "and is fitted again");

  // An edit that the board does not read asks nothing of its worker, and leaves its findings current.
  await page.evaluate(() => { asked.length = 0; change("schematic", "s3", {x: 75}); });
  await page.waitForTimeout(500);
  await found("b1,b2", "a symbol moved");
  await page.evaluate(async () => { show("schematic"); await new Promise(done => setTimeout(done, 100)); change("schematic", "s3", {x: 90}); await new Promise(done => setTimeout(done, 300)); show("pcb"); });
  await found("b1,b2", "a symbol moved while the board was away");
  assert.deepEqual(await page.evaluate(() => asked.filter(x => x !== "certificates")), []);

  // Another check that takes the worker from the bodies: they are judged after it.
  const net = "WaffleDRCView.checkNet('N1')";
  for (const [what, meanwhile] of [["DRC on a net", {bodies: net}], ["a plan of every check", {bodies: "WaffleChecks.scheduler.plan()"}], ["DRC that a check of a net stops", {bodies: "WaffleDRCView.run()", batch: net}]]) {
    await page.evaluate(todo => { window.meanwhile = todo; change("pcb", "b2", {x: 20}); }, meanwhile);
    await page.waitForFunction(() => !Object.keys(window.meanwhile).length);
    await found("", what);
    await page.evaluate(() => change("pcb", "b2", {x: 13}));
    await found("b1,b2", "back after " + what);
  }

  // Single-pane Undo of schematic DNP after Run DRC invalidates batch findings and refreshes the DRC detail panel.
  await page.evaluate(async () => {
    show("schematic"); await new Promise(done => setTimeout(done, 100));
    change("schematic", "s1", {dnp: true}); await new Promise(done => setTimeout(done, 200));
    show("pcb"); await WaffleDRCView.run();
  });
  assert.deepEqual(await page.evaluate(() => [pairs(), problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch]), ["", "", true]);
  await page.evaluate(async () => {
    show("schematic"); await new Promise(done => setTimeout(done, 100));
    WaffleNavHost.act("undo"); await new Promise(done => setTimeout(done, 200));
    show("pcb");
  });
  await found("b1,b2", "Undo of DNP in schematic after Run DRC");
  assert.deepEqual(await page.evaluate(() => [problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch, document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision.")]),
    ["b1,b2", false, true]);

  // Split-pane schematic DNP after Run DRC invalidates batch findings and refreshes Problems and the DRC detail panel.
  await page.evaluate(async () => {
    await WaffleDRCView.run();
    WaffleNavHost.act("split-right");
    show("schematic");
  });
  assert.deepEqual(await page.evaluate(() => [pairs(), problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch]), ["b1,b2", "b1,b2", true]);
  await page.evaluate(() => change("schematic", "s1", {dnp: true}));
  await found("", "DNP in split-pane schematic after Run DRC");
  assert.deepEqual(await page.evaluate(() => [problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch, document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision.")]),
    ["", false, true]);

  assert.deepEqual(errors, []);
  await page.close();

  // Check Design (batch DRC before online DRC ever runs), followed by an unrelated schematic edit, keeps Component Clearance.
  const page2 = await browser.newPage({viewport: {width: 1280, height: 900}}), errors2 = [];
  page2.setDefaultTimeout(20000);
  page2.on("pageerror", e => errors2.push(e.message));
  await page2.goto(url);
  await page2.waitForFunction(() => !!globalThis.WaffleNavHost);
  await page2.evaluate(async () => {
    await WaffleLazy.need(["WaffleRules", "WaffleProjectRules", "WaffleChecks", "WaffleUndoStore"]);
    const H = WaffleNavHost, p = Waffle.project("Linked", []), board = Waffle.sheet("pcb", "Board"), sheet = Waffle.sheet("schematic", "Sheet");
    p.library = [{id: "u", name: "u", prefix: "U", height: 2, symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {name: "u", pads: [{number: "1", x: 0, y: 0, w: .8, h: .8}], shapes: [{kind: "path", layer: "Mechanical 13", closed: true, points: [[-2, -1], [2, -1], [2, 1], [-2, 1]]}]}}];
    const part = (doc, n, x, y) => ({id: doc + n, kind: "part", def: "u", ref: "U" + n, value: "", x, y, angle: 0, link: "L" + n});
    board.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
    board.items = [...[10, 13, 40].map((x, k) => ({...part("b", k + 1, x, 10), layer: "Top"})), {id: "t", kind: "track", layer: "Top", net: "N1", width: .2, points: [[20, 20], [30, 20]]}];
    sheet.items = [0, 30, 60].map((x, k) => part("s", k + 1, x, 0));
    p.documents = [sheet, board];
    const rules = WaffleRules.create();
    rules.list = [{id: "cc", type: "componentClearance", name: "Bodies", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: .3, vertical: .3}];
    WaffleProjectRules.store(p, board, WaffleRules.migrate(rules));
    await H.replaceProject(p, {force: true, dirty: false});
    const id = kind => H.project().documents.find(d => d.kind === kind).id;
    window.idOf = id;
    window.pairs = () => WaffleDRCView.netWide(id("pcb")).filter(v => v.type === "componentClearance").map(v => [v.id, v.otherId].sort().join()).sort().join(" ");
    window.problemPairs = () => WaffleChecks.violations({doc: id("pcb"), source: "drc-net"}).map(v => v.raw).filter(v => v?.type === "componentClearance").map(v => [v.id, v.otherId].sort().join()).sort().join(" ");
    H.selectDocument(id("schematic"));
    await WaffleChecks.checkDesign(H);
  });
  assert.deepEqual(await page2.evaluate(() => [pairs(), problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch]), ["b1,b2", "b1,b2", true]);
  await page2.evaluate(async () => {
    const H = WaffleNavHost;
    H.selectDocument(idOf("schematic"));
    await new Promise(done => setTimeout(done, 50));
    H.edit(() => { H.project().documents.find(d => d.kind === "schematic").items.find(i => i.id === "s3").x += 10; }, "Move");
    await new Promise(done => setTimeout(done, 300));
    H.selectDocument(idOf("pcb"));
  });
  await page2.waitForFunction(() => WaffleDRCView.status() === null && !WaffleDRCView.unchecked()?.busy && pairs() === "b1,b2" && problemPairs() === "b1,b2")
    .catch(async () => assert.deepEqual(await page2.evaluate(() => [pairs(), problemPairs(), WaffleDRCView.status(), WaffleDRCView.unchecked()]), ["b1,b2", "b1,b2", null, null], "Check Design followed by schematic edit"));
  assert.deepEqual(errors2, []);
  await page2.close();
  console.log("ok - Component Clearance follows the schematic, and outlasts the other checks");
}

// Batch DRC refit invalidation when Online DRC is off, Component Clearance is batch-only, or only an enclosure is present.
async function batchRefitModes(browser, url) {
  const encStep = cube(6, [7, -13, 0]);
  async function openMode(opts = {}) {
    const page = await browser.newPage({viewport: {width: 1280, height: 900}}), errors = [];
    page.setDefaultTimeout(20000);
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => !!globalThis.WaffleNavHost);
    await page.evaluate(async ({opts, encStep}) => {
      await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleProjectRules", "WaffleUndoStore"]);
      if (opts.onlineOff) WaffleDRCView.setEnabled(false);
      const H = WaffleNavHost, p = Waffle.project("Linked", []), board = Waffle.sheet("pcb", "Board"), sheet = Waffle.sheet("schematic", "Sheet");
      p.library = [{id: "u", name: "u", prefix: "U", height: 2, symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
        footprint: {name: "u", pads: [{number: "1", x: 0, y: 0, w: .8, h: .8}], shapes: [{kind: "path", layer: "Mechanical 13", closed: true, points: [[-2, -1], [2, -1], [2, 1], [-2, 1]]}]}}];
      const part = (doc, n, x, y) => ({id: doc + n, kind: "part", def: "u", ref: "U" + n, value: "", x, y, angle: 0, link: "L" + n});
      board.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
      board.items = [...[10, 13, 40].map((x, k) => ({...part("b", k + 1, x, 10), layer: "Top"})), {id: "t", kind: "track", layer: "Top", net: "N1", width: .2, points: [[20, 20], [30, 20]]}];
      if (opts.batchOnlyCC) board.ruleCheckSelection = {online: ["componentClearance"]};
      if (opts.enclosure) board.mcad = {version: 1, enclosure: {name: "case.step", digest: "enc-test", bytes: encStep.length, offset: [0, 0, 0], rz: 0, gap: .5, text: encStep}};
      sheet.items = [0, 30, 60].map((x, k) => part("s", k + 1, x, 0));
      p.documents = [board, sheet];
      const rules = WaffleRules.create();
      rules.list = opts.noRules ? [] : [{id: "cc", type: "componentClearance", name: "Bodies", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: .3, vertical: .3}];
      WaffleProjectRules.store(p, board, WaffleRules.migrate(rules));
      await H.replaceProject(p, {force: true, dirty: false});
      const id = kind => H.project().documents.find(d => d.kind === kind).id;
      window.idOf = id;
      window.show = kind => H.selectDocument(id(kind));
      window.change = (kind, item, fields) => H.edit(() => { Object.assign(H.project().documents.find(d => d.kind === kind).items.find(i => i.id === item), fields); }, "Change");
      const fmt = list => list.filter(v => v?.type === "componentClearance").map(v => [v.id, v.otherId].map(x => x ?? "null").sort().join()).sort().join(" ");
      window.pairs = () => fmt(WaffleDRCView.netWide(id("pcb")));
      window.problemPairs = () => fmt(WaffleChecks.violations({doc: id("pcb"), source: "drc-net"}).map(v => v.raw));
      show("pcb");
    }, {opts, encStep: opts.enclosure ? encStep : null});
    const waitStale = what => page.waitForFunction(() => WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch === false && !!document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision."))
      .catch(async () => assert.fail(what + ": " + JSON.stringify(await page.evaluate(() => [pairs(), problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net"), document.querySelector(".msg-foot")?.textContent]))));
    const snap = () => page.evaluate(() => [pairs(), problemPairs(), WaffleChecks.meta(idOf("pcb"), "drc-net")?.batch, WaffleDRCView.status(), WaffleDRCView.unchecked()]);
    return {page, errors, waitStale, snap};
  }

  // 1. Online DRC settles (loading WaffleDRCBodiesLive), then Online DRC is switched off: refit invalidation must drop stale findings from Problems.
  {
    const {page, errors, waitStale, snap} = await openMode();
    await page.waitForFunction(() => WaffleDRCView.status() === null && !WaffleDRCView.unchecked()?.busy && pairs() === "b1,b2");
    await page.evaluate(async () => { WaffleDRCView.setEnabled(false); await WaffleDRCView.run(); WaffleNavHost.act("split-right"); show("schematic"); });
    assert.deepEqual(await snap(), ["b1,b2", "b1,b2", true, null, null]);
    await page.evaluate(() => change("schematic", "s1", {dnp: true}));
    await waitStale("Online DRC off after load");
    assert.deepEqual(await snap(), ["", "", false, null, null]);
    assert.deepEqual(errors, []);
    await page.close();
  }

  // 2-4. Online DRC off from start, Component Clearance batch-only, and enclosure without a Component Clearance rule: all start without WaffleDRCBodiesLive.
  for (const [label, opts, expectDnp, expectFit] of [
    ["Online DRC off from start", {onlineOff: true}, "", "b1,b2"],
    ["Component Clearance batch-only", {batchOnlyCC: true}, "", "b1,b2"],
    ["Enclosure without Component Clearance rule", {enclosure: true, noRules: true}, "b2,null null,null", "b1,null b2,null null,null"]
  ]) {
    const {page, errors, waitStale, snap} = await openMode(opts);
    if (!opts.onlineOff) await page.waitForFunction(() => WaffleDRCView.status() === null);
    assert.equal(await page.evaluate(() => !!globalThis.WaffleDRCBodiesLive), false, label + " starts without WaffleDRCBodiesLive");
    await page.evaluate(async () => {
      show("schematic"); await new Promise(done => setTimeout(done, 100));
      change("schematic", "s1", {dnp: true}); await new Promise(done => setTimeout(done, 150));
      show("pcb"); await WaffleDRCView.run();
    });
    assert.deepEqual(await snap(), [expectDnp, expectDnp, true, null, null], label + " after Run DRC with U1 DNP");
    await page.evaluate(async () => {
      show("schematic"); await new Promise(done => setTimeout(done, 100));
      WaffleNavHost.act("undo"); await new Promise(done => setTimeout(done, 150));
      show("pcb");
    });
    await waitStale(label + " Undo");
    assert.deepEqual(await snap(), ["", "", false, null, null], label + " drops batch findings on Undo");
    await page.evaluate(async () => { await WaffleDRCView.run(); WaffleNavHost.act("split-right"); show("schematic"); });
    assert.deepEqual(await snap(), [expectFit, expectFit, true, null, null], label + " after Run DRC with U1 fitted");
    await page.evaluate(() => change("schematic", "s1", {dnp: true}));
    await waitStale(label + " split-pane DNP");
    assert.deepEqual(await snap(), ["", "", false, null, null], label + " drops batch findings on split-pane DNP");
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("ok - Batch DRC refit invalidation holds with Online DRC off, batch-only Component Clearance, and enclosure-only");
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-drc-bodies-"));
  const server = createStaticServer({root: path.join(ROOT, "app"), decode: true, requireFile: true});
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  fs.cpSync(FIXTURE, path.join(dir, "models"), {recursive: true});
  const manifest = path.join(dir, "models", "Board.waffle");
  // watch: from the start, what the status bar says of the board, and what is asked of the board's worker.
  const open = async watch => {
    host.pick(manifest);
    const s = await host.session();
    s.page.setDefaultTimeout(30000);
    await s.page.evaluate(watch => {
      window.said = []; window.asked = [];
      if (watch) {
        const label = document.querySelector("#status-problems .status-problems-label");
        new MutationObserver(() => { const row = WaffleNavHost.doc()?.kind + ": " + label.textContent; if (window.said.at(-1) !== row) window.said.push(row); }).observe(label, {childList: true, characterData: true, subtree: true});
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (m, ...rest) { if (m?.type === "drc") window.asked.push(m.operation); if (m?.type === "reset") window.asked.push("whole board"); if (m?.type === "models") window.asked.push("models " + m.rows.map(r => r.shape ? "shape" : "file")); return post.call(this, m, ...rest); };
      }
      WafflePower.setMode("always"); WaffleNavHost.act("open");
    }, watch);
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f?.hasPresented(f.activeId); });
    await s.page.evaluate(async () => {
      const H = WaffleNavHost, id = H.project().documents.find(d => d.kind === "pcb").id;
      H.selectDocument(id);
      while (!H.folderProject().hasPresented(id)) await new Promise(done => setTimeout(done, 20));
      await WaffleLazy.need(["WaffleDRCView", "WaffleRules"]);
    });
    return s;
  };
  // (an edit is recorded, and its check planned, with the frame after it)
  const frames = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const settle = async page => frames(page).then(() => page.waitForFunction(() => WaffleDRCView.status() === null && !WaffleDRCView.unchecked()?.busy));
  const clearances = page => page.evaluate(() => WaffleChecks.violations({doc: WaffleNavHost.doc().id, source: "drc-net"}).map(v => v.raw).filter(v => v.type === "componentClearance").map(v => [v.id, v.otherId, v.actual, v.required].join()).sort());
  const full = page => page.evaluate(async () => {
    await WaffleLazy.need(["WaffleDRC", "WaffleCollision3D", "WafflePartModels", "WaffleSTEPJobs"]);
    const H = WaffleNavHost, d = H.doc(), P = H.project(), M = WafflePartModels;
    M.learn(await M.read(P, [d], H.folderProject(), {known: new Set()}), WaffleSTEPImport);
    return WaffleRules.drc(d, H.defs(), WaffleRules.stored(d, P), {project: P, types: ["componentClearance"]}).violations.map(v => [v.id, v.otherId, v.actual, v.required].join()).sort();
  });

  try {
    // R1 gets a model far larger than its footprint says, J1 comes near it, and the board gets a rule. Saved.
    let s = await open(false);
    const ids = await s.page.evaluate(async text => {
      await WaffleLazy.need(["WaffleCollision3D", "WaffleSTEP", "WaffleProjectRules"]);
      const H = WaffleNavHost, d = H.doc(), r1 = d.items.find(i => i.ref === "R1"), j1 = d.items.find(i => i.ref === "J1"), res = H.project().library.find(x => x.id === r1.def);
      const rules = structuredClone(WaffleRules.stored(d, H.project()) || WaffleRules.defaults());
      rules.list = [{id: "cc", type: "componentClearance", name: "Bodies", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: .5, vertical: .5}];
      H.edit(() => {
        res.model3d = {file: "tall.step", stepText: text, offset: [0, 0, 0], rotation: [0, 0, 0]};
        res.footprint.bodies3d = [];
        WaffleProjectRules.store(H.project(), d, rules);
        const box = WaffleCollision3D.bodies(d, new Map(H.project().library.map(x => [x.id, x])), {project: H.project()}).list.find(b => b.id === j1.id).box;
        j1.locked = false; j1.x += r1.x + 2.7 - box[0]; j1.y += r1.y + (box[1] + box[4]) / 2;
      }, "Model");
      return {r1: r1.id, j1: j1.id};
    }, cube(5, [-2.5, -2.5, 0]));
    const saved = await s.page.evaluate(async () => [await WaffleNavHost.saveProject({all: true}), document.getElementById("status").textContent]);
    assert.equal(saved[0], true, saved[1]);
    await s.close();

    // Opened again, nobody has edited yet: the model is read beside the check, once, and both say so.
    s = await open(true);
    const {page} = s;
    await page.evaluate(() => WaffleNavHost.act("show-problems"));
    await page.waitForFunction(() => WaffleDRCView.unchecked()?.busy);
    await page.waitForFunction(() => /Reading 1 3D model…|Checking 3D bodies…/.test(document.querySelector(".msg-notice:not([hidden])")?.textContent));
    await settle(page);
    const near = await clearances(page);
    assert.equal(near.length, 1, "J1 is too near the model of R1");
    const {said, asked} = await page.evaluate(() => ({said, asked}));
    assert.ok(said.at(-1) === "pcb: 1 problem" && !said.includes("pcb: 0 problems"), "never clear before the bodies are judged: " + said);
    assert.deepEqual(asked.filter(x => x.startsWith("models")), ["models shape"], "the model came once, as a shape: " + asked);
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, "found.png")});

    // Moved away, and back by undo.
    const move = (id, x) => page.evaluate(([id, x]) => { const H = WaffleNavHost; H.edit(() => { H.doc().items.find(i => i.id === id).x += x; }, "Move"); }, [id, x]);
    await move(ids.j1, 3);
    await settle(page);
    assert.deepEqual(await clearances(page), []);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await settle(page);
    assert.deepEqual(await clearances(page), near);
    assert.deepEqual(await full(page), near, "what a full check finds");
    // Manual DRC says it once, and an edit after it takes it back.
    await page.evaluate(() => WaffleDRCView.run());
    assert.deepEqual(await clearances(page), near);
    await move(ids.j1, 3);
    await settle(page);
    assert.deepEqual(await clearances(page), []);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await settle(page);
    await move(ids.j1, .05);
    await settle(page);
    assert.equal((await clearances(page)).length, 1);
    assert.equal(await page.evaluate(() => asked.filter(x => x === "models shape").length), 1, "the model is not read again");

    // A model that is away: said for good, not passed over.
    await page.evaluate(id => {
      const H = WaffleNavHost, def = H.project().library.find(x => x.id === H.doc().items.find(i => i.id === id).def);
      H.edit(() => { def.model3d = {file: "gone.step", stepText: "ISO-10303-21; nothing", offset: [0, 0, 0], rotation: [0, 0, 0]}; }, "Model");
    }, ids.r1);
    await settle(page);
    await page.evaluate(() => WaffleNavHost.act("show-problems"));
    assert.deepEqual(await page.evaluate(() => [
      document.querySelector(".msg-notice:not([hidden]) .ui-notice-text")?.textContent,
      document.querySelector(".msg-notice:not([hidden]) .ui-notice-actions button")?.textContent,
      document.querySelector(".msg-empty")?.textContent,
      document.querySelector(".msg-foot span")?.textContent.includes("not fully checked"),
      document.querySelector("#status-problems .status-problems-label")?.textContent
    ]), ["1 part not fully checked in 3D: run DRC for details", "Run DRC", "No problems", false, "Not fully checked"]);
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, "partly.png")});

    // A folder that nobody has edited has no journal: its bodies are judged without sending the board a second time.
    await page.evaluate(() => {
      const P = WaffleNavHost.project();
      WaffleDRCView.setEnabled(false);
      WaffleUndoStore.reset(P);
      WaffleUndoStore.reconcile(P, () => {}); // (as a folder's load leaves it)
      asked.length = 0;
      WaffleDRCView.setEnabled(true);
    });
    await page.waitForFunction(() => asked.includes("bodies"));
    await settle(page);
    assert.deepEqual(await page.evaluate(() => [!!WaffleUndoStore.verifiedDocumentVersions(WaffleNavHost.doc(), WaffleNavHost.project()), asked.filter(x => x === "whole board").length]), [true, 1]);

    // Without the rule there is nothing to say, and nothing is asked.
    await page.evaluate(() => { const H = WaffleNavHost, d = H.doc(), rules = structuredClone(WaffleRules.stored(d, H.project())); rules.list = rules.list.filter(r => r.type !== "componentClearance"); H.edit(() => WaffleProjectRules.store(H.project(), d, rules), "Rules"); });
    await settle(page);
    await page.evaluate(() => { asked.length = 0; });
    await move(ids.j1, .05);
    await settle(page);
    await page.waitForTimeout(600);
    assert.deepEqual(await page.evaluate(() => [asked.includes("online"), asked.includes("bodies"), WaffleDRCView.unchecked()]), [true, false, null]);
    assert.deepEqual(s.errors, []);
    await s.close();
    console.log("ok - Component Clearance follows the edits of a saved project");

    // The file of a model is away when the project opens. Once it is back, Run DRC reads it.
    const models = fs.readdirSync(path.join(dir, "models"), {recursive: true}).filter(f => f.endsWith(".step.gz")).map(f => path.join(dir, "models", f)).map(file => ({file, bytes: fs.readFileSync(file)}));
    assert.ok(models.length, "the folder keeps the model in a file");
    for (const {file} of models) fs.unlinkSync(file);
    s = await open(false);
    await settle(s.page);
    assert.equal(await s.page.evaluate(() => WaffleDRCView.unchecked()?.text), "1 part not fully checked in 3D: run DRC for details");
    await s.page.evaluate(() => WaffleDRCView.run());
    assert.deepEqual(await clearances(s.page), [], "its body is not known");
    for (const {file, bytes} of models) fs.writeFileSync(file, bytes);
    await s.page.evaluate(() => WaffleDRCView.run());
    assert.equal((await clearances(s.page)).length, 1, "the model is read again");
    await s.close();
    console.log("ok - Run DRC reads a model that could not be read before");

    await linked(browser, "http://127.0.0.1:" + server.address().port + "/index.html");
    await batchRefitModes(browser, "http://127.0.0.1:" + server.address().port + "/index.html");
  } finally {
    await browser.close(); server.close(); fs.rmSync(dir, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
