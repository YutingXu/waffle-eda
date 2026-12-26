"use strict";
// Run after preparing the app assets. This suite uses trusted Chromium input,
// real dedicated Workers and the same Git helper as the desktop application.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {parseArgs} = require("node:util");
const {startTrace, summarizeFile} = require("../../scripts/ci/interaction_trace.cjs");
const serveApp = require("../support/browser-app-server.cjs");
const {installProbe, rendererProbes, rendererSourceProbes, observed} = require("./support/worker-probe.cjs");
const {git} = require("./support/result-search.cjs");

const queryEngine = [
  "WaffleQueryService.search", "WaffleQueryService.selection", "WaffleQueryService.plan",
  "WaffleDesignQuery.parse", "WaffleDesignQuery.prepare", "WaffleDesignQuery.compile",
  "WaffleDesignQueryParser.parse", "WaffleDesignQueryIndex.runDocument", "WaffleQueryFields.complete"
];
const findEngine = [
  "WaffleFindReplace.search", "WaffleFindReplace.searchSteps",
  "WaffleFindReplace.replacementPlan", "WaffleFindReplace.replace"
];

async function search(page, cdp) {
  const intentProject = "worker-intent-project";
  await rendererSourceProbes(cdp, "packages/insights/net-intent-index.js", ["sheetFacts", "findRegulators"], intentProject);
  await page.addScriptTag({path:path.resolve(__dirname, "../schematic/sch-bench-project.js")});
  const {refs, revision, stats, intentDoc, jobsBeforeOpen} = await page.evaluate(async intentProject => {
    const h = WaffleNavHost;
    await WaffleLazy.need(["WaffleSchObjects", "WaffleInsightsUI"]);
    const {project, stats} = makeAtriumSchBenchProject({sheets:30, cells:80});
    project.id = intentProject;
    project.documents = project.documents.filter(doc => doc.kind === "schematic");
    project.parameters = {WorkerTolerance:"10 mm"};
    const sheet = project.documents[0];
    const originalItems = sheet.items.length;
    const place = (ref, label, category, x, terms, parameters) => {
      const id = "worker-intent-" + label, def = {id, name:label, category, prefix:"U", symbol:{
        pins:terms.map(([name], i) => ({number:String(i + 1), name, x:0, y:i * 5, electrical:4})), shapes:[]
      }};
      const part = {id:id + "-part", kind:"part", ref, def:id, x, y:-80, angle:0, parameters};
      project.library.push(def);
      sheet.items.push(part);
      Waffle.pins(part, def, "schematic").forEach((pin, i) => {
        sheet.items.push({kind:"netlabel", id:id + "-net-" + pin.number,
          text:terms[i][1], x:pin.at[0], y:pin.at[1]});
      });
    };
    place("U90999", "regulator", "Voltage regulator", 0,
      [["VIN","INTENT_INPUT"], ["VOUT","INTENT_HEATER"], ["GND","GND"]], {Vout:"48 V"});
    place("U91000", "load", "IC", 20, [["VDD_1V8","INTENT_HEATER"]], {});
    stats.items += sheet.items.length - originalItems;
    const jobsBeforeOpen = waffleWorkerProbe.jobs.length;
    await h.replaceProject(project, {force:true});
    globalThis.WaffleStartPage?.close();
    const refs = project.documents.at(-1).items.filter(item => item.kind === "part").slice(-4)
      .map(item => item.ref);
    await WaffleLazy.need("WaffleButterEditor");
    await (await WaffleLazy.need("WaffleQueryUI")).open();
    // Keep the independent headless API loaded as a tripwire for a UI fallback.
    await WaffleLazy.need(["WaffleQueryService", "WaffleFindReplace"]);
    return {refs, revision:h.revision(), stats, intentDoc:sheet.id, jobsBeforeOpen};
  }, intentProject);
  const query = page.locator(".intel-query-source");
  await query.waitFor();
  await rendererProbes(cdp, [...queryEngine, ...findEngine]);
  let generation;
  const sameProjection = (proof, operation) => {
    const completed = proof.jobs.find(job => job.operation === operation && job.replies.length);
    assert.ok(completed?.generation != null, "Missing generation for " + operation);
    generation ??= completed.generation;
    assert.equal(completed.generation, generation, operation + " reseeded an unchanged design");
  };

  // Warm the same document revision with a different expression and verify
  // both first query processing and subsequent terms on that live snapshot.
  for (const [i, ref] of [refs[0], refs[1], refs[2], refs[1]].entries()) {
    const source = 'part where designator = "' + ref + '"';
    const proof = await observed(page, "query-" + i, {operations:["query-search"], input:"input"}, async () => {
      await query.fill(source);
      await page.waitForFunction(({source,ref}) => {
        const state = WaffleQueryUI.state();
        const row = document.querySelector('.intel-query-results [data-index="0"] .ui-row-title');
        return state.source === source && state.kind === "complete" && row?.textContent === ref && row.getClientRects().length;
      }, {source, ref});
    });
    sameProjection(proof, "query-search");
    assert.equal(await page.evaluate(() => WaffleNavHost.revision()), revision);
  }
  const fields = await observed(page, "query-field-completion", {operations:["query-fields"], input:"input"}, async () => {
    await query.fill("part where WorkerTol");
    await page.locator(".intel-query-editor .ui-select-option").filter({hasText:/^WorkerTolerance\b/}).waitFor();
    await query.press("Tab");
    assert.equal(await query.inputValue(), "part where WorkerTolerance ");
  });
  sameProjection(fields, "query-fields");
  // Lint notes (#358) come from the worker too: a contradiction is reported without a renderer parse.
  const linted = await observed(page, "query-lint", {operations:["query-search", "query-lint"], input:"input"}, async () => {
    await query.fill('part where designator = "' + refs[0] + '" and not designator = "' + refs[0] + '"');
    await page.locator(".ui-notice", {hasText:"a condition and its negation"}).waitFor();
  });
  sameProjection(linted, "query-lint");

  await page.evaluate(() => WaffleNavHost.act("find-replace"));
  const dialog = page.locator('[data-tool-surface="find-replace"]'), find = dialog.locator(".fr-find");
  await dialog.getByLabel("Scope", {exact:true}).selectOption("project");
  for (const [i, ref] of [refs[0], refs[2], refs[3], refs[2]].entries()) {
    const proof = await observed(page, "find-" + i, {operations:["find-search"], input:"input"}, async () => {
      await find.fill(ref);
      await dialog.locator(".ui-list .ui-row mark").filter({hasText:new RegExp("^" + ref + "$")}).first().waitFor();
    });
    sameProjection(proof, "find-search");
    assert.equal(await page.evaluate(() => WaffleNavHost.revision()), revision);
  }
  await find.press("Escape");
  await verifyIntent(page, {intentProject, intentDoc, jobsBeforeOpen});
  console.log("Query and Find fixture:", stats.items, "schematic objects");
}

