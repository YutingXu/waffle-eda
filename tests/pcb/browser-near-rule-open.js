"use strict";
// A clearance rule scoped near a part holds from the moment its board opens, whichever of its modules
// arrives first (#776). The anchor's extent comes from dfa.js. When design-query.js ran before it, the rule
// matched nothing, and that answer was kept until the next edit: the board's own copper was called stale and
// poured again too close to the anchor's tracks.
// The server holds one script until the page can go no further without it, then lets it go. Every open must
// give what a page with all modules loaded gives.
const assert = require("node:assert/strict");
const serveApp = require("../support/browser-app-server.cjs");

const DFA = "/packages/dfm-dfa/dfa.js", QUERY = "/packages/query/design-query.js";
const object = {languageVersion:1, source:"object"};

// One pour on Top around U1 and a track on another net 1.6 mm from it: 0.2 mm clearance, 0.9 mm near U1.
function board() {
  const pad = (number, x) => ({number, x, y:0, diameter:1.4, drill:.7, shape:"round", layer:"Multi"});
  return {format:"atrium", version:1, formatVersion:5, id:"near-project", name:"Near rule",
    library:[{id:"hdr", kind:"component", name:"HDR2", footprint:{name:"HDR2", pads:[pad("1",-1.27), pad("2",1.27)], shapes:[]}}],
    documents:[{id:"near-board", kind:"pcb", name:"Board", grid:.5, outline:[[0,0],[40,0],[40,30],[0,30]], items:[
      {id:"u1", kind:"part", def:"hdr", layer:"Top", x:20, y:15, angle:0, ref:"U1", pinNets:{1:"GND", 2:"SIG"}},
      {id:"near", kind:"track", layer:"Top", net:"OTHER", width:.3, points:[[19,17],[23,17]]},
      {id:"pour", kind:"polygon", layer:"Top", net:"GND", points:[[1,1],[39,1],[39,29],[1,29]], closed:true, removeDeadCopper:true}]}],
    rules:{format:"atrium-rules", version:3, units:"mm", list:[
      {id:"r-near", type:"clearance", name:"Near U1", enabled:true, priority:1, gap:.9, scope2:object,
        scope:{languageVersion:1, source:"object near U1 within 3 mm",
          bindings:[{id:"b1", name:"U1", span:[12,14], target:{scope:"item", docId:"near-board", itemId:"u1"}}]}},
      {id:"r-all", type:"clearance", name:"Everywhere", enabled:true, priority:2, gap:.2, scope:object, scope2:object}]}};
}

// What the open board says once its modules are there: the clearance rule of the track, the pours it calls
// stale, and the area of the copper it would write. Read at the first moment it answers, before a refill.
const look = async page => (await page.waitForFunction(() => {
  const h = WaffleNavHost, P = globalThis.WafflePolygonPour, doc = h.doc(), cx = {project:h.project(), defs:h.defs()};
  if (doc?.id !== "near-board" || !P || !globalThis.WaffleDFA || !globalThis.WaffleDesignQuery) return false;
  const report = P.inspectCopper(doc, cx.defs, cx);
  if (report.state === "pending") return false;
  const area = P.outputCopper(doc, cx.defs, cx).regions.flatMap(r => P.rings(r)).reduce((n, ring) => n + P._internal.area2(ring) / 2, 0);
  return {rule:WaffleRules.compiled(doc, cx).first("clearance", {...doc.items.find(i => i.id === "near")})?.name,
    stale:report.stale.length, area:+area.toFixed(3)};
})).jsonValue();
const open = (page, project) => page.evaluate(async json => {
  await WaffleNavHost.replaceProject(JSON.parse(json), {force:true});
}, JSON.stringify(project));

