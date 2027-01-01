"use strict";
// Two editors of one live session that change the same board at the same moment, and both settle what follows
// (app/kernel/transactions/commit.js): a dimension between two vias, one moved by each; a channel and its linked copy;
// and a three-way Git merge (WaffleMergeUI -> WaffleProposal.ready/applyReviewed -> WaffleCommit) applied into a fresh page
// without follower code loaded and into the live session (settling dimension, teardrops, linked channel and generic
// definition in one undo step, converging on the guest, and undoing/redoing cleanly).
//   node tests/project/browser-collab-settle.cjs   (playwright-core; CHROME=… optional)
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
let chromium;
try { ({chromium} = require("../support/playwright.cjs")); } catch { console.log("SKIP: needs playwright-core"); process.exit(0); }
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "fab-outputs", "connectivity", "rules", "router", "teardrops", "generic-definitions"])
  require(appFile(m + ".js"));
const P = require(path.join(__dirname, "../../scripts/perf-collab.cjs"));
const clone = v => JSON.parse(JSON.stringify(v));

const via = (id, x, net = "") => ({id, kind: "via", x, y: 10, diameter: .6, drill: .3, net, layer: "Multi"});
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

    // ---- Git merge with followers (fresh page loading + live collaboration)
    const genDef = {id: "g1", name: "GenR", prefix: "R",
      symbol: {pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []},
      footprint: {name: "0603", pads: [{number: "1", x: -.8, y: 0, w: .8, h: .9, shape: "rect", layer: "Top"}, {number: "2", x: .8, y: 0, w: .8, h: .9, shape: "rect", layer: "Top"}], shapes: []}};
    genDef.generic = {family: "resistor", digest: WaffleGenericDefinitions.digestOf(genDef)};
    const baseMerge = Waffle.validate({
      format: "atrium", version: 1, id: "merge-settle", name: "MergeSettle",
      documents: [
        {id: "board", kind: "pcb", name: "Board", grid: .5, outline: [[0, 0], [90, 0], [90, 60], [0, 60]], notes: [],
         items: [via("v1", 10), via("v2", 30),
           {id: "dim", kind: "graphic", layer: "Mechanical 1", width: .1, points: [[10, 10], [30, 10]],
            dimension: {type: "aligned", offset: 3, refs: [{id: "v1"}, {id: "v2"}], anchor: [[10, 10], [30, 10]]}},
           via("v4", 60, "N"), {id: "t1", kind: "track", layer: "Top", width: .3, net: "N", points: [[60, 10], [72, 10]]},
           {id: "gp1", kind: "part", def: "g1", ref: "R99", value: "1k", x: 45, y: 40, angle: 0, layer: "Top", pinNets: {}}]},
        {id: "sheet", kind: "schematic", name: "Amps", grid: 2.54, outline: [], notes: [],
         items: [frame("f1", 0), frame("f2", 50.8), part("a1", "R1_CH1", 10.16), part("a2", "R1_CH2", 60.96)],
         channelGroups: [{id: "g", prefix: "CH", channels: [channel(1, "master", "a1"), channel(2, "linked", "a2")]}]}
      ],
      library: [design.library[0], genDef]
    });
    const baseBoard = baseMerge.documents.find(d => d.id === "board");
    WaffleTeardrops.apply(baseBoard, WaffleTeardrops.plan(baseBoard, new Map(baseMerge.library.map(d => [d.id, d])), {}));
    // 1. Fresh page without follower code loaded: merge brings teardrops, dimension and channels; P.ready loads them.
    {
      const ctx = await browser.newContext({viewport: {width: 1300, height: 850}}), page = await ctx.newPage(), errs = [];
      page.on("pageerror", e => errs.push(e.message));
      await page.addInitScript(() => { if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})); });
      await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
      await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
      const bare = Waffle.validate({format: "atrium", version: 1, id: "merge-fresh", name: "MergeSettle",
        documents: [{id: "board", kind: "pcb", name: "Board", grid: .5, outline: [[0, 0], [90, 0], [90, 60], [0, 60]], notes: [], items: []},
          {id: "sheet", kind: "schematic", name: "Amps", grid: 2.54, outline: [], notes: [], items: []}], library: []});
      const theirs = clone(baseMerge); theirs.id = "merge-fresh";
      const tb = theirs.documents.find(d => d.id === "board");
      tb.items.find(i => i.id === "v1").x = 14; tb.items = tb.items.filter(i => i.id !== "t1");
      await page.evaluate(async ({bare, theirs}) => {
        await WaffleNavHost.openProject(bare, {copy: true, dirty: false});
        if (globalThis.WaffleTeardrops || globalThis.WaffleSchChannels) throw Error("follower code was already loaded");
        await WaffleLazy.need(["WaffleMergeUI", "WaffleFolderProjectUI"]);
        await WaffleMergeUI.open(WaffleNavHost, {base: bare, ours: JSON.parse(JSON.stringify(WaffleNavHost.project())), theirs,
          active: () => true, folder: {}, verifyStages: async () => {}});
      }, {bare, theirs});
      const dlg = page.locator("dialog[open]").last();
      await dlg.getByRole("button", {name: /Apply/i}).click(); await dlg.waitFor({state: "detached"});
      const r = await page.evaluate(() => {
        const h = WaffleNavHost, p = h.project(), b = p.documents.find(d => d.id === "board"), s = p.documents.find(d => d.id === "sheet"), a1 = s.items.find(i => i.id === "a1");
        h.selectDocument("sheet"); const edited = h.edit(() => { a1.value = "2k2"; }, "Edit master", [a1]) !== false;
        return {dim: b.items.find(i => i.id === "dim")?.points, drops: b.items.filter(i => i.teardrop).length, edited,
          values: ["a1", "a2"].map(id => s.items.find(i => i.id === id)?.value), loaded: [!!globalThis.WaffleTeardrops, !!globalThis.WaffleSchChannels, !!globalThis.WafflePCBDraw]};
      });
      assert.deepEqual(r.loaded, [true, true, true]); assert.deepEqual(r.dim, [[14, 10], [30, 10]]);
      assert.equal(r.drops, 0); assert.ok(r.edited); assert.deepEqual(r.values, ["2k2", "2k2"]); assert.deepEqual(errs, []);
      await ctx.close();
    }
    // 2. Live collaboration session: host applies a three-way Git merge; followers settle in one step and guest converges.
    {
      const ours = clone(baseMerge), theirs = clone(baseMerge), ob = ours.documents.find(d => d.id === "board");
      ob.items.find(i => i.id === "v2").x = 35; ob.items.find(i => i.id === "dim").points = [[10, 10], [35, 10]]; ob.items.find(i => i.id === "dim").dimension.anchor = [[10, 10], [35, 10]];
      const tb = theirs.documents.find(d => d.id === "board"), ts = theirs.documents.find(d => d.id === "sheet");
      tb.items.find(i => i.id === "v1").x = 15; tb.items.find(i => i.id === "dim").points = [[15, 10], [30, 10]]; tb.items.find(i => i.id === "dim").dimension.anchor = [[15, 10], [30, 10]];
      tb.items = tb.items.filter(i => i.id !== "t1" && i.id !== "gp1"); ts.items.find(i => i.id === "a1").value = "4k7";
      const ms = await P.serve(JSON.stringify(ours)), murl = "http://127.0.0.1:" + ms.address().port;
      try {
        const m = await P.session(browser, murl, "local", null), msides = [m.host, m.guest];
        const snap = () => Promise.all(msides.map(p => p.evaluate(() => JSON.stringify({
          docs: WaffleNavHost.project().documents.map(d => [...d.items].sort((a, b) => a.id < b.id ? -1 : 1)),
          lib: WaffleNavHost.project().library.map(d => d.id).sort()
        }, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v))));
        const mquiet = async () => {
          let last, same = 0;
          for (let n = 0; n < 100 && same < 6; n++) { await new Promise(r => setTimeout(r, 250)); const now = await snap(); same = now[0] === now[1] && now[0] === last ? same + 1 : 0; last = now[0]; }
          assert.ok(same >= 6, "host and guest converge after Git merge"); return JSON.parse(last);
        };
        const beforeUndo = await m.host.evaluate(() => WaffleNavHost.undoSteps().history.length);
        await m.host.evaluate(async ({base, theirs}) => {
          await WaffleLazy.need(["WaffleMergeUI", "WaffleFolderProjectUI"]);
          await WaffleMergeUI.open(WaffleNavHost, {base, ours: JSON.parse(JSON.stringify(WaffleNavHost.project())), theirs,
            active: () => true, folder: {}, verifyStages: async () => {}});
        }, {base: baseMerge, theirs});
        const dlg = m.host.locator("dialog[open]").last();
        await dlg.getByRole("button", {name: /Apply/i}).click();
        const ask = m.host.getByRole("dialog", {name: /^Apply with \d+ conflicts? unresolved\?$/});
        await Promise.race([ask.waitFor(), dlg.waitFor({state: "detached"})]);
        if (await ask.count()) await ask.getByRole("button", {name: "Apply", exact: true}).click();
        await m.host.waitForFunction(() => !document.querySelector("dialog[open]"));
        assert.equal(await m.host.evaluate(() => WaffleNavHost.undoSteps().history.length), beforeUndo + 1);
        const merged = await mquiet(), mitems = merged.docs.flat(), mof = id => mitems.find(i => i.id === id);
        assert.deepEqual([mof("v1").x, mof("v2").x], [15, 35]); assert.deepEqual(mof("dim").points, [[15, 10], [35, 10]]);
        assert.equal(mitems.filter(i => i.teardrop).length, 0); assert.deepEqual([mof("a1").value, mof("a2").value], ["4k7", "4k7"]);
        assert.ok(!merged.lib.includes("g1"));
        await m.host.evaluate(() => WaffleNavHost.act("undo"));
        const undone = await mquiet(); assert.ok(undone.lib.includes("g1") && undone.docs.flat().some(i => i.teardrop) && undone.docs.flat().find(i => i.id === "a2").value === "10k");
        await m.host.evaluate(() => WaffleNavHost.act("redo")); assert.deepEqual(await mquiet(), merged);
        assert.deepEqual(m.errors, []);
      } finally { ms.close(); }
    }

    // 3. Real-consumer editor.js gates: keeper.documents cross-doc lock refusal, multi-doc undo lock refusal,
    //    and live branch-switch refusal.
    {
      const ctx = await browser.newContext({viewport: {width: 1300, height: 850}}), page = await ctx.newPage(), errs = [];
      page.on("pageerror", e => errs.push(e.message));
      await page.addInitScript(() => { if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})); });
      await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
      await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
      const res = await page.evaluate(async proj => {
        await WaffleLazy.need("WaffleUndoStore");
        const h = WaffleNavHost, KH = WaffleKernelHost, status = () => document.querySelector("#status")?.textContent || "";
        await h.openProject(proj, {copy: true, dirty: false});
        h.selectDocument("sheet");
        const p = h.project(), sch = p.documents.find(d => d.id === "sheet"), pcb = p.documents.find(d => d.id === "board");
        const a1 = sch.items.find(i => i.id === "a1"), v1 = pcb.items.find(i => i.id === "v1");
        const lockedDocs = new Set(["board"]);
        let liveOn = false;
        const prior = KH.provide("collab", {
          guardDocument: id => lockedDocs.has(id) ? "Held by Peer on " + id : "",
          isDocumentBlocked: id => lockedDocs.has(id),
          lockingActive: () => lockedDocs.size > 0,
          liveActive: () => liveOn
        });
        try {
          // (a) Cross-doc edit declared on unlocked sheet mutating locked board -> refused & rolled back atomically.
          const a1Before = a1.value, v1Before = v1.x;
          const crossOk = h.edit(() => { a1.value = "99k"; v1.x = 77; }, "Cross-doc edit", [a1]);
          const crossStatus = status();
          const crossState = [crossOk, a1.value, v1.x, crossStatus];

          // (b) Multi-doc undo refusal: perform an unlocked edit touching both sheet and board, then lock board and Undo from sheet.
          lockedDocs.clear();
          const multiOk = h.edit(() => { a1.value = "47k"; v1.x = 22; }, "Multi-doc edit", [{doc: sch, items: [a1]}, {doc: pcb, items: [v1]}]);
          lockedDocs.add("board");
          h.selectDocument("sheet");
          await h.act("undo");
          const undoStatus = status();
          const undoBlockedState = [multiOk !== false, a1.value, v1.x, undoStatus];

          // Unlock board, undo, then fork a branch so WaffleUndoStore has a branch tip.
          lockedDocs.clear();
          await h.act("undo");
          const undoneOk = [a1.value === a1Before, v1.x === v1Before];
          h.edit(() => { a1.value = "2k2"; }, "Fork branch", [a1]);
          const tip = WaffleUndoStore.branches().at(-1)?.trees?.at(-1);

          // (c) Live branch-switch refusal: with liveActive() === true, historyGo(0, tip) refuses and keeps current branch.
          liveOn = true;
          h.historyGo(0, tip);
          const branchStatus = status();
          const branchRefusedState = [!!tip, a1.value, v1.x, branchStatus];
          return {crossState, undoBlockedState, undoneOk, branchRefusedState};
        } finally {
          KH.provide("collab", prior);
        }
      }, design);
      assert.equal(res.crossState[0], false, "cross-doc edit mutating locked board is refused");
      assert.deepEqual(res.crossState.slice(1, 3), ["10k", 10], "both unlocked sheet and locked board rolled back atomically");
      assert.match(res.crossState[3], /Held by Peer on board/, "status reports lock refusal reason");
      assert.equal(res.undoBlockedState[0], true, "control: unlocked multi-doc edit succeeds");
      assert.deepEqual(res.undoBlockedState.slice(1, 3), ["47k", 22], "multi-doc undo refused while board is locked");
      assert.match(res.undoBlockedState[3], /Held by Peer on board/, "multi-doc undo refusal names locked board");
      assert.deepEqual(res.undoneOk, [true, true], "multi-doc undo succeeds once board is unlocked");
      assert.equal(res.branchRefusedState[0], true, "branch tip created for live branch-switch test");
      assert.deepEqual(res.branchRefusedState.slice(1, 3), ["2k2", 10], "live branch switch leaves current branch unchanged");
      assert.match(res.branchRefusedState[3], /Leave the live session before switching history branches/, "live branch switch refusal message shown");
      assert.deepEqual(errs, []);
      await ctx.close();
    }
    console.log("PASS browser-collab-settle");
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