async function verifyIntent(page, {intentProject, intentDoc, jobsBeforeOpen}) {
  const prior = /U91000 pin VDD_1V8 .*INTENT_HEATER.*48 V from Vout on U90999/;
  const fresh = /U90999 pin VOUT supplies 48 V from Vout on U90999, but 1V8 is named for 1\.8 V/;
  async function hint(part, pattern) {
    const ready = await page.waitForFunction(({part, source, doc}) => WaffleInsightsUI.current().some(row =>
      row.check === "railPinMismatch" && row.doc === doc && row.objects.includes(part) && new RegExp(source).test(row.message)),
      {part, source:pattern.source, doc:intentDoc});
    await ready.dispose();
  }
  const opened = await page.waitForFunction(({from, intentProject, intentDoc}) => {
    const calls = waffleWorkerProbe.renderer.filter(call => call.projectId === intentProject);
    if (calls.length || waffleWorkerProbe.jobs.slice(from).some(job =>
      job.operation === "schematic-insights" && job.documentId === intentDoc &&
      job.replies.some(reply => reply.type === "result" && !reply.error))) return {calls};
  }, {from:jobsBeforeOpen, intentProject, intentDoc});
  try {assert.deepEqual((await opened.jsonValue()).calls, [], "Opening the project ran the bulk intent index in the editor");}
  finally {await opened.dispose();}
  await hint("worker-intent-load-part", prior);
  await page.evaluate(() => WaffleNavHost.act("insights-panel"));
  const messages = page.locator(".msg-panel");
  await messages.locator("input[type=search]").fill("48 V from Vout");
  await messages.locator(".msg-col-text").filter({hasText:prior}).waitFor();

  await page.evaluate(() => WaffleNavHost.act("find-replace"));
  const dialog = page.locator('[data-tool-surface="find-replace"]');
  await dialog.getByLabel("Scope", {exact:true}).selectOption("project");
  await dialog.locator(".fr-find").fill("INTENT_HEATER");
  await dialog.locator(".fr-replace").fill("1V8");
  await dialog.locator(".ui-list .ui-row").nth(1).waitFor();
  await observed(page, "net-intent-rename", {operations:["find-replace", "schematic-insights"], input:"click"}, async () => {
    await dialog.getByRole("button", {name:"Replace all", exact:true}).click();
    await hint("worker-intent-regulator-part", fresh);
    await dialog.locator(".fr-find").press("Escape");
    await messages.locator(".msg-col-text").filter({hasText:fresh}).waitFor();
    const names = await page.evaluate(doc => ["worker-intent-regulator-net-2", "worker-intent-load-net-1"]
      .map(id => WaffleNavHost.docById(doc).items.find(item => item.id === id)?.text), intentDoc);
    assert.deepEqual(names, ["1V8", "1V8"], "The labels on both real terminals were updated");
    assert.equal(await messages.locator(".msg-col-text").filter({hasText:prior}).count(), 0,
      "The previous load warning disappears when the new rail name reveals the regulator fault");
  });
  await page.waitForFunction(() => !WaffleInsightsUI.running());
  const renderer = await page.evaluate(id => waffleWorkerProbe.renderer.filter(call => call.projectId === id), intentProject);
  assert.deepEqual(renderer, [], "The project-open and net-edit Insights passes never ran the bulk intent index in the editor");
  console.log("Net intent shows the regulator evidence and replaces the old warning after a net edit");
}

