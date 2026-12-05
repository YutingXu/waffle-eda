"use strict";
// Opening a link: every opener (the palette's Open link row, Open Waffle Link… and a stored link in
// Properties) gives the same result. A datasheet page link keeps its page, brings a Datasheet tab that
// sits behind Properties to the front, and a reader without a size goes to the page once it has one.
// A saved query opens in Query from the palette row as it does from Open Waffle Link…. Properties rows do not
// focus the canvas; the palette row does. At launch, the links module cannot load before the reader and Query
// are registered: the reader always is, and the Butter editor module registers Query.
// node tests/project/browser-links-open.cjs
const assert = require("node:assert/strict");
const H = require("../automation/butter-intel-ui-shared.cjs");
const {fixture} = require("../support/datasheet-pdf.cjs");
const serveApp = require("../support/browser-app-server.cjs");

async function walk(browser, profile) {
  const {page, errors} = await H.openDemo(browser, profile, ["query"]);
  page.setDefaultTimeout(10000);
  const links = page.locator("#inspector .intel-links");
  const reader = page.locator(".panel-datasheet");
  // The pager is an editable page box followed by "/ total" (the datasheet reader, since 0.8.3).
  const pager = reader.locator(".docs-foot .ui-pager");
  const atPage = async n => {
    await page.waitForFunction(n => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input")?.value === String(n), n);
    assert.equal(await pager.locator(".ui-pager-position").textContent(), "/ 6");
  };
  const shown = () => page.evaluate(() => {
    const panel = document.querySelector(".panel-datasheet"), pages = panel?.querySelector(".docs-pages");
    return !!panel && !panel.hidden && panel.getClientRects().length > 0 && pages.clientHeight > 0;
  });
  // The reader has drawn the page it reports and nothing moves it afterwards.
  const settled = async () => {
    await page.waitForFunction(() => WaffleDatasheetReader.current()?.pages > 0 &&
      document.querySelector(".panel-datasheet .docs-pages img"));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return page.evaluate(() => WaffleDatasheetReader.current().page);
  };
  const palette = url => page.evaluate(url => WaffleIntelUI.paletteRows(url).find(row => row.label === "Open link").run(), url);
  try {
    await page.evaluate(() => WafflePrefs.set("butter.datasheets", true));
    const pdf = [...fixture(6)];
    const {source, sheet, projectId} = await page.evaluate(async pdf => {
      const [D] = await WaffleLazy.need(["WaffleDatasheets", "WaffleLinkRecord"]);
      const ref = await D.referenceBytes({bytes:new Uint8Array(pdf), name:"LMV321 datasheet.pdf"});
      const track = WaffleNavHost.doc().items.find(i => i.kind === "track" && WaffleLinkRecord.id(i.id));
      return {source:track.id, sheet:ref.id, projectId:WaffleNavHost.project().id};
    }, pdf);
    const pageLink = n => "waffle://" + projectId + "/" + sheet + "#datasheet:page=" + n;

    // The palette row opens page 3.
    await palette(pageLink(3));
    assert.equal(await settled(), 3, "the palette row opens the linked page");

    // A stored link to page 3 opens page 3 from Properties, as the palette row does.
    await page.evaluate(async ({source, url}) => {
      await WaffleButterEditor.apply("butter.links.create", {sourceId:source, url, label:"Pinout page"});
      WaffleDatasheetReader.close();
      WaffleDock.reveal("properties");
      WaffleNavHost.select([source], source);
    }, {source, url:pageLink(3)});
    await links.locator(".ui-row", {hasText:"Pinout page"}).click();
    assert.equal(await settled(), 3, "the stored link keeps its page");
    await atPage(3);

    // Datasheet open behind Properties: following a link brings it to the front at the linked page.
    await page.evaluate(() => WaffleDock.reveal("properties"));
    await page.waitForFunction(() => document.querySelector(".panel-datasheet").getClientRects().length === 0);
    assert.equal(await shown(), false, "the reader sits behind Properties");
    await palette(pageLink(5));
    assert.equal(await shown(), true, "the Datasheet tab comes to the front");
    assert.equal(await settled(), 5, "the reader opens the linked page, not the last one");
    await atPage(5);

    // A reader with no size goes to the page once it has a layout.
    await page.evaluate(() => { document.querySelector(".panel-datasheet .docs-pages").style.display = "none"; });
    await palette(pageLink(2));
    await page.waitForFunction(() => WaffleDatasheetReader.current()?.pages > 0);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => WaffleDatasheetReader.current().page), 2, "no page is chosen from a zero-size view");
    await page.evaluate(() => { document.querySelector(".panel-datasheet .docs-pages").style.display = ""; });
    assert.equal(await settled(), 2, "the reader goes to the page once it has a size");
    await atPage(2);
    assert.ok(await page.evaluate(() => {
      const pages = document.querySelector(".panel-datasheet .docs-pages").getBoundingClientRect();
      const two = document.querySelector('.panel-datasheet .docs-page[data-page="2"]').getBoundingClientRect();
      return Math.abs(two.top - pages.top) < 40;
    }), "page 2 is at the top of the view");

    // A saved query opens in Query from the palette row, as from Open Waffle Link….
    const query = "resistor where value < 100 kΩ";
    const queryLink = await page.evaluate(async source => {
      const record = (await WaffleButterEditor.apply("butter.query.save-query", {name:"Low resistors", source})).result.record;
      return WaffleLinks.format({projectId:WaffleNavHost.project().id, objectId:record.id});
    }, query);
    const queryShown = () => page.evaluate(() => {
      const panel = document.querySelector(".panel-design-query");
      return panel && !panel.hidden && panel.getClientRects().length > 0 ? panel.querySelector("[role=combobox]").value : null;
    });
    await page.evaluate(() => WaffleDock.reveal("properties"));
    await palette(queryLink);
    assert.equal(await queryShown(), query, "the palette row shows the saved query");
    await page.evaluate(async () => { await WaffleIntelUI.open("query", {source:""}); WaffleDock.reveal("properties"); });
    await page.evaluate(() => WaffleKeymap.command("assist.open-link").run());
    const dialog = page.locator("dialog[open]");
    await dialog.getByLabel("Waffle link").fill(queryLink);
    await dialog.getByRole("button", {name:"Open"}).click();
    await page.waitForFunction(query => document.querySelector(".panel-design-query [role=combobox]")?.value === query, query);
    assert.equal(await queryShown(), query, "Open Waffle Link… shows the saved query");

    // A Properties row leaves keyboard focus off the canvas, as on ca5e5dc: the inspector rebuilds for the
    // new selection, so focus is not inside it afterwards. The palette row focuses the canvas.
    const [from, to] = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "track" && WaffleLinkRecord.id(i.id)).slice(1, 3).map(i => i.id));
    const toLink = await page.evaluate(async ({from, to}) => {
      const url = WaffleLinks.format({projectId:WaffleNavHost.project().id, objectId:to});
      await WaffleButterEditor.apply("butter.links.create", {sourceId:from, url, label:"Return track"});
      WaffleDock.reveal("properties");
      WaffleNavHost.select([from], from);
      return url;
    }, {from, to});
    const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const focusIn = () => page.evaluate(() => document.activeElement === WaffleNavHost.canvas() ? "canvas" :
      document.activeElement?.closest("#inspector") ? "inspector" : document.activeElement?.localName);
    await links.locator(".ui-row", {hasText:"Return track"}).click();
    await page.waitForFunction(to => WaffleNavHost.selection()[0] === to, to);
    await frames();
    assert.notEqual(await focusIn(), "canvas", "a stored link row does not focus the canvas");
    await links.locator(".ui-section", {hasText:"Referenced by"}).locator(".ui-row").first().click();
    await page.waitForFunction(from => WaffleNavHost.selection()[0] === from, from);
    await frames();
    assert.notEqual(await focusIn(), "canvas", "a Referenced by row does not focus the canvas");
    await palette(toLink);
    assert.equal(await focusIn(), "canvas", "the palette row focuses the canvas");

    // Without Query, a saved query link says, by kind and name, that it has no place on the canvas.
    const said = await page.evaluate(async url => {
      WafflePrefs.set("butter.query", false);
      const h = WaffleNavHost, info = h.info, seen = [];
      h.info = text => { seen.push(text); return info.call(h, text); };
      try { await WaffleIntelUI.probe({url}); } finally { h.info = info; }
      return seen;
    }, queryLink);
    assert.deepEqual(said, ["Saved query Low resistors has no place on the canvas."]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// Cold start: links-desktop.js needs WaffleDatasheetReader and WaffleIntelUI. The reader is in lazy.js's own
// table since Datasheets graduated (0.8.3), so it is registered from the first moment. editor-command-host.js
// (WaffleButterEditor) registers WaffleIntelUI when it runs. prefs.js inserts that script at launch, before
// anything can ask for WaffleLinksDesktop, and lazy scripts run in insertion order. Holding
// editor-command-host.js back, as a slow load would, WaffleLinksDesktop stays unloaded, so a link arriving at
// launch (an operating-system link, a note link) cannot reach either need() before both names are registered.
async function coldStart(browser) {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const server = await serveApp({beforeRead:file => file === "/shell/commands-keymap/editor-command-host.js" ? held : null});
  const page = await browser.newPage({viewport:{width:1280, height:820}, reducedMotion:"reduce"});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(server.url, {waitUntil:"domcontentloaded"}); // the held script keeps the load event back
    await page.waitForFunction(() => globalThis.WafflePrefs);
    const before = await page.evaluate(async () => {
      WafflePrefs.set("butter.datasheets", true);
      WafflePrefs.set("butter.query", true);
      globalThis.coldLinks = WaffleLazy.need("WaffleLinksDesktop").then(() => ({
        butterEditor:!!globalThis.WaffleButterEditor,
        registered:["WaffleDatasheetReader", "WaffleIntelUI"].filter(name => WaffleLazy.modules().includes(name))}));
      const early = await Promise.race([coldLinks, new Promise(resolve => setTimeout(() => resolve("pending"), 800))]);
      return {early, registered:["WaffleDatasheetReader", "WaffleIntelUI"].filter(name => WaffleLazy.modules().includes(name))};
    });
    assert.deepEqual(before, {early:"pending", registered:["WaffleDatasheetReader"]},
      "WaffleLinksDesktop waits behind editor-command-host.js, which registers Query; the reader is registered already");
    release();
    assert.deepEqual(await page.evaluate(() => coldLinks), {butterEditor:true, registered:["WaffleDatasheetReader", "WaffleIntelUI"]},
      "both names are registered by the time WaffleLinksDesktop has loaded");
    assert.deepEqual(errors, []);
  } finally { release(); await page.close(); await server.close(); }
}

H.runWalk(async (browser, profile) => { await walk(browser, profile); await coldStart(browser); }, "SKIP Links open walk: Playwright Core unavailable.", "PASS Links open: palette, Open Waffle Link… and Properties keep the page, reveal a Datasheet tab behind Properties, wait for the reader's size, show a saved query, leave focus off the canvas from Properties, name a target with no place on the canvas, and load links at launch only after the reader and Query are registered.");
