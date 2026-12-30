"use strict";
// painted-font.cjs CHROME FONT: fails unless Chromium paints the interface (--font-ui in app/style.css) in FONT.
// fc-match cannot tell: Chromium does not ask fontconfig for its interface font by the name in the stylesheet.
const {chromium} = require("playwright-core"), fs = require("node:fs"), path = require("node:path");
const [executablePath, wanted] = process.argv.slice(2);
const family = fs.readFileSync(path.join(__dirname, "../../app/style.css"), "utf8").match(/--font-ui:([^;}]+)/)[1];
(async () => {
  const browser = await chromium.launch({executablePath});
  const page = await browser.newPage(), cdp = await page.context().newCDPSession(page);
  // (In one document: a style added afterwards may not be laid out yet when the font is asked for.)
  await page.setContent(`<style>p {font-family:${family}}</style><p>Waffle</p>`);
  await cdp.send("DOM.enable"); await cdp.send("CSS.enable");
  const {root} = await cdp.send("DOM.getDocument"), {nodeId} = await cdp.send("DOM.querySelector", {nodeId:root.nodeId, selector:"p"});
  const painted = (await cdp.send("CSS.getPlatformFontsForNode", {nodeId})).fonts.map(font => font.familyName).join(", ");
  await browser.close();
  console.log(`interface font: ${painted}`);
  if (painted !== wanted) { console.error(`setup-linux-hosted: Chromium paints the interface in ${painted}, not in ${wanted}`); process.exitCode = 1; }
})();
