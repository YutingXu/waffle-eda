"use strict";

const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const {closeTab} = require("../support/window-panels.cjs");

module.exports = async function exchange(browser, {url = pathToFileURL(path.join(__dirname,"../../app/index.html")).href} = {}) {
  const context = await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(15000);
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      window.exchangeRequests = [];
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(message,...args) {
        const job = message?.job;
        if (job?.operation?.startsWith("translate-")) window.exchangeRequests.push([job.operation,job.translator || job.options?.translator || "auto"]);
        return send.call(this,message,...args);
      };
    });
    await page.goto(url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb");
    const boardId = await page.evaluate(() => WaffleNavHost.currentId());
    // A first visit to Dimensions uses only the eager geometry. Defining an outline
    // loads its constructor once. The DXF adapter must load it independently in its worker.
    await page.evaluate(() => WaffleNavHost.act("board-dimensions"));
    const outlineDialog = page.locator('[data-tool-surface="board-shape"]');
    await outlineDialog.getByRole("tab",{name:"Dimensions and corners"}).waitFor();
    assert.equal(await page.evaluate(()=>!!globalThis.WaffleBoardShapeSources),false);
    await outlineDialog.getByRole("tab",{name:"Define from selection"}).click();
    await outlineDialog.getByRole("button",{name:"Define board shape"}).waitFor();
    assert.equal(await page.evaluate(()=>typeof WaffleBoardShapeSources.fromSegments),"function");
    await closeTab(page,"board-shape");
    const area=await page.evaluate(async()=>{
      const pairs=[0,"SECTION",2,"ENTITIES"], points=[[0,0],[12,0],[12,6],[0,6]];
      points.forEach(([x,y],i)=>{const [a,b]=points[(i+1)%points.length];pairs.push(0,"LINE",8,"EDGE",10,x,20,y,11,a,21,b);});
      pairs.push(0,"ENDSEC",0,"EOF");
      const drawing={name:"rectangle.dxf",bytes:new TextEncoder().encode(pairs.join("\n")+"\n")}, client=await WaffleLazy.need("WaffleTranslatorClient");
      const out=await client.import([drawing],{translator:"dxf",mode:"outline",mm:1});
      return WaffleBoardShape.area(out.model.documents[0].boardShape);
    });
    assert.equal(area,72);
    assert.equal(await page.evaluate(()=>window.exchangeRequests.filter(([type,id])=>type==="translate-import"&&id==="dxf").length),1);
    await page.evaluate(()=>{window.exchangeRequests.length=0;});
    const action = async (menu,sub,id) => {
      await page.locator('details[data-menu="' + menu + '"] > summary').click();
      await page.locator("#sub-" + menu + "-" + sub + " > .submenu-trigger").hover();
      await page.locator('[data-action="' + id + '"]:visible').click();
    };
    const downloaded = page.waitForEvent("download");
    await action("file","export","export-netlist-kicad");
    const netFile = await downloaded;
    assert.ok(netFile.suggestedFilename().endsWith(".net"));
    const actual = await fs.readFile(await netFile.path(),"utf8");
    assert.ok(actual.startsWith("(export")); assert.match(actual,/\(node \(ref "/);

    const raw = await page.evaluate(() => {
      const def = Waffle.clone(WaffleNavHost.project().library.find(d => d.symbol && d.footprint));
      def.source = {kind:"kicad-symbol",attribution:{author:"Fixture contributors",licence:"CC0"}};
      return {format:"atrium-library",version:1,id:"translator-portable",name:"Portable test library",description:"Fixture",defs:[def]};
    });
    await action("design","library","library-sources");
    const dialog = page.getByRole("dialog",{name:"Library sources",exact:true});
    const picked = page.waitForEvent("filechooser");
    await dialog.getByRole("button",{name:"Open library file…",exact:true}).click();
    await (await picked).setFiles({name:"Portable.atrlib",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(raw))});
    const row = dialog.getByRole("option").filter({hasText:raw.name});
    await row.waitFor();
    // A source's actions show on hover, focus and selection: the keyboard reaches Save… from the row with Tab.
    await row.focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Save…");
    const saved = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    const library = await saved;
    assert.equal(library.suggestedFilename(),"Portable.atrlib");
    assert.deepEqual(JSON.parse(await fs.readFile(await library.path(),"utf8")),raw);
    await page.waitForFunction(() => document.querySelector('.doc-view article')?.textContent?.includes('Portable.atrlib') || document.querySelector('.import-report')?.textContent?.includes('Portable.atrlib'));
    assert.equal(await page.evaluate(id => {
      const groups = WaffleImportReports.provenance();
      const projected = WaffleTranslatorProvenance.toLegacy(WaffleNavHost.project(),groups).library.find(d => d.id === id);
      return !!projected && !groups.some(g => g.portableLibrary?.id === "translator-portable") && projected.source?.attribution?.author !== "Fixture contributors";
    },raw.defs[0].id),true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"hidden"});

    const [choosing] = await Promise.all([page.waitForEvent("filechooser"),action("file","import","import-netlist")]);
    await choosing.setFiles({name:"Unique.csv",mimeType:"text/csv",buffer:Buffer.from("Net,Designator,Pin,Pin Name\nTRANSLATOR_NET,ZX990,1,Out\nTRANSLATOR_NET,ZX991,1,In\n")});
    await page.waitForFunction(() => WaffleNavHost.project().documents.some(d => d.items.some(i => i.ref === "ZX990")));
    await page.waitForFunction(() => {
      const sheet = WaffleNavHost.project().documents.find(d => d.items.some(i => i.ref === "ZX990"));
      return globalThis.WaffleImportReports?.recent(sheet?.id)?.names?.includes("Unique.csv");
    });
    await page.locator('[data-tool-surface="eco"]').waitFor();
    const summary = await page.evaluate(() => {
      const p = WaffleNavHost.project(), d = p.documents.find(d => d.items.some(i => i.ref === "ZX990"));
      const result = WaffleImportReports.recent(d.id);
      return {refs:d.items.filter(i => i.kind === "part").map(i => i.ref).sort(),labels:d.items.filter(i => i.kind === "netlabel").map(i => i.text),
        pins:result.report.kinds.find(k => k.kind === "Pin connection")?.kept,requests:window.exchangeRequests};
    });
    assert.deepEqual(summary.refs,["ZX990","ZX991"]); assert.deepEqual(summary.labels,["TRANSLATOR_NET","TRANSLATOR_NET"]);
    assert.equal(summary.pins,2);
    for (const [op,id] of [["translate-export","netlist-kicad"],["translate-import","waffle-library"],["translate-export","waffle-library"]]) {
      assert.ok(summary.requests.some(([type,translator]) => type === op && translator === id),op+" "+id);
    }
    assert.ok(summary.requests.filter(([type])=>type==="translate-import").length >= 2);
    await closeTab(page,"eco");
    await page.locator('#document-tabs [data-tab="' + boardId + '"]').click();

    const layerGraphics = () => page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "graphic" && i.layer === "Mechanical 7").length);
    const before = await layerGraphics();
    await action("file", "import", "import-dxf");
    const shape = page.locator('[data-tool-surface="board-shape"]');
    const [drawing] = await Promise.all([page.waitForEvent("filechooser"), shape.getByRole("button", {name: "Open file…"}).click()]);
    const line = "0\nSECTION\n2\nENTITIES\n0\nLINE\n8\nOUTLINE\n10\n0\n20\n0\n11\n20\n21\n8\n0\nENDSEC\n0\nEOF\n";
    await drawing.setFiles({name: "Bracket.dxf", mimeType: "application/dxf", buffer: Buffer.from(line)});
    await shape.getByLabel("Import as", {exact: true}).selectOption("graphics");
    await shape.getByLabel("Layer", {exact: true}).selectOption("Mechanical 7");
    await shape.getByRole("button", {name: "Import", exact: true}).click();
    await page.waitForFunction(id => globalThis.WaffleImportReports?.recent(id)?.names.includes("Bracket.dxf"), boardId);
    assert.equal(await layerGraphics(), before + 1);
    assert.equal(await page.evaluate(id => WaffleImportReports.recent(id).report.kinds.find(k => k.kind === "DXF LINE")?.kept, boardId), 1);
    assert.equal(await page.evaluate(() => window.exchangeRequests.filter(([op, id]) => op === "translate-import" && id === "dxf").length), 2);
    // Return an actual worker result after the user leaves Import. Then close the
    // tool while Export is loading, before it can read another board.
    await page.evaluate(() => {
      const lazy = WaffleLazy;
      globalThis.WaffleLazy = {...lazy, need: async (...args) => {
        const client = await lazy.need(...args);
        if (args[0] !== "WaffleTranslatorClient") return client;
        if (window.delayExport) return new Promise(resolve => {
          window.resumeExport = () => resolve({export() { window.exported = true; }});
        });
        return {async import(...params) {
          const result = await client.import(...params);
          if (params[0][0].name === "Latest.dxf" && !params[1].mode) return result;
          return new Promise(resolve => { window.resumeImport = () => { delete window.resumeImport; resolve(result); }; });
        }};
      }};
    });
    // Finish the first of two preview requests last.
    for (const name of ["Earlier.dxf", "Latest.dxf"]) {
      const [picker] = await Promise.all([page.waitForEvent("filechooser"), shape.getByRole("button", {name: "Open file…"}).click()]);
      await picker.setFiles({name, mimeType: "application/dxf", buffer: Buffer.from(line)});
      if (name === "Earlier.dxf") await page.waitForFunction(() => window.resumeImport);
    }
    await shape.getByText(/Latest\.dxf/).waitFor();
    await page.evaluate(() => window.resumeImport());
    assert.equal(await shape.getByText(/Latest\.dxf/).count(), 1);
    await shape.getByRole("button", {name: "Import", exact: true}).click();
    await page.waitForFunction(() => window.resumeImport);
    await shape.getByRole("tab", {name: "Export DXF"}).click();
    await page.evaluate(() => { window.resumeImport(); window.delayExport = true; });
    assert.equal(await layerGraphics(), before + 1);
    await shape.getByRole("button", {name: "Export DXF…"}).click();
    await page.waitForFunction(() => window.resumeExport);
    await closeTab(page, "board-shape");
    await page.evaluate(() => window.resumeExport());
    assert.equal(await page.evaluate(() => !!window.exported), false);
    assert.deepEqual(errors,[]);
    console.log("PASS browser translator exchange: DXF graphic on the selected board layer, menu netlist, attributed portable library, isolated imports and ECO sheet.");
  } finally { await context.close(); }
};