async function fanoutProject(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    WafflePower.setMode("always");
    const R = await WaffleLazy.need("WaffleDesignQueryRecord");
    const terminal = {id:"worker-terminal", name:"Terminal", symbol:{
      pins:[{number:"1", name:"1", x:0, y:0, electrical:4}], shapes:[]
    }};
    const project = Waffle.project("Worker fanout", [terminal]);
    project.rules = {format:"atrium-rules", version:3, units:"mm", list:[{
      id:"worker-global", type:"ercNetScope", name:"Net Identifier Scope", enabled:true,
      priority:1, where:"schematic", scope:R.selector("all"), netScope:"global"
    }]};
    project.documents = ["local", "remote"].map((id, sheet) => {
      const d = {...Waffle.sheet("schematic", id), id};
      for (let i = 0; i < 128; i++) {
        const number = i * 2 + 1 + sheet, x = i % 16 * 10, y = Math.floor(i / 16) * 10;
        d.items.push({kind:"part", id:"pin-" + number, ref:"TP" + number, def:terminal.id, x, y, angle:0, value:""});
        if (i) d.items.push({kind:"wire", id:id + "-wire-" + i,
          points:[[(i - 1) % 16 * 10, Math.floor((i - 1) / 16) * 10], [x,y]]});
      }
      d.items.push({kind:"netlabel", id:id + "-label", text:"FANOUT_A", x:0, y:0});
      // On the 1.27 mm grid, so the Off-grid objects warning (#334) puts no problem marker over the port's connection card.
      d.items.push({...WaffleSchObjects.make("port", [20.32,101.6], {text:"WORKER_LINK", io:sheet ? "output" : "input"}),
        id:id + "-port"});
      return d;
    });
    await h.replaceProject(project, {force:true});
    h.selectDocument("local");
    globalThis.WaffleStartPage?.close();
    await WaffleLazy.need(["WaffleNavigatorPanel", "WaffleConnectionPreview", "WaffleChecks", "WaffleERC",
      "WaffleFindReplace", "WaffleNetsPanel"]);
    h.act("navigator-panel");
    WaffleChecks.scheduler.plan("erc", {now:true});
    h.on("frame", () => { window.waffleWorkerFrame = {doc:h.currentId(), net:h.highlight(), selection:h.selection()}; });
  });
}

