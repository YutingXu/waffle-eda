"use strict";
// The windows of the Assembly tab, on a product whose child projects are real folders (assembly-folders.cjs).
const D = require("./assembly-demo.cjs"), N = require("./nested-demo.cjs");
N.modules(true);
const {serializeFolders, folderHost} = require("./assembly-folders.cjs");

function cases(page) {
  const dialog = name => page.getByRole("dialog", {name, exact:typeof name === "string"});
  const button = (scope, name) => scope.getByRole("button", {name, exact:true});
  const demo = D.build({harness:true});
  globalThis.WaffleRevisions.newFrom(demo.card, demo.revisions.card.id, {letter:"B"});
  D.release(demo.card, "B");
  // Starts a command of the tab on the row with this name and leaves its window open.
  const command = (id, rows = null, name = null) => page.evaluate(({id, rows, name}) => {
    const tab = WaffleAssemblyUI.current(), row = rows && [...tab.state.model[rows].values()].find(r => r.name === name);
    void tab.command(id, ...(row ? [row.id] : []));
  }, {id, rows, name});
  const kind = (target, name) => target.getByRole("button", {name, exact:true}).or(target.getByRole("radio", {name, exact:true})).click();
  return [
    {name:"Add a board to a product", async open() {
      await page.evaluate("globalThis.geometryFolderHost = " + folderHost);
      await page.evaluate(async ({product, folders}) => {
        await WaffleLazy.need(["WaffleAssemblyUI", "WaffleFormat2"]);
        geometryFolderHost(folders);
        await WaffleNavHost.replaceProject(product, {force:true, dirty:false});
        await WaffleAssemblyUI.open(WaffleNavHost);
      }, {product:demo.product, folders:serializeFolders(demo.owners)});
      await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report && !WaffleAssemblyUI.current().state.reading);
      await command("assembly-add-board");
      await kind(dialog("Add board"), "Bought");
    }},
    {name:"Add a loose part to a product", async open() {
      await command("assembly-add-part");
      await dialog("Add loose part").waitFor();
    }},
    ...["Wires", "Ribbon", "FFC", "Table"].map(joined => ({name:"Connect two boards by " + joined, async open() {
      await command("assembly-connect");
      await kind(dialog("Connect boards"), joined);
    }})),
    {name:"Edit a connection with a harness part", async open() {
      await page.evaluate(() => {
        const tab = WaffleAssemblyUI.current();
        void WaffleAssemblyDialogs.connect(tab, [...tab.state.model.mates.values()].find(m => m.name === "Bay 1").id);
      });
      await dialog("Edit connection · Bay 1").waitFor();
    }},
    {name:"Copy the pairing of a connection", async open() {
      await command("assembly-copy-pairing", "mates", "Bay 1");
      await dialog("Copy pairing · Bay 1").waitFor();
    }},
    {name:"Contacts of a board in the product", async open() {
      await command("assembly-contacts", "sources", "Host");
      await dialog("Contacts · Host").waitFor();
    }},
    {name:"Publish a connector of the product", async open() {
      await command("assembly-publish-connector");
      await dialog(/^Publish connector · /).waitFor();
    }},
    {name:"Joint statement of a connector", async open() {
      await page.evaluate(() => {
        const tab = WaffleAssemblyUI.current(), board = tab.state.boards[0];
        void WaffleAssemblyDialogs.jointStatement(tab, board.instance, board.interfaces[0].id);
      });
      await dialog(/^Joint statement · /).waitFor();
    }},
    {name:"Accept a newer board revision for some boards", async open() {
      await command("assembly-review-update", "sources", "Card");
      await button(dialog(/^Review update · Card/), "Accept for selected boards…").click();
      await dialog("Accept for selected boards").waitFor();
    }},
    {name:"Build numbers of a product", async open() {
      await command("assembly-build-numbers");
      await dialog("Build numbers").waitFor();
    }},
    {name:"Release a product", async open() {
      await command("assembly-release");
      await button(dialog(/^Release assembly · /), "Pass with a reason…").first().click();
    }},
    {name:"Releases of a product", async open() {
      await page.evaluate(() => {
        const host = WaffleNavHost, {id, name} = host.project();
        const release = (n, quantity) => ({id:"release-" + n, name:name + " " + n, date:1764547200000 + n * 86400000, build:{format:"waffle-build-1",
          things:[{project:id, name, letter:null, root:null, pcb:null, variant:null}], variants:[{id:null, name:"Base design", quantity, thing:0}], orders:[], report:{rule:1, hash:""}}});
        host.edit(() => { host.project().releases = [release(1, 5), release(2, 20)]; }, "Add releases");
      });
      await command("assembly-releases");
      await dialog(/^Releases · /).waitFor();
    }},
    {name:"Compare two releases of a product", async open() {
      await command("assembly-releases");
      await button(dialog(/^Releases · /), "Compare…").first().click();
      await dialog(/^Compare releases · /).getByRole("columnheader", {name:"Variants", exact:true}).waitFor();
    }},
    {name:"Clearance between boards of a product without a layout", async open() {
      await page.evaluate(async () => {
        const project = structuredClone(WaffleNavHost.project());
        project.documents = project.documents.filter(d => d.kind !== "pcb");
        await WaffleNavHost.replaceProject(project, {force:true, dirty:false});
        WaffleNavHost.act("rules");
      });
      await dialog("Clearance between boards").waitFor();
    }},
  ];
}

module.exports = {cases};
