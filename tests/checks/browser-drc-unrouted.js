"use strict";
// Online Un-Routed Net in the editor: the board worker leaves it out (its requests say unrouted: false) and the
// findings come from the editor's connectivity of the whole board, the pass that finds the board's shorts. They
// follow the board worker's other net-wide findings, in the connectivity's airwire order, and keep that order
// across edits elsewhere. The pass runs for Un-Routed Net alone (Short-Circuit off online) and not at all with
// both off. A Manual DRC shows its own un-routed findings once, and the edit after it the editor's.
// The certificate store is asked for once the findings that wait for that connectivity are current.
// A drag, and painting a pane, read no copper and publish nothing.
// Run: node tests/checks/browser-drc-unrouted.js
const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 900}}), errors = [];
  page.setDefaultTimeout(20000);
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleChecks", "WaffleDesignQueryRecord"]);
      const h = WaffleNavHost, R = WaffleRules, Q = WaffleDesignQueryRecord.selector, p = Waffle.project("Un-routed", []);
      const t = (id, net, pts) => ({id, kind: "track", layer: "Top", net, width: .2, points: pts});
      const board = {...Waffle.sheet("pcb", "Un-routed board"), id: "unrouted-board", outline: [[-2, -2], [40, -2], [40, 30], [-2, 30]],
        items: [t("a1", "N1", [[0, 0], [2, 0]]), t("a2", "N1", [[6, 0], [8, 0]]), t("a3", "N1", [[12, 0], [14, 0]]),
          t("b1", "N2", [[0, 6], [2, 6]]), t("b2", "N2", [[6, 6], [8, 6]]),
          t("l1", "LONG1", [[0, 12], [30, 12]]), t("l2", "LONG2", [[0, 18], [32, 18]])]};
      p.documents = [board];
      WaffleDRCView.setEnabled(false);
      await h.replaceProject(p, {force: true, dirty: false});
      const b = h.doc(), rules = R.create({clearance: .15});
      rules.list.push({id: "len", type: "length", name: "MaxLength", enabled: true, priority: 1, scope: Q("all"), min: 0, max: 25});
      h.edit(() => R.store(b, h.project(), rules));
      // Connectivity passes started by the design rule view (the ratsnest's own are not counted).
      await WaffleLazy.need("WaffleConnectivityLive");
      const L = WaffleConnectivityLive;
      window.passes = 0;
      globalThis.WaffleConnectivityLive = Object.freeze({...L, stages(...args) { if (/drc-view/.test(new Error().stack)) window.passes++; return L.stages(...args); }});
      WaffleDRCView.setEnabled(true);
    });
    const settle = () => page.waitForFunction(() => WaffleDRCView.status() === null && WaffleChecks.meta("unrouted-board", "drc")?.pending === false);
    // The board's net-wide findings as published: their types in order, and the un-routed ones' titles.
    const netWide = () => page.evaluate(() => {
      const list = WaffleChecks.violations({doc: "unrouted-board", source: "drc-net"}).map(v => v.raw);
      return {types: list.map(v => v.type), unrouted: list.filter(v => v.type === "unrouted").map(v => v.title + "|" + v.id + "|" + v.otherId)};
    });
    const batchUnrouted = () => page.evaluate(() => {
      const h = WaffleNavHost, b = h.doc();
      return WaffleDRC.batch(b, h.defs(), WaffleRules.stored(b, h.project()), {project: h.project()}).violations
        .filter(v => v.type === "unrouted").map(v => v.title + "|" + v.id + "|" + v.otherId);
    });
    const edit = (id, pts) => page.evaluate(([id, pts]) => { const h = WaffleNavHost; h.edit(() => { h.doc().items.find(i => i.id === id).points = pts; }); }, [id, pts]);
    const afterOthers = r => { const first = r.types.indexOf("unrouted"); return first >= 0 && r.types.slice(first).every(t => t === "unrouted") && r.types.slice(0, first).length > 0; };
    await page.evaluate(() => WaffleNavHost.edit(() => {}));
    await settle();
    let r = await netWide();
    assert.ok(afterOthers(r), "un-routed findings follow the other net-wide findings: " + r.types.join(","));
    assert.equal(r.unrouted.length, 3, "two airwires of N1 and one of N2");
    await page.evaluate(() => WaffleLazy.need("WaffleDRC"));
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "the editor's un-routed findings are the batch check's");
    const order = r.unrouted;
    // An edit of another net: the length finding is checked again (it moves to the end of the worker's), the
    // un-routed findings keep their order after it.
    await edit("l1", [[0, 12], [31, 12]]);
    await settle();
    r = await netWide();
    assert.ok(afterOthers(r), "after an edit elsewhere: " + r.types.join(","));
    assert.deepEqual(r.unrouted, order, "the un-routed findings keep their order");
    // Joining N1's first two tracks: one airwire less.
    await edit("a2", [[2, 0], [8, 0]]);
    await settle();
    r = await netWide();
    assert.ok(afterOthers(r));
    assert.equal(r.unrouted.length, 2);
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "after joining two tracks");
    // Short-Circuit off online: the pass still runs, for Un-Routed Net.
    const off = types => page.evaluate(types => { const h = WaffleNavHost, b = h.doc(); h.edit(() => { b.ruleCheckSelection = {...(b.ruleCheckSelection || {}), online: types}; }); }, types);
    await off(["short"]); await settle();
    let passes = await page.evaluate(() => window.passes);
    await edit("b2", [[2, 6], [8, 6]]); await settle();
    r = await netWide();
    assert.ok(await page.evaluate(() => window.passes) > passes, "a connectivity pass for Un-Routed Net alone");
    assert.equal(r.unrouted.length, 1, "N2 joined");
    // Both off: no pass, and no un-routed finding.
    await off(["short", "unrouted"]); await settle();
    passes = await page.evaluate(() => window.passes);
    await edit("a3", [[8, 0], [14, 0]]); await settle();
    r = await netWide();
    assert.equal(await page.evaluate(() => window.passes), passes, "no connectivity pass with both off");
    assert.equal(r.unrouted.length, 0);
    // A Manual DRC: its un-routed findings, once; the next edit's are the editor's again.
    await off([]); await edit("a3", [[12, 0], [14, 0]]); await settle();
    await page.evaluate(() => WaffleDRCView.run());
    await settle();
    r = await netWide();
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "a Manual DRC shows each un-routed finding once");
    await edit("l2", [[0, 18], [33, 18]]); await settle();
    r = await netWide();
    assert.ok(afterOthers(r), "the edit after a Manual DRC: " + r.types.join(","));
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "and its un-routed findings once");
    await refillWindow(page);
    await lateArrivals(page);
    await storeAfterConnectivity(page);
    await quietBoard(page);
    assert.deepEqual(errors, []);
    console.log("PASS online Un-Routed Net from the editor's connectivity: after the other net-wide findings, in order across edits");
  } finally { await page.close(); }
}

