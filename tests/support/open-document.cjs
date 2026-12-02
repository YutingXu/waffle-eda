"use strict";
// An imported project opens on its Import Report alone (import-reports.js showImport): no document has an open tab
// until it is chosen. A browser suite opens a document as the user does: its tab when the tab is open, else its row
// in the Projects panel. Resolves once the document shows on the canvas.
//
//   openDocument(page, id)          the document with this id
//   openDocument(page, {kind})      the first document of a kind ("pcb", "schematic"), in project order
//   openDocument(page, {name})      the first document with this name
async function openDocument(page, which) {
  const id = typeof which === "string" ? which : await page.evaluate(({kind, name}) =>
    WaffleNavHost.project().documents.find(d => (!kind || d.kind === kind) && (name == null || d.name === name))?.id, which);
  if (!id) throw Error("No document matches " + JSON.stringify(which) + ".");
  const tab = page.locator('#document-tabs > [data-tab="' + id + '"]');
  if (await tab.isVisible()) await tab.click();
  else await page.locator('#documents [data-doc="' + id + '"]:not([data-port])').first().click();
  await page.waitForFunction(id => WaffleNavHost.currentId() === id && !document.body.classList.contains("document-view-active"), id);
  return id;
}

module.exports = {openDocument};