async function schematic(page, cdp) {
  await fanoutProject(page);
  await rendererProbes(cdp, [...findEngine, "WaffleERC.runAsync", "WaffleERC.steps",
    "WaffleHierarchy.compile", "WaffleHierarchy.compileCached", "WaffleSheetConnections.stages",
    "WaffleNavigatorPanel.model", "WaffleNavigatorPanel.flatten", "WaffleNetsPanel.summary"]);
  const filter = page.getByRole("searchbox", {name:"Filter objects"});
  const net = name => page.locator('.navp-row[data-type="net"]').filter({has:page.getByText(name, {exact:true})});
  await filter.fill("FANOUT");
  await net("FANOUT_A").filter({hasText:"256 pins"}).waitFor();

  await observed(page, "navigator-filter", {operations:["schematic-navigator"], input:"input"}, async () => {
    await filter.fill("FANOUT_A");
    await net("FANOUT_A").filter({hasText:"256 pins"}).waitFor();
  });
  await observed(page, "navigator-latest-filter-enter", {operations:["schematic-navigator"], input:"input"}, async () => {
    const tree = page.getByRole("tree", {name:"Compiled design"});
    await filter.fill("TP127");
    await filter.fill("TP198");
    await filter.press("Enter");
    await tree.getByText("TP198", {exact:true}).waitFor();
    await page.waitForFunction(() => WaffleNavHost.currentId() === "remote" && WaffleNavHost.selection().includes("pin-198"));
    assert.equal(await tree.getByText("TP127", {exact:true}).count(),0);
  });
  await page.evaluate(() => WaffleNavHost.selectDocument("local"));
  await filter.fill("FANOUT_A");
  await page.locator('.navp-row[data-type="net"][aria-expanded="false"]').filter({hasText:"FANOUT_A"}).waitFor();
  await observed(page, "navigator-expand", {operations:[], input:"click"}, async () => {
    await net("FANOUT_A").locator(".navp-twisty").click();
    await page.getByText("TP2-1", {exact:true}).waitFor();
    assert.equal(await page.evaluate(() => WaffleNavigatorPanel.rows().filter(row => row.type === "pin").length), 256);
  });
  await observed(page, "navigator-remote-terminal", {operations:[], input:"click"}, async () => {
    await page.getByText("TP2-1", {exact:true}).click();
    await page.waitForFunction(() => {
      const f = window.waffleWorkerFrame;
      return f?.doc === "remote" && f.net === "FANOUT_A" && f.selection.includes("pin-2") &&
        document.querySelector('.navp-row[data-type="pin"].is-lit');
    });
  });

  // Efficiency mode leaves connections cold until a real canvas hover asks.
  // Put a separate port in view so pin highlights cannot obscure the test.
  const point = await page.evaluate(() => {
    const h = WaffleNavHost, doc = h.doc(), port = doc.items.find(item => item.id === "remote-port");
    WaffleCamera.land();
    h.view().restoreCamera({cx:port.x, cy:port.y, scale:16, referenceScale:16});
    h.redraw();
    const canvas = h.canvas(), rect = canvas.getBoundingClientRect();
    const [x,y] = h.view().worldToScreen([port.x,port.y]);
    for (let dx = -120; dx <= 120; dx += 3) {
      const client = [rect.left + x + dx, rect.top + y];
      if (document.elementFromPoint(...client) === canvas && h.hit(canvas, ...client)?.item?.id === port.id) return client;
    }
    return null;
  });
  assert.ok(point, "The remote connection port must be visible");
  await observed(page, "connection-preview", {operations:["schematic-connections"], input:"pointermove"}, async () => {
    await page.mouse.move(...point);
    await page.locator('.sheet-connection-card .sheet-connection-target[data-item="local-port"]').waitFor();
  });
  await page.evaluate(() => WafflePower.setMode("off"));

  await page.evaluate(() => WaffleNavHost.act("find-replace"));
  const dialog = page.locator('[data-tool-surface="find-replace"]');
  await dialog.getByLabel("Scope", {exact:true}).selectOption("project");
  await filter.fill("FANOUT");
  async function rename(name, before, after, operations, displayed) {
    await dialog.locator(".fr-find").fill(before);
    await dialog.locator(".fr-replace").fill(after);
    await dialog.locator(".ui-list .ui-row").nth(1).waitFor();
    const revision = await page.evaluate(() => WaffleNavHost.revision());
    await observed(page, name, {operations:["find-replace", "schematic-live", ...operations], input:"click"}, async () => {
      await dialog.getByRole("button", {name:"Replace all", exact:true}).click();
      await displayed();
      await page.waitForFunction(async ({before,after}) => {
        const names = (await WaffleLiveSchematic.request(WaffleNavHost).catch(() => null))?.hierarchy.nets || [];
        return names.some(n => n.name === after && n.pins.length === 256) &&
          !names.some(n => n.name === before) &&
          WaffleNavHost.project().documents.every(d => d.items.find(i => i.id === d.id + "-label").text === after);
      }, {before,after});
    });
    assert.ok(await page.evaluate(() => WaffleNavHost.revision()) > revision, "Rename commits an editor revision");
  }
  const navigatorCount = name => net(name).filter({hasText:"256 pins"}).waitFor();
  await rename("rename-0", "FANOUT_A", "FANOUT_B", ["schematic-navigator"], () => navigatorCount("FANOUT_B"));
  await rename("rename-1", "FANOUT_B", "FANOUT_A", ["schematic-navigator"], () => navigatorCount("FANOUT_A"));

  await page.evaluate(() => WaffleNavHost.act("nets-panel"));
  const grid = page.getByRole("grid", {name:"Nets", exact:true});
  await page.getByRole("searchbox", {name:"Filter nets"}).fill("FANOUT");
  const netRow = name => grid.getByRole("row").filter({has:page.getByRole("gridcell", {name, exact:true})});
  await netRow("FANOUT_A").waitFor();
  assert.equal(await netRow("FANOUT_A").getByRole("gridcell").last().textContent(), "256");
  await rename("rename-active-nets-table", "FANOUT_A", "FANOUT_C", ["schematic-nets"], async () => {
    await netRow("FANOUT_C").waitFor();
    assert.equal(await netRow("FANOUT_C").getByRole("gridcell").last().textContent(), "256");
    assert.equal(await netRow("FANOUT_A").count(), 0, "The open Nets table removes its old row");
  });
  await page.evaluate(async () => {
    const h = WaffleNavHost, project = Waffle.project("Windowed Navigator", h.project().library);
    WaffleToolSurface.get("find-replace").close();
    const local = project.documents[0], remote = Waffle.sheet("schematic", "Windowed remote");
    project.documents = [local,remote];
    for (let i=0;i<900;i++) local.items.push({kind:"part",id:"window-"+i,ref:"WINDOW"+(i+1),
      def:project.library[0].id,value:"Window fixture",x:i*3,y:0,angle:0});
    remote.items.push({...WaffleSchObjects.make("port",[0,0],{text:"Last remote port"}),id:"last-port"});
    await h.replaceProject(project,{force:true});
    if (!WaffleNavigatorPanel.isOpen()) h.act("navigator-panel");
  });
  await filter.fill("");
  const tree = page.getByRole("tree",{name:"Compiled design"});
  await tree.getByText("WINDOW1",{exact:true}).waitFor();
  const loaded = await page.evaluate(() => {
    const rows=WaffleNavigatorPanel.rows();
    return [rows.length,rows.filter(Boolean).length];
  });
  assert.ok(loaded[0]>900 && loaded[1]<=64, "A large tree receives one viewport of rows");
  await observed(page, "navigator-window-end-enter", {operations:["schematic-navigator"], input:"keydown"}, async () => {
    await tree.press("End");
    await tree.press("Enter");
    await tree.locator('.navp-row[data-type="port"]').getByText("Last remote port",{exact:true}).waitFor();
    await page.waitForFunction(() => WaffleNavHost.doc().name==="Windowed remote" && WaffleNavHost.selection().includes("last-port"));
  });
}

