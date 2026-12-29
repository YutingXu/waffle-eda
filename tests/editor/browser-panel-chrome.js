"use strict";

// Panel chrome the user reported (2026-11-23):
//  - every dock panel header's trailing buttons, and their icons, sit on the title row's centre line;
//  - scrolling never changes layout width: no native scrollbar takes space or paints a track (overlay
//    thumbs, shell/ui/overlay-scroll.js), checked with Chrome's classic scrollbars turned on;
//  - Properties shows only properties: an imported design's report lives in Reports › Import report and the
//    project's ⋯ menu, not in a Properties section;
//  - a dock panel's list never scrolls sideways: its rows fit its width (issue 528);
//  - what a command opens late (its code, or its own steps after that) does not take the keyboard from where it has gone since.
// Run standalone.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP = path.join(__dirname, "../../app");

async function boot(browser, viewport = {width:1400, height:900}, prepare = null) {
  const page = await browser.newPage({viewport, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await prepare?.(page);
  await page.goto(pathToFileURL(path.join(APP, "index.html")).href);
  const demo = page.locator("dialog.sp-dialog[open]").getByRole("button", {name:"Try the demo", exact:true});
  await demo.click();
  await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
  await page.waitForFunction(() => !!globalThis.WaffleDock?.current?.() && !!globalThis.WaffleNavHost);
  return {page, errors};
}

// Each dock panel header: its title row's centre (the heading, or the first tab when a dock tab names
// the panel), and every button on that row with its icon.
function headerGeometry() {
  const out = [];
  for (const p of document.querySelectorAll("[data-dock-panel]")) {
    if (!p.getClientRects().length || p.hidden || p.classList.contains("dock-inactive")) continue;
    const shown = n => n?.getClientRects().length && n.getBoundingClientRect().height > 0;
    const measure = (b, centre) => {
      const r = b.getBoundingClientRect(), c = r.top + r.height / 2;
      const ir = b.querySelector(":scope > svg")?.getBoundingClientRect();
      out.push({panel:p.dataset.dockPanel, button:b.getAttribute("aria-label") || b.textContent.trim(),
        off:+(c - centre).toFixed(2), iconOff:ir ? +(ir.top + ir.height / 2 - centre).toFixed(2) : 0});
    };
    const tab = p.closest(".dock-group")?.querySelector(".dock-tab-wrap.is-active");
    const tabLabel = tab?.querySelector("[data-dock-tab]");
    const tabClose = tab?.querySelector("[data-dock-close]");
    if (shown(tabLabel) && shown(tabClose)) {
      const label = tabLabel.getBoundingClientRect();
      measure(tabClose, label.top + label.height / 2);
    }
    const head = p.querySelector(":scope > header, :scope > .pane-heading, :scope > .msg-head, :scope > .script-bar");
    if (!head?.getClientRects().length) continue;
    const title = [...head.querySelectorAll("h2, [role=tab]")].find(shown);
    if (!title) continue;
    const tr = title.getBoundingClientRect(), centre = tr.top + tr.height / 2;
    for (const b of head.querySelectorAll("button")) {
      if (!shown(b) || b.matches("[role=tab]") || title.contains(b)) continue;
      const r = b.getBoundingClientRect(), c = r.top + r.height / 2;
      if (r.top >= tr.bottom) continue; // a wrapped second row (the compact Messages header)
      measure(b, centre);
    }
  }
  return out;
}

// Each open dock panel's lists that scroll sideways (with fit: whether there are none).
function sideways(fit) {
  const out = [], shown = n => n.getClientRects().length > 0;
  for (const p of document.querySelectorAll("[data-dock-panel]")) {
    if (!shown(p) || p.hidden || p.classList.contains("dock-inactive")) continue;
    const name = n => p.dataset.dockPanel + " " + n.localName + "." + [...n.classList].join(".");
    for (const n of p.querySelectorAll(".ui-dock-list, .ui-list, [role=list], [role=listbox], [role=tree]")) {
      if (shown(n) && n.scrollWidth > n.clientWidth + .5) out.push(name(n) + ": list " + n.scrollWidth + " px in " + n.clientWidth + " px");
    }
  }
  return fit ? !out.length : out;
}

// What each open dock panel draws itself where the library has a part (docs/ui-library.md, Panels): a view switch that is not
// the standard strip, or a disclosure with the browser's own triangle.
function handmade() {
  const out = [], shown = n => n.getClientRects().length > 0;
  for (const p of document.querySelectorAll("[data-dock-panel]")) {
    if (!shown(p) || p.hidden || p.classList.contains("dock-inactive")) continue;
    const say = (n, what) => out.push(p.dataset.dockPanel + " " + n.localName + "." + n.className + ": " + what);
    for (const n of p.querySelectorAll("[role=tablist]")) if (shown(n) && (!n.matches(".ui-tabs[data-strip]") || n.offsetHeight < 32 || n.querySelector("[data-size]"))) say(n, "not the standard strip");
    for (const n of p.querySelectorAll("summary")) if (getComputedStyle(n).display === "list-item" && getComputedStyle(n).listStyleType !== "none" && !n.matches(".ui-disclosure-marker")) say(n, "the browser's triangle");
  }
  return out;
}

async function headers(browser) {
  const {page, errors} = await boot(browser);
  try {
    const actions = await page.evaluate(() => [...document.querySelectorAll("#sub-window-panels [data-action]")].map(n => n.dataset.action));
    const seen = new Map(), wide = new Set(), own = new Set();
    for (const action of actions) {
      await page.evaluate(a => WaffleNavHost.act(a), action);
      // The editor runs a lazy action after its modules load, so wait for the panel the action opens, not only its code.
      await page.waitForFunction(a => {
        if (!WaffleLazy.has(WaffleLazy.forAction(a, WaffleNavHost.doc().kind) || [])) return false;
        const id = WaffleDock.KNOWN.find(k => k.action === a)?.id;
        const panel = id && document.querySelector('[data-dock-panel="' + id + '"]');
        return !id || !!panel?.getClientRects().length && !panel.classList.contains("dock-inactive");
      }, action);
      for (const g of await page.evaluate(headerGeometry)) seen.set(g.panel + " · " + g.button, g);
      // History has no dock target to wait for above: wait for its rows (the rail that overflowed by 4 px, issue 528).
      if (action === "history-panel") await page.locator(".hist-rail > .hist-row").first().waitFor();
      for (const line of await page.evaluate(handmade)) own.add(line);
      // A panel may lay its rows out a frame after it shows: wait for its lists to fit, then record any that never do.
      if (!await page.waitForFunction(sideways, true, {timeout:1500}).then(() => true, () => false))
        for (const line of await page.evaluate(sideways, false)) wide.add(line);
    }
    assert.deepEqual([...wide], [], "no dock list scrolls sideways");
    assert.deepEqual([...own], [], "a panel's views and disclosures are the library's");
    const panels = new Set([...seen.values()].map(g => g.panel));
    assert.ok(panels.size >= 8 && panels.has("messages"), "header buttons measured on " + [...panels].join(", "));
    const off = [...seen.entries()].filter(([, g]) => Math.abs(g.off) > .5 || Math.abs(g.iconOff) > .5).map(([k, g]) => k + " " + g.off + "/" + g.iconOff);
    assert.deepEqual(off, [], "every header button and its icon sit on the title row's centre (±0.5 px)");
    assert.deepEqual(errors, [], "no page errors");
  } finally { await page.close(); }
}

async function closeControls(browser) {
  const {page, errors} = await boot(browser);
  try {
    await page.evaluate(async () => {
      await WaffleNavHost.act("comments-panel");
      WaffleDock.moveTo("comments", {area:"right", mode:"tab", group:0});
    });
    const comments = page.locator('[data-dock-panel="comments"]');
    const close = page.getByRole("button", {name:"Close Comments", exact:true});
    await comments.waitFor();
    await page.locator('[data-dock-tab="comments"]').hover(); // the tab's × shows on hover (2026-12-01)
    await page.locator('[data-dock-close="comments"]').waitFor();
    assert.equal(await close.count(), 1, "tabbed Comments has one Close control");
    assert.equal(await close.getAttribute("data-dock-close"), "comments");
    assert.equal(await comments.getByRole("heading", {name:"Comments"}).isVisible(), false, "the tab names Comments: its header title is hidden (2026-12-01)");
    await close.click();
    await comments.waitFor({state:"hidden"});

    await page.evaluate(async () => {
      await WaffleNavHost.act("comments-panel");
      WaffleDock.moveTo("comments", {area:"right", mode:"end"});
    });
    await comments.waitFor();
    // Alone in its group it is still a tab (2026-12-01): the tab's × is its one Close control.
    await page.locator('[data-dock-tab="comments"]').hover(); // the tab's × shows on hover (2026-12-01)
    await page.locator('[data-dock-close="comments"]').waitFor();
    assert.equal(await close.count(), 1, "Comments alone in a group has one Close control");
    assert.equal(await close.getAttribute("data-dock-close"), "comments", "and it is the tab's ×");
    await close.click();
    await comments.waitFor({state:"hidden"});
    assert.deepEqual(errors, [], "no page errors");
  } finally { await page.close(); }
}

// One tab strip for every group (2026-12-01): a panel alone in its group still has a normal-width tab with its
// × and the ⋯ at the strip's end, and is dragged by its tab (Projects' and Components' title text is a collapse
// button, so a header was no handle). A floating window's strip is its only title bar. An older version's
// Default layout with Components in a half-height group of its own starts with Components beside Properties.
// Every strip has one face, and no panel's header repeats its tab; the strip shows no counts (2026-12-01).
async function loneTabs(browser) {
  const stacked = {v:1, name:"Default", custom:true, areas:{left:[{panels:["projects"], auto:true}], right:[{panels:["properties"]}, {panels:["components"]}], bottom:[]}};
  const page = await browser.newPage({viewport:{width:1400, height:900}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.addInitScript(layout => {
    if (sessionStorage.getItem("lone-tabs")) return;
    sessionStorage.setItem("lone-tabs", "1");
    localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"workbench.layout":layout}}));
  }, stacked);
  try {
    await page.goto(pathToFileURL(path.join(APP, "index.html")).href);
    await page.locator("dialog.sp-dialog[open]").getByRole("button", {name:"Try the demo", exact:true}).click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.waitForFunction(() => !!globalThis.WaffleDock?.current?.());
    const right = await page.evaluate(() => WaffleDock.current().areas.right.map(g => g.panels.slice(0, 2).join("+")));
    assert.deepEqual(right, ["properties+components"], "an old Default's Components group rejoins Properties as a tab");
    // Components alone in a group of its own, and Projects alone on the left.
    await page.evaluate(() => WaffleDock.moveTo("components", {area:"right", mode:"after", group:0}));
    const strips = await page.evaluate(() => [...document.querySelectorAll(".dock-group:not(.dock-empty)")].map(g => {
      const strip = g.querySelector(":scope > .dock-tabs"), r = strip.getBoundingClientRect(), wraps = [...strip.querySelectorAll(".dock-tab-wrap")];
      const panel = g.querySelector(":scope > .dock-body > [data-dock-panel]:not(.dock-inactive)"), head = panel.querySelector(":scope > .pane-heading");
      return {group:g.dataset.dockGroup, panel:panel.dataset.dockPanel, shown:!strip.hidden && r.height > 0, height:Math.round(r.height),
        tabs:wraps.length, close:!!wraps[0]?.querySelector("[data-dock-close]")?.getClientRects().length,
        more:!!strip.querySelector(".dock-tab-more")?.getClientRects().length,
        tabWidth:Math.round(wraps[0]?.getBoundingClientRect().width || 0), stripWidth:Math.round(r.width),
        repeated:!!head && head.checkVisibility() && head.children.length === 1};
    }));
    for (const s of strips) {
      assert.ok(s.shown && s.height === 32 && s.close && s.more, s.panel + " alone in " + s.group + " has its tab strip, its × and ⋯: " + JSON.stringify(s));
      assert.ok(s.tabWidth < s.stripWidth / 2, s.panel + "'s lone tab keeps its own width, not the strip's: " + JSON.stringify(s));
      assert.equal(s.repeated, false, s.panel + ": no heading repeats its tab");
    }
    assert.deepEqual(strips.map(s => s.panel).sort(), ["components", "projects", "properties"]);
    // The lone Components drags by its tab, to a floating window.
    const tab = await page.locator('[data-dock-tab="components"]').boundingBox();
    await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
    await page.mouse.down();
    await page.mouse.move(tab.x - 200, tab.y + 120, {steps:5});
    await page.mouse.move(650, 420, {steps:5});
    assert.ok(await page.evaluate(() => document.body.classList.contains("dock-dragging")), "a lone Components drags by its tab");
    await page.mouse.up();
    await page.waitForFunction(() => WaffleDock.panels().find(p => p.id === "components")?.where === "float");
    // A floating window: one title row, its tab strip, with the tab, Dock and ⋯; its empty space moves the window.
    await page.evaluate(async () => {await WaffleNavHost.act("calculators"); WaffleDock.moveTo("calculators", {area:"float", rect:{x:400, y:150, w:420, h:480}});});
    const win = page.locator(".dock-float:not([hidden])").filter({has:page.locator('[data-dock-panel="calculators"]')});
    await win.locator(".calc-pick").waitFor();
    const rows = await win.evaluate(w => {
      const top = w.getBoundingClientRect().top, visible = n => n.checkVisibility() && n.getBoundingClientRect().height > 0;
      const bars = [...w.querySelectorAll(".dock-tabs, header, .pane-heading, .calc-head, .dock-float-bar")].filter(visible);
      const strip = w.querySelector(".dock-tabs");
      return {bars:bars.map(b => b.className), stripTop:Math.round(strip.getBoundingClientRect().top - top),
        controls:[...strip.querySelectorAll("button")].filter(visible).map(b => b.getAttribute("aria-label") || b.textContent.trim()),
        label:strip.getAttribute("aria-label"), tabIndex:strip.tabIndex};
    });
    assert.equal(rows.bars.length, 1, "a floating window has one title row: " + JSON.stringify(rows.bars));
    assert.ok(rows.stripTop <= 1, "its tab strip is at the window's top");
    assert.deepEqual(rows.controls, ["Calculators", "Close Calculators", "Dock Calculators back to its side bar", "More panels, floating window 2"], "tab, ×, Dock, ⋯");
    assert.ok(rows.tabIndex === 0 && /arrows move, Alt\+arrows resize/.test(rows.label), "the strip moves and resizes the window from the keyboard");
    const strip = await win.locator(".dock-tabs").boundingBox(), before = await win.boundingBox();
    await page.mouse.move(strip.x + strip.width / 2, strip.y + strip.height / 2);
    await page.mouse.down();
    await page.mouse.move(strip.x + strip.width / 2 + 60, strip.y + strip.height / 2 + 40, {steps:4});
    await page.mouse.up();
    const after = await win.boundingBox();
    assert.deepEqual([Math.round(after.x - before.x), Math.round(after.y - before.y)], [60, 40], "the strip's empty space moves the window");
    await win.locator(".dock-tabs").focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(Math.round((await win.boundingBox()).x - after.x), -10, "arrows move the focused window");
    // A main window made smaller presses the float in; made larger, it lets it grow back. Whatever the user does in
    // between starts from what is drawn and changes only its own side.
    const box = async () => {
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const {x, y, width, height} = await win.boundingBox();
      return [x, y, width, height].map(Math.round);
    };
    const whole = page.viewportSize(), corner = async by => {
      const [x, y, width, height] = await box();
      await page.mouse.move(x + width - 3, y + height - 3);
      await page.mouse.down();
      await page.mouse.move(x + width - 3 + by, y + height - 3, {steps:5});
      await page.mouse.up();
    };
    for (const [name, change, side, by] of [
      ["ArrowLeft", () => page.keyboard.press("ArrowLeft"), 0, -10], ["ArrowUp", () => page.keyboard.press("ArrowUp"), 1, -10],
      ["Alt+ArrowLeft", () => page.keyboard.press("Alt+ArrowLeft"), 2, -10], ["Alt+ArrowUp", () => page.keyboard.press("Alt+ArrowUp"), 3, -10],
      ["a drag of the corner", () => corner(-100), 2, -100],
    ]) {
      await page.evaluate(() => WaffleDock.moveTo("calculators", {area:"float", rect:{x:240, y:160, w:900, h:700}}));
      const own = await box();
      await page.setViewportSize({width:770, height:500});
      if (side < 2) await page.evaluate(() => WaffleDock.moveTo("calculators", {area:"float", rect:{x:600, y:400, w:420, h:300}}));
      const placed = side < 2 ? [600, 400, 420, 300] : own, pressed = await box();
      assert.ok(pressed[0] >= 0 && pressed[1] >= 0 && pressed[0] + pressed[2] <= 770 && pressed[1] + pressed[3] <= 500, "a float stays inside a smaller window: " + pressed);
      await win.locator(".dock-tabs").focus();
      await change();
      assert.equal((await box())[side], pressed[side] + by, name + " starts from what is drawn");
      await page.setViewportSize(whole);
      const expected = placed.slice(); expected[side] = pressed[side] + by;
      assert.deepEqual(await box(), expected, name + " leaves the float's other sides to grow back");
    }
    await win.locator(".dock-tabs").focus();
    await win.getByRole("button", {name:"Dock Calculators back to its side bar"}).click();
    await page.waitForFunction(() => WaffleDock.panels().find(p => p.id === "calculators")?.where === "right");

    // One strip face for every group (2026-12-01), whatever it holds, on every side and floating.
    for (const a of ["navigator-panel", "nets-panel", "clipboard-panel", "comments-panel", "history-panel"]) await page.evaluate(a => WaffleNavHost.act(a), a);
    await page.waitForFunction(() => ["navigator", "nets", "clipboard", "comments", "history"].every(id => WaffleDock.panels().find(p => p.id === id)?.open));
    await page.evaluate(() => {WaffleDock.moveTo("nets", {area:"bottom", mode:"end"}); WaffleDock.moveTo("navigator", {area:"left", mode:"end"});});
    const faces = await page.evaluate(() => [...document.querySelectorAll(".dock-tabs")].filter(s => s.checkVisibility()).map(s => {
      const css = getComputedStyle(s), tab = s.querySelector(".dock-tab[aria-selected=true]"), t = tab && getComputedStyle(tab);
      return [s.closest(".dock-group").dataset.dockGroup, Math.round(s.getBoundingClientRect().height) + "|" + css.backgroundColor + "|" + css.backgroundImage + "|" + css.boxShadow + "|" + t?.color + "|" + t?.paddingInlineStart];
    }));
    assert.ok(faces.length >= 5 && new Set(faces.map(f => f[1])).size === 1, "every dock strip has one face: " + JSON.stringify(faces));
    // No docked panel shows a header title that repeats its tab.
    for (const id of ["components", "clipboard", "comments", "history", "navigator", "nets"]) {
      await page.evaluate(id => WaffleDock.reveal(id), id);
      const repeat = await page.evaluate(id => {
        const p = document.querySelector('[data-dock-panel="' + id + '"]'), name = WaffleDock.panels().find(x => x.id === id).title;
        return [...p.querySelectorAll(":scope > :is(header,.pane-heading) :is(h2,h3,[role=heading])")].filter(h => h.checkVisibility()).map(h => h.textContent.trim()).filter(t => t.includes(name));
      }, id);
      assert.deepEqual(repeat, [], id + ": no header row repeats the panel's name");
    }
    // The strip shows no counts (the user's decision, 2026-12-01): a tab is its panel's name alone.
    const counts = await page.evaluate(() => [...document.querySelectorAll(".dock-tabs .ui-count, .dock-tabs [aria-description]")].length);
    assert.equal(counts, 0, "no count in any dock strip");
    assert.equal(await page.getByRole("tab", {name:"Components", exact:true}).count(), 1, "a tab's name is its panel's name");
    // A panel's own views stay tabs in a row under the dock strip (tab in tab): the row starts with the tabs, and no title
    // repeats the panel's name there.
    for (const [action, id, labels] of [["history-panel", "history", ["Undo", "Timeline", "Git"]], ["signals-panel", "signals", ["Signals", "Naming"]]]) {
      await page.evaluate(async ([a, id]) => {if (!WaffleDock.panels().find(p => p.id === id)?.open) await WaffleNavHost.act(a);}, [action, id]);
      await page.waitForFunction(id => WaffleDock.panels().find(p => p.id === id)?.open, id);
      await page.evaluate(id => WaffleDock.reveal(id), id);
      const row = await page.evaluate(id => {
        const p = document.querySelector('[data-dock-panel="' + id + '"]'), visible = n => n.checkVisibility() && n.getBoundingClientRect().height > 1;
        const tabs = p.querySelector(".ui-tabs[role=tablist]"), r = tabs?.closest("[data-dock-panel] > *");
        const first = r && [...(r === tabs ? [tabs] : r.children)].find(visible);
        return {starts:!!tabs && first === tabs && Math.round(tabs.getBoundingClientRect().left - p.getBoundingClientRect().left) <= 12,
          labels:tabs ? [...tabs.querySelectorAll("[role=tab]")].map(b => b.textContent.trim()) : [],
          title:[...p.querySelectorAll("h2,h3")].filter(visible).map(h => h.textContent.trim()).filter(t => t === WaffleDock.panels().find(x => x.id === id).title)};
      }, id);
      assert.deepEqual(row, {starts:true, labels, title:[]}, id + ": its views are tabs at the start of their row, with no repeated title");
    }
    const left = await page.evaluate(() => [...document.querySelectorAll('[data-dock-panel="components"] > .pane-heading > *')].filter(n => n.checkVisibility()).map(n => n.textContent.trim()));
    assert.deepEqual(left, ["Place component"], "Components keeps Place component as its toolbar row, and no collapse control");
    assert.deepEqual(errors, [], "no page errors");
  } finally { await page.close(); }
}

