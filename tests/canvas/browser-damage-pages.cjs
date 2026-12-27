"use strict";
// The repaint checks of canvas-damage.html (the PCB canvas, also with #via-marks) and minimap-damage.html,
// and that frame-benchmark.html loads. Each page names the app scripts it needs, so it breaks when one moves.
// Usage: node tests/canvas/browser-damage-pages.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const launch = require("../support/standalone-chromium.cjs");

const PAGES = ["canvas-damage.html", "canvas-damage.html#via-marks", "minimap-damage.html", "frame-benchmark.html"];
const executablePath = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function check(browser, name) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(pathToFileURL(path.resolve(__dirname, name.split("#")[0])).href + (name.includes("#") ? "#" + name.split("#")[1] : ""));
  if (name.startsWith("frame-")) assert.equal(await page.evaluate(() => typeof WaffleFrameBenchmark), "object", name + " loads");
  else {
    await page.waitForFunction(() => document.getElementById("result").dataset.status, null, {timeout: 120000});
    const {status, text} = await page.evaluate(() => { const r = document.getElementById("result"); return {status: r.dataset.status, text: r.textContent}; });
    assert.equal(status, "pass", name + ": " + text.slice(0, 4000));
    assert.ok(JSON.parse(text).cases.length > 0, name + " ran its cases");
  }
  assert.deepEqual(errors, [], name + ": page errors");
  await page.close();
}

launch({headless: true, executablePath, args: ["--disable-accelerated-2d-canvas"]}, async browser => {
  for (const name of PAGES) await check(browser, name);
  console.log("browser-damage-pages: ok (" + PAGES.join(", ") + ")");
}, e => { console.error(e); process.exit(1); });
