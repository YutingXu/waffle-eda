"use strict";
// Web links in Properties and on the sheet (run by integration-browser.cjs, --step browser-part-links):
// a part's URL parameters are listed under Web links, on the sheet and on the board (from its linked
// schematic part), and open through the host's external-link opener; a hyperlinked text shows and
// edits its URL and opens it on Cmd/Ctrl+click. Values are made up.
const assert = require("node:assert/strict");
const serveApp = require("../support/browser-app-server.cjs");

const DATASHEET = "https://example.com/parts/opamp.pdf", VENDOR = "https://vendor.example.net/item?id=7", TEXT_URL = "https://example.org/notes";

module.exports = async function partLinks(browser) {
  // Served, as the hosts serve the app: with a WaffleHost the workers load as files, which Chrome refuses a page from disk.
  const app = await serveApp(), page = await browser.newPage({viewport: {width: 1280, height: 860}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  try {
    await page.goto(app.url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => !!globalThis.WaffleNavHost && WaffleNavHost.doc().kind === "pcb");
    // The host's opener records instead of opening a browser.
    await page.evaluate(() => { globalThis.opened = []; globalThis.WaffleHost = {...(globalThis.WaffleHost || {}), openURL: url => { opened.push(url); return Promise.resolve(true); }}; });
    const target = await page.evaluate(({DATASHEET, VENDOR, TEXT_URL}) => {
      const H = WaffleNavHost, p = H.project(), sheet = p.documents.find(d => d.kind === "schematic");
      const part = sheet.items.find(i => i.kind === "part" && p.documents.some(d => d.kind === "pcb" && d.items.some(j => j.link === i.link)));
      const def = p.library.find(d => d.id === part.def);
      def.parameters = {...def.parameters, "Datasheet URL": DATASHEET, ComponentLink1URL: VENDOR, ComponentLink1Description: "Vendor page", Note: "javascript:alert(1)"};
      const text = {id: Waffle.id(), kind: "label", x: part.x + 40, y: part.y, text: "Linked note", url: TEXT_URL};
      sheet.items.push(text);
      return {sheet: sheet.id, part: part.id, link: part.link, text: text.id};
    }, {DATASHEET, VENDOR, TEXT_URL});
    const links = () => page.evaluate(() => [...document.querySelectorAll("#inspector .ui-list[aria-label='Web links'] .ui-row")].map(r => [r.querySelector(".ui-row-title").textContent, r.title || r.dataset.tooltip]));

    // The sheet: Web links lists the description and the parameter name; the unsafe value is not a link.
    await page.evaluate(t => { WaffleNavHost.selectDocument(t.sheet); WaffleNavHost.select([t.part]); }, target);
    await page.locator("#inspector .ui-list[aria-label='Web links'] .ui-row").first().waitFor();
    assert.deepEqual(await links(), [["Vendor page", VENDOR], ["Datasheet URL", DATASHEET]]);
    await page.locator("#inspector .ui-list[aria-label='Web links'] .ui-row").first().click();
    assert.deepEqual(await page.evaluate(() => opened.splice(0)), [VENDOR], "a Web links row opens through the host");
    // It reads as a link: link ink and pointer on the title, a muted host line; Enter opens it too.
    const look = await page.evaluate(() => {
      const row = document.querySelector("#inspector a.part-link[href]"), title = row.querySelector(".ui-row-title"), detail = row.querySelector(".ui-row-detail");
      const ink = n => getComputedStyle(n).color;
      return {cursor: getComputedStyle(row).cursor, title: ink(title), detail: ink(detail), glyph: !!title.querySelector("svg.icon")};
    });
    assert.equal(look.cursor, "pointer");
    assert.ok(look.glyph && look.title !== look.detail, "link ink differs from the muted host " + JSON.stringify(look));
    await page.locator("#inspector a.part-link").nth(1).focus();
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => opened.splice(0)), [DATASHEET], "Enter opens the focused link");

    // The board part shows its schematic part's links.
    await page.evaluate(t => {
      const H = WaffleNavHost, board = H.project().documents.find(d => d.kind === "pcb");
      H.selectDocument(board.id); H.select([board.items.find(i => i.kind === "part" && i.link === t.link).id]);
    }, target);
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "pcb" && document.querySelectorAll("#inspector .ui-list[aria-label='Web links'] .ui-row").length === 2);
    assert.deepEqual(await links(), [["Vendor page", VENDOR], ["Datasheet URL", DATASHEET]]);

    // The hyperlinked text: its URL is a field, with an Open link row.
    await page.evaluate(t => { WaffleNavHost.selectDocument(t.sheet); WaffleNavHost.select([t.text]); }, target);
    const field = page.locator('#inspector input[aria-label="URL"]');
    await field.waitFor();
    assert.equal(await field.inputValue(), TEXT_URL);
    await page.getByRole("link", {name: /^Open link \(/}).click();
    assert.deepEqual(await page.evaluate(() => opened.splice(0)), [TEXT_URL]);

    // Cmd/Ctrl+click on the text opens it; a plain click only selects.
    const at = await page.evaluate(t => {
      const H = WaffleNavHost, item = H.doc().items.find(i => i.id === t.text);
      H.zoomTo([item.x - 30, item.y - 20, item.x + 30, item.y + 20], {margin: .02});
      return t.text;
    }, target);
    await page.waitForFunction(() => !globalThis.WaffleMotion?.active());
    const point = await page.evaluate(id => {
      const H = WaffleNavHost, d = H.doc(), r = H.canvas().getBoundingClientRect();
      for (let dx = 0; dx < 30; dx += .25) for (const dy of [.5, 1, 1.5, 0, -.5]) {
        const item = d.items.find(i => i.id === id), w = [item.x + dx, item.y + dy];
        if (H.hitAt(w)?.id === id) { const s = H.view().worldToScreen(w); return {x: s[0] + r.left, y: s[1] + r.top}; }
      }
      return null;
    }, at);
    assert.ok(point, "the text can be hit");
    await page.mouse.click(point.x, point.y);
    assert.deepEqual(await page.evaluate(() => opened.splice(0)), [], "a plain click does not open the link");
    await page.keyboard.down(process.platform === "darwin" ? "Meta" : "Control");
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up(process.platform === "darwin" ? "Meta" : "Control");
    assert.deepEqual(await page.evaluate(() => opened.splice(0)), [TEXT_URL], "Cmd/Ctrl+click opens the text's link");

    // Clearing the field removes the link, in one undo step.
    await field.fill(""); await field.press("Enter");
    assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).url, at), undefined);
    // A text without a URL still offers the field, so a link can be added.
    await page.evaluate(id => WaffleNavHost.select([id]), at);
    await field.waitFor();
    await field.fill(TEXT_URL); await field.press("Enter");
    assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).url, at), TEXT_URL, "a URL can be added in Properties");

    // A refusal by the host is reported for every link: a row of Properties, a text of the sheet, a run of a rich text.
    const refused = async (name, open) => {
      await page.evaluate(() => { WaffleHost.openURL = () => Promise.reject(Error("The link could not be opened.")); WaffleNavHost.info("-"); });
      await open();
      await page.waitForFunction(() => document.querySelector("#status").textContent === "The link could not be opened.", null, {timeout: 3000}).catch(() => assert.fail(name + ": the refusal is not reported"));
    };
    const follow = ({x, y}) => async () => { await page.keyboard.down("ControlOrMeta"); await page.mouse.click(x, y); await page.keyboard.up("ControlOrMeta"); };
    await refused("a row", () => page.getByRole("link", {name: /^Open link \(/}).click());
    await refused("a text", follow(point));
    const run = await page.evaluate(async ({id, href}) => {
      const H = WaffleNavHost, d = H.doc(), {x, y} = d.items.find(i => i.id === id), R = await WaffleLazy.need("WaffleRichText").then(() => WaffleRichText);
      const note = {id: "rich", kind: "textframe", x: x - 30, y: y + 2, w: 60, h: 16, size: 3, border: false, text: "Rich link", richText: {font: "sans", blocks: [{style: "paragraph", runs: [{type: "text", text: "Rich link", href}]}]}};
      H.edit(() => { d.items.push(note); }, "Rich text");
      for (let dx = 0; dx < 60; dx += .25) for (let dy = 0; dy < 16; dy += .25) {
        const w = [note.x + dx, note.y + dy];
        if (R.hit(H.project(), d, note, w)?.r?.href && H.hitAt(w) === note) { const r = H.canvas().getBoundingClientRect(), s = H.view().worldToScreen(w); return {x: s[0] + r.left + 2, y: s[1] + r.top + 2}; }
      }
      return null;
    }, {id: at, href: TEXT_URL});
    assert.ok(run, "the rich text's link can be hit");
    await refused("a rich text", follow(run));
    assert.deepEqual(errors, []);
  } finally { await page.close(); await app.close(); }
};

if (require.main === module) require("../support/standalone-chromium.cjs")(
  () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
  browser => module.exports(browser).then(() => console.log("PASS part links")),
  error => { console.error(error); process.exitCode = 1; });
