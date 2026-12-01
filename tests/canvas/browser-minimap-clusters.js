"use strict";
// Browser integration test for auto-clustered minimap sections on an infinite schematic:
// hover highlight + name/item count readout (no duplicate #waffle-tooltip),
// one-click zoom-to-section, drag-pan > 4 px (clears/updates hover on release),
// and immediate pan when clicking outside sections.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const {projectZIP, openProjectZIP} = require("../support/browser-native-project.cjs");
require("../../app/packages/schematic-authoring/sch-objects.js");

const editor = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;

function buildInfiniteFixture() {
  const A = Waffle, S = WaffleSchObjects;
  const def = {
    id: "ic",
    name: "IC",
    symbol: {
      pins: [{number: "1", name: "IN", x: -4, y: 0}, {number: "2", name: "OUT", x: 4, y: 0}],
      shapes: [{kind: "path", style: "body", points: [[-4, -3], [4, -3], [4, 3], [-4, 3], [-4, -3]]}]
    },
    footprint: {pads: [], shapes: []}
  };
  const project = A.project("Minimap sections", [def]);
  const doc = {...A.sheet("schematic", "System Sheet"), id: "sys-sheet", sheet: {infinite: true}};
  project.documents = [doc];

  const part = (id, ref, x, y) => ({id, kind: "part", def: def.id, ref, x, y, angle: 0, value: "LM"});
  const wire = (id, ...points) => ({id, kind: "wire", points});

  // Section 1 (top-left): explicit frame with 2 parts & 1 wire.
  const frame = {...S.make("frame", [0, 0], {w: 40, h: 30, text: "Power Frame"}), id: "sec-frame"};
  const fp1 = part("fp1", "U1", 12, 15);
  const fp2 = part("fp2", "U2", 26, 15);
  const fw1 = wire("fw1", [16, 15], [22, 15]);

  // Section 2 (bottom-right, far away): auto-clustered with richText heading.
  const heading = {
    id: "h-radio", kind: "textframe", x: 240, y: 155, w: 40, h: 8, text: "RF Stage",
    richText: {font: "sans", blocks: [{style: "h1", runs: [{type: "text", text: "RF Stage"}]}]}
  };
  const rp1 = part("rp1", "U3", 250, 175);
  const rp2 = part("rp2", "U4", 266, 175);
  const rw1 = wire("rw1", [254, 175], [262, 175]);
  const gnd1 = {...S.make("power", [12, 22], {text: "GND"}), id: "gnd1"};
  const gnd2 = {...S.make("power", [250, 182], {text: "GND"}), id: "gnd2"};

  doc.items.push(frame, fp1, fp2, fw1, gnd1, heading, rp1, rp2, rw1, gnd2);
  return A.validate(project);
}

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));

  try {
    await page.route(/^https?:/, route => route.abort());
    await page.goto(editor);
    await openProjectZIP(page, await projectZIP(buildInfiniteFixture(), {entryDocument: "sys-sheet"}));
    await page.waitForFunction(() => globalThis.WaffleNavHost?.currentId?.() === "sys-sheet" && WaffleNavHost.doc()?.items?.length === 10);

    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleMinimap", "WaffleCamera"]);
      WaffleNavHost.act("minimap");
      WaffleMinimap.repaint();
    });
    await page.waitForFunction(() => document.querySelector(".cam-minimap-view")?.getClientRects().length && WaffleMinimap.clusters().length === 2);

    const info = await page.evaluate(() => {
      const over = document.querySelector(".cam-minimap-view");
      const r = over.getBoundingClientRect();
      const doc = WaffleNavHost.doc();
      const m = WaffleMinimap.mapping(doc);
      const clusters = WaffleMinimap.clusters().map(cl => {
        const a = m.to([cl.bounds[0], cl.bounds[1]]), b = m.to([cl.bounds[2], cl.bounds[3]]);
        const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
        return {id: cl.id, kind: cl.kind, name: cl.name, count: cl.count, bounds: cl.bounds, pageX: r.left + cx, pageY: r.top + cy};
      });
      return {
        cursor: getComputedStyle(over).cursor,
        tipClass: document.querySelector(".cam-minimap-tip").className,
        rect: {left: r.left, top: r.top, width: r.width, height: r.height},
        clusters,
        overBefore: over.toDataURL(),
        camBefore: WaffleNavHost.view().camera()
      };
    });

    assert.equal(info.cursor, "crosshair", "minimap view keeps crosshair cursor");
    assert.ok(info.tipClass.includes("ui-overlay-label"), "minimap tip uses ui-overlay-label library face");
    assert.equal(info.clusters.length, 2);
    const rf = info.clusters.find(c => c.name === "RF Stage");
    const pf = info.clusters.find(c => c.name === "Power Frame");
    assert.ok(rf && pf, "both explicit frame and auto-clustered RF Stage section exist");
    assert.equal(rf.kind, "auto");
    assert.equal(pf.kind, "frame");

    // 1. Hover over RF Stage (> 500ms) -> overlay canvas updates, tip displays name + item count,
    //    and no duplicate #waffle-tooltip spawns with the dynamic section name.
    await page.mouse.move(rf.pageX, rf.pageY);
    await page.waitForFunction(() => !document.querySelector(".cam-minimap-tip")?.hidden);
    await page.waitForTimeout(600);
    const hovered = await page.evaluate(() => {
      const tip = document.querySelector(".cam-minimap-tip");
      const waffleTip = document.getElementById("waffle-tooltip");
      return {
        tip: tip.textContent,
        hoverId: document.querySelector(".cam-minimap-view").dataset.hoverCluster,
        overAfter: document.querySelector(".cam-minimap-view").toDataURL(),
        waffleTipShown: !!waffleTip && !waffleTip.hidden && (waffleTip.textContent || "").includes("RF Stage")
      };
    });
    assert.match(hovered.tip, /RF Stage · \d+ items?/);
    assert.equal(hovered.hoverId, rf.id);
    assert.notEqual(hovered.overAfter, info.overBefore, "hover highlight repaints over canvas");
    assert.equal(hovered.waffleTipShown, false, "hovering does not trigger a duplicate #waffle-tooltip");

    // Leaving clears hover tip.
    await page.mouse.move(info.rect.left - 20, info.rect.top - 20);
    await page.waitForFunction(() => document.querySelector(".cam-minimap-tip")?.hidden === true);

    // 2. One-click zoom-to-section (<= 4 px movement) over RF Stage.
    await page.mouse.move(rf.pageX, rf.pageY);
    await page.mouse.down();
    await page.mouse.move(rf.pageX + 2, rf.pageY + 1);
    await page.mouse.up();
    await page.waitForTimeout(80);
    const afterZoom = await page.evaluate(() => WaffleNavHost.view().camera());
    const rfCx = (rf.bounds[0] + rf.bounds[2]) / 2, rfCy = (rf.bounds[1] + rf.bounds[3]) / 2;
    assert.ok(Math.abs(afterZoom.cx - rfCx) < 5, `camera cx (${afterZoom.cx}) should frame RF Stage (${rfCx})`);
    assert.ok(Math.abs(afterZoom.cy - rfCy) < 5, `camera cy (${afterZoom.cy}) should frame RF Stage (${rfCy})`);
    assert.ok(afterZoom.scale > info.camBefore.scale, "clicking a section zooms in to frame it");

    // 3. Drag-pan (> 4 px movement) starting inside RF Stage moves camera and clears hover state on release outside.
    await page.mouse.move(rf.pageX, rf.pageY);
    await page.mouse.down();
    const dragTargetX = info.rect.left + info.rect.width * 0.5;
    const dragTargetY = info.rect.top + info.rect.height * 0.5;
    await page.mouse.move(dragTargetX, dragTargetY, {steps: 4});
    await page.mouse.up();
    await page.waitForTimeout(50);
    const afterDrag = await page.evaluate(() => {
      const m = WaffleMinimap.mapping(WaffleNavHost.doc());
      const r = document.querySelector(".cam-minimap-view").getBoundingClientRect();
      return {
        cam: WaffleNavHost.view().camera(),
        expected: m.from([r.width * 0.5, r.height * 0.5]),
        tipHidden: document.querySelector(".cam-minimap-tip").hidden,
        hoverId: document.querySelector(".cam-minimap-view").dataset.hoverCluster || null
      };
    });
    assert.ok(Math.abs(afterDrag.cam.cx - afterDrag.expected[0]) < 3, "drag-pan starting on a section moves camera to dragged center X");
    assert.ok(Math.abs(afterDrag.cam.cy - afterDrag.expected[1]) < 3, "drag-pan starting on a section moves camera to dragged center Y");
    assert.equal(afterDrag.tipHidden, true, "hover tip clears after drag-pan ends outside cluster");
    assert.equal(afterDrag.hoverId, null, "hover id clears after drag-pan ends outside cluster");

    // 4. Clicking outside any cluster pans immediately on pointerdown (without waiting for pointerup).
    const emptyX = info.rect.left + info.rect.width * 0.5;
    const emptyY = info.rect.top + info.rect.height * 0.2;
    await page.mouse.move(emptyX, emptyY);
    await page.mouse.down();
    const onDown = await page.evaluate(() => ({
      cam: WaffleNavHost.view().camera(),
      expected: WaffleMinimap.mapping(WaffleNavHost.doc()).from([
        document.querySelector(".cam-minimap-view").getBoundingClientRect().width * 0.5,
        document.querySelector(".cam-minimap-view").getBoundingClientRect().height * 0.2
      ])
    }));
    await page.mouse.up();
    assert.ok(Math.abs(onDown.cam.cx - onDown.expected[0]) < 3, "outside-cluster pointerdown pans immediately X");
    assert.ok(Math.abs(onDown.cam.cy - onDown.expected[1]) < 3, "outside-cluster pointerdown pans immediately Y");

    assert.deepEqual(errors, [], "no page errors");
    console.log("PASS browser-minimap-clusters: hover highlight & readout, one-click zoom-to-section, >4px drag-pan, outside immediate pan.");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const browser = await chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"});
    try { await run(browser); } finally { await browser.close(); }
  })().catch(err => { console.error(err); process.exitCode = 1; });
}
