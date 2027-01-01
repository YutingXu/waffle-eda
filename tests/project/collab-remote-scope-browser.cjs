"use strict";
// Remote edits enter the receiving editor through the scoped change-set path, and folder-project
// audits run at save and before leaving (never while idle). Headless Chrome via playwright-core.
const assert = require("node:assert/strict"), path = require("node:path"); let chromium;
try { ({chromium} = require("../support/playwright.cjs")); } catch { console.log("collab-remote-scope-browser: SKIPPED (no playwright-core)"); process.exit(0); }
const P = require(path.join(__dirname, "../../scripts/perf-collab.cjs")), sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const project = await P.design(), server = await P.serve(project), base = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
    args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]});
  const results = {};
  try {
    const s = await P.session(browser, base, "local", null); await s.host.evaluate(P.instrument); await s.guest.evaluate(P.instrument); await P.setupKinds(s.host);
    await s.guest.evaluate(() => { const H = WaffleNavHost; H.selectDocument(H.project().documents.find(d => d.kind === "pcb" && d.items.length > 1000).id); }); await sleep(3000);
    for (const kind of ["move", "property", "add", "delete", "move"]) {
      const mark = await s.guest.evaluate(P.scopeMark), r = await s.host.evaluate(P.runKind, {kind, i: 1, flush: true}); await P.guestSaw(s.guest, r.start); await sleep(800);
      const scope = await s.guest.evaluate(P.scopeSince, mark); results[kind] = scope; assert.equal(scope.fullSyncs, 0, kind + ": scoped journal comparison");
      assert.ok(scope.scopedSyncs >= 1 && typeof scope.journalIds === "number" && scope.journalIds >= 1 && scope.journalIds <= 2 && scope.drcWrapped && scope.drcItems <= P.BUDGETS.drcItems);
    }
    assert.deepEqual(s.errors, []); for (const p of s.pages) await p.evaluate(() => WaffleCollabLive.leave()).catch(() => {}); for (const c of s.contexts) await c.close();
    console.log("collab-remote-scope-browser: remote scope ok " + JSON.stringify(results)); let t;
    try { t = await P.session(browser, base, "local", null, {saveFirst: true}); } catch (e) {
      if (!/did not make a folder project/.test(e.message)) throw e; console.log("collab-remote-scope-browser: audit part SKIPPED (" + e.message.split("\n")[0] + ")"); return;
    }
    // The folder reads its other documents while the window is idle. One read after the quiet change would have the session
    // compare the whole project before the audit does; one read before setupKinds is sent with its edit.
    await t.host.waitForFunction(() => { const f = WaffleNavHost.folderProject(); return f.documents().every(d => f.ownerReady(d.id)); });
    await t.host.evaluate(P.instrument); await t.guest.evaluate(P.instrument); await P.setupKinds(t.host);
    const stats = page => page.evaluate(() => { const {audits, repairs, repairedOps} = WaffleCollabLive.session().r.stats(); return {audits, repairs, repairedOps}; });
    const quiet = (id, value) => t.host.evaluate(({id, value}) => {
      globalThis.ATRIUM_UNDO_VERIFY = false; for (const d of WaffleNavHost.project().documents) { const it = d.items.find(i => i.id === id); if (it) it.diameter = value; }
    }, {id, value});
    const guestVal = id => t.guest.evaluate(id => { for (const d of WaffleNavHost.project().documents) { const it = d.items.find(i => i.id === id); if (it) return it.diameter; } return null; }, id);
    const [v1, v2] = await t.host.evaluate(() => window.pcTargets.vias.slice(20, 22)); await quiet(v1, 0.777);
    await P.guestSaw(t.guest, (await t.host.evaluate(P.runKind, {kind: "property", i: 7, flush: true})).start); assert.notEqual(await guestVal(v1), 0.777);
    const idle0 = [await stats(t.host), await stats(t.guest)]; await sleep(6000); const idle1 = [await stats(t.host), await stats(t.guest)];
    assert.deepEqual([idle0.map(x => x.audits), idle1.map(x => x.audits)], [[0, 0], [0, 0]]);
    const saved = await t.host.evaluate(async () => {
      const H = WaffleNavHost, t0 = performance.now(), events = [], at = () => Math.round(performance.now() - t0);
      const wait = async done => { while (!done() && performance.now() - t0 < 180000) await new Promise(r => setTimeout(r, 50)); };
      H.on("dirty", v => events.push("dirty " + v + " @" + at())); H.on("replace", () => events.push("replace @" + at()));
      H.folderProject?.()?.on?.(k => { if (k === "saved" || k.startsWith("write")) events.push("folder " + k + " @" + at()); }); H.markUnsaved(); H.act("save");
      await wait(() => events.some(e => e.startsWith("folder saved") || e.startsWith("replace"))); const audits = () => WaffleCollabLive.session()?.r.stats().audits || 0;
      await wait(() => audits() > 0 || !WaffleCollabLive.session());
      return {savedEvent: events.some(e => e.startsWith("folder saved")), folder: !!H.folderProject?.(), session: !!WaffleCollabLive.session(), audits: audits(), ms: at()};
    });
    assert.ok(saved.savedEvent && saved.folder && saved.session && saved.audits === 1, JSON.stringify(saved));
    for (let k = 0; k < 40 && await guestVal(v1) !== 0.777; k++) await sleep(100);
    assert.deepEqual([await guestVal(v1), await stats(t.host)], [0.777, {audits: 1, repairs: 1, repairedOps: 1}]);
    await quiet(v2, 0.555); await t.host.evaluate(() => WaffleCollabLive.leave()); for (let k = 0; k < 40 && await guestVal(v2) !== 0.555; k++) await sleep(100);
    assert.deepEqual([await guestVal(v2), t.errors], [0.555, []]); await t.guest.evaluate(() => WaffleCollabLive.leave()).catch(() => {});
    console.log("collab-remote-scope-browser: audit ok");
  } finally { await browser.close(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