// Between an edit and its refill the editor's connectivity reads the copper as stored, so a pour join the refill
// will make shows as an un-routed connection, as the ratsnest draws it, until the refill lands. The live refill is
// held (live pours off) for the edit and let go after it: it lands as copper only, as the live worker's commit
// does, with no edit of the board's objects. Every net-wide publication of the board's findings (not a pending
// one) equals a fresh full check of the board at that moment; one of them, in the window, has the connection;
// the last, after the refill, has none. (Main keeps the connection after the refill.) The edit moves track X out
// of a hole of the GND pour and a GND track into it.
async function refillWindow(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePolygonPour", "WaffleDRC"]);
    const h = WaffleNavHost, p = Waffle.project("Refill window", []), PP = WafflePolygonPour;
    const t = (id, net, pts, width = .3) => ({id, kind: "track", layer: "Top", net, width, points: pts});
    const board = {...Waffle.sheet("pcb", "Refill board"), id: "refill-board", outline: [[0, 0], [30, 0], [30, 20], [0, 20]],
      items: [t("g1", "GND", [[3, 3], [6, 3]]), t("g2", "GND", [[3, 16], [6, 16]]), t("x", "N1", [[12, 10], [18, 10]], .6)]};
    p.documents = [board];
    WaffleDRCView.setEnabled(false);
    await h.replaceProject(p, {force: true, dirty: false});
    const b = h.doc();
    h.edit(() => { b.items.push(PP.make([[1, 1], [29, 1], [29, 19], [1, 19]], {id: "gnd", net: "GND", layer: "Top", clearance: .5})); });
    h.edit(() => PP.apply(b, h.defs(), {project: h.project()}));
    // Each net-wide publication of this board, beside a fresh full check's un-routed findings at that moment.
    const K = WaffleChecks, key = v => v.title + "|" + v.id + "|" + v.otherId;
    window.windowLog = [];
    globalThis.WaffleChecks = Object.freeze({...K, publish(scope, source, raw, ...rest) {
      if (scope === "refill-board" && source === "drc-net") {
        const d = h.doc(), fresh = WaffleDRC.batch(d, h.defs(), WaffleRules.stored(d, h.project()) || WaffleRules.defaults(), {project: h.project(), types: ["unrouted"]}).violations;
        // (a publication while the board's check is on its way, pending, holds no net-wide finding)
        if (!K.meta("refill-board", "drc")?.pending) windowLog.push({published: (raw || []).filter(v => v.type === "unrouted").map(key).sort(), fresh: fresh.map(key).sort()});
      }
      return K.publish(scope, source, raw, ...rest);
    }});
    window.restorePublish = () => { globalThis.WaffleChecks = K; };
    WaffleDRCView.setEnabled(true);
  });
  const settled = () => page.waitForFunction(() => WaffleDRCView.status() === null && !WafflePolygonPour.live?.busy && !WafflePolygonPour.tiles?.busy &&
    WaffleChecks.meta("refill-board", "drc")?.pending === false);
  await settled();
  await page.evaluate(() => { const h = WaffleNavHost, b = h.doc(); windowLog.length = 0; WafflePolygonPour.live.setMode("manual"); h.edit(() => {
    b.items.find(i => i.id === "x").points = [[20, 4], [26, 4]];
    b.items.find(i => i.id === "g2").points = [[13, 10], [17, 10]];
  }); });
  await settled();
  const inWindow = await page.evaluate(() => windowLog.slice());
  assert.ok(inWindow.some(e => e.published.some(k => k.startsWith("Net GND "))), "in the window, g2 is not yet joined: " + JSON.stringify(inWindow));
  // The refill lands: live pours on again refill the stale pour, a copper-only commit.
  await page.evaluate(() => { WafflePolygonPour.live.setMode("live"); });
  await page.waitForFunction(() => WafflePolygonPour.live.busy, null, {timeout: 5000}).catch(() => {});
  await settled();
  await page.waitForTimeout(1500);
  await settled();
  const log = await page.evaluate(() => { restorePublish(); return windowLog; });
  log.forEach((e, n) => assert.deepEqual(e.published, e.fresh, "publication " + n + " equals a fresh full check of the board then"));
  assert.ok(log.length > inWindow.length, "a publication after the refill landed");
  assert.deepEqual(log.at(-1).published, [], "once the refill has landed (copper only) no connection is un-routed");
  console.log("refill window: " + log.length + " net-wide publications, " + log.filter(e => e.published.length).length + " with the connection the refill then joined");
}

