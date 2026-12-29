"use strict";
// What follows an edit is code that loads with the content (WaffleCommit's followers, WaffleLazy.forContent). However the
// content comes into a design, the edit that brings it and the first edit after it are made: none is refused because that
// code had not loaded. Each case runs in a page of its own that has loaded none of it. When a file cannot be loaded at
// all the edits are still made: the person is told once what does not follow, and the first edit that finds the code
// brings the board up to date.
// Run: node tests/automation/browser-commit-loading.cjs [--tree DIR] [--only TEXT] (NODE_PATH for Playwright)
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs"), {appFile} = require("../support/app-source-paths.cjs");
const flag = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : ""; };
const TREE = path.resolve(flag("--tree") || path.join(__dirname, "../..")), only = flag("--only");

// The teardrops of a track on a via, as the app makes them.
const joint = [{id: "t1", kind: "track", layer: "Top", net: "N", width: .3, points: [[5, 5], [9, 5]]}, {id: "v1", kind: "via", x: 5, y: 5, diameter: 1, drill: .5, net: "N", layer: "Multi"}];
const drops = (() => {
  for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "fab-outputs", "connectivity", "rules", "router", "teardrops"]) require(appFile(m + ".js"));
  const board = {...WaffleParts.example().documents.find(d => d.kind === "pcb"), items: JSON.parse(JSON.stringify(joint))};
  WaffleTeardrops.apply(board, WaffleTeardrops.plan(board, new Map(), {}));
  const made = board.items.filter(i => i.teardrop);
  assert.ok(made.length && made.every(i => i.teardropStyle));
  return made;
})();

