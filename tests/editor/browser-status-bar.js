"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// The bundled demo is clean under ERC. Supply two overlapping pin findings on the
// same component and a board finding on its footprint so both renderers use real markers.
function publishReviewMarkers(on) {
  const h = WaffleNavHost, [sheet, board] = ["schematic", "pcb"].map(kind => h.project().documents.find(doc => doc.kind === kind));
  const symbol = sheet.items.find(item => item.kind === "part" && item.ref === "U1");
  const footprint = board.items.find(item => item.kind === "part" && item.ref === symbol.ref);
  const bounds = WaffleNavCommon.itemBox(sheet, h.defs(), symbol);
  const pin = [bounds[2] + .7, bounds[3] + 1.4];
  const findings = ["Error", "Warning"].map((severity, index) => ({
    class:severity, check:"unconnected", text:"Pin " + (index + 1) + " needs review",
    documentId:sheet.id, objectId:symbol.id, point:[pin[0],pin[1] + index * .06],
  }));
  const violation = {type:"clearance", warning:true, title:"Footprint pad", id:footprint.id, at:[footprint.x,footprint.y]};
  const slot = "browser-marker-fixture";
  WaffleChecks.publish(sheet.id, slot, on ? findings : [], row => WaffleERCFindings.fromERC(row));
  WaffleChecks.publish(board.id, slot, on ? [violation] : [], row => WaffleDRCFindings.fromDRC(row, board));
  h.invalidate();
  return {pin, sheet:sheet.id, board:board.id};
}

async function markerInk(page, doc, point) {
  return page.evaluate(async ({doc,point}) => {
    const h = WaffleNavHost;
    if (h.currentId() !== doc) await h.selectDocument(doc);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const canvas = h.canvas(), ctx = canvas.getContext("2d"), view = h.view();
    const at = point || WaffleChecksCross.projected(h,h.doc()).find(badge => badge.label === "U1")?.at;
    if (!at) return null;
    const badge = !point && WaffleProblemMarks.badgeAt(at,view.scale(),h.doc().kind);
    const center = badge ? [badge.x,badge.y] : at;
    const [x,y] = view.worldToScreen(center).map(value => Math.round(value * devicePixelRatio));
    const half = Math.ceil(13 * devicePixelRatio);
    return {center, samples:Array.from(ctx.getImageData(x-half,y-half,2*half,2*half).data)};
  },{doc,point});
}

async function checkRenderedMarkers(page) {
  await page.evaluate(() => WaffleNavHost.act("drc-clear"));
  const fixture = await page.evaluate(publishReviewMarkers,false);
  const clean = await markerInk(page,fixture.sheet,fixture.pin);
  await page.evaluate(publishReviewMarkers,true);
  const marked = await markerInk(page,fixture.sheet,fixture.pin);
  const projected = await markerInk(page,fixture.board);
  assert.ok(projected, "findings from the schematic project onto the matching footprint");
  await page.evaluate(publishReviewMarkers,false);
  const cleared = await markerInk(page,fixture.board,projected.center);
  assert.notDeepEqual(marked.samples,clean.samples,"overlapping ERC findings paint onto the sheet");
  assert.notDeepEqual(projected.samples,cleared.samples,"the stacked schematic badge paints in the board's overlay");
}

// A job of a command without a surface of its own (K.statusJob): it and its Cancel are inside the bar at every width,
// also with two concurrent long-label jobs.
async function jobInTheBar(page) {
  const was = page.viewportSize();
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), H = await WaffleLazy.need("WaffleJobHost");
    globalThis.barJob = H.task(({show}) => { show({done:3,total:12}); return new Promise(() => {}); });
    barJob.done.catch(() => {});
    K.statusJob(barJob, () => "Repouring polygon pours");
  });
  const cancel = page.locator(".statusbar > .ui-foot-job").getByRole("button",{name:"Cancel"});
  await cancel.waitFor();
  for (const width of [1440,1001,1000,740,390]) {
    await page.setViewportSize({width,height:was.height});
    const [bar,button] = [await page.locator("body > .statusbar").boundingBox(),await cancel.boundingBox()];
    assert.ok(button.x >= bar.x && button.x + button.width <= bar.x + bar.width && button.y >= bar.y && button.y + button.height <= bar.y + bar.height,
      "Cancel is inside the bar at " + width + " px: " + JSON.stringify({bar,button}));
  }
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), H = await WaffleLazy.need("WaffleJobHost");
    globalThis.barJob2 = H.task(({show}) => { show({done:5,total:90}); return new Promise(() => {}); });
    barJob2.done.catch(() => {});
    K.statusJob(barJob2, () => "Counting tracks with a long long long long name 2");
  });
  const cancels = page.locator(".statusbar > .ui-foot-job").getByRole("button",{name:"Cancel"});
  await cancels.nth(1).waitFor();
  for (const width of [1440,1280,1024,1001,1000,740,390]) {
    await page.setViewportSize({width,height:was.height});
    const bar = await page.locator("body > .statusbar").boundingBox();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, "two status-bar jobs do not widen the page at " + width + " px (overflow " + overflow + ")");
    for (let i = 0; i < 2; i++) {
      const button = await cancels.nth(i).boundingBox();
      assert.ok(button.x >= bar.x && button.x + button.width <= bar.x + bar.width && button.y >= bar.y && button.y + button.height <= bar.y + bar.height,
        "Cancel " + i + " is inside the bar at " + width + " px: " + JSON.stringify({bar,button}));
    }
  }
  await page.setViewportSize(was);
  await cancels.nth(1).click();
  await cancels.nth(0).click();
  assert.equal(await page.locator(".statusbar :is(.ui-foot-job,.ui-spinner)").count(),0,"nothing is left of a cancelled job");
}

