"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

const {fixture:datasheetPdf} = require("./datasheet-pdf.cjs");
const {inMinimumWindow} = require("./dialog-geometry.cjs");

const directory = path.join(__dirname, "../fixtures/format-2/notebook");
const manifest = "Notebook.waffle";
const sheet = "notebook-sheet";

async function openNotebook(page) {
  const assets = (await fs.readdir(path.join(directory, "assets"))).map(name => "assets/" + name);
  const members = await Promise.all([manifest, "Notebook.wsch", ...assets].map(async name => [
    name, (await fs.readFile(path.join(directory, name))).toString("base64"),
  ]));
  await page.evaluate(async ({manifest, sheet, members}) => {
    const host = WaffleNavHost;
    const [browser] = await WaffleLazy.need(["WaffleBrowserProject"]);
    const files = new Map(members.map(([name, data]) => [name, Uint8Array.from(atob(data), char => char.charCodeAt(0))]));
    const folder = browser.create(manifest, files, {temporary:false});
    if (!await host.openFiles([{name:manifest, folderProject:folder}])) throw Error("The saved notebook did not open.");
    await host.selectDocument(sheet);
    if (host.doc()?.id !== sheet || !host.folderProject()?.canEdit(sheet)) throw Error("The saved schematic is unavailable.");
  }, {manifest, sheet, members});
}

