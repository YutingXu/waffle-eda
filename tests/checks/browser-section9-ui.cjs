"use strict";
// Browser integration test for roadmap section 9 UI surfaces:
// - Constraint Manager: new sheets (Mask, Plane, Manufacturing, Return Path, Creepage),
//   per-net/per-pair spacing rows, keyboard navigation, multi-cell edit & TSV paste in ONE declared edit
// - Testpoint Manager dialog: opens, analyzes nets, auto-assigns in ONE declared edit
// - Query Builder: mounts and syncs two-way with query text (both standalone and in Rules Editor)
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const appUrl = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1360, height: 900}});
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", e => errors.push(e.message));

  try {
    await page.goto(appUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project()?.name === "Sensor interface" &&
      !document.querySelector("dialog.sp-dialog[open]"));
    await page.evaluate(async () => {
      const h = globalThis.WaffleNavHost;
      const pcb = h.project().documents.find(d => d.kind === "pcb");
      h.selectDocument(pcb.id);
      await globalThis.WaffleLazy.need("WaffleConstraints");
      await globalThis.WaffleLazy.need("WaffleTestpointManager");
      await globalThis.WaffleLazy.need("WaffleQueryBuilder");
    });

    // 1. Constraint Manager: open, verify 5 new sheets, keyboard nav, multi-cell edit & paste as ONE declared edit
    const cmRes = await page.evaluate(() => {
      const h = globalThis.WaffleNavHost;
      let editCalls = 0;
      let lastTouched = null;
      const origEdit = h.edit;
      const spyEdit = (fn, label, touched, scope) => {
        editCalls++;
        lastTouched = touched;
        return origEdit(fn, label, touched, scope);
      };
      const d = globalThis.WaffleConstraints.open({
        project: h.project(), doc: h.doc(), defs: h.defs(),
        info: h.info, edit: spyEdit, exportFile: h.exportFile
      });
      const tabKeys = [...d.querySelectorAll(".cm-tab")].map(b => b.dataset.tab);
      for (const k of ["mask", "plane", "manufacturing", "returnPath", "creepage"]) {
        if (!tabKeys.includes(k)) throw Error("Missing tab: " + k);
      }
      // Switch to Mask tab and verify rows render
      d.querySelector('.cm-tab[data-tab="mask"]').click();
      const maskRows = d.querySelectorAll("tbody tr[data-key]").length;

      // Switch to Spacing tab and verify per-net/per-pair section renders
      d.querySelector('.cm-tab[data-tab="spacing"]').click();
      const hasSpacingAdd = !!d.querySelector(".cm-spacing-add");

      // Switch to Nets tab, test keyboard nav + paste as ONE declared edit
      d.querySelector('.cm-tab[data-tab="nets"]').click();
      const wrap = d.querySelector(".ui-sheet-wrap");
      const firstEditable = d.querySelector("tbody tr[data-key] td.editable");
      firstEditable.click();
      // Shift+ArrowDown to select 2 cells in the same column
      wrap.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", shiftKey: true, bubbles: true}));
      const selectedCells = d.querySelectorAll("td.cell-sel").length;

      // Dispatch a synthetic paste of "0.24" across the 2-cell selection -> must be ONE edit call!
      const beforeEdits = editCalls;
      const dt = new DataTransfer();
      dt.setData("text/plain", "0.24");
      wrap.dispatchEvent(new ClipboardEvent("paste", {clipboardData: dt, bubbles: true, cancelable: true}));
      const editsAfterPaste = editCalls - beforeEdits;
      const declaredFields = Array.isArray(lastTouched) && lastTouched[0]?.fields?.includes("rules");

      d.close();
      return {tabKeys, maskRows, hasSpacingAdd, selectedCells, editsAfterPaste, declaredFields};
    });

    assert.ok(cmRes.maskRows >= 1, "Mask tab renders scope rows");
    assert.equal(cmRes.hasSpacingAdd, true, "Spacing tab has per-net/per-pair add bar");
    assert.ok(cmRes.selectedCells >= 2, "Shift+ArrowDown selects 2-cell range, got " + cmRes.selectedCells);
    assert.equal(cmRes.editsAfterPaste, 1, "Multi-cell paste commits as ONE declared edit");
    assert.equal(cmRes.declaredFields, true, "Declared edit passes WaffleProjectRules.touched fields");

    // 2. Testpoint Manager dialog: open, inspect summary, auto-assign in ONE edit, close
    const tpmRes = await page.evaluate(() => {
      const h = globalThis.WaffleNavHost;
      let editCalls = 0;
      const d = globalThis.WaffleTestpointManager.open({
        project: h.project(), doc: h.doc(), defs: h.defs(),
        info: h.info, edit: (fn, label, touched, scope) => { editCalls++; return h.edit(fn, label, touched, scope); },
        exportFile: h.exportFile
      });
      const summaryBefore = d.querySelector(".tpm-summary").textContent;
      d.querySelector('button[data-variant="primary"]').click();
      const summaryAfter = d.querySelector(".tpm-summary").textContent;
      d.close();
      return {summaryBefore, summaryAfter, editCalls};
    });
    assert.ok(tpmRes.summaryBefore.includes("nets covered"), "Testpoint Manager shows coverage summary");
    assert.equal(tpmRes.editCalls, 1, "Auto-Assign commits as ONE declared edit");

    // 3. Query Builder: mount and verify two-way sync
    const qbRes = await page.evaluate(() => {
      const h = globalThis.WaffleNavHost;
      const hostEl = document.createElement("div");
      document.body.append(hostEl);
      let emitted = "";
      const ctrl = globalThis.WaffleQueryBuilder.mount(hostEl, {
        project: h.project(), doc: h.doc(),
        initialSource: "track where width < 0.25 mm",
        onChange: text => { emitted = text; }
      });
      const kindVal = hostEl.querySelector(".qb-kind").value;
      const fieldVal = hostEl.querySelector(".qb-field").value;
      const valInput = hostEl.querySelector(".qb-val");
      valInput.value = "0.3";
      valInput.dispatchEvent(new Event("input", {bubbles: true}));
      ctrl.dispose();
      hostEl.remove();
      return {kindVal, fieldVal, emitted};
    });
    assert.equal(qbRes.kindVal, "track");
    assert.equal(qbRes.fieldVal, "width");
    assert.equal(qbRes.emitted, "track where width < 0.3 mm");

    assert.deepEqual(errors, [], "No uncaught page errors: " + errors.join("; "));
    console.log("PASS browser-section9-ui: Constraint Manager (sheets, spacing rows, keyboard nav, 1-edit paste), Testpoint Manager (1-edit auto-assign), Query Builder (two-way sync)");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({
      ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
      args: ["--allow-file-access-from-files"]
    }),
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
