"use strict";
// A page where no worker may run (missing Worker, or CSP worker-src 'none') still runs live
// refills and Repour All on the page, with exact copper and no refill/preview fault notice.
const assert = require("node:assert/strict");
const {createStaticServer} = require("../support/browser-app-server.cjs");

async function serveAppWithHeaders(headers = {}) {
  const server = createStaticServer();
  const handle = server.listeners("request")[0];
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    handle(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/index.html`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

async function exercise(browser, url, {dropWorker = false, repourFirst = false, label}) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}});
  page.setDefaultTimeout(20000);
  const pageErrors = [];
  page.on("pageerror", e => pageErrors.push(e.message));
  await page.addInitScript(removeWorker => {
    localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));
    if (removeWorker) delete window.Worker;
  }, dropWorker);
  try {
    await page.goto(url);
    await page.waitForFunction(() => Boolean(globalThis.WaffleNavHost?.project?.()));
    const result = await page.evaluate(async repourFirst => {
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      await WaffleLazy.need(["WaffleRules", "WafflePolygonPour"]);
      const P = WafflePolygonPour, H = WaffleNavHost;
      const p = Waffle.project("Fallback"), d = p.documents.find(x => x.kind === "pcb");
      d.outline = [[0, 0], [40, 0], [40, 25], [0, 25]];
      d.items = Array.from({length: 8}, (_, k) => ({id: "v" + k, kind: "via", x: 4 + k * 4, y: 10, net: k % 2 ? "SIG" : "GND", diameter: .6, drill: .3, layer: "Multi"}));
      d.items.push(P.make([[1, 1], [39, 1], [39, 24], [1, 24]], {id: "pour", net: "GND", layer: "Top"}));
      P.apply(d, new Map(p.library.map(x => [x.id, x])), {});
      if (repourFirst) P.live.setMode("manual");
      await H.replaceProject(p, {force: true, dirty: false});
      const b = H.project().documents.find(x => x.kind === "pcb");
      await H.selectDocument(b.id);
      const exact = () => JSON.stringify(b.pcbDrawing.pours) === JSON.stringify(P.repourAll(b, H.defs(), {project: H.project(), reuse: false}).regions);
      const settle = async (ms = 10000) => {
        const t = performance.now();
        while ((P.live.busy || P.stale(b, H.defs()).length) && performance.now() - t < ms) await wait(20);
        return P.stale(b, H.defs()).length;
      };
      const move = dx => H.edit(() => { b.items[1].x += dx; });

      let firstRepourStale = 0, firstRepourExact = true;
      if (repourFirst) {
        move(.4);
        await P.repour(b, H.defs(), {project: H.project()}, fn => H.edit(fn), () => {});
        firstRepourStale = P.stale(b, H.defs()).length;
        firstRepourExact = exact();
        P.live.setMode("live");
      }

      move(.3);
      const afterEditStale = await settle();
      const afterEditExact = exact();
      const transport = P.live.last?.transport || null;

      // Also test Repour All in manual mode after live refill has run.
      P.live.setMode("manual");
      move(.3);
      const staleBeforeRepour = P.stale(b, H.defs()).length;
      await P.repour(b, H.defs(), {project: H.project()}, fn => H.edit(fn), () => {});
      const afterRepourStale = P.stale(b, H.defs()).length;
      const afterRepourExact = exact();

      const pourFailures = (globalThis.WaffleFaults?.failed?.() || []).filter(f => /^(?:refill|tiles)(?::|$)/.test(f.id));
      return {
        hasWorker: typeof Worker === "function",
        canStart: globalThis.WaffleWorkerPool?.canStart?.() ?? false,
        firstRepourStale, firstRepourExact,
        afterEditStale, afterEditExact, transport,
        staleBeforeRepour, afterRepourStale, afterRepourExact,
        pourFailures
      };
    }, repourFirst);
    assert.deepEqual(pageErrors, [], label + ": no uncaught page errors");
    assert.equal(result.hasWorker, !dropWorker, label + ": Worker global state");
    assert.equal(result.canStart, false, label + ": WorkerPool knows workers cannot start");
    assert.equal(result.firstRepourStale, 0, label + ": initial Repour All settled");
    assert.equal(result.firstRepourExact, true, label + ": initial Repour All copper is exact");
    assert.equal(result.afterEditStale, 0, label + ": live refill settled on the page");
    assert.equal(result.afterEditExact, true, label + ": live refill copper is exact");
    assert.equal(result.transport, null, label + ": live refill ran on the page, not in a worker");
    assert.ok(result.staleBeforeRepour > 0, label + ": edit dirtied the pour before Repour All");
    assert.equal(result.afterRepourStale, 0, label + ": Repour All settled on the page");
    assert.equal(result.afterRepourExact, true, label + ": Repour All copper is exact");
    assert.deepEqual(result.pourFailures, [], label + ": no refill or tile fault recorded");
  } finally {
    await page.close();
  }
}

async function run(browser) {
  const plain = await serveAppWithHeaders();
  const csp = await serveAppWithHeaders({"Content-Security-Policy": "worker-src 'none'"});
  try {
    await exercise(browser, plain.url, {dropWorker: true, label: "no Worker"});
    await exercise(browser, csp.url, {label: "CSP worker-src none (refill first)"});
    await exercise(browser, csp.url, {repourFirst: true, label: "CSP worker-src none (Repour All first)"});
    console.log("PASS browser-worker-fallback: live refill and Repour All work on the page without Worker and under CSP worker-src 'none'");
  } finally {
    await plain.close();
    await csp.close();
  }
}

module.exports = run;
if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    run,
    e => { console.error(e); process.exitCode = 1; }
  );
}
