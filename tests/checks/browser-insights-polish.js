"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const editor = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function rotatedMarkers(browser, {capture} = {}) {
  const at = [31.153, 11]; // A point on the right of the demo board, still on screen at 120°.
  const land = 3.5; // Move the Insight diamond far enough from its anchor to exercise damage culling.
  const page = await browser.newPage({viewport:{width:1440, height:960}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7000);
  try {
    await page.goto(editor);
    await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WafflePrefs);
    await page.evaluate(() => WafflePrefs.set({"display.renderer":"2d"}));
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.evaluate(async ({at, land}) => {
      await WaffleLazy.need(["WaffleCamera", "WaffleCanvasInput", "WaffleDRCMarkers", "WaffleInsightsUI"]);
      // Distant batched paths can affect antialiasing. Measure only the known fixture.
      WafflePrefs.set(Object.fromEntries(WaffleInsights.enabledChecks("pcb").map(check => ["insights.check." + check.id, false])));
      WaffleInsights.register({id:"rotation-fixture", kind:"pcb", title:"Rotation fixture", run:() => [{at, land}]});
      WaffleInsightsUI.schedule({force:true, now:true, heavy:true});
    }, {at, land});
    await page.waitForFunction(() => WaffleInsightsUI.current().some(x => x.check === "rotation-fixture"));
    const results = await page.evaluate(async ({at, land}) => {
      const h = WaffleNavHost, board = h.doc(), violation = {at, type:"width"};
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const drc = doc => WaffleDRCMarkers.renderFor(h, doc, [violation]);
      h.addRenderer(doc => doc === board ? drc(doc) : null);
      async function sample(pane, name, partial = false) {
        h.redraw(true);
        await settle();
        const {view, canvas} = pane, [doc, defs, options] = view.internals().frame();
        if (doc !== board) throw Error("Expected the demo board in the measured pane.");
        const ctx = canvas.getContext("2d");
        const dpr = canvas.width / canvas.getBoundingClientRect().width;
        const diff = (a, b) => a.reduce((n, value, i) => n + Number(value !== b[i]), 0);
        const opts = {...options, reuseBase:false, noReuse:true};
        const scale = view.scale(), hint = WaffleProblemMarks.size(scale, "pcb", "hint");
        const offset = (land + hint.r) / Math.sqrt(2);
        const marks = [
          {kind:"DRC", at, overlay:drc(doc).overlay},
          {kind:"Insight", at:[at[0] + offset, at[1] - offset], overlay:WaffleInsightsUI._render(doc).overlay}
        ].map(mark => {
          const [x, y] = view.worldToScreen(mark.at);
          const margin = Math.min(x, y, canvas.clientWidth - x, canvas.clientHeight - y);
          const read = () => ctx.getImageData(Math.round(x*dpr)-28, Math.round(y*dpr)-28, 56, 56).data;
          return {...mark, x, y, margin, read, normal:read()};
        });
        const out = [];
        for (const {kind, x, y, margin, read, normal, overlay} of marks) {
          // Keep the center outside the update, while the glyph extends across its left edge.
          const area = partial ? [Math.floor(x) + 2, Math.floor(y) - 12, Math.floor(x) + 14, Math.floor(y) + 12] : null;
          const paint = overlay => {
            const draw = {...opts, overlay};
            if (area) view.internals().paint(doc, defs, draw, area, false);
            else view.render(doc, defs, draw);
          };
          const clear = () => view.render(doc, defs, {...opts, overlay:[]});
          clear();
          const normalBase = read();
          if (partial) paint([]);
          const base = read();
          let bounds, anchorOutside;
          paint([(ctx, frame) => {
            if (partial) {
              bounds = frame.worldViewport?.(frame.area, 24);
              if (kind === "Insight") {
                const [l, t, r, b] = frame.worldViewport(frame.area, hint.screen * 2.1 + 8);
                anchorOutside = at[0] < l || at[0] > r || at[1] < t || at[1] > b;
              }
            }
            overlay(ctx, frame);
          }]);
          const actual = read();
          clear();
          paint([(ctx, frame) => {
            overlay(ctx, {...frame, worldViewport:undefined});
          }]);
          const expected = read();
          clear();
          paint([(ctx, frame) => overlay(ctx, {...frame, worldViewport:() => [-1e6, -1e6, -1e6, -1e6]})]);
          const excluded = read();
          // Compare the padded rectangle with an independent inverse projection of its four corners.
          const corners = area && [[area[0]-24,area[1]-24],[area[2]+24,area[1]-24],
            [area[2]+24,area[3]+24],[area[0]-24,area[3]+24]].map(view.screenToWorld);
          const expectedBounds = corners && [Math.min(...corners.map(p=>p[0])),Math.min(...corners.map(p=>p[1])),
            Math.max(...corners.map(p=>p[0])),Math.max(...corners.map(p=>p[1]))];
          out.push({kind, margin, ink:diff(base, expected), difference:diff(actual, expected), excluded:diff(base, excluded),
            editorInk:diff(normalBase, normal), bounds, expectedBounds, anchorOutside});
        }
        return {name, camera:view.camera(), marks:out};
      }
      const pane = () => h.panes().find(p => p.active);
      const out = [await sample(pane(), "ordinary board")];
      for (let i = 0; i < 8; i++) h.act("camera-turn-right");
      out.push(await sample(pane(), "rotated board"));
      h.act("flip-board");
      out.push(await sample(pane(), "rotated and flipped board"));
      await h.openSplit("down", board.id);
      await settle();
      const split = h.panes().find(p => !p.active && p.docId === board.id);
      if (!split) throw Error("Expected an independently rendered second board pane.");
      split.view.restoreCamera({...split.view.camera(), cx:at[0], cy:at[1], rotation:Math.PI*2/3, flipped:true});
      out.push(await sample(split, "rotated and flipped split pane"));
      out.push(await sample(split, "rotated and flipped damage strip", true));
      h.redraw(true);
      await settle();
      return out;
    }, {at, land});
    assert.equal(results[0].camera.rotation ?? 0, 0);
    for (const result of results) {
      for (const mark of result.marks) {
        const message = result.name + " " + mark.kind;
        assert.ok(mark.margin > 30, message + " keeps the fixture well inside the pane");
        assert.ok(mark.editorInk > 0, message + " paints marker ink in the normal editor frame");
        assert.ok(mark.ink > 0, message + " reference paints the marker");
        assert.equal(mark.difference, 0, message + " matches the reference without culling");
        assert.equal(mark.excluded, 0, message + " culls the marker outside the viewport");
        if (mark.expectedBounds) assert.deepEqual(mark.bounds, mark.expectedBounds, "The damage viewport includes 24 CSS pixels before inversion");
        if (mark.kind === "Insight" && mark.expectedBounds) assert.equal(mark.anchorOutside, true, "The shifted diamond reaches the damage strip when its anchor does not");
      }
    }
    for (const result of results.slice(1)) assert.ok(Math.abs(result.camera.rotation - 2*Math.PI/3) < 1e-10);
    for (const result of results.slice(2)) assert.equal(result.camera.flipped, true);
    assert.deepEqual(errors, []);
    if (capture) await capture(page, "rotated-flipped-split-markers", results);
    console.log("PASS browser overlays: 0° and 120° PCB markers, flipped cameras, split panes and padded damage");
  } finally { await page.close(); }
}