async function run(browser) {
  let held = null; // {path, wait, asked, arrived()}
  const app = await serveApp({beforeRead(pathname) {
    if (pathname !== held?.path) return null;
    held.arrived();
    return held.wait;
  }});
  const withPage = async work => {
    const page = await browser.newPage({viewport:{width:1280, height:800}}), errors = [];
    page.on("pageerror", e => errors.push(e.message));
    try {
      await page.goto(app.url);
      await page.waitForFunction(() => globalThis.WaffleNavHost?.replaceProject);
      const result = await work(page);
      assert.deepEqual(errors, [], "no page errors");
      return result;
    } finally { await page.close(); }
  };
  try {
    // Every module first, then the board: its poured project is what the other opens read.
    const modules = ["WaffleRules", "WaffleDFA", "WaffleDesignQuery", "WafflePolygonPour"];
    const pour = project => withPage(async page => {
      await page.evaluate(names => WaffleLazy.need(names), modules);
      await open(page, project);
      await page.evaluate(() => WafflePolygonPour.settle(WaffleNavHost.doc(), WaffleNavHost.defs(), {project:WaffleNavHost.project()}));
      return {want:await look(page), project:await page.evaluate(() => JSON.parse(JSON.stringify(WaffleNavHost.project())))};
    });
    const plain = board(); plain.rules.list.shift();
    const {want:without} = await pour(plain), poured = await pour(board());
    assert.equal(poured.want.rule, "Near U1");
    assert.ok(poured.want.area < without.area - 1, "the near rule moves the pour: " + poured.want.area + " mm² with it, " + without.area + " without");
    assert.equal(poured.want.stale, 0);

    for (const path of [DFA, QUERY, null]) {
      let release;
      const hold = path && {path, wait:new Promise(resolve => { release = resolve; })};
      if (hold) hold.asked = new Promise(resolve => { hold.arrived = resolve; });
      try {
        const got = await withPage(async page => {
          // A plain board first, so that everything else a board needs is there and only the held script is waited for.
          await open(page, {...board(), id:"plain-project", rules:undefined, documents:[{...board().documents[0], id:"plain-board", items:[]}]});
          held = hold;
          // The query compiler is asked for by itself, before the board asks for dfa.js, as Query does. It must bring
          // dfa.js along.
          await page.evaluate(json => {
            WaffleLazy.need(["WaffleDesignQuery", "WafflePolygonPour"]);
            WaffleNavHost.replaceProject(JSON.parse(json), {force:true});
          }, JSON.stringify(poured.project));
          if (path) {
            // As far as the page gets without the held script. Either the query compiler waits behind it (scripts run
            // in the order they were added), or the compiler has run without it and the board has opened: then the
            // rules are compiled there, as a draw compiles them.
            await page.waitForFunction(([path, query]) => {
              const at = file => [...document.scripts].findIndex(s => s.src && new URL(s.src).pathname.endsWith(file));
              if (at(path) < 0) return false;
              if (!globalThis.WaffleDesignQuery) return at(query) >= at(path);
              const h = WaffleNavHost, doc = h.doc();
              return doc?.id === "near-board" && !!globalThis.WaffleRules?.compiled(doc, {project:h.project(), defs:h.defs()});
            }, [path, QUERY]);
            await hold.asked;
            release();
          } else await page.evaluate(() => WaffleLazy.need("WaffleDFA"));
          return look(page);
        });
        assert.deepEqual(got, poured.want, (path ? path + " arrived last" : "no script held") + ": the open board has its near rule and its copper");
      } finally { release?.(); held = null; }
    }
    // A query on a schematic now brings dfa.js too. Its board-only menu item stays out of the command palette there.
    await withPage(async page => {
      await open(page, {...board(), id:"sheet-project", library:[], rules:undefined, documents:[{id:"sheet", kind:"schematic", name:"Sheet", grid:1, outline:[[0,0],[100,0],[100,80],[0,80]], items:[]}]});
      await page.evaluate(() => WaffleLazy.need("WaffleDesignQuery"));
      const hidden = () => page.evaluate(() => [document.body.dataset.kind, ...[...document.querySelectorAll('[data-action="dfa-live"]')].map(b => b.hidden)]);
      const [kind, ...items] = await hidden();
      assert.equal(kind, "schematic");
      assert.ok(items.length && items.every(Boolean), "the live DFA item is hidden on a schematic: " + items);
    });
    console.log("PASS a near rule holds from the open, with dfa.js last, design-query.js last and nothing held");
  } finally { await app.close(); }
}

module.exports = run;
if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {headless:true, executablePath:process.env.CHROME} : {headless:true, channel:"chrome"}, run,
    error => { console.error(error); process.exitCode = 1; });
}
