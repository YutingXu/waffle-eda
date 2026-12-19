"use strict";
// Window › Panels, the way a user reaches every panel now that the right-edge icon rail is gone:
// open the Window menu, hover Panels, choose the panel. The item opens a closed panel, brings one
// behind a tab to the front, or closes the one in front (Projects, Properties and Components too).

const ITEM = target => '#sub-window-panels [data-dock-target="' + target + '"]';

async function openPanelsMenu(page, {touch = false} = {}) {
  const press = node => touch ? node.tap() : node.click();
  const menu = page.locator('.menubar details[data-menu="window"]');
  if (!await menu.evaluate(node => node.open)) await press(menu.locator(":scope > summary"));
  const sub = menu.locator("#sub-window-panels");
  await press(sub.locator(":scope > .submenu-trigger"));
  await sub.locator(":scope > .menu-items").waitFor();
  return sub;
}

// Choose a panel's Window › Panels item: a dock id ("library", "nets", "properties") or a data-action.
// {touch:true} taps instead of clicking, for touch profiles.
async function windowPanel(page, target, options = {}) {
  const sub = await openPanelsMenu(page, options);
  const item = sub.locator('[data-dock-target="' + target + '"], [data-action="' + target + '"]').first();
  await (options.touch ? item.tap() : item.click());
  await page.locator('.menubar details[data-menu="window"][open]').waitFor({state:"detached"}).catch(() => {});
}

// Whether the Panels item for this dock id shows its check (dock.js syncs it whenever the menu opens).
async function panelChecked(page, target) {
  await openPanelsMenu(page);
  const on = await page.locator(ITEM(target)).getAttribute("aria-checked");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  return on === "true";
}

// Bring a panel to the front without toggling it closed: its tab when one shows, else the menu.
async function showPanel(page, target, options = {}) {
  const how = await page.evaluate(id => {
    const panel = document.querySelector('[data-dock-panel="' + id + '"]');
    if (panel?.getClientRects().length && !panel.classList.contains("dock-inactive")) return "shown";
    const tab = document.querySelector('.dock-tabs:not([hidden]) [data-dock-tab="' + id + '"]');
    return tab?.getClientRects().length ? "tab" : "menu";
  }, target);
  const tab = page.locator('.dock-tabs:not([hidden]) [data-dock-tab="' + target + '"]');
  if (how === "tab") await (options.touch ? tab.tap() : tab.click());
  else if (how === "menu") await windowPanel(page, target, options);
}

// Close a docked panel with its tab's ×, as a user does. The × shows on hover, and on touch on the selected tab;
// while hidden it takes no pointer (controls.css), so hover the tab first, or on touch select it first. A tight tab
// (data-tight) shows its × only when selected, on hover, and never on touch, where its panel closes from Window › Panels.
async function closeTab(page, target, {touch = false} = {}) {
  const tab = page.locator('[data-dock-tab="' + target + '"]'), close = page.locator('[data-dock-close="' + target + '"]');
  const tight = await tab.evaluate(t => t.parentElement.hasAttribute("data-tight"));
  if (!touch) {
    if (tight && await tab.getAttribute("aria-selected") !== "true") await tab.click();
    await tab.hover(); await close.click(); return;
  }
  if (await tab.getAttribute("aria-selected") !== "true") await tab.tap();
  await (tight ? windowPanel(page, target, {touch}) : close.tap());
}

module.exports = {ITEM, openPanelsMenu, windowPanel, panelChecked, showPanel, closeTab};