async function groupedMarkers(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:960}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  try {
    await page.goto(editor);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleInsightsUI", "WaffleDRCMarkers"]);
      WaffleDRCMarkers.setVisible(false, WaffleNavHost);
      WafflePrefs.set(Object.fromEntries(WaffleInsights.enabledChecks("pcb").map(c => ["insights.check." + c.id, false])));
      const tracks = WaffleNavHost.doc().items.filter(x => x.kind === "track" && x.net);
      for (const [i, [id, title, severity, x]] of [
        ["band-advice", "Board advice", "advice", 10],
        ["band-tip", "First grouped tip", "tip", 31],
        ["band-other", "Second grouped tip", "tip", 52]
      ].entries()) WaffleInsights.register({id, kind:"pcb", title, severity,
        run:() => [{at:[x,10], objects:[tracks[i].id], net:id, message:title + " detail"}]});
      WaffleInsightsUI.schedule({force:true, now:true, heavy:true});
    });
    await page.waitForFunction(() => WaffleInsightsUI.current().filter(x => x.check.startsWith("band-")).length === 3);
    const result = await page.evaluate(() => {
      const h = WaffleNavHost, pane = h.panes().find(p => p.active), view = pane.view, d = h.doc();
      const b = pane.canvas.getBoundingClientRect(), P = WaffleProblemMarks, I = WaffleInsightsUI;
      const point = (x, y = 10) => view.worldToScreen([x,y]);
      const hit = x => {
        const [px,py] = point(x);
        const g = I.groupAt(pane, b.left + px, b.top + py);
        return g && {at:g.at, winner:g.rep.check, members:g.members.map(x => x.check)};
      };
      const place = (x, scale = 1) => view.restoreCamera({...view.camera(),cx:x,cy:10,scale,referenceScale:scale});
      place(b.width/2);
      const fit = hit(10), unpainted = hit(31);
      const surface = document.createElement("canvas");
      surface.width = Math.ceil(b.width); surface.height = Math.ceil(b.height);
      const ctx = surface.getContext("2d"), [ox,oy] = point(0,0);
      ctx.setTransform(1,0,0,1,ox,oy);
      const paint = I._render(d).overlay;
      paint(ctx, P.paneFrame(pane, b));
      const painted = [10,31,52].filter(x => {
        const [sx,sy] = point(x).map(Math.floor);
        return ctx.getImageData(sx,sy,1,1).data[3] > 0;
      }).map(x => [x,10]);
      place(b.width/2 + 15);
      const cut = hit(31);
      const damage = paint.panDamage?.(P.paneFrame(pane,b), -15, 0) || [];
      const repaired = [10,31].map(x => {
        const [px,py] = point(x);
        return damage.some(([l,t,r,bottom]) => px>l && px<r && py>t && py<bottom);
      });
      const cellBuilds = [], bandWinners = [];
      globalThis.WaffleProblemMarks = {...P, cells(list, atOf, scale, cell, rank) {
        if (list[0]?.check?.startsWith("band-")) cellBuilds.push(cell);
        return P.cells(list, atOf, scale, cell, rank);
      }};
      try {
        place(31, 2); hit(52); // Prewarm a different band, then record only the checked moves.
        cellBuilds.length = 0;
        place(b.width/2); bandWinners.push(hit(10));
        place(b.width/2 / .95 + 15, .95); bandWinners.push(hit(31));
        place(31, 1.125); bandWinners.push(hit(52));
      } finally { globalThis.WaffleProblemMarks = P; }
      place(31, 32);
      const close = hit(31);
      place(b.width/2);
      const [px,py] = point(10), click = {x:b.left+px,y:b.top+py};
      const items = d.items, iterate = items[Symbol.iterator];
      let walks = 0, priority, beforeGeometry, boxes, labels, afterGeometry;
      items[Symbol.iterator] = function(){walks++;return iterate.call(this);};
      try {
        priority = WaffleProblemHover.over(pane.canvas, click.x, click.y);
        const tooltip = WaffleProblemHover._find(pane,click.x,click.y);
        beforeGeometry = walks;
        labels = tooltip?.entries.map(e => e.objects);
        boxes = tooltip?.boxes.length;
        afterGeometry = walks;
      } finally {delete items[Symbol.iterator];}
      h.redraw(true);
      return {fit, unpainted, cut, repaired, painted, cellBuilds, bandWinners, close, click, priority, beforeGeometry, afterGeometry, boxes, labels};
    });
    const members = ["band-advice","band-tip","band-other"];
    assert.deepEqual(result.fit, {at:[10,10],winner:"band-advice",members});
    assert.deepEqual(result.painted, [result.fit.at], "the shared pick is the one painted diamond");
    assert.equal(result.unpainted, null, "a hidden group member has no independent overview hit");
    assert.deepEqual(result.cut, {at:[31,10],winner:"band-tip",members}, "an onscreen fallback preserves all group members");
    assert.deepEqual(result.repaired, [true,true], "the retained pan repairs both old and new anchors");
    assert.deepEqual(result.bandWinners, [result.fit, result.cut, {at:[52,10],winner:"band-other",members:["band-other"]}]);
    assert.deepEqual(result.cellBuilds, [64,32], "a within-band move reuses membership and a band change rebuilds it");
    assert.deepEqual(result.close, {at:[31,10],winner:"band-tip",members:["band-tip"]});
    assert.ok(result.priority);
    assert.equal(result.boxes, 3);
    assert.deepEqual([result.beforeGeometry,result.afterGeometry], [0,1], "only a card's details resolve board objects, in one traversal");
    assert.deepEqual(result.labels.map(x => x.at(-1)), members, "each entry retains its object/net labels");
    await page.mouse.move(result.click.x, result.click.y);
    const quiet = page.locator("#waffle-problem-card:visible");
    await quiet.waitFor();
    assert.equal(await quiet.locator(".ui-tooltip-head strong").textContent(), "3 problems here");
    assert.deepEqual(await quiet.locator(".ui-tooltip-list strong").allTextContents(),
      ["Board advice", "First grouped tip", "Second grouped tip"]);
    assert.deepEqual(await quiet.locator(".ui-tooltip-value").allTextContents(), [], "a hint has one word, which the heading says");
    // The object under the marker takes the first click; a click on it while selected opens the marker.
    const under = await page.evaluate(({x, y}) => { const h = WaffleNavHost, i = h.hit(h.canvas(), x, y, true)[0]; return i?.id; }, result.click);
    await page.mouse.click(result.click.x, result.click.y);
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), [under]);
    await page.waitForTimeout(550);
    await page.mouse.click(result.click.x, result.click.y);
    await page.locator(".insight-card:visible .ui-section-title").filter({hasText:/^Board advice$/}).waitFor();
    // The card is the library's popover: its head, its footer, one edge all round and no button of its own.
    assert.deepEqual(await page.locator(".insight-card").evaluate(card => {
      const c = getComputedStyle(card);
      return [!!card.querySelector(":scope > .ui-popover-head > .ui-badge[data-tone=insight]"), !!card.querySelector(":scope > .ui-dialog-actions"),
        new Set([c.borderTopWidth, c.borderRightWidth, c.borderBottomWidth, c.borderLeftWidth]).size, card.scrollWidth - card.clientWidth];
    }), [true, true, 1, 0]);
    await page.evaluate(() => WaffleInsightsUI.open(WaffleInsightsUI.current().find(x => x.check === "band-tip")));
    await page.locator(".insight-card:visible .ui-section-title").filter({hasText:/^First grouped tip$/}).waitFor();
    assert.equal(await page.evaluate(() => {
      const p = WaffleNavHost.panes().find(p => p.active), b = p.canvas.getBoundingClientRect();
      const [x,y] = p.view.worldToScreen([31,10]);
      return WaffleInsightsUI.groupAt(p,b.left+x,b.top+y)?.rep.check;
    }), "band-tip", "a pinned member keeps its exact marker anchor");
    // A press on the board away from every marker closes the card (it leaves in the next frame).
    const away = await page.evaluate(() => {
      const p = WaffleNavHost.panes().find(p => p.active), b = p.canvas.getBoundingClientRect();
      for (let y = b.bottom - 20; y > b.top + 20; y -= 15) for (let x = b.left + 20; x < b.right - 20; x += 15)
        if (!WaffleInsightsUI.groupAt(p, x, y)) return {x, y};
      return null;
    });
    assert.ok(away, "a point on the board with no marker");
    await page.mouse.click(away.x, away.y);
    await page.locator(".insight-card").waitFor({state:"hidden"});
    assert.equal(await page.evaluate(() => WaffleInsightsUI.cardFor()), null, "the press let the card go");
    await page.evaluate(() => WaffleInsightsUI.open(WaffleInsightsUI.current().find(x => x.check === "band-tip")));
    await page.locator(".insight-card:visible .ui-section-title").filter({hasText:/^First grouped tip$/}).waitFor();
    // A card opened again before the frame the press's close waits for stays open.
    assert.equal(await page.evaluate(async ({x, y}) => {
      const p = WaffleNavHost.panes().find(p => p.active);
      p.canvas.dispatchEvent(new PointerEvent("pointerdown", {bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true}));
      WaffleInsightsUI.open(WaffleInsightsUI.current().find(x => x.check === "band-tip"));
      for (let n = 0; n < 3; n++) await new Promise(r => requestAnimationFrame(r));
      const card = document.querySelector(".insight-card");
      return !!WaffleInsightsUI.cardFor() && !card.hidden && card.checkVisibility();
    }, away), true, "a card opened again in the press's task is not closed by it");
    await page.locator(".insight-card:visible .ui-close").click();
    await page.locator(".insight-card").waitFor({state:"hidden"});
    assert.deepEqual(errors, []);
    console.log("PASS PCB Insight zoom bands: paint/pick, pan repair, grouped Tip/Advice and pinned members");
  } finally { await page.close(); }
}