// A pour verdict can turn current with no edit: the rule query module the pour's scoped Clearance rule needs
// loads, the pour engine arrives, a folder project's members become ready (the editor draws the board again,
// moduleLoaded()). Each time the board's shorts and un-routed nets follow at once, without an edit: the copper
// the editor's connectivity reads is part of what the pass was due on. Two GND vias joined by a pour; while the
// verdict is not current the connectivity drops the join ("Net GND between Via and Via"), and once it is current
// again the finding goes. The same with the board in an inactive pane, a schematic in the active one: a module
// that loads paints only the active pane, and a folder project's member read in the background paints none. A
// member that is ready during a drag is followed once the drag is cancelled.
async function lateArrivals(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePolygonPour", "WaffleDRC", "WaffleDesignQuery", "WaffleDesignQueryRecord"]);
    const h = WaffleNavHost, R = WaffleRules, Q = WaffleDesignQueryRecord.selector, P = WafflePolygonPour, p = Waffle.project("Late arrivals", []);
    const via = (id, x, y, net) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .8, drill: .3});
    const board = {...Waffle.sheet("pcb", "Late board"), id: "late-board", outline: [[0, 0], [50, 0], [50, 40], [0, 40]],
      items: [P.make([[1, 1], [30, 1], [30, 30], [1, 30]], {id: "fill", net: "GND", layer: "Top", removeDeadCopper: false}), via("a", 7, 7, "GND"), via("b", 20, 20, "GND"),
        via("c", 40, 35, "SIG"), via("d", 45, 35, "SIG"), {id: "t1", kind: "track", layer: "Top", net: "SIG", width: .2, points: [[40, 35], [45, 35]]}]};
    p.documents = [board, {...Waffle.sheet("schematic", "Late sheet"), id: "late-sheet"}];
    WaffleDRCView.setEnabled(false);
    await h.replaceProject(p, {force: true, dirty: false});
    const b = h.doc(), rules = R.create();
    rules.list.push({id: "sc", type: "clearance", name: "Scoped", enabled: true, priority: 1, scope: Q("net", "SIG"), scope2: Q("all"), gap: .25});
    h.edit(() => R.store(b, h.project(), rules));
    h.edit(() => P.apply(b, h.defs(), {project: h.project()}));
    WaffleDRCView.setEnabled(true);
  });
  const settle = () => page.waitForFunction(() => WaffleDRCView.status() === null && WaffleChecks.meta("late-board", "drc")?.pending === false && !WafflePolygonPour.live?.busy);
  const unrouted = () => page.evaluate(() => WaffleChecks.violations({doc: "late-board", source: "drc-net"}).map(v => v.raw).filter(v => v.type === "unrouted").map(v => v.title));
  const fresh = () => page.evaluate(() => { const h = WaffleNavHost, b = h.docById("late-board");
    return WaffleDRC.batch(b, h.defs(), WaffleRules.stored(b, h.project()), {project: h.project(), types: ["unrouted"]}).violations.map(v => v.title); });
  const edit = width => page.evaluate(width => { const h = WaffleNavHost; h.edit(() => { h.docById("late-board").items.find(i => i.id === "t1").width = width; }); }, width);
  const until = async (want, what) => {
    for (let k = 0; k < 100 && JSON.stringify(await unrouted()) !== JSON.stringify(want); k++) await page.waitForTimeout(100);
    assert.deepEqual(await unrouted(), want, what);
  };
  await settle();
  assert.deepEqual(await unrouted(), [], "the pour joins the vias");
  const cases = [
    ["the rule query module loads", () => {
      const L = WaffleLazy; window.lateDQ = globalThis.WaffleDesignQuery; delete globalThis.WaffleDesignQuery;
      WaffleKernelHost.provide("designQuery", null);
      let release; const held = new Promise(r => { release = r; }); window.lateRelease = release;
      globalThis.WaffleLazy = {...L, need: n => (Array.isArray(n) ? n : [n]).includes("WaffleDesignQuery") ? held.then(() => L.need(n)) : L.need(n)};
      window.lateRestore = () => { globalThis.WaffleDesignQuery = window.lateDQ; WaffleKernelHost.provide("designQuery", window.lateDQ); globalThis.WaffleLazy = L; release(); };
    }],
    ["the pour engine arrives", () => {
      const P = WafflePolygonPour; globalThis.WafflePolygonPour = Object.freeze({...P, contactRegions: undefined, inspectCopper: undefined});
      window.lateRestore = () => { globalThis.WafflePolygonPour = P; WaffleNavHost.moduleLoaded("WafflePolygonPour"); };
    }],
    ["a folder project's members become ready", () => {
      const P = WafflePolygonPour, inspect = P.inspectCopper;
      globalThis.WafflePolygonPour = Object.freeze({...P, inspectCopper: (...a) => ({...inspect(...a), state: "pending", regions: []}), contactRegions: () => []});
      window.lateRestore = () => { globalThis.WafflePolygonPour = P; WaffleNavHost.moduleLoaded(); };
    }],
    ["a member read in the background, with nothing painted", () => {
      const h = WaffleNavHost, P = WafflePolygonPour, inspect = P.inspectCopper, folder = h.folderProject, listeners = [];
      let ready = false;
      globalThis.WafflePolygonPour = Object.freeze({...P, inspectCopper: (...a) => ready ? inspect(...a) : {...inspect(...a), state: "pending", regions: []},
        contactRegions: (...a) => ready ? P.contactRegions(...a) : []});
      const fake = {standalone: true, on(f) { listeners.push(f); return () => {}; }};
      h.folderProject = () => fake;
      window.lateRestore = () => { ready = true; for (const f of listeners) f("loaded", {purpose: "idle"}); h.folderProject = folder; };
    }]];
  const run = async where => {
    for (const [n, [what, take]] of cases.entries()) {
      const name = what + where;
      await page.evaluate(take);
      await edit(n % 2 ? .2 : .25);
      await until(["Net GND between Via and Via"], name + ": until then, the join is not read");
      await page.waitForTimeout(800); // the edit's last paints are over: none of them brings the finding up to date
      await page.evaluate(() => window.lateRestore());
      await settle();
      await until([], name + ": with no edit, the board's un-routed nets follow the copper read now");
      assert.deepEqual(await fresh(), [], name + ": a fresh full check finds none");
    }
  };
  await run("");
  const [what, take] = cases.at(-1), at = p => page.evaluate(([x, y]) => { const pane = WaffleNavHost.panes()[0], r = pane.canvas.getBoundingClientRect(), s = pane.view.worldToScreen([x, y]); return [r.left + s[0], r.top + s[1]]; }, p);
  await page.evaluate(take);
  await edit(.3);
  await until(["Net GND between Via and Via"], what + ", during a drag: until then, the join is not read");
  await page.mouse.move(...await at([40, 35])); await page.mouse.down(); await page.mouse.move(...await at([40, 30]), {steps: 8});
  assert.ok(await page.evaluate(() => !!WaffleNavHost.drag()?.before), "a via is being dragged");
  await page.evaluate(() => window.lateRestore());
  await page.waitForTimeout(300);
  assert.deepEqual(await unrouted(), ["Net GND between Via and Via"], "nothing changes during the drag");
  await page.keyboard.press("Escape"); await page.mouse.up();
  await until([], what + ", during a drag: followed once it is cancelled");
  await split(page, "late-sheet");
  await settle();
  await run(" (the board in an inactive pane)");
  await page.evaluate(() => WaffleNavHost.act("close-split"));
  console.log("late arrivals: the rule query module, the pour engine, a folder project's members, painted or not: each followed with no edit, in the active pane and an inactive one");
}

