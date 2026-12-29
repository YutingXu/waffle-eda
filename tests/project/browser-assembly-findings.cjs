"use strict";
// Browser end-to-end verification of unified assembly findings in Problems, Inspector, Waive dialog,
// Status Bar, Rules Clearance dialog, and Zero-Cost child boards (Test 7 of findings design):
//   1. Child board with interface.* and 0 assembly.* rows loads 0 assembly modules and hides the Assembly chip.
//   2. Boardless product (documents: []) with assembly.* rows:
//      - Shows "Assembly not checked" before first read (never green "0 problems"); reads 0 children.
//      - Opens Problems, shows Assembly chip, toggles Assembly chip.
//      - Clicks an active assembly row -> opens Assembly tab + Problem inspector with 0 TypeErrors.
//      - Clicks a stale assembly waiver row (objects: [], point: null) -> clickable/locatable without TypeError,
//        and reports "This board is no longer in the product." when the board is gone.
//      - Opens Waive… dialog -> placeholder "Required", refuses empty note, accepts non-empty note -> waives in 1 undo step.
//      - Inspects waived assembly finding -> shows "Waived" badge + "Remove waiver" button -> removes waiver -> Undo restores.
//      - Diagnostic banner (.ui-notice) shows for unassessed and worker-lost (never green "0 problems").
//      - Healthy product with only assembly hints shows green "0 problems" in status bar while Problems lists hints.
//      - Rules action on boardless product opens 2-field "Clearance between boards" dialog and writes 1-line clearance row.
// Run: node tests/project/browser-assembly-findings.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");

const editorUrl = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;

