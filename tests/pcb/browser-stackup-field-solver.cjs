"use strict";
// Layer Stack Manager Impedance tab: 2D Field Solver integration in Chromium.
// Covers lazy loading, switching Closed-form <-> 2D Field Solver, Quality selection,
// auto-width synthesis & Apply solved widths, differential Zodd/Zeven/Zcommon/Kb/Kf,
// missing reference plane error handling, cache invalidation on dielectric thickness edit,
// Closed-form Compare 2D, and Save stackup commit + Undo/Redo persistence.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function stackupFieldSolver(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 840}, reducedMotion: "reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(25000);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
    // Open a clean 4-layer board with a 50 Ω single-ended and 90 Ω differential profile.
    await page.evaluate(async () => {
      for (const d of document.querySelectorAll("dialog[open]")) d.close();
      await WaffleLazy.need("WaffleStackupUI");
      await WaffleLazy.need("WaffleImpedance");
      await WaffleLazy.need("WaffleRigidFlex");
      const H = WaffleNavHost;
      const doc = Waffle.sheet("pcb", "FieldSolverBoard");
      const st = WaffleStackup.preset(4);
      delete st.derived;
      st.impedanceProfiles = [
        {id: "se50", name: "SE 50 Ω", type: "single", target: 50, tolerance: 10, policy: "fab", layers: {Top: {enabled: true}, Bottom: {enabled: true}}},
        {id: "diff90", name: "Diff 90 Ω", type: "diff", target: 90, tolerance: 10, policy: "fab", layers: {Top: {enabled: true}}}
      ];
      doc.stackup = st;
      H.edit(() => { H.project().units = "mm"; H.project().documents.push(doc); });
      H.selectDocument(doc.id);
    });

    // WaffleFieldSolver must stay lazy until 2D Field Solver is actually requested.
    assert.equal(await page.evaluate(() => !!globalThis.WaffleFieldSolver), false, "WaffleFieldSolver is not eagerly loaded with WaffleStackup");

    // Open Layer Stack Manager on the Impedance tab.
    await page.evaluate(() => {
      const H = WaffleNavHost;
      WaffleStackupUI.open({
        doc: H.doc(),
        project: H.project(),
        defs: H.defs(),
        edit: fn => H.edit(fn),
        info: msg => H.info?.(msg),
        tab: "impedance"
      });
    });

    const dialog = page.locator("dialog.stk-dialog[open]");
    await dialog.waitFor();
    assert.equal(await page.evaluate(() => !!globalThis.WaffleFieldSolver), false, "opening Impedance tab in Closed-form mode keeps WaffleFieldSolver unloaded");

    const impTable = dialog.locator('table[aria-label="Profile values per layer"]');
    const topRow = impTable.locator("tbody tr").filter({hasText: "Top Layer (Top)"});
    await topRow.waitFor();
    const cfWidthPlaceholder = await topRow.locator('input[aria-label="Width Top Layer"]').getAttribute("placeholder");
    assert.ok(Number(cfWidthPlaceholder) > 0, "closed-form auto width placeholder is numeric: " + cfWidthPlaceholder);

    // 1. Switch to 2D Field Solver via the segmented control.
    const solverGroup = dialog.locator('[role="radiogroup"][aria-label="Impedance solver"]');
    await solverGroup.getByRole("radio", {name: "2D field solver"}).click();

    // Wait for worker solve to complete and update Top Layer row to 2D FD · normal.
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      if (!d) return false;
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      const bot = rows.find(r => r.textContent.includes("Bottom Layer (Bottom)"));
      const ready = r => r && r.textContent.includes("2D FD · normal") && !r.querySelector('td[data-state="stale"]');
      return ready(top) && ready(bot);
    }, null, {timeout: 25000});

    assert.equal(await page.evaluate(() => !!globalThis.WaffleFieldSolver), true, "WaffleFieldSolver loaded lazily on demand");
    const topText = await topRow.textContent();
    assert.match(topText, /50\.0\s*Ω/, "2D auto-width hits 50.0 Ω: " + topText);
    assert.match(topText, /dB\/m/, "2D loss @1 GHz shown: " + topText);
    assert.match(topText, /2D FD · normal \([+-]\d+\.\d %\)/, "Model column shows 2D FD quality and Δ%: " + topText);

    // Cross-section detail <dl> shows Δ vs closed-form, C / L, Mesh, Loss @1 GHz (and no Zcommon crash on single-ended).
    const detailText = await dialog.locator(".stk-imp-values").textContent();
    assert.match(detailText, /Δ vs closed-form/, "detail shows Δ vs closed-form: " + detailText);
    assert.match(detailText, /C \/ L/, "detail shows C / L: " + detailText);
    assert.match(detailText, /Mesh/, "detail shows Mesh: " + detailText);
    assert.match(detailText, /Loss @1 GHz/, "detail shows Loss @1 GHz: " + detailText);
    assert.ok(!detailText.includes("Zcommon"), "single-ended detail omits Zcommon cleanly");

    // 2. Switch Quality to Fast and verify re-solve updates Model column.
    const qualGroup = dialog.locator('[role="radiogroup"][aria-label="Field solver quality"]');
    await qualGroup.getByRole("radio", {name: "Fast"}).click();
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      return top && top.textContent.includes("2D FD · fast") && !top.querySelector('td[data-state="stale"]');
    }, null, {timeout: 25000});

    // 3. Apply solved widths locks 2D width into the Width input cleanly with no stale state.
    const solvedPlaceholder = await topRow.locator('input[aria-label="Width Top Layer"]').getAttribute("placeholder");
    assert.ok(Number(solvedPlaceholder) > 0, "2D solved width placeholder: " + solvedPlaceholder);
    const applyBtn = dialog.getByRole("button", {name: "Apply solved widths"});
    assert.equal(await applyBtn.isDisabled(), false);
    await applyBtn.click();
    assert.equal(await topRow.locator('input[aria-label="Width Top Layer"]').inputValue(), solvedPlaceholder, "Apply solved widths populates Width input");
    assert.equal(await topRow.locator('td[data-state="stale"]').count(), 0, "Applied width stays fresh without re-solving");
    assert.equal(await dialog.getByRole("button", {name: "Apply solved widths"}).isDisabled(), true, "Apply button disables once widths are locked");

    // 4. Switch to Diff 90 Ω profile, enable 2D Field Solver (Fast), verify Zodd/Zeven, Zcommon, Kb/Kf.
    await dialog.getByRole("listbox", {name: "Impedance profiles"}).getByRole("option", {name: /Diff 90 Ω/}).click();
    await dialog.locator('[role="radiogroup"][aria-label="Impedance solver"]').getByRole("radio", {name: "2D field solver"}).click();
    await dialog.locator('[role="radiogroup"][aria-label="Field solver quality"]').getByRole("radio", {name: "Fast"}).click();
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      return top && top.textContent.includes("2D FD · fast") && !top.querySelector('td[data-state="stale"]');
    }, null, {timeout: 25000});

    const diffTop = impTable.locator("tbody tr").filter({hasText: "Top Layer (Top)"});
    const diffWidthBefore = Number(await diffTop.locator('input[aria-label="Width Top Layer"]').getAttribute("placeholder"));
    assert.ok(diffWidthBefore > 0, "Diff 90 Ω 2D auto width: " + diffWidthBefore);
    const diffDetail = await dialog.locator(".stk-imp-values").textContent();
    assert.match(diffDetail, /Zcommon/, "Diff detail shows Zcommon");
    assert.match(diffDetail, /Kb \/ Kf/, "Diff detail shows Kb / Kf");

    // 5. Missing reference plane handling: set Reference below = None (above is already none on Top).
    await dialog.getByLabel("Reference below Top Layer", {exact: true}).selectOption("none");
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      return top && top.querySelector('td[data-state="error"]') && top.textContent.includes("Choose a reference plane");
    }, null, {timeout: 10000});

    // Restore Reference below = Adjacent and wait for recovery.
    await dialog.getByLabel("Reference below Top Layer", {exact: true}).selectOption("auto");
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      return top && top.textContent.includes("2D FD · fast") && !top.querySelector('td[data-state="stale"]') && !top.querySelector('td[data-state="error"]');
    }, null, {timeout: 25000});

    // 6. Edit Dielectric 1 thickness on Stackup tab -> invalidates 2D cache & re-solves wider width on Impedance tab.
    await dialog.getByRole("tab", {name: "Stackup"}).click();
    const dielRow = dialog.locator('table[aria-label="Layer stack, top to bottom"] tbody tr').filter({hasText: "Dielectric 1"});
    await dielRow.locator("td").first().click();
    await dialog.locator(".stk-side .ui-section", {hasText: "Layer properties"}).locator(".ui-badge").filter({hasText: "Dielectric"}).waitFor();
    const thickInput = dialog.locator('.stk-side input[aria-label^="Selected thickness"]');
    await thickInput.fill("0.35");
    await thickInput.press("Tab");
    await dialog.getByRole("tab", {name: "Impedance"}).click();
    await page.waitForFunction((prevW) => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      if (!top || !top.textContent.includes("2D FD · fast") || top.querySelector('td[data-state="stale"]')) return false;
      const w = Number(top.querySelector('input[aria-label="Width Top Layer"]')?.getAttribute("placeholder"));
      return w > prevW + 0.05;
    }, diffWidthBefore, {timeout: 25000});

    // 7. Test Closed-form "Compare 2D" on SE 50 Ω: first verify cancelling via tab switch clears spinner/stale state.
    await dialog.getByRole("listbox", {name: "Impedance profiles"}).getByRole("option", {name: /SE 50 Ω/}).click();
    await dialog.locator('[role="radiogroup"][aria-label="Impedance solver"]').getByRole("radio", {name: "Closed-form"}).click();
    await dialog.getByRole("button", {name: "Compare 2D"}).click();
    await dialog.getByRole("tab", {name: "Stackup"}).click();
    await dialog.getByRole("tab", {name: "Impedance"}).click();
    assert.equal(await dialog.locator(".stk-solver-status .ui-spinner").count(), 0, "cancelling Compare 2D via tab switch leaves no stuck spinner");
    assert.equal(await impTable.locator('td[data-state="stale"]').count(), 0, "cancelling Compare 2D via tab switch leaves no stuck stale cells");
    assert.ok(!(await impTable.textContent()).includes("Comparing 2D…"), "cancelling Compare 2D leaves no stuck Comparing 2D text");

    // Now run Compare 2D to completion and verify inline comparison + detail panel.
    await dialog.getByRole("button", {name: "Compare 2D"}).click();
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      return top && /· 2D \d+\.\d Ω/.test(top.textContent);
    }, null, {timeout: 25000});
    assert.match(await dialog.locator(".stk-imp-values").textContent(), /2D field solver/, "Compare 2D populates detail panel");

    // Switch SE 50 Ω back to 2D Field Solver (Fast) and wait for fresh solve before committing with Save stackup.
    await dialog.locator('[role="radiogroup"][aria-label="Impedance solver"]').getByRole("radio", {name: "2D field solver"}).click();
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog.stk-dialog[open]");
      const rows = [...d.querySelectorAll('table[aria-label="Profile values per layer"] tbody tr')];
      const top = rows.find(r => r.textContent.includes("Top Layer (Top)"));
      return top && top.textContent.includes("2D FD · fast") && !top.querySelector('td[data-state="stale"]');
    }, null, {timeout: 25000});

    // 8. Commit with Save stackup and verify persisted profile, profileValues(), and Undo/Redo.
    await dialog.getByRole("button", {name: "Save stackup"}).click();
    await dialog.waitFor({state: "detached"});

    const committed = await page.evaluate(() => {
      const H = WaffleNavHost, doc = H.doc(), defs = H.defs();
      const se = doc.stackup.impedanceProfiles.find(p => p.id === "se50");
      const df = doc.stackup.impedanceProfiles.find(p => p.id === "diff90");
      const pvSe = WaffleStackup.profileValues(doc, "se50", "Top", defs);
      const pvDf = WaffleStackup.profileValues(doc, "diff90", "Top", defs);
      return {
        seSolver: se?.solver, seQuality: se?.solverQuality, seHasField: !!se?.layers?.Top?.field,
        pvSeSolver: pvSe?.solver, pvSeStale: pvSe?.stale, pvSeWidth: pvSe?.width,
        dfSolver: df?.solver, pvDfSolver: pvDf?.solver, pvDfStale: pvDf?.stale, pvDfWidth: pvDf?.width
      };
    });
    assert.equal(committed.seSolver, "field-solver");
    assert.equal(committed.seQuality, "fast");
    assert.equal(committed.seHasField, true);
    assert.equal(committed.pvSeSolver, "field-solver");
    assert.equal(committed.pvSeStale, false);
    assert.equal(committed.dfSolver, "field-solver");
    assert.equal(committed.pvDfSolver, "field-solver");
    assert.equal(committed.pvDfStale, false);
    assert.ok(committed.pvDfWidth > diffWidthBefore + 0.05, "committed 2D width reflects thicker dielectric");

    // Undo restores original closed-form profiles; Redo restores 2D field-solver profiles and valid cache.
    const undoRedo = await page.evaluate(() => {
      const H = WaffleNavHost, doc = H.doc(), defs = H.defs();
      H.historyGo(-1);
      const afterUndo = WaffleStackup.profileValues(doc, "se50", "Top", defs);
      const undoSolver = doc.stackup.impedanceProfiles.find(p => p.id === "se50")?.solver;
      H.historyGo(1);
      const afterRedo = WaffleStackup.profileValues(doc, "se50", "Top", defs);
      const redoSolver = doc.stackup.impedanceProfiles.find(p => p.id === "se50")?.solver;
      return {
        undoSolver, undoPvSolver: afterUndo?.solver,
        redoSolver, redoPvSolver: afterRedo?.solver, redoPvStale: afterRedo?.stale
      };
    });
    assert.equal(undoRedo.undoSolver, undefined, "Undo reverts solver to closed-form");
    assert.equal(undoRedo.undoPvSolver, "closed-form");
    assert.equal(undoRedo.redoSolver, "field-solver", "Redo restores 2D field-solver");
    assert.equal(undoRedo.redoPvSolver, "field-solver");
    assert.equal(undoRedo.redoPvStale, false, "Redo restores fresh 2D field cache");

    assert.deepEqual(errors, [], "zero page errors during 2D field solver workflow");
    console.log("PASS Layer Stack Manager 2D field solver: lazy load, worker solve, quality switch, Apply solved widths, diff pair details, missing ref plane, thickness edit invalidation, Compare 2D, Save stackup + Undo/Redo");
  } finally { await page.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, stackupFieldSolver, error => { console.error(error); process.exitCode = 1; });
module.exports = stackupFieldSolver;
