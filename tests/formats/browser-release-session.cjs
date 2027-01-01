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
      assert.equal(r.checking.shift().label, "Preparing"); for (const said of [r.checking, r.said, r.less]) assert.ok(said.every((x, i) => x.total === said[0].total && x.at < 1 && (!i || x.at >= said[i - 1].at)), "the total is known at the start and the bar only rises: " + JSON.stringify(said));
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
    { // closing at any time ends it as a cancel does: nothing goes on, no worker lives or starts after it
      const r = await page.evaluate(async () => {
        const p = WaffleNavHost.project(), Start = Worker, live = new Set(), rows = []; let made = 0;
        globalThis.Worker = class extends Start {
          postMessage(m, ...rest) { if (m?.type === "init" && !live.has(this)) { live.add(this); made++; } super.postMessage(m, ...rest); }
          terminate() { live.delete(this); super.terminate(); }
        };
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        // The page's own steps, each met at work: the pours before the worker, a drawn PDF, and the project's files after it.
        const J = WaffleOutputJobs, met = {}, meet = step => { met[step]?.(); return wait(40); };
        WaffleOutputJobs = {...J, async settle(...a) { await meet("pours"); return J.settle(...a); },
          session: (...a) => { const s = J.session(...a); return {...s, async generate(out) { await meet("PDF"); return s.generate(out); }}; }};
        const freeze = K.freeze([]), given = {...freeze, async files() { await meet("files"); return freeze.files(); }};
        for (const [work, at] of [["check", 0], ["check", 60], ["release", "pours"], ["release", "PDF"], ["release", 200], ["release", "files"], ["preview", "pours"], ["preview", "PDF"], ["preview", 200]]) {
          const reached = typeof at === "number" ? wait(at) : new Promise(resolve => { met[at] = resolve; });
          const W = WaffleReleaseSession.open(), end = K.end(W[work](p, K.set, {...K.opts, freeze: given}));
          await reached; W.close(); made = 0; delete met[at];
          const {cancelled} = await end; await wait(150);
          let refused = ""; try { W.check(p, K.set, K.opts); } catch (e) { refused = e.message; }
          rows.push({work, at, cancelled, live: live.size, made, open: WaffleTrace.openSpans().length, refused: /closed/.test(refused)});
        }
        globalThis.Worker = Start; WaffleOutputJobs = J;
        return rows;
      });
      assert.deepEqual(r.filter(x => !x.cancelled || x.live || x.made || x.open || !x.refused), []);
    }
    { // An enclosure that loads between two checks, or between the check and the release, is no edit: the next one reads it.
      const r = await page.evaluate(async () => {
        for (const name of ["WaffleMCADStep", "WaffleSTEP"]) await WaffleLazy.need(name);
        const H = WaffleNavHost, p = H.project(), b = p.documents.find(d => d.kind === "pcb"), S = WaffleSTEP;
        const enc = WaffleMCADStep.enclosure(S.step(S.model(p, b.id, {components: false}), {deterministic: true}), {name: "lid.step"});
        const set = {name: "Rules", outputs: [{id: "d", kind: "drc", enabled: true, options: {format: "json"}}], package: {mode: "folder"}, folder: "x"};
        const of = r => r.checks.find(c => c.id === "drc").summary, W = WaffleReleaseSession.open(), out = {}, told = () => [H.revision(), H.authoredRevision?.()].join();
        H.edit(() => { WaffleMCAD.store(b).enclosure = {name: "lid.step", digest: enc.digest, offset: enc.offset, rz: enc.rz, gap: 1}; }, "Enclosure", [{doc: b, fields: ["mcad"]}]);
        const before = await W.check(p, set, K.opts).done, from = told(); out.before = of(before);
        WaffleMCADStep.attach(b, enc);
        const page = () => of(WaffleRelease.preflight(p, set, K.opts));
        const reasons = r => r.checks.map(c => ({check: c.id, reason: "Bench board"}));
        const released = await W.release(p, set, {...K.opts, preflight: before, overrides: reasons(before), recheck: true}).done;
        out.release = of({checks: released.record.gates}); out.check = of(await W.check(p, set, K.opts).done); out.page = page(); out.edited = told() !== from;
        // One that loads while the page draws a release's PDF: the files come from the copy that was checked.
        WaffleMCADStep.attach(b, null); const J = WaffleOutputJobs, all = {...set, outputs: [...set.outputs, {id: "p", kind: "pdf", enabled: true}]}, first = await W.check(p, all, K.opts).done; K.workers = 0;
        WaffleOutputJobs = {...J, session: (...a) => { const s = J.session(...a); return {...s, async generate(o) { const r = await s.generate(o); WaffleMCADStep.attach(b, enc); return r; }}; }};
        const late = await W.release(p, all, {...K.opts, preflight: first, overrides: reasons(first)}).done; WaffleOutputJobs = J;
        out.late = [K.workers, of({checks: late.record.gates}) === out.before, late.packages[0].report.outputs.find(o => o.kind === "drc").summary, !!WaffleMCADStep.current(b)];
        const pours = b.pcbDrawing ||= {}, had = pours.sourceHatchSignature; pours.sourceHatchSignature = "adopted"; K.workers = 0;
        await W.check(p, set, K.opts).done; out.adopted = K.workers; if (had === undefined) delete pours.sourceHatchSignature; else pours.sourceHatchSignature = had;
        W.close(); H.act("undo"); return out;
      });
      assert.notEqual(r.before, r.page, "the enclosure matters"); assert.deepEqual([r.check, r.release, r.edited, r.adopted], [r.page, r.page, false, 1], JSON.stringify(r)); assert.equal(r.late[2].split(" ")[0], r.before.split(" ")[0]); r.late.splice(2, 1); assert.deepEqual(r.late, [0, true, true]);
    }
    { // an edit while the files are made: no release of half of each
      const r = await page.evaluate(async () => {
        const H = WaffleNavHost, p = H.project(), W = WaffleReleaseSession.open(), preflight = await W.check(p, K.set, K.opts).done;
        const h = W.release(p, K.set, {...K.opts, preflight}), end = K.end(h);
        await new Promise(resolve => h.subscribe(x => { if (x.index > 3) resolve(); }));
        const doc = p.documents.find(d => d.kind === "pcb"), id = crypto.randomUUID(); H.edit(() => { doc.items.push({id, kind: "track", layer: "Top", net: "", width: .2, points: [[1, 1], [2, 1]]}); }, "Late track", [{doc, items: [id]}]);
        const {error, cancelled} = await end; W.close(); return {error, cancelled};
      });
      assert.deepEqual([/changed/.test(r.error), r.cancelled], [true, false], r.error);
    }
    { // What a check stands on: a worker that made nothing, the page's modules and settings, and one state of the design.
      const r = await page.evaluate(async () => {
        const H = WaffleNavHost, p = H.project(), S = WaffleReleaseSession, set = {name: "Rules", outputs: [{id: "b", kind: "bom", enabled: true}, {id: "i", kind: "ipc2581", enabled: true}, {id: "d", kind: "drc", enabled: false}, {id: "r", kind: "readme", enabled: true}], package: {mode: "folder"}, folder: "x"};
        const out = {}, count = async (...jobs) => { const W = S.open(); K.workers = 0; for (const job of jobs) if (typeof job === "function") job(); else await W[job](p, set, K.opts).done; W.close(); return K.workers; };
        // During the worker's checks: once, at its first word of them.
        const during = async act => { const W = S.open(), h = W.check(p, set, K.opts), end = K.end(h); let once = false; h.subscribe(x => { if (x.total > 1 && !once) { once = true; act(); } }); const {error} = await end; W.close(); return error; };
        out.workers = [await count("check", "check"), await count("preview", "check")];
        const T = WaffleTranslatorClient; WaffleTranslatorClient = {...T, userSettings: () => ({...T.userSettings(), text: {...T.userSettings().text, singleNegation: K.turned ?? T.userSettings().text.singleNegation}})};
        out.settings = await count("check", () => { K.turned = !T.userSettings().text.singleNegation; }, "check"); WaffleTranslatorClient = T;
        const absent = [...WaffleRelease.GATE_MODULES, ...WaffleRules.readModules].find(n => !globalThis[n]) || "WaffleFabOutputs", kept = globalThis[absent];
        out.modules = await during(() => { globalThis[absent] = kept ? undefined : {}; }); globalThis[absent] = kept;
        const doc = p.documents.find(d => d.kind === "pcb"), id = crypto.randomUUID();
        out.edit = await during(() => H.edit(() => { doc.items.push({id, kind: "track", layer: "Top", net: "", width: .2, points: [[1, 3], [2, 3]]}); }, "Meanwhile", [{doc, items: [id]}])); H.act("undo");
        // A job with an output off: its steps are those that are on, and one that cannot read its sources fails alone.
        const W = S.open(), named = W.release(p, set, K.opts), heard = K.watch(named); await named.done; W.close();
        out.steps = [...new Set(heard.filter(x => x.index > 1).map(x => x.index + "/" + x.total + " " + x.label))]; out.name = p.name;
        WaffleTranslatorClient = {...T, exportOptions: async () => { throw Error("The source cannot be read."); }};
        const V = S.open(); out.source = (await V.release(p, set, K.opts).done).packages[0].report.outputs.map(o => [o.kind, o.status, /cannot be read/.test(o.message)]); V.close(); WaffleTranslatorClient = T;
        // The worker dies halfway: a new one makes it all again, and the bar waits for it.
        const Start = Worker, all = []; globalThis.Worker = class extends Start { constructor(...a) { super(...a); all.push(this); } };
        const U = S.open(), h = U.release(p, K.set, K.opts), said = K.watch(h); let killed = 0;
        h.subscribe(x => { if (x.index > 6 && !killed) { killed = all.length; all.at(-1).onerror(new Event("error", {cancelable: true})); } });
        out.lost = [!!(await K.end(h)).value, killed, all.length > killed, said.every((x, i) => !i || x.at >= said[i - 1].at)]; U.close(); globalThis.Worker = Start;
        const now = performance.now; let ticks = now.call(performance); performance.now = () => ticks += 20;   // each part of the copy takes a turn
        const held = S.copy(p); performance.now = now; H.edit(() => { p.name += " "; }, "Name", [{fields: ["name"]}]); out.copy = await held; H.act("undo"); return out;
      });
      assert.deepEqual([r.workers, r.settings], [[1, 2], 2], "a check has a worker that made nothing, and one with the settings of now");
      assert.match(r.modules, /other modules than this window/); assert.match(r.edit, /changed during pre-flight/);
      assert.deepEqual(r.steps.map(x => x.split(" ").slice(0, 2).join(" ")), ["2/6 Bill", "3/6 IPC-2581", "4/6 README", "5/6 " + r.steps[3].split(" ")[1]], JSON.stringify(r.steps));
      assert.deepEqual(r.source, [["bom", r.source[0][1], false], ["ipc2581", "error", true], ["drc", "skipped", false], ["readme", "ok", false]]);
      assert.deepEqual(r.lost, [true, 1, true, true]); assert.equal(r.copy, null);
    }
    // The two dialogs on it. Each worker answers slowly here, so that a release can be met at work.
    const shot = async name => { if (process.env.SCREENS) await page.screenshot({path: path.join(process.env.SCREENS, name + ".png")}); };
    const footer = d => d.locator(".ui-split-foot"), press = (d, name) => footer(d).getByRole("button", {name, exact: true}).click();
    await page.evaluate(() => {
      const slow = globalThis.Worker; K.slow = 0; K.saved = []; K.toasts = [];
      globalThis.Worker = class extends slow { postMessage(m, ...rest) { if (m?.type === "solve" && K.slow) setTimeout(() => super.postMessage(m, ...rest), K.slow); else super.postMessage(m, ...rest); } };
      const show = WaffleToast.show; WaffleToast = {...WaffleToast, show(text, ...o) { K.toasts.push(text); return show(text, ...o); }};
      const git = WaffleHost?.gitQuery; globalThis.WaffleHost = {...globalThis.WaffleHost, ...(git && {gitQuery: git}), exportFile: async (name, data) => { K.saved.push([name, WaffleOutputJobs.sha256(data), data.length]); return true; }};
    });
    const at = () => page.evaluate(() => document.activeElement.textContent.trim().slice(0, 30));
    { // File > Release: the footer shows how far it is, Cancel stops it, closing does too and says so; then the release.
      await page.evaluate(() => { K.dialog = WaffleReleaseUI.open(K.ctx = {project: WaffleNavHost.project(), currentProject: () => WaffleNavHost.project(), edit: (fn, label, touched) => WaffleNavHost.edit(fn, label, touched), info() {}, exportFile: (...a) => WaffleHost.exportFile(...a)}); });
      const d = page.locator("dialog.rel-dialog[open]"), status = d.locator(".ui-status-text");
      await status.getByText(/^Previews ready: \d+ outputs\.$/).waitFor({timeout: 60000}); await shot("release-previews");
      assert.equal(await d.locator(".rel-output .rel-state", {hasText: /^(Ready|Warnings|Gate fails)$/}).count(), 6);
      const enter = async name => { await footer(d).getByRole("button", {name, exact: true}).focus(); await page.keyboard.press("Enter"); };
      await enter("Run checks"); assert.equal(await page.evaluate(() => document.activeElement === K.dialog), true, "the keyboard waits on the dialog"); await d.getByText(/Pre-flight passed|Fix or give a reason/).first().waitFor({timeout: 60000}); assert.equal(await at(), "Run checks");
      await d.getByRole("tab", {name: /Pre-flight/}).click(); await shot("release-checks");
      const said = await d.locator(".rel-pre .ui-list .ui-row-title").evaluateAll(all => all.map(t => getComputedStyle(t).textDecorationLine));
      assert.ok(said.length && said.every(line => line === "none"), "what a check found reads as it is, not struck through as gone: " + said);
      // What a check found is inside its own row: the row opens and closes it, by the keyboard too, and nothing else stands between two checks.
      const held = d.locator(".rel-check[aria-expanded]").first(); assert.ok(await held.count()); await held.focus();
      const items = () => held.evaluate(row => { const n = []; for (let r = row.nextElementSibling; r && !r.matches(".rel-check"); r = r.nextElementSibling) n.push(r.matches(".ui-tree-row") && !r.hidden); return n; });
      await page.keyboard.press("ArrowRight"); if (!(await items())[0]) await page.keyboard.press("ArrowRight"); assert.ok((await items()).length && (await items()).every(Boolean)); await shot("release-items");
      await held.focus(); await page.keyboard.press("ArrowLeft"); assert.ok((await items()).every(shown => !shown)); assert.equal(await held.getAttribute("aria-expanded"), "false");
      for (const why of await d.getByRole("button", {name: "Override…"}).all()) { await d.getByRole("button", {name: "Override…"}).first().click(); await d.getByRole("textbox", {name: /^Reason for/}).fill("Bench board"); await d.getByRole("button", {name: "Override", exact: true}).click(); }
      await page.evaluate(() => { K.slow = 6000; });
      await enter("Release"); await d.locator(".ui-foot-job .ui-progress-row").waitFor({timeout: 20000}); await shot("release-progress"); assert.equal(await at(), "Cancel");
      const before = await page.evaluate(() => WaffleRelease.list(WaffleNavHost.project()).length);
      await d.locator(".ui-foot-job").getByRole("button", {name: "Cancel", exact: true}).press("Enter"); await status.getByText("Release cancelled.", {exact: true}).waitFor({timeout: 1000}); assert.equal(await at(), "Release");
      await d.locator(".rel-job-select").selectOption({index: 1}); await d.locator(".rel-job-select").selectOption({index: 0}); await press(d, "Release");   // another job has no checks yet: they come first
      await d.locator(".ui-foot-job .ui-progress-label", {hasText: /./}).waitFor({timeout: 20000}); await d.locator(".ui-foot-job").getByRole("button", {name: "Cancel", exact: true}).click(); await status.getByText("Release cancelled.", {exact: true}).waitFor({timeout: 1000});
      await press(d, "Release"); await d.locator(".ui-foot-job .ui-progress-row").waitFor({timeout: 20000});
      await page.keyboard.press("Escape"); await d.waitFor({state: "detached", timeout: 2000});
      assert.deepEqual(await page.evaluate(() => [K.toasts, WaffleTrace.openSpans().length, WaffleRelease.list(WaffleNavHost.project()).length]), [["Release cancelled"], 0, before]); await shot("release-closed");
      await page.evaluate(() => { K.slow = 0; K.dialog = WaffleReleaseUI.open(K.ctx, {tab: "preflight"}); });
      await d.getByText(/Fix or give a reason|Pre-flight passed/).first().waitFor({timeout: 60000});
      while (await d.getByRole("button", {name: "Override…"}).count()) { await d.getByRole("button", {name: "Override…"}).first().click(); await d.getByRole("textbox", {name: /^Reason for/}).fill("Bench board"); await d.getByRole("button", {name: "Override", exact: true}).click(); }
      await press(d, "Release"); await status.getByText(/^Released .*, not saved yet\. .*Save the package\.$/).waitFor({timeout: 60000}); await shot("release-done");
      // The main button is the next step: saving the package, and Release again once it is saved.
      const main = () => d.locator('button[data-variant="primary"]').allTextContents(), save = d.getByRole("button", {name: "Save package…"}); assert.equal(await at(), "Save package…"); assert.deepEqual(await main(), ["Save package…"]);
      assert.ok(await save.evaluate(b => { const r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), "the package's Save is in view");
      await save.focus(); await save.evaluate(b => { b.click(); b.click(); }); await status.getByText(/^Released .*\. Saved .*\.zip\./).waitFor({timeout: 5000}); assert.deepEqual(await main(), ["Release"]);
      assert.deepEqual([await at(), await page.evaluate(() => K.saved.length)], ["Close", 1], "two presses save the package once, and the keyboard stays in the footer");
      await d.getByRole("region", {name: "Released packages"}).getByRole("treeitem").first().press("Enter"); await d.getByText("README.txt", {exact: true}).hover(); await d.getByRole("button", {name: /^Save .*README/}).click();
      const r = await page.evaluate(() => ({saved: K.saved, record: WaffleRelease.list(WaffleNavHost.project()).at(-1).packages[0].files}));
      assert.match(r.saved[0][0], /\.zip$/); assert.equal(r.saved[1][1], r.record.find(f => /README/.test(f.path)).sha256, "a single file is its own bytes, not the archive's");
      // An order sent to the other board house is that house's in every output, and an output chosen before is still the one being set.
      await d.getByRole("tab", {name: /Outputs/}).click(); await d.locator(".rel-output", {hasText: "Order notes"}).click();
      await d.getByRole("combobox", {name: "Board house"}).selectOption("PCBWay"); await status.getByText(/^Previews ready/).waitFor({timeout: 60000}); await shot("release-house");
      assert.equal(await d.getByRole("combobox", {name: "Fab", exact: true}).inputValue(), "PCBWay"); assert.equal(await d.locator("#rel-job option:checked").innerText(), "PCBWay order"); assert.match(await d.locator(".rel-inspector").innerText(), /Order notes: .*\(PCBWay\)/);
      await d.getByRole("textbox", {name: "File name"}).fill("Mine.txt"); await page.keyboard.press("Tab"); await d.locator(".rel-output", {hasText: "Mine.txt"}).waitFor({timeout: 60000});
      await page.keyboard.press("Escape"); await d.waitFor({state: "detached"});
    }
    { // Board revisions with outputs: the frozen copy, the record and the archive come from one job.
      await page.evaluate(async () => { K.saved.length = 0; (globalThis.WaffleRevisionsUI || await WaffleLazy.need("WaffleRevisionsUI")).open(K.ctx, {view: "release"}); });
      const d = page.locator("dialog.revisions-dialog[open]"), status = d.locator(".ui-status-text");
      await d.getByRole("button", {name: "Run checks again"}).waitFor({timeout: 60000});
      for (const why of await d.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
      await page.evaluate(() => { K.slow = 6000; });
      await press(d, "Release Rev A"); await d.locator(".ui-foot-job .ui-progress-row").waitFor({timeout: 20000}); await shot("revision-progress");
      await d.locator(".ui-foot-job").getByRole("button", {name: "Cancel", exact: true}).click(); await status.getByText("Release cancelled.", {exact: true}).waitFor({timeout: 1000});
      assert.equal(await page.evaluate(() => (WaffleNavHost.project().revisions || []).length), 0);
      // Closing ends the release, its worker too, and says so.
      await press(d, "Release Rev A"); await d.locator(".ui-foot-job .ui-progress-row").waitFor({timeout: 20000}); await page.evaluate(() => { K.toasts.length = 0; K.slow = 0; });
      await page.keyboard.press("Escape"); await d.waitFor({state: "detached", timeout: 2000});
      assert.deepEqual(await page.evaluate(() => [K.toasts, WaffleTrace.openSpans().length, (WaffleNavHost.project().revisions || []).length]), [["Release cancelled"], 0, 0]);
      await page.evaluate(() => { WaffleRevisionsUI.open(K.ctx, {view: "release"}); }); await d.getByRole("button", {name: "Run checks again"}).waitFor({timeout: 60000});
      for (const why of await d.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
      await d.getByRole("button", {name: "Release Rev A", exact: true}).focus(); await page.keyboard.press("Enter");
      await status.getByText(/^Released Rev A.*, not saved yet\. Save the outputs\.$/).waitFor({timeout: 60000}); await shot("revision-done"); assert.equal(await at(), "Save outputs (.zip)", "after a quick release too");
      await press(d, "Save outputs (.zip)"); await status.getByText(/^Saved /).waitFor();
      const r = await page.evaluate(() => { const p = WaffleNavHost.project(), e = p.revisions[0]; return {status: e.status, checks: e.checks.length, release: p.releases.at(-1).id === e.release, saved: K.saved, open: WaffleTrace.openSpans().length}; });
      assert.deepEqual([r.status, r.checks > 3, r.release, r.saved.length, r.open], ["released", true, true, 1, 0]);
    }
    // Pours that are due when a release starts, on a board that was never poured, in both dialogs. The release fills them,
    // which is no edit of the user's, and goes on. Any other edit meanwhile refuses it, and so do checks that find other
    // problems than those the user gave a reason for; with the reason given again (again), it releases. Last, a release
    // soon after an edit.
    for (const [which, again] of [["File > Release"], ["Board revisions"], ["File > Release", true], ["Board revisions", true]]) {
      const due = path.join(tmp, which.replace(/\W/g, "") + !!again); fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), due, {recursive: true});
      { // Its mounting holes are on Mechanical, where a pour runs over them: a DFM error that comes with the copper. On Multi it keeps clear.
        const board = path.join(due, "Sensor board.wpcb"); fs.writeFileSync(board, fs.readFileSync(board, "utf8").replaceAll('"layer":"Mechanical"', '"layer":"Multi"')); }
      host.pick(path.join(due, "Board.waffle"));
      const {page, errors} = await host.session(); await page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
      await page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
      await page.evaluate(async () => { const H = WaffleNavHost; await H.requireProjectClosure({purpose: "release"}); H.selectDocument(H.project().documents.find(d => d.kind === "pcb").id);
        await WaffleLazy.need("WaffleRules"); const lazy = new Set(WaffleLazy.modules()); for (const name of WaffleRules.readModules) if (lazy.has(name)) await WaffleLazy.need(name); });   // one that loads after the checks makes them old
      await page.waitForFunction(() => globalThis.WafflePolygonPour?.live.pendingSave(WaffleNavHost.doc()) === null, null, {timeout: 30000});
      await page.evaluate(async () => { // the page's side: an enclosure whose lid touches one part and not the board, a track, and fills that take their time
        for (const name of ["WaffleMCADStep", "WaffleSTEP"]) await WaffleLazy.need(name);
        const H = WaffleNavHost, b = H.doc(), S = WaffleSTEP, T = globalThis.D = {b, slow: 0, poured: () => !!b.pcbDrawing?.pours?.length}, post = Worker.prototype.postMessage, own = new WeakSet();
        const lid = part => { const m = S.model({name: "Lid", documents: [{id: "s", kind: "pcb", name: "Lid", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}], library: []}, "s", {components: false});
          const q = [[-.2, -.2], [.2, -.2], [.2, .2], [-.2, .2]].map(([x, y]) => [part.x + x, -part.y + y]); m.board.bodies = [{name: "Lid", prism: {loops: [q.map((a, i) => ({a, b: q[(i + 1) % 4]}))], z0: 1.7, z1: 9}}]; m.parts = []; m.layers = [];
          return WaffleMCADStep.enclosure(S.step(m, {deterministic: true}), {name: "lid.step"}); };
        const parts = b.items.filter(i => i.kind === "part"), lids = [lid(parts[0]), lid(parts[1])]; lids[1].digest = lids[0].digest;   // one name and digest, so that only the findings differ
        T.lid = i => WaffleMCADStep.attach(b, lids[i]);
        const [x, y] = b.items.find(i => i.kind === "polygon").points[0];
        T.track = () => { const id = crypto.randomUUID(); H.edit(() => { b.items.push({id, kind: "track", layer: "Top", net: "", width: .2, points: [[x + 2, y + 2], [x + 4, y + 2]]}); }, "Track", [{doc: b, items: [id]}]); };
        H.edit(() => { WaffleMCAD.store(b).enclosure = {name: "lid.step", digest: lids[0].digest, offset: lids[0].offset, rz: lids[0].rz, gap: .1}; }, "Enclosure", [{doc: b, fields: ["mcad"]}]);
        Worker.prototype.postMessage = function (...m) { if (m[0]?.type === "init") own.add(this); if (T.slow && !own.has(this)) setTimeout(() => post.apply(this, m), T.slow); else post.apply(this, m); };
      });
      const stamp = () => page.evaluate(() => WaffleNavHost.authoredRevision()), dialog = page.locator("dialog[open]"), status = dialog.locator(".ui-split-foot .ui-status-text");
      if (which === "Board revisions") {
        await page.evaluate(async () => { const R = await WaffleLazy.need("WaffleRevisions"), H = WaffleNavHost; H.edit(() => R.start(H.project(), {letter: "A"}), "Start", [{fields: ["revision", "revisions", "releases"]}]); H.act("revision-release"); });
      } else {
        await page.evaluate(async () => { await WaffleLazy.need("WaffleOutputJobs"); await WaffleLazy.need("WaffleReleaseUI"); WaffleReleaseUI.open({project: WaffleNavHost.project(), currentProject: () => WaffleNavHost.project(), edit: (...a) => WaffleNavHost.edit(...a), info() {}, exportFile: async () => true}, {tab: "preflight"}); });
      }
      const go = which === "Board revisions" ? "Release Rev A" : "Release", drc = async () => (await dialog.getByText(/^(\d+|No) violations?.* on /).first().textContent()).match(/^\w+/)[0];
      const checked = async again => { // the checks, and a reason for each that failed
        if (again) await footer(dialog).getByRole("button", {name: /^Run checks/}).click();
        await status.getByText(/Fix or give a reason|passed/).waitFor({timeout: 60000});
        await reasons("Bench board"); return drc();
      };
      const reasons = async text => { // for each failed check that has none
        for (const why of await dialog.getByRole("textbox", {name: /^Reason to release despite/}).all()) if (!await why.inputValue()) await why.fill(text);
        while (await dialog.getByRole("button", {name: "Override…"}).count()) { await dialog.getByRole("button", {name: "Override…"}).first().click(); await dialog.getByRole("textbox", {name: /^Reason for/}).fill(text); await dialog.getByRole("button", {name: "Override", exact: true}).click(); }
      };
      const outcome = async () => { await status.getByText(/^Released |changed|again/).waitFor({timeout: 60000}); return status.textContent(); };
      const others = /^Not released: other problems now in Design rules \(DRC\)\. Give a reason again\.$/;
      for (const [i, [what, act, answer]] of [["an edit", () => D.track(), /^The design changed/], ["an undo", () => WaffleNavHost.act("undo"), /^The design changed/],
        ["an enclosure that arrives", () => D.lid(0), others], ["as many other problems", () => D.lid(1), others]].filter(([what]) => !again || /arrives/.test(what)).entries()) {
        if (what === "an undo") await page.evaluate(() => D.track());
        const was = await checked(i > 0); assert.equal(await page.evaluate(() => D.poured()), false);
        await page.evaluate(() => { D.slow = 1000; }); await press(dialog, go); await status.getByText(/^Filling copper pours/).waitFor({timeout: 30000});
        await page.evaluate(act);
        const said = await outcome(); assert.match(said, answer, which + ", " + what + " while the pours fill: " + said);
        assert.deepEqual(await page.evaluate(() => { D.slow = 0; const p = WaffleNavHost.project(); return [p.revisions?.length ?? 0, p.releases?.length ?? 0]; }), [0, 0]);
        if (answer === others) { // the new checks show, and ask for their reason again
          const now = await drc(); assert.equal(now === was, what === "as many other problems", was + " " + now);
          if (which === "Board revisions") assert.equal(await dialog.getByRole("textbox", {name: /^Reason to release despite Design rules/}).inputValue(), "");
          else assert.equal(await dialog.getByRole("button", {name: "Override…"}).count(), 1);
        }
        if (again) {
          await reasons("Seen again"); await press(dialog, go);
          const said = await outcome(); assert.match(said, /^Released /, which + " with the reason given again: " + said);
          const {overrides, gate} = await page.evaluate(() => { const p = WaffleNavHost.project(), r = p.releases.at(-1); return {overrides: p.revisions?.[0]?.overrides ?? r.overrides, gate: (p.revisions?.[0]?.checks ?? r.gates).find(c => (c.id ?? c.check) === "drc").summary}; });
          assert.ok(gate.startsWith(await drc() + " violation") && !gate.startsWith(was + " "), gate + ", was " + was);
          assert.deepEqual(["drc", "erc"].map(id => overrides.find(o => o.check === id).reason), ["Seen again", "Bench board"]);
          continue;
        }
        assert.equal(await page.evaluate(() => { for (let n = 0; n < 4 && D.poured(); n++) WaffleNavHost.act("undo"); return D.poured(); }), false, "never poured again");
      }
      if (again) { assert.deepEqual(errors, []); await page.close(); continue; }
      await checked(true);
      const before = await stamp(); await press(dialog, go);
      const said = await outcome(); assert.match(said, /^Released /, which + " with pours that are due: " + said);
      assert.ok(await stamp() > before + 1, which + ": the pours were due, and were filled as an edit");
      if (which === "File > Release") { // The checks, and a release without copper, wait for a refill that is due: no worker gets a design whose copper is about to change.
        const r = await page.evaluate(async () => {
          const H = WaffleNavHost, p = H.project(), doc = H.doc(), Start = Worker, pending = () => WafflePolygonPour.live.pendingSave(doc) !== null, out = {}; let atStart;
          const [x, y] = doc.items.find(i => i.kind === "polygon").points[0];
          const edit = dy => { const id = crypto.randomUUID(); H.edit(() => { doc.items.push({id, kind: "track", layer: "Top", net: "", width: .2, points: [[x + 2, y + dy], [x + 4, y + dy]]}); }, "Track", [{doc, items: [id]}]); return pending(); };
          const post = Start.prototype.postMessage, own = new WeakSet(); Start.prototype.postMessage = function (...m) { if (own.has(this)) post.apply(this, m); else setTimeout(() => post.apply(this, m), 1000); };   // a refill that takes its time
          globalThis.Worker = class extends Start { constructor(...a) { super(...a); own.add(this); } postMessage(m, ...rest) { if (m?.type === "init") atStart ||= pending(); super.postMessage(m, ...rest); } };
          const W = WaffleReleaseSession.open(), set = {name: "Rules", outputs: [{id: "d", kind: "drc", enabled: true}], package: {mode: "folder"}, folder: "x"};
          for (const [i, work] of ["check", "release"].entries()) { atStart = false; const due = edit(2 + i / 2); out[work] = await W[work](p, set, {force: true, git: {available: false}}).done.then(() => [due, atStart], e => e.message); }
          W.close(); globalThis.Worker = Start; Start.prototype.postMessage = post; return out;
        });
        assert.deepEqual(r, {check: [true, false], release: [true, false]}, "[due after the edit, still due when its worker started]");
      }
      assert.deepEqual(errors, []); await page.close();
    }
    assert.deepEqual(errors, []);
    console.log("PASS browser release session: counted progress, one worker, a cancel at every step, an edit meanwhile refuses it, and both dialogs on it");
  } finally { await browser.close(); server.close(); fs.rmSync(tmp, {recursive: true, force: true}); }
});
