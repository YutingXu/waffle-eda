"use strict";
// Browser integration test for Tools › Annotation submenu and one-click
// Quiet (T A Q), Force (T A F) and Reset (T A R) schematic annotation commands.
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

module.exports = async function run(browser) {
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));

  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name").filter({ hasText: "Sensor board" }).waitFor();

    const ids = await page.evaluate(() => {
      const p = WaffleNavHost.project();
      return {
        sch: p.documents.find(d => d.kind === "schematic").id,
        pcb: p.documents.find(d => d.kind === "pcb").id
      };
    });

    // 1. Submenu visibility: hidden on PCB, visible on Schematic with exact items.
    await page.evaluate(id => WaffleNavHost.selectDocument(id), ids.pcb);
    await page.waitForFunction(id => WaffleNavHost.currentId() === id, ids.pcb);
    const pcbSubHidden = await page.evaluate(() => {
      const sub = document.getElementById("sub-tools-annotation");
      return !sub || sub.hidden || getComputedStyle(sub).display === "none";
    });
    assert.equal(pcbSubHidden, true, "Tools › Annotation submenu is hidden on PCB");

    await page.evaluate(id => WaffleNavHost.selectDocument(id), ids.sch);
    await page.waitForFunction(id => WaffleNavHost.currentId() === id, ids.sch);
    const schSub = await page.evaluate(() => {
      const sub = document.getElementById("sub-tools-annotation");
      const items = [...sub.querySelectorAll('.submenu-items [data-action]')].map(b => ({
        action: b.dataset.action,
        label: WaffleNavCommon.menuLabel(b)
      }));
      return {
        hidden: sub.hidden || getComputedStyle(sub).display === "none",
        trigger: WaffleNavCommon.menuLabel(sub.querySelector(".submenu-trigger")),
        items
      };
    });
    assert.equal(schSub.hidden, false, "Tools › Annotation submenu is visible on Schematic");
    assert.equal(schSub.trigger, "Annotation");
    assert.deepEqual(schSub.items, [
      { action: "annotate", label: "Annotate schematics…" },
      { action: "annotate-quiet", label: "Annotate schematics quietly" },
      { action: "annotate-force", label: "Force annotate all schematics" },
      { action: "annotate-reset", label: "Reset schematic designators" }
    ]);

    // 2. Menu click: Reset schematic designators leaves PCB untouched, shows toast, and single Undo reverts.
    const boardBeforeReset = await page.evaluate(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.filter(i => i.kind === "part").map(i => [i.id, i.ref])
    );
    await page.locator('.work-menu[data-menu="tools"] > summary').click();
    await page.locator('#sub-tools-annotation > .submenu-trigger').hover();
    await page.locator('#sub-tools-annotation [data-action="annotate-reset"]').click();
    await page.waitForFunction(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part").every(i => i.ref.endsWith("?"))
    );
    const afterReset = await page.evaluate(() => ({
      schRefs: WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part").map(i => i.ref),
      pcbRefs: WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.filter(i => i.kind === "part").map(i => [i.id, i.ref]),
      toast: document.querySelector(".ui-toast")?.textContent || "",
      toastKind: document.querySelector(".ui-toast")?.dataset.kind || "",
      dialogOpen: !!document.querySelector("dialog.annotate-dialog[open]")
    }));
    assert.equal(afterReset.dialogOpen, false, "Reset does not open a dialog");
    assert.ok(afterReset.schRefs.every(r => r.endsWith("?")), "all schematic designators reset to ?");
    assert.deepEqual(afterReset.pcbRefs, boardBeforeReset, "PCB footprints untouched by Reset");
    assert.equal(afterReset.toastKind, "ok");
    assert.match(afterReset.toast, /Reset \d+ schematic designators to \?.*Undo reverts/);

    // 3. Keyboard chord T A Q (Quiet): annotates all "?" parts in one step and syncs PCB.
    await page.locator("#canvas").focus();
    await page.keyboard.press("t");
    await page.keyboard.press("a");
    await page.keyboard.press("q");
    await page.waitForFunction(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part").every(i => !i.ref.includes("?"))
    );
    const afterQuiet = await page.evaluate(() => {
      const sch = WaffleNavHost.project().documents.find(d => d.kind === "schematic");
      const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
      const schByLink = new Map(sch.items.filter(i => i.kind === "part").map(i => [i.link, i.ref]));
      return {
        allMatched: pcb.items.filter(i => i.kind === "part").every(bp => schByLink.get(bp.link) === bp.ref),
        toast: document.querySelector(".ui-toast")?.textContent || "",
        toastKind: document.querySelector(".ui-toast")?.dataset.kind || ""
      };
    });
    assert.equal(afterQuiet.allMatched, true, "Quiet syncs board footprints by link");
    assert.equal(afterQuiet.toastKind, "ok");
    assert.match(afterQuiet.toast, /Annotated \d+ schematic designators.*Undo reverts/);

    // 4. Keyboard chord T A F (Force) with remembered across-down order renumbers & syncs PCB, then single Undo reverts both.
    await page.evaluate(() => {
      localStorage.setItem("atrium-annotate-v1", JSON.stringify({ order: "across-down", matching: "none" }));
    });
    await page.locator("#canvas").focus();
    await page.keyboard.press("t");
    await page.keyboard.press("a");
    await page.keyboard.press("f");
    await page.waitForFunction(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.find(i => i.id === "s-C2")?.ref === "C1"
    );
    const afterForce = await page.evaluate(() => {
      const sch = WaffleNavHost.project().documents.find(d => d.kind === "schematic");
      const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
      return {
        sC2: sch.items.find(i => i.id === "s-C2").ref,
        sC1: sch.items.find(i => i.id === "s-C1").ref,
        bC2: pcb.items.find(i => i.id === "b-C2").ref,
        bC1: pcb.items.find(i => i.id === "b-C1").ref,
        toast: document.querySelector(".ui-toast")?.textContent || "",
        toastKind: document.querySelector(".ui-toast")?.dataset.kind || ""
      };
    });
    assert.equal(afterForce.sC2, "C1");
    assert.equal(afterForce.sC1, "C2");
    assert.equal(afterForce.bC2, "C1", "PCB footprint C2 back-annotated to C1");
    assert.equal(afterForce.bC1, "C2", "PCB footprint C1 back-annotated to C2");
    assert.equal(afterForce.toastKind, "ok");
    assert.match(afterForce.toast, /Force-annotated 2 schematic designators, updated 2 board footprints.*Undo reverts/);

    // Single-step Undo reverts both schematic and board.
    await page.evaluate(() => WaffleNavHost.act("undo"));
    const afterUndo = await page.evaluate(() => {
      const sch = WaffleNavHost.project().documents.find(d => d.kind === "schematic");
      const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
      return {
        sC2: sch.items.find(i => i.id === "s-C2").ref,
        bC2: pcb.items.find(i => i.id === "b-C2").ref
      };
    });
    assert.equal(afterUndo.sC2, "C2", "single Undo reverts schematic");
    assert.equal(afterUndo.bC2, "C2", "single Undo reverts board");

    // 5. Keyboard chord T A R (Reset) works via keyboard and single Undo reverts.
    await page.locator("#canvas").focus();
    await page.keyboard.press("t");
    await page.keyboard.press("a");
    await page.keyboard.press("r");
    await page.waitForFunction(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part").every(i => i.ref.endsWith("?"))
    );
    await page.evaluate(() => WaffleNavHost.act("undo"));
    const afterTarUndo = await page.evaluate(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.find(i => i.id === "s-R1").ref
    );
    assert.equal(afterTarUndo, "R1", "Undo reverts T A R reset");

    // 6. Command palette finds and executes one-click annotate commands.
    await page.evaluate(() => {
      const part = WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.find(i => i.id === "s-R2");
      WaffleNavHost.edit(() => { part.ref = "R?"; }, "Clear designator", [part]);
    });
    await page.evaluate(() => WaffleNavCommon.openPalette(">"));
    const palInput = page.locator("#palette[open] [role=combobox]");
    await palInput.waitFor();
    await palInput.fill("annotate quietly");
    const palOption = page.locator("#palette[open] [role=option]").filter({ hasText: /Annotate schematics quietly/i }).first();
    await palOption.waitFor();
    await palOption.click();
    await page.waitForFunction(() =>
      WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.find(i => i.id === "s-R2").ref === "R2"
    );

    assert.deepEqual(errors, [], "no uncaught page errors");
    console.log("PASS browser annotate quick: submenu visibility, menu/chord/palette execution, toast, PCB sync, single Undo");
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" },
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