async function snapGrid(page) {
  const state = () => page.evaluate(() => WaffleNavHost.doc().grid);
  const open = async (kind, custom = false) => {
    await page.evaluate(custom => WaffleNavHost.executeKey(custom ? "grid-custom" : "grid-picker"), custom);
    const dialog = page.getByRole("dialog", {name:kind + " snap grid",exact:true});
    await dialog.waitFor();
    return dialog;
  };
  const apply = async dialog => {
    await dialog.getByRole("button", {name:"Apply"}).click();
    await dialog.waitFor({state:"hidden"});
  };
  const choose = async value => {
    const dialog = await open("PCB");
    await dialog.getByLabel("Grid spacing", {exact:true}).selectOption(String(value));
    await apply(dialog);
    assert.equal(await state(),value);
  };
  const customBoardGrid = async text => {
    const dialog = await open("PCB",true);
    await dialog.getByLabel("Custom grid spacing (mil)").fill(text);
    await apply(dialog);
  };
  const reject = async (dialog, text) => {
    await dialog.getByLabel(/Custom grid spacing/).fill(text);
    await dialog.getByRole("button", {name:"Apply"}).click();
    await page.waitForFunction(() => {
      const current = document.querySelector("dialog.keys-grid[open]");
      return current?.querySelector('input[aria-invalid="true"]') || current?.querySelector(".ui-prop-error").textContent;
    });
    await dialog.getByRole("button", {name:"Cancel"}).click();
  };
  const legacy = value => page.evaluate(value => {
    const host = WaffleNavHost;
    host.edit(() => {host.doc().grid = value;},"Load old spacing");
  },value);
  const original = await page.evaluate(async () => {
    const host = WaffleNavHost, [sheet,board] = host.project().documents;
    await host.selectDocument(board.id);
    if (host.units() !== "mm") host.act("toggle-units");
    return {geometry:JSON.stringify(board.items),sheet:sheet.grid};
  });

  await choose(.01);
  await choose(.025);
  await page.evaluate(() => WaffleNavHost.act("undo"));
  assert.equal(await state(),.01);
  await choose(2.5);
  const view = page.locator('.menubar [data-menu="view"]');
  await view.locator(":scope > summary").click();
  await view.getByRole("menuitem", {name:"Grids",exact:true}).press("ArrowRight");
  await view.getByRole("menuitem", {name:"Next snap spacing",exact:true}).click();
  assert.equal(await state(),.01);

  await page.evaluate(() => WaffleNavCommon.openPalette("search"));
  const palette = page.locator("dialog#palette");
  await palette.getByRole("combobox").fill("Snap Grid 0.025mm");
  await palette.getByRole("listbox").getByText("Preferences: Snap grid: 0.025 mm",{exact:true}).click();
  await palette.waitFor({state:"hidden"});
  assert.equal(await state(),.025);

  for (const value of [.00025,.0100000000005]) {
    await legacy(value);
    const dialog = await open("PCB");
    assert.equal(await dialog.getByLabel("Grid spacing", {exact:true}).inputValue(),String(value));
    await apply(dialog);
    assert.equal(await state(),value);
  }
  await page.evaluate(() => WaffleNavHost.act("toggle-units"));
  await apply(await open("PCB",true));
  assert.equal(await state(),.0100000000005,"Applying the displayed conversion keeps the stored spacing.");
  await customBoardGrid("2.5");
  assert.equal(await state(),.0635);
  await customBoardGrid("1 µm");
  assert.equal(await state(),.001);
  await reject(await open("PCB",true),"0.5 µm");
  assert.equal(await state(),.001);

  await page.evaluate(() => {
    WaffleNavHost.act("toggle-units");
    WaffleNavHost.select([]);
  });
  const settings = page.locator("#inspector summary").filter({hasText:/^Document settings$/});
  if (!await settings.evaluate(node => node.parentElement.open)) await settings.click();
  const spacing = page.locator("#inspector").getByLabel("Grid (mm)", {exact:true});
  await spacing.fill("0.01mm");
  await spacing.press("Enter");
  await page.waitForFunction(() => WaffleNavHost.doc().grid === .01);

  const after = await page.evaluate(async () => {
    const host = WaffleNavHost, [sheet,board] = host.project().documents;
    await host.selectDocument(sheet.id);
    return {geometry:JSON.stringify(board.items),sheet:sheet.grid};
  });
  assert.deepEqual(after,original);
  await reject(await open("Schematic",true),"0.01mm");
  assert.equal(await state(),original.sheet);
}