function cases(page) {
  const select = async id => page.evaluate(id => {
    const host = WaffleNavHost;
    if (!host.doc().items.some(item => item.id === id)) throw Error("No saved schematic item named " + id);
    host.select([id], id);
  }, id);
  const itemEditor = async (id, control, title) => {
    await select(id);
    await page.getByRole("button", {name:control, exact:true}).click();
    return page.getByRole("dialog", {name:title, exact:true});
  };
  const run = async action => page.evaluate(async action => {
    const host = WaffleNavHost, scripts = WaffleLazy.forAction(action, host.doc()?.kind);
    if (scripts) await WaffleLazy.need(scripts);
    void host.act(action);
  }, action);

  const button = (root, name) => root.getByRole("button", {name, exact:true});
  // Compare against a plain library button in the same kind of frame, outside the editor's styles.
  const libraryButtons = async dialog => {
    const sizes = await dialog.evaluate(root => {
      const reference = root.ownerDocument.createElement("button");
      reference.className = "ui-button"; reference.textContent = "Apply";
      reference.style.cssText = "position:fixed;inset:0 auto auto -10000px";
      const frame = root.ownerDocument.createElement("div");
      frame.className = "shell-dialog";
      frame.append(reference);
      root.ownerDocument.body.append(frame);
      try {
        const height = reference.getBoundingClientRect().height;
        return [...root.querySelectorAll("button.ui-button:not([data-size])")].filter(node => node !== reference && node.getClientRects().length)
          .map(node => ({label:node.getAttribute("aria-label") || node.textContent.trim(), height:node.getBoundingClientRect().height, library:height}));
      } finally { frame.remove(); }
    });
    assert.ok(sizes.length);
    for (const {label, height, library} of sizes) assert.ok(Math.abs(height - library) <= 0.5, `${label} is ${height} px; the library's button is ${library} px`);
  };
  // The datasheet reader (Labs) with a PDF the user chose, referenced by the saved notebook.
  const reader = page.locator(".panel-datasheet");
  const openDatasheet = async () => {
    await page.evaluate(async () => {
      WafflePrefs.set("butter.datasheets", true);
      await WaffleLazy.need("WaffleButterEditor");
      const deadline = performance.now() + 4000;
      while (!WaffleKeymap.command("butter.datasheets.reader") && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      // The command toggles the reader.
      if (!document.querySelector(".panel-datasheet")?.getClientRects().length) WaffleKeymap.command("butter.datasheets.reader").run();
    });
    await reader.waitFor();
    if (await reader.locator(".docs-page img").first().isVisible()) return;
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button(reader, "Open PDF…").first().click()]);
    await chooser.setFiles({name:"LMV321 datasheet.pdf", mimeType:"application/pdf", buffer:datasheetPdf(4)});
    await reader.locator(".docs-page img").first().waitFor();
  };

  const snip = {name:"Preview a snip of an open datasheet page", async open() {
    await openDatasheet();
    await button(reader, "Snip").click();
    const box = await reader.evaluate(panel => {
      const view = panel.querySelector(".docs-pages").getBoundingClientRect();
      const shown = [...panel.querySelectorAll(".docs-page")].find(node => {
        const rect = node.getBoundingClientRect();
        return rect.top >= view.top - 2 && rect.top < view.bottom - 80 && node.querySelector("img");
      }).getBoundingClientRect();
      return {x:shown.x, y:shown.y, width:shown.width, height:shown.height};
    });
    await page.mouse.move(box.x + 12, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * .7, box.y + box.height * .3, {steps:5});
    await page.mouse.up();
    await page.getByRole("dialog", {name:"Snip", exact:true}).locator("canvas:not(.ui-skeleton)").waitFor();
  }, async finish() {
    await button(reader, "Snip").click();
  }};
  return [
    {name:"Edit a saved calculation with a bound assertion", async open() {
      await openNotebook(page);
      const dialog = await itemEditor("rail-calc", "Edit calculation", "Edit calculation");
      await dialog.getByRole("button", {name:"Save calculation", exact:true}).waitFor();
      assert.match(await dialog.getByLabel("Expression", {exact:true}).inputValue(), /Vout/);
      // An assertion's field and its Remove button share one centre line.
      const centres = await dialog.getByRole("button", {name:"Remove assertion 1", exact:true}).evaluate(remove => {
        const field = remove.parentElement.querySelector("input"), centre = node => {
          const box = node.getBoundingClientRect(); return (box.top + box.bottom) / 2;
        };
        return [centre(field), centre(remove)];
      });
      assert.ok(Math.abs(centres[0] - centres[1]) <= .5, `Assertion field centre ${centres[0]}, Remove button centre ${centres[1]}.`);
      await button(dialog, "Add assertion").click();
    }},
    {name:"Edit the saved schematic equation", async open() {
      const dialog = await itemEditor("math-note", "Edit equation", "Edit equation");
      assert.equal(await dialog.getByRole("textbox", {name:"TeX source", exact:true}).inputValue(), "\\frac{V}{R}=I");
    }},
    {name:"Edit a saved linked checklist", async open() {
      const dialog = await itemEditor("review-todo", "Edit checklist", "To-do list");
      // The first item is selected in the side list; its fields show beside it.
      await dialog.locator(".ui-list .ui-row[aria-selected=true]", {hasText:"Confirm the rail"}).waitFor();
      assert.equal(await dialog.getByRole("textbox", {name:"Assignee", exact:true}).inputValue(), "Reviewer");
      await libraryButtons(dialog);
    }},
    {name:"Edit an image attachment and its crop", async open() {
      const dialog = await itemEditor("photo", "Edit image…", "Edit image");
      assert.equal(await dialog.getByRole("textbox", {name:"Caption", exact:true}).inputValue(), "Reference photograph");
      assert.equal(await dialog.getByRole("spinbutton", {name:"Right", exact:true}).inputValue(), "95");
      await libraryButtons(dialog);
      await page.waitForFunction(() => {
        const canvas = document.querySelector(".notebook-image-dialog[open] .notebook-image-preview canvas");
        return canvas?.getContext("2d").getImageData(0, 0, 1, 1).data[3] === 255;
      });
    }},
    // With Datasheets on (the default since #207) "Open source page" closes the image editor and shows the page
    // in the docked Datasheet reader, which is not a dialog (tests/notebook/browser-butter-datasheets-ui.js covers
    // it). A user who opted out of Datasheets still gets this read-only page dialog, so it is measured in that state.
    {name:"Review the original page of a saved clipping with Datasheets off", async open() {
      const editor = await itemEditor("pdf-clip", "Edit image…", "Edit image");
      const source = editor.getByRole("button", {name:"Open source page 1", exact:true});
      await source.waitFor();
      const datasheets = await page.evaluate(() => {
        const before = WafflePrefs.get("butter.datasheets");
        WafflePrefs.set("butter.datasheets", false);
        return before;
      });
      try {
        await source.click();
        const dialog = page.getByRole("dialog", {name:"Datasheet.pdf", exact:true});
        await dialog.locator("button:enabled").filter({hasText:/^Close$/}).waitFor();
        assert.equal(await dialog.getByRole("spinbutton", {name:"Page number", exact:true}).inputValue(), "1");
      } finally {
        // The handler has read the preference by now; the fixtures that follow use the reader.
        await page.evaluate(value => WafflePrefs.set("butter.datasheets", value), datasheets);
      }
    }},
    {name:"Configure a sheet symbol for placement on the saved schematic", async open() {
      await run("sch-sheet-symbol");
      const dialog = page.getByRole("dialog", {name:"Place sheet symbol", exact:true});
      assert.equal(await dialog.getByRole("combobox", {name:"Child sheet", exact:true}).inputValue(), "*new");
      assert.equal(await dialog.getByRole("textbox", {name:"New sheet name", exact:true}).inputValue(), "Sheet 2");
    }},
    {name:"Edit a full table from the notebook", async open() {
      await page.evaluate(async () => {
        const host = WaffleNavHost, editor = await WaffleLazy.need("WaffleSheetWidgetEditor");
        WafflePrefs.set("butter.tables",true);
        const table = WaffleSheetWidgets.make("table",[12,20]);
        host.edit(() => host.doc().items.push(table),"Place table",[table]);
        host.select([table.id],table.id);
        editor.open(table.id,host);
      });
      await page.getByRole("button",{name:"Upgrade to full table",exact:true}).click();
      const dialog = page.getByRole("dialog",{name:"Edit table",exact:true});
      await dialog.getByRole("textbox",{name:"Cell contents or formula",exact:true}).waitFor();
    }, async finish() {
      await page.evaluate(() => WafflePrefs.set("butter.tables",false));
    }},
    {name:"Manage the pins of a connector saved on the schematic", async open() {
      await run("dynamic-connector");
      await page.evaluate(async () => {
        const host = WaffleNavHost, doc = host.doc(), project = host.project();
        const connector = doc.items.find(item => host.selection().includes(item.id) && item.kind === "part");
        const definition = project.library.find(def => def.id === connector?.def);
        if (!WaffleDynamicSymbol.isDynamic(definition)) throw Error("The editor did not place a dynamic connector.");
        const [left] = definition.dynamic.body;
        const tip = [connector.x + left, connector.y];
        host.edit(() => {
          doc.items.push({id:Waffle.id(), kind:"wire", points:[[tip[0] - 5.08, tip[1]], tip]});
        }, "Wire the dynamic connector");
        if (definition.dynamic.pins.length !== 1) throw Error("The wire did not create a connector pin.");
        if (!await host.saveProject({all:true})) throw Error("The connector and wire were not saved.");
        host.select([connector.id], connector.id);
      });
      await run("dynamic-connector-pins");
      const dialog = page.getByRole("dialog", {name:/^Dynamic connector pins · /});
      await dialog.getByRole("textbox", {name:"Name of pin 1", exact:true}).waitFor();
      await dialog.getByRole("checkbox", {name:"Two-row header footprint", exact:true}).waitFor();
    }},
    snip, inMinimumWindow(page, snip),
    {name:"Confirm embedding an open datasheet in the saved project", async open() {
      await openDatasheet();
      // Only the desktop asset transport is substituted; the confirmation comes before any of it is used.
      await page.evaluate(() => {
        if (!WaffleNavHost.folderProject()?.grant) throw Error("The notebook fixture is not an editable folder project.");
        const refuse = async () => { throw Error("The geometry fixture does not embed files."); };
        window.WaffleHost = {...window.WaffleHost, folderPickAsset:async () => null, folderStageAsset:refuse, folderDropAsset:refuse};
      });
      await button(reader, "More…").click();
      await page.getByRole("menuitem", {name:"Embed in project…", exact:true}).click();
      await button(page.getByRole("dialog", {name:"Embed datasheet", exact:true}), "Choose PDF…").waitFor();
    }, async finish() {
      await page.evaluate(() => {
        for (const name of ["folderPickAsset", "folderStageAsset", "folderDropAsset"]) delete window.WaffleHost?.[name];
      });
    }},
    {name:"Confirm downloading a datasheet that is not on this computer", async open() {
      await openDatasheet();
      await page.evaluate(() => {
        const host = WaffleNavHost;
        host.edit(() => {
          (host.project().datasheets ||= []).push({id:"018cc251-f400-7000-8000-0000000000ee", sha256:"0".repeat(63) + "1",
            byteLength:4096, title:"TPS7A20 regulator", version:"C", sourceURL:"https://www.ti.com/lit/ds/symlink/tps7a20.pdf"});
        }, "Reference a missing datasheet");
      });
      await button(reader, "More…").click();
      await page.getByRole("menuitem", {name:"Show all datasheets", exact:true}).click();
      await reader.locator(".ui-row", {hasText:"TPS7A20"}).click();
      await reader.locator(".ui-notice", {hasText:"Not on this computer"}).waitFor();
      await button(reader, "Download").click();
      const confirm = page.getByRole("dialog", {name:"Download the datasheet from www.ti.com?", exact:true});
      await button(confirm, "Download").waitFor();
      // Focus starts on Cancel, as before the builder: a key press alone sends no request to the supplier.
      assert.equal(await confirm.evaluate(d => d.ownerDocument.activeElement.textContent), "Cancel");
    }},
  ];
}

module.exports = {cases};