async function eco(page, cdp) {
  await page.evaluate(() => WaffleLazy.need(["WaffleECO", "WaffleSyncStatus", "WaffleChecks", "WaffleDesignWorker"]));
  await rendererProbes(cdp, ["WaffleECO.plan", "WaffleECO.planAsync"]);
  const ready = (text, previousCount, removed) => page.waitForFunction(({text, previousCount, removed}) => {
    const status = WaffleSyncStatus.state(), findings = WaffleChecks.violations({check:"cross.sync"});
    return status.checked && status.count !== previousCount &&
      findings.some(v => v.text.includes(text)) && (!removed || !findings.some(v => v.text.includes(removed)));
  }, {text, previousCount, removed});
  async function parity() {
    const result = await page.evaluate(() => {
      const p = WaffleNavHost.project(), board = p.documents.find(d => d.kind === "pcb");
      const plan = WaffleECO.plan(p, {board:board.id, scope:"*", direction:"pcb"});
      const expected = WaffleECOFindings.forBoard(p, board, plan).map(WaffleChecksCross.fromCross);
      const actual = WaffleChecks.violations({source:"cross"}).filter(v => v.check === "cross.sync");
      const {positionEvidence, ...summary} = WaffleECO.comparisonSummary(plan);
      const status = WaffleSyncStatus.state();
      return {expected, actual, summary, counts:Object.fromEntries(Object.keys(summary).map(key => [key, status[key]]))};
    });
    assert.deepEqual(result.actual, result.expected, "The online findings equal the full plan, including their locations");
    assert.deepEqual(result.counts, result.summary, "The status counts equal the full plan");
  }
  async function check(name, text, action, removed) {
    const previousCount = await page.evaluate(() => WaffleSyncStatus.state().count);
    await observed(page, name, {operations:["eco-compare"]}, async () => {
      await action();
      await ready(text, previousCount, removed);
    });
    await parity();
  }
  await check("eco-project-open", "R900", () => page.evaluate(async () => {
    const p = WaffleParts.example(), [sheet, board] = p.documents;
    const resistor = {...Waffle.clone(p.library.find(d => d.id === "std-r")), id:"worker-board-resistor"};
    p.library.push(resistor);
    board.items.find(i => i.id === "b-R1").def = resistor.id;
    sheet.items.push({...sheet.items.find(i => i.id === "s-R1"), id:"s-R900", ref:"R900", x:210, link:"link-R900"});
    await WaffleNavHost.replaceProject(p, {force:true});
    globalThis.WaffleStartPage?.close();
  }));
  await check("eco-schematic-edit", "Schematic comment edit", () => page.evaluate(() => {
    const h = WaffleNavHost, sheet = h.project().documents.find(d => d.kind === "schematic");
    h.edit(() => { sheet.items.find(i => i.id === "s-R2").value = "Schematic comment edit"; }, "Change schematic comment");
  }));
  await check("eco-board-edit", "Board comment edit", () => page.evaluate(() => {
    const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb");
    h.edit(() => { board.items.find(i => i.id === "b-R1").value = "Board comment edit"; }, "Change board comment");
  }));
  await check("eco-library-edit", "Alternate footprint", () => page.evaluate(async () => {
    const h = WaffleNavHost, p = h.project(), board = p.documents.find(d => d.kind === "pcb");
    const request = WaffleDesignWorker.run(h, "eco-compare", {boardId:board.id});
    h.edit(() => { p.library.find(d => d.id === "worker-board-resistor").footprint.name = "Alternate footprint"; }, "Change footprint definition");
    if (await request.then(() => "", error => error.name) !== "AbortError") throw Error("The previous mirror request was still current.");
  }));
  await check("eco-library-undo", "Board comment edit", () => page.evaluate(async () => {
    const h = WaffleNavHost;
    await h.act("undo");
    if (h.project().library.find(d => d.id === "worker-board-resistor").footprint.name === "Alternate footprint") throw Error("The footprint definition was not restored by Undo.");
  }), "Alternate footprint");
  // Problems reuses the comparison while its inputs hold: routing on a net that already has copper
  // asks neither the worker nor the renderer for a plan. A new copper net and a new part compare again.
  async function copper(name, net) {
    await page.evaluate(name => waffleWorkerProbe.begin(name), name);
    try {
      await page.evaluate(({name, net}) => {
        globalThis.waffleCrossRun = WaffleChecks.scheduler.stats().last.cross;
        const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb");
        const id = name + "-" + board.items.length;
        h.edit(() => { board.items.push({kind:"track", id, net:net ?? board.items.find(i => i.kind === "track" && i.net).net, layer:"Top", width:0.2, points:[[1, 1], [2, 2]]}); }, "Add track");
      }, {name, net});
      await page.waitForFunction(() => {
        const stats = WaffleChecks.scheduler.stats();
        return stats.last.cross !== globalThis.waffleCrossRun && !stats.armed.includes("cross");
      });
      await page.evaluate(() => WaffleSyncStatus.refresh());
      return await page.evaluate(name => ({
        requests:waffleWorkerProbe.jobs.filter(job => job.phase === name && job.operation === "eco-compare").length,
        renderer:waffleWorkerProbe.renderer.filter(call => call.phase === name)
      }), name);
    } finally { await page.evaluate(name => waffleWorkerProbe.end(name), name); }
  }
  for (const step of ["eco-copper-1", "eco-copper-2", "eco-copper-3"]) {
    assert.deepEqual(await copper(step), {requests:0, renderer:[]}, step + ": routing on an existing net compared again");
    await parity();
  }
  const added = await copper("eco-copper-net", "ECO_NEW_COPPER");
  assert.ok(added.requests >= 1, "A new copper net is compared again");
  assert.deepEqual(added.renderer, [], "The worker compared the new copper net");
  await parity();
  await check("eco-schematic-part", "R901", () => page.evaluate(() => {
    const h = WaffleNavHost, sheet = h.project().documents.find(d => d.kind === "schematic");
    h.edit(() => { sheet.items.push({...sheet.items.find(i => i.id === "s-R1"), id:"s-R901", ref:"R901", x:230, link:"link-R901"}); }, "Place part");
  }));
  // A record the journal commits without an editor revision still moves the worker mirror.
  const recorded = await page.evaluate(async () => {
    const h = WaffleNavHost, p = h.project(), U = WaffleUndoStore, board = p.documents.find(d => d.kind === "pcb");
    const revision = h.revision(), before = U.recordedVersion();
    p.library.find(d => d.id === "worker-board-resistor").footprint.name = "Recorded footprint";
    U.touch(p); U.sync(p);
    const {findings} = await WaffleDesignWorker.run(h, "eco-compare", {boardId:board.id});
    const plan = WaffleECO.plan(p, {board:board.id, scope:"*", direction:"pcb", layout:false});
    return {revision:h.revision() === revision, moved:U.recordedVersion() !== before, findings, expected:WaffleECOFindings.forBoard(p, board, plan)};
  });
  assert.deepEqual([recorded.revision, recorded.moved], [true, true], "The definition edit was recorded without a revision");
  assert.ok(recorded.expected.some(f => f.text.includes("Recorded footprint")), "The recorded definition is compared");
  assert.deepEqual(recorded.findings, recorded.expected, "The worker mirror includes the recorded definition edit");
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    await h.replaceProject(Waffle.project("Empty replacement"), {force:true});
  });
  await page.waitForFunction(() => !WaffleChecks.violations({source:"cross"}).length &&
    WaffleSyncStatus.state().checked && WaffleSyncStatus.state().count === 0);
}