// An Insights pass that finds the open card's insight again (same key) with a new via suggestion moves
// the Fix preview, and the focused Fix then applies that suggestion, never the one before. New wording
// rebuilds the card with the focus still on Fix; an insight that is gone closes the card and the
// focus returns to the canvas.
async function cardFollowsPass(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:960}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  try {
    await page.goto(editor);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleInsightsUI");
      WafflePrefs.set(Object.fromEntries(WaffleInsights.enabledChecks("pcb").map(c => ["insights.check." + c.id, false])));
      const track = WaffleNavHost.doc().items.find(x => x.kind === "track" && x.net);
      const fixture = globalThis.viaFixture = {x:20, message:"Add a stitching via here", ran:[], gone:false};
      WaffleInsights.register({id:"via-fixture", kind:"pcb", title:"Via fixture", run:() => {
        if (fixture.gone) return [];
        const x = fixture.x;
        return [{at:[20,10], objects:[track.id], message:fixture.message, fix:{label:"Add via",
          preview:{kind:"via", at:[x,10], diameter:.6}, apply:(doc, _project, _defs, touched) => { fixture.ran.push(x); touched?.push({doc, items:[track]}); }}}];
      }});
      WaffleInsightsUI.schedule({force:true, now:true});
    });
    await page.waitForFunction(() => WaffleInsightsUI.current().some(x => x.check === "via-fixture"));
    const pass = async change => {
      const done = await page.evaluateHandle(change => {
        Object.assign(globalThis.viaFixture, change);
        const before = WaffleInsightsUI.lastPass();
        WaffleInsightsUI.schedule({force:true, now:true});
        return () => WaffleInsightsUI.lastPass() !== before && !WaffleInsightsUI.running();
      }, change);
      await page.waitForFunction(done => done(), done);
    };
    const state = () => page.evaluate(() => {
      const card = WaffleInsightsUI._card(), active = document.activeElement;
      return {open:!!WaffleInsightsUI.cardFor(), previewAt:WaffleInsightsUI.cardFor()?.fix?.preview.at[0], previewOn:card?.dataset.preview === "1",
        focus:active?.matches?.(".insight-card .insight-fix") ? "fix" : active === WaffleNavHost.canvas() ? "canvas" : active?.tagName,
        message:card?.querySelector(".insight-msg")?.textContent, ran:globalThis.viaFixture.ran.slice()};
    });
    const open = async () => {
      await page.evaluate(() => WaffleInsightsUI.open(WaffleInsightsUI.current().find(x => x.check === "via-fixture"), {focus:true}));
      await page.locator(".insight-card:visible .insight-fix").waitFor();
    };
    await open();
    assert.deepEqual(await state(), {open:true, previewAt:20, previewOn:true, focus:"fix", message:"Add a stitching via here", ran:[]});
    await pass({x:24});
    assert.deepEqual(await state(), {open:true, previewAt:24, previewOn:true, focus:"fix", message:"Add a stitching via here", ran:[]},
      "a refreshed suggestion moves the preview and keeps the focus on Fix");
    await page.keyboard.press("Enter");
    assert.deepEqual((await state()).ran, [24], "Enter on the focused Fix applies the suggestion the preview shows");
    await open();
    await pass({x:28, message:"Add a stitching via a little further on"});
    assert.deepEqual(await state(), {open:true, previewAt:28, previewOn:true, focus:"fix", message:"Add a stitching via a little further on", ran:[24]},
      "new wording rebuilds the card in place, focus and preview kept");
    await page.keyboard.press("Enter");
    assert.deepEqual((await state()).ran, [24, 28], "the rebuilt Fix applies the new suggestion");
    await open();
    await pass({gone:true});
    assert.deepEqual(await state(), {open:false, previewAt:undefined, previewOn:false, focus:"canvas", message:"Add a stitching via a little further on", ran:[24, 28]},
      "a card whose insight is gone closes and returns the focus to the canvas");
    assert.deepEqual(errors, []);
    console.log("PASS Insights card follows a pass: preview, Fix action, wording and focus stay in step");
  } finally { await page.close(); }
}

