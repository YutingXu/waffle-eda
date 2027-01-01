"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function tooltips(browser) {
  const url = pathToFileURL(path.join(__dirname,"../../app/index.html")).href;
  const page = await browser.newPage({viewport:{width:1280,height:840}});
  const errors = [];
  page.on("pageerror", error=>errors.push(error.message));
  page.setDefaultTimeout(5000);
  try {
    await page.clock.install();
    await page.goto(url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => WaffleNavHost.doc().items.length);
    const tip = page.locator("#waffle-tooltip");
    const share = page.locator("#collab-share");
    await share.hover();
    await page.clock.runFor(600);
    assert.equal(await tip.isVisible(),false,"Share already shows its label");
    assert.equal(await share.getAttribute("title"),null);
    assert.ok(await share.getAttribute("aria-label"));
    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.id = "tooltip-controls";
      dialog.innerHTML = '<button id="keyboard-hint" aria-label="Action" aria-describedby="always-description">↓</button>' +
        '<button id="disabled-hint" disabled title="This action is unavailable">Disabled action</button>' +
        '<button id="labelled-hint" title="Next">Next</button>' +
        '<button id="clipped-hint" title="Full action name"><span style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:35px">Full action name</span></button>' +
        '<button id="leave-hint">Other action</button><span id="always-description" hidden>Saved description</span>' +
        '<svg width="24" height="24"><title>Artwork name</title><circle r="8" cx="12" cy="12"/></svg>';
      document.body.append(dialog);
      WaffleNavCommon.shortcutTitle(dialog.querySelector("#keyboard-hint"),"Explain the action","Mod+Shift+P");
      dialog.showModal();
      dialog.querySelector("#leave-hint").focus();
    });
    const first = page.locator("#keyboard-hint"), disabled = page.locator("#disabled-hint");
    await page.waitForFunction(() => !document.querySelector("#keyboard-hint").hasAttribute("title"));
    assert.equal(await page.locator("#tooltip-controls svg title").textContent(),"Artwork name");
    await first.hover();
    await page.clock.runFor(300);
    assert.equal(await tip.isVisible(),false,"cold hover waits for intent");
    await tip.waitFor({state:"visible"});
    assert.match(await tip.textContent(),/Explain the action/);
    assert.equal(await tip.locator("kbd.ui-shortcut").count(),1);
    assert.equal(await first.getAttribute("aria-describedby"),"always-description waffle-tooltip");
    await page.evaluate(() => {
      const control = document.querySelector("#keyboard-hint");
      WaffleNavCommon.shortcutTitle(control,"Updated action","Mod+P");
    });
    await tip.getByText("Updated action",{exact:false}).waitFor();
    await disabled.hover({force:true});
    await tip.waitFor({state:"hidden"});
    assert.equal(await disabled.getAttribute("aria-description"),"This action is unavailable");
    assert.equal(await first.getAttribute("aria-describedby"),"always-description");
    await page.locator("#clipped-hint").hover();
    await tip.getByText("Full action name",{exact:true}).waitFor();
    await page.locator("#labelled-hint").hover();
    await tip.waitFor({state:"hidden"});
    await page.locator("#leave-hint").hover();
    await tip.waitFor({state:"hidden"});
    // The focus that a window takes after the key that opened it asks for no tooltip; a key step to the control does.
    await page.keyboard.press("F9");
    await first.focus();
    await page.waitForTimeout(700);
    assert.equal(await tip.isVisible(),false);
    await first.blur();
    await page.keyboard.press("Tab");
    await first.focus();
    await tip.waitFor({state:"visible"});
    assert.match(await tip.textContent(),/Updated action/);
    assert.equal(await tip.evaluate(n=>n.getAnimations().length),0,"focus-triggered hints have no motion");
    await page.keyboard.press("Escape");
    await tip.waitFor({state:"hidden"});
    assert.equal(await page.locator("#tooltip-controls").evaluate(n=>n.open),false,"a hint costs no Escape: the same press closes the dialog");
    await page.evaluate(() => document.getElementById("tooltip-controls").remove());
    await page.locator('.editor-tabbar [data-action="split-toggle"]').hover();
    await tip.getByText("Split editor right").first().waitFor();
    await page.mouse.move(3,3);
    await tip.waitFor({state:"hidden"});

    await page.emulateMedia({reducedMotion:"reduce"});
    const target = await page.evaluate(() => {
      const nav = WaffleNavHost;
      const d = nav.project().documents.find(row=>row.kind === "pcb");
      nav.selectDocument(d.id);
      nav.setTool("select");
      const example = d.items.find(i=>i.kind === "track" && i.net);
      const net = example.net, point = [200,200];
      const track = {id:"tooltip-short-track",kind:"track",points:[[199,200],[201,200]],layer:example.layer,net,width:.35};
      const neighbour = {...track,id:"tooltip-long-track",points:[[190,201],[210,201]]};
      nav.edit(()=>d.items.push(track,neighbour),"Add hover fixture",[track.id,neighbour.id],{documents:[d.id],items:[track.id,neighbour.id]});
      const view = nav.view(), canvas = nav.canvas().getBoundingClientRect();
      view.restoreCamera({...view.camera(),rotation:0,flipped:false,cx:point[0],cy:point[1],scale:20});
      const [x,y] = view.worldToScreen(point);
      const hit = nav.hit(nav.canvas(),x+canvas.left,y+canvas.top).item;
      if (hit?.id !== track.id) throw Error("Spatial fixture did not hit the short track");
      const original = nav.hit.bind(nav);
      window.tooltipHits = 0;
      nav.hit = (...args) => {window.tooltipHits++; return original(...args);};
      function bounds(row) {
        const [l,t,r,bottom] = WaffleCanvas.schematicArtwork.box(row,d,nav.defs());
        const [left,top] = view.worldToScreen([l,t]), [right,end] = view.worldToScreen([r,bottom]);
        return {left:left+canvas.left,top:top+canvas.top,right:right+canvas.left,bottom:end+canvas.top};
      }
      return {x:x+canvas.left,y:y+canvas.top,label:hit.net || hit.ref || hit.text || hit.kind,
        track:bounds(track),neighbour:bounds(neighbour)};
    });
    await page.mouse.move(target.x-7,target.y);
    await page.mouse.move(target.x,target.y);
    await page.clock.runFor(140);
    assert.equal(await tip.isVisible(),false,"a spatial card waits for a stationary pointer");
    assert.equal(await page.evaluate(()=>window.tooltipHits),0,"no spatial hit work before intent");
    await page.locator(".ui-tooltip.is-card:visible").waitFor();
    assert.ok((await tip.textContent()).includes(target.label));
    const rect = await tip.boundingBox();
    for (const bounds of [target.track,target.neighbour])
      assert.ok(rect.x + rect.width < bounds.left || rect.x > bounds.right ||
        rect.y + rect.height < bounds.top || rect.y > bounds.bottom,"the card stays outside the picked track and its neighbouring net");
    assert.equal(await page.evaluate(()=>window.tooltipHits),1,"only one spatial hit for settled intent");
    assert.ok(await tip.evaluate(n=>n.getAnimations().every(animation=>
      animation.effect.getKeyframes().every(frame=>!frame.transform || frame.transform === "none")
    )),"reduced motion permits a fade and removes translation");
    await page.mouse.move(3,3);
    await tip.waitFor({state:"hidden"});
    await page.emulateMedia({reducedMotion:"no-preference"});
    await page.evaluate(()=>document.documentElement.setAttribute("data-motion","off"));
    await page.mouse.move(target.x,target.y);
    await page.locator(".ui-tooltip.is-card:visible").waitFor();
    assert.equal(await tip.evaluate(n=>n.getAnimations().length),0,"motion Off removes the entry animation");
    // Beta: hover cards stayed put while the camera moved. Any camera change dismisses a canvas card, and it
    // returns only after the pointer moves and rests again: a pan (touch, right-drag, GPU and 2D all move the
    // view), then a wheel zoom at the resting pointer.
    const card = page.locator(".ui-tooltip.is-card");
    await page.evaluate(() => { const nav = WaffleNavHost; nav.view().pan(40,0); nav.redraw(); });
    await card.waitFor({state:"hidden",timeout:1000});
    await page.clock.runFor(600);
    assert.equal(await card.isVisible(),false,"a panned-away card does not come back while the pointer rests");
    await page.evaluate(() => { const nav = WaffleNavHost; nav.view().pan(-40,0); nav.redraw(); });
    await page.mouse.move(target.x+12,target.y); await page.mouse.move(target.x,target.y);
    await card.waitFor({state:"visible"});
    await page.mouse.wheel(0,-120);
    await card.waitFor({state:"hidden",timeout:1000});
    await page.clock.runFor(600);
    assert.equal(await card.isVisible(),false,"a zoomed-away card does not come back while the pointer rests");
    const camera = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleCanvasInput");
      return WaffleNavHost.view().camera();
    });
    const setCamera = camera => page.evaluate(camera => {
      const nav = WaffleNavHost; nav.view().restoreCamera(camera); nav.redraw();
    },camera);
    await page.mouse.move(3,3);
    await page.mouse.move(target.x,target.y);
    await setCamera({...camera,rotation:Math.PI/6});
    await page.clock.runFor(400);
    assert.equal(await card.isVisible(),false,"rotation cancels a pending hover at the resting pointer");
    await setCamera(camera);
    await page.mouse.move(target.x+12,target.y); await page.mouse.move(target.x,target.y);
    await card.waitFor({state:"visible"});
    await setCamera({...camera,flipped:!camera.flipped});
    await card.waitFor({state:"hidden",timeout:1000});
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }

  // Cut text has a tooltip (issue 528): text the library cuts short with an ellipsis shows in full through the one
  // owner (tooltip.js) on hover and keyboard focus here, and on a touch hold below. Text that fits gets none, and a
  // tooltip of the element's own wins. Gallery specimens, narrowed until they cut.
  const narrow = async () => {
    await WaffleLazy.need("WaffleTooltip"); // the workbench loads it (editor.js prepareWorkbench); the gallery alone does not
    const row = document.querySelector("#ui-row .ui-list .ui-row"), fix = (node, width) => { node.style.flex = "none"; node.style.inlineSize = width; };
    fix(row.closest(".ui-list"), "96px");
    row.tabIndex = 0; // a list's roving focus, as its owner gives it
    row.id = "cut-row";
    fix(document.querySelector("#ui-toast .ui-status-line"), "64px");
    fix(document.querySelector("#ui-select select.ui-field"), "72px");
    row.scrollIntoView({block:"center",behavior:"instant"});
    // The cut parts in full; a cut detail reads with its title.
    const [title, detail] = [".ui-row-title", ".ui-row-detail"].map(s => row.querySelector(s)), cut = n => n.scrollWidth > n.clientWidth + 1;
    return [(cut(title) || cut(detail)) && title.textContent, cut(detail) && detail.textContent].filter(Boolean).join(" · ");
  };
  const gallery = await browser.newPage({viewport:{width:1280,height:840}});
  try {
    await gallery.goto(url + "#ui-gallery");
    await gallery.waitForFunction(() => document.querySelector(".ui-gallery") && !document.querySelector("dialog.sp-dialog[open]"));
    const cut = await gallery.evaluate(narrow), tip = gallery.locator("#waffle-tooltip");
    assert.match(cut, /^Sensor board/, "the narrowed row cuts its title");
    // In view first, at once and away from the pointer: the gallery scrolls smoothly, and a scroll that lands
    // after the pointer arrives dismisses the pending tooltip.
    const reach = async target => {
      await gallery.mouse.move(3,3);
      await target.evaluate(n => new Promise(r => { n.scrollIntoView({block:"center",behavior:"instant"}); requestAnimationFrame(() => requestAnimationFrame(r)); }));
      await target.hover();
    };
    const shows = async (target, text, why) => {
      await reach(target);
      await gallery.waitForFunction(text => { const t = document.getElementById("waffle-tooltip"); return t && !t.hidden && t.textContent === text; }, text)
        .catch(async () => assert.fail(why + ": tooltip " + JSON.stringify(await tip.isVisible() && await tip.textContent())));
      assert.equal(await target.evaluate(n => WaffleTooltip.text(n)), text, why + ": the owner says the same to tests");
    };
    const quiet = async (target, why) => {
      await reach(target);
      await gallery.waitForTimeout(700);
      assert.equal(await tip.isVisible(), false, why);
    };
    const row = gallery.locator("#cut-row");
    await shows(row, cut, "hover on a cut row shows its title and detail in full");
    await quiet(gallery.locator("#ui-row [role=tree] .ui-row").last(), "a row whose text fits has no tooltip");
    await shows(gallery.locator("#ui-toast .ui-status-line").first(), "Saved 2 minutes ago", "a cut status line");
    await shows(gallery.locator("#ui-select select.ui-field").first(), "Millimetres", "a closed select too narrow for its value");
    // An ellipsis takes the last letters of a text a third of a pixel too wide for its box; one that has just its room shows whole.
    assert.deepEqual(await gallery.evaluate(() => {
      const tab = document.createElement("button"), name = document.createElement("span"), range = document.createRange();
      tab.className = "ui-tab"; name.textContent = "Properties"; tab.append(name); document.body.append(tab);
      name.style.cssText = "display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
      range.selectNodeContents(name);
      const {width} = range.getBoundingClientRect(), texts = [0, 1 / 3].map(lack => { name.style.width = width - lack + "px"; return WaffleTooltip.text(tab); });
      tab.remove();
      return texts;
    }), ["", "Properties"], "a name cut by a fraction of a pixel has its tooltip");
    await shows(gallery.locator("#ui-prop-row [data-clip]"), "Waffle standard parts · passive components · thick-film chip resistors, 0402", "a cut property value");
    await row.evaluate(r => { r.dataset.tooltip = "Its own words"; });
    await shows(row, "Its own words", "a tooltip of the row's own wins over its cut text");
    await row.evaluate(r => { delete r.dataset.tooltip; });
    await gallery.mouse.move(3,3);
    await tip.waitFor({state:"hidden"});
    await gallery.keyboard.press("Tab");
    await row.focus();
    await gallery.waitForFunction(text => { const t = document.getElementById("waffle-tooltip"); return !t.hidden && t.textContent === text; }, cut);
    assert.equal(await row.getAttribute("aria-describedby"), null, "cut text is already the row's name, not a description");
    await gallery.keyboard.press("Escape");
    await tip.waitFor({state:"hidden"});

    // Library tables in a fixed fixture: a cut cell; the same cell in a surface that opts out; a column's resize
    // grip, which is not the header's text; only drawn text (never aria-hidden or display:none spans); no field value.
    await gallery.evaluate(() => {
      const box = document.createElement("div"), cell = 'style="max-inline-size:80px"';
      box.id = "cut-fixture";
      box.style.cssText = "position:fixed;inset-block-start:120px;inset-inline-start:520px;z-index:900;background:var(--surface);inline-size:260px";
      box.innerHTML = `<table class="ui-table" style="table-layout:fixed;inline-size:240px"><colgroup><col style="inline-size:120px"><col style="inline-size:120px"></colgroup>
        <tr><th id="cut-head" style="position:relative">Manufacturer Part Number<span class="ui-sheet-resize" style="position:absolute;inset-block:0;inset-inline-end:0;inline-size:10px"></span></th>
          <td id="cut-cell" ${cell}>Thick-film chip resistor 0402</td></tr>
        <tr><td id="cut-hidden" ${cell}><span>Drawn words that run long</span><span aria-hidden="true"> SECRET-A</span><span style="display:none"> SECRET-B</span></td>
          <td id="cut-secret"><input type="password" value="hunter2-hunter2-hunter2-hunter2" style="inline-size:100%"></td></tr></table>
        <table class="ui-table" data-no-cut-tooltip style="table-layout:fixed;inline-size:120px"><tr><td id="cut-quiet">Messages keep their own long line</td></tr></table>`;
      document.body.append(box);
    });
    assert.deepEqual(await gallery.evaluate(() => ["#cut-head", "#cut-cell", "#cut-hidden", "#cut-quiet"].filter(s => { const n = document.querySelector(s); return n.scrollWidth > n.clientWidth + 1; })),
      ["#cut-head", "#cut-cell", "#cut-hidden", "#cut-quiet"], "every fixture cell is cut");
    await shows(gallery.locator("#cut-cell"), "Thick-film chip resistor 0402", "a cut table cell");
    await quiet(gallery.locator("#cut-quiet"), "a cut cell inside a [data-no-cut-tooltip] surface stays quiet");
    assert.equal(await gallery.locator("#cut-quiet").evaluate(n => WaffleTooltip.text(n)), "");
    await quiet(gallery.locator("#cut-head .ui-sheet-resize"), "a resize grip is not its header's text");
    await shows(gallery.locator("#cut-head"), "Manufacturer Part Number", "the header's own text still shows when cut");
    await shows(gallery.locator("#cut-hidden"), "Drawn words that run long", "only drawn text, never aria-hidden or display:none text");
    assert.deepEqual(await gallery.evaluate(() => ["#cut-secret", "#cut-secret input"].map(s => WaffleTooltip.text(document.querySelector(s)))), ["", ""], "a password field is never read");

    // A cut text that changes while it shows is followed: new text replaces it, text that fits hides it.
    const status = gallery.locator("#ui-toast .ui-status-line").first();
    await shows(status, "Saved 2 minutes ago", "a cut status line before it changes");
    await status.evaluate(n => { n.querySelector(".ui-status-text").textContent = "Counting matches in every sheet"; });
    await gallery.waitForFunction(() => { const t = document.getElementById("waffle-tooltip"); return !t.hidden && t.textContent === "Counting matches in every sheet"; });
    await status.evaluate(n => { n.querySelector(".ui-status-text").textContent = "OK"; });
    await tip.waitFor({state:"hidden"});

    await gallery.goto(url);
    await gallery.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await gallery.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await gallery.evaluate(() => WaffleNavHost.act("licenses"));
    const licence = gallery.locator(".about-third-party tr", {hasText:"DejaVu Sans"}).locator("td").last();
    await licence.waitFor();
    // Scrolling during the dialog's opening animation can cause another scroll on hover and dismiss the tip.
    await licence.evaluate(n => Promise.allSettled(n.closest("dialog").getAnimations().map(a => a.finished)));
    await shows(licence, await licence.textContent() + "\napp/shared/pdf-fonts/vendor/DEJAVU-LICENSE", "the full licence and its source file are both readable");
    await licence.evaluate(n => n.closest("dialog").close());
    await licence.waitFor({state:"detached"});

    // A list that keeps the focus (Quick Search): the tooltip is for the row the last input went to, a key or the
    // pointer, also when that input scrolled the list, and never for what a key moves under a resting pointer.
    await gallery.evaluate(() => WaffleNavHost.act("search"));
    const palette = gallery.locator("dialog#palette"), field = palette.getByRole("combobox"), options = palette.getByRole("option");
    await palette.evaluate(n => { n.style.inlineSize = "360px"; }); // long details, narrowed until they cut
    await field.fill("pin");
    await gallery.waitForFunction(() => [...document.querySelectorAll("#palette .nav-palette-detail")].filter(n => n.scrollWidth > n.clientWidth + 1).length > 3);
    const active = () => field.evaluate(n => {
      const row = document.getElementById(n.getAttribute("aria-activedescendant"));
      return {i: +row.dataset.i, text: WaffleTooltip.text(row), scroll: row.closest("[role=listbox]").scrollTop};
    });
    const now = () => gallery.evaluate(() => { const t = document.getElementById("waffle-tooltip"); return t.hidden ? "" : t.textContent; });
    let scroll = 0, followed = 0;
    for (let i = 0; i < 24 && followed < 2; i++) {
      await gallery.keyboard.press("ArrowDown");
      await gallery.waitForTimeout(700);
      const row = await active();
      assert.equal(await now(), row.text, "a key shows the active row's text, only while it is cut");
      if (row.text && row.scroll !== scroll) followed++;
      scroll = row.scroll;
    }
    assert.equal(followed, 2, "two cut rows that the key scrolled into view");
    for (let i = 0; i < 8; i++) { await gallery.keyboard.down("ArrowUp"); assert.equal(await now(), "", "nothing while a key is held"); }
    await gallery.keyboard.up("ArrowUp");
    // The first two rows are cut and the third is not, in whichever order the results came.
    await palette.getByRole("listbox").evaluate(n => { n.scrollTop = 0; });
    const names = palette.locator(".nav-palette-label"), pointed = options.nth(1);
    await palette.locator('[role=option][data-i="0"]').waitFor();
    await names.evaluateAll(list => list.slice(0,3).forEach((n,i) => {
      n.textContent = i < 2 ? "Name " + i + " is far too long for a list as narrow as this one" : "Fits";
      n.parentElement.replaceChildren(n);
    }));
    const listed = await pointed.evaluate(n => WaffleTooltip.text(n));
    assert.ok(listed, "the row under the pointer is cut");
    await gallery.waitForTimeout(100);
    await pointed.hover();
    await gallery.waitForTimeout(700);
    assert.equal(await now(), listed, "the pointer shows the row under it");
    await gallery.keyboard.press("ArrowDown");
    await gallery.waitForTimeout(700);
    assert.equal((await active()).i, 2);
    assert.equal(await now(), "", "a key that moves on to a row that is not cut leaves no tooltip");
    const at = await pointed.boundingBox();
    await gallery.mouse.move(at.x + at.width / 2 + 6, at.y + at.height / 2);
    await gallery.waitForTimeout(700);
    assert.equal(await now(), listed, "the pointer that moves again shows the row under it, though it never left the row");
    await gallery.mouse.move(3,3);
    await pointed.hover();
    await pointed.evaluate(n => { n.closest("[role=listbox]").scrollTop = 6; }); // as the list does when its preview opens
    await gallery.waitForTimeout(800);
    assert.equal(await now(), listed, "a row that moves under the pointer that chose it keeps its tooltip");
    for (const [step, key] of [["ArrowUp", "ArrowLeft"], ["ArrowDown", "x"]]) {
      await field.press(step);
      await gallery.waitForTimeout(700);
      assert.match(await now(), /^Name/, "a key shows the active row's text again");
      await field.press(key);
      await gallery.waitForTimeout(700);
      assert.equal(await now(), "", "moving the caret or typing asks for no tooltip: " + key);
    }
    await gallery.keyboard.press("Escape");

    const keys = ["F7", "F8", "F9"];
    await gallery.evaluate(keys => {
      WaffleKeymap.setBindings("save", keys.map(key => ({key, when:"pcb && !placing && !routing && selection"})));
      WaffleNavHost.act("keyboard-shortcuts");
    }, keys);
    const save = gallery.locator('.km-table [data-command="save"]'), back = gallery.locator('.km-table [data-command="route-back"]'), place = back.locator(".km-place");
    await save.waitFor();
    const rows = await gallery.locator('.km-table tr:is([data-command="save"],[data-more="save"])').evaluateAll(all => all.map(tr => [tr.querySelector(".ui-shortcut-edit").getAttribute("aria-label"), tr.getBoundingClientRect().height]));
    assert.equal(rows.length, keys.length, "each shortcut has its own row");
    rows.forEach(([label, height], n) => { assert.ok(label.includes(keys[n]), label); assert.equal(height, rows[0][1], "every row is as tall as the others"); });
    // The place shows whole on its button, so the full rule is the tooltip of what stands around it, also for the grey words.
    const rule = "While routing or while drawing corners";
    assert.ok(await place.locator(".km-rule").evaluate(n => n.scrollWidth > n.clientWidth), "long words are cut");
    for (const ask of [() => place.locator("button").hover(), () => place.locator(".km-rule").hover(), async () => { await back.locator(".ui-chip-remove").focus(); await gallery.keyboard.press("Tab"); }]) {
      await gallery.mouse.move(2, 2); await gallery.waitForTimeout(150); assert.equal(await now(), ""); await ask(); await gallery.waitForTimeout(900);
      assert.equal(await now(), rule, "the tooltip of a place has the whole rule");
    }
  } finally { await gallery.close(); }

  const context = await browser.newContext({hasTouch:true,isMobile:true,viewport:{width:480,height:800}});
  try {
    const touchPage = await context.newPage();
    await touchPage.clock.install();
    await touchPage.goto(url);
    await touchPage.getByRole("button",{name:"Continue to editor",exact:true}).click();
    await touchPage.evaluate(() => {
      const b = document.createElement("button");
      b.style.position = "fixed"; b.style.top = "300px"; b.style.left = "70px"; b.style.zIndex = "500";
      b.id = "hold-hint"; b.textContent = ""; b.title = "Touch description"; b.style.minWidth = b.style.minHeight = "44px";
      b.onclick = () => b.dataset.tapped = "yes";
      document.body.append(b);
    });
    const touch = await context.newCDPSession(touchPage), button = touchPage.locator("#hold-hint");
    await button.tap({trial:true}); // The closing Welcome sheet releases the hit target before the real hold.
    const box = await button.boundingBox();
    const point = {x:box.x+box.width/2,y:box.y+box.height/2};
    const touchTip = touchPage.locator("#waffle-tooltip");
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await touchTip.waitFor({state:"visible"});
    assert.equal(await touchTip.textContent(),"Touch description");
    assert.equal(await touchTip.evaluate(n=>n.getAnimations().length),0,"touch holding has no hover motion");
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    assert.equal(await button.getAttribute("data-tapped"),null,"a held control does not activate");
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    assert.equal(await button.getAttribute("data-tapped"),"yes","an ordinary tap still activates");
    await button.evaluate(b => { b.textContent = "Labelled"; b.title = "Labelled"; delete b.dataset.tapped; });
    const updated = await button.boundingBox();
    const labelled = {x:updated.x+updated.width/2,y:updated.y+updated.height/2};
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[labelled]});
    await touchPage.clock.runFor(600);
    assert.equal(await touchTip.isVisible(),false,"a labelled touch control has no tooltip");
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[labelled]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    assert.equal(await button.getAttribute("data-tapped"),"yes","a labelled control still receives its normal tap");

    const touchGallery = await context.newPage();
    await touchGallery.goto(url + "#ui-gallery");
    await touchGallery.waitForFunction(() => document.querySelector(".ui-gallery") && !document.querySelector("dialog.sp-dialog[open]"));
    assert.match(await touchGallery.evaluate(narrow), /^Sensor board/, "the held row is cut");
    const hold = await context.newCDPSession(touchGallery), heldTip = touchGallery.locator("#waffle-tooltip");
    // A hold shows cut text only where it did before (a property row here); on a row, cut or not, a hold belongs to
    // the surface (its menu, a drag), and the tap after it is not swallowed.
    const holdOn = async (locator, wait) => {
      await locator.evaluate(n => n.scrollIntoView({block:"center",behavior:"instant"}));
      const b = await locator.boundingBox();
      await hold.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:b.x+b.width/2,y:b.y+b.height/2}]});
      if (wait) await heldTip.waitFor({state:"visible"}); else await touchGallery.waitForTimeout(800);
      const shown = await heldTip.isVisible() && await heldTip.textContent();
      await hold.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      return shown;
    };
    assert.equal(await holdOn(touchGallery.locator("#ui-prop-row [data-clip]"), true), "Waffle standard parts · passive components · thick-film chip resistors, 0402", "a hold on a cut property value shows it in full");
    await heldTip.waitFor({state:"hidden",timeout:3000});
    assert.equal(await holdOn(touchGallery.locator("#cut-row"), false), false, "a hold on a cut row shows nothing, as before");
    assert.equal(await holdOn(touchGallery.locator("#ui-row [role=tree] .ui-row").last(), false), false, "a hold on a row whose text fits shows nothing");

    // Where main showed a repeat title on a hold (Library rows, Constraint Manager cells), a hold still shows the
    // cut text, and nothing while it fits.
    const site = await context.newPage(), siteHold = await context.newCDPSession(site), siteTip = site.locator("#waffle-tooltip");
    await site.goto(url);
    await site.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await site.waitForFunction(() => WaffleNavHost.doc().items.length && globalThis.WaffleTooltip);
    const holdSite = async (locator, wait) => {
      const b = await locator.boundingBox();
      await siteHold.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:b.x+b.width/2,y:b.y+b.height/2}]});
      if (wait) await siteTip.waitFor({state:"visible"}); else await site.waitForTimeout(800);
      const shown = await siteTip.isVisible() && await siteTip.textContent();
      await siteHold.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      if (shown) await siteTip.waitFor({state:"hidden",timeout:3000});
      return shown;
    };
    const libraryCut = await site.evaluate(async () => {
      await WaffleLazy.need("WaffleLibrary");
      const def = WaffleNavHost.project().library.find(d => d.name), list = document.createElement("div");
      list.className = "ui-list"; list.id = "held-library"; list.setAttribute("role", "tree");
      list.style.cssText = "position:fixed;inset-block-start:160px;inset-inline-start:20px;z-index:900;inline-size:190px;background:var(--surface)";
      list.append(WaffleLibraryRows.componentRow({def, facts:{prefix:"U", pkg:"SOT-23-5", pins:5}}));
      document.body.append(list);
      return WaffleTooltip.text(list.firstElementChild);
    });
    assert.ok(libraryCut, "the narrowed Library row is cut");
    const libraryRow = site.locator("#held-library .lib-row");
    assert.equal(await holdSite(libraryRow, true), libraryCut, "a hold on a cut Library row shows it in full");
    await site.locator("#held-library").evaluate(n => { n.style.inlineSize = "640px"; });
    assert.equal(await holdSite(libraryRow, false), false, "a hold on a Library row that fits shows nothing");
    await site.locator("#held-library").evaluate(n => n.remove());
    await site.evaluate(() => WaffleNavHost.act("constraints"));
    const manager = site.locator(".cm-tool:has(.cm-search)");
    await manager.waitFor();
    // The grid repaints its rows, so the cell is found again by row key and column after the column narrows.
    const at = await manager.evaluate(d => {
      const td = [...d.querySelectorAll("td[data-c]")].find(n => n.textContent.trim().length > 4 && !n.children.length);
      const table = td.closest("table"), col = table.querySelectorAll("col")[td.cellIndex];
      table.style.width = parseFloat(table.style.width) - parseFloat(col.style.width) + 28 + "px";
      col.style.width = "28px";
      td.scrollIntoView({block:"center",inline:"start",behavior:"instant"});
      return {key: td.parentElement.dataset.key, c: td.dataset.c};
    });
    await site.waitForTimeout(300);
    const cell = await manager.evaluate((d, at) => {
      const td = [...d.querySelectorAll("tr")].find(tr => tr.dataset.key === at.key)?.querySelector(`td[data-c="${at.c}"]`);
      const b = td.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
      const under = d.ownerDocument.elementFromPoint(x, y);
      return {text: td.textContent, cut: td.scrollWidth > td.clientWidth + 1, under: under === td, x, y, seen: under?.outerHTML.slice(0, 80), vw: innerWidth};
    }, at);
    assert.deepEqual({cut: cell.cut, under: cell.under}, {cut: true, under: true}, "the Constraint Manager cell is cut and under the finger " + JSON.stringify(cell));
    await siteHold.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:cell.x,y:cell.y}]});
    await siteTip.waitFor({state:"visible"});
    // The tooltip writes the cell's non-breaking space before its unit as a space.
    assert.equal(await siteTip.textContent(), cell.text.replace(/\u00a0/g, " "), "a hold on a cut Constraint manager cell shows it in full");
    await siteHold.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await site.close();
  } finally { await context.close(); }
  console.log("PASS tooltip cold/warm timing, dynamic labels, keycaps, native dialogs, disabled controls, keyboard, cut text, protected canvas placement, reduced motion and real touch");
};