async function busyGitSearch(page) {
  const older = "Revision fixture 027", newest = "Revision fixture 081";
  const input = page.locator("dialog.gp-dialog[open] .gp-search");
  const label = "git-busy-search";
  await page.waitForFunction(() => window.waffleGitReads.logs.every(row => row.end));
  await page.evaluate(older => {
    const read = window.waffleReadGit;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    window.waffleReleaseGit = release;
    // Run the actual native helper. Hold only the older result's delivery to
    // force the native request ordering that the renderer must handle.
    window.waffleReadGit = async (grant, op, args) => {
      const reply = await read(grant, op, args);
      if (op === "log" && args.search === older) await held;
      return reply;
    };
  }, older);
  try {
    const proof = await observed(page, label, {operations:[], input:"input"}, async () => {
      await input.fill(older);
      await page.waitForFunction(term => window.waffleGitReads.logs.some(row => row.term === term && !row.end), older);
      await input.fill(newest);
      const rows = page.locator("dialog.gp-dialog[open] .gp-subject");
      await rows.filter({hasText:newest}).waitFor();
      assert.deepEqual(await rows.allTextContents(), [newest]);
      assert.equal(await page.evaluate(term => !!window.waffleGitReads.logs.find(row => row.term === term)?.end, older), false,
        "The latest row is available before the older native reply");
      await page.evaluate(() => window.waffleReleaseGit());
      await page.waitForFunction(term => window.waffleGitReads.logs.some(row => row.term === term && row.end), older);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      assert.deepEqual(await rows.allTextContents(), [newest], "The late result cannot replace the latest rows");
      const reads = await page.evaluate(terms => window.waffleGitReads.logs.filter(row => terms.includes(row.term)),
        [older,newest]);
      assert.deepEqual(reads.map(row => row.term), [older,newest]);
      assert.ok(reads.every(row => row.transport === "session" || row.transport === "one-shot"),
        "Both reads reached a real native Git helper");
    });
    assert.equal(proof.jobs.some(job => job.operation === "git-graph"), false);
  } catch (error) {
    const debug = await page.evaluate(() => ({...window.waffleDebug(), status:document.querySelector(".gp-dialog .ui-dialog-status")?.textContent,
      source:document.querySelector(".gp-search")?.value}));
    throw new Error(error.message + "\nGit evidence: " + JSON.stringify(debug), {cause:error});
  } finally {
    await page.evaluate(() => window.waffleReleaseGit());
  }
}