// The default right group at 1400×900 with Properties, Components, Clipboard and History (2026-12-01): tabs shrink no
// further than about eight characters, so three stay readable and the fourth waits behind "» 1".
async function defaultStrip(browser) {
  const {page, errors} = await boot(browser);
  try {
    for (const a of ["clipboard-panel", "history-panel"]) await page.evaluate(a => WaffleNavHost.act(a), a);
    await page.waitForFunction(() => ["clipboard", "history"].every(id => WaffleDock.panels().find(p => p.id === id)?.open));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const st = await page.evaluate(() => {
      const s = document.querySelector('[data-dock-panel="history"]').closest(".dock-group").querySelector(".dock-tabs");
      const shown = [...s.querySelectorAll(".dock-tab-wrap")].filter(w => w.getClientRects().length);
      const least = parseFloat(getComputedStyle(s.querySelector(".dock-tab")).getPropertyValue("--dock-tab-min"));
      const over = s.querySelector(".dock-tab-hidden-button");
      return {least:Math.round(least), shown:shown.map(w => w.dataset.tabFor), widths:shown.map(w => Math.round(w.getBoundingClientRect().width)),
        overflow:over.hidden ? 0 : +over.querySelector(".ui-overflow-n").textContent,
        readable:shown.every(w => {const n = w.querySelector(".dock-tab-label"); return n.scrollWidth <= n.clientWidth + .5 || w.getBoundingClientRect().width >= least - .5;})};
    });
    assert.ok(st.least >= 72 && st.least <= 88, "the minimum is about eight characters of the tab's font: " + st.least);
    assert.equal(st.shown.length, 3, "three tabs stay readable: " + JSON.stringify(st));
    assert.equal(st.overflow, 1, "the fourth waits behind » 1");
    assert.ok(st.shown.includes("history") && st.readable, "the selected tab shows, and no tab is cut below the minimum: " + JSON.stringify(st));
    assert.deepEqual(errors, [], "no page errors");
  } finally { await page.close(); }
}