// In the page: one design for each kind of content, with that content alone, and the project it is brought into.
function setup({joint, drops}) {
  const G = globalThis, clone = v => JSON.parse(JSON.stringify(v)), of = (p, kind) => p.documents.find(d => d.kind === kind);
  const board = p => of(p, "pcb"), sheet = p => of(p, "schematic");
  const pins = [["1", 0]].map(([number, y]) => ({number, name: number, x: 0, y})), pad = {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"};
  G.testContent = {
    "teardrop with settings": {kind: "pcb", put: p => board(p).items.push(...clone([...joint, ...drops]))},
    "teardrop without settings": {kind: "pcb", put: p => board(p).items.push(...clone([...joint, ...drops.map(({teardropStyle, ...i}) => i)]))},
    "attached dimension": {kind: "pcb", put: p => board(p).items.push({...clone(joint[1]), id: "v2", x: 15}, clone(joint[1]), {id: "m1", kind: "graphic", layer: "Mechanical 1", width: .1, points: [[5, 5], [15, 5]],
      dimension: {type: "aligned", offset: 2, refs: [{id: "v1"}, {id: "v2"}], anchor: [[5, 5], [15, 5]]}})},
    "polygon": {kind: "pcb", put: p => board(p).items.push({id: "p1", kind: "polygon", layer: "Top", net: "", points: [[1, 1], [9, 1], [9, 9]]})},
    "mirrored definition": {kind: "pcb", put: p => { p.library.push({id: "own", name: "Own", prefix: "R", footprint: {name: "f", pads: [pad], shapes: []}}, {id: "mm", name: "Own", prefix: "R", mirrorOf: "own", footprint: {name: "f", pads: [{...pad, layer: "Bottom"}], shapes: []}});
      board(p).items.push({id: "r1", kind: "part", def: "mm", ref: "R1", value: "", x: 5, y: 5, angle: 0, layer: "Bottom", pinNets: {}}); }},
    "channel group": {kind: "schematic", alone: true, put: p => { const frame = (id, x) => ({id, kind: "textframe", role: "frame", x, y: 0, w: 38.1, h: 25.4, text: id}), part = (id, ref, x) => ({id, kind: "part", def: "pl", ref, value: "1k", x, y: 7.62, angle: 0, pinNets: {}});
      p.library.push({id: "pl", name: "Plain", prefix: "R", symbol: {pins, shapes: []}}); sheet(p).items.push(frame("f1", 0), frame("f2", 50.8), part("a1", "R1_CH1", 10.16), part("a2", "R1_CH2", 60.96));
      sheet(p).channelGroups = [{id: "g", prefix: "CH", channels: [["c1", "CH1", "master", 1, 0, "f1", "a1"], ["c2", "CH2", "linked", 2, 50.8, "f2", "a2"]].map(([id, label, role, ordinal, dx, frameId, a]) => ({id, label, role, ordinal, dx, dy: 0, frameId, members: {a}}))}]; }},
    "dynamic connector": {kind: "schematic", put: p => { p.library.push({id: "dy", name: "D", prefix: "J", dynamic: {rows: 1, body: [0, 0, 5, 5], pins: []}, symbol: {pins, shapes: []}});
      sheet(p).items.push({id: "j1", kind: "part", def: "dy", ref: "J1", value: "", x: 20.32, y: 20.32, angle: 0, pinNets: {}}); }}
  };
  G.testBare = () => { const p = Waffle.validate(clone(Waffle.project("Bare"))); p.id = "00000000-0000-4000-8000-000000000001"; return p; };
  G.testWith = name => { const p = testBare(); testContent[name].put(p); return p; };
  G.testShow = async (name, p = testBare()) => { const h = WaffleNavHost; await h.openProject(p, {copy: true, dirty: false}); await h.selectDocument(of(h.project(), testContent[name].kind).id); };
  G.testCode = () => ["WaffleTeardrops", "WaffleDynamicSymbol", "WaffleSchChannels"].filter(n => G[n]);
  // The content is in the open design, by what the tests name.
  G.testHolds = name => { const p = WaffleNavHost.project(), items = p.documents.flatMap(d => d.items);
    return name.startsWith("teardrop") ? items.some(i => i.teardrop) : name === "attached dimension" ? items.some(i => i.dimension) : name === "polygon" ? items.some(i => i.kind === "polygon") :
      name === "channel group" ? p.documents.some(d => d.channelGroups?.length) : items.some(i => i.kind === "part" && p.library.some(d => d.id === i.def && (name === "dynamic connector" ? d.dynamic : d.mirrorOf))); };
  G.testEdit = () => { const h = WaffleNavHost, p = h.project(), name = p.name + "."; let said; try { said = h.edit(() => { p.name = name; }, "Name"); } catch (e) { said = e.message; }
    return {made: said !== false && p.name === name, said: String(said) + " " + document.getElementById("status").textContent}; };
}
// Ways in. Each runs in a fresh page and leaves the content in the open design.
const WAYS = {
  "a project opened": (page, name) => page.evaluate(name => testShow(name, testWith(name)), name),
  "a project that replaces the open one": (page, name) => page.evaluate(async name => { await WaffleNavHost.replaceProject(testWith(name), {force: true}); }, name),
  "a script": (page, name) => page.evaluate(async name => {
    await testShow(name); await WaffleLazy.need("WaffleExtensions");
    const p = testWith(name), d = p.documents.find(d => d.kind === testContent[name].kind), defs = p.library.filter(x => !testBare().library.some(y => y.id === x.id));
    const r = await WaffleExtensions.runScript(`return (await api.transaction("Bring", tx => { for (const def of args.defs) tx.addDefinition(def); for (const i of args.items) tx.add(i); })).applied;`.replaceAll("args", JSON.stringify({defs, items: d.items})), {write: true, timeoutMs: 15000});
    if (!r.ok) throw Error(r.error?.message);
  }, name),
  "a proposal": (page, name) => page.evaluate(async name => {
    await testShow(name); await WaffleLazy.need(["WaffleProposal", "WaffleAI"]);
    const h = WaffleNavHost, p = h.project(), after = JSON.parse(JSON.stringify(p)); testContent[name].put(after);
    const {proposal} = WaffleProposal.build(p, after, {allowV1: false});
    await WaffleProposal.ready(proposal, p);
    WaffleProposal.applyReviewed(p, proposal, {validate: Waffle.validate, currentProject: h.project, edit: (...a) => h.edit(...a)});
  }, name),
  // (Another window: the copy is made in a page of its own, which has the code.)
  "a paste from another window": async (page, name, fresh) => {
    const other = await fresh(), text = await other.evaluate(async name => { await testShow(name, testWith(name)); const h = WaffleNavHost, dt = new DataTransfer(); h.select(h.doc().items.map(i => i.id));
      document.body.dispatchEvent(new ClipboardEvent("copy", {clipboardData: dt, bubbles: true, cancelable: true})); return dt.getData("text/plain"); }, name);
    await other.context().close();
    assert.ok(text, "copied");
    await page.evaluate(async ([name, text]) => { await testShow(name); const h = WaffleNavHost; h.canvas().focus(); const dt = new DataTransfer(); dt.setData("text/plain", text);
      document.body.dispatchEvent(new ClipboardEvent("paste", {clipboardData: dt, bubbles: true, cancelable: true})); }, [name, text]);
    await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
    await click(page);
  },
  "a layout block": (page, name) => page.evaluate(async name => {
    const p = testBare(), from = testWith(name), items = from.documents.find(d => d.kind === "pcb").items, used = new Set(items.map(i => i.def));
    await testShow(name, p); await WaffleLazy.need(["WaffleBlocks", "WafflePalettePersonal"]);
    const h = WaffleNavHost, block = {format: "waffle-block", version: 2, name: "Block", size: [30, 30], items, library: from.library.filter(d => used.has(d.id))};
    await WaffleLazy.forContent(h.project(), {documents: [{kind: "pcb", items: block.items}], library: block.library});
    const plan = WaffleBlocks.prepare(h.project(), block, [10, 10]);
    if (h.edit(() => { h.project().library.push(...plan.library); h.doc().items.push(...plan.items); }, "Block", [{doc: h.doc(), items: plan.items}, {library: plan.library}]) === false) throw Error("refused: " + document.getElementById("status").textContent);
  }, name),
  "a parked draft opened": async (page, name, fresh) => {
    const other = await fresh(), project = await other.evaluate(async name => {
      const h = WaffleNavHost; await testShow(name, testWith(name)); await WaffleLazy.need(["WaffleRevisions", "WaffleRevisionsUI", "WaffleRevisionStore"]);
      await WaffleRevisionsUI.newFrom({}, null); await WaffleRevisionsUI.newFrom({}, null);
      const bare = testBare(), gone = new Set(testWith(name).library.map(d => d.id)); for (const d of bare.library) gone.delete(d.id);
      if (h.edit(() => { const p = h.project(); for (const d of p.documents) { d.items = []; delete d.channelGroups; } p.library = p.library.filter(d => !gone.has(d.id)); }, "Clear") === false) throw Error("not cleared");
      return JSON.parse(JSON.stringify(h.project()));
    }, name);
    await other.context().close();
    await page.evaluate(async ([name, p]) => { await testShow(name, p); if (testHolds(name)) throw Error("the open draft has none"); await WaffleLazy.need("WaffleRevisionsUI");
      const h = WaffleNavHost, ref = h.project().revisions.find(r => r.status !== "released" && r.id !== h.project().revision?.id);
      if (!await WaffleRevisionsUI.switchDraft({}, ref.letter)) throw Error("not opened: " + document.getElementById("status").textContent); }, [name, project]);
  },
  // (A session loads the code of everything the others can bring: their edits are applied as they come.)
  "a collaborator's edit": (page, name) => page.evaluate(async name => {
    await testShow(name); await WaffleLazy.need("WaffleCollabPresence"); await WaffleCollabLive.start("local");
    const h = WaffleNavHost, p = h.project();
    h.derive(() => testContent[name].put(p), {touched: [...p.documents.map(doc => ({doc, items: doc.items, fields: true})), {library: true}], persistDerived: true});
  }, name)
};
// (Groups are not copied, a script makes no polygon, and a block's teardrops do not know their track by its new id.)
const skipped = (way, {name, kind, alone}) => (way === "a paste from another window" || way === "a script") && alone || way === "a script" && name === "polygon" || way === "a layout block" && (kind !== "pcb" || name.startsWith("teardrop"));
async function click(page, dx = 0) {
  const box = await page.evaluate(() => { const r = WaffleNavHost.canvas().getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
  box[0] += dx;
  await page.mouse.move(box[0] - 9, box[1]); await page.mouse.move(...box); await page.mouse.down(); await page.mouse.up();
}

(async () => {
  const browser = await chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {}), faults = [];
  const fresh = async blocked => {
    const page = await (await browser.newContext({viewport: {width: 1300, height: 850}})).newPage();
    page.setDefaultTimeout(30000);
    await page.addInitScript(() => { if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})); });
    if (blocked) await page.route(url => url.pathname.endsWith(blocked.file), route => blocked.open ? route.continue() : route.abort());
    await page.goto(pathToFileURL(path.join(TREE, "app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(setup, {joint, drops});
    return page;
  };
  const test = async (name, blocked, run) => {
    if (only && !name.includes(only)) return;
    const page = await fresh(blocked);
    try { await run(page); console.log("ok - " + name); }
    catch (error) { faults.push(name); console.log("FAIL - " + name + ": " + error.message.split("\n").slice(0, 12).join("\n    ")); }
    finally { await page.context().close(); }
  };
  try {
    const first = await fresh(), contents = await first.evaluate(() => Object.entries(testContent).map(([name, {kind, alone}]) => ({name, kind, alone})));
    assert.deepEqual(await first.evaluate(() => testCode()), [], "none of the code is there at the start");
    await first.context().close();
    for (const [way, bring] of Object.entries(WAYS)) for (const content of contents) if (!skipped(way, content)) await test(way + ": " + content.name, null, async page => {
      await bring(page, content.name, fresh);
      const r = await page.evaluate(name => ({holds: testHolds(name), ...testEdit()}), content.name);
      assert.ok(r.holds, "the content is in the design (" + r.said + ")"); assert.ok(r.made, "the next edit is made: " + r.said);
    });
    await test("a dynamic connector placed from a library", null, async page => {
      await page.evaluate(async () => { await testShow("dynamic connector"); WaffleNavHost.placeDef(testWith("dynamic connector").library.find(d => d.id === "dy"), "schematic"); });
      await click(page); // (It may come before the code has: the click is kept.)
      await page.waitForFunction(() => testHolds("dynamic connector"));
      assert.ok((await page.evaluate(() => testEdit())).made);
    });

    // ---- A file that cannot be loaded
    const blocked = {file: "/teardrops.js", open: false};
    await test("the code of teardrops cannot be loaded", blocked, async page => {
      const at = () => page.evaluate(() => { const d = WaffleNavHost.doc(), t = d.items.find(i => i.teardrop); return t && {id: t.id, x: Math.min(...t.points.map(p => p[0]))}; });
      const move = () => page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), said = document.getElementById("status"); said.textContent = "";
        const r = h.edit(() => { for (const i of d.items) if (i.id === "v1") i.x += 1; else if (i.id === "t1") i.points = i.points.map(([x, y]) => [x + 1, y]); }, "Move", d.items.filter(i => i.id === "v1" || i.id === "t1"));
        return new Promise(done => setTimeout(() => done({made: r !== false, said: said.textContent}), 0)); });
      await page.evaluate(name => testShow(name, testWith(name)), "teardrop with settings");
      const start = await at();
      const one = await move(); assert.ok(one.made, one.said); assert.match(one.said, /Teardrop shapes did not follow this edit/);
      assert.deepEqual(await at(), start, "it stays where it was, with its settings");
      const two = await move(); assert.ok(two.made); assert.doesNotMatch(two.said, /did not follow/, "said once");
      // The code can be loaded again: an edit of something else brings the whole board up to date, in one step.
      blocked.open = true;
      await page.evaluate(async () => { try { await WaffleLazy.need("WaffleTeardrops"); } catch { await WaffleLazy.need("WaffleTeardrops"); } });
      const steps = await page.evaluate(() => { const h = WaffleNavHost, n = h.undoSteps().history.length, v = {id: "far", kind: "via", x: 40, y: 40, diameter: 1, drill: .5, net: "", layer: "Multi"}; h.edit(() => h.doc().items.push(v), "Add", [v]); return h.undoSteps().history.length - n; });
      assert.equal(steps, 1); assert.ok((await at()).x > start.x + 1, "the teardrop stands on its via again");
      await page.evaluate(() => WaffleNavHost.act("undo")); assert.deepEqual(await at(), start, "and is taken back with that edit");
    });
    await test("a refused paste stays in the hand as it was", null, async page => {
      await page.evaluate(async () => {
        const name = "teardrop with settings", from = testWith(name).documents.find(d => d.kind === "pcb"), h = WaffleNavHost;
        await testShow(name); await WaffleLazy.need(["WafflePastePlan", "WaffleTeardrops"]);
        h.placePlan(WafflePastePlan.prepare(h.project(), h.doc(), {kind: "pcb", doc: from.id, items: from.items, library: [], origin: [5, 5]}, h.defs()));
        WaffleLazy.release("WaffleTeardrops"); // (The last net: nothing in the app lets this code go.)
      });
      const now = () => page.evaluate(() => { const h = WaffleNavHost, v = h.doc().items.find(i => i.kind === "via"); return {tool: h.tool(), n: h.doc().items.length, at: v && [v.x, v.y]}; });
      await click(page);
      assert.deepEqual(await now(), {tool: "paste", n: 0, at: undefined}, "refused, and still held");
      await page.waitForFunction(() => globalThis.WaffleTeardrops);
      await click(page, 80);
      const end = await now(), at = await page.evaluate(() => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(); return h.view().screenToWorld([r.width / 2 + 80, r.height / 2]); });
      assert.deepEqual([end.tool, end.n], ["select", 3]);
      assert.ok(Math.hypot(end.at[0] - at[0], end.at[1] - at[1]) < 3, "it lands at the pointer: " + JSON.stringify([end.at, at]));
    });
    assert.deepEqual(faults, []);
    console.log("PASS commit-loading");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