async function gitSearch(page, cdp) {
  await page.getByRole("button", {name:"Continue to editor", exact:true}).click();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => WaffleLazy.need("WaffleCommitGraph"));
  await rendererProbes(cdp, ["WaffleCommitGraph.revisionPage"]);
  const cleanup = [];
  const clipboard = text => page.evaluate(value => navigator.clipboard.writeText(value), text);
  const repeat = 2;
  let openings = 0, searches = 0, typed = 0;
  try {
    await git({page, repeat, workload:{}, cleanup, clipboard, async measure(label, event, install, arg, action) {
      const ready = await page.evaluateHandle(install, arg);
      try {
        const opening = event.type === "click";
        const operations = opening ? ["git-graph"] : [];
        const phase = label + "-" + (opening ? openings++ : searches++);
        let detail;
        const proof = await observed(page, phase, {operations, input:event.type}, async () => {
          await page.evaluate(({type, selector, value}) => {
            const input = e => {
              if (!e.isTrusted || selector && !e.target.closest(selector) ||
                  value != null && e.target.value !== value) return;
              window.removeEventListener(type, input, true);
              window.waffleResult = {input:{time:e.timeStamp}};
            };
            window.addEventListener(type, input, true);
          }, event);
          await action();
          const result = await page.waitForFunction(read => read(), ready);
          try { detail = await result.jsonValue(); } finally { await result.dispose(); }
          if (opening) await page.locator("svg.gp-graph").first().waitFor();
        });
        if (!opening) {
          assert.equal(proof.jobs.some(job => job.operation === "git-graph"), false,
            "A filtered Git search must not request graph lanes");
        }
        if (label === "git-search-matching-commit" && ++typed === repeat) await busyGitSearch(page);
        return {detail};
      } finally { await ready.dispose(); }
    }});
    console.log("Git used its real native helper and worker graph, and ignored late search results");
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

module.exports = async function run(browser, {suite = "search,schematic,eco,git", trace:directory} = {}) {
  const suites = {search, schematic, eco, git:gitSearch}, names = suite.split(",");
  assert.ok(names.every(name => Object.hasOwn(suites,name)), "Unknown worker verification suite");
  const trace = directory && path.resolve(directory);
  if (trace) await fs.mkdir(trace, {recursive:true});
  const server = await serveApp({mime:{".html":"text/html", ".css":"text/css", ".js":"text/javascript",
    ".mjs":"text/javascript", ".wasm":"application/wasm", ".json":"application/json"}});
  try {
    for (const name of names) {
      const page = await browser.newPage({viewport:{width:1440, height:900}});
      const errors = [];
      const workers = new Set();
      page.on("pageerror", error => errors.push(error.message));
      page.on("worker", worker => workers.add(worker.url()));
      page.setDefaultTimeout(12000);
      const file = trace && path.join(trace, name + ".trace.json.gz");
      let stop;
      try {
        await page.addInitScript(() => { if (window === top) localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"butter.query":true}})); });
        await page.addInitScript(installProbe);
        await page.goto(server.url);
        await page.waitForFunction(() => globalThis.WaffleNavHost && document.readyState === "complete");
        const cdp = await page.context().newCDPSession(page);
        if (file) stop = await startTrace(cdp);
        await suites[name](page, cdp);
        assert.deepEqual(errors, [], "Editor page errors");
        assert.ok(workers.size, "Chromium must observe a dedicated worker target");
      } finally {
        try { if (stop) await stop(file); } finally { await page.close(); }
      }
      if (file) {
        const summary = await summarizeFile(file);
        await fs.writeFile(path.join(trace, name + ".json"), JSON.stringify(summary, null, 2) + "\n", {flag:"wx"});
      }
    }
  } finally { await server.close(); }
};

if (require.main === module) {
  const {values} = parseArgs({options:{suite:{type:"string"}, trace:{type:"string"}}});
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser, values), error => { console.error(error); process.exitCode = 1; });
}