// Every scroll container: no width taken by a scrollbar.
function gutters() {
  const out = [];
  for (const n of document.querySelectorAll("*")) {
    if (!n.getClientRects().length || n.classList.contains("ui-scroll-thumb")) continue;
    const s = getComputedStyle(n);
    if (!/auto|scroll/.test(s.overflowY + s.overflowX)) continue;
    const v = n.offsetWidth - n.clientWidth - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth);
    const h = n.offsetHeight - n.clientHeight - parseFloat(s.borderTopWidth) - parseFloat(s.borderBottomWidth);
    if (Math.round(v) > 0 || Math.round(h) > 0) out.push((n.id ? "#" + n.id : n.tagName.toLowerCase() + "." + String(n.className).split(" ")[0]) + " " + Math.round(v) + "/" + Math.round(h));
  }
  return out;
}

async function scrollbars(browser) {
  // Chrome hides scrollbars in headless runs; turn them back on, as WebKit shows them with a mouse attached.
  const at = process.argv.indexOf("--executable"), type = browser.browserType();
  const classic = await type.launch({headless:true, ignoreDefaultArgs:["--hide-scrollbars"],
    ...(at > 0 ? {executablePath:process.argv[at + 1]} : {channel:"chrome"})});
  try {
    // Tall enough for a via's Properties with the Links section, on by default since #103.
    const {page, errors} = await boot(classic, {width:1400, height:1200});
    const fieldWidth = () => page.evaluate(() => document.querySelector("#inspector .ui-prop-row .ui-field")?.getBoundingClientRect().width);
    const overflowing = () => page.evaluate(() => { const i = document.getElementById("inspector"); return i.scrollHeight > i.clientHeight; });
    await page.evaluate(() => { const h = WaffleNavHost; h.select([h.doc().items.find(i => i.kind === "via").id]); });
    await page.locator("#inspector .ui-prop-row .ui-field").first().waitFor();
    assert.equal(await overflowing(), false, "Properties fits a tall window");
    const before = await fieldWidth();
    await page.setViewportSize({width:1400, height:420});
    await page.waitForFunction(() => { const i = document.getElementById("inspector"); return i.scrollHeight > i.clientHeight; });
    assert.equal(await fieldWidth(), before, "Properties keeps its width when its content starts to scroll");
    // Other scrolling surfaces: Messages, the Library and Preferences.
    for (const a of ["messages", "library-panel"]) await page.evaluate(a => WaffleNavHost.act(a), a);
    await page.locator('[data-dock-panel="messages"]').waitFor({state:"attached"});
    await page.locator('[data-dock-panel="library"]').waitFor();
    await page.locator('[data-dock-panel="library"] .ui-tree-row > .ui-count').first().waitFor();
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(".ui-tree-row > :not(.ui-row-text)")].filter(part => part.checkVisibility() &&
      part.getBoundingClientRect().top >= part.parentElement.querySelector(".ui-row-text").getBoundingClientRect().bottom - 1).map(part => part.parentElement.textContent)),
      [], "every part of a tree row stands on its line");
    await page.evaluate(async () => { await WaffleLazy.need("WafflePrefs"); WafflePrefs.open("general"); });
    const preferences = page.getByRole("dialog", {name:"Preferences", exact:true});
    await preferences.waitFor();
    assert.deepEqual(await page.evaluate(gutters), [], "no scroll container gives width to a scrollbar");
    // Escape closes Preferences alone; the Library stays in front of Properties until that is asked for.
    await page.keyboard.press("Escape");
    await preferences.waitFor({state:"hidden"});
    assert.equal(await page.locator('[data-dock-panel="library"]').isVisible(), true, "the Library stays open behind Preferences");
    await page.evaluate(() => WaffleDock.reveal("properties"));
    await page.locator("#inspector").waitFor();
    // Scrolling shows an overlay thumb on the scroller's edge; it fades once the scrolling stops.
    const box = await page.locator("#inspector").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 160);
    await page.waitForFunction(() => [...document.querySelectorAll(".ui-scroll-thumb[data-shown]")].length > 0);
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.waitForFunction(() => !document.querySelector(".ui-scroll-thumb[data-shown]"), null, {timeout:3000});
    // At the edge the thumb widens with an animation, not in one step (with motion allowed).
    await page.emulateMedia({reducedMotion:"no-preference"});
    await page.evaluate(() => { globalThis.__thumbRuns = [];
      document.addEventListener("transitionrun", e => e.target.matches(".ui-scroll-thumb") && __thumbRuns.push(e.propertyName), true); });
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
    const thumb = '.ui-scroll-thumb[data-axis=v][data-hot]';
    await page.waitForSelector(thumb);
    await page.waitForFunction(() => __thumbRuns.includes("scale"), null, {timeout:1000}).catch(() => {});
    assert.ok(await page.evaluate(() => __thumbRuns.includes("scale")), "the thumb animates its thickness (scale) as it widens at the edge");
    const fadesOnly = () => page.evaluate(sel => getComputedStyle(document.querySelector(sel)).transitionProperty, thumb);
    const motion = await page.evaluate(() => { const was = document.documentElement.dataset.motion ?? null; document.documentElement.dataset.motion = "reduce"; return was; });
    assert.equal(await fadesOnly(), "opacity", "with Preferences › Motion › Reduce the thumb only fades");
    await page.evaluate(was => { if (was == null) delete document.documentElement.dataset.motion; else document.documentElement.dataset.motion = was; }, motion);
    await page.emulateMedia({reducedMotion:"reduce"});
    assert.equal(await fadesOnly(), "opacity", "with the system's reduced motion the thumb only fades");
    // A menu drawn over a panel also covers that panel's thumb.
    assert.ok(await page.evaluate(sel => {
      const t = document.querySelector(sel).getBoundingClientRect(), x = t.left + t.width / 2, y = t.top + t.height / 2;
      const menu = Object.assign(document.createElement("div"), {className:"nav-menu"});
      Object.assign(menu.style, {left:x - 40 + "px", top:y - 20 + "px", width:"80px", height:"40px"});
      document.body.append(menu);
      const hit = document.elementFromPoint(x, y) === menu; menu.remove(); return hit;
    }, thumb), "a menu over the panel draws above its scroll thumb");
    // So does an app bar menu (the app bar is a low layer of its own, z-index 5).
    assert.ok(await page.evaluate(sel => {
      const t = document.querySelector(sel).getBoundingClientRect(), x = t.left + t.width / 2, y = t.top + t.height / 2;
      const menu = document.querySelector(".appbar .work-menu"), items = menu.querySelector(".menu-items");
      menu.open = true;
      Object.assign(items.style, {position:"fixed", left:x - 100 + "px", top:y - 10 + "px", right:"auto"});
      const hit = items.contains(document.elementFromPoint(x, y));
      items.removeAttribute("style"); menu.open = false; return hit;
    }, thumb), "an app bar menu over the panel draws above its scroll thumb");
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.waitForFunction(() => !document.querySelector(".ui-scroll-thumb[data-hot]"));
    // A z-indexed sticky header in the scroller does not cover the thumb.
    assert.ok(await page.evaluate(async () => {
      const box = Object.assign(document.createElement("div"), {style:"position:absolute;left:40px;top:40px;width:200px;height:150px;overflow:auto"});
      box.innerHTML = "<div style='position:sticky;top:0;z-index:4;height:60px;background:red'></div><div style='height:600px'></div>";
      document.body.append(box); box.scrollTop = 30; await new Promise(r => setTimeout(r, 100));
      const t = WaffleOverlayScroll.thumbs().find(t => t.style.position === "fixed" && Math.abs(parseFloat(t.style.top) - 42) < 2);
      t.style.pointerEvents = "auto"; const r = t.getBoundingClientRect();
      const ok = document.elementFromPoint(r.left + r.width / 2, r.top + 2) === t; t.style.pointerEvents = ""; box.remove(); return ok;
    }), "a z-indexed sticky header does not cover the thumb");
    // A scrolling popover inside a layered card (a select list in a modeless dialog) keeps its thumb on top.
    assert.ok(await page.evaluate(async () => {
      const card = Object.assign(document.createElement("div"), {style:"position:fixed;z-index:30;left:40px;top:40px;width:200px;height:200px"});
      const list = Object.assign(document.createElement("div"), {popover:"manual", style:"overflow:auto;height:120px;width:160px;margin:0;inset:auto;left:60px;top:60px;position:fixed"});
      list.innerHTML = "<div style='height:600px'></div>"; card.append(list); document.body.append(card); list.showPopover();
      list.scrollTop = 40; await new Promise(r => setTimeout(r, 100));
      const t = WaffleOverlayScroll.thumbs().find(t => t.parentElement === list || t.parentElement === card);
      const ok = t?.parentElement === list; card.remove(); return ok;
    }), "a scrolling popover's thumb stays in the popover");
    // In a floating panel the thumb still draws over that panel's own content.
    await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
    await page.setViewportSize({width:1400, height:1000});
    const id = await page.evaluate(() => document.getElementById("inspector").closest("[data-dock-panel]").dataset.dockPanel);
    await page.evaluate(id => WaffleDock.moveTo(id, {area:"float", rect:{x:400, y:200, w:320, h:220}}), id);
    await page.waitForFunction(() => document.getElementById("inspector").closest(".dock-float"));
    await page.waitForFunction(() => { const i = document.getElementById("inspector"); return i.scrollHeight > i.clientHeight; });
    const fbox = await page.locator("#inspector").boundingBox();
    await page.mouse.move(fbox.x + fbox.width / 2, fbox.y + fbox.height / 2);
    await page.mouse.wheel(0, 80);
    await page.mouse.move(fbox.x + fbox.width - 4, fbox.y + fbox.height / 2);
    await page.waitForSelector(thumb);
    assert.ok(await page.evaluate(sel => { const t = document.querySelector(sel), r = t.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === t; }, thumb),
      "a floating panel's thumb draws above the panel");
    assert.deepEqual(errors, [], "no page errors");
    await page.close();
  } finally { await classic.close(); }
}