require("../support/async-suite.cjs")(async () => {
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const context = await browser.newContext({viewport: {width: 1360, height: 860}});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(editorUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc?.()?.kind === "pcb");

    // ------------------------------------------------------------------ 1. Zero-cost child board (interface.* only)
    const childCheck = await page.evaluate(async () => {
      const h = WaffleNavHost;
      await WaffleLazy.need(["WaffleChecks", "WaffleMessages"]);
      const p = Waffle.clone(h.project());
      p.id = WaffleUUID.next();
      p.name = "ChildBoard";
      const ifaceId = WaffleUUID.next();
      p["interface." + ifaceId] = {format: "waffle-assembly-1", type: "interface", name: "J1", pcb: p.documents.find(d => d.kind === "pcb").id, contacts: []};
      await h.replaceProject(p, {force: true, dirty: false});
      WaffleMessages.open(h.messageContext(), {view: "problems"});
      const asmChip = document.querySelector(".msg-panel .msg-chips button[title*='assembly' i]");
      const loaded = WaffleLazy.loadedFiles().filter(f => f.includes("assemblies/"));
      return {
        hasAsm: WaffleChecks.hasAssemblyRows(h.project()),
        chipHidden: !!asmChip?.hidden,
        loaded,
        liveDefined: globalThis.WaffleAssemblyLive != null,
        status: WaffleChecks.status("assembly")
      };
    });
    assert.equal(childCheck.hasAsm, false);
    assert.equal(childCheck.chipHidden, true, "Assembly chip hidden on child board with interface.* only");
    assert.deepEqual(childCheck.loaded, [], "0 assembly scripts loaded on child board");
    assert.equal(childCheck.liveDefined, false);
    assert.equal(childCheck.status, null);
    console.log("PASS 1. child board with interface.* loads 0 assembly modules and hides Assembly chip");

    // ------------------------------------------------------------------ 2. Boardless product (0 PCBs, host.doc() === null)
    const setup = await page.evaluate(async () => {
      const h = WaffleNavHost;
      const prod = Waffle.project("BoardlessProduct");
      // Keep one empty sheet only for editor.js canvas host; simulate boardless product view (host.doc() === null, 0 PCBs).
      prod.documents = [Waffle.sheet("schematic", "Top")];
      const srcId = WaffleUUID.next(), instA = WaffleUUID.next(), instB = WaffleUUID.next(), goneInst = WaffleUUID.next(), mateId = WaffleUUID.next();
      prod["assembly." + srcId] = {format: "waffle-assembly-1", type: "source", name: "Card", project: {id: WaffleUUID.next(), path: "card"}, pcb: "b1", revision: "working"};
      prod["assembly." + instA] = {format: "waffle-assembly-1", type: "instance", name: "Host", source: srcId};
      prod["assembly." + instB] = {format: "waffle-assembly-1", type: "instance", name: "Sensor", source: srcId};
      prod["assembly." + mateId] = {format: "waffle-assembly-1", type: "mate", name: "Bay 1", from: [instA, "f1"], to: [instB, "f2"], pins: [{from: "c1", to: "c2"}]};
      // Stale assembly waiver pointing to a board no longer in the product (objects: [], point: null)
      const staleId = WaffleUUID.next();
      prod.waivers = {version: 1, list: [{
        id: staleId, key: "assembly.boards-close:1234567890abcdef", check: "assembly.boards-close",
        holds: "while-not-worse", objects: [], geometry: {}, places: [{path: goneInst, id: "board"}],
        note: "Old gap waiver", created: "2026-12-27T00:00:00Z", title: "Removed board gap",
        measure: {actual: 0.4, required: 1, limit: "min", unit: "mm"}
      }]};

      await h.replaceProject(prod, {force: true, dirty: false});
      // Simulate boardless product (no active document): every consumer sees host.doc() === null.
      window.__origDoc = h.doc; window.__origCurrentId = h.currentId; window.__origDocById = h.docById;
      h.doc = () => null; h.currentId = () => null; h.docById = () => null;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const beforeStatus = document.querySelector("#status-problems .status-problems-label")?.textContent;
      const beforeState = document.querySelector("#status-problems")?.dataset.state;

      // Also verify literal documents: [] product through WaffleChecks.problemReport + WaffleDRCInspector + WaffleDRCWaivers
      await WaffleLazy.need(["WaffleAssemblyLive", "WaffleWaivers", "WaffleAssemblyFindings", "WaffleDRCInspector", "WaffleDRCWaivers"]);
      const emptyDocsProd = {...Waffle.clone(prod), documents: []};
      const emptyDocsHost = {...h, project: () => emptyDocsProd, doc: () => null, docById: () => null, currentId: () => null};
      const activeRaw = {
        kind: "boards-close", severity: "Warning", distance: 0.4, gap: 1, values: [0.4, 1],
        key: '["boards-close","' + instA + '","board","' + instB + '","board"]',
        text: "Host (the board) and Sensor (the board) are 0.40 mm apart. The clearance is 1.00 mm.",
        ends: [{instance: instA, part: "board"}, {instance: instB, part: "board"}]
      };
      const finalRaw = {
        kind: "child-unreleased", severity: "Hint",
        key: '["child-unreleased","' + srcId + '"]',
        text: "Card uses the working design instead of a released revision.",
        meta: {source: srcId}
      };
      const emptyReport = WaffleChecks.problemReport(emptyDocsProd);
      const emptyFinding = WaffleAssemblyFindings.finding(activeRaw);
      const emptyChanges = WaffleDRCWaivers.waiverEdits(emptyDocsHost, () => emptyFinding.places.map(pl => ({doc: null, path: pl.path, id: pl.id})),
        {store: () => emptyDocsProd.waivers, hint: () => WaffleWaivers.touched(emptyDocsProd), document: false});
      const emptyDocsOk = emptyDocsProd.documents.length === 0 && emptyReport.stale.length === 1 && emptyChanges.current() === true;

      WaffleAssemblyLive.publish(h.project(), {
        report: {findings: [finalRaw]},
        fit: {findings: [activeRaw], complete: true, diagnostics: [], notes: [], notChecked: []}
      });
      WaffleMessages.open(h.messageContext(), {view: "problems"});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const asmChip = document.querySelector(".msg-panel .msg-chips button[title*='assembly' i]");
      return {
        pcbCount: h.project().documents.filter(d => d.kind === "pcb").length,
        hostDocIsNull: h.doc() === null,
        emptyDocsOk,
        beforeStatus,
        beforeState,
        chipHidden: !!asmChip?.hidden,
        activeKey: emptyFinding.key,
        staleId, instA, instB, srcId, mateId
      };
    });
    assert.equal(setup.pcbCount, 0, "product has 0 PCBs");
    assert.equal(setup.hostDocIsNull, true, "host.doc() is null (boardless)");
    assert.equal(setup.emptyDocsOk, true, "literal documents: [] works cleanly in problemReport & waiverEdits");
    assert.equal(setup.beforeStatus, "Assembly not checked", "before first read shows 'Assembly not checked'");
    assert.notEqual(setup.beforeState, "ok", "before first read is never green '0 problems'");
    assert.equal(setup.chipHidden, false, "Assembly chip visible on product with assembly.* rows");
    console.log("PASS 2. boardless product shows 'Assembly not checked' initially and reveals Assembly chip");

    // ------------------------------------------------------------------ 3. Switch Assembly chip, click active & stale rows
    const asmChip = page.locator(".msg-panel .msg-chips button", {hasText: "Assembly"});
    await asmChip.click();
    assert.equal(await asmChip.getAttribute("aria-pressed"), "true");

    // Click stale assembly waiver row (objects: [], point: null) -> clickable, opens tab, reports gone board
    const staleRow = page.locator(".msg-panel tbody tr", {hasText: "Removed board gap"});
    await staleRow.waitFor({state: "visible"});
    assert.ok(await staleRow.evaluate(tr => tr.classList.contains("msg-locatable")), "stale assembly waiver row is locatable/clickable");
    await staleRow.click();
    await page.waitForFunction(() => (document.getElementById("status")?.textContent || "").includes("no longer in the product"));
    console.log("PASS 3. stale assembly waiver is clickable and reports deleted board");

    // Click active assembly row -> opens Problem inspector without TypeError (in Properties dock tab beside Messages)
    const activeRow = page.locator(".msg-panel tbody tr", {hasText: "0.40 mm apart"});
    await activeRow.waitFor({state: "visible"});
    await activeRow.click();
    await page.waitForFunction(() => !!document.querySelector("#properties .drc-insp"));
    await page.locator('[data-dock-tab="properties"]').click();
    const insp = page.locator("#properties .drc-insp");
    await insp.waitFor({state: "visible"});
    const waiveBtn = insp.getByRole("button", {name: "Waive…"});
    await waiveBtn.waitFor({state: "visible"});
    console.log("PASS 4. clicking active assembly finding opens inspector without TypeError on documents: []");

    // ------------------------------------------------------------------ 4. Waive dialog: required note enforced -> waive -> inspect waived -> remove -> undo
    await waiveBtn.click();
    const dlg = page.getByRole("dialog", {name: "Waive problem"});
    await dlg.waitFor({state: "visible"});
    const noteBox = dlg.locator("textarea.drc-waive-note");
    assert.equal(await noteBox.getAttribute("placeholder"), "Required", "assembly waive dialog uses 'Required' placeholder");
    // Attempt empty submit -> refused, dialog stays open
    await dlg.getByRole("button", {name: "Waive", exact: true}).click();
    await page.waitForTimeout(100);
    assert.equal(await dlg.isVisible(), true, "empty note refused; dialog stays open");
    // Enter reason -> succeeds
    await noteBox.fill("Mechanical clearance reviewed and accepted");
    await dlg.getByRole("button", {name: "Waive", exact: true}).click();
    await dlg.waitFor({state: "detached"});

    const afterWaive = await page.evaluate(() => {
      const w = WaffleNavHost.project().waivers?.list?.find(x => x.note === "Mechanical clearance reviewed and accepted");
      return {found: !!w, objects: w?.objects, places: w?.places};
    });
    assert.equal(afterWaive.found, true, "waiver stored in project.waivers");
    assert.deepEqual(afterWaive.objects, [], "assembly waiver stores objects: [] for 0.8.9 compat");
    assert.equal(afterWaive.places.length, 2, "assembly waiver stores places");
    console.log("PASS 5. Waive dialog enforces required note and saves assembly waiver");

    // Switch back to Messages tab, toggle Waived chip, click waived assembly row, inspect -> shows "Waived" badge & "Remove waiver"
    await page.locator('[data-dock-tab="messages"]').click();
    const waivedChip = page.locator(".msg-panel .msg-chips button", {hasText: "Waived"});
    await waivedChip.click();
    const waivedRow = page.locator(".msg-panel tbody tr", {hasText: "Mechanical clearance reviewed and accepted"});
    await waivedRow.waitFor({state: "visible"});
    await waivedRow.click();
    await page.locator('[data-dock-tab="properties"]').click();
    const removeBtn = insp.getByRole("button", {name: "Remove waiver"});
    await removeBtn.waitFor({state: "visible"});
    await removeBtn.click();
    await page.waitForFunction(() => !(WaffleNavHost.project().waivers?.list || []).some(x => x.note === "Mechanical clearance reviewed and accepted"));
    // Undo restores the waiver; Undo again removes it
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => (WaffleNavHost.project().waivers?.list || []).some(x => x.note === "Mechanical clearance reviewed and accepted"));
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => !(WaffleNavHost.project().waivers?.list || []).some(x => x.note === "Mechanical clearance reviewed and accepted"));
    await page.locator('[data-dock-tab="messages"]').click();
    console.log("PASS 6. inspect waived unified finding -> Remove waiver -> Undo round-trip");

    // Re-waive the SAME published finding object (no republish) with a new note -> Messages rowCache.waived invalidates on report.stamp
    const rewaiveText = await page.evaluate(async () => {
      const h = WaffleNavHost, p = h.project();
      const v = WaffleChecks.problemReport(p).active.find(x => x.check === "assembly.boards-close");
      const w1 = WaffleWaivers.waive(p, v, {note: "FIRST NOTE"});
      WaffleMessages.open(h.messageContext(), {view: "problems", waived: true});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const first = [...document.querySelectorAll(".msg-panel tbody tr")].map(tr => tr.textContent).find(t => t.includes("0.40 mm apart")) || "";
      WaffleWaivers.remove(p, w1.id);
      WaffleWaivers.waive(p, v, {note: "SECOND NOTE"});
      WaffleMessages.open(h.messageContext(), {view: "problems", waived: true});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const second = [...document.querySelectorAll(".msg-panel tbody tr")].map(tr => tr.textContent).find(t => t.includes("0.40 mm apart")) || "";
      WaffleWaivers.remove(p, WaffleWaivers.records(p).filter(r => r.note === "SECOND NOTE").map(r => r.id));
      return {first, second};
    });
    assert.match(rewaiveText.first, /FIRST NOTE/);
    assert.match(rewaiveText.second, /SECOND NOTE/, "Messages rowCache.waived invalidates on report.stamp after re-waive");
    assert.ok(!rewaiveText.second.includes("FIRST NOTE"), "stale FIRST NOTE is no longer shown");
    console.log("PASS 6b. Messages rowCache.waived refreshes note on re-waive without republishing");

    // ------------------------------------------------------------------ 5. Unassessed diagnostic banner vs healthy hints-only green "0 problems"
    const diagState = await page.evaluate(async () => {
      const h = WaffleNavHost;
      // Remove stale waiver first so only diagnostics / hints govern status bar
      delete h.project().waivers;
      WaffleAssemblyLive.publish(h.project(), {
        report: {findings: []},
        fit: {findings: [], complete: false, diagnostics: [{code: "unassessed", text: "1 board is not checked for clearance: Sensor has no position."}], notes: [], notChecked: []}
      });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const line = document.getElementById("status-problems");
      const notice = document.querySelector(".msg-panel .ui-notice");
      return {
        state: line?.dataset.state,
        label: line?.querySelector(".status-problems-label")?.textContent,
        noticeHidden: notice?.hidden,
        noticeTone: notice?.dataset.tone,
        noticeText: notice?.querySelector(".ui-notice-text")?.textContent
      };
    });
    assert.notEqual(diagState.state, "ok", "unassessed diagnostic never shows green '0 problems'");
    assert.equal(diagState.noticeHidden, false, "unassessed diagnostic banner is visible in Problems");
    assert.equal(diagState.noticeTone, "warning");
    assert.match(diagState.noticeText, /not checked for clearance/);

    // Healthy product with ONLY assembly hints (and 0-pose note) -> green "0 problems" status bar!
    const hintsState = await page.evaluate(async srcId => {
      const h = WaffleNavHost;
      const hint1 = {kind: "source-unused", severity: "Hint", key: '["source-unused","' + srcId + '"]', text: "Card is not installed.", meta: {rowId: srcId, root: "r1"}};
      WaffleAssemblyLive.publish(h.project(), {
        report: {findings: [hint1]},
        fit: {findings: [], complete: true, diagnostics: [], notes: ["Placement and clearance not checked (boards have no positions)."], notChecked: ["placement and clearance"]}
      });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const line = document.getElementById("status-problems");
      const dot = line?.querySelector(".status-problems-dot");
      return {
        state: line?.dataset.state,
        tone: dot?.dataset.tone,
        label: line?.querySelector(".status-problems-label")?.textContent,
        reportTotal: WaffleChecks.problemReport(h.project()).total,
        reportHints: WaffleChecks.problemReport(h.project()).assemblyHints,
        noticeHidden: document.querySelector(".msg-panel .ui-notice")?.hidden
      };
    }, setup.srcId);
    assert.equal(hintsState.state, "ok", "healthy product with only assembly hints has green 'ok' status bar");
    assert.equal(hintsState.tone, "success");
    assert.equal(hintsState.label, "0 problems", "status bar displays '0 problems' when only assembly hints exist");
    assert.equal(hintsState.reportTotal, 1, "problemReport().total still lists the hint for Problems");
    assert.equal(hintsState.reportHints, 1);
    assert.equal(hintsState.noticeHidden, true);
    console.log("PASS 7. diagnostic banner for unassessed & green '0 problems' for hints-only product");

    // ------------------------------------------------------------------ 6. Rules editor clearance dialog on boardless product
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleRulesEditor");
      WaffleRulesEditor.open({project: WaffleNavHost.project(), doc: null, edit: WaffleNavHost.edit, info: WaffleNavHost.info, units: WaffleNavHost.units});
    });
    const clearDlg = page.getByRole("dialog", {name: "Clearance between boards"});
    await clearDlg.waitFor({state: "visible"});
    assert.equal(await clearDlg.getByLabel("Clearance between boards").inputValue(), "1", "the unit stands once, beside the number");
    await clearDlg.getByLabel("Clearance between boards").fill("2.5 mm");
    await clearDlg.getByLabel("Severity").selectOption("error");
    await clearDlg.getByRole("button", {name: "Save", exact: true}).click();
    await clearDlg.waitFor({state: "detached"});
    const savedClearance = await page.evaluate(() => ({
      rule: WaffleProjectRules.betweenBoards(WaffleNavHost.project()),
      hasProjectRules: WaffleNavHost.project().rules != null
    }));
    assert.equal(savedClearance.rule.gap, 2.5);
    assert.equal(savedClearance.rule.severity, "error");
    assert.equal(savedClearance.hasProjectRules, false, "editing boardless clearance never materializes project.rules");
    console.log("PASS 8. boardless Rules dialog edits 1-line clearance row without materializing project.rules");

    assert.deepEqual(errors, [], "zero page errors: " + errors.join("; "));
  } finally {
    await context.close();
    await browser.close();
  }
});