// A second pane beside the board's, with this document active in it.
async function split(page, id) {
  await page.evaluate(id => { WaffleNavHost.act("split-right"); WaffleNavHost.selectDocument(id); }, id);
  await page.waitForFunction(id => { const panes = WaffleNavHost.panes(); return panes.length === 2 && panes.find(p => p.active)?.docId === id; }, id);
}

// A frame reads no copper, and neither does a pointer that drags: reading it can sign the whole board. While a via
// of another net is dragged into the pour that joins two GND vias, the board's findings stay those of the board
// as last recorded (the pour, read against the moving via, is not current and would join nothing): no net-wide
// publication until the drop, or at all when the drag is cancelled. Painting the board in an inactive pane reads
// none either.
async function quietBoard(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost, P = WafflePolygonPour, p = Waffle.project("Quiet board", []);
    const via = (id, x, y, net) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .8, drill: .3});
    p.documents = [{...Waffle.sheet("pcb", "Quiet board"), id: "quiet-board", outline: [[0, 0], [50, 0], [50, 40], [0, 40]],
      items: [P.make([[1, 1], [30, 1], [30, 30], [1, 30]], {id: "fill", net: "GND", layer: "Top", removeDeadCopper: false}), via("a", 7, 7, "GND"), via("b", 20, 20, "GND"), via("s", 40, 15, "SIG")]},
      {...Waffle.sheet("schematic", "Quiet sheet"), id: "quiet-sheet"}];
    WaffleDRCView.setEnabled(false);
    await h.replaceProject(p, {force: true, dirty: false});
    h.edit(() => P.apply(h.doc(), h.defs(), {project: h.project()}));
    // The design rule view's reads of the copper (not the check of a paused drag's own items), and its net-wide
    // publications of this board.
    window.quiet = {reads: 0, published: []};
    const K = WaffleChecks;
    globalThis.WafflePolygonPour = Object.freeze({...P, inspectCopper(...a) { const by = new Error().stack; if (/drc-view/.test(by) && !/previewDrag/.test(by)) quiet.reads++; return P.inspectCopper(...a); }});
    globalThis.WaffleChecks = Object.freeze({...K, publish(scope, source, raw, ...rest) {
      if (scope === "quiet-board" && source === "drc-net") quiet.published.push((raw || []).filter(v => v.type === "unrouted").length);
      return K.publish(scope, source, raw, ...rest);
    }});
    window.quietRestore = () => { globalThis.WafflePolygonPour = P; globalThis.WaffleChecks = K; };
    WaffleDRCView.setEnabled(true);
  });
  const settle = async () => {
    for (let k = 0; k < 2; k++) {
      await page.waitForFunction(() => WaffleDRCView.status() === null && !WafflePolygonPour.live?.busy && WaffleChecks.meta("quiet-board", "drc")?.pending === false);
      await page.waitForTimeout(400);
    }
  };
  const take = () => page.evaluate(() => { const was = {reads: quiet.reads, published: quiet.published}; quiet.reads = 0; quiet.published = []; return was; });
  const findings = () => page.evaluate(() => { const h = WaffleNavHost, b = h.docById("quiet-board"), key = v => v.title + "|" + v.id + "|" + v.otherId; return {
    published: WaffleChecks.violations({doc: "quiet-board", source: "drc-net"}).map(v => v.raw).filter(v => v.type === "unrouted").map(key),
    fresh: WaffleDRC.batch(b, h.defs(), WaffleRules.stored(b, h.project()) || WaffleRules.defaults(), {project: h.project(), types: ["unrouted"]}).violations.map(key)}; });
  const at = (x, y) => page.evaluate(([x, y]) => { const p = WaffleNavHost.panes().find(p => p.docId === "quiet-board"), r = p.canvas.getBoundingClientRect(), s = p.view.worldToScreen([x, y]); return [r.left + s[0], r.top + s[1]]; }, [x, y]);
  const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => done())));
  await settle();
  assert.deepEqual(await findings(), {published: [], fresh: []}, "the pour joins the vias");
  for (const end of ["Escape", "drop"]) {
    const from = await at(40, 15), to = await at(13.5, 13.5);
    await page.mouse.move(...from); await page.mouse.down(); await take();
    for (let k = 1; k <= 40; k++) { await page.mouse.move(from[0] + (to[0] - from[0]) * k / 40, from[1] + (to[1] - from[1]) * k / 40); await frame(); }
    await page.waitForTimeout(800);
    assert.ok(await page.evaluate(() => { const v = WaffleNavHost.doc().items.find(i => i.id === "s"); return !!WaffleNavHost.drag()?.before && v.x < 20; }), "the via is being dragged");
    assert.deepEqual(await take(), {reads: 0, published: []}, "while the via is dragged (" + end + ")");
    if (end === "Escape") await page.keyboard.press("Escape");
    await page.mouse.up();
    await settle();
    const after = await take(), now = await findings();
    if (end === "Escape") assert.deepEqual(after.published.filter(n => n), [], "nothing un-routed after a cancelled drag");
    assert.deepEqual(now.published, now.fresh, "after the " + end + " the findings are a fresh full check's");
  }
  // A paused drag that ends where it began records nothing, and the board signs as it did before the drag.
  {
    await page.evaluate(() => { const h = WaffleNavHost; h.edit(() => { const v = h.doc().items.find(i => i.id === "s"); v.x = 40; v.y = 15; }); });
    await settle();
    const from = await at(40, 15), to = await at(13.5, 13.5);
    await page.mouse.move(...from); await page.mouse.down();
    for (let k = 1; k <= 10; k++) await page.mouse.move(from[0] + (to[0] - from[0]) * k / 10, from[1] + (to[1] - from[1]) * k / 10);
    await page.waitForTimeout(800);
    assert.ok(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "s").x < 20), "the via is held inside the pour");
    await page.mouse.move(...from, {steps: 10}); await page.mouse.up();
    await settle();
    assert.deepEqual(await page.evaluate(() => { const v = WaffleNavHost.doc().items.find(i => i.id === "s"); return [v.x, v.y]; }), [40, 15], "the via is back where it began");
  }
  await split(page, "quiet-sheet");
  await settle(); await take();
  const [x, y] = await at(25, 20);
  await page.mouse.move(x, y);
  for (let k = 0; k < 20; k++) { await page.mouse.wheel(0, k % 2 ? 40 : -40); await frame(); }
  for (let k = 0; k < 20; k++) { await page.evaluate(() => WaffleNavHost.invalidateDocument("quiet-board")); await frame(); await frame(); }
  assert.deepEqual(await take(), {reads: 0, published: []}, "painting the board in an inactive pane");
  // An edit away from the pour, made from the other pane: against a copy of the board, which shares none of the live board's kept signing.
  await page.evaluate(() => { const h = WaffleNavHost; h.edit(() => { h.docById("quiet-board").items.push({id: "far", kind: "track", layer: "Top", points: [[40, 35], [45, 35]], width: .2}); }); });
  await settle();
  const copy = await page.evaluate(() => { const h = WaffleNavHost, b = structuredClone(h.docById("quiet-board")), key = v => v.title + "|" + v.id + "|" + v.otherId; return {
    published: WaffleChecks.violations({doc: "quiet-board", source: "drc-net"}).map(v => v.raw).filter(v => v.type === "unrouted").map(key),
    fresh: WaffleDRC.batch(b, h.defs(), WaffleRules.stored(b, h.project()) || WaffleRules.defaults(), {project: h.project(), types: ["unrouted"]}).violations.map(key)}; });
  assert.deepEqual(copy.published, copy.fresh, "after a drag that ended where it began, an edit of the inactive board");
  await page.evaluate(() => { quietRestore(); WaffleNavHost.act("close-split"); });
  console.log("quiet board: no copper read and nothing published while a via is dragged, nor by painting an inactive pane; a drag that ends where it began leaves the signing true");
}