async function importReport(browser) {
  const {page, errors} = await boot(browser);
  try {
    await page.evaluate(() => {
      const h = WaffleNavHost, p = h.project(), d = h.doc();
      h.edit(() => { p.importNotes = ["Imported 3 polygons as outlines."]; d.sourceName = "Sensor.PcbDoc"; });
      h.select([]);
    });
    await page.locator("#inspector :is(h3, summary)").first().waitFor();
    const headings = await page.locator("#inspector :is(h3, summary)").allTextContents();
    assert.ok(!headings.some(h => /import/i.test(h)), "Properties has no import section: " + headings.join(", "));
    // The project's ⋯ menu leads to the report.
    await page.locator('[data-project-menu="more"]').click();
    const item = page.locator(".nav-menu [role=menuitem]", {hasText:"Import report"});
    await item.waitFor();
    await item.click();
    const sheet = page.locator("dialog[open]", {hasText:"Import details"});
    await sheet.waitFor();
    assert.ok((await sheet.textContent()).includes("Imported 3 polygons as outlines."), "the import notes are in the report");
    assert.deepEqual(errors, [], "no page errors");
  } finally { await page.close(); }
}

// A panel whose code arrives late comes to the front, and takes the keyboard only if it has not moved since the command.
async function latePanels(browser) {
  const dock = id => `[data-dock-panel="${id}"]`;
  const cases = [
    // These wait for the code of their command,
    {act:"messages", panel:dock("messages"), script:"messages.js"}, {act:"library-panel", panel:dock("library"), script:"library-panel-ui.js"},
    {act:"nets-panel", panel:dock("nets"), script:"nets-table.js"},
    // these have steps of their own to wait for after it,
    {act:"drc", panel:dock("messages"), script:"messages.js"}, {act:"design-query-panel", panel:dock("design-query"), script:"query-ui.js"},
    {act:"find-text", panel:dock("find-replace"), script:"tool-surface.js"}, {act:"history", panel:".hv-view", script:"history-view.js"},
    // (Messages is open already, behind Properties.)
    {first:"messages", act:"compile", panel:dock("messages"), script:"erc-ui.js"},
    // and a menu row and a button load the code themselves.
    {first:"context-menu", press:'.nav-menu [data-menu-action="rules"]', panel:"#doc-view-rules", script:"rules-editor.js"},
    {first:"library-panel", press:'[aria-label="Open full Library tab"]', panel:"#doc-view-library", script:"library-workspace.js"}];
  for (const {first, act, press, panel, script} of cases)
    for (const to of ["nothing", "Preferences", "a field"]) {
      let release;
      const held = new Promise(resolve => { release = resolve; });
      const {page, errors} = await boot(browser, undefined, page =>
        page.route(url => url.pathname.endsWith("/" + script), async route => { await held; await route.continue(); }));
      try {
        const node = page.locator(panel), name = act || press;
        await page.evaluate(async first => {
          await WaffleLazy.need("WafflePrefs");
          const host = WaffleNavHost, part = host.doc().items.find(i => i.kind === "part").id;
          host.canvas().focus();
          if (first) { host.select([part], part); host.act(first); }
        }, first);
        if (press) await page.locator(press).waitFor();
        else if (first) { await node.waitFor(); await page.evaluate(() => WaffleWorkbench.revealPanel("properties")); }
        await page.evaluate(([act, press, to]) => {
          if (press) document.querySelector(press).click();
          else { WaffleNavHost.canvas().focus(); WaffleNavHost.act(act); }
          if (to === "Preferences") WafflePrefs.open("general");
          if (to === "a field") document.body.appendChild(Object.assign(document.createElement("input"), {id:"elsewhere"})).focus();
        }, [act, press, to]);
        if (to === "Preferences") await page.waitForFunction(() => document.activeElement.closest("dialog[open]"));
        // (Preferences may paint its buttons anew: the keyboard then stays in the dialog.)
        const place = await page.evaluateHandle(() => document.activeElement.closest("dialog[open]") || document.activeElement);
        assert.equal(await node.isVisible(), false, name + " is still loading");
        release();
        await node.waitFor();
        if (to === "nothing") await page.waitForFunction(panel => document.querySelector(panel).contains(document.activeElement), panel);
        else {
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));
          assert.equal(await place.evaluate(n => n.contains(document.activeElement)), true, name + " leaves the keyboard in " + to);
        }
        assert.deepEqual(errors, [], "no page errors");
      } finally { await page.close(); }
    }
}

module.exports = async function panelChrome(browser) {
  await loneTabs(browser);
  await defaultStrip(browser);
  await closeControls(browser);
  await headers(browser);
  await scrollbars(browser);
  await importReport(browser);
  await latePanels(browser);
  console.log("panel chrome: lone panels keep their tab, floating windows one title row, one Close per panel, header buttons centred, overlay scrollbars, import report out of Properties, a late panel leaves the keyboard where it went: ok");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => {
      const at = process.argv.indexOf("--executable");
      return {headless:true, ...(at > 0 ? {executablePath:process.argv[at + 1]} : {channel:"chrome"})};
    },
    browser => module.exports(browser),
    error => { console.error(error); process.exit(1); });
}