async function statusBarCustomization(page) {
  const bar = page.locator("footer.statusbar");
  // 1. Right-click opens the Status bar context menu with toggleable items and Customise / Reset.
  await bar.click({button:"right", position:{x:120, y:12}});
  const menu = page.getByRole("menu", {name:"Status bar", exact:true});
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitemcheckbox", {name:"Coordinates", exact:true}).getAttribute("aria-checked"), "true");
  assert.equal(await menu.getByRole("menuitem", {name:"Reset status bar", exact:true}).isDisabled(), true);
  // Project items this project lacks are left out of the quick menu (Preferences lists every item).
  for (const [name, sel] of [["Git branch", ".hv-status"], ["Assembly variant", ".variant-switch"], ["Board revision", ".revision-chip"]]) {
    const present = await page.evaluate(sel => [...document.querySelectorAll("footer.statusbar " + sel)].some(n => !n.hidden), sel);
    assert.equal(await menu.getByRole("menuitemcheckbox", {name, exact:true}).count(), present ? 1 : 0, name + " is listed only when present");
  }
  // Hide Coordinates via context menu; #coords and its separator both hide.
  await menu.getByRole("menuitemcheckbox", {name:"Coordinates", exact:true}).click();
  await page.waitForFunction(() => getComputedStyle(document.getElementById("coords")).display === "none");
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".status-sep-coords")).display), "none");
  assert.deepEqual(await page.evaluate(() => WafflePrefs.get("workbench.statusBar")), {version:1, hidden:["coords"]});

  // 2. Open Preferences › Toolbars directly at the Status bar group from the context menu.
  await bar.click({button:"right", position:{x:120, y:12}});
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitemcheckbox", {name:"Coordinates", exact:true}).getAttribute("aria-checked"), "false");
  assert.equal(await menu.getByRole("menuitem", {name:"Reset status bar", exact:true}).isDisabled(), false);
  await menu.getByRole("menuitem", {name:"Customise status bar…", exact:true}).click();
  const statusGroup = page.locator(".prf-page .ui-settings-group", {has:page.locator(".ui-settings-group-title", {hasText:"Status bar"})});
  await statusGroup.waitFor();
  await page.waitForFunction(() => {
    const group = [...document.querySelectorAll(".prf-page .ui-settings-group")].find(g => g.querySelector(".ui-settings-group-title")?.textContent.startsWith("Status bar"));
    const box = group?.getBoundingClientRect(), view = group?.closest(".prf-page")?.getBoundingClientRect();
    return box && view && box.top >= view.top - 1 && box.top < view.bottom;
  });

  // 3. Toggle Coordinates back on and reorder Grid and units to first via Alt+ArrowUp and row menu.
  const coordsSwitch = page.locator('.prf-page [role="switch"][aria-label="Show Coordinates"]');
  await coordsSwitch.waitFor();
  assert.equal(await coordsSwitch.isChecked(), false);
  await coordsSwitch.focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => getComputedStyle(document.getElementById("coords")).display !== "none");
  await page.waitForFunction(() => document.activeElement?.matches('[role="switch"][aria-label="Show Coordinates"]'));
  await page.keyboard.press("Space");
  await page.waitForFunction(() => getComputedStyle(document.getElementById("coords")).display === "none");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => getComputedStyle(document.getElementById("coords")).display !== "none");
  const gridRow = page.locator(".prf-page .ui-row", {hasText:"Grid and units"});
  await gridRow.focus();
  await page.keyboard.press("Alt+ArrowUp");
  const leftOrder = await page.evaluate(() => {
    const ids = [...document.querySelectorAll("footer.statusbar > :is(#coords,#status-grid-menu)")].map(n => n.id);
    return {ids, stored:WafflePrefs.get("workbench.statusBar")?.order?.left};
  });
  assert.deepEqual(leftOrder.ids, ["status-grid-menu", "coords"], "reordering updates live DOM order");
  assert.deepEqual(leftOrder.stored.slice(0, 2), ["grid", "coords"]);

  // 4. Switch to Right side and hide Zoom and fit, then Reset restores default order and clears preference.
  await page.locator(".prf-page .ui-segment", {hasText:"Right"}).click();
  const zoomSwitch = page.locator('.prf-page [role="switch"][aria-label="Show Zoom and fit"]');
  await zoomSwitch.waitFor();
  await zoomSwitch.click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".view-palette")).display === "none");
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".status-sep-view")).display), "none");
  await statusGroup.getByRole("button", {name:"Reset", exact:true}).click();
  await page.waitForFunction(() => (WafflePrefs.get("workbench.statusBar") ?? null) === null);
  await page.waitForFunction(() => !!document.activeElement?.closest(".prf-page .ui-row"), null, {timeout:2000}); // Reset hands focus to the first row
  assert.equal(await page.locator('.prf-page [role="tablist"]').count(), 0, "both bars are groups on one page, with no tab strip");
  assert.deepEqual(await page.evaluate(() => ({
    coords:getComputedStyle(document.getElementById("coords")).display !== "none",
    zoom:getComputedStyle(document.querySelector(".view-palette")).display !== "none",
    order:[...document.querySelectorAll("footer.statusbar > :is(#coords,#status-grid-menu)")].map(n => n.id)
  })), {coords:true, zoom:true, order:["coords", "status-grid-menu"]});
  await page.keyboard.press("Escape");

  // 5. Shift+F10 on a focused status-bar item opens the same menu, and Escape returns to the item.
  await bar.locator("#status-problems").focus();
  await page.keyboard.press("Shift+F10");
  await menu.waitFor();
  const [menuBox, barBox] = [await menu.boundingBox(), await bar.boundingBox()];
  assert.ok(menuBox.y + menuBox.height <= barBox.y, "the keyboard menu opens above the bar, clear of the focused item");
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(() => document.activeElement.id), "status-problems");
  // Inside the bar's own open Grid menu the key stays with that menu.
  await bar.locator("#status-grid-menu > summary").click();
  const gridItem = page.locator("#status-grid-menu .menu-items [role=menuitemcheckbox], #status-grid-menu .menu-items button").first();
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(".work-menu > .menu-items")]
    .filter(menu => getComputedStyle(menu).color !== getComputedStyle(document.body).color).map(menu => menu.parentElement.id || menu.parentElement.dataset.menu)), [],
    "every menu has the normal ink, whatever bar it hangs from");
  await gridItem.focus();
  await page.keyboard.press("Shift+F10");
  // (Windows and Linux send this event with the key, a Mac does not)
  await gridItem.dispatchEvent("contextmenu", {bubbles:true, cancelable:true, composed:true});
  await page.waitForTimeout(150);
  assert.equal(await menu.count(), 0, "no Status Bar menu from inside the Grid menu");
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest("#status-grid-menu")), true, "focus stays in the Grid menu");
  await page.keyboard.press("Escape");

  // 6a. Below 1000 px the project items fold into ⋯ and no longer hold the view separator up.
  const size = page.viewportSize();
  await page.setViewportSize({width:900, height:size.height});
  await page.evaluate(() => WaffleStatusBar.setVisible("problems", false));
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".status-sep-view")).display), "none");
  await page.evaluate(() => WaffleStatusBar.reset());
  await page.setViewportSize(size);

  // 6. Separators bound fixed groups: none is left over beside an empty group.
  const seps = () => page.evaluate(() => [".status-sep-coords", ".status-sep-canvas"].map(s => getComputedStyle(document.querySelector(s)).display));
  await page.evaluate(() => { WaffleStatusBar.setVisible("tool", false); WaffleStatusBar.setVisible("status", false); });
  assert.deepEqual(await seps(), ["block", "none"], "no separator after Snap once the tool and message are hidden");
  await page.evaluate(() => { WaffleStatusBar.reset(); WaffleStatusBar.setVisible("grid", false); WaffleStatusBar.setVisible("snap", false); });
  assert.deepEqual(await seps(), ["none", "block"], "one separator between Coordinates and the tool");
  await page.evaluate(() => WaffleStatusBar.reset());

  // 7. Under a custom order the chips other modules add travel with the status message, also through Reset,
  // a moved message keeps the items after it beside it, and focus survives the bar changing.
  const left = () => page.evaluate(() => [...document.querySelector("footer.statusbar").children]
    .map(n => n.dataset.sbItem || (n.matches("[data-probe]") ? "probe" : n.matches(".status-right") ? "right" : null)).filter(Boolean));
  await page.evaluate(() => WaffleStatusBar.setOrder("left", ["status", "coords", "grid", "snap", "tool"]));
  await page.evaluate(() => {
    const bar = document.querySelector("footer.statusbar"), sync = document.createElement("button");
    sync.className = "status-sync status-action"; sync.dataset.probe = ""; sync.textContent = "Sync";
    bar.insertBefore(sync, bar.querySelector(".status-right"));
  });
  assert.deepEqual(await left(), ["status", "probe", "coords", "grid", "snap", "snap", "tool", "right"]);
  assert.ok(await page.evaluate(() => document.getElementById("coords").getBoundingClientRect().left - document.querySelector("[data-probe]").getBoundingClientRect().right < 24),
    "items after a moved status message sit beside it");
  const focusKept = await page.evaluate(async () => {
    const grid = document.querySelector("#status-grid-menu > summary"); grid.focus();
    const note = document.createElement("span"); note.className = "status-drc-hover"; note.textContent = "Probe";
    document.getElementById("status").before(note);
    await new Promise(resolve => setTimeout(resolve, 50));
    note.remove();
    return document.activeElement === grid;
  });
  assert.equal(focusKept, true, "the focused item keeps focus while the bar changes");
  // A chip first created beside the moved message (the DRC hover line, Unsaved…) goes back with it on Reset.
  await page.evaluate(() => { const chip = document.createElement("span"); chip.className = "status-drc-hover"; chip.dataset.chip = ""; chip.textContent = "Clearance"; document.getElementById("status").before(chip); });
  await page.evaluate(() => WaffleStatusBar.reset());
  assert.deepEqual(await left(), ["coords", "grid", "snap", "snap", "tool", "status", "probe", "right"]);
  assert.equal(await page.evaluate(() => document.getElementById("status").previousElementSibling?.matches("[data-chip]")), true,
    "a chip made beside the moved message returns with it");
  await page.evaluate(() => document.querySelector("[data-chip]").remove());
  await page.evaluate(() => document.querySelector(".status-sync[data-probe]").remove());
}