// The board worker's certificate store is asked for once the board's findings are current, also when the
// connectivity they wait for comes after the worker's reply.
async function storeAfterConnectivity(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleLivePourClient", "WaffleConnectivityLive"]);
    const h = WaffleNavHost, L = WaffleLazy, C = WaffleLivePourClient, live = WaffleConnectivityLive, p = Waffle.project("Store", []);
    p.documents = [{...Waffle.sheet("pcb", "Store board"), id: "store-board", outline: [[0, 0], [30, 0], [30, 20], [0, 20]],
      items: [{id: "s1", kind: "track", layer: "Top", net: "A", width: .2, points: [[3, 3], [9, 3]]}, {id: "s2", kind: "track", layer: "Top", net: "B", width: .2, points: [[3, 6], [9, 6]]}]}];
    WaffleDRCView.setEnabled(false);
    await h.replaceProject(p, {force: true, dirty: false});
    window.workerLog = [];
    globalThis.WaffleLivePourClient = Object.freeze({...C, async check(d, defs, project, still, request, ...rest) {
      const reply = await C.check(d, defs, project, still, request, ...rest);
      window.workerLog.push(request.operation);
      return reply;
    }});
    let release; const held = new Promise(r => { release = r; });
    delete globalThis.WaffleConnectivityLive;
    globalThis.WaffleLazy = {...L, need: n => (Array.isArray(n) ? n : [n]).includes("WaffleConnectivityLive") ? held.then(() => L.need(n)) : L.need(n)};
    window.connectivityArrives = () => { globalThis.WaffleConnectivityLive = live; globalThis.WaffleLazy = L; release(); };
    WaffleDRCView.setEnabled(true);
  });
  await page.waitForFunction(() => workerLog.includes("online"));
  await page.waitForTimeout(1000);
  assert.deepEqual(await page.evaluate(() => workerLog.filter(o => o === "certificates")), [], "no store while the findings wait for the connectivity");
  await page.evaluate(() => connectivityArrives());
  await page.waitForFunction(() => workerLog.includes("certificates"), null, {timeout: 10000}).catch(() => {});
  assert.deepEqual(await page.evaluate(() => workerLog.filter(o => o === "certificates")), ["certificates"], "the store is built once the findings are current");
  // A folder opened and not edited yet has no journal: another request would send the whole board again.
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    WaffleDRCView.setEnabled(false);
    WaffleUndoStore.reset(h.project());
    WaffleUndoStore.reconcile(h.project(), () => {}); // (as a folder's load leaves it)
    workerLog.length = 0;
    WaffleDRCView.setEnabled(true);
  });
  await page.waitForFunction(() => workerLog.includes("online") && WaffleDRCView.status() === null);
  await page.waitForTimeout(1000);
  assert.deepEqual(await page.evaluate(() => [!!WaffleJournal.verifiedDocumentVersions(WaffleNavHost.doc(), WaffleNavHost.project()), workerLog.filter(o => o === "certificates").length]), [true, 0], "no store before the first edit of a folder");
  await page.evaluate(() => { const h = WaffleNavHost; h.edit(() => { h.doc().items.find(i => i.id === "s2").width = .25; }); });
  await page.waitForFunction(() => workerLog.includes("certificates"), null, {timeout: 10000}).catch(() => {});
  assert.deepEqual(await page.evaluate(() => workerLog.filter(o => o === "certificates").length), 1, "its first edit asks for it");
  console.log("certificate store: asked for once the board's findings are current and its edits are recorded");
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const browser = await require("../support/playwright.cjs").chromium.launch({...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
      args: ["--allow-file-access-from-files"]});
    try { await run(browser); } finally { await browser.close(); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