module.exports = async function insightsPolish(browser, {theme = "light", capture, audit} = {}) {
  if (theme === "light") {
    await rotatedMarkers(browser);
    await groupedMarkers(browser);
    await cardFollowsPass(browser);
  }
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(7000);
  try {
    await page.addInitScript(theme => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {
        "appearance.theme": theme, "appearance.animations": "off", "general.startPage": "always"
      }}));
    }, theme);
    await page.goto(editor);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleInsightsUI");
      (await WaffleLazy.need("WafflePrefs")).open("insights");
    });
    const preferences = page.getByRole("dialog", {name: "Preferences", exact: true});
    const todo = preferences.getByRole("switch", {name: "Open sheet to-do", exact: true});
    await todo.waitFor();
    assert.equal(await todo.getAttribute("aria-describedby"), null, "checks without an explanation still render");
    assert.equal(await preferences.locator("#prf-insights-expand").getAttribute("class"), "ui-field");
    await preferences.getByRole("button", {name:"General", exact:true}).click();
    const unitsHelp = preferences.locator("#prf-general-units-help");
    await unitsHelp.waitFor();
    assert.equal(await unitsHelp.locator(".ui-shortcut").count(), Number(!!await page.evaluate(() => WaffleKeymap.hintKey("toggle-units", WaffleNavHost.doc()?.kind))));
    await preferences.getByRole("button", {name:"Close Preferences", exact:true}).click();
    await page.evaluate(async theme => {
      const h = WaffleNavHost;
      WaffleTheme.setPreset(theme);
      const def = {id: "regulator", name: "Bench supply", category: "Voltage regulator", prefix: "U",
        symbol: {shapes: [], pins: [{number: "1", name: "VIN", x: -5, y: 0}, {number: "2", name: "VOUT", x: 5, y: 0},
          {number: "3", name: "GND", x: 0, y: 5}]}};
      const p = Waffle.project("48 V clearance bench", [def]), [sch, pcb] = p.documents;
      sch.name = "Supply"; pcb.name = "Clearance bench";
      const u = {id: "bench regulator", kind: "part", def: def.id, ref: "U1", x: 50, y: 40, angle: 0, pinNets: {}, parameters: {Vout: "48 V"}};
      sch.items = [u, ...Waffle.pins(u, def, "schematic").map((pin, i) =>
        ({id: "label-" + i, kind: "netlabel", text: ["INPUT", "HEATER_SUPPLY", "GND"][i], x: pin.at[0], y: pin.at[1]}))];
      pcb.outline = [[0, 0], [65, 0], [65, 42], [0, 42]];
      const track = (id, net, x, y) => ({id, name: id, kind: "track", net, layer: "Top", width: .4, points: [[x, y], [x + 22, y]]});
      pcb.items = [
        track("heater-1", "HEATER_SUPPLY", 7, 10), track("ground-1", "GND", 7, 11.4), track("logic-1", "5V", 7, 8.6),
        track("heater-2", "HEATER_SUPPLY", 36, 29), track("logic-2", "5V", 36, 30.4), track("ground-2", "GND", 36, 27.6),
        track("heater-3", "HEATER_SUPPLY", 36, 11), track("sense-3", "SENSE", 36, 12.4)
      ];
      await h.replaceProject(p, {force: true, dirty: false});
      h.selectDocument(pcb.id); h.act("insights-panel");
    }, theme);
    const panel = page.locator(".msg-panel:visible");
    const cells = panel.locator("td.msg-net-pair"), details = panel.locator("td.msg-net-pair-child");
    const toggle = panel.getByRole("button", {name: "Show all 2 findings for GND ↔ HEATER_SUPPLY"});
    await toggle.waitFor();
    assert.equal(await panel.getByRole("tab", {name: "Problems"}).getAttribute("aria-selected"), "true");
    assert.deepEqual((await cells.locator("span").allTextContents()).sort(), ["5V ↔ HEATER_SUPPLY", "GND ↔ HEATER_SUPPLY"]);
    assert.equal(await details.count(), 0);
    if (audit) await audit(page, theme + " collapsed Insights groups");
    await panel.getByRole("button", {name: "Layout", exact: true}).click();

    await toggle.focus();
    await page.keyboard.press("Enter");
    const collapse = panel.getByRole("button", {name: "Collapse findings for GND ↔ HEATER_SUPPLY"});
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    assert.equal(await collapse.evaluate(n => n === document.activeElement), true);
    assert.equal(await details.count(), 2);
    if (audit) await audit(page, theme + " expanded Insights findings");
    assert.ok((await details.allTextContents()).every(text => text.includes("48 V from Vout on U1")));
    assert.ok((await details.last().boundingBox())?.width > 100, "expanded rows have room in the default side dock");

    await details.last().click();
    await page.waitForFunction(() => {
      const hosts = WaffleNavHost.selection();
      return hosts.includes("heater-2") || hosts.includes("ground-2") ||
        document.querySelector(".insight-card:not([hidden]) .insight-msg")?.textContent.includes("HEATER_SUPPLY and GND");
    });
    if (capture) {
      await page.evaluate(() => WaffleNavHost.act("move-panel"));
      const move = page.getByRole("dialog", {name: "Move panel", exact: true});
      await move.getByLabel("Panel", {exact: true}).selectOption("messages");
      await move.getByLabel("Destination").selectOption(JSON.stringify({area: "bottom", mode: "end"}));
      await move.getByRole("button", {name: "Move", exact: true}).click();
      await page.locator("#dock-bottom .msg-panel:visible").waitFor();
      await collapse.click();
      await toggle.waitFor();
      await page.locator(".insight-card:visible .ui-close").click();
      await page.evaluate(() => WaffleNavHost.act("fit"));
      await capture(page, "grouped");
      await toggle.click();
      await details.last().click();
      await page.locator(".insight-card:visible .insight-msg").waitFor();
      await capture(page, "expanded");
    }
    const old = await page.evaluate(() => {
      const h = WaffleNavHost, p = h.project(), d = h.doc();
      const found = WaffleInsights.analyze(p, d, h.defs(), {checks: ["creepage"]}).insights;
      return found.map(x => [x.key, x.netPair]);
    });
    assert.equal(old.length, 4);

    await page.evaluate(() => {
      const h = WaffleNavHost, p = h.project(), board = h.doc(), sch = p.documents.find(d => d.kind === "schematic");
      h.selectDocument(sch.id);
      const part = sch.items.find(i => i.kind === "part");
      h.edit(() => { part.parameters.Vout = "12 V"; }, "Edit regulator output", [part]);
      h.selectDocument(board.id);
    });
    await page.waitForFunction(() => WaffleMessages.problems().every(row => row.problem?.check !== "layout.hint.creepage"));
    assert.equal(await page.evaluate(() => {
      const h = WaffleNavHost;
      return WaffleInsights.analyze(h.project(), h.doc(), h.defs(), {checks: ["creepage"]}).insights.length;
    }), 0, "remote voltage edit matches a full recheck");
    await page.evaluate(() => {
      const h = WaffleNavHost, id = h.currentId();
      h.act("undo");
      h.selectDocument(id);
    });
    await page.waitForFunction(() => WaffleMessages.problems().filter(r => r.problem?.check === "layout.hint.creepage").length === 4);
    assert.deepEqual(errors, []);
    console.log("PASS browser Insights: canonical 48 V net pairs, keyboard expansion, locate and cross-sheet voltage undo");
  } finally { await page.close(); }
};
module.exports.rotatedMarkers = rotatedMarkers;

module.exports.groupedMarkers = groupedMarkers;
module.exports.cardFollowsPass = cardFollowsPass;