// A saved customisation shows from the first frame: hidden items never paint, and the items wait for their order.
async function statusBarReload(page) {
  await page.evaluate(() => { WaffleStatusBar.setVisible("coords", false); WaffleStatusBar.setOrder("left", ["coords", "snap", "grid", "tool", "status"]); });
  await page.addInitScript(() => {
    const frames = globalThis.__statusFrames = [];
    const tick = () => {
      const bar = document.querySelector("footer.statusbar"), grid = document.getElementById("status-grid-menu");
      if (bar && grid) frames.push({coords:!!document.getElementById("coords").getClientRects().length, gridShown:getComputedStyle(grid).visibility === "visible",
        ordered:!!(bar.querySelector(".status-snap").compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING)});
      if (frames.length < 120) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.reload();
  await page.waitForFunction(() => globalThis.WaffleStatusBar && __statusFrames.length > 20);
  const frames = await page.evaluate(() => __statusFrames);
  assert.ok(frames.length && frames.every(f => !f.coords), "a hidden item never paints after a reload");
  assert.ok(frames.every(f => f.ordered || !f.gridShown), "no frame shows the default order");
  assert.ok(frames.at(-1).ordered && frames.at(-1).gridShown);
  await page.evaluate(() => WaffleStatusBar.reset());
}

module.exports = async function statusBar(browser) {
  const page = await browser.newPage({viewport:{width:1280,height:840}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7000);
  try {
    await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => WaffleNavHost.doc().items.length);
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDRCView", "WaffleRevisionsUI", "WaffleMessages", "WaffleVariants"]);
      WaffleDRCView.setEnabled(false);
      WaffleChecks.clear();
    });
    const bar = page.locator("footer.statusbar"), problems = bar.locator("#status-problems");
    for (const [kind, theme] of [["pcb","light"], ["schematic","dark"]]) {
      await page.evaluate(async ([kind, theme]) => {
        WaffleTheme.set({preset:theme,followSystem:false,motion:"off"},{persist:false});
        const host = WaffleNavHost, doc = host.documentRefs().find(doc => doc.kind === kind);
        await host.selectDocument(doc.id);
      }, [kind, theme]);
      await page.mouse.move(10,300);
      const report = await bar.evaluate(node => {
        const active = [...node.querySelectorAll(".status-action")].filter(n => n.getClientRects().length);
        return {height:node.getBoundingClientRect().height, width:node.clientWidth, scroll:node.scrollWidth,
          styles:active.map(n => {
            const s = getComputedStyle(n);
            return [s.fontSize,s.borderTopWidth,s.backgroundColor,n.getAnimations().length];
          }),
          status:node.querySelector("#status").getAttribute("aria-live"),
          hasOldMenu:!!node.querySelector(".status-theme,.panels-menu")};
      });
      assert.equal(report.height, 24);
      assert.equal(report.width, report.scroll, "the row fits the editor width");
      assert.ok(report.styles.length >= 6, "the core controls are present alongside project status");
      assert.ok(report.styles.every(s => s.join() === ["11px","0px","rgba(0, 0, 0, 0)",0].join()));
      assert.equal(report.status, "polite");
      assert.equal(report.hasOldMenu, false);

      assert.equal(await bar.locator("#unit-toggle").isVisible(), false, "no separate units control");
      assert.equal(await bar.locator(".variant-switch").isVisible(), false);
      assert.equal(await bar.locator(".revision-chip").isVisible(), false);
      const canvas = await page.locator("#canvas").boundingBox(), coords = bar.locator("#coords");
      if (kind === "pcb") {
        await page.evaluate(() => {
          const host = WaffleNavHost;
          host.centerOn(globalThis.WaffleBoardShape?.fromUser(host.doc(), [20.7,10.2]) ?? [20.7,10.2]);
        });
        assert.equal(await coords.textContent(), "X 20.70 mm Y 10.20 mm");
        assert.equal(await bar.locator("#grid-value").textContent(), "Grid 0.25 mm");
        assert.match(await page.locator("#inspector").textContent(), /36 × 22 mm/);
        // Layer bar overflow fade updates when layer tabs clip horizontally and scrolls with the wheel.
        const layerOverflow = await page.evaluate(async () => {
          const tabs = document.getElementById("layer-tabs");
          if (!tabs || tabs.scrollWidth <= tabs.clientWidth) return {clipped:false};
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const initial = tabs.dataset.overflow || "";
          tabs.dispatchEvent(new WheelEvent("wheel", {deltaY:40, cancelable:true}));
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const scrolled = tabs.scrollLeft;
          const after = tabs.dataset.overflow || "";
          tabs.scrollLeft = 0;
          return {clipped:true, initial, scrolled, after};
        });
        if (layerOverflow.clipped) {
          assert.equal(layerOverflow.initial, "end", "clipped layer bar fades at the end edge");
          assert.ok(layerOverflow.scrolled > 0, "vertical wheel scrolls overflowing layer tabs horizontally");
          assert.ok(layerOverflow.after.includes("start"), "scrolled layer bar fades at the start edge");
        }
      }
      const position = () => coords.evaluate(node => ({
        text:node.textContent, numeric:getComputedStyle(node).fontVariantNumeric,
        axes:[...node.children].map(axis => {
          const label=axis.firstElementChild.getBoundingClientRect(), value=axis.lastElementChild.getBoundingClientRect(), rect=axis.getBoundingClientRect();
          return {left:rect.left,right:rect.right,start:value.left,width:value.width,gap:value.left-label.right,
            alignment:getComputedStyle(axis.lastElementChild).textAlign};
        })
      }));
      await page.mouse.move(canvas.x + 80, canvas.y + 100);
      const first = await position();
      await page.mouse.move(canvas.x + canvas.width - 80, canvas.y + canvas.height - 100);
      const second = await position();
      assert.notEqual(second.text, first.text);
      assert.deepEqual(second.axes, first.axes, "both coordinate values stay anchored as the pointer moves");
      assert.equal(second.numeric, "tabular-nums");
      assert.deepEqual(second.axes.map(axis => [axis.gap,axis.width,axis.alignment]), [[4,64,"start"],[4,64,"start"]]);
      assert.equal(second.axes[1].left-second.axes[0].right,12);

      const grid = bar.locator("#status-grid-menu > summary"), menu = bar.getByRole("menu",{name:"Grid",exact:true});
      const visibleGrid = menu.getByRole("menuitemcheckbox",{name:"Visible grid",exact:true});
      const gridState = () => bar.locator('#status-grid-menu [data-action="grid"]').getAttribute("aria-checked");
      const pressed = await gridState();
      await grid.hover();
      assert.notEqual(await grid.evaluate(n => getComputedStyle(n).backgroundColor), "rgba(0, 0, 0, 0)");
      await grid.click();
      assert.equal(await grid.getAttribute("aria-expanded"), "true");
      assert.ok((await menu.boundingBox()).y + (await menu.boundingBox()).height <= (await grid.boundingBox()).y);
      await visibleGrid.click();
      assert.notEqual(await gridState(), pressed);
      await grid.press("ArrowDown");
      assert.equal(await visibleGrid.evaluate(n => document.activeElement === n), true);
      await visibleGrid.press("Space");
      assert.equal(await gridState(), pressed);
      assert.equal(await grid.evaluate(n => document.activeElement === n), true);

      const units = menu.getByRole("menuitem",{name:"Switch to mil",exact:true});
      await grid.press("End");
      await units.press("Enter");
      assert.match(await bar.locator("#grid-value").textContent(), /^Grid [\d.]+ mil$/);
      await page.locator("#canvas").press("q");
      assert.match(await bar.locator("#grid-value").textContent(), /^Grid [\d.]+ mm$/);
      await grid.press("Enter");
      await page.keyboard.press("Escape");
      assert.equal(await grid.getAttribute("aria-expanded"),"false");
      assert.equal(await grid.evaluate(n => document.activeElement === n),true);

      const snap = bar.locator(".status-snap:visible");
      const dot = () => snap.locator(".status-snap-dot").evaluate(n => getComputedStyle(n).backgroundColor);
      if (kind === "pcb") {
        const oldSnap = await snap.getAttribute("aria-pressed"), oldDot = await dot();
        await snap.click();
        const objects = page.locator(".pcb-edit-snap-pop").getByRole("checkbox",{name:"Snap to objects",exact:true});
        await objects.press("Space");
        assert.notEqual(await snap.getAttribute("aria-pressed"), oldSnap);
        assert.notEqual(await dot(), oldDot);
        await objects.press("Space");
        assert.equal(await snap.getAttribute("aria-pressed"), oldSnap);
        await objects.press("Escape");
      } else {
        assert.equal(await snap.getAttribute("aria-pressed"), "true");
        await snap.press("Enter");
        const dialog = page.getByRole("dialog", {name:"Schematic snap grid",exact:true});
        await dialog.waitFor();
        await page.keyboard.press("Escape");
        await dialog.waitFor({state:"hidden"});
        // The sheet's snap switch drives the dot and tooltip; a refresh that changes nothing rewrites no attribute.
        const onDot = await dot(), setSnap = on => page.evaluate(on => {
          const h = WaffleNavHost, d = h.doc();
          h.edit(() => { if (on) delete d.snapGridOn; else d.snapGridOn = false; }, undefined, [{doc:d, items:[], fields:["snapGridOn"]}]);
        }, on);
        const pressed = value => page.waitForFunction(value => document.querySelector('.status-snap[data-scope="schematic"]').getAttribute("aria-pressed") === value, value);
        await setSnap(false);
        await pressed("false");
        assert.notEqual(await dot(), onDot);
        assert.equal(await snap.getAttribute("data-tooltip-label"), "Schematic snap grid is off. Change grid spacing.");
        await snap.evaluate(n => { const o = new MutationObserver(r => { o.count += r.length; }); o.count = 0; o.observe(n, {attributes:true, subtree:true}); n.writes = o; });
        await page.locator("#canvas").press("q");
        await page.waitForFunction(() => / mil$/.test(document.getElementById("grid-value").textContent));
        await page.locator("#canvas").press("q");
        await page.waitForFunction(() => / mm$/.test(document.getElementById("grid-value").textContent));
        assert.equal(await snap.evaluate(n => { n.writes.disconnect(); return n.writes.count; }), 0);
        await setSnap(true);
        await pressed("true");
        assert.equal(await snap.getAttribute("data-tooltip-label"), "Schematic points snap to the grid. Change grid spacing.");
      }
      const zoom = bar.locator("#zoom-value"), initial = await zoom.textContent();
      // The visible percentage is the zoom button's accessible name.
      assert.equal(await bar.getByRole("button",{name:initial,exact:true}).evaluate(n => n.id), "zoom-value");
      const zoomIn = bar.getByRole("button",{name:"Zoom in",exact:true}), zoomOut = bar.getByRole("button",{name:"Zoom out",exact:true});
      for (const control of [zoomIn,zoomOut]) {
        const {width,height,x,y} = await control.boundingBox();
        assert.deepEqual([width,height],[20,20]);
        assert.ok(Number.isInteger(x) && Number.isInteger(y), "zoom targets sit on whole pixels");
        assert.equal(await control.locator("svg").getAttribute("aria-hidden"), "true");
        // A 20 px face with the chrome control radius; its target is the bar's full 24 px height (WCAG 2.5.8).
        assert.deepEqual(await control.evaluate(n => {
          const r = n.getBoundingClientRect(), b = n.closest(".statusbar").getBoundingClientRect(), x = r.left + r.width / 2;
          return {radius:getComputedStyle(n).borderRadius, bar:b.height, top:document.elementFromPoint(x, b.top) === n, bottom:document.elementFromPoint(x, b.bottom - 1) === n,
            above:document.elementFromPoint(x, b.top - 1) === n};
        }), {radius:"6px", bar:24, top:true, bottom:true, above:false});
      }
      await zoomIn.click();
      await page.waitForFunction(old => document.getElementById("zoom-value").textContent !== old, initial);
      await zoomOut.press("Enter");
      await page.waitForFunction(old => document.getElementById("zoom-value").textContent === old, initial);
      await zoom.click();
      const zoomMenu = page.getByRole("menu",{name:"Zoom level",exact:true});
      await zoomMenu.waitFor();
      await page.waitForFunction(() => !document.querySelector(".nav-menu")?.getAnimations().length);
      const menuBox = await zoomMenu.boundingBox();
      assert.ok(menuBox.y + menuBox.height <= (await bar.boundingBox()).y, "the zoom preset menu clears the bar's top edge");
      await zoomMenu.getByRole("menuitemradio",{name:"100% (Actual size)",exact:true}).click();
      await page.waitForFunction(() => document.getElementById("zoom-value").textContent === "100%");
      await bar.getByRole("button",{name:"Fit design",exact:true}).press("Enter");
      const variant = bar.getByRole("combobox",{name:"Active assembly variant",exact:true}), revision = bar.getByRole("button",{name:/Open board revisions/});
      const variantId = await page.evaluate(() => {
        const h = WaffleNavHost;
        let id;
        h.edit(() => {
          id = WaffleVariants.create(h.project(), {name:"Bench"}).id;
          WaffleRevisions.start(h.project(), {letter:"A"});
        });
        return id;
      });
      await variant.waitFor();
      assert.ok((await variant.boundingBox()).width <= 112);
      assert.equal(await variant.locator("option:checked").textContent(), "Base design");
      await variant.selectOption(variantId);
      assert.equal(await variant.locator("option:checked").textContent(), "Bench");
      await revision.waitFor();
      assert.equal(await revision.textContent(), "Rev A · Draft");
      // Every visible text run in the status bar shares one optical horizontal line (within 0.25 px).
      const alignment = await bar.evaluate(node => {
        const mids = [];
        for (const el of node.querySelectorAll("*")) {
          if (el.closest(".menu-items") || el.classList.contains("visually-hidden")) continue;
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          for (const child of el.childNodes) {
            if (child.nodeType !== 3 || !child.textContent.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(child);
            const tr = range.getBoundingClientRect();
            if (tr.width && tr.height) mids.push({text:child.textContent.trim(), mid:(tr.top + tr.bottom) / 2});
          }
        }
        return {mids, spread:Math.max(...mids.map(m => m.mid)) - Math.min(...mids.map(m => m.mid))};
      });
      assert.ok(alignment.mids.length >= 9, "measured status bar text runs");
      assert.ok(alignment.spread <= 0.25, "all status bar text runs share one baseline " + JSON.stringify(alignment));
      await page.evaluate(() => {
        const h = WaffleNavHost;
        h.edit(() => {
          WaffleVariants.remove(h.project(),h.project().activeVariant);
          delete h.project().revision;
        });
      });
      await variant.waitFor({state:"hidden"});
      await revision.waitFor({state:"hidden"});
    }

    const narrowVariant = await page.evaluate(() => {
      const host = WaffleNavHost;
      let id;
      host.edit(() => {
        id = WaffleVariants.create(host.project(), {name:"Bench production variant"}).id;
        WaffleRevisions.start(host.project(), {letter:"A"});
      });
      return id;
    });
    const variantControl = bar.getByRole("combobox",{name:"Active assembly variant",exact:true});
    const revisionControl = bar.getByRole("button",{name:/Open board revisions/});
    await variantControl.waitFor();
    await revisionControl.waitFor();
    await page.evaluate(() => WaffleNavHost.markUnsaved());
    const unsaved = bar.locator("#unsaved");
    for (const width of [1000,800,621,620,390,320]) {
      await page.setViewportSize({width,height:840});
      assert.ok(await unsaved.isVisible(),"the unsaved indicator stays visible at " + width + "px");
      assert.deepEqual(await bar.evaluate(node => ({
        row:node.clientHeight, overflow:node.scrollWidth - node.clientWidth,
      })),{row:24,overflow:0},"the status bar keeps all primary controls within one row at " + width + "px");
    }
    const compactZoom = bar.getByRole("button",{name:"Zoom in",exact:true});
    const previousZoom = await bar.locator("#zoom-value").textContent();
    await compactZoom.click();
    await page.waitForFunction(value => document.getElementById("zoom-value").textContent !== value, previousZoom);
    const more = bar.getByRole("button",{name:"More status controls",exact:true});
    await variantControl.waitFor({state:"hidden"});
    await revisionControl.waitFor({state:"hidden"});
    await more.press("ArrowDown");
    const overflow = page.getByRole("menu",{name:"More status controls",exact:true});
    await overflow.waitFor();
    const topItems = await overflow.locator(":scope > button, :scope > .nav-sub > button").allTextContents();
    assert.ok(topItems.every(label => label.trim()),"every project command in the menu has a visible label");
    assert.ok(!topItems.includes("Save unsaved changes"),"the save indicator stays in the bar");
    assert.ok((await overflow.boundingBox()).y + (await overflow.boundingBox()).height <= (await more.boundingBox()).y,
      "the status menu opens above the bar");
    await overflow.getByRole("menuitem",{name:/Assembly variant/}).press("ArrowRight");
    await page.getByRole("menuitemradio",{name:"Bench production variant",exact:true}).press("Enter");
    await page.waitForFunction(id => WaffleNavHost.project().activeVariant === id, narrowVariant);
    await more.click();
    await overflow.getByRole("menuitem",{name:/Rev A · Draft/}).click();
    const revisions = page.getByRole("dialog",{name:"Board revisions",exact:true});
    await revisions.waitFor();
    await page.keyboard.press("Escape");
    await revisions.waitFor({state:"hidden"});
    await page.setViewportSize({width:1280,height:840});
    await more.waitFor({state:"hidden"});
    await variantControl.waitFor();
    await revisionControl.waitFor();
    await page.evaluate(id => {
      const host = WaffleNavHost;
      host.edit(() => {
        WaffleVariants.remove(host.project(),id);
        delete host.project().revision;
      });
    }, narrowVariant);

    await snapGrid(page);
    await page.evaluate(() => WaffleChecks.clear());
    await page.waitForFunction(() => document.getElementById("status-problems").dataset.state === "hint");
    assert.equal(await problems.textContent(), "0 problems · 2 documents to check", "what nobody has checked is not good");
    await problems.press("Enter");
    const messages = page.getByRole("region",{name:"Messages",exact:true}), activeTab = messages.getByRole("tab",{name:"Problems",exact:true});
    await activeTab.waitFor();
    assert.equal(await activeTab.getAttribute("aria-selected"), "true");
    await page.evaluate(async () => {
      WaffleMessages.close();
      const h = WaffleNavHost, board = h.documentRefs().find(doc => doc.kind === "pcb");
      await h.selectDocument(board.id);
      const track = h.doc().items.find(item => item.kind === "track" && item.net);
      if (!track) throw Error("The demo board has no routed track for the overlap check");
      h.edit(() => h.doc().items.push({...Waffle.clone(track), id:Waffle.id(), net:"QA_SHORT_PROBE"}));
      await WaffleDRCView.run({});
    });
    await page.waitForFunction(() => document.getElementById("status-problems").dataset.state === "bad");
    assert.match(await problems.textContent(), /^[1-9][0-9]* problems?( · .+ to check)?$/);
    // The count toggles Problems (as in VS Code): the check run may have opened it already, so start closed.
    await page.evaluate(() => WaffleMessages.close());
    await problems.click();
    assert.equal(await activeTab.getAttribute("aria-selected"), "true");
    assert.equal(parseInt(await problems.textContent(),10), await page.evaluate(() => WaffleMessages.problems().length));
    await problems.click();
    await page.waitForFunction(() => !WaffleMessages.isOpen());
    await statusBarCustomization(page);
    await jobInTheBar(page);
    await checkRenderedMarkers(page);
    await statusBarReload(page);
    assert.deepEqual(errors, []);
    console.log("PASS spaced units and fixed coordinates, Grid and 20px zoom controls, status bar customisation, conditional project status, and live Problems states");
  } finally { await page.close(); }
};

module.exports.publishReviewMarkers = publishReviewMarkers;

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error); process.exitCode = 1;});
}
