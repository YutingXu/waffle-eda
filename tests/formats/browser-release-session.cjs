"use strict";
// A release in the background, in the real app in Chromium (release-session.js): counted progress that only rises, one
// check and one worker for the checks, the files and the frozen copy, a cancel at every step, and an edit made meanwhile.
// Run: node tests/formats/browser-release-session.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs"), {createStaticServer} = require("../support/browser-app-server.cjs"), {folderHost} = require("../support/browser-folder-host.cjs");
const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-release-session-")));
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try {
    const dir = path.join(tmp, "sensor");
    fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
    { // A new project in a window that has loaded next to nothing: the worker has no more than the page.
      const page = await browser.newPage();
      await page.goto("http://127.0.0.1:" + server.address().port + "/index.html");
      await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
      const r = await page.evaluate(async () => {
        const early = !!globalThis.WaffleUndoStore;
        await WaffleLazy.need("WaffleOutputJobs"); await WaffleLazy.need("WaffleReleaseUI");
        const W = WaffleReleaseSession.open(), p = WaffleNavHost.project();
        return [early, await W.check(p, WaffleOutputJobs.resolve(p, "Full release", {}), {git: {available: false}}).done.then(r => r.checks.length > 3, e => e.message).finally(() => W.close())];
      });
      assert.deepEqual(r, [false, true]); await page.close();
    }
    const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
    host.pick(path.join(dir, "Board.waffle"));
    const {page, errors} = await host.session();
    await page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    await page.evaluate(async () => {
      for (const name of ["WaffleOutputJobs", "WaffleReleaseUI", "WaffleRevisionStore"]) await WaffleLazy.need(name);
      const H = WaffleNavHost, date = new Date(Date.UTC(2026, 11, 25, 12)), Start = Worker;
      await H.requireProjectClosure({purpose: "release"});
      const T = globalThis.K = {workers: 0, date, set: WaffleOutputJobs.resolve(H.project(), "Full release", {}), opts: {date, force: true, git: {available: false}}};
      globalThis.Worker = class extends Start { constructor(url, o) { super(url, o); this.addEventListener("message", e => { if (e.data?.type === "more" && !this.counted) { this.counted = true; T.workers++; } }); } };
      H.edit(() => { WaffleRevisionStore.start(H.project(), {letter: "A", date: "2026-12-25"}); H.project().revision.id = "11111111-1111-4111-8111-111111111111"; }, "Start", [{fields: ["revision"]}]);
      T.freeze = checks => ({project: H.project(), options: {date: "2026-12-25", time: +date, letter: "A", checks}, files: async () => ({files: await H.designFiles()})});
      const share = p => p ? (p.index + share(p.part)) / p.total : 0;
      T.watch = h => { const said = []; h.subscribe(p => said.push({at: share(p), total: p.total, label: p.label, index: p.index})); return said; };
      T.end = h => h.done.then(value => ({value}), error => ({error: error.message, cancelled: !!error.cancelled}));
    });

    { // the whole way
      const r = await page.evaluate(async () => {
        const p = WaffleNavHost.project(), W = WaffleReleaseSession.open(), before = JSON.stringify(p), first = W.check(p, K.set, K.opts), checking = K.watch(first), preflight = await first.done;
        const h = W.release(p, K.set, {...K.opts, preflight, freeze: K.freeze(preflight.checks)}), said = K.watch(h), result = await h.done;
        const again = W.release(p, K.set, {...K.opts, preflight, outputs: false, freeze: K.freeze(preflight.checks)}), less = K.watch(again), only = await again.done;
        W.close();
        const mine = JSON.parse(before), theirs = JSON.parse(before), {options, files} = K.freeze(preflight.checks), given = await files();
        WaffleRevisionStore.freeze(mine, {...options, release: result.record.id, ...given}); WaffleRevisionStore.applyFreeze(theirs, result.frozen);
        return {checking, said, less, only: Object.keys(only), untouched: JSON.stringify(p) === before, same: JSON.stringify(mine) === JSON.stringify(theirs), workers: K.workers, open: WaffleTrace.openSpans().length,
          outputs: result.packages[0].report.outputs.map(o => o.kind + " " + o.status), pdf: result.packages[0].manifest.files.some(f => f.path.endsWith(".pdf") && f.bytes > 1000)};
      });
      for (const said of [r.checking, r.said, r.less]) assert.ok(said.every((x, i) => x.total === said[0].total && x.at < 1 && (!i || x.at >= said[i - 1].at)), "the total is known at the start and the bar only rises: " + JSON.stringify(said));
      assert.ok(r.checking.length > 12, "the rule types show within the checks");
      assert.deepEqual([r.said[0].label, r.said.at(-1).label, r.said.at(-1).index], ["Preparing", "Freezing the design", r.said[0].total - 1]);
      assert.ok(r.pdf && r.outputs.every(o => !/ error$/.test(o)), JSON.stringify(r.outputs));
      assert.deepEqual([r.untouched, r.same, r.only, r.open], [true, true, ["frozen"], 0], "nothing is changed before the edit, and the edit is the one that freezing here makes");
      assert.equal(r.workers, 1, "one worker for the checks, the files and the copy");
    }
    { // a page with every module that the checks read: its worker can have them all
      const r = await page.evaluate(async () => {
        const lazy = new Set(WaffleLazy.modules()), names = [...WaffleRules.readModules, ...WaffleRelease.GATE_MODULES].filter(name => lazy.has(name));
        for (const name of names) await WaffleLazy.need(name);
        const W = WaffleReleaseSession.open(), {checks, error} = await W.check(WaffleNavHost.project(), K.set, K.opts).done.catch(e => ({error: e.message})); W.close();
        return {loaded: names.filter(name => !globalThis[name]), count: names.length, error, checks: checks?.length};
      });
      assert.deepEqual([r.loaded, r.error], [[], undefined]); assert.ok(r.count > 20 && r.checks > 3, JSON.stringify(r));
    }
    { // a preview: each output with its files as it is done, the drawn PDF among them
      const r = await page.evaluate(async () => {
        const W = WaffleReleaseSession.open(), h = W.preview(WaffleNavHost.project(), K.set, K.opts), rows = [];
        h.subscribe(x => { if (x.row) rows.push([x.row.kind, x.row.status, x.files.length]); });
        const {report} = await h.done; W.close();
        return {rows, report: report.outputs.map(o => [o.kind, o.status, o.files.length])};
      });
      assert.deepEqual(r.rows, r.report); assert.ok(r.rows.some(([kind, status, n]) => kind === "pdf" && status !== "skipped" && n > 0), JSON.stringify(r.rows));
    }
    { // a cancel at every step, answered at once; then the session goes on
      const r = await page.evaluate(async () => {
        const p = WaffleNavHost.project(), W = WaffleReleaseSession.open(), rows = [];
        for (let step = 0, total = 1; step < total; step++) {
          const h = W.release(p, K.set, {...K.opts, freeze: K.freeze([])}), end = K.end(h);
          await new Promise(resolve => { h.subscribe(x => { total = x.total; if (x.index >= step) resolve(); }); end.then(resolve); });
          const from = performance.now(); h.cancel(); const {cancelled} = await end; rows.push({step, cancelled, ms: performance.now() - from, open: WaffleTrace.openSpans().length});
        }
        const last = await K.end(W.release(p, K.set, K.opts)); W.close();
        return {rows, files: last.value?.files.length, error: last.error};
      });
      assert.ok(r.rows.length > 8 && r.rows.every(x => x.cancelled && x.ms < 300 && x.open === 0), JSON.stringify(r.rows));
      assert.ok(r.files > 0, r.error);
    }
    { // an edit while the files are made: no release of half of each
      const r = await page.evaluate(async () => {
        const H = WaffleNavHost, p = H.project(), W = WaffleReleaseSession.open(), preflight = await W.check(p, K.set, K.opts).done;
        const h = W.release(p, K.set, {...K.opts, preflight}), end = K.end(h);
        await new Promise(resolve => h.subscribe(x => { if (x.index > 3) resolve(); }));
        const doc = p.documents.find(d => d.kind === "pcb"); H.edit(() => { doc.items.push({id: "late", kind: "text", x: 1, y: 1, text: "Late", layer: "Top Overlay", size: 1}); }, "Late text", [{doc, items: ["late"]}]);
        const {error, cancelled} = await end; W.close(); return {error, cancelled};
      });
      assert.deepEqual([/changed/.test(r.error), r.cancelled], [true, false], r.error);
    }
    assert.deepEqual(errors, []);
    console.log("PASS browser release session: counted progress, one worker, a cancel at every step, and an edit meanwhile refuses it");
  } finally { await browser.close(); server.close(); fs.rmSync(tmp, {recursive: true, force: true}); }
});
