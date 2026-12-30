"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

const fixtureRoot = path.join(__dirname, "../fixtures");
const manifest = "Reference.waffle";
const source = "demo.kicad_pcb";

async function readWorkshop(dir = path.join(fixtureRoot, "format-2/workshop"), prefix = "") {
  const rows = [];
  for (const entry of await fs.readdir(dir, {withFileTypes:true})) {
    const name = prefix + entry.name, file = path.join(dir, entry.name);
    if (entry.isDirectory()) rows.push(...await readWorkshop(file, name + "/"));
    else if (entry.isFile()) rows.push({name, data:(await fs.readFile(file)).toString("base64")});
  }
  return rows;
}

function cases(page) {
  const modal = name => page.getByRole("dialog", {name,exact:typeof name === "string"});
  const button = (root, name) => root.getByRole("button", {name,exact:true});
  const run = action => page.evaluate(async action => {
    const host = WaffleNavHost, deps = WaffleLazy.forAction(action, host.doc()?.kind);
    if (deps) await WaffleLazy.need(deps);
    void host.act(action);
  }, action);
  const restoreDemo = () => page.evaluate(async () => {
    window.geometryDemo ??= structuredClone(WaffleNavHost.project());
    return WaffleNavHost.replaceProject(structuredClone(geometryDemo), {force:true,dirty:false});
  });
  const importDesign = async () => {
    const bytes = await fs.readFile(path.join(fixtureRoot,"import",source));
    await page.evaluate(async ({name, data}) => {
      await window.geometryImport;
      const file = new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))],name);
      window.geometryImport = WaffleNavHost.openFiles([file]);
    },{name:source,data:bytes.toString("base64")});
    await modal("Open project").waitFor();
  };
  const withImport = async () => {
    if (!await page.locator(".import-save-hint").isVisible()) {
      await importDesign();
      await button(modal("Open project"),"Open here").click();
      assert.ok(await page.evaluate(() => geometryImport));
    }
    return button(page.locator(".import-save-hint"),saveImport);
  };
  const saveImport = /^Save as Waffle project…?$/;
  const firstSave = /^Save “.+” as a Waffle project\?$/;
  const openClose = async multi => {
    await restoreDemo();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDocTabs", "WaffleUndoStore"]);
      await WaffleNavHost.selectDocument(WaffleNavHost.project().documents[0].id);
    });
    // The tabs keep the clean moment as a moment of the undo journal (b2e4093f), which takes up a replaced
    // project a little later: until then every document of the unsaved project counts as changed.
    await page.waitForFunction(() => WaffleJournal.root() === WaffleNavHost.project());
    await page.evaluate(async multi => {
      const host = WaffleNavHost, tabs = WaffleDocTabs;
      const docs = host.project().documents.slice(0,multi ? 2 : 1);
      tabs.capture();
      for (const doc of docs) host.edit(() => { doc.name += " edited"; }, "Edit document name", null, {documents:[doc.id]});
      window.geometryClosing = tabs.run(host,multi ? "all" : "close",{id:docs[0].id,pane:null});
    },multi);
    const target = modal(multi ? "Save changes to 2 documents before closing?" : /^Save changes to “.+” before closing\?$/);
    await button(target,multi ? "Save all" : "Save").waitFor();
    if (multi) assert.equal(await target.getByRole("checkbox").count(),2);
  };
  const setGit = exact => page.evaluate(exact => {
    const revision = "1234567890abcdef".repeat(2) + "12345678";
    const refs = [
      {kind:"branch",name:"refs/heads/main",short:"main",revision},
      {kind:"branch",name:"refs/heads/review",short:"review",revision},
    ];
    // Only the desktop transport is substituted. Each dialog still uses the
    // production navigation, requests, renderers and consent controls.
    const stageNames = ["base","ours","theirs"], sidePath = "Sensor.wsch";
    const revisions = exact && stageNames.map((name,i) => ({
      revision:name,blob:String(i+1).repeat(40),files:{[sidePath]:String(i+1).repeat(40)},
    }));
    const objects = exact && Object.fromEntries(revisions.map((row,i) => [row.blob,exact[i]]));
    window.WaffleHost = {
      folderGitGrant:"geometry-project",projectGeneration:1,
      async gitQuery(op) {
        if (op === "status" && exact) return {head:revision,ref:"refs/heads/main",mergeHead:"7".repeat(40),
          indexBlob:"8".repeat(40),conflicted:true,conflictVersion:"fixture-index-version",
          conflicts:[{path:sidePath,stages:stageNames}]};
        if (op === "folderRevisions" && exact) return {revisions,objects};
        // A folder project (folderGitGrant) reads a commit's preview through folderRevisions, not
        // projectBlobs. Like projectBlobs below, the fixture commit holds no project.
        if (op === "folderRevisions") return {revisions:[{revision,blob:null}],objects:{}};
        if (op === "refs") return {ref:"refs/heads/main",head:revision,refs};
        if (op === "projectBlobs") return {blobs:{[revision]:null}};
        if (op === "log" || op === "fileLog" || op === "projectLog") return {commits:[
          {revision,subject:"Edit sensor labels",author:"Fixture Author",date:"2026-11-20T12:00:00Z",parents:[]}
        ],more:false};
        if (op === "mergeDriverPlan") return {plan:"geometry-plan",config:".git/config",attributes:".gitattributes",
          attributeLines:["*.wsch merge=waffle","*.wpcb merge=waffle"]};
        if (op === "commitPlan") return {plan:"geometry-plan",branch:"refs/heads/main",
          paths:[{path:"Sensor.wsch",change:"modified"},{path:"Reference.waffle",change:"modified"}]};
        throw Error("Unexpected Git fixture query: "+op);
      },
    };
  },exact);
  const openWorkshop = async mode => {
    await page.evaluate(() => window.geometryWorkshop);
    await restoreDemo();
    const rows = await readWorkshop();
    return page.evaluate(async ({rows,manifest,mode}) => {
      const host = WaffleNavHost, Browser = await WaffleLazy.need("WaffleBrowserProject");
      const bytes = data => Uint8Array.from(atob(data),char => char.charCodeAt(0));
      const files = new Map(rows.map(({name,data}) => [name,bytes(data)]));
      const folder = Browser.create(manifest,files,{draftScope:"geometry-folder-"+mode});
      if (mode === "journal") {
        const path = "Sensor.wsch", digest = WaffleFormat2.sha256(files.get(path));
        window.WaffleHost = {
          folderConflict:async () => ({transaction:"geometry-journal",paths:[path],
            plan:[{path,current:digest,desired:{sha256:digest,length:files.get(path).length}}]}),
        };
        folder.status = {state:"conflict",paths:[path]};
      } else if (mode === "draft") {
        const D = await WaffleLazy.need("WaffleFolderDrafts");
        if (!await host.openFiles([{name:manifest,folderProject:folder}])) throw Error("Could not open the draft source.");
        const prefs = await WaffleLazy.need("WafflePrefs"), session = host.folderProject(), doc = host.doc();
        prefs.set("general.autosave",true);
        session.configureDrafts();
        host.edit(() => { doc.grid = (doc.grid || 1.27) * 2; },"Edit document grid",null,{documents:[doc.id]});
        await session.flushDrafts();
        const scope = JSON.stringify([folder.draftScope,host.project().id]);
        if (!(await D.storage.list(scope)).length) throw Error("The project did not write the private draft fixture.");
        await host.replaceProject(structuredClone(geometryDemo),{force:true,dirty:false});
        const reopened = Browser.create(manifest,files,{draftScope:folder.draftScope});
        window.geometryWorkshop = host.openFiles([{name:manifest,folderProject:reopened}]);
        return true;
      } else {
        let external = new Map();
        const base = folder.host;
        folder.host = {
          ...base, async folderRead(request) {
            const reply = await base.folderRead(request);
            return {files:reply.files.flatMap(row => !external.has(row.path) ? [row] :
              external.get(row.path) ? [external.get(row.path)] : [])};
          },
        };
        window.geometryExternal = (path, data) => {
          external = new Map([[path,data && {path,bytes:data,length:data.length,sha256:WaffleFormat2.sha256(data)}]]);
        };
      }
      window.geometryWorkshop = host.openFiles([{name:manifest,folderProject:folder}]);
      if (mode === "journal") return true;
      return geometryWorkshop;
    },{rows,manifest,mode});
  };
  const external = async missing => {
    assert.ok(await openWorkshop(missing ? "missing" : "changed"));
    await page.evaluate(async missing => {
      const host = WaffleNavHost, session = host.folderProject();
      const ref = host.documentRefs().find(row => row.kind === "schematic" && row.name === "Sensor");
      if (!ref) throw Error("The Workshop fixture has no Sensor schematic.");
      await host.selectDocument(ref.id);
      const doc = host.doc(), path = session.getDocumentRef(ref.id).path;
      if (missing) geometryExternal(path,null);
      else {
        const disk = structuredClone(doc);
        disk.grid = (doc.grid || 1.27) * 2;
        const data = WaffleFormat2.serialize(WaffleFormat2Model.createDocument(disk));
        host.edit(() => { doc.grid = (doc.grid || 1.27) / 2; },
          "Edit document grid", null, {documents:[doc.id]});
        geometryExternal(path,data);
      }
      window.geometrySynchronizing = session.synchronize([path]);
    },missing);
    const target = modal(missing ? "Document missing" : "Document changed on disk");
    await button(target,missing ? "Locate document…" : "Merge").waitFor();
  };

  return [
    {name:"Close one edited document",open:() => openClose(false)},
    {name:"Close multiple edited documents",open:() => openClose(true)},
    {name:"Browser project window destination",async open() {
      await restoreDemo(); await importDesign();
      await button(modal("Open project"),"Open in new window").waitFor();
    }},
    {name:"First Save of an imported KiCad design",async open() {
      await (await withImport()).click();
      await button(modal(firstSave),"Export to KiCad…").waitFor();
    }},
    {name:"KiCad export report after first Save",async open() {
      await (await withImport()).click();
      await button(modal(firstSave),"Export to KiCad…").click();
      await modal(/^Export “.+” to KiCad$/).getByRole("heading",{name:"Kept",exact:true}).waitFor();
    }},
    {name:"First Save portable ZIP confirmation",async open() {
      await (await withImport()).click();
      await button(modal(firstSave),saveImport).click();
      await button(modal(/^Download “.+” as a Waffle project ZIP\?$/),"Download ZIP").waitFor();
    }},
    {name:"Close an unsaved imported design",async open() {
      await withImport();
      await page.evaluate(async () => {
        const drafts = await WaffleLazy.need("WaffleForeignDrafts");
        window.geometryDraftReview = drafts.review(WaffleNavHost);
      });
      await button(modal(/^Save changes to “.+” before closing\?$/),"Keep for later").waitFor();
    }},
    {name:"Private imported drafts recovery",async open() {
      await withImport();
      await page.evaluate(async () => {
        await window.geometryDraftReview;
        const host = WaffleNavHost, drafts = await WaffleLazy.need("WaffleForeignDrafts");
        window.geometryDraftReview = drafts.review(host);
      });
      await button(modal(/^Save changes to “.+” before closing\?$/),"Keep for later").click();
      assert.ok(await page.evaluate(() => geometryDraftReview));
      await restoreDemo();
      await page.evaluate(async () => {
        const heads = await WaffleAutosave.foreignHeads();
        if (!heads.length) throw Error("The retained KiCad draft is unavailable.");
        WaffleForeignDraftUI.prompt(heads,WaffleNavHost);
      });
      await button(modal("Recover imported projects"),"Restore draft").waitFor();
    }},
    {name:"Retry opening History after its view fails to load",async open() {
      await page.evaluate(() => {
        const L = window.geometryHistoryLoader = WaffleLazy;
        globalThis.WaffleLazy = {...L, need: name => name === "WaffleHistoryView"
          ? Promise.reject(Error("The History view could not load.")) : L.need(name)};
      });
      try {
        await run("file-history");
        await button(modal("History could not open"), "Try again").waitFor();
      } finally { await page.evaluate(() => { globalThis.WaffleLazy = window.geometryHistoryLoader; }); }
    }},
    {name:"Browser guidance for reviewing Git conflicts",async open() {
      await run("merge-conflicts");
      await button(modal("Resolve merge conflicts"),"Merge three files…").waitFor();
    }},
    {name:"Review conflicting edits from three saved project ZIPs",async open() {
      await restoreDemo();
      await page.evaluate(async manifest => {
        const [zip,sidecars] = await WaffleLazy.need(["WaffleProjectArchive","WaffleImportSidecars","WaffleBrowserProject"]);
        const M = WaffleFormat2Model;
        const source = WaffleNavHost.project();
        const files = await Promise.all(["Base","Ours","Theirs"].map(async name => {
          const project = structuredClone(source);
          const board = project.documents.find(doc => doc.kind === "pcb");
          const item = board.items.find(row => row.kind === "track");
          if (!item) throw Error("The demo has no track to edit.");
          item.width *= name === "Base" ? 1 : name === "Ours" ? 2 : 3;
          const snapshot = M.fromEditor(project);
          const members = new Map([[manifest,WaffleFormat2.serialize(snapshot.manifest)], [sidecars.IGNORE,sidecars.ignoreText],
            ...snapshot.files.map(({path,file}) => [path,WaffleFormat2.serialize(file)])]);
          const read = async path => members.get(path);
          const checked = await zip.verifyClosure({manifestPath:manifest,read});
          const archive = await zip.archive({...checked,read});
          return new File([archive.bytes],name+".zip",{type:"application/zip"});
        }));
        window.geometryMergePicks = [];
        window.WaffleHost = {
          async pickFile(extensions) {
            if (extensions.join() !== ".zip") throw Error("The merge must choose three project ZIPs.");
            const file = files.shift() || null;
            window.geometryMergePicks.push(file?.name || null);
            return file;
          },
        };
      },manifest);
      try {
        await run("merge-files");
        for (const stage of [0,1,2]) {
          await page.waitForFunction(stage => {
            const chooser = document.querySelector('dialog[open][aria-label="Open project ZIP"]');
            return window.geometryMergePicks.length > stage + 1 ||
              (window.geometryMergePicks.length === stage + 1 && !!chooser) || !!document.querySelector(".mg-dialog[open]");
          },stage);
          const picker = modal("Open project ZIP");
          if (await picker.isVisible()) {
            const select = picker.getByRole("combobox");
            const selected = await select.evaluate((node,name) => [...node.options]
              .find(option => option.label === name || option.label.endsWith("/" + name))?.value, manifest);
            assert.ok(selected !== undefined, "The fixture archive exposes its native project manifest.");
            await select.selectOption(selected);
            const handle = await picker.elementHandle();
            await button(picker,"Open project").click();
            await handle.waitForElementState("hidden");
          }
        }
        const target = modal(/^Resolve merge conflicts · /);
        await target.waitFor();
        await target.getByRole("listbox",{name:"Conflicts",exact:true}).getByRole("option").first().waitFor();
        await target.getByText("Each was changed on both sides.",{exact:true}).waitFor();
      } catch (error) {
        const state = await page.evaluate(() => ({status:document.getElementById("status").textContent,
          picks:window.geometryMergePicks, visible:[...document.querySelectorAll("dialog[open]")].map(dialog =>
            dialog.getAttribute("aria-label") || dialog.querySelector("h2")?.textContent)}));
        throw new Error(`The three stored project ZIPs did not open their conflict review: ${JSON.stringify(state)}`, {cause:error});
      } finally {
        await page.evaluate(() => { delete window.WaffleHost; });
      }
    }},
    {name:"Git history branch comparison with refs",async open() {
      await setGit(); await run("compare-branches");
      await modal("Compare branches").getByRole("searchbox",{name:"Filter commits"}).waitFor();
    }},
    {name:"Create a branch from Git history",async open() {
      await page.evaluate(async () => {
        const prefs = await WaffleLazy.need("WafflePrefs");
        prefs.set("butter.visualHistory",true);
      });
      await run("history-panel");
      const panel = page.locator('.ui-dock-panel[data-dock="history"]'), slider = panel.getByRole("slider",{name:"Session and Git history"});
      // The commits come before the Undo steps on the slider, and arrive after them.
      await page.waitForFunction(() => { const {history, future} = WaffleNavHost.undoSteps(); return Number(document.querySelector(".hist-scrub input")?.max) > history.length + future.length; });
      await slider.evaluate(input => {
        input.value = "0";
        input.dispatchEvent(new Event("input",{bubbles:true}));
      });
      await button(panel,"Create Git branch…").click();
      const target = modal("Create Git branch");
      await target.getByRole("textbox",{name:"Branch name",exact:true}).waitFor();
    },async finish() {
      await page.evaluate(() => WafflePrefs.set("butter.visualHistory",false));
    }},
    {name:"Create a branch at a commit in the History view",async open() {
      await setGit(); await run("project-history");
      const view = page.locator(".hv-view");
      await view.locator('.hv-row[data-key^="1234567890"]').click();
      await button(view.locator(".hv-details"),"More commit actions").click();
      await page.getByRole("menuitem",{name:"Create branch here…",exact:true}).click();
      await modal("Create Git branch").getByRole("textbox",{name:"Branch name",exact:true}).waitFor();
    }},
    {name:"Git merge driver consent with a preview",async open() {
      await run("git-merge-driver");
      await modal("Set up the Waffle merge driver").getByText(/\.gitattributes/).waitFor();
    }},
    {name:"Git staged file and message confirmation",async open() {
      await run("git-commit");
      const target = modal("Commit staged project files");
      await target.getByRole("textbox",{name:"Commit message"}).waitFor();
      assert.equal(await target.getByRole("checkbox").count(),2);
      await page.evaluate(() => { delete window.WaffleHost; });
    }},
    {name:"Review exact saved versions in a Git merge conflict",async open() {
      const original = await fs.readFile(path.join(fixtureRoot,"format-2/forward-bytes/Sensor.wsch"),"utf8");
      const versions = ["SENSE","OURS","THEIRS"].map(text =>
        Buffer.from(original.replace('"text":"SENSE"', '"text":"'+text+'"')).toString("base64"));
      await setGit(versions);
      await run("merge-conflicts");
      const target = modal("Resolve merge conflicts");
      await button(target,"Export ours").waitFor();
      await button(target,"Export theirs").waitFor();
      await page.evaluate(() => { delete window.WaffleHost; });
    }},
    {name:"Open a saved transaction with an external conflict",async open() {
      assert.ok(await openWorkshop("journal"));
      await modal("Resolve external changes").getByRole("combobox").selectOption("merged");
      await modal("Resolve external changes").getByRole("textbox",{name:"Merged version of Sensor.wsch"}).waitFor();
    }},
    {name:"Open a folder with a retained private draft",async open() {
      await page.evaluate(() => { delete window.WaffleHost; });
      assert.ok(await openWorkshop("draft"));
      await button(modal("Recover private draft"),"Restore draft").waitFor();
    }},
    {name:"Missing native project member recovery",open:() => external(true)},
    {name:"Externally edited native project member review",open:() => external(false)},
    {name:"Save an edit that spans two project members",async open() {
      assert.ok(await openWorkshop("dependent"));
      await page.evaluate(async () => {
        const host = WaffleNavHost, session = host.folderProject();
        const refs = host.documentRefs().filter(row => row.kind === "schematic").slice(0,2);
        for (const ref of refs) await session.ensureDocument(ref.id);
        await host.selectDocument(refs[0].id);
        WaffleFolderProjectUI.atomicEdit(session,() => host.edit(() => {
          for (const ref of refs) {
            const doc = host.docById(ref.id);
            doc.grid = (doc.grid || 1.27) * 2;
          }
        },"Edit grids in both sheets",null,{documents:refs.map(ref => ref.id)}));
        window.geometryDependentSave = host.saveProject();
      });
      await button(modal("Save changes in the other project files?"),"Save all").waitFor();
    }},
    // The launch recovery prompt and the import details sheet, and
    // the clean case of replacing the project.
    {name:"Recover unsaved work at launch",async open() {
      await restoreDemo();
      await page.evaluate(async () => {
        await WaffleAutosave.flush();
        const snapshots = (await WaffleAutosave.list()).sort((a,b) => b.ts - a.ts);
        if (!snapshots.length) throw Error("The demo project left no recovery snapshot.");
        WaffleAutosave.openRecovery({action:"prompt",unclean:true,slot:snapshots[0].slot,snapshots});
      });
      await button(modal("Recover unsaved work?"),"Restore").waitFor();
    }},
    {name:"Import details of an older import",async open() {
      await page.evaluate(async () => {
        (await WaffleLazy.need("WaffleEditorFiles")).report(["Imported 12 tracks and 3 pads."],"Import details");
      });
      await button(modal("Import details"),"Close").waitFor();
    }},
    {name:"Replace a clean project in this window",async open() {
      await page.evaluate(async () => {
        window.geometryReplace = (await WaffleLazy.need("WaffleEditorFiles")).confirmReplace({name:WaffleNavHost.project().name,dirty:false});
      });
      await button(modal("Replace current project?"),"Replace project").waitFor();
    }},
  ];
}

module.exports = {cases};
