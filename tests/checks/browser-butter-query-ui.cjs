"use strict";
// Query panel walk: flag off, empty input, completions, a located unit error, matches that cross-probe,
// document scope, exact zero, paging, an edit that refreshes without obsolete rows, saving, duplicate
// names, rename and delete, a missing saved group, read-only, rule applicability with full and partial
// coverage, and the palette's row into the panel.
// node tests/checks/browser-butter-query-ui.cjs [--shots OUTPUT_DIRECTORY]
const assert = require("node:assert/strict");
const path = require("node:path");
const H = require("../automation/butter-intel-ui-shared.cjs");

async function flushFirstPage(worker, source) {
  await worker.evaluate(source => {
    const service = WaffleQueryService;
    globalThis.WaffleQueryService = {...service,searchInWorker(query,options) {
      if (query !== source) return service.searchInWorker(query,options);
      globalThis.WaffleQueryService = service;
      let flushed = false;
      return service.searchInWorker(query,{...options,onProgress(page) {
        options.onProgress(page);
        if (flushed) return;
        flushed = true;
        // The small fixture fits in one turn, so exercise the worker's progress flush explicitly.
        void options.yieldTask();
      }});
    }};
  },source);
}

async function walk(browser, profile, shots) {
  const shot = (page, name, locator = ".panel-design-query") => H.shot(page, shots && path.join(shots, profile.name), name, locator);
  const {page, errors} = await H.openDemo(browser, profile, []);
  const panel = page.locator(".panel-design-query");
  const status = () => panel.locator(".ui-status-line").first().textContent();
  try {
    // Query has graduated: a fresh profile registers assist.design-query without setting butter.query.
    assert.equal(await page.evaluate(() => WafflePrefs.changed()["butter.query"]), undefined);
    await page.waitForFunction(() => WaffleKeymap.command("assist.design-query"));
    assert.equal(await page.evaluate(() => !!document.querySelector(".panel-design-query")), false);
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleButterEditor");
      const service = await WaffleLazy.need("WaffleQueryService");
      const mainSearch = () => { throw Error("The Query panel ran a search on the editor thread."); };
      globalThis.WaffleQueryService = {...service,search:mainSearch,searchInWorker:mainSearch,selection:mainSearch,plan:mainSearch};
      globalThis.WaffleQueryFields = {...WaffleQueryFields,complete:mainSearch};
    });
    await page.evaluate(() => WaffleKeymap.command("assist.design-query").run());
    await panel.locator(".ui-empty").waitFor();
    await shot(page, "1-empty");

    // Completion: kinds first, accepted with Tab.
    const input = panel.locator(".intel-query-source");
    await input.click();
    await page.keyboard.type("capa");
    await panel.locator(".ui-select-option", {hasText:"capacitor"}).waitFor();
    await shot(page, "2-completion");
    await page.keyboard.press("Tab");
    assert.equal(await input.inputValue(), "capacitor ");
    await input.fill("part where designa");
    await panel.locator(".ui-select-option",{hasText:"designator"}).waitFor();
    await input.press("Tab");
    assert.equal(await input.inputValue(),"part where designator ");

    // A located unit error.
    await input.fill("resistor where value < 1 V");
    await panel.locator(".ui-error-span").waitFor();
    const workers = await Promise.all(page.workers().map(async worker => await worker.evaluate(() =>
      typeof globalThis.WaffleDesignQueryWorker?.run === "function" && typeof document === "undefined").catch(() => false) ? worker : null));
    const designWorker = workers.find(Boolean);
    assert.ok(designWorker, "A real Web Worker prepares and evaluates the Query panel.");
    await shot(page, "3-unit-error");

    await flushFirstPage(designWorker,"object");
    const cancelled = await page.evaluate(async () => {
      const {run} = WaffleDesignWorker, h = WaffleNavHost, controller = new AbortController();
      const query = {query:"resistor where value < 100 kΩ",limit:5};
      const first = await run(h,"query-search",query);
      const interrupted = await run(h,"query-search",{query:"object",limit:5,preview:true},{
        signal:controller.signal,onProgress:() => controller.abort()
      }).then(() => false, error => error.name === "AbortError");
      const next = await run(h,"query-search",query);
      return {interrupted,count:next.count,label:next.rows[0]?.presentation?.label,visited:next.visited,
        sameMirror:next.snapshotId === first.snapshotId};
    });
    assert.equal(cancelled.interrupted,true,"A real worker request can be cancelled while it sends progress.");
    assert.equal(cancelled.count,4,"Cancellation keeps the shared mirror available for the next query.");
    assert.ok(cancelled.label);
    assert.equal(cancelled.visited,0,"The next request reuses the worker's query membership.");
    assert.equal(cancelled.sameMirror,true,"Changing the query does not resend the project.");
    const burst = await page.evaluate(async () => {
      const sources = Array.from({length:12},(_,i) => 'part where designator = "Obsolete'+i+'"');
      sources.push("resistor where value < 100 kΩ");
      const results = await Promise.allSettled(sources.map(query => WaffleDesignWorker.run(
        WaffleNavHost,"query-search",{query,limit:5},{coalesce:true})));
      return {obsolete:results.slice(0,-1).filter(row => row.status === "rejected" && row.reason.name === "AbortError").length,
        count:results.at(-1).value?.count};
    });
    assert.ok(burst.obsolete >= 10,"A burst replaces pending queries instead of scanning each obsolete term.");
    assert.equal(burst.count,4,"The last query in a burst returns real matches.");

    // Matches; a row cross-probes to the canvas; scope narrows to the document.
    await input.fill("resistor where value < 100 kΩ");
    await panel.locator(".ui-status-line", {hasText:"4 matches"}).waitFor();
    await input.evaluate(async box => {
      const worker = WaffleDesignWorker, nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
      let started = 0;
      globalThis.WaffleDesignWorker = {...worker,run(...args) {
        if (args[1] === "query-search") started++;
        return worker.run(...args);
      }};
      try {
        box.value += " ";
        box.dispatchEvent(new InputEvent("input",{bubbles:true}));
        await nextFrame();
        if (started) throw Error("Whitespace resubmitted the settled query.");
        box.value = "resistor where value <";
        box.dispatchEvent(new InputEvent("input",{bubbles:true,isComposing:true}));
        await nextFrame();
        if (started) throw Error("Uncommitted composition ran the query.");
        box.value = "resistor where value < 100000 Ω";
        box.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}));
        box.dispatchEvent(new InputEvent("input",{bubbles:true}));
        await nextFrame();
        if (started !== 1) throw Error("Composition should submit its committed query once.");
      } finally {
        globalThis.WaffleDesignWorker = worker;
      }
    });
    await page.waitForFunction(() => WaffleQueryUI.state().source === "resistor where value < 100000 Ω" && WaffleQueryUI.state().kind === "complete");
    await shot(page, "4-matches");
    const probed = await page.evaluate(() => {
      const list = document.querySelector(".panel-design-query .ui-list");
      const row = WaffleQueryUI.rows()[2];
      const rows = list.querySelectorAll(".ui-row");
      rows[2].click();
      return {
        want:row.id, doc:row.documentId,
        layout:list.dataset.layout,
        activeId:list.getAttribute("aria-activedescendant"),
        rowId:rows[2].id,
        uniqueIds:new Set([...rows].map(r => r.id).filter(Boolean)).size === rows.length
      };
    });
    assert.equal(probed.layout, "flush");
    assert.ok(probed.uniqueIds && probed.rowId && probed.activeId === probed.rowId, JSON.stringify(probed));
    await page.waitForFunction(({want,doc}) => WaffleNavHost.currentId() === doc &&
      WaffleNavHost.selection().length === 1 && WaffleNavHost.selection()[0] === want, probed);
    const documentScope = panel.getByRole("radio", {name:"Document"});
    await documentScope.press("Enter");
    await panel.locator(".ui-status-line", {hasText:"2 matches"}).waitFor();
    assert.equal(await documentScope.evaluate(button => document.activeElement === button), true,
      "Updating results keeps focus on the scope control.");
    await panel.getByRole("radio", {name:"Project"}).click();

    // A named net is a query result with a synthetic row ID. Activating it uses
    // the net's model members on the scoped board.
    await page.evaluate(() => {
      const h=WaffleNavHost;
      h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);
    });
    await panel.getByRole("radio",{name:"Document"}).click();
    await input.fill('net where name = "GND"');
    await panel.getByRole("option",{name:/GND/}).click();
    await page.waitForFunction(()=>WaffleNavHost.highlight()==="GND" && WaffleNavHost.selection().length>0);
    await page.evaluate(() => WaffleNavHost.select([]));
    await panel.getByRole("button",{name:"Select",exact:true}).click();
    await page.waitForFunction(() => WaffleNavHost.selection().length>0);
    await panel.getByRole("radio",{name:"Project"}).click();

    // Exact zero is its own state.
    await input.fill("resistor where value > 1 GΩ");
    await panel.locator(".ui-status-line", {hasText:"No matches"}).waitFor();
    await panel.locator(".ui-empty", {hasText:"Nothing in"}).waitFor();
    await shot(page, "5-no-matches");

    // A worker failure stays in the panel and can be retried without a foreground scan.
    await page.evaluate(() => {
      const worker = WaffleDesignWorker;
      globalThis.WaffleDesignWorker = {...worker,run() { throw Error("The design worker is unavailable in this fixture."); }};
      window.restoreQueryFixture = () => { globalThis.WaffleDesignWorker = worker; };
    });
    await input.fill("resistor where value < 100 kΩ");
    await panel.getByRole("alert").filter({hasText:"design worker is unavailable"}).waitFor();
    await page.evaluate(() => window.restoreQueryFixture());
    await input.press("Enter");
    await panel.locator(".ui-status-line",{hasText:"4 matches"}).waitFor();

    // Paging a larger result.
    await flushFirstPage(designWorker,"track where width > 0 mm");
    await page.evaluate(() => {
      WaffleQueryUI.pageSize = 5;
      const worker = WaffleDesignWorker;
      globalThis.WaffleDesignWorker = {...worker,async run(host,operation,args,options) {
        const result = await worker.run(host,operation,args,options);
        if (operation === "query-search" && args.query === "track where width > 0 mm") {
          await new Promise(resolve => { window.finishQueryFixture = resolve; });
          globalThis.WaffleDesignWorker = worker;
        }
        return result;
      }};
    });
    await input.fill("track where width > 0 mm");
    await page.waitForFunction(() => WaffleQueryUI.state().kind === "counting" && WaffleQueryUI.rows()[0]?.kind === "track");
    const firstMatch = await panel.locator(".ui-list .ui-row").first().elementHandle();
    await firstMatch.evaluate(row => row.parentElement.focus());
    await page.waitForFunction(() => window.finishQueryFixture);
    await page.evaluate(() => window.finishQueryFixture());
    await panel.locator(".ui-status-line", {hasText:/Showing 5 of \d+/}).waitFor();
    assert.equal(await firstMatch.evaluate(row => row.isConnected && document.activeElement === row.parentElement), true,
      "The final count keeps streamed rows and list focus.");
    await shot(page, "6-paged");
    const moreBtn = panel.getByRole("button", {name:/^Show \d+ more$/});
    const moreBox = await moreBtn.evaluate(b => ({w:b.getBoundingClientRect().width, listW:b.closest(".intel-query-results").querySelector(".ui-list").getBoundingClientRect().width, js:getComputedStyle(b).justifySelf}));
    assert.ok(moreBox.js === "start" && moreBox.w < moreBox.listW, JSON.stringify(moreBox));
    await moreBtn.click();
    await panel.locator(".ui-status-line", {hasText:/Showing 10 of \d+/}).waitFor();
    assert.equal(await firstMatch.evaluate(row => row.isConnected), true, "Paging keeps the first page's rows.");
    await firstMatch.dispose();
    await page.evaluate(() => { WaffleQueryUI.pageSize = 50; });

    // A click on the old cursor in the same frame cannot cancel the new query.
    await input.evaluate(box => {
      const more = [...box.closest(".panel-design-query").querySelectorAll("button")].find(button => /^Show \d+ more$/.test(button.textContent));
      box.value = "resistor where value < 100 kΩ";
      box.dispatchEvent(new Event("input", {bubbles:true}));
      more.click();
    });
    await panel.locator(".ui-status-line", {hasText:"4 matches"}).waitFor();

    // An edit refreshes the preview; rows from the old revision never replace current ones.
    await page.evaluate(() => {
      const h = WaffleNavHost, part = h.doc().items.find(i => i.kind === "part" && i.ref === "R1");
      h.edit(() => { part.value = "220k"; }, "Change R1");
    });
    await panel.locator(".ui-status-line", {hasText:"3 matches"}).waitFor();
    await page.evaluate(() => WaffleNavHost.historyGo(-1));
    await panel.locator(".ui-status-line", {hasText:"4 matches"}).waitFor();
    await page.evaluate(() => WaffleNavHost.historyGo(1));
    await panel.locator(".ui-status-line", {hasText:"3 matches"}).waitFor();

    // Closing aborts an owner read, then reopening restarts the query.
    await page.evaluate(() => {
      const h = WaffleNavHost, {folderProject,requireProjectClosure} = h;
      const folder = {completeFor:() => false};
      h.folderProject = () => folder;
      window.heldFolderReads = 0;
      h.requireProjectClosure = ({signal}) => new Promise(resolve => {
        window.heldFolderReads++;
        window.heldQuerySignal = signal;
        signal.addEventListener("abort", resolve, {once:true});
      });
      window.restoreQueryFixture = () => Object.assign(h, {folderProject,requireProjectClosure});
      void WaffleQueryUI.run();
    });
    await page.waitForFunction(() => window.heldQuerySignal);
    const updatedQuery = "resistor where value < 100000 Ω";
    for (const source of ["resistor where", "resistor where value <", updatedQuery]) {
      await input.fill(source);
      await page.waitForFunction(source => WaffleQueryUI.state().source === source && WaffleQueryUI.state().hydrating, source);
    }
    assert.equal(await page.evaluate(() => window.heldFolderReads), 1, "Typing reuses the open folder's owner read.");
    await panel.getByRole("radio", {name:"Document", exact:true}).click();
    assert.equal(await page.evaluate(() => window.heldQuerySignal.aborted), true, "Document scope cancels the folder read.");
    await panel.getByRole("radio", {name:"Project", exact:true}).click();
    await page.waitForFunction(() => window.heldFolderReads === 2 && !window.heldQuerySignal.aborted);
    await page.evaluate(() => WaffleDock.toggle("design-query"));
    await panel.waitFor({state:"hidden"});
    assert.equal(await page.evaluate(() => window.heldQuerySignal.aborted), true);
    await page.evaluate(() => { window.restoreQueryFixture(); return WaffleQueryUI.open(); });
    await panel.locator(".ui-status-line", {hasText:"3 matches"}).waitFor();

    // A completed result reopened without another search also owns a Select cancellation signal.
    await page.evaluate(async () => {
      WaffleDock.toggle("design-query");
      await WaffleQueryUI.open();
      const worker = WaffleDesignWorker;
      window.heldQuerySignal = null;
      globalThis.WaffleDesignWorker = {...worker,run(host,operation,args,options) {
        if (operation !== "query-selection") return worker.run(host,operation,args,options);
        return new Promise(resolve => {
          window.heldQuerySignal = options.signal;
          options.signal.addEventListener("abort", () => resolve({complete:false}), {once:true});
        });
      }};
      window.restoreQueryFixture = () => { globalThis.WaffleDesignWorker = worker; };
    });
    await panel.getByRole("button", {name:"Select", exact:true}).click();
    await page.waitForFunction(() => window.heldQuerySignal);
    await page.evaluate(() => WaffleDock.toggle("design-query"));
    await panel.waitFor({state:"hidden"});
    assert.equal(await page.evaluate(() => window.heldQuerySignal.aborted), true);
    await page.evaluate(() => { window.restoreQueryFixture(); return WaffleQueryUI.open(); });

    // Save, validation error styling + clearing, then a duplicate name, rename and delete; a deleted group reads as missing.
    await panel.getByRole("button", {name:"Save…"}).click();
    let dialog = page.locator("dialog[open]");
    await dialog.getByRole("button", {name:"Save", exact:true}).click();
    const saveErr = await dialog.evaluate(d => {
      const name = d.querySelector('input[aria-label="Name"]'), err = d.querySelector(".ui-prop-row > .ui-prop-error[role=alert]");
      return {invalid:name?.getAttribute("aria-invalid"), text:err?.textContent, color:err && getComputedStyle(err).color};
    });
    assert.equal(saveErr.invalid, "true");
    assert.equal(saveErr.text, "Enter a name.");
    await dialog.getByLabel("Name").fill("Low resistors");
    assert.equal(await dialog.getByLabel("Name").getAttribute("aria-invalid"), null);
    await shot(page, "7-save", "dialog[open]");
    await dialog.getByRole("button", {name:"Save", exact:true}).click();
    await dialog.waitFor({state:"detached"}).catch(() => {});
    await panel.getByRole("button", {name:"Save…"}).click();
    dialog = page.locator("dialog[open]");
    await dialog.getByLabel("Name").fill("Low resistors");
    await dialog.getByRole("button", {name:"Save", exact:true}).click();
    await page.evaluate(() => WaffleQueryUI.setTab("saved"));
    await panel.locator(".ui-badge", {hasText:"Duplicate name"}).first().waitFor();
    await shot(page, "8-saved");
    await panel.locator(".ui-row").first().hover();
    await panel.getByRole("button", {name:"More actions for Low resistors"}).first().click();
    await page.getByRole("menuitem", {name:"Rename…"}).click();
    dialog = page.locator("dialog[open]");
    await dialog.getByLabel("Name").fill("Small resistors");
    await dialog.getByRole("button", {name:"Rename"}).click();
    await panel.locator(".ui-row", {hasText:"Small resistors"}).waitFor();
    await panel.locator(".ui-row", {hasText:"Small resistors"}).hover();
    await panel.locator(".ui-row", {hasText:"Small resistors"}).getByRole("button", {name:"Run"}).click();
    await panel.locator(".ui-status-line", {hasText:"3 matches"}).waitFor();
    await page.evaluate(async () => {
      const id = WaffleNavHost.project().savedQueries.find(q => q.name === "Small resistors").id;
      await WaffleButterEditor.apply("butter.query.delete-saved", {id});
      await WaffleQueryUI.run();
    });
    await panel.locator(".ui-notice", {hasText:"Saved query missing"}).waitFor();
    await shot(page, "9-missing");
    await page.evaluate(() => { WaffleNavHost.project().atriumCompat = {readOnly:true}; WaffleQueryUI.setTab("saved"); });
    await panel.locator(".ui-notice", {hasText:"Read-only project"}).waitFor();
    await page.evaluate(() => { delete WaffleNavHost.project().atriumCompat; });
    await page.evaluate(async () => {
      for (const q of WaffleNavHost.project().savedQueries ?? []) await WaffleButterEditor.apply("butter.query.delete-saved", {id:q.id});
      WaffleQueryUI.setTab("saved");
    });
    await panel.locator(".ui-empty", {hasText:"No saved groups"}).waitFor();
    await shot(page, "10-saved-empty");

    // Rule applicability: full coverage, then a kernel that exposes its scope only.
    await page.evaluate(() => WaffleQueryUI.setTab("rules"));
    await panel.locator(".ui-badge", {hasText:"Every check candidate"}).waitFor();
    await panel.locator(".ui-section", {hasText:"Checked pairs"}).waitFor();
    await shot(page, "11-rule");
    await panel.getByLabel("Rule").selectOption({label:"ShortCircuit"});
    await panel.locator(".ui-badge", {hasText:"Scope only"}).waitFor();
    await shot(page, "12-rule-partial");

    // The palette's design-query results end with a row into this panel.
    const row = await page.evaluate(() => WaffleIntelUI.queryRows("resistor where value < 1 kΩ", {complete:true, count:40, rows:[{}, {}]}).map(r => r.label));
    assert.deepEqual(row, ["Show all 40 in Query"]);

    // Replacing a project discards the old mirror and serves rows from the new one.
    await page.evaluate(async () => {
      const h = WaffleNavHost, source = h.project();
      const part = source.documents.find(doc => doc.kind === "schematic").items.find(item => item.kind === "part");
      const project = Waffle.project("Worker replacement",source.library);
      const sheet = project.documents.find(doc => doc.kind === "schematic");
      const child = Waffle.sheet("schematic","Repeated");
      sheet.id = "query-root"; child.id = "query-child";
      child.items = [{...part,id:"occurrence-part",ref:"OCC1"}];
      sheet.items = [{...part,id:"replacement-part",ref:"REPLACE1"},
        {id:"repeat",kind:"sheetsymbol",sheet:child.id,name:"Repeat(CH,1,2)",x:0,y:0,w:20,h:10,entries:[]}];
      project.documents = [sheet,child];
      await h.replaceProject(project,{force:true});
      WaffleQueryUI.setTab("search");
    });
    await panel.locator(".ui-empty").waitFor();
    await input.fill('part where designator = "REPLACE1"');
    await panel.getByRole("option",{name:/REPLACE1/}).waitFor();
    assert.equal(await page.evaluate(() => WaffleQueryUI.rows()[0]?.id),"replacement-part");
    await page.evaluate(() => WaffleQueryUI.open({source:'part where designator = "OCC1_CH2"',
      scope:{documentId:"query-child",instanceId:"query-root/repeat#1"}}));
    await panel.getByRole("option",{name:/OCC1_CH2/}).waitFor();
    assert.equal(await page.evaluate(() => WaffleQueryUI.rows()[0]?.instanceId),"query-root/repeat#1");

    // Undeclared parameter hint in Search offers inline Declare unit… and opens the UI library declaration popover.
    await page.evaluate(async () => {
      const h = WaffleNavHost, r = h.project().library.find(d => d.items || d.prefix === "R") || h.project().library[0];
      const part = h.project().documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part");
      h.edit(() => { part.def = r.id; (r.parameters ||= {}).Ripple = 10; }, "Add Ripple parameter");
    });
    await input.fill("part where Ripple < 10");
    const declareBtn = panel.getByRole("button", {name:"Declare unit for Ripple"});
    await declareBtn.waitFor();
    await declareBtn.click();
    const fixInput = page.getByLabel("Library parameter Ripple unit");
    await fixInput.waitFor();
    const popWidth = await page.locator(".query-field-declaration.ui-popover").evaluate(el => el.getBoundingClientRect().width);
    assert.ok(popWidth >= 180, "declaration popover has uncrushed width: " + popWidth);
    await fixInput.fill("mV");
    await fixInput.press("Enter");
    await page.waitForFunction(() => WaffleNavHost.project().library.some(d => d.parameters?.Ripple?.unit === "mV"));
    await page.waitForFunction(() => !document.querySelector(".query-field-declaration"));

    // Window › Panels › Query & Dock toggle reopenability.
    await page.evaluate(() => WaffleDock.toggle("design-query"));
    await panel.waitFor({state:"hidden"});
    await page.evaluate(() => WaffleNavHost.act("design-query-panel"));
    await panel.waitFor({state:"visible"});

    // A copy preserves record IDs. Confirming a dialog from the original cannot edit that copy.
    for (const action of ["Rename", "Delete"]) {
      const name = "Pending " + action;
      await page.evaluate(async name => {
        await WaffleButterEditor.apply("butter.query.save-query", {name, source:"part", scope:{}});
        WaffleQueryUI.setTab("saved");
      }, name);
      const row = panel.locator(".ui-row", {hasText:name});
      await row.hover();
      await row.getByRole("button", {name:"More actions for " + name}).click();
      await page.getByRole("menuitem", {name:action + "…"}).click();
      dialog = page.locator("dialog[open]");
      if (action === "Rename") await dialog.getByLabel("Name").fill("Wrong project");
      await page.evaluate(async () => {
        const h = WaffleNavHost, original = h.activeProjectId();
        await h.openProject(Waffle.clone(h.project()), {dirty:false, forceNewSlot:true});
        if (h.activeProjectId() === original) throw Error("Expected the copy");
      });
      await dialog.getByRole("button", {name:action, exact:true}).click();
      await dialog.waitFor({state:"hidden"});
      assert.ok(await page.evaluate(name => !WaffleNavHost.isDirty() && WaffleNavHost.project().savedQueries.some(q => q.name === name), name));
    }
    await page.evaluate(() => WafflePrefs.set("butter.query", false));
    await page.waitForFunction(() => !document.querySelector(".panel-design-query") && !WaffleKeymap.command("assist.design-query"));
    assert.equal(await page.evaluate(() => WaffleQueryUI.open()), null);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

H.runWalk(walk, "SKIP Query panel walk: Playwright Core unavailable.", "PASS Query panel: default-on, empty, completion, located unit error, cross-probing matches, scope, exact zero, paging, refresh on edit, save, duplicate, rename, delete, missing, read-only, rule coverage, declare-unit, dock reopen, opt-out.");
