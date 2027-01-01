"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {textReaderSource} = require("../support/field-text-alignment.cjs");

const appURL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const focused = node => node.evaluate(el => el === document.activeElement);
const labels = node => node.evaluate(el => [...el.querySelectorAll("button")].map(button => button.textContent));

module.exports = async function uiKit(browser) {
  for (const [platform, preset, touch] of [["MacIntel", "dark", false], ["Win32", "light", false], ["Linux x86_64", "dark", true]]) {
    const page = await browser.newPage({hasTouch:touch, viewport:{width:touch ? 390 : 1200, height:800}, reducedMotion:"reduce"});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, "platform", {value:platform});
      Object.defineProperty(navigator, "userAgentData", {value:undefined});
    }, platform);
    try {
      await page.goto(appURL, {waitUntil:"domcontentloaded"});
      const analysisTable = await page.evaluate(async () => {
        const kit = await WaffleLazy.need("WaffleUIKit");
        const table = kit.analysisTable(["Net", "Limit"], [], () => { throw Error("No row renderer for an empty table."); },
          {tableClass:"analysis-table", empty:"No results."}).querySelector("table");
        return {columns:[...table.tHead.rows[0].cells].map(cell => [cell.textContent, cell.scope]),
          empty:[table.tBodies[0].rows[0].cells[0].colSpan,table.tBodies[0].rows[0].textContent]};
      });
      assert.deepEqual(analysisTable,{columns:[["Net","col"],["Limit","col"]],empty:[2,"No results."]});
      const ownership = await page.evaluate(theme => {
        document.documentElement.dataset.theme = theme;
        const {el, elementIn, elWithAttributes} = WaffleNavCommon;
        const body = el("label", "Project name", "ui-field-row");
        const input = elWithAttributes("input", null, "ui-field", {"data-empty":null}, {omitNull:true});
        input.value = "Schematic";
        body.append(input);
        const actions = [
          {label:"Delete", variant:"danger", default:false, size:"sm"},
          {label:"Cancel", variant:"quiet"},
          {label:"Save", primary:true, size:"lg", run:d => { d.dataset.attempted = "true"; return false; }}
        ];
        window.kit = WaffleShell.dialog({title:"Project options", body:[body], actions, sheet:true});
        const other = document.implementation.createHTMLDocument();
        const literal = elementIn(other, "span", "<b>Title</b>", "warning");
        return {other:literal.ownerDocument===other, html:literal.innerHTML, attached:literal.isConnected, absent:!input.hasAttribute("data-empty")};
      }, preset);
      assert.deepEqual(ownership, {other:true, html:"&lt;b&gt;Title&lt;/b&gt;", attached:false, absent:true});
      const dlg = page.getByRole("dialog", {name:"Project options"});
      const field = dlg.getByRole("textbox", {name:"Project name"});
      const foot = dlg.locator(".ui-dialog-actions");
      assert.ok(await focused(field));
      // The primary action ends the row on every platform.
      assert.deepEqual(await labels(foot), ["Delete", "Cancel", "Save"]);
      const presentation = await dlg.evaluate(root => {
        const reference = document.createElement("i");
        root.append(reference);
        const color = name => {
          reference.style.color = "var(" + name + ")";
          return getComputedStyle(reference).color;
        };
        reference.style.boxShadow = "var(--elev-3)";
        const css = getComputedStyle(root);
        const result = {
          sheet:root.classList.contains("ui-sheet"),
          radius:css.borderRadius === css.getPropertyValue("--r-lg"),
          surface:css.backgroundColor === color("--surface"),
          elevation:css.boxShadow === getComputedStyle(reference).boxShadow,
          padding:css.paddingTop === css.getPropertyValue("--s-16") && css.paddingInlineStart === css.getPropertyValue("--s-24"),
          fills:[...root.querySelectorAll(".ui-button")].every(node => {
            const token = {primary:"--primary", danger:"--danger-fill"}[node.dataset.variant];
            return getComputedStyle(node).backgroundColor === (token ? color(token) : "rgba(0, 0, 0, 0)");
          }),
          sizes:Object.fromEntries([...root.querySelectorAll(".ui-button")].map(node => [node.textContent, node.getBoundingClientRect().height]))
        };
        reference.remove();
        return result;
      });
      assert.deepEqual(presentation, {
        sheet:true, radius:true, surface:true, elevation:true, padding:true, fills:true,
        sizes:{Delete:touch ? 28 : 20, Cancel:touch ? 28 : 24, Save:28}
      });
      await field.press("Shift+Tab");
      assert.ok(await focused(dlg.getByRole("button", {name:"Save"})));
      await page.keyboard.press("Tab");
      assert.ok(await focused(field));
      await field.press("Enter");
      assert.equal(await dlg.getAttribute("data-attempted"), "true");
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => window.kit.done), null);

      await page.evaluate(() => {
        const actions = [{label:"Delete", variant:"danger", default:false}, {label:"Cancel"}];
        window.kit = WaffleShell.dialog({title:"Confirm removal", actions});
      });
      const confirm = page.getByRole("dialog", {name:"Confirm removal"});
      assert.ok(await focused(confirm.getByRole("button", {name:"Cancel"})));
      await confirm.getByRole("button", {name:"Cancel"}).click();
      assert.equal(await page.evaluate(() => window.kit.done), "Cancel");
      // A primary that is unavailable at opening (an export being prepared) takes the focus from the dismiss once it is
      // ready, so Enter presses the blue button; not when the person has moved, and never one that destroys something.
      for (const [name, primary, moved, expected] of [["ready", {}, false, "Export"], ["moved", {}, true, "Cancel"],
        ["final", {variant:"danger"}, false, "Cancel"], ["no default", {default:false}, false, "Cancel"]]) {
        await page.evaluate(primary => {
          window.late = {label:"Export", role:"primary", disabled:true, ...primary};
          window.kit = WaffleShell.dialog({title:"Export project", actions:[{label:"Preview", role:"utility"}, {label:"Cancel", role:"dismiss"}, window.late]});
        }, primary);
        const late = page.getByRole("dialog", {name:"Export project"});
        assert.ok(await focused(late.getByRole("button", {name:"Cancel"})), name + ": the focus waits on Cancel");
        if (moved) { await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab"); }
        await page.evaluate(async () => { window.late.button.disabled = false; await null; });
        await page.keyboard.press("Enter");
        assert.equal(await page.evaluate(() => window.kit.done), expected, name + ": what Enter answers");
      }
      if (platform === "MacIntel") {
        await page.locator('dialog.sp-dialog[open] [data-start-action="demo"]').click();
        await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
        await page.evaluate(() => { WaffleNavHost.act("rule-sets"); });
        const rules = page.locator("dialog.rset-dialog[open]");
        await rules.getByRole("button", {name:"New rule set", exact:true}).click();
        await rules.getByRole("textbox", {name:"Rule set name"}).fill("Board rule fixture");
        await page.keyboard.press("Enter");
        await rules.getByRole("option", {name:/Board rule fixture/, selected:true}).waitFor();
        // A set named in the presets keeps the focus on its row; Close while a name is open saves nothing.
        await rules.getByRole("tab", {name:/Fab and library presets/}).click();
        const saveSet = rules.getByRole("button", {name:"Save board rules…", exact:true}), setName = rules.getByRole("textbox", {name:"Rule set name"});
        const saved = () => page.evaluate(() => (WaffleNavHost.project().ruleSets?.sets || []).map(set => set.name));
        await saveSet.click(); await setName.fill("Preset fixture"); await page.keyboard.press("Enter");
        assert.ok(await focused(rules.getByRole("option", {name:/Preset fixture/, selected:true})), "the saved set has the focus");
        await saveSet.click(); await setName.fill("Unwanted");
        await rules.locator("[data-ui-dismiss]").click(); await rules.waitFor({state:"detached"});
        assert.deepEqual(await saved(), ["Preset fixture"], "Close is no answer to the name");
      }
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }

  const page = await browser.newPage();
  try {
    await page.goto(appURL, {waitUntil:"domcontentloaded"});
    await page.evaluate(() => {
      const d = document.createElement("dialog");
      d.innerHTML = `<h2>Form controls</h2>
        <form>
          <label class="ui-field-row">Name<input class="ui-field" required></label>
          <label class="ui-checkbox-row"><input class="ui-checkbox" type="checkbox">Remember</label>
          <div class="ui-tabs" role="tablist" aria-label="Views">
            <button class="ui-tab" type="button" role="tab" aria-selected="true">First</button>
            <span class="ui-tab-wrap" role="presentation">
              <button class="ui-tab" type="button" role="tab" aria-selected="false" tabindex="-1">Second</button>
              <button type="button" aria-label="Close Second">×</button>
            </span>
          </div>
          <div class="ui-segmented" role="radiogroup" aria-label="Units">
            <label class="ui-segment"><input type="radio" name="unit" checked>Metric</label>
            <label class="ui-segment"><input type="radio" name="unit">Imperial</label>
          </div>
          <footer><span class="ui-dialog-status">Ready</span><button type="submit" data-variant="primary">Apply</button></footer>
        </form>`;
      const tabs = [...d.querySelectorAll("[role=tab]")];
      tabs.forEach(tab => tab.onclick = () => tabs.forEach(item => item.setAttribute("aria-selected", String(item === tab))));
      d.querySelector("form").onsubmit = event => { event.preventDefault(); d.close("submitted"); };
      window.kit = d;
      WaffleShell.openDialog(d, {actions:d.querySelector("footer"), onClose:() => {window.formDisposed=!d.isConnected;}});
    });
    const engineering = await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), values = [];
      const input = K.nullableNumber(null, value => values.push(value), {label:"Thermal rise", min:0});
      const row = K.analysisField("Thermal rise", input, "°C rise", "");
      window.kit.append(row);
      for (const value of ["0", ""]) {
        input.value = value;
        input.dispatchEvent(new Event("change", {bubbles:true}));
      }
      const actual = {values, element:row.querySelector("input") === input, label:input.getAttribute("aria-label"),
        min:input.min, step:input.step, unit:input.dataset.numericUnit};
      row.remove();
      return actual;
    });
    assert.deepEqual(engineering, {values:[0,null], element:true, label:"Thermal rise", min:"0", step:"any", unit:"Δ°C"});

    const form = page.getByRole("dialog", {name:"Form controls"});
    const field = form.getByRole("textbox", {name:"Name"});
    const status = form.locator(".ui-dialog-status"), tip = page.getByRole("tooltip");
    const longStatus = "Checking project files. ".repeat(25).trim();
    await status.hover();
    assert.equal(await status.evaluate(node => WaffleLazy.need("WaffleTooltip").then(owner => owner.text(node))), "", "short status needs no tooltip");
    await status.evaluate((node, text) => { node.textContent = text; }, longStatus);
    await field.hover();
    await status.hover();
    await tip.waitFor();
    assert.equal(await tip.textContent(), longStatus, "truncated status expands on the first hover");
    const first = form.getByRole("tab", {name:"First"}), second = form.getByRole("tab", {name:"Second"});
    const indicator = node => node.evaluate(el => {
      const style = getComputedStyle(el, "::after");
      return {edge:style.insetBlockEnd, size:style.blockSize};
    });
    const unwrapped = await indicator(first);
    assert.deepEqual(unwrapped, {edge:"0px", size:"2px"});
    await first.press("ArrowRight");
    assert.ok(await focused(second));
    assert.equal(await second.getAttribute("aria-selected"), "true");
    assert.equal(await first.getAttribute("tabindex"), "-1");
    assert.equal(await second.evaluate(node => getComputedStyle(node, "::after").content), "none");
    assert.deepEqual(await indicator(form.locator(".ui-tab-wrap")), unwrapped);
    await second.press("Home");
    assert.ok(await focused(first));
    const metric = form.getByRole("radio", {name:"Metric"});
    await metric.press("ArrowRight");
    assert.ok(await form.getByRole("radio", {name:"Imperial"}).isChecked());
    const remember = form.getByRole("checkbox", {name:"Remember"});
    await remember.press("Space");
    assert.ok(await remember.isChecked());

    await form.evaluate(d => {
      const opener = document.createElement("button");
      opener.type = "button"; opener.textContent = "More details";
      window.detailOpener = opener;
      window.detailClosures = 0;
      opener.onclick = () => {
        const details = document.createElement("dialog");
        details.innerHTML = '<h2>Details</h2><button type="button">Close</button>';
        const close = details.querySelector("button");
        close.onclick = () => details.close();
        WaffleShell.openDialog(details, {initialFocus:close, onClose:() => {window.detailClosures++;}});
      };
      d.append(opener);
    });
    const opener = form.getByRole("button", {name:"More details"});
    const details = page.getByRole("dialog", {name:"Details"});
    await opener.click();
    await details.waitFor();
    assert.ok(await focused(details.getByRole("button", {name:"Close"})));
    // Only the topmost modal dims the window, in every theme; closing it gives the one under it its backdrop back.
    const clear = "rgba(0, 0, 0, 0)";
    const backdrops = () => page.evaluate(() => {
      const root = document.documentElement, theme = root.dataset.theme;
      try {
        return ["dark", "light", "hc", "classic"].map(name => {
          root.dataset.theme = name;
          return [...document.querySelectorAll("dialog")].filter(d => d.matches(":modal")).map(d => getComputedStyle(d, "::backdrop").backgroundColor);
        });
      } finally { root.dataset.theme = theme; }
    });
    for (const [under, top] of await backdrops()) {
      assert.equal(under, clear, "the covered modal paints no backdrop");
      assert.notEqual(top, clear, "the top modal dims the window");
    }
    // A modal opened with a bare showModal() joins the same stack.
    assert.deepEqual(await page.evaluate(async () => {
      const bare = document.createElement("dialog");
      const covered = () => [...document.querySelectorAll("dialog")].filter(d => d.matches(":modal")).map(d => d.hasAttribute("data-ui-covered"));
      bare.className = "work-dialog"; bare.innerHTML = "<h2>Bare</h2>";
      document.body.append(bare); bare.showModal();
      await new Promise(resolve => bare.addEventListener("toggle", resolve, {once:true}));
      const open = covered();
      bare.close(); bare.remove();
      return [open, covered()];
    }), [[true, true, false], [true, false]]);
    await page.mouse.click(1,1);
    assert.equal(await page.evaluate(() => window.kit.open), true);
    await details.waitFor();
    await page.keyboard.press("Escape");
    await details.waitFor({state:"detached"});
    await page.waitForFunction(() => document.activeElement === window.detailOpener);
    for (const [only] of await backdrops()) assert.notEqual(only, clear, "the modal left on top dims the window again");

    await opener.click();
    await details.waitFor();
    await page.evaluate(() => {
      window.detailOpener.remove();
      window.detailOpener.focus = () => {window.focusedDetachedOpener=true;};
    });
    await page.keyboard.press("Escape");
    await details.waitFor({state:"detached"});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.deepEqual(await page.evaluate(() => [window.kit.open, window.detailClosures, !!window.focusedDetachedOpener, window.kit.contains(document.activeElement)]),
      [true,2,false,true], "the parent keeps focus when a refresh removes the opener");

    await field.press("Enter");
    await form.waitFor();
    await field.fill("Retained form validation");
    await field.press("Enter");
    await page.waitForFunction(() => !window.kit.isConnected && window.formDisposed === true);
    assert.deepEqual(await page.evaluate(() => [window.kit.returnValue,window.formDisposed]), ["submitted",true]);
  } finally { await page.close(); }
  await ownerDialog(browser);
  for (const platform of ["MacIntel", "Win32"]) await builderFrames(browser, platform);
  for (const touch of [false, true]) { await libraryParts(browser, touch); await alignmentScales(browser, touch); }
  await fieldTextInAnotherFont(browser);
  for (const touch of [false, true]) assert.deepEqual(await toolEdges(browser, touch),
    {floating:{title:12, caption:12, toolbarLead:12, field:16, toolbarTrail:16, foot:16}, docked:{title:null, caption:8, toolbarLead:8, field:8, toolbarTrail:8, foot:8}},
    `E2: a tool's body, toolbar and foot keep its title's edges, floating and docked (${touch ? "touch" : "desktop"})`);
  await productListKeys(browser);
  assert.deepEqual(await productEnter(browser), {align:{open:true, moved:false}, annotate:{open:true, renamed:false}},
    "Align objects and Positional re-annotate PCB: Enter after a number only commits it, as on main");
  console.log("PASS shared UI kit in Chromium · button themes and sizes, primary-last order, safe defaults, forms, keyboard selection, nested modal focus and the dialog standard's library parts");
};

// The cap-height probe, installed once in a page (window.capProbe): how far (px, positive = lower) a control's centre,
// or a glyph's ink centre, sits from the cap-height centre of the text it is read against. The capitals and digits are
// what the eye lines a box or glyph up with. A text run's baseline and cap height come from the field-text alignment
// suite's reader (tests/support/field-text-alignment.cjs), one probe for both suites; a glyph's ink is the union of its
// drawn children. A field's own text is not a text run: where it matters, it is measured from rendered pixels
// (renderedPairs, nameRow).
async function installCapProbe(page) {
  await page.evaluate(source => {
    if (window.capProbe) return;
    const reader = new Function("return " + source.reader)()(document, source.measure);
    const firstRun = node => { const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) if (walk.currentNode.data.trim()) return walk.currentNode; return null; };
    const textCap = node => reader.capCentre(reader.read(firstRun(node)));
    const fieldTextX = field => { const cs = getComputedStyle(field); return field.getBoundingClientRect().left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft); };
    const centre = node => { const r = node.getBoundingClientRect(); return (r.top + r.bottom) / 2; };
    // Where a control's ink is, horizontally: a bank glyph's shapes (the <use> box is their geometry) widened by half its
    // 1.6 stroke; the close's × (--icon-close: 6 to 18 of 24 units with a 1.6 round stroke, so 5.2 to 18.8); a text
    // label's run of text.
    const inkEdges = node => {
      const use = node.matches("svg") ? node.querySelector("use") : node.querySelector(":scope > svg > use");
      if (use) { const r = use.getBoundingClientRect(), half = .8 * use.ownerSVGElement.getBoundingClientRect().width / 24; return {left:r.left - half, right:r.right + half}; }
      if (node.matches(".ui-close")) {
        const size = parseFloat(getComputedStyle(node, "::before").width), r = node.getBoundingClientRect(), mid = (r.left + r.right) / 2;
        return {left:mid - size * 6.8 / 24, right:mid + size * 6.8 / 24};
      }
      const range = document.createRange(), text = [...node.childNodes].find(n => n.nodeType === 3 && n.textContent.trim()) || node;
      range.selectNodeContents(text);
      const r = range.getBoundingClientRect();
      return {left:r.left, right:r.right};
    };
    const ink = svg => { const rs = [...svg.querySelectorAll("*")].map(n => n.getBoundingClientRect()).filter(r => r.width || r.height);
      return (Math.min(...rs.map(r => r.top)) + Math.max(...rs.map(r => r.bottom))) / 2; };
    window.capProbe = {textCap, fieldTextX, centre, ink, inkEdges};
  }, textReaderSource());
}

// The vertical centre (CSS px, page coordinates) of the ink inside each rectangle, from a screenshot: the rows whose
// darkest pixel passes half the darkest ink's contrast against the rectangle's first pixel.
async function inkCentres(page, rects) {
  const out = [];
  for (const rect of rects) {
    const clip = {x:Math.floor(rect.x) - 1, y:Math.floor(rect.y) - 1, width:Math.ceil(rect.width) + 3, height:Math.ceil(rect.height) + 3};
    const png = (await page.screenshot({clip})).toString("base64");
    out.push(await page.evaluate(async ({png, clip, rect}) => {
      const img = new Image(); img.src = "data:image/png;base64," + png; await img.decode();
      const c = Object.assign(document.createElement("canvas"), {width:img.width, height:img.height}), x = c.getContext("2d"), scale = img.width / clip.width;
      x.drawImage(img, 0, 0);
      const data = x.getImageData(0, 0, img.width, img.height).data, lum = i => (data[i] + data[i + 1] + data[i + 2]) / 3;
      const x0 = Math.max(0, Math.round((rect.x - clip.x) * scale)), x1 = Math.min(img.width, Math.round((rect.x + rect.width - clip.x) * scale));
      const y0 = Math.max(0, Math.round((rect.y - clip.y) * scale)), y1 = Math.min(img.height, Math.round((rect.y + rect.height - clip.y) * scale));
      const bg = lum((y0 * img.width + x0) * 4), rows = [];
      let deepest = 0;
      for (let y = y0; y < y1; y++) { let m = 0; for (let px = x0; px < x1; px++) m = Math.max(m, Math.abs(bg - lum((y * img.width + px) * 4))); rows.push([y, m]); deepest = Math.max(deepest, m); }
      const ink = rows.filter(([, m]) => m > deepest / 2).map(([y]) => y);
      return clip.y + (ink[0] + ink.at(-1) + 1) / 2 / scale;
    }, {png, clip, rect}));
  }
  return out;
}

// The bottom row of the ink inside each rectangle (CSS px, page coordinates): where flat-bottomed glyphs stand.
async function inkBottoms(page, rects) {
  const out = [];
  for (const rect of rects) {
    const clip = {x:Math.floor(rect.x) - 1, y:Math.floor(rect.y) - 1, width:Math.ceil(rect.width) + 3, height:Math.ceil(rect.height) + 3};
    const png = (await page.screenshot({clip})).toString("base64");
    out.push(await page.evaluate(async ({png, clip, rect}) => {
      const img = new Image(); img.src = "data:image/png;base64," + png; await img.decode();
      const c = Object.assign(document.createElement("canvas"), {width:img.width, height:img.height}), x = c.getContext("2d"), scale = img.width / clip.width;
      x.drawImage(img, 0, 0);
      const data = x.getImageData(0, 0, img.width, img.height).data, lum = i => (data[i] + data[i + 1] + data[i + 2]) / 3;
      const x0 = Math.max(0, Math.round((rect.x - clip.x) * scale)), x1 = Math.min(img.width, Math.round((rect.x + rect.width - clip.x) * scale));
      const y0 = Math.max(0, Math.round((rect.y - clip.y) * scale)), y1 = Math.min(img.height, Math.round((rect.y + rect.height - clip.y) * scale));
      const bg = lum((y0 * img.width + x0) * 4), rows = [];
      let deepest = 0;
      for (let y = y0; y < y1; y++) { let m = 0; for (let px = x0; px < x1; px++) m = Math.max(m, Math.abs(bg - lum((y * img.width + px) * 4))); rows.push([y, m]); deepest = Math.max(deepest, m); }
      return clip.y + (rows.filter(([, m]) => m > deepest / 2).at(-1)[0] + 1) / scale;
    }, {png, clip, rect}));
  }
  return out;
}

// Each pairing the owner reads together, measured with the probe: a box in a table cell against the next cell's text,
// option rows, an icon beside its label, a dialog head's badge and ×, a popover's ×, a row's action glyph against its
// title. The search glyph is measured in rendered pixels (renderedPairs); a select's chevron is a background image the
// text rule cannot move (docs). cellsOnly measures the table cells alone.
async function alignment(page, {cellsOnly = false} = {}) {
  await installCapProbe(page);
  return page.evaluate(async cellsOnly => {
    // Inside a library frame (K.popover), where the capitals rule applies.
    const K = await WaffleLazy.need("WaffleUIKit"), {textCap, centre, ink} = window.capProbe, host = K.el("div");
    const frame = K.popover({title:"Alignment", table:true, body:[host], onClose() {}});
    frame.style.cssText = "position:fixed;inset:40px auto auto 40px";
    document.body.append(frame);
    const box = type => { const input = K.el("input", type === "radio" ? "ui-radio" : "ui-checkbox"); input.type = type; return input; };
    const tables = ["ui-table", "ui-table flush"].map(cls => {
      const table = K.el("table", "ui-table");
      if (cls.includes("flush")) table.dataset.flush = "";
      table.innerHTML = "<thead><tr><th></th><th>Designator</th></tr></thead><tbody><tr><td></td><td>R12</td></tr><tr><td></td><td>C4</td></tr></tbody>";
      table.rows[0].cells[0].append(box("checkbox")); table.rows[1].cells[0].append(box("checkbox")); table.rows[2].cells[0].append(box("radio"));
      host.append(table);
      return table;
    });
    const cell = (table, r) => centre(table.rows[r].cells[0].firstChild) - textCap(table.rows[r].cells[1]);
    const out = {};
    for (const [i, table] of tables.entries()) {
      const kind = i ? " (flush table)" : "";
      Object.assign(out, {["checkbox in a th" + kind]:cell(table, 0), ["checkbox in a td" + kind]:cell(table, 1), ["radio in a td" + kind]:cell(table, 2)});
    }
    if (!cellsOnly) {
      const check = K.checkbox("Snap to grid"), radio = K.radioGroup([["top", "Top side"]], {value:"top"}).firstElementChild, toggle = K.switchRow("Snap to grid");
      const button = K.button("Show history", {variant:"quiet"}), label = button.firstChild;
      button.prepend(K.icon("history")); label.replaceWith(K.el("span", null, label.textContent));
      const popover = K.popover({title:"Snap", onClose() {}});
      const actionRow = K.row({title:"Low cost", meta:"5 fitted", actions:[K.iconButton("delete", "Delete Low cost", {size:"sm"})], reveal:false});
      host.append(check, radio, toggle, button, popover, K.list([actionRow], {label:"Variants"}));
      const dialog = WaffleShell.dialog({title:"Layer stack manager", badges:[["Draft", "warning"]], actions:[]}), title = dialog.querySelector("h2");
      Object.assign(out, {
        "checkbox row":centre(check.querySelector("input")) - textCap(check.querySelector("span")),
        "radio row":centre(radio.querySelector("input")) - textCap(radio.querySelector("span")),
        "switch row":centre(toggle.querySelector("input")) - textCap(toggle.querySelector("span")),
        "button icon":ink(button.querySelector("svg")) - textCap(button.querySelector("span")),
        "badge after a dialog title":centre(dialog.querySelector(".ui-badge")) - textCap(title),
        "× in a dialog head":centre(dialog.querySelector(".ui-close")) - textCap(title),
        "× in a popover head":centre(popover.querySelector(".ui-close")) - textCap(popover.querySelector("h2")),
        "row action":ink(actionRow.querySelector(".ui-row-actions svg")) - textCap(actionRow.querySelector(".ui-row-title"))});
      dialog.close();
    }
    frame.remove();
    return out;
  }, cellsOnly);
}

// The edges (settled 2026-12-17, docs/ui-library.md): a specimen built only from library parts, in a frame, measured
// against the frame's content edges. Returns [check, px off] for each rule: E1 one leading edge (titles, table header
// and first-cell text, list titles, captions, the status line), E2 one trailing edge (the footer's last box, a heading
// action's ink, a row's last action, a last number column), E3 one x for a row glyph and for the meta in every row,
// E4 fills 8 px past the text on both sides (rows, a table's band) and the section rule edge to edge, and E5 a row
// glyph and a heading action on the cap centre of the text they sit with. frame: plain, banded, popover, tool, side
// (a manager's side list), main (a banded body whose only content is a table, bled to the dialog's edges).
async function edges(page, frame) {
  await installCapProbe(page);
  return page.evaluate(async frame => {
    const K = await WaffleLazy.need("WaffleUIKit"), {textCap, inkEdges, ink} = window.capProbe, out = [];
    const box = n => n.getBoundingClientRect(), on = (label, value, target) => out.push([label, +(value - target).toFixed(2)]);
    const glyphCell = name => { const td = K.el("td"), acts = K.el("span", "ui-row-actions"); acts.dataset.reveal = ""; acts.append(K.iconButton("delete", "Remove " + name, {size:"sm"})); td.append(acts); return td; };
    const table = (head, rows, {flush, actions} = {}) => {
      const t = K.el("table", "ui-table"), thead = K.el("thead"), tbody = K.el("tbody"), hr = K.el("tr");
      if (flush) t.dataset.flush = "";
      for (const [text, number] of head) hr.append(K.el("th", number ? "is-number" : null, text));
      if (actions) hr.append(K.el("th"));
      rows.forEach((cells, i) => {
        const tr = K.el("tr");
        if (i === 1) tr.setAttribute("aria-selected", "true");
        cells.forEach((text, c) => tr.append(K.el("td", head[c][1] ? "is-number" : null, text)));
        if (actions) tr.append(glyphCell(cells[0]));
        tbody.append(tr);
      });
      thead.append(hr); t.append(thead, tbody);
      return t;
    };
    const specimen = () => [
      K.propRow("Name", K.field({value:"Sensor board", label:"Name"})),
      K.section("Pads", {actions:[K.button("Add pin", {variant:"quiet", size:"sm"})]}, table([["Pad"], ["Shape"]], [["1", "Round"], ["2", "Round"], ["3", "Square"]], {flush:true, actions:true})),
      K.section("Vias", {actions:[K.iconButton("plus", "Add via", {size:"sm"})]},
        table([["Via"], ["Net"], ["Residual", true]], [["1", "GND", "0 mm"], ["3", "GND", "0.02 mm"]], {actions:true}),
        table([["Net"], ["Length", true]], [["VREF", "12.40 mm"], ["GND", "3.05 mm"]])),
      K.section("Snapshots", {}, K.list([
        K.row({title:"09:29:54 AM", meta:"20 KB", actions:[K.button("Restore", {size:"sm"}), K.button("Delete", {size:"sm"})], reveal:false}),
        K.row({title:"Imported settings", meta:"12 parts", selected:true, actions:[K.iconButton("delete", "Remove imported settings", {size:"sm"})]}),
        K.row({title:"No actions here", meta:"7 parts"})], {label:"Snapshots"}))];
    const sideList = () => {
      const side = K.el("div", "ui-manager-side"), rows = [
        K.row({title:"Base design", meta:K.badge("Active")}),
        K.row({title:"Low cost", meta:"5 fitted", selected:true, actions:[K.iconButton("delete", "Delete Low cost", {size:"sm"})]}),
        K.row({title:"Evaluation kit", meta:"7 fitted", actions:[K.iconButton("delete", "Delete Evaluation kit", {size:"sm"})]}),
        K.row({title:"Evaluation kit for the second sensor board revision", meta:"12 fitted", actions:[K.iconButton("delete", "Delete the long one", {size:"sm"})]})];
      const list = K.list(rows, {label:"Variants"});
      list.classList.add("ui-manager-side-list");
      side.append(K.section("Variants", {quiet:true, actions:[K.iconButton("plus", "New variant", {size:"sm"})]}, list));
      side.style.cssText = "position:fixed;inset:40px auto auto 40px;inline-size:240px;block-size:320px";
      return side;
    };
    const footer = () => [{label:"Cancel", role:"dismiss"}, {label:"Add to library", role:"primary"}];
    let root, content, cleanup;
    const contentOf = (n, extra = 0) => { const r = box(n), cs = getComputedStyle(n), px = p => parseFloat(cs.getPropertyValue(p));
      return {left:r.left + px("border-left-width") + px("padding-left") + extra, right:r.right - px("border-right-width") - px("padding-right") - extra}; };
    if (frame === "plain" || frame === "banded" || frame === "main") {
      root = WaffleShell.dialog({title:"Edge probe", size:frame === "plain" ? "medium" : "large", frame:frame === "plain" ? "plain" : "banded",
        body:frame === "main" ? [table([["Pad"], ["Shape"], ["X", true]], [["1", "Round", "1.27 mm"], ["2", "Round", "2.54 mm"]], {flush:true, actions:true})] : specimen(),
        status:"3 pads", actions:footer()});
      content = frame === "plain" ? contentOf(root) : contentOf(root.querySelector(":scope > .ui-split-head"));
      cleanup = () => root.close();
    } else if (frame === "popover") {
      root = K.popover({title:"Edge probe", table:true, body:specimen(), status:"3 pads", actions:[K.button("Apply", {variant:"primary"})]});
      root.style.cssText = "position:fixed;inset:20px auto auto 20px;inline-size:480px";
      document.body.append(root); content = contentOf(root); cleanup = () => root.remove();
    } else if (frame === "tool") {
      const T = await WaffleLazy.need("WaffleToolSurface"), body = K.el("div"), foot = document.createDocumentFragment();
      const start = K.el("div", "ui-split-foot-start"), end = K.el("div", "ui-split-foot-end");
      start.append(K.statusLine("3 pads")); end.append(K.button("Place", {variant:"primary"})); foot.append(start, end);
      body.append(...specimen());
      root = K.el("div"); root.style.cssText = "position:fixed;inset:20px auto auto 20px;inline-size:720px;block-size:760px;display:flex";
      root.append(T.specimen({id:"edge-probe", title:"Edge probe", host:"window", content:body, footer:foot}));
      document.body.append(root); content = contentOf(root.querySelector(".ui-tool-content")); cleanup = () => root.remove();
    } else {
      root = sideList(); document.body.append(root);
      const list = root.querySelector(".ui-list");
      content = contentOf(list, parseFloat(getComputedStyle(list.querySelector(".ui-row")).paddingInlineStart));
      cleanup = () => root.remove();
    }
    const scope = root;
    // E1, E2: the frame's own title, status line and footer.
    const title = scope.querySelector(".ui-dialog-title, .ui-popover-head > .ui-section-title");
    if (title && frame !== "tool") on("E1 title", inkEdges(title).left, content.left);
    const status = scope.querySelector(".ui-status-text");
    if (status) on("E1 status line", inkEdges(status).left, content.left);
    // The × of a popover's or a builder dialog's head: its ink on the trailing edge (the close's own outdent).
    const close = scope.querySelector(":is(.ui-popover-head .ui-section-actions, .ui-dialog-head) > .ui-close:last-child");
    if (close) on("E2 close ink", inkEdges(close).right, content.right);
    const lastButton = [...scope.querySelectorAll(":is(.ui-dialog-actions,.ui-split-foot,.ui-tool-foot) .ui-split-foot-end > button")].pop();
    if (lastButton) on("E2 footer's last button box", box(lastButton).right, content.right);
    for (const caption of scope.querySelectorAll(".ui-prop-row > span:first-child")) on("E1 caption", inkEdges(caption).left, content.left);
    // Sections: title on the leading edge, the rule edge to edge, the action's ink on the trailing edge and the title's line.
    for (const section of scope.querySelectorAll(".ui-section")) {
      const head = section.querySelector(":scope > .ui-section-head"), name = section.querySelector(".ui-section-title"), what = name.textContent;
      on(`E1 ${what} title`, inkEdges(name).left, content.left);
      if (frame !== "side") { on(`E4 ${what} rule start`, box(head).left, content.left); on(`E4 ${what} rule end`, box(head).right, content.right); }
      const action = head.querySelector(".ui-section-actions > :last-child");
      if (action) {
        on(`E2 ${what} heading action ink`, inkEdges(action).right, content.right);
        const svg = action.querySelector("svg");
        on(`E5 ${what} heading action on the title's cap centre`, svg ? ink(svg) : textCap(action), textCap(name));
      }
    }
    // Tables: text on the leading edge, fills 8 px past, the last action's ink or last number on the trailing edge.
    for (const t of scope.querySelectorAll(".ui-table")) {
      const tag = t.tHead.rows[0].cells[0].textContent, bleed = frame === "main";
      const fill = bleed ? {left:box(root).left + 1, right:box(root).right - 1} : {left:content.left - 8, right:content.right + 8};
      if (bleed) on(`E4 ${tag} table bleeds to the frame`, box(t).left, fill.left);
      on(`E1 ${tag} header text`, inkEdges(t.tHead.rows[0].cells[0]).left, content.left);
      on(`E4 ${tag} header band start`, box(t.tHead.rows[0].cells[0]).left, fill.left);
      on(`E4 ${tag} header band end`, box(t.tHead.rows[0].lastElementChild).right, fill.right);
      for (const tr of t.tBodies[0].rows) {
        on(`E1 ${tag} first-cell text`, inkEdges(tr.cells[0]).left, content.left);
        if (tr.getAttribute("aria-selected") === "true") { on(`E4 ${tag} selected fill start`, box(tr.cells[0]).left, fill.left); on(`E4 ${tag} selected fill end`, box(tr.lastElementChild).right, fill.right); }
        const glyph = tr.querySelector(".ui-row-actions > :last-child");
        if (glyph) {
          on(`E2/E3 ${tag} row glyph ink`, inkEdges(glyph).right, content.right);
          on(`E5 ${tag} row glyph on the text's cap centre`, ink(glyph.querySelector("svg")), textCap(tr.cells[1]));
        } else if (tr.lastElementChild.matches(".is-number")) on(`E2 ${tag} last number`, inkEdges(tr.lastElementChild).right, content.right);
      }
    }
    // Lists: titles on the leading edge, fills 8 px past, the last action on the trailing edge (a filled button's box, a
    // glyph's ink), one x for every row's glyph and meta, the glyph on the meta's cap centre.
    for (const list of scope.querySelectorAll(".ui-list")) {
      const rows = [...list.querySelectorAll(":scope > .ui-row")], metaEnd = rows.map(r => box(r.querySelector(":scope > :is(.ui-row-meta,.ui-badge)")).right);
      const fillEdge = {left:content.left - 8, right:content.right + 8};
      rows.forEach((r, i) => {
        const titleNode = r.querySelector(".ui-row-title"), meta = r.querySelector(":scope > :is(.ui-row-meta,.ui-badge)");
        on(`E1 row ${i + 1} title`, inkEdges(titleNode).left, content.left);
        on(`E4 row ${i + 1} fill start`, box(r).left, fillEdge.left);
        on(`E4 row ${i + 1} fill end`, box(r).right, fillEdge.right);
        on(`E3 row ${i + 1} meta end in line`, box(meta).right, metaEnd[0]);
        if (box(titleNode).right > box(meta).left + .5) out.push([`row ${i + 1} title runs under its meta`, box(titleNode).right - box(meta).left]);
        const last = r.querySelector(".ui-row-actions > :last-child");
        if (last) {
          const filled = last.matches(".ui-button:not([data-variant=quiet])");
          on(`E2/E3 row ${i + 1} last action ${filled ? "box" : "ink"}`, filled ? box(last).right : inkEdges(last).right, content.right);
          if (!filled) on(`E5 row ${i + 1} glyph on the meta's cap centre`, ink(last.querySelector("svg")), textCap(meta));
        }
      });
      // Nothing moves when a row is selected, or when it is not: hidden actions keep their place (the hover and focus
      // reveal is the same rule as selection's).
      const before = rows.map(r => [box(r.querySelector(":scope > :is(.ui-row-meta,.ui-badge)")).right, (r.querySelector(".ui-row-actions > :last-child") || r).getBoundingClientRect().right]);
      for (const r of rows) r.toggleAttribute("aria-selected", r.getAttribute("aria-selected") !== "true");
      rows.forEach((r, i) => { const [m, a] = before[i];
        on(`E3 row ${i + 1} meta still when its selection changes`, box(r.querySelector(":scope > :is(.ui-row-meta,.ui-badge)")).right, m);
        on(`E3 row ${i + 1} action still when its selection changes`, (r.querySelector(".ui-row-actions > :last-child") || r).getBoundingClientRect().right, a); });
    }
    cleanup();
    return out;
  }, frame);
}

// The heights of the parts the capitals rule trims, and of each kind of line that holds a control: trimming a text to
// its capitals pads it back, so no row, option, caption, button or tab changes height (within the engine's 1/64 px
// layout unit); on touch a control paints at 28 px in a 44 px line (lists and tables 36 px). Inside a
// library frame (K.popover), where the rules apply.
function heights(page) {
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), host = K.el("div"), flex = n => { const d = K.el("div"); d.style.display = "flex"; d.append(n); return d; };
    const frame = K.popover({title:"Heights", table:true, body:[host], onClose() {}});
    frame.style.cssText = "position:fixed;inset:40px auto auto 40px";
    const t = K.el("table", "ui-table"), acts = K.el("span", "ui-row-actions");
    t.innerHTML = "<thead><tr><th>Net</th><th class='is-number'>Length</th><th></th></tr></thead><tbody><tr><td>VREF</td><td class='is-number'>1 mm</td><td></td></tr></tbody>";
    acts.append(K.iconButton("delete", "Remove", {size:"sm"})); t.tBodies[0].rows[0].cells[2].append(acts);
    const fields = [K.field({value:"VREF"}), K.stepper({value:"3"})].map(control => {
      const row = t.tBodies[0].insertRow();
      row.insertCell().append(control);
      return row;
    });
    const parts = {row:K.list([K.row({title:"R12", meta:"0402", actions:[K.iconButton("delete", "Remove", {size:"sm"})], reveal:false})]),
      twoLine:K.list([K.row({title:"R12", detail:"10 kΩ", meta:"0402"})]), table:t, checkbox:K.checkbox("Snap"), radio:K.radioGroup([["a", "Top"]], {value:"a"}),
      switch:flex(K.switchRow("Snap to grid")), detail:K.checkbox("Include", {detail:"A sentence under it."}), prop:K.propRow("Package", "SOT-23-5"),
      propSwitch:K.propRow("Locked", K.switchRow("Locked", {hideLabel:true})), button:K.button("Apply"), buttonSm:K.button("Apply", {size:"sm"}),
      tab:K.tabs(["One", "Two"], {value:"One"}), status:K.statusLine("3 pads")};
    // Lines that hold controls: a tab strip, a toolbar, a section head with an action, a field row, a footer, a list row
    // with a worded action, a property row with a button, a segmented group and a stepper (each with its room).
    const sec = K.section("Pads", {actions:[K.button("Add pin", {variant:"quiet", size:"sm"})]}), field = K.el("label", "ui-field-row"), foot = K.el("div", "ui-dialog-actions");
    field.append(K.el("span", null, "Name"), K.field({value:"VREF"})); foot.append(K.button("Cancel"), K.button("Save", {variant:"primary"}));
    const lines = {tabStrip:K.tabs(["Physical", "Electrical"], {value:"Physical"}), toolbar:K.toolbar([K.button("Export CSV", {size:"sm"}), K.button("Columns", {size:"sm"})]),
      sectionHead:sec, fieldRow:field, footer:foot, listRow:K.list([K.row({title:"Copy", actions:[K.button("Restore", {size:"sm"})], reveal:false})]),
      propRow:K.propRow("Action", K.button("Run")), segmented:flex(K.segmented(["One", "Two"], {value:"One"})), stepper:flex(K.stepper({value:"3"}))};
    host.append(...Object.values(parts), ...Object.values(lines));
    document.body.append(frame);
    const h = n => n.getBoundingClientRect().height, first = n => n.firstElementChild;
    const out = {row:h(first(parts.row)), twoLine:h(first(parts.twoLine)), tableHead:h(t.tHead.rows[0]), tableRow:h(t.tBodies[0].rows[0]), fieldCell:h(fields[0]), stepperCell:h(fields[1]), checkbox:h(parts.checkbox),
      radio:h(first(parts.radio)), switch:h(first(parts.switch)), detail:h(parts.detail), prop:h(parts.prop), propSwitch:h(parts.propSwitch), button:h(parts.button),
      buttonSm:h(parts.buttonSm), tab:h(first(parts.tab)), status:h(parts.status),
      tabStrip:h(lines.tabStrip), toolbar:h(lines.toolbar), sectionHead:h(sec.querySelector(".ui-section-head")), fieldRow:h(field), footer:h(foot),
      listRow:h(first(lines.listRow)), propRow:h(lines.propRow), segmented:h(lines.segmented), stepper:h(lines.stepper)};
    frame.remove();
    return out;
  });
}

// Stack lines with no gap and tap their edges. A control can take the rest of its line, but
// pressing just beyond must still reach the next line.
async function touchTargets(page) {
  const at = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), host = K.el("div");
    window.taps = [];
    const name = (node, n) => { node.dataset.tap = n; return node; };
    document.addEventListener("click", window.tapListener = e => { const n = e.target.closest?.("[data-tap]"); if (n) window.taps.push(n.dataset.tap); }, true);
    const tabs = K.tabs(["Physical", "Electrical"], {value:"Physical"}); [...tabs.querySelectorAll(".ui-tab")].forEach((t, i) => name(t, "tab " + (i + 1)));
    const toolbar = K.toolbar([name(K.button("Export CSV", {size:"sm"}), "Export CSV"), name(K.button("Columns", {size:"sm"}), "Columns")]);
    const table = K.el("table", "ui-table"); table.innerHTML = "<tbody><tr><td>1</td><td>Round</td></tr><tr><td>2</td><td>Square</td></tr></tbody>";
    [...table.rows].forEach((tr, i) => {
      name(tr, "table row " + (i + 1));
      const actions = K.el("span", "ui-row-actions");
      actions.append(name(K.iconButton("delete", "Remove pad", {size:"sm"}), "Remove pad " + (i + 1)));
      tr.insertCell().append(actions);
    });
    const section = K.section("Pads", {actions:[name(K.button("Add pin", {variant:"quiet", size:"sm"}), "Add pin")]}, table);
    const field = K.el("label", "ui-field-row"), input = name(K.field({value:"VREF"}), "field");
    field.append(K.el("span", null, "Name"), input);
    const buttons = K.el("div", "ui-dialog-actions");
    buttons.append(name(K.button("Cancel"), "Cancel"), name(K.button("Save", {variant:"primary"}), "Save"));
    const list = K.list([1, 2].map(n => name(K.row({title:"Copy " + n, press:() => {}, actions:[name(K.button("Restore", {size:"sm"}), "Restore " + n)], reveal:false}), "list row " + n)), {label:"Copies"});
    const glyphs = K.list([1, 2].map(n => K.row({title:"Row " + n, meta:"0402", actions:[name(K.iconButton("delete", "Remove row " + n, {size:"sm"}), "Remove row " + n)]})), {label:"Rows"});
    const footer = K.el("div", "ui-dialog-actions"); footer.append(name(K.button("Close"), "Close"));
    const step = K.stepper({value:"4", min:0, max:9, label:"Copies"}), stepLine = K.el("div"); stepLine.append(step);
    const small = name(K.button("More", {size:"sm"}), "More");
    const header = K.el("div", "ui-tool-head-actions"); header.append(small);
    const segments = K.segmented(["Top", "Bottom"], {value:"Top"});
    const bottom = name(segments.lastElementChild, "Bottom");
    const nav = K.el("nav"), navItem = K.button("General", {variant:"quiet"}); nav.append(navItem);
    const strip = K.el("div", "ui-tabs ui-editor-tab-strip"), stripButton = K.button("More", {size:"sm"}); strip.append(stripButton);
    const fixed = K.list(Array.from({length:12}, (_, i) => K.row({title:"Part " + i})), {label:"Parts", fixed:true});
    host.append(tabs, toolbar, section, field, buttons, list, footer, glyphs, stepLine, header, segments, nav, strip, fixed);
    const frame = K.popover({title:"Touch", table:true, body:[host], onClose() {}});
    frame.style.cssText = "position:fixed;inset:10px auto auto 40px";
    // A hand-built dialog keeps main's touch controls.
    const handBuilt = K.el("dialog", "work-dialog ui-dialog"), plain = K.button("Apply"); handBuilt.append(plain); handBuilt.style.cssText = "position:fixed;inset:10px 10px auto auto";
    document.body.append(frame, handBuilt); handBuilt.show();
    window.touchFrame = frame; window.handBuilt = handBuilt;
    const r = n => n.getBoundingClientRect().toJSON(), cs = getComputedStyle;
    const project = document.querySelector(".project-actions > .ui-icon-button");
    return {tab:r(tabs.querySelector(".ui-tab")), toolbarButton:r(toolbar.querySelector("button")), add:r(section.querySelector(".ui-section-actions button")),
      row1:r(table.rows[0]), input:r(input), cancel:r(buttons.firstElementChild), save:r(buttons.lastElementChild),
      listRow2:r(list.lastElementChild), restore2:r(list.lastElementChild.querySelector("button")), close:r(footer.firstElementChild),
      glyph:r(glyphs.querySelector(".ui-icon-button")), glyphRow:r(glyphs.firstElementChild),
      stepper:r(step), increase:r(step.increase), small:r(small), segments:r(segments), bottom:r(bottom),
      pad:r(table.querySelector(".ui-icon-button")),
      heights:{nav:r(navItem).height, strip:r(stripButton).height, handBuilt:r(plain).height, fixed:r(fixed).height},
      reach:{nav:cs(navItem, "::before").content, strip:cs(stripButton, "::before").content, handBuilt:cs(plain, "::before").content, handBuiltMargin:cs(plain).marginTop},
      radius:[cs(step.increase).borderStartEndRadius, cs(step).borderStartEndRadius],
      project:project && [cs(project, "::after").height, cs(project).marginTop]};
  });
  const tap = async (x, y) => { await page.touchscreen.tap(x, y); return page.evaluate(() => window.taps.splice(0)); };
  const mid = b => b.x + b.width / 2;
  const own = async (b, n, y, why) => assert.deepEqual(await tap(mid(b), y), [n], why);
  const not = async (b, n, y, why) => assert.ok(!(await tap(mid(b), y)).includes(n), why);
  assert.deepEqual([at.tab.height, at.toolbarButton.height, at.cancel.height, at.glyphRow.height, at.stepper.height], [28, 28, 28, 36, 28], "touch: controls paint 28 px, rows are 36 px");
  // A tab takes its room above (it sits on its strip's rule); the toolbar's button its 8 px either side.
  await own(at.tab, "tab 1", at.tab.y - 15, "a tab answers 15 px above its face");
  await own(at.toolbarButton, "Export CSV", at.toolbarButton.y - 7, "the toolbar's button answers 7 px above, in its own line");
  await not(at.tab, "tab 1", at.tab.bottom + 1, "the tab strip's line ends at the tab: a tap 1 px below is not the tab's");
  await own(at.toolbarButton, "Export CSV", at.toolbarButton.bottom + 7, "the toolbar's button answers 7 px below");
  // A section head's action and the table under it.
  await own(at.add, "Add pin", at.add.bottom + 7, "a heading action answers 7 px below its face");
  await own(at.row1, "table row 1", at.row1.y + 2, "the table's first row keeps its top edge");
  await not(at.add, "Add pin", at.row1.y + 2, "the heading's action does not reach into the table");
  // A field row above a button row.
  await own(at.cancel, "Cancel", at.cancel.y - 7, "a footer button answers 7 px above");
  await not(at.cancel, "Cancel", at.input.bottom - 2, "and not on the field above it");
  // Between two footer buttons: no hit area covers the gap; a tap at a face's edge is that button's.
  assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("button") ?? null, [at.cancel.right + 4, at.cancel.y + 14]), null);
  assert.deepEqual(await tap(at.cancel.right - 2, at.cancel.y + 14), ["Cancel"]);
  assert.deepEqual(await tap(at.save.x + 2, at.save.y + 14), ["Save"]);
  // A list above a footer: the row's action reaches its row's edges and no further.
  await own(at.restore2, "Restore 2", at.listRow2.bottom - 1, "a row's action answers at its row's bottom edge");
  await not(at.close, "Close", at.listRow2.bottom - 1, "and the footer under it does not reach into the row");
  await own(at.close, "Close", at.close.y - 7, "the footer's button answers 7 px above its face");
  // Probe the outer edges of the 44 × 36 target. The table cell normally clips its contents.
  for (const [glyph, row, label] of [[at.pad, at.row1, "Remove pad"], [at.glyph, at.glyphRow, "Remove row"]]) {
    for (const dx of [-21, 21]) assert.deepEqual(await tap(mid(glyph) + dx, row.y + 18), [label + " 1"]);
    await own(glyph, label + " 1", Math.floor(row.bottom) - 1, "the glyph reaches its row's bottom edge");
    await own(glyph, label + " 2", row.bottom + 1, "the next row takes the next tap");
  }
  assert.equal(at.segments.height, 28);
  await own(at.bottom, "Bottom", at.segments.y - 7, "a segment responds above its track");
  await tap(mid(at.increase), at.stepper.y - 7);
  assert.equal(await page.evaluate(() => window.touchFrame.querySelector(".ui-stepper input").value), "5", "a stepper's + answers 7 px above its box");
  assert.deepEqual(at.radius, [at.radius[1], at.radius[1]], "the stepper's last button rounds its end corners as the stepper does (it no longer clips them)");
  assert.equal(at.small.height, 20);
  await not(at.small, "More", at.small.bottom + 2, "a tool header action keeps its own box");
  assert.deepEqual(at.heights, {nav:44, strip:44, handBuilt:44, fixed:8 * 36}, "navigation items, the editor tab strip and hand-built dialogs keep 44 px; a fixed list shows eight 36 px rows");
  assert.deepEqual(at.reach, {nav:"none", strip:"none", handBuilt:"none", handBuiltMargin:"0px"}, "and no room or reach there");
  if (at.project) assert.deepEqual(at.project, ["44px", "0px"], "the Projects panel's actions keep their own 44 px hit areas");
  await page.evaluate(() => { window.touchFrame.remove(); window.handBuilt.remove(); document.removeEventListener("click", window.tapListener, true); });

  // A modified shortcut puts Add and Reset in separate action groups so only Add hides on desktop.
  await page.evaluate(() => {
    WaffleKeymap.replaceBinding("save", WaffleKeymap.bindingsFor("save")[0], "Mod+Alt+F7");
    WaffleNavHost.act("keyboard-shortcuts");
  });
  const row = page.locator('.keymap-dialog [data-command="save"]'), add = row.locator(".km-add");
  await add.scrollIntoViewIfNeeded();
  assert.equal(await page.locator(".km-scroll").evaluate(n => n.scrollWidth - n.clientWidth), 0, "lone Add targets fit the scrolling table");
  const box = await add.boundingBox();
  await page.touchscreen.tap(mid(box), box.y + box.height / 2);
  assert.equal(await page.locator('.keymap-dialog [data-more="save"]').getAttribute("data-state"), "recording", "the centre of Add starts recording and leaves the user binding intact");
  await page.keyboard.press("Escape");
  await row.getByRole("button", {name:"Reset Save project"}).tap();
  assert.equal(await page.evaluate(() => WaffleKeymap.isModified("save")), false);
  const height = (await row.boundingBox()).height;
  await row.locator("[data-key=where]").tap();
  await page.locator(".nav-menu.action-menu").waitFor();
  assert.equal((await row.boundingBox()).height, height, "the menu of places leaves the row as it is");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
}

// The same pairings as the owner sees them: rendered pixels at device scale 2. The engine paints boxes and text on whole
// pixels, so one position says little: each pairing is drawn at eight sub-pixel heights (0 to 7/8 px), and the ink rows
// of the text's capitals ("H", flat at top and bottom) and of the control are compared in CSS px at each. Returns the
// mean and the worst offset per pairing. The worst case, 0.75 px, is the engine's floor (two boxes snapped to whole
// pixels separately); the capitals rule lowers the mean (on the branch point 0.38 row glyph, 0.38 checkbox, 0.50 switch).
// The search glyph is measured against its field's text the same way.
// Where the pixels fall depends on the text's height and place, so 12 px text has the capitals and the line of
// the Mac's font (8.455 and 16.2 px) and each pairing a fixed row.
async function renderedPairs(page) {
  const sums = {};
  for (let step = 0; step < 8; step++) {
    const rects = await page.evaluate(async top => {
      const K = await WaffleLazy.need("WaffleUIKit"), host = K.el("div");
      host.style.cssText = "position:absolute;inset:48px 12px auto;display:grid;grid-auto-rows:40px;justify-items:start";
      const row = K.row({title:"HHHH", actions:[K.iconButton("delete", "Remove", {size:"sm"})], reveal:false});
      const check = K.checkbox("HHHH"), toggle = K.switchRow("HHHH"), search = K.search({value:"HHHH", label:"Find"});
      const wrap = n => { const d = K.el("div"); d.style.display = "flow-root"; d.append(n); return d; };
      host.append(wrap(K.list([row], {label:"Rows"})), wrap(check), wrap(toggle), wrap(search));
      const chip = K.chip("HHHH", {onRemove() {}}), keys = K.el("span", "ui-chip ui-shortcut-chip"), edit = K.el("button", "ui-shortcut-edit"), keyed = K.row({title:"HHHH", meta:WaffleShortcut.render("H", {variant:"inline"})});
      edit.append(WaffleShortcut.render("H", {variant:"inline"})); keys.append(edit, K.el("button", "ui-chip-remove", "×"));
      host.append(wrap(chip), wrap(keys), wrap(K.list([keyed], {label:"Keys"})));
      const frame = K.popover({title:"Pixels", body:[host], onClose() {}});
      frame.style.cssText = `position:fixed;inset:${top}px auto auto 40px;inline-size:320px;block-size:240px`;
      document.body.append(frame);
      window.pixelFrame = frame;
      const cap = K.el("div"); cap.style.cssText = "position:absolute;font-size:100px;inline-size:1cap"; frame.append(cap);
      const size = 845.5 / parseFloat(getComputedStyle(cap).inlineSize); cap.remove();
      frame.style.setProperty("--fs-12", size + "px"); frame.style.setProperty("--lh", String(16.2 / size)); frame.style.font = `${size}px/${16.2 / size} var(--font-ui)`;
      const r = n => { const b = n.getBoundingClientRect(); return {x:b.left, y:b.top, width:b.width, height:b.height}; };
      const run = n => { const range = document.createRange(); range.selectNodeContents(n); return r(range); };
      const si = search.input.getBoundingClientRect(), sb = search.getBoundingClientRect();
      return {"row glyph":[run(row.querySelector(".ui-row-title")), r(row.querySelector(".ui-row-actions svg"))],
        "checkbox":[run(check.querySelector("span")), r(check.querySelector("input"))],
        "switch":[run(toggle.querySelector("span")), r(toggle.querySelector("input"))],
        "chip ×":[run(chip.querySelector(".ui-chip-label")), r(chip.querySelector(".ui-chip-remove"))],
        "shortcut chip ×":[run(keys.querySelector(".ui-shortcut-visual")), r(keys.querySelector(".ui-chip-remove"))],
        "row shortcut":[run(keyed.querySelector(".ui-row-title")), run(keyed.querySelector(".ui-shortcut-visual"))],
        "search glyph":[{x:si.left + 4, y:sb.top + 2, width:40, height:sb.height - 4}, r(search.querySelector(":scope > svg"))]};
    }, 40 + step / 8);
    for (const [pairing, [text, control]] of Object.entries(rects)) {
      const [t, c] = await inkCentres(page, [text, control]), off = Math.abs(c - t);
      sums[pairing] = sums[pairing] || {total:0, worst:0};
      sums[pairing].total += off; sums[pairing].worst = Math.max(sums[pairing].worst, off);
    }
    await page.evaluate(() => window.pixelFrame.remove());
  }
  return Object.fromEntries(Object.entries(sums).map(([k, {total, worst}]) => [k, {mean:+(total / 8).toFixed(3), worst:+worst.toFixed(3)}]));
}

// What an older engine (system WebKit on macOS 13, older WebKitGTK) draws: the declarations the stylesheets give before
// their @supports refinements for the cap unit and for relative colours, read from the product's CSS and laid over
// them. (A file:// page cannot edit its own stylesheets, so the fallback is applied rather than the refinement removed.)
function olderEngine(page, feature) {
  const read = (file, pattern) => {
    const match = fs.readFileSync(path.join(__dirname, "../../app", file), "utf8").match(pattern);
    assert.ok(match, `${file} has its fallback for ${feature}`);
    return match[1];
  };
  const css = feature === "cap"
    ? `:is(.ui-checkbox,.ui-radio) {vertical-align:${read("shell/ui/controls.css", /vertical-align:(calc\(\.36em[^;]*\));/)} !important}`
    : `:root {${read("style.css", /(--canvas-ink:#[0-9a-f]+;--sheet-ink:#[0-9a-f]+);/)}}`;
  return page.addStyleTag({content:css});
}

// L2's measure: an empty state in a CAD well and in a paper well, title and line, against the well, in each theme (and
// on a light canvas when lightCanvas). True where both read at 4.5:1.
function wellContrast(page, lightCanvas) {
  return page.evaluate(async lightCanvas => {
    const K = await WaffleLazy.need("WaffleUIKit"), root = document.documentElement, host = K.el("div");
    document.body.append(host);
    const canvas = Object.assign(document.createElement("canvas"), {width:1, height:1}), ctx = canvas.getContext("2d", {willReadFrequently:true});
    const rgb = c => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data; return `rgb(${r}, ${g}, ${b})`; };
    const contrast = (a, b) => WaffleTheme.color.contrast(rgb(a), rgb(b));
    const out = [];
    for (const [theme, canvasBg] of [["light"], ["dark"], ...(lightCanvas ? [["light", "#f2eee4"]] : [])]) {
      root.dataset.theme = theme;
      if (canvasBg) root.style.setProperty("--canvas-bg", canvasBg);
      for (const face of [null, "paper"]) {
        const well = K.el("div", "ui-cad-well"), empty = K.empty({title:"No preview", text:"Pick a part to see it here.", centred:true});
        if (face) well.dataset.face = face;
        well.append(empty); host.append(well);
        const bg = getComputedStyle(well).backgroundColor, ink = n => getComputedStyle(empty.querySelector(n)).color;
        out.push(Math.min(contrast(ink(".ui-empty-title"), bg), contrast(ink("p"), bg)) >= 4.5);
        well.remove();
      }
      root.style.removeProperty("--canvas-bg");
    }
    root.dataset.theme = "light";
    host.remove();
    return out;
  }, lightCanvas);
}

// Where a field's text sits (controls.css, --field-text-lift): every single-line field of one height has the select's
// computed padding and line, and its rendered text is on the select's text and on its caption's. Standard (28 px) and
// compact (20 px) fields, each in a property row of a builder dialog under a caption of the same text and size, so the
// ink of the two reads the same glyphs. Returns per field: its padding, line and content box, and how far (CSS px,
// from a screenshot) its text's ink centre sits from the select's of its height, text and text size (each against its own
// box's middle; a compact search field keeps the field's 12 px text) and from its caption's.
async function fieldText(page) {
  const rows = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), compact = n => { n.classList.replace("ui-field", "ui-compact-field"); return n; };
    const combo = K.field({value:"Hint"}); combo.setAttribute("role", "combobox");
    const search = K.search({value:"Hint", label:"Find"}), small = K.search({value:"Hint", label:"Find"});
    small.dataset.size = "compact";
    const specs = [["text", 28, "Hint", K.field({value:"Hint"})], ["number with unit", 28, "14", K.field({type:"number", value:"14", unit:"mm"})],
      ["stepper", 28, "14", K.stepper({value:"14", unit:"min"})], ["search", 28, "Hint", search], ["combobox", 28, "Hint", combo],
      ["select", 28, "Hint", K.select(["Hint", "Mint"], {value:"Hint"})], ["number select", 28, "14", K.select(["14", "15"], {value:"14"})],
      ["compact text", 20, "Hint", compact(K.field({value:"Hint"}))], ["compact number", 20, "14", compact(K.field({type:"number", value:"14"}))],
      ["compact search", 20, "Hint", small], ["pager", 20, "14", K.pager({index:13, count:20, editable:true})],
      ["compact select", 20, "Hint", compact(K.select(["Hint", "Mint"], {value:"Hint"}))],
      ["compact number select", 20, "14", compact(K.select(["14", "15"], {value:"14"}))]];
    const body = specs.map(([, , text, node]) => K.propRow(text, node));
    window.fieldTextDialog = WaffleShell.dialog({title:"Field text", body, actions:[]});
    document.activeElement?.blur(); // a dialog focuses its first field: its caret is not text
    const canvas = document.createElement("canvas").getContext("2d");
    return body.map((row, i) => {
      const [kind, height, text] = specs[i], field = row.querySelector("input:not([type=checkbox]),select"), cs = getComputedStyle(field), caption = row.firstElementChild;
      caption.style.fontSize = cs.fontSize;
      const b = field.getBoundingClientRect(), range = document.createRange();
      canvas.font = [cs.fontStyle, cs.fontWeight, cs.fontSize, cs.fontFamily].join(" ");
      const w = canvas.measureText(text).width, left = b.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const right = b.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
      const x = cs.textAlign === "end" || cs.textAlign === "right" ? right - w : cs.textAlign === "center" ? (left + right - w) / 2 : left;
      range.selectNodeContents(caption.firstChild);
      // The used height of the field's line ("normal" computes to a keyword): a run of its font with its line-height.
      const probe = document.createElement("span");
      probe.style.cssText = `all:initial;display:inline-block;font:${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
      probe.textContent = text; document.body.append(probe);
      const c = range.getBoundingClientRect(), line = probe.getBoundingClientRect().height;
      probe.remove();
      // The content box is the line, centred --field-text-lift above the middle of the space inside the border.
      field.style.insetBlockStart = "var(--field-text-lift)";
      const lift = parseFloat(getComputedStyle(field).top);
      field.style.insetBlockStart = "";
      const content = b.height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - (field.closest(".ui-stepper,.ui-field-measure") ? 0 : 2);
      return {kind, height, value:text, size:cs.fontSize, pad:[parseFloat(cs.paddingTop), parseFloat(cs.paddingBottom)], line:cs.lineHeight, lineBox:line, content, lift,
        box:(field.closest(".ui-stepper,.ui-field-measure") || field).getBoundingClientRect().height, middle:(b.top + b.bottom) / 2,
        text:{x:x - 1, y:b.top + 2, width:w + 2, height:b.height - 4}, caption:{x:c.left - 1, y:c.top, width:c.width + 2, height:c.height}};
    });
  });
  const out = {};
  for (const row of rows) [row.ink, row.captionInk] = await inkCentres(page, [row.text, row.caption]);
  for (const row of rows) {
    const select = rows.find(r => r.height === row.height && r.value === row.value && r.kind.endsWith("select"));
    out[row.kind] = {...row, fromSelect:row.size === select.size ? +(row.ink - row.middle - (select.ink - select.middle)).toFixed(3) : 0, fromCaption:+(row.ink - row.captionInk).toFixed(3),
      sameAsSelect:row.size !== select.size || (row.line === select.line && row.pad.every((p, i) => Math.abs(p - select.pad[i]) < 1 / 64))};
  }
  await page.evaluate(() => window.fieldTextDialog.close());
  return out;
}

// The alignment and edge probes at device scale 1 and 2, the rendered pixels at scale 2, then as an engine without the
// cap unit draws it (a box alone in a table cell must still sit on the text's centre), and L2 as an engine without
// relative colours draws it. Where the engine trims text to its capitals (text-box), a control sits within 0.1 px of
// the text's cap centre; without it, within 0.5 px. A field's own text cannot be trimmed: the search glyph and a select's
// chevron keep the 0.5 px limit everywhere.
async function alignmentScales(browser, touch) {
  for (const deviceScaleFactor of [1, 2]) {
    const page = await browser.newPage({hasTouch:touch, deviceScaleFactor, viewport:{width:1280, height:900}, reducedMotion:"reduce"});
    try {
      await page.goto(appURL, {waitUntil:"domcontentloaded"});
      await page.locator("dialog.sp-dialog[open]").waitFor();
      await page.evaluate(() => { for (const d of document.querySelectorAll("dialog.sp-dialog[open]")) d.close(); });
      const where = `(${touch ? "touch" : "desktop"}, scale ${deviceScaleFactor})`, trims = await page.evaluate(() => CSS.supports("text-box", "trim-both cap alphabetic"));
      const limit = () => trims ? .1 : .5;
      for (const [pairing, offset] of Object.entries(await alignment(page)))
        assert.ok(Math.abs(offset) <= limit(pairing), `${pairing} sits ${offset.toFixed(2)} px off the cap-height centre of its text ${where}`);
      // Field text (desktop: on touch a stepper and a number with its unit grow to 44 px rows).
      if (!touch) for (const [kind, f] of Object.entries(await fieldText(page))) {
        assert.equal(f.box, f.height, `${kind}: its box is ${f.box} px, not ${f.height} ${where}`);
        assert.ok(f.sameAsSelect, `${kind}: padding ${f.pad} and line ${f.line} differ from the select's of its height ${where}`);
        assert.ok(Math.abs(f.content - f.lineBox) < 1 / 32, `${kind}: its content box (${f.content} px) is not its line (${f.lineBox} px) ${where}`);
        assert.ok(Math.abs(f.pad[1] - f.pad[0] - 2 * f.lift) < 1 / 32, `${kind}: its line is not centred ${f.lift} px above the middle (${f.pad}) ${where}`);
        assert.ok(Math.abs(f.fromSelect) <= .25, `${kind}: its text renders ${f.fromSelect} px off the select's beside it ${where}`);
        assert.ok(Math.abs(f.fromCaption) <= .25, `${kind}: its text renders ${f.fromCaption} px off its caption's ${where}`);
      }
      for (const frame of ["plain", "banded", "main", "popover", "tool", "side"])
        for (const [check, off] of await edges(page, frame))
          assert.ok(Math.abs(off) <= (check.startsWith("E5") ? limit(check) : .5), `${frame}: ${check} is ${off} px off ${where}`);
      // Measure each face as well as the space it reserves for taps.
      const expected = touch
        ? {row:36, twoLine:36, tableHead:28, tableRow:36, fieldCell:44, stepperCell:44, checkbox:44, radio:44, switch:16.188, detail:44, prop:44, propSwitch:48, button:28, buttonSm:28, tab:28, status:20,
          tabStrip:44, toolbar:44, sectionHead:45, fieldRow:48, footer:44, listRow:36, propRow:48, segmented:44, stepper:44}
        : {row:24, twoLine:35.031, tableHead:28, tableRow:28, fieldCell:36, stepperCell:36, checkbox:24, radio:24, switch:16.188, detail:39.031, prop:32, propSwitch:32, button:24, buttonSm:20, tab:24, status:20,
          tabStrip:24, toolbar:32, sectionHead:24, fieldRow:48, footer:24, listRow:24, propRow:32, segmented:24, stepper:28};
      for (const [part, height] of Object.entries(await heights(page)))
        assert.ok(Math.abs(height - expected[part]) <= 1 / 64 + .001, `${part} is ${height} px tall, not ${expected[part]} ${where}`);
      // Rendered (scale 2, eight sub-pixel heights): the capitals rule lowers the mean (branch point 0.38, 0.38, 0.38 in
      // this frame); the worst stays at the engine's 0.75 px floor. The search glyph renders on its text's capitals.
      if (deviceScaleFactor === 2) {
        const px = await renderedPairs(page), limits = {"row glyph":[.35, .75], "checkbox":[.3, .75], "switch":[.3, .75], "chip ×":[.3, 1], "shortcut chip ×":[.35, 1], "row shortcut":[.5, .75]};
        for (const [pairing, [mean, worst]] of Object.entries(limits)) {
          assert.ok(px[pairing].mean <= mean, `rendered: ${pairing} averages ${px[pairing].mean} px off its text's capitals ${where}`);
          assert.ok(px[pairing].worst <= worst, `rendered: ${pairing} is ${px[pairing].worst} px off at worst ${where}`);
        }
        assert.ok(px["search glyph"].worst <= .125, `rendered: the search glyph is ${px["search glyph"].worst} px off its field's text ${where}`);
      }
      await olderEngine(page, "cap");
      for (const [pairing, offset] of Object.entries(await alignment(page, {cellsOnly:true})))
        assert.ok(Math.abs(offset) <= .5, `without the cap unit, ${pairing} sits ${offset.toFixed(2)} px off ${where}`);
      await olderEngine(page, "relative colours");
      assert.deepEqual(await wellContrast(page, false), [true, true, true, true], "L2 without relative colours: the plain inks read at 4.5:1");
    } finally { await page.close(); }
  }
}

// The lift is right for any interface font (theme.js, fitFieldText), not only for a Mac's and those close to it: a font
// whose line has much more room below its baseline still has its capitals on the middle of every field.
async function fieldTextInAnotherFont(browser) {
  const page = await browser.newPage({deviceScaleFactor:2, viewport:{width:1280, height:900}, reducedMotion:"reduce"});
  try {
    await page.addInitScript(() => Object.defineProperty(navigator, "platform", {get:() => "Linux x86_64"}));
    await page.goto(appURL, {waitUntil:"domcontentloaded"});
    await page.locator("dialog.sp-dialog[open]").waitFor();
    await page.addStyleTag({content:`@font-face {font-family:Deep;src:local("Liberation Sans"),local("Arial");ascent-override:90%;descent-override:40%;line-gap-override:0%}
      :root {--font-ui:Deep !important}`});
    const faces = await page.evaluate(async () => {
      for (const d of document.querySelectorAll("dialog.sp-dialog[open]")) d.close();
      const loaded = (await document.fonts.load("12px Deep")).length, {fontSize} = WaffleTheme.get();
      WaffleTheme.set({fontSize:fontSize + 1}); WaffleTheme.set({fontSize});
      return loaded;
    });
    assert.equal(faces, 1, "the font of the check is there");
    for (const [kind, f] of Object.entries(await fieldText(page)))
      assert.ok(Math.abs(f.ink - f.middle) <= .5, `${kind}: in a font with a deep line its text renders ${(f.ink - f.middle).toFixed(2)} px off the middle of its field`);
  } finally { await page.close(); }
}

// Manager layouts (a banded builder dialog holding a .ui-split-manager), measured as the dialog geometry suite measures
// section heads: every head keeps at least the bare library head's height below its top border and padding
// (tests/support/dialog-geometry.cjs, "head height lost under its top inset"). The side list's heading noun starts on
// the rows' text and its + ends on their trailing edge (E1, E2); several sections in one side keep their own height and
// stand 12 px apart; a section note in the side starts on the rows' text; the main pane's detail and list text start
// on the bar's text edge (16 px), as a flush table's cells do.
async function managerLayouts(page) {
  await installCapProbe(page);
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges} = window.capProbe, out = [];
    const box = n => n.getBoundingClientRect(), on = (label, value, target) => out.push([label, +(value - target).toFixed(2)]);
    const bare = K.el("div", "ui-section-head"), bareTitle = K.el("h3", "ui-section-title", "Section");
    bare.append(bareTitle); bare.style.cssText = "position:fixed;inset:0 auto auto -100000px"; document.body.append(bare);
    const below = n => { const cs = getComputedStyle(n); return box(n).height - parseFloat(cs.borderTopWidth) - parseFloat(cs.paddingTop); };
    const bareBelow = below(bare); bare.remove();
    const sideList = (noun, titles) => { const list = K.list(titles.map((title, i) => K.row({title, meta:String(i + 3), actions:[K.iconButton("delete", "Delete " + title, {size:"sm"})]})), {label:noun});
      list.classList.add("ui-manager-side-list"); return list; };
    const side = K.el("div", "ui-manager-side");
    side.append(K.section("Variants", {quiet:true, actions:[K.iconButton("plus", "New variant", {size:"sm"})]}, sideList("Variants", ["Base design", "Low cost"])),
      K.section("Shared", {quiet:true, note:"Variants other boards use."}, sideList("Shared", ["Evaluation kit"])));
    // A heading with no action (Shared, above) and a quiet family sub-head inside a side list keep their height too.
    side.querySelector(".ui-manager-side-list").prepend(K.section("Resistors", {quiet:true}));
    // Rows with a count and no action under a heading with + (Layer sets, Component classes): the counts end where the
    // + ends.
    const counted = K.list(["Signal", "Plane"].map((title, i) => K.row({title, meta:String(4 + i)})), {label:"Layer sets"});
    counted.classList.add("ui-manager-side-list");
    side.append(K.section("Layer sets", {quiet:true, actions:[K.iconButton("plus", "New layer set", {size:"sm"})]}, counted));
    const main = K.el("div", "ui-manager-main"), bar = K.el("div", "ui-manager-bar"), detail = K.section("Fitted", {}, K.propRow("Parts", "54 of 62"));
    bar.append(K.el("span", null, "Low cost"), K.button("Duplicate", {size:"sm"}));
    // A band a feature builds and pads itself (Component classes' preview well, filter bar) keeps its own place.
    const band = K.el("div", "feature-band"); band.append(K.el("span", null, "Preview"));
    main.append(bar, detail, K.list([K.row({title:"R12", meta:"Not fitted"})], {label:"Changes"}), band);
    const split = K.el("div", "ui-split-manager"); split.append(side, main); split.style.blockSize = "420px"; // taller than its content, as a manager is
    const dialog = WaffleShell.dialog({title:"Variants", size:"large", frame:"banded", body:[split], actions:[{label:"Close", role:"dismiss"}]});
    const [first, second] = side.querySelectorAll(":scope > .ui-section");
    for (const head of dialog.querySelectorAll(".ui-section-head")) on(`head height lost under its top inset (${head.textContent.trim()})`, Math.max(0, bareBelow - below(head)), 0);
    const rowText = box(side.querySelector(".ui-row-title")).left, rowEnd = inkEdges(side.querySelector(".ui-row-actions > :last-child")).right;
    const firstHead = first.querySelector(".ui-section-head");
    on("side row text on the dialog title", rowText, box(dialog.querySelector(".ui-dialog-title")).left);
    on("group heading in the side list on the rows’ text", box(side.querySelector(".ui-manager-side-list .ui-section-title")).left, rowText);
    on("side heading noun on the rows' text", inkEdges(firstHead.querySelector(".ui-section-title")).left, rowText);
    on("side heading + ink on the rows' trailing edge", inkEdges(firstHead.querySelector(".ui-section-actions > :last-child")).right, rowEnd);
    on("side heading 8 px under the side's top", box(firstHead).top - box(side).top, 8);
    // Where a side section's content ends: its list's last row and the list's own bottom padding.
    const listEnd = section => { const list = section.querySelector(".ui-list"); return box(list.lastElementChild).bottom + parseFloat(getComputedStyle(list).paddingBottom); };
    on("side sections stand 12 px apart (the first is as tall as its content)", box(second).top - listEnd(first), 12);
    on("a side note starts on the rows' text", inkEdges(second.querySelector(".ui-section-note")).left, rowText);
    const plus = side.querySelector(":scope > .ui-section:last-child .ui-section-actions > :last-child");
    for (const meta of counted.querySelectorAll(".ui-row-meta")) on("a count under a heading's + ends where the + ink ends", meta.getBoundingClientRect().right, inkEdges(plus).right);
    const edge = box(main).left + 16;
    on("main bar text on the main's edge", box(bar.firstElementChild).left, edge);
    on("main detail section title on the main's edge", inkEdges(detail.querySelector(".ui-section-title")).left, edge);
    on("main detail caption on the main's edge", inkEdges(detail.querySelector(".ui-prop-row > span")).left, edge);
    on("main list row title on the main's edge", box(main.querySelector(".ui-list .ui-row-title")).left, edge);
    on("a feature's own band in the main pane takes no margin", parseFloat(getComputedStyle(band).marginLeft) + parseFloat(getComputedStyle(band).marginTop) + parseFloat(getComputedStyle(band).marginBottom), 0);
    // A main pane without a bar that pads itself (Customise Waffle's step pane): its sections take no rhythm margin.
    const barless = K.el("div", "ui-manager-main"), stepSection = K.section("Coming from", {}, K.propRow("Preset", "Altium")); barless.append(stepSection); main.after(barless);
    on("a main pane without a bar adds no margin to its sections", parseFloat(getComputedStyle(stepSection).marginLeft) + parseFloat(getComputedStyle(stepSection).marginTop), 0);
    barless.remove();
    side.replaceChildren(K.section("Branches", {}, sideList("Branches", Array.from({length:41}, (_, i) => "Branch " + i))), second);
    side.scrollTop = side.scrollHeight;
    on("the last row is reachable even after 41 branches", Math.max(0, box(second.querySelector(".ui-row")).bottom - box(side).bottom), 0);
    main.classList.add("ui-manager-detail");
    const perms = K.section("Permissions", {}, K.list([K.row({title:"Read design"})]));
    main.replaceChildren(perms);
    on("a detail without a bar takes the same inset", box(perms).left, edge);
    on("a split detail list starts on its section heading", box(perms.querySelector(".ui-row-title")).left, edge);
    dialog.close();
    return out;
  });
}

// Lists under E2 and E3: with no actions in any row the meta ends on the trailing edge; a tree (role=tree) and a
// reorderable list share their meta and action columns between rows, so the meta ends on one x down the list, while the
// tree keeps its disclosure, icon and text at its depth (8 + depth x 16 px, then the 12 px disclosure) and the
// reorderable list its handle.
async function listColumns(page) {
  await installCapProbe(page);
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges} = window.capProbe, out = [];
    const box = n => n.getBoundingClientRect(), on = (label, value, target) => out.push([label, +(value - target).toFixed(2)]);
    const glyph = n => K.iconButton("delete", "Remove " + n, {size:"sm"});
    const plain = K.list([K.row({title:"R12", meta:"0402"}), K.row({title:"C4", meta:"10 µF 0805"})], {label:"Parts"});
    const tree = K.list([K.row({title:"Board", meta:"3 sheets", depth:0, expanded:true, icon:"board"}),
      K.row({title:"Power", meta:"12 parts", depth:1, expanded:false, actions:[glyph("Power")], reveal:false}),
      K.row({title:"Regulator", meta:"4", depth:2, icon:"board"})], {label:"Documents"});
    tree.setAttribute("role", "tree");
    const reorder = K.list([K.row({title:"Place", meta:"P", actions:[glyph("Place")], reveal:false}), K.row({title:"Route single track", meta:"Ctrl+Shift+X"})], {label:"Toolbar"});
    K.reorderable(reorder, {onMove() {}});
    const dialog = WaffleShell.dialog({title:"Lists", size:"medium", body:[plain, tree, reorder], actions:[{label:"Close", role:"dismiss"}]});
    const edge = box(plain).right - 8; // the trailing text edge: the list overhangs it by its rows' 8 px inset
    const metaEnds = list => [...list.querySelectorAll(".ui-row-meta")].map(n => box(n).right);
    for (const [i, end] of metaEnds(plain).entries()) on(`no actions: row ${i + 1} meta on the trailing edge`, end, edge);
    for (const [name, list] of [["tree", tree], ["reorderable", reorder]]) {
      const ends = metaEnds(list);
      for (const [i, end] of ends.entries()) on(`${name}: row ${i + 1} meta in line`, end, ends[0]);
    }
    const rowLeft = n => box(n).left;
    for (const [i, row] of [...tree.children].entries()) {
      const depth = i, start = rowLeft(row) + 8 + depth * 16, icon = row.querySelector(".ui-row-icon");
      on(`tree: row ${i + 1} disclosure at its depth`, box(row.querySelector(".ui-disclosure")).left, start);
      on(`tree: row ${i + 1} text at its depth`, inkEdges(row.querySelector(".ui-row-title")).left, start + 24 + (icon ? 16 : 0));
      if (icon) on(`tree: row ${i + 1} icon at its depth`, box(icon).left, start + 18);
    }
    for (const [i, row] of [...reorder.children].entries()) on(`reorderable: row ${i + 1} handle on the row's inset`, box(row.querySelector(".ui-drag-handle")).left, rowLeft(row) + 8);
    // Sharing columns moves no title: each stands where the same row puts it on its own (approved 2026-11-27).
    const own = reorder.cloneNode(true); own.removeAttribute("data-columns"); reorder.after(own);
    for (const [i, row] of [...reorder.children].entries()) on(`reorderable: row ${i + 1} title where its row puts it`,
      box(row.querySelector(".ui-row-title")).left - rowLeft(row), box(own.children[i].querySelector(".ui-row-title")).left - rowLeft(own.children[i]));
    dialog.close();
    return out;
  });
}

// A caption table (.ui-table[data-caption]): its first column is a caption, so its second column's text stands on the
// dialog's caption line, where a property row's value text does, at each of the builder's label widths.
async function captionTables(page) {
  await installCapProbe(page);
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges} = window.capProbe, out = {};
    for (const labelWidth of [96, 120, 160]) {
      const table = K.el("table", "ui-table"); table.dataset.caption = "";
      table.innerHTML = "<tbody><tr><td>Net</td><td>VREF_2V5</td></tr><tr><td>Layer</td><td>Top copper</td></tr></tbody>";
      const facts = K.propRow("Board", "Sensor board");
      const dialog = WaffleShell.dialog({title:"Change", size:"medium", labelWidth, body:[facts, table], actions:[{label:"Close", role:"dismiss"}]});
      out[labelWidth] = [...table.rows].map(tr => +(inkEdges(tr.cells[1]).left - inkEdges(facts.querySelector(".ui-prop-value")).left).toFixed(2));
      dialog.close();
    }
    return out;
  });
}

// Switch the theme and wait for it: a change cross-fades, so the new colours come after the call returns.
async function useTheme(page, preset) {
  await page.evaluate(preset => WaffleTheme.set({preset, followSystem:false}), preset);
  await page.waitForFunction(preset => document.documentElement.dataset.theme === preset, preset);
}
// A CAD well is positioned, so K.overlayLabel sits in its end corner (6 px in); a drawing inside it (svg or canvas) takes
// the face's ink (--canvas-ink on the canvas face, --sheet-ink on paper), readable on the well in light and dark; the
// overlay label keeps the theme's ink on its own surface.
async function cadWells(page) {
  const out = {};
  for (const preset of ["light", "dark", "classic", "hc"]) {
    await useTheme(page, preset);
    out[preset] = await page.evaluate(async preset => {
      const K = await WaffleLazy.need("WaffleUIKit"), result = {};
      for (const face of ["canvas", "paper"]) {
        const well = K.el("div", "ui-cad-well"); if (face === "paper") well.dataset.face = "paper";
        well.style.cssText = "inline-size:200px;block-size:120px";
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); svg.setAttribute("viewBox", "0 0 20 12");
        svg.innerHTML = '<rect x="5" y="2" width="10" height="8" fill="none" stroke="var(--ink)"/><circle cx="3" cy="6" r="1" fill="currentColor"/>';
        // Deeper in the well, as a preview that wraps its drawing: every accent and status colour a mark can take.
        const deep = K.el("div"), marks = ["accent", "accent-text", "info", "success", "ok-mark", "warning", "danger", "error"];
        const inner = svg.cloneNode(); inner.innerHTML = marks.map(name => '<path d="M0 0h9" stroke="var(--' + name + ')"/>').join(""); deep.append(inner);
        const label = K.overlayLabel("U3"); well.append(svg, deep, label); document.body.append(well);
        // Computed colours come as rgb() (0 to 255) or color(srgb …) (0 to 1).
        const cs = n => getComputedStyle(n), rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => c.startsWith("color(") ? v * 255 : v);
        const lum = c => { const [r, g, b] = rgb(c).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
        const w = well.getBoundingClientRect(), l = label.getBoundingClientRect(), stroke = cs(svg.querySelector("rect")).stroke;
        result[face] = {positioned:cs(well).position !== "static", labelInCorner:Math.abs(w.right - 1 - l.right - 6) <= .5 && Math.abs(w.bottom - 1 - l.bottom - 6) <= .5,
          drawingReads:ratio(stroke, cs(well).backgroundColor) >= 3 && cs(svg).color === stroke,
          faintMarks:marks.filter((name, i) => ratio(cs(inner.children[i]).stroke, cs(well).backgroundColor) < 3), labelReads:ratio(cs(label).color, cs(label).backgroundColor) >= 4.5};
        well.remove();
      }
      return result;
    }, preset);
  }
  await useTheme(page, "light");
  return out;
}

// An empty state in a well, inside a builder dialog: its title and its line both take the well's ink (a dialog styles
// every p muted), reading at 4.5:1 or better on the canvas and paper faces, in light and dark.
async function wellEmpties(page) {
  const out = {};
  for (const preset of ["light", "dark"]) {
    await useTheme(page, preset);
    out[preset] = await page.evaluate(async preset => {
      const K = await WaffleLazy.need("WaffleUIKit"), wells = ["canvas", "paper"].map(face => {
        const w = K.el("div", "ui-cad-well"); if (face === "paper") w.dataset.face = "paper"; w.style.blockSize = "120px";
        w.append(K.empty({title:"No preview", text:"Pick a part to see it here.", centred:true})); return [face, w]; });
      const dialog = WaffleShell.dialog({title:"Preview", body:wells.map(([, w]) => w), actions:[{label:"Close", role:"dismiss"}]});
      const cs = n => getComputedStyle(n), rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => c.startsWith("color(") ? v * 255 : v);
      const lum = c => { const [r, g, b] = rgb(c).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
      const result = Object.fromEntries(wells.map(([face, w]) => [face, ["ui-empty-title", "ui-empty"].map(cls =>
        +ratio(cs(w.querySelector(cls === "ui-empty" ? ".ui-empty > p:not(.ui-empty-title)" : ".ui-empty-title")).color, cs(w).backgroundColor).toFixed(2))]));
      dialog.close();
      return result;
    }, preset);
  }
  await useTheme(page, "light");
  return out;
}

// Defects and options the dialog migrations reported (items 18 to 32 of the library-gaps list), each in the frame where
// it was found. Returns one result per item; the caller states what each must be.
async function migrationGaps(page) {
  await installCapProbe(page);
  const out = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges, fieldTextX, textCap} = window.capProbe, box = n => n.getBoundingClientRect(), r2 = v => +v.toFixed(2), res = {};
    // 18: a row being named ends its field before the meta, keeping the title's x and the row's height.
    {
      const row = K.row({title:"Signal", meta:"4 layers"}), list = K.list([row], {label:"Layer sets"});
      const d = WaffleShell.dialog({title:"Layer sets", body:[list], actions:[{label:"Close", role:"dismiss"}]});
      const x = box(row.querySelector(".ui-row-title")).left, h = box(row).height;
      K.nameRow(row, {label:"Layer set name"}); const input = row.querySelector("input");
      res.nameRow = {overlap:r2(Math.max(0, box(input).right - box(row.querySelector(".ui-row-meta")).left)), x:Math.abs(fieldTextX(input) - x) <= .5, height:box(row).height === h};
      input.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true})); d.close();
    }
    // 19: help and error under a stacked value and after a caption-less field start on the value's text.
    {
      const stacked = K.propRow("Description", K.field({value:"Power stage", label:"Description"}), {stacked:true, help:"Shown in the BOM."});
      const stackedText = K.propRow("Origin", "Library part", {stacked:true, error:"The part is missing."});
      const lone = K.field({value:"VREF", label:"Net name"}), help = K.el("span", "ui-prop-help", "Letters, digits and _ only.");
      const d = WaffleShell.dialog({title:"Rename net", body:[stacked, stackedText, lone, help], actions:[{label:"Close", role:"dismiss"}]}); lone.after(help);
      res.help = {stacked:r2(inkEdges(stacked.querySelector(".ui-prop-help")).left - fieldTextX(stacked.querySelector("input"))),
        stackedError:r2(inkEdges(stackedText.querySelector(".ui-prop-error")).left - inkEdges(stackedText.querySelector(".ui-prop-value")).left),
        oneColumn:getComputedStyle(stacked).gridTemplateColumns.split(" ").length, lone:r2(inkEdges(help).left - fieldTextX(lone)),
        faces:[getComputedStyle(help).fontSize, getComputedStyle(help).color === getComputedStyle(stacked.querySelector(".ui-prop-help")).color]};
      d.close();
    }
    // 21: a docked dialog keeps its own height over the builder's height option.
    {
      const d = WaffleShell.dialog({title:"Tuning", frame:"banded", height:300, body:[K.el("p", null, "x")], actions:[{label:"Close", role:"dismiss"}]});
      const free = box(d).height; d.dataset.docked = "true"; const docked = box(d).height; d.close();
      res.height = {free, dockedOwn:docked !== 300};
    }
    // 22: a stage head's quiet action, a field-with's quiet end, a body toolbar's quiet end and a library panel's head
    // glyph end on their trailing edge (ink).
    {
      const stage = K.el("div", "ui-workspace-stage"), stageHd = K.el("div", "ui-workspace-stage-hd");
      stageHd.append(K.el("span", null, "Preview"), K.button("Fit", {variant:"quiet", size:"sm"})); stage.append(stageHd);
      const ws = K.el("div", "ui-split-workspace"), rail = K.el("div", "ui-workspace-controls"); rail.append(K.propRow("Pitch", "1.27 mm")); ws.append(rail, stage);
      const withField = K.fieldWith(K.field({value:"Sensor board", label:"Project"}), K.button("Browse", {variant:"quiet", size:"sm"}));
      const bar = K.toolbar([K.button("Add pad", {size:"sm"}), "->", K.button("Clear", {variant:"quiet", size:"sm"})], {label:"Pads"});
      const d = WaffleShell.dialog({title:"Panelize", size:"large", body:[ws], actions:[{label:"Close", role:"dismiss"}]});
      const d2 = WaffleShell.dialog({title:"Project", body:[K.propRow("Project", withField), bar], actions:[{label:"Close", role:"dismiss"}]});
      const stageEdge = box(stage).right - parseFloat(getComputedStyle(stage).paddingRight);
      const valueEnd = box(withField).right, barEnd = box(bar).right;
      const panel = K.panel({title:"Layers", actions:[K.iconButton("plus", "Add layer", {size:"sm"})], body:[K.el("p", null, "x")]});
      panel.style.cssText = "position:fixed;inset:40px auto auto 40px;inline-size:260px"; document.body.append(panel);
      const head = panel.querySelector(".ui-panel-head"), headEdge = box(head).right - parseFloat(getComputedStyle(head).paddingRight);
      res.trailing = {stage:r2(inkEdges(stageHd.lastElementChild).right - stageEdge), fieldWith:r2(inkEdges(withField.lastElementChild).right - valueEnd),
        toolbar:r2(inkEdges(bar.lastElementChild).right - barEnd), panel:r2(inkEdges(head.lastElementChild).right - headEdge)};
      d.close(); d2.close(); panel.remove();
    }
    // 23: a compact field in a dialog stays 20 px; a dot or a lead keeps its own size in a row's leading place.
    {
      const compact = K.el("input", "ui-compact-field"), dot = K.dot("warning", {label:"Stale"}), check = K.el("input", "ui-checkbox"); check.type = "checkbox";
      const rows = K.list([K.row({title:"Stale", icon:dot}), K.row({title:"Fitted", lead:check})], {label:"Parts"});
      const d = WaffleShell.dialog({title:"Compact", body:[compact, rows], actions:[{label:"Close", role:"dismiss"}]});
      // A feature's own mark in the icon place (Customise Waffle's step number) keeps the place's 16 px, as on main.
      const mark = K.el("span", null, "1"), marked = K.list([K.row({title:"Coming from", icon:mark})], {role:"list", label:"Steps"}); rows.after(marked);
      res.sizes = {compact:box(compact).height, dot:box(dot).width, check:box(check).width, mark:box(mark).width}; d.close();
    }
    // 30: a lead narrower than its column (a dot) sits on the centre of the icon column the list's other rows use, and
    // on the title's cap centre.
    {
      const lead = K.dot("warning", {label:"Stale"}), rows = K.list([K.row({title:"Room", icon:"part"}), K.row({title:"Room", lead})], {label:"Parts"});
      const d = WaffleShell.dialog({title:"Lead", body:[rows], actions:[{label:"Close", role:"dismiss"}]});
      const icon = rows.querySelector(".ui-row-icon:not(.ui-row-lead)"), title = lead.closest(".ui-row").querySelector(".ui-row-title");
      const mid = n => [(box(n).left + box(n).right) / 2, (box(n).top + box(n).bottom) / 2];
      res.lead = {narrower:box(lead).width < box(icon).width, x:r2(mid(lead)[0] - mid(icon)[0]), y:Math.abs(mid(lead)[1] - textCap(title)) <= .5}; d.close();
    }
    // 24: a stacked row's caption above its select is not trimmed as a same-row caption.
    {
      const row = K.propRow("Scope", K.select(["Board", "Selection"], {label:"Scope"}), {stacked:true});
      const d = WaffleShell.dialog({title:"Teardrops", body:[row], actions:[{label:"Close", role:"dismiss"}]});
      res.stackedCaption = getComputedStyle(row.firstElementChild).textBoxTrim || "none"; d.close();
    }
    // A popover that scrolls keeps its head in place, over what scrolls under it.
    {
      const pop = K.popover({title:"Options", body:Array.from({length:20}, (_, i) => K.checkbox("Choice " + i)), onClose() {}}), head = pop.querySelector(".ui-popover-head"), top = () => head.getBoundingClientRect().top;
      pop.style.cssText = "position:fixed;top:20px;left:20px;max-height:120px;overflow:auto"; document.body.append(pop);
      const inset = top() - pop.getBoundingClientRect().top;
      const at = top(), close = head.querySelector(".ui-close").getBoundingClientRect(); pop.scrollTop = 200;
      res.popoverHead = [inset, pop.scrollTop, top() - at, head.contains(document.elementFromPoint(close.x + close.width / 2, close.y + close.height / 2))];
      // A control reached backwards with the keyboard stops under the head, not behind it.
      const back = pop.querySelectorAll("input")[2]; back.focus(); res.popoverHead.push(back.getBoundingClientRect().top >= head.getBoundingClientRect().bottom);
      pop.remove();
    }
    // 26: a popover's and a tool's caption column take labelWidth, as the builder's does.
    {
      const pop = K.popover({title:"Snap", labelWidth:120, body:[K.propRow("Grid", "0.1 mm")], onClose() {}});
      pop.style.cssText = "position:fixed;inset:40px auto auto 40px"; document.body.append(pop);
      const T = await WaffleLazy.need("WaffleToolSurface"), tool = T.specimen({id:"label-width", title:"Tool", host:"window", labelWidth:160, content:K.propRow("Clearance", "0.2 mm")});
      const host = K.el("div"); host.style.cssText = "position:fixed;inset:200px auto auto 40px;inline-size:520px;block-size:200px;display:flex"; host.append(tool); document.body.append(host);
      const col = row => r2(box(row.querySelector(".ui-prop-value")).left - box(row.firstElementChild).left - 8);
      res.labelWidth = {popover:col(pop.querySelector(".ui-prop-row")), tool:col(tool.querySelector(".ui-prop-row"))};
      pop.remove(); host.remove();
    }
    // 27: aria-disabled dims a table row and a property row; 28: a check row's title wraps.
    {
      const t = K.el("table", "ui-table"); t.innerHTML = "<tbody><tr aria-disabled='true'><td>Ignored</td></tr></tbody>";
      const prop = K.propRow("Value", K.field({value:"10k", label:"Value"})); prop.setAttribute("aria-disabled", "true");
      const check = K.list([K.row({title:"Include every unrouted connection in the report, also those inside a component", checked:true})], {label:"Options"});
      check.style.inlineSize = "220px";
      const d = WaffleShell.dialog({title:"Columns", body:[t, prop, check], actions:[{label:"Close", role:"dismiss"}]});
      const title = check.querySelector(".ui-row-title");
      res.dimmed = [getComputedStyle(t.rows[0].cells[0]).opacity, getComputedStyle(prop).opacity];
      res.wraps = box(title).height > parseFloat(getComputedStyle(title).lineHeight) * 1.5; d.close();
    }
    // 29: the icon set has up and down chevrons and a swap glyph.
    res.icons = ["chevron-up", "chevron-down", "swap"].map(n => !!document.getElementById("i-" + n));
    // 32: update() changes a banded dialog's meta and badges in place: the head keeps its ×, and a focused × keeps
    // the focus.
    {
      const d = WaffleShell.dialog({title:"History", frame:"banded", meta:"3 commits", close:true, actions:[], body:[K.el("p", null, "x")]});
      const closer = d.querySelector(".ui-close"); closer.focus();
      d.update({meta:"5 commits", badges:[["Draft", "warning"]]});
      res.update = [d.querySelector(".ui-split-meta")?.textContent, d.querySelector(".ui-split-head-main .ui-badge")?.textContent,
        d.querySelector(".ui-close") === closer, document.activeElement === closer]; d.close();
    }
    // 14: a section in a plain body stands 12 px from the part before and after it, whatever it is; two property rows
    // keep the rows' rhythm.
    {
      const sec = () => K.section({title:"Scope", body:[K.propRow("Prefix", K.field({value:"R", label:"Prefix"}))]});
      const row = () => K.propRow("Change summary", K.field({value:"Rename", label:"Change summary"})), list = () => K.list([K.row({title:"R1"})], {label:"Parts"});
      res.bodyRhythm = {};
      for (const [name, body] of [["sectionRow", [sec(), row()]], ["rowSection", [row(), sec()]], ["sectionSection", [sec(), sec()]],
        ["sectionList", [sec(), list()]], ["listSection", [list(), sec()]], ["rowRow", [row(), row()]], ["noticeCode", [K.notice({text:"Run this in a terminal:"}), K.codeBlock("waffle --version")]]]) {
        const d = WaffleShell.dialog({title:"Propose naming conventions", body, actions:[{label:"Close", role:"dismiss"}]});
        res.bodyRhythm[name] = r2(box(body[1]).top - box(body[0]).bottom); d.close();
      }
    }
    return res;
  });
  // 20: a menu with no enabled item takes the focus, and Escape closes only the menu.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), row = K.row({title:"Base design", menu:[{label:"Rename", enabled:false}, {label:"Delete", enabled:false}]});
    window.menuDialog = WaffleShell.dialog({title:"Variants", body:[K.list([row], {label:"Variants"})], actions:[{label:"Close", role:"dismiss"}]});
  });
  await page.locator(".ui-row", {hasText:"Base design"}).click({button:"right"});
  await page.locator(".nav-menu").waitFor();
  const inMenu = await page.evaluate(() => !!document.activeElement.closest(".nav-menu"));
  await page.keyboard.press("Escape"); await page.waitForTimeout(150);
  out.emptyMenu = {inMenu, ...await page.evaluate(() => ({menuClosed:!document.querySelector(".nav-menu"), dialogOpen:window.menuDialog.open}))};
  await page.evaluate(() => window.menuDialog.close());
  // A submenu with no enabled item, opened by key: it takes the focus, and Escape closes only the submenu.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), row = K.row({title:"Low cost", menu:[{label:"Rename", run() {}}, {sub:"Move to", items:[{label:"Base design", enabled:false}]}]});
    window.menuDialog = WaffleShell.dialog({title:"Variants", body:[K.list([row], {label:"Variants"})], actions:[{label:"Close", role:"dismiss"}]});
  });
  await page.locator(".ui-row", {hasText:"Low cost"}).click({button:"right"});
  await page.locator(".nav-menu").first().waitFor();
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowRight");
  const inSub = await page.evaluate(() => document.activeElement.getAttribute("aria-label"));
  await page.keyboard.press("Escape"); await page.waitForTimeout(150);
  out.emptySub = {inSub, ...await page.evaluate(() => ({subClosed:!document.querySelector(".nav-sub.open"), menuOpen:!!document.querySelector(".nav-menu"),
    focus:document.activeElement.textContent.trim(), dialogOpen:window.menuDialog.open}))};
  await page.keyboard.press("Escape"); await page.waitForTimeout(150);
  await page.evaluate(() => window.menuDialog.close());
  // 31: a menu entry's title is its tooltip, on hover and on keyboard focus, and its description; one without has none.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    window.menuButton = K.menuButton("Export", [{label:"Report (HTML)", title:"Every change with its before and after.", run() {}}, {label:"Patch", run() {}},
      {label:"Gerber", title:"Gerber", run() {}}, {label:"Signal, plane, ".repeat(5) + "signal", run() {}}]);
    // The mark works only on menu entries: a button whose tooltip repeats its whole label stays quiet with it.
    window.marked = K.button("Apply"); window.marked.dataset.tooltip = "Apply"; window.marked.dataset.tooltipDescribe = "";
    window.menuDialog = WaffleShell.dialog({title:"Export", body:[window.menuButton, window.marked], actions:[{label:"Close", role:"dismiss"}]});
  });
  await page.evaluate(() => window.menuButton.click());
  const entry = page.locator(".nav-menu-item", {hasText:"Report (HTML)"}), plain = page.locator(".nav-menu-item", {hasText:"Patch"});
  await entry.waitFor();
  // A label too long for its menu ends in "…" inside it; it never runs past the menu's edge.
  const pastMenu = await page.locator(".nav-menu").first().evaluate(menu => menu.scrollWidth - menu.clientWidth);
  const tip = () => page.evaluate(() => { const t = [...document.querySelectorAll(".ui-tooltip")].find(n => n.getBoundingClientRect().width && getComputedStyle(n).visibility !== "hidden" && getComputedStyle(n).display !== "none"); return t?.textContent || ""; });
  await entry.hover(); await page.waitForTimeout(900); const hovered = await tip();
  await plain.hover(); await page.waitForTimeout(900); const plainHover = await tip();
  const same = page.locator(".nav-menu-item", {hasText:"Gerber"}); await same.hover(); await page.waitForTimeout(900);
  const sameHover = await tip(), sameDescription = await same.getAttribute("aria-description");
  await page.mouse.move(0, 0); await page.keyboard.press("Home"); await page.waitForTimeout(900); // the first entry, by key
  const keyed = await page.evaluate(() => document.activeElement.textContent) + " | " + await tip();
  const description = await entry.getAttribute("aria-description");
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.marked.focus()); await page.waitForTimeout(900); const markedFocus = await tip();
  out.menuTips = {pastMenu, hovered, plainHover, sameHover, sameDescription, markedFocus, keyed, description};
  await page.evaluate(() => window.menuDialog.close()); await page.mouse.move(0, 0);
  return out;
}

// Enter in a number field (the numeric engine attached, as features attach it) inside a builder dialog. With form:true
// (a dialog that was a <form> on main) it commits the value and then runs the default action, as the form's submit did;
// with default:false on the primary it only commits; without form it only commits, as builder dialogs did on main.
async function enterInNumber(page) {
  const out = {};
  for (const [name, form, dflt] of [["form", true, true], ["formNoDefault", true, false], ["noForm", false, true]]) {
    await page.evaluate(async ({form, dflt}) => {
      const K = await WaffleLazy.need("WaffleUIKit"), ui = await WaffleLazy.need("WaffleNumericFields"), f = K.field({type:"number", value:"3", label:"Mitre"});
      window.ran = 0;
      window.enterDialog = WaffleShell.dialog({title:"Length tuning", form, body:[K.propRow("Mitre", f)],
        actions:[{label:"Cancel", role:"dismiss"}, {label:"Apply", role:"primary", ...(dflt ? {} : {default:false}), run:() => { window.ran++; }}]});
      ui.attach(f, {}); f.focus(); f.select();
    }, {form, dflt});
    await page.keyboard.type("5"); await page.keyboard.press("Enter"); await page.waitForTimeout(400);
    out[name] = await page.evaluate(() => { const r = {ran:window.ran, open:window.enterDialog.open}; if (window.enterDialog.open) window.enterDialog.close(); return r; });
  }
  return out;
}

// A: K.segmented is a radio group with one tab stop; arrows, Home and End move the choice wherever it sits: a toolbar
// band outside any dialog, a popover and a builder dialog. select(value) chooses without onChange.
async function segmentKeys(page) {
  const out = {};
  for (const where of ["band", "popover", "dialog"]) {
    await page.evaluate(async where => {
      const K = await WaffleLazy.need("WaffleUIKit");
      window.segChanges = [];
      const seg = K.segmented([["all", "All"], ["net", "Net"], ["connection", "Connection"], ["component", "Component"]], {value:"net", label:"Scope", onChange:v => window.segChanges.push(v)});
      window.segHost = where === "dialog" ? WaffleShell.dialog({title:"Autorouter", body:[seg], actions:[{label:"Close", role:"dismiss"}]})
        : where === "popover" ? Object.assign(K.popover({title:"Scope", body:[seg], onClose() {}}), {}) : K.toolbar([seg], {label:"Scope"});
      if (where !== "dialog") { window.segHost.style.cssText = "position:fixed;inset:40px auto auto 40px"; document.body.append(window.segHost); }
      window.seg = seg; seg.querySelector("[aria-checked=true]").focus();
    }, where);
    const state = () => page.evaluate(() => ({focus:document.activeElement.value, checked:window.seg.querySelector("[aria-checked=true]")?.value,
      stops:[...window.seg.children].filter(b => b.tabIndex === 0).length}));
    const steps = {start:await state()};
    await page.keyboard.press("ArrowRight"); steps.right = await state();
    await page.keyboard.press("End"); steps.end = await state();
    await page.keyboard.press("ArrowRight"); steps.wrap = await state();
    await page.keyboard.press("Home"); steps.home = await state();
    await page.keyboard.press("ArrowLeft"); steps.left = await state();
    steps.changes = await page.evaluate(() => { window.seg.select("net"); const r = [...window.segChanges, window.seg.querySelector("[aria-checked=true]").value, window.seg.getAttribute("role"),
      [...window.seg.children].every(b => b.getAttribute("role") === "radio" && !b.hasAttribute("aria-pressed"))];
      if (window.segHost.close) window.segHost.close(); else window.segHost.remove(); return r; });
    out[where] = steps;
  }
  return out;
}

// A segmented control at every width of a dock or a dialog's column, in each place that fills it: every label lies in
// its segment on one line, every segment in the track and the track in its row, on whole pixels; segments are equal
// where equal ones hold their words, and beside its caption the control starts on the value column. Its help
// stands under it, wherever it goes. A user's text that is
// longer than the line, in a table cell whose words do not wrap, takes more lines inside its segment.
async function segmentRoom(page) {
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), preset = WaffleTheme.get().preset;
    const box = K.el("div"), faults = [], seen = {stacked:0, beside:0, twoLines:0};
    box.style.cssText = "position:fixed;inset:0 auto auto 0;--ui-prop-label:84px"; document.body.append(box);
    const fill = g => { g.dataset.fill = ""; return g; }, plain = g => { const d = K.el("div"); d.append(g); return d; };
    const sets = [["Top", "Bottom"], ["Stroke", "TrueType", "BarCode"], ["Row", "Column", "Grid"], ["Simple", "Top-Mid-Bot", "Full stack"],
      ["A · Most", "B · Nominal", "C · Least"], ["All", "Net", "Connection", "Component", "Area"]];
    const field = K.propRow("Field", K.field({value:"1"}));
    box.append(field);
    const groups = sets.flatMap(words => [["row", g => K.propRow("Caption", g)], ["row with help", g => K.propRow("Caption", g, {help:"A note."})], ["fill", g => fill(g)],
      ["setting", g => K.settingRow("Setting", g)], ["plain", plain]].map(([place, put]) => {
      const g = K.segmented(words, {value:words[0], label:words.join("/")}); box.append(put(g)); return {g, place, words};
    }));
    const values = ["Schematic: a thick film resistor of 10 kΩ, 1 %, in 0402", "Board: " + "N".repeat(60)], conflict = K.segmented(values, {value:values[0], label:"Keep", size:"sm"});
    const table = K.el("table", "ui-table"), cell = table.insertRow().insertCell();
    cell.style.cssText = "inline-size:100%;max-inline-size:0"; cell.append(conflict); box.append(table); groups.push({g:conflict, place:"cell", words:values});
    for (const theme of ["light", "hc"]) {
      WaffleTheme.set({preset:theme});
      for (let width = 160; width <= 480; width += 5) {
        box.style.inlineSize = width + "px";
        const column = field.children[1].getBoundingClientRect().left;
        for (const {g, place, words} of groups) {
          const track = g.getBoundingClientRect(), within = (a, b) => a.left >= b.left - .1 && a.right <= b.right + .1;
          const fault = what => faults.push(`${theme} ${width} ${place} ${words.join("/")}: ${what}`);
          const boxes = [...g.children].map(s => s.getBoundingClientRect()), tops = new Set(boxes.map(b => b.top)).size;
          for (const [i, s] of [...g.children].entries()) {
            const range = document.createRange(); range.selectNodeContents(s);
            const text = [...range.getClientRects()];
            if (place !== "cell" && text.length !== 1 || !text.every(line => within(line, boxes[i]))) fault("the label leaves its segment: " + words[i]);
            if (!within(boxes[i], track)) fault("a segment leaves the track: " + words[i]);
          }
          if (place !== "setting" && !within(track, box.getBoundingClientRect())) fault("the track leaves its row");
          if (place !== "cell" && track.height !== Math.round(track.height)) fault("a height of " + track.height);
          if (tops > 1) seen.twoLines++;
          if (!place.startsWith("row")) continue;
          const caption = g.closest(".ui-prop-row").firstElementChild, help = g.nextElementSibling?.getBoundingClientRect(), own = caption.getBoundingClientRect().bottom <= track.top;
          seen[own ? "stacked" : "beside"]++;
          if (Math.abs(track.left - (own ? 0 : column)) > .1) fault("off its column by " + (track.left - (own ? 0 : column)));
          if (help && (help.top < track.bottom || Math.abs(help.left - track.left) > .1 || Math.abs(help.right - track.right) > .1)) fault("the help is not under the control, as wide as it");
          if (tops > 1 && !own) fault("two lines beside the caption");
          const longest = Math.max(...[...g.children].map(s => { const r = document.createRange(); r.selectNodeContents(s); return r.getBoundingClientRect().width; }));
          const widths = boxes.map(b => b.width), equal = track.width / words.length;
          if (tops === 1 && equal > longest + 20 && Math.max(...widths) - Math.min(...widths) > .1) fault("unequal segments with room for equal ones");
        }
      }
    }
    WaffleTheme.set({preset}); box.remove();
    return {faults:faults.slice(0, 12), count:faults.length, seen:Object.values(seen).every(n => n > 0)};
  });
}

// B: a K.list of choices is one tab stop with arrows, in each of its modes (radiogroup, listbox, multi), with rows
// replaced after it is built, beside K.reorderable, a row being named, a row's menu and a caller that handles the
// arrows itself (they never both step).
async function listKeys(page) {
  const out = {};
  const focusTitle = () => page.evaluate(() => document.activeElement.querySelector?.(".ui-row-title")?.textContent ?? document.activeElement.className);
  const stops = sel => page.evaluate(sel => [...document.querySelector(sel).children].filter(r => r.tabIndex === 0).length, sel);
  // Radiogroup (the gallery's Strategy shape): moving chooses, by the row's click; a caller that redraws keeps the focus.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    window.runs = [];
    const draw = chosen => ["Balanced", "Shortest first", "Fanout first"].map(title => K.row({title, checked:title === chosen, run:() => { window.runs.push(title); redraw(title); }}));
    const l = K.list(draw("Balanced"), {role:"radiogroup", label:"Strategy"}); l.id = "keys-radio";
    const redraw = chosen => l.replaceChildren(...draw(chosen));
    window.keysDialog = WaffleShell.dialog({title:"Autorouter", body:[l], actions:[{label:"Close", role:"dismiss"}]});
    l.querySelector("[aria-checked=true]").focus();
  });
  const radio = {stops:await stops("#keys-radio")};
  await page.keyboard.press("ArrowDown"); radio.down = await focusTitle();
  await page.keyboard.press("ArrowUp"); await page.keyboard.press("ArrowUp"); radio.wrap = await focusTitle();
  radio.after = await page.evaluate(() => ({runs:window.runs, checked:document.querySelector("#keys-radio [aria-checked=true] .ui-row-title").textContent}));
  radio.stopsAfter = await stops("#keys-radio");
  await page.evaluate(() => window.keysDialog.close());
  // Listbox: arrows move the focus only; Enter and Space click the row.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    window.clicks = [];
    const l = K.list(["U1", "U2", "U3"].map(title => K.row({title})), {label:"Alternatives"}); l.id = "keys-listbox";
    l.addEventListener("click", e => window.clicks.push(e.target.closest(".ui-row").textContent));
    window.keysDialog = WaffleShell.dialog({title:"Auto place", body:[l], actions:[{label:"Close", role:"dismiss"}]});
    l.firstElementChild.focus();
  });
  const box = {stops:await stops("#keys-listbox")};
  await page.keyboard.press("ArrowDown"); box.down = await focusTitle();
  await page.keyboard.press("End"); box.end = await focusTitle();
  await page.keyboard.press("ArrowDown"); box.clamped = await focusTitle();
  await page.keyboard.press("Enter"); await page.keyboard.press("Home"); await page.keyboard.press(" ");
  box.clicks = await page.evaluate(() => window.clicks); box.open = await page.evaluate(() => window.keysDialog.open);
  // Rows replaced after the list is built: still one tab stop, and arrows still move.
  await page.evaluate(async () => { const K = await WaffleLazy.need("WaffleUIKit"); const l = document.querySelector("#keys-listbox");
    l.replaceChildren(...["Q1", "Q2"].map(title => K.row({title}))); await null; l.firstElementChild.focus(); }); // new rows join on the next microtask
  box.replacedStops = await stops("#keys-listbox"); await page.keyboard.press("ArrowDown"); box.replaced = await focusTitle();
  await page.evaluate(() => window.keysDialog.close());
  // Multi-select, as a native <select multiple>: ↓ selects alone, Shift+↓ extends, Ctrl+↓ moves only, Space toggles.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    window.picked = [];
    const l = K.list(["GND", "VCC", "SDA", "SCL"].map(title => K.row({title, selected:false})), {label:"Nets", multi:true,
      onSelect:rows => window.picked.push(rows.map(r => r.textContent).join(","))}); l.id = "keys-multi";
    window.keysDialog = WaffleShell.dialog({title:"Autorouter", body:[l], actions:[{label:"Close", role:"dismiss"}]});
    l.firstElementChild.focus();
  });
  const sel = () => page.evaluate(() => [...document.querySelectorAll("#keys-multi [aria-selected=true]")].map(r => r.textContent).join(","));
  const multi = {stops:await stops("#keys-multi"), multiselectable:await page.evaluate(() => document.querySelector("#keys-multi").getAttribute("aria-multiselectable"))};
  await page.keyboard.press("ArrowDown"); multi.down = await sel();
  await page.keyboard.press("Shift+ArrowDown"); await page.keyboard.press("Shift+ArrowDown"); multi.extended = await sel();
  await page.keyboard.press("Control+ArrowUp"); multi.moved = [await focusTitle(), await sel()];
  await page.keyboard.press(" "); multi.toggled = await sel();
  await page.keyboard.press("Control+a"); multi.all = await sel();
  multi.reported = await page.evaluate(() => window.picked.at(-1));
  await page.evaluate(() => window.keysDialog.close());
  // Beside K.reorderable (it owns ↑/↓ there), a row being named, a row's menu and a caller's own arrows: one step.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    const r = K.list(["A", "B", "C"].map(title => K.row({title})), {label:"Order"}); r.id = "keys-reorder"; K.reorderable(r, {onMove() {}});
    const own = K.list(["M1", "M2", "M3", "M4"].map(title => K.row({title})), {label:"Search matches"}); own.id = "keys-own";
    own.addEventListener("keydown", e => { const rows = [...own.children], i = rows.indexOf(document.activeElement), to = {ArrowDown:i + 1, ArrowUp:i - 1}[e.key];
      if (to == null || i < 0) return; e.preventDefault(); rows[Math.max(0, Math.min(rows.length - 1, to))].focus(); });
    const named = K.list(["Base", "Low cost"].map(title => K.row({title, menu:[{label:"Rename", run() {}}]})), {label:"Variants"}); named.id = "keys-named";
    window.keysDialog = WaffleShell.dialog({title:"Lists", body:[r, own, named], actions:[{label:"Close", role:"dismiss"}]});
    r.firstElementChild.focus();
  });
  const mixed = {};
  await page.keyboard.press("ArrowDown"); mixed.reorder = await focusTitle();
  await page.evaluate(() => document.querySelector("#keys-own").firstElementChild.focus());
  await page.keyboard.press("ArrowDown"); mixed.own = await focusTitle();
  await page.evaluate(async () => { const K = await WaffleLazy.need("WaffleUIKit"); const row = document.querySelector("#keys-named").firstElementChild; K.nameRow(row, {label:"Variant name"}); });
  await page.keyboard.press("ArrowDown");
  mixed.naming = await page.evaluate(() => document.activeElement.localName + " " + (document.activeElement.closest(".ui-row")?.dataset.editing != null));
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("#keys-named").firstElementChild.focus());
  await page.keyboard.press("Shift+F10"); await page.locator(".nav-menu").first().waitFor();
  mixed.menu = await page.evaluate(() => !!document.activeElement.closest(".nav-menu"));
  await page.keyboard.press("Escape"); await page.waitForTimeout(100);
  await page.evaluate(() => window.keysDialog.close());
  return {radio, box, multi, mixed};
}

// D: the editable pager's page field and Escape. Unedited, one Escape is the dialog's (it closes); after an edit the
// first Escape reverts the number, keeps the focus in the field with the number selected, and a second one closes.
async function pagerEscape(page) {
  const open = () => page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), p = K.pager({unit:"page", editable:true, onJump() {}});
    p.set(2, 12); window.pagerDialog = WaffleShell.dialog({title:"Datasheet", body:[p], actions:[{label:"Close", role:"dismiss"}]});
    p.querySelector("input").focus();
  });
  const state = () => page.evaluate(() => ({open:window.pagerDialog.open, inField:document.activeElement.matches(".ui-pager-input"),
    value:window.pagerDialog.open ? window.pagerDialog.querySelector(".ui-pager-input").value : null}));
  const out = {};
  await open(); await page.keyboard.press("Escape"); out.unedited = await state();
  await open(); await page.keyboard.type("7"); await page.keyboard.press("Escape"); out.edited = await state();
  // The number is selected after the revert (a number field hides its selection): the next digit replaces it.
  await page.keyboard.type("5"); out.selected = (await state()).value; await page.keyboard.press("Escape");
  await page.keyboard.press("Escape"); out.second = await state();
  return out;
}

// Drawing templates follow focus in the editor and when the dialog belongs to a second host document.
async function productListKeys(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:960}, reducedMotion:"reduce"});
  try {
    await page.goto(appURL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.evaluate(async () => {
      // The demo has no drawing: add a blank one, as the dialog geometry suite does.
      await WaffleLazy.need("WaffleDrawingUI");
      const project = structuredClone(WaffleNavHost.project()), board = project.documents.find(d => d.kind === "pcb");
      project.documents.push(WaffleDrawing.create(project, {board:board.id, preset:"blank"}));
      await WaffleNavHost.replaceProject(project, {force:true, dirty:false});
      const drawing = WaffleNavHost.project().documents.find(d => d.kind === "drawing"); await WaffleNavHost.selectDocument(drawing.id);
      await WaffleLazy.need(WaffleLazy.forAction("drawing-templates", "drawing") || []); WaffleNavHost.act("drawing-templates");
    });
    const chooseNext = async scope => {
      const rows = scope.locator("dialog[open] .ui-list [data-template-id]");
      await rows.first().press("ArrowDown");
      assert.ok(await focused(rows.nth(1)), "ArrowDown focuses the next drawing template");
      assert.equal(await rows.nth(1).getAttribute("aria-selected"), "true", "the choice follows focus");
    };
    await chooseNext(page);
    await page.keyboard.press("Escape");
    await page.evaluate(async () => {
      const frame = document.createElement("iframe");
      frame.id = "drawing-window";
      document.body.append(frame);
      const other = frame.contentDocument;
      WaffleHostDocuments.attach(other);
      await WaffleDrawingUI.openTemplatesDialog({project:WaffleNavHost.project, doc:WaffleNavHost.doc, element:other.body});
    });
    await chooseNext(page.frameLocator("#drawing-window"));
  } finally { await page.close(); }
}

// E: a K.toolbar's ends on the frame's edges (E1, E2). A quiet first control's ink starts on the text edge (the title's
// ink) and a quiet last control's ink ends on the trailing edge (the footer's last button box), in a plain body, in a
// manager bar of a banded dialog (Variant management's Actions), in a section head, and in a tool's content beside its
// foot. Returns, per case, the leading and trailing misses in px.
async function toolbarEdges(page) {
  await installCapProbe(page);
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges} = window.capProbe, box = n => n.getBoundingClientRect(), r2 = v => +v.toFixed(2);
    const quiet = label => K.button(label, {variant:"quiet", size:"sm"});
    const lastInk = n => n.querySelector(":scope > svg > use") ? inkEdges(n).right : inkEdges(n.querySelector(":scope > span") || n).right;
    const firstInk = n => inkEdges(n.querySelector(":scope > span") || n).left;
    const ends = (bar, lead, trail) => ({lead:r2(firstInk(bar.firstElementChild) - lead), trail:r2(lastInk(bar.lastElementChild) - trail)});
    const footEnd = d => box([...d.querySelectorAll(".ui-dialog-actions button, .ui-split-foot button, .ui-tool-foot button")].filter(b => b.getClientRects().length).at(-1)).right;
    const out = {};
    {
      const bar = K.toolbar([quiet("Options"), "->", quiet("Clear")], {label:"Find"});
      const d = WaffleShell.dialog({title:"Find text", body:[bar, K.propRow("Find", K.field({value:"R1", label:"Find"}))], actions:[{label:"Close", role:"dismiss"}, {label:"Find all", role:"primary"}]});
      out.body = ends(bar, inkEdges(d.querySelector(".ui-dialog-title")).left, footEnd(d)); d.close();
    }
    {
      const detail = K.checkbox("Since the merge base", {detail:"Show only changes in the selected revision. ".repeat(6)});
      const d = WaffleShell.dialog({title:"History", toolbar:[quiet("Before"), detail, quiet("After")]});
      const bar = d.querySelector(".ui-sheet-toolbar");
      out.band = ends(bar, inkEdges(d.querySelector(".ui-dialog-title")).left, footEnd(d));
      out.band.overflow = bar.scrollWidth - bar.clientWidth;
      d.close();
    }
    {
      const bar = K.toolbar([quiet("Expand all"), "->", quiet("Collapse all")], {label:"Results"});
      const d = WaffleShell.dialog({title:"Results", body:[K.section("Matches", {actions:[bar]}, K.propRow("Find", K.field({value:"R1", label:"Find"})))], actions:[{label:"Close", role:"dismiss"}]});
      out.sectionHead = {trail:r2(lastInk(bar.lastElementChild) - footEnd(d))}; d.close();
    }
    {
      const side = K.el("div", "ui-manager-side"); side.append(K.section("Variants", {quiet:true}, K.list([K.row({title:"Low cost"})], {label:"Variants"})));
      const main = K.el("div", "ui-manager-main"), head = K.el("div", "ui-manager-bar"), tools = K.toolbar([quiet("Make active"), K.menuButton("Actions", [{label:"Duplicate", run() {}}])], {label:"Variant"});
      head.append(K.el("span", null, "Low cost"), tools); main.append(head, K.section("Fitted", {}, K.propRow("Parts", "54 of 62")));
      const split = K.el("div", "ui-split-manager"); split.append(side, main); split.style.blockSize = "300px";
      const d = WaffleShell.dialog({title:"Variant management", size:"large", frame:"banded", body:[split], actions:[{label:"Close", role:"dismiss"}]});
      out.managerBar = {trail:r2(lastInk(tools.lastElementChild) - footEnd(d)), box:r2(box(tools.lastElementChild).right - footEnd(d))}; d.close();
    }
    return out;
  });
}

// E2: a real tool's edges, floating at 560 px (its title is the window strip's tab, 12 px in; its trailing edge clears
// the resize corner, 16 px) and docked in the right side bar (a narrow tool: 8 px). The captions, a toolbar's quiet
// ends, the fields and the foot's last button sit on those edges.
async function toolEdges(browser, touch) {
  const page = await browser.newPage({viewport:{width:1440, height:960}, reducedMotion:"reduce", hasTouch:touch});
  try {
    await page.goto(appURL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await installCapProbe(page);
    return await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), T = await WaffleLazy.need("WaffleToolSurface"), {inkEdges} = window.capProbe;
      const box = n => n.getBoundingClientRect(), r2 = v => +v.toFixed(2), wait = ms => new Promise(r => setTimeout(r, ms));
      const quiet = label => K.button(label, {variant:"quiet", size:"sm"});
      const bar = K.toolbar([quiet("Options"), "->", quiet("Clear")], {label:"Find"}), body = K.el("div");
      body.append(bar, K.propRow("Find", K.field({value:"R1", label:"Find"})));
      const handle = T.open({id:"edge-probe", isCurrent:() => true, title:"Find and replace", defaultSize:{w:560, h:320}, rememberPosition:false,
        build:() => ({content:body, footer:K.button("Find all", {variant:"primary"})})});
      const measure = async () => {
        await wait(400);
        const tool = document.querySelector("[data-tool-surface=edge-probe]"), t = box(tool), floating = tool.closest(".dock-float");
        const tab = floating && [...floating.querySelectorAll(".ui-editor-tab, [role=tab]")].find(n => n.textContent.includes("Find and replace"));
        const text = n => { const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT); while (w.nextNode()) if (w.currentNode.data.trim()) { const r = document.createRange(); r.selectNodeContents(w.currentNode); return r.getBoundingClientRect(); } };
        const foot = box([...tool.querySelectorAll(":scope > .ui-tool-foot button")].at(-1)).right;
        return {title:tab ? r2(text(tab).left - t.left) : null, caption:r2(inkEdges(body.querySelector(".ui-prop-row > span")).left - t.left),
          toolbarLead:r2(text(bar.firstElementChild).left - t.left), field:r2(t.right - box(body.querySelector(".ui-prop-row input")).right),
          toolbarTrail:r2(t.right - text(bar.lastElementChild).right), foot:r2(t.right - foot)};
      };
      const out = {floating:await measure()};
      handle.dock("right"); out.docked = await measure();
      handle.close();
      return out;
    });
  } finally { await page.close(); }
}

// F: a closing menu leaves the document even when its exit cannot run. An entry that opens a file chooser hides the
// window while the menu fades out; motion.js pauses animations in a hidden document, so the faded, inert menu stayed
// until the window was shown again, and opening the menu again left two in the document. Also when the exit is
// cancelled from outside. Returns, per case, whether the exit was running and how many menus are left after it.
async function menuLeaves(page) {
  const out = {};
  const setup = () => page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    document.documentElement.dataset.motion = "full";
    window.opened = null;
    window.leaveButton = K.menuButton("Extensions", [{label:"Install from package…", run() {
      window.opened = WaffleShell.dialog({title:"Install?", body:[K.el("p", null, "Consent")], actions:[{label:"Cancel", role:"dismiss"}, {label:"Install", role:"primary"}]});
    }}, {label:"Browse", run() {}}]);
    window.leaveRow = K.row({title:"Low cost", menu:[{label:"Rename", run() {}}, {label:"Duplicate", run() {}}]});
    window.leaveHost = K.el("div"); window.leaveHost.style.cssText = "position:fixed;inset:40px auto auto 40px;inline-size:300px";
    window.leaveHost.append(K.toolbar([window.leaveButton], {label:"Menu"}), K.list([window.leaveRow], {label:"Variants"}), K.button("Elsewhere"));
    document.body.append(window.leaveHost);
  });
  const teardown = () => page.evaluate(() => { window.opened?.close(); window.leaveHost.remove(); delete document.documentElement.dataset.motion; });
  const menus = text => page.evaluate(text => [...document.querySelectorAll(".nav-menu")].filter(m => m.textContent.includes(text)).length, text);
  // 1. An entry that opens a modal: two frames after the dialog is open, the menu has left the document.
  await setup();
  await page.locator(".action-menu-button", {hasText:"Extensions"}).click();
  const install = page.locator(".nav-menu:not([inert]) .nav-menu-item", {hasText:"Install from package…"}); await install.waitFor();
  await page.waitForTimeout(200); // the entrance has played
  await install.click();
  out.modal = await page.evaluate(async () => {
    await new Promise(r => { const tick = () => window.opened?.open ? r() : requestAnimationFrame(tick); tick(); });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {dialog:window.opened.open, menus:document.querySelectorAll(".nav-menu").length};
  });
  await teardown();
  // 2. A context menu that closes while its exit cannot play (its frames held, as while a native chooser has the
  // window) leaves the document by the exit's own clock. It closes as the focus is taken from it (a dialog's late
  // focus restore), so a later Escape finds no open menu to close.
  await setup();
  await page.locator(".ui-row", {hasText:"Low cost"}).click({button:"right"});
  await page.locator(".nav-menu-portal").waitFor();
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) { const a = animate.apply(this, args); a.pause(); return a; };
    window.restoreAnimate = () => { Element.prototype.animate = animate; };
  });
  await page.locator("button", {hasText:"Elsewhere"}).focus(); // the menu closes on losing the focus
  out.held = await page.evaluate(async () => {
    const t0 = performance.now();
    while (document.querySelector(".nav-menu-portal") && performance.now() - t0 < 1000) await new Promise(r => setTimeout(r, 20));
    window.restoreAnimate();
    return {portal:!!document.querySelector(".nav-menu-portal"), within:performance.now() - t0 < 1000};
  });
  await teardown();
  // 2b. Escape pressed after a right-click but before its menu has loaded (the status bar's menu opens a promise later,
  // status-bar.js): the menu was dismissed before it appeared, so it does not open afterwards and stay open.
  out.early = await page.evaluate(async () => {
    await WaffleLazy.need("WaffleContextMenu");
    const bar = document.querySelector("#status"), box = bar.getBoundingClientRect();
    bar.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, button:2, clientX:box.left + 12, clientY:box.top + box.height / 2}));
    window.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true}));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const left = document.querySelectorAll(".nav-menu-portal").length;
    // (Removing the portal moves the focus out of its menu, which closes it and removes it too.)
    for (const n of [...document.querySelectorAll(".nav-menu-portal")]) if (n.isConnected) try { n.remove(); } catch {}
    await new Promise(r => setTimeout(r, 200));
    // Without the Escape the same request opens its menu (the check is the dismissal, not the menu).
    bar.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, button:2, clientX:box.left + 12, clientY:box.top + box.height / 2}));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const opened = document.querySelectorAll(".nav-menu-portal").length;
    document.querySelector(".nav-menu-portal .nav-menu")?.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}));
    await new Promise(r => setTimeout(r, 200));
    return {left, opened};
  });
  // 3. Open, close and open again in the same moment: exactly one menu with those entries is in the document.
  await setup();
  const button = page.locator(".action-menu-button", {hasText:"Extensions"});
  await button.click(); await page.locator(".nav-menu-item", {hasText:"Browse"}).waitFor(); await page.waitForTimeout(200);
  // An outside press closes it, with its exit (the press as the menu reads it: a pointerdown outside it).
  await page.evaluate(() => document.body.dispatchEvent(new PointerEvent("pointerdown", {bubbles:true})));
  await button.click();
  out.reopen = {menus:await menus("Install from package…"), live:await page.evaluate(() => document.querySelectorAll(".nav-menu:not([inert])").length)};
  await page.keyboard.press("Escape");
  await teardown();
  return out;
}

// A button's menu: the keys of its entries stand at the menu's end on one x, and only the chevron marks a button that opens one.
async function menuKeys(page) {
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), entries = [{label:"Undo", action:"undo"}, {label:"Fit the sheet", action:"fit"}, {label:"More", items:[{label:"Redo", action:"redo"}]}];
    window.keyMenus = K.toolbar([K.menuButton("Keys", entries), WaffleNavCommon.actionMenu(K.iconButton("plus", "Add"), entries)], {label:"Keys"});
    window.keyMenus.style.cssText = "position:fixed;inset:40px auto auto 40px"; document.body.append(window.keyMenus);
  });
  await page.locator(".action-menu-button", {hasText:"Keys"}).click();
  const menu = page.locator(".nav-menu.action-menu:not([inert])").first(); await menu.waitFor(); await page.waitForTimeout(200);
  const out = await menu.evaluate(menu => {
    const ends = [...menu.querySelectorAll(":scope > .nav-menu-item > .ui-shortcut")].map(k => Math.round(menu.getBoundingClientRect().right - k.getBoundingClientRect().right));
    return {keys:ends.length, atEnd:ends.every(e => e === ends[0] && e <= 16), signs:[...window.keyMenus.querySelectorAll("button")].map(b => getComputedStyle(b, "::after").content)};
  });
  await page.keyboard.press("Escape"); await page.evaluate(() => { window.keyMenus.remove(); delete window.keyMenus; });
  return out;
}
async function menuExits(page) {
  const out = {};
  for (const how of ["hidden", "cancelled"]) {
    await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit");
      document.documentElement.dataset.motion = "full"; document.documentElement.setAttribute("data-motion-input", "pointer");
      window.exitButton = K.menuButton("File", [{label:"Open…", run() {}}, {label:"Save", run() {}}]);
      window.exitBar = K.toolbar([window.exitButton], {label:"Menu"}); window.exitBar.style.cssText = "position:fixed;inset:40px auto auto 40px";
      document.body.append(window.exitBar);
    });
    await page.locator(".action-menu-button", {hasText:"File"}).click();
    const item = page.locator(".nav-menu:not([inert]) .nav-menu-item", {hasText:"Open…"}); await item.waitFor();
    await page.waitForTimeout(250);
    await item.click();
    out[how] = await page.evaluate(async how => {
      const menu = [...document.querySelectorAll(".nav-menu")].at(-1), running = !!menu?.getAnimations().length;
      if (how === "hidden") {
        Object.defineProperty(document, "visibilityState", {configurable:true, get:() => "hidden"});
        document.dispatchEvent(new Event("visibilitychange"));
      } else for (const a of menu?.getAnimations() || []) a.cancel();
      await new Promise(r => setTimeout(r, 50));
      const left = document.querySelectorAll(".nav-menu").length;
      delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"));
      window.exitBar.remove(); delete document.documentElement.dataset.motion;
      return {running, left};
    }, how);
  }
  return out;
}

// Two builder dialogs on main that hold number fields and no form: Enter after typing a number only commits it, as on
// main. Align objects keeps its dialog open and does not move the parts; Positional re-annotate PCB keeps its dialog
// open and renames nothing.
async function productEnter(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:960}, reducedMotion:"reduce"});
  try {
    await page.goto(appURL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.evaluate(async () => {
      const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb"); await WaffleNavHost.selectDocument(pcb.id);
      await WaffleLazy.need(WaffleLazy.forAction("align-dialog", "pcb") || []);
      const parts = WaffleNavHost.doc().items.filter(i => i.kind === "part").slice(0, 2);
      WaffleNavHost.select(parts.map(p => p.id)); window.before = JSON.stringify(parts.map(p => [p.x, p.y]));
      WaffleNavHost.act("align-dialog");
    });
    const align = page.getByRole("dialog", {name:"Align objects", exact:true}), spacing = align.getByRole("textbox", {name:/Horizontal spacing/});
    await spacing.waitFor(); await spacing.click(); await spacing.fill(""); await spacing.pressSequentially("3", {delay:20}); await page.waitForTimeout(200);
    await spacing.press("Enter"); await page.waitForTimeout(900);
    const out = {align:await page.evaluate(() => { const ids = WaffleNavHost.selection(), items = WaffleNavHost.doc().items.filter(i => ids.includes(i.id));
      return {open:[...document.querySelectorAll("dialog[open]")].some(d => d.textContent.includes("Align objects")), moved:JSON.stringify(items.map(p => [p.x, p.y])) !== window.before}; })};
    await page.evaluate(() => document.querySelectorAll("dialog[open]").forEach(x => x.close()));
    await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("pcb-annotate", "pcb") || []);
      window.names = JSON.stringify(WaffleNavHost.doc().items.filter(i => i.kind === "part").map(p => p.ref || p.designator || p.name)); WaffleNavHost.act("pcb-annotate"); });
    const annotate = page.getByRole("dialog", {name:"Positional re-annotate PCB", exact:true}); await annotate.waitFor(); await page.waitForTimeout(400);
    const band = annotate.getByRole("textbox", {name:/band tolerance/i}).or(annotate.getByRole("spinbutton", {name:/band tolerance/i})).first();
    await band.click(); const v = await band.inputValue(); await band.fill(""); await band.pressSequentially(v || "1", {delay:20}); await page.waitForTimeout(300);
    await band.press("Enter"); await page.waitForTimeout(1200);
    out.annotate = await page.evaluate(() => ({open:[...document.querySelectorAll("dialog[open]")].some(d => d.textContent.includes("Positional re-annotate PCB")),
      renamed:JSON.stringify(WaffleNavHost.doc().items.filter(i => i.kind === "part").map(p => p.ref || p.designator || p.name)) !== window.names}));
    return out;
  } finally { await page.close(); }
}


// A picker list (K.list with onSelect), with real keys: one tab stop (the selected row, else the first); Up, Down, Home
// and End move the focus without picking; Enter and Space pick (aria-selected moves, onSelect runs); a click picks; a
// row's own action is not a pick; ArrowDown in the search field above hands the focus in; Tab leaves the list.
async function pickerList(page) {
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), search = K.search({label:"Find a variant"});
    window.picks = [];
    const rows = ["Base design", "Low cost", "Evaluation kit", "Prototype"].map(title => K.row({title, actions:title === "Prototype" ? [K.iconButton("delete", "Delete Prototype", {size:"sm"})] : [], reveal:false}));
    const list = K.list(rows, {label:"Variants", onSelect:row => window.picks.push(row.querySelector(".ui-row-title").textContent), search:search.input});
    window.pickerDialog = WaffleShell.dialog({title:"Pick a variant", size:"medium", body:[search, list, K.button("After")], actions:[{label:"Close", role:"dismiss"}]});
    search.input.focus();
  });
  const state = () => page.evaluate(() => ({focus:document.activeElement.querySelector?.(":scope > .ui-row-text .ui-row-title")?.textContent || document.activeElement.getAttribute("aria-label") || document.activeElement.textContent,
    selected:[...document.querySelectorAll(".ui-list[data-select] > [aria-selected=true] .ui-row-title")].map(n => n.textContent), picks:window.picks.splice(0),
    stops:[...document.querySelectorAll(".ui-list[data-select] > [role=option]")].filter(n => n.tabIndex === 0).length}));
  const steps = {};
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("kit");
  const search = page.getByRole("searchbox", {name:"Find a variant"});
  assert.ok(await focused(search));
  assert.equal(await search.inputValue(), "kit", "typing on a picker row passes the first character to the search");
  await page.keyboard.press("ArrowDown"); steps.handIn = await state();
  await page.keyboard.press("ArrowDown"); steps.down = await state();
  await page.keyboard.press("End"); steps.end = await state();
  await page.keyboard.press("ArrowDown"); steps.pastEnd = await state();
  await page.keyboard.press("Home"); steps.home = await state();
  await page.keyboard.press("ArrowUp"); steps.pastStart = await state();
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); steps.enter = await state();
  await page.keyboard.press("ArrowDown"); await page.keyboard.press(" "); steps.space = await state();
  await page.keyboard.press("Tab"); steps.tabOut = await state();
  await page.keyboard.press("Shift+Tab"); steps.tabIn = await state();
  await page.locator(".ui-list[data-select] > [role=option]", {hasText:"Base design"}).click(); steps.click = await state();
  await page.getByRole("button", {name:"Delete Prototype"}).click(); steps.rowAction = await state();
  await page.evaluate(() => window.pickerDialog.close());
  await page.mouse.move(0, 0); // the clicked glyph's tooltip goes with the pointer
  return steps;
}

// The close is bare at rest inside a builder dialog and an older hand-built dialog, as everywhere else, except a × that
// follows a field in an older dialog (the field's own remove control, Sheet templates), which keeps the adopted face; a slider's
// output holds its widest value (the range's ends) without overflowing and without moving the track.
async function smallParts(page) {
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), closes = [K.closeButton(() => {}, "Close"), K.closeButton(() => {}, "Close"), K.closeButton(() => {}, "Remove field")];
    const formats = {"percent":v => v + "\u00a0%", "decimal":v => v.toFixed(1) + "\u00a0%", "millimetres":v => v + "\u00a0mm"};
    const sliders = Object.entries(formats).map(([k, output]) => [k, K.slider({value:100, min:0, max:100, output, label:k})]);
    const parts = K.el("div"), dialog = WaffleShell.dialog({title:"Parts", size:"medium", body:[...sliders.map(([, s]) => s), parts], actions:[{label:"Close", role:"dismiss"}]});
    dialog.querySelector(".ui-dialog-title").after(closes[0]);
    const legacy = K.el("dialog", "work-dialog ui-dialog"), head = K.el("div", "legacy-head"), row = K.el("div", "legacy-field-row");
    head.append(K.el("h2", null, "Templates"), closes[1]); row.append(K.field({value:"Title", label:"Field caption"}), closes[2]);
    legacy.append(head, row); document.body.append(legacy); legacy.show();
    const bare = closes.map(c => getComputedStyle(c).backgroundColor === "rgba(0, 0, 0, 0)");
    const fits = Object.fromEntries(sliders.map(([k, s]) => {
      const out = s.querySelector("output"), r = document.createRange(), width = () => out.getBoundingClientRect().width;
      r.selectNodeContents(out); const atMax = width(), text = r.getBoundingClientRect().width;
      s.input.value = "0"; s.input.dispatchEvent(new Event("input"));
      return [k, text <= atMax && width() === atMax];
    }));
    // A badge in a property row is as wide as it is anywhere else; a real link takes the accent ink, with no line at rest.
    const caption = K.el("div", "ui-prop-row"), badge = K.badge("Draft"), alone = K.badge("Draft"), link = Object.assign(K.el("a", null, "The licence"), {href:"#licence"}), accent = K.el("span");
    caption.append(K.el("span", null, "Lifecycle"), badge); caption.style.inlineSize = "300px"; accent.style.color = "var(--accent-text)"; parts.append(caption, link, accent); accent.append(alone);
    const badgeFits = badge.getBoundingClientRect().width === alone.getBoundingClientRect().width, face = getComputedStyle(link);
    const linkFace = [face.color === getComputedStyle(accent).color, face.textDecorationLine];
    await new Promise(requestAnimationFrame);
    const ends = new Set(sliders.map(([, s]) => s.input.getBoundingClientRect().right));
    dialog.close(); legacy.remove();
    return {bare, fits, ends:ends.size, badgeFits, linkFace};
  });
}

// K.codeBlock keeps its own face (6/8 px padding, 11 px mono on the soft well) inside a hand-built dialog whose legacy
// rules style every pre, and inside a property row's value it is not clipped: its well's outdent shows whole.
async function codeBlocks(page) {
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), legacy = K.el("dialog", "work-dialog ui-dialog");
    const block = K.codeBlock(["kicad-cli pcb export gerbers", "  --layers F.Cu,B.Cu"]), value = K.el("div", "ui-prop-value");
    const inRow = K.codeBlock("make fab"); value.append(inRow);
    const row = K.propRow("Command", value); legacy.append(block, row); document.body.append(legacy); legacy.show();
    const cs = getComputedStyle(block), b = inRow.getBoundingClientRect(), v = value.getBoundingClientRect();
    const out = {padding:cs.padding, font:[cs.fontSize, cs.fontFamily.includes("mono") || cs.fontFamily.includes("Menlo") || cs.fontFamily.includes("monospace")],
      clipped:getComputedStyle(value).overflowX !== "visible" && (b.left < v.left - .5 || b.right > v.right + .5)};
    legacy.remove();
    return out;
  });
}

// A property row's help line starts on its value's text edge: under a field, a read-only value and a headline value.
async function helpLines(page) {
  await installCapProbe(page);
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges, fieldTextX} = window.capProbe;
    const rows = {field:K.propRow("Name", K.field({value:"VREF", label:"Name"}), {help:"Shown on the schematic."}),
      "read-only":K.propRow("Package", "SOT-23-5", {help:"From the library part."}),
      headline:K.propRow("Total", "54 parts", {headline:true, help:"Fitted on this board."})};
    const dialog = WaffleShell.dialog({title:"Help lines", size:"medium", body:Object.values(rows), actions:[{label:"Close", role:"dismiss"}]});
    const out = Object.fromEntries(Object.entries(rows).map(([k, row]) => {
      const value = row.querySelector("input") ? fieldTextX(row.querySelector("input")) : inkEdges(row.querySelector(".ui-prop-value")).left;
      return [k, +(inkEdges(row.querySelector(".ui-prop-help")).left - value).toFixed(2)];
    }));
    dialog.close();
    return out;
  });
}

// A quiet toggle button (STANDARD: a lone mode or state in a toolbar) pressed: the same face as a pressed secondary
// button (selection fill, accent edge), its label readable on it, in light, dark and high-contrast themes.
async function quietPressed(page) {
  const out = {};
  for (const preset of ["light", "dark", "hc"]) {
    await useTheme(page, preset);
    out[preset] = await page.evaluate(async preset => {
      const K = await WaffleLazy.need("WaffleUIKit"), quiet = K.button("Pin", {variant:"quiet", pressed:true}), secondary = K.button("Pin", {pressed:true}), off = K.button("Pin", {variant:"quiet"});
      const bar = K.toolbar([quiet, secondary, off]);
      // On looks on from the state alone: a button without a variant, a small one, and one outside a toolbar.
      const alone = [K.button("Pin", {variant:"quiet", pressed:true}), K.button("Pin", {size:"sm", pressed:true}), Object.assign(K.el("button", "ui-button", "Pin"), {ariaPressed:"true"})];
      const steps = ["true", "step", "page", "false"].map(v => { const r = K.row({title:"Step"}); r.setAttribute("aria-current", v); return r; });
      document.body.append(...alone, ...steps);
      document.body.append(bar);
      const cs = n => getComputedStyle(n), rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => c.startsWith("color(") ? v * 255 : v);
      const lum = c => { const [r, g, b] = rgb(c).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
      const result = {anyPlace:alone.every(b => cs(b).backgroundColor === cs(secondary).backgroundColor), current:steps.map(r => cs(r).backgroundColor === cs(steps[0]).backgroundColor),
        sameFace:cs(quiet).backgroundColor === cs(secondary).backgroundColor && cs(quiet).borderTopColor === cs(secondary).borderTopColor,
        filled:cs(quiet).backgroundColor !== cs(off).backgroundColor, readable:ratio(cs(quiet).color, cs(quiet).backgroundColor) >= 4.5};
      // The chosen segment stands off its track, and its label reads on it (the light theme's white on grey is 1.26:1).
      if (preset !== "hc") { const seg = K.segmented([["a", "A"], ["b", "B"]], {value:"a"}), page = K.el("div"); page.style.background = "var(--surface)"; page.append(seg); document.body.append(page);
        const [r, g, b, a] = cs(seg).backgroundColor.match(/[\d.]+/g).map(Number), base = rgb(cs(page).backgroundColor), on = cs(seg.firstChild);
        const track = "rgb(" + [r, g, b].map((v, i) => v * 255 * a + base[i] * (1 - a)).join(" ") + ")";
        result.segment = ratio(on.backgroundColor, track) >= (preset === "dark" ? 1.5 : 1.2) && ratio(on.color, on.backgroundColor) >= 4.5; page.remove(); }
      for (const n of [bar, ...alone, ...steps]) n.remove();
      return result;
    }, preset);
  }
  await useTheme(page, "light");
  return out;
}

// A number's unit inside its field (R15) in a property row, a settings row, a table cell, a toolbar field and an option
// row: the box carries the field's face (the input inside has none), it is the field's 28 px, the unit ends 9 px inside
// it (its 8 px padding and border), and the unit stands on the value's baseline (rendered: the ink bottoms of "1.27"
// and "mm" on one pixel row).
async function fieldUnits(page) {
  await page.mouse.move(0, 0); // no tooltip over the fields measured in pixels
  const found = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), f = () => K.field({type:"number", value:"1.27", unit:"mm", label:"Clearance"});
    const table = K.el("table", "ui-table"); table.innerHTML = "<tbody><tr><td></td></tr></tbody>"; table.rows[0].cells[0].append(f());
    const option = K.checkbox("Round to"); option.append(f());
    const where = {"property row":K.propRow("Width", f()), "settings row":K.settingRow("Clearance", f()), "table cell":table,
      "toolbar field":K.toolbar([K.toolbarField("Clearance", f())]), "option row":option, "dialog body":f()};
    const dialog = WaffleShell.dialog({title:"Units", size:"medium", body:Object.values(where), actions:[{label:"Close", role:"dismiss"}]});
    window.unitsDialog = dialog;
    document.activeElement?.blur(); // the dialog focuses its first field: its caret is not ink
    const r = n => { const b = n.getBoundingClientRect(); return {x:b.left, y:b.top, width:b.width, height:b.height, right:b.right}; };
    return Object.fromEntries(Object.entries(where).map(([k, host]) => {
      const m = host.matches(".ui-field-measure") ? host : host.querySelector(".ui-field-measure"), input = m.querySelector("input"), unit = m.querySelector(".ui-field-unit"), box = r(m), u = r(unit);
      input.setAttribute("aria-invalid", "true"); const refused = getComputedStyle(m).borderTopColor; input.removeAttribute("aria-invalid");
      const swatch = K.el("i"); swatch.style.color = "var(--error)"; host.append(swatch); const error = getComputedStyle(swatch).color; swatch.remove();
      return [k, {refused:refused === error && refused !== getComputedStyle(m).borderTopColor, face:[getComputedStyle(m).borderTopWidth, getComputedStyle(input).borderTopWidth], height:box.height, unitEnd:+(box.right - u.right).toFixed(2),
        value:{x:box.x + 4, y:box.y + 3, width:24, height:box.height - 6}, unit:{x:u.x, y:box.y + 3, width:u.width, height:box.height - 6}}];
    }));
  });
  const out = {};
  // Dialogs closed by earlier checks fade out over this one: wait for every finite animation before reading pixels.
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().endTime !== Infinity).map(a => a.finished.catch(() => {}))));
  for (const [k, v] of Object.entries(found)) {
    const [value, unit] = await inkBottoms(page, [v.value, v.unit]);
    out[k] = {refused:v.refused, face:v.face, height:v.height, unitEnd:v.unitEnd, baseline:Math.abs(value - unit) <= .5 || `${unit} vs ${value}`};
  }
  await page.evaluate(() => window.unitsDialog.close());
  return out;
}

// Empty states (STANDARD: at the top of what they describe, on the text edge; centred only in a well or a whole empty
// pane): under a section head, in a list, in a popover, in a settings group and in a well.
async function emptyStates(page) {
  await installCapProbe(page);
  return page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {inkEdges} = window.capProbe, out = [];
    const box = n => n.getBoundingClientRect(), on = (label, value, target) => out.push([label, +(value - target).toFixed(2)]);
    const line = text => K.empty({text});
    const section = K.section("Results", {}, line("No results yet. Click Run to check the board."));
    const list = K.list([], {label:"Variants"}); list.append(line("No variants yet."));
    // A feature's own margin for its empty state (Compare's choose-revisions list: .gp-empty) wins over the library's.
    const own = K.list([], {label:"Revisions"}), ownEmpty = line("No revisions."), sheet = K.el("style", null, ".feature-empty {margin:16px}");
    ownEmpty.classList.add("feature-empty"); own.append(ownEmpty); document.head.append(sheet);
    const listed = K.section("Variants", {}, list), group = K.settingGroup("Keyboard", {}, line("No shortcuts match."));
    const well = K.el("div", "ui-cad-well"); well.style.blockSize = "160px"; well.append(K.empty({title:"No preview", text:"Pick a part to see it.", centred:true}));
    const dialog = WaffleShell.dialog({title:"Empty states", size:"medium", body:[section, listed, group, well, own], actions:[{label:"Close", role:"dismiss"}]});
    const pop = K.popover({title:"Matches", body:[line("No matches.")], onClose() {}});
    pop.style.cssText = "position:fixed;inset:40px auto auto 40px"; document.body.append(pop);
    const text = empty => inkEdges(empty.querySelector("p")).left;
    on("under a section head: on the title's text edge", text(section.querySelector(".ui-empty")), inkEdges(section.querySelector(".ui-section-title")).left);
    on("in a list: on the rows' text edge", text(list.querySelector(".ui-empty")), box(list).left + 8);
    on("in a settings group: on the group title's edge", text(group.querySelector(".ui-empty")), inkEdges(group.querySelector(".ui-settings-group-title")).left);
    on("in a popover: on the title's text edge", text(pop.querySelector(".ui-empty")), inkEdges(pop.querySelector(".ui-section-title")).left);
    on("at the top: 4 px under a section head", box(section.querySelector(".ui-empty")).top - box(section.querySelector(".ui-section-head")).bottom, 4);
    const w = box(well), e = box(well.querySelector(".ui-empty"));
    on("in a well: centred", (e.left + e.right) / 2, (w.left + w.right) / 2);
    on("a feature's own margin wins (top)", box(ownEmpty).top - box(own).top - parseFloat(getComputedStyle(own).paddingTop), 16);
    on("a feature's own margin wins (start)", box(ownEmpty).left - box(own).left - parseFloat(getComputedStyle(own).paddingLeft), 16);
    dialog.close(); pop.remove(); sheet.remove();
    return out;
  });
}

// A manager's side list under its heading: + appends a row named in place (K.nameRow), the way a rename works.
// The field's text sits on the title's x and baseline and the row keeps its height; Enter commits, a refused name
// stays open and says why, Escape and an empty name drop the row and give the focus back to +.
async function sideList(page) {
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), names = ["Base design", "Low cost"];
    const rows = names.map(title => K.row({title}));
    const list = K.list(rows, {label:"Variants"}), side = K.el("div", "ui-manager-side");
    const add = async () => {
      const row = K.row({title:""});
      list.append(row);
      const name = await K.nameRow(row, {value:"Variant " + (names.length + 1), label:"New variant name",
        validate:name => names.includes(name) ? `A variant named ${name} exists` : ""});
      if (name == null) { row.remove(); plus.focus(); } else names.push(name);
      window.sideNames = [...names];
    };
    const plus = K.iconButton("plus", "New variant", {size:"sm", run:add});
    list.classList.add("ui-manager-side-list");
    side.style.cssText = "position:fixed;inset:40px auto auto 640px;inline-size:240px;block-size:240px";
    side.append(K.section("Variants", {quiet:true, actions:[plus]}, list));
    document.body.append(side);
    window.side = side;
  });
  const side = page.locator("body > .ui-manager-side"), plus = side.getByRole("button", {name:"New variant"});
  const field = side.getByRole("textbox", {name:"New variant name"});
  // The heading's noun starts on the rows' text; renaming a row keeps its title's x, baseline and the row's height, and
  // Escape gives the focus back to the row (a plain div row: K.nameRow makes it focusable).
  // The field's text against the title's capitals, in rendered pixels (scale 1: within one pixel's rounding).
  await installCapProbe(page);
  const title = await page.evaluate(() => { const row = window.side.querySelectorAll(".ui-row")[1], t = row.querySelector(".ui-row-title"), range = document.createRange();
    range.selectNodeContents(t); const r = range.getBoundingClientRect(); return {x:r.left, y:r.top, width:r.width, height:r.height}; });
  const [titleInk] = await inkCentres(page, [title]);
  const opened = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), {fieldTextX} = window.capProbe, side = window.side, row = side.querySelectorAll(".ui-row")[1];
    const title = row.querySelector(".ui-row-title"), before = {x:title.getBoundingClientRect().left, height:row.getBoundingClientRect().height};
    const head = side.querySelector(".ui-section-title").getBoundingClientRect().left;
    window.naming = K.nameRow(row, {label:"Variant name"});
    const input = row.querySelector("input"), value = [input.value, input.selectionStart, input.selectionEnd], f = input.getBoundingClientRect();
    input.setSelectionRange(input.value.length, input.value.length); input.style.caretColor = "transparent";
    return {head:Math.abs(head - before.x) <= .5, x:Math.abs(fieldTextX(input) - before.x) <= .5, height:row.getBoundingClientRect().height === before.height, value,
      text:{x:fieldTextX(input), y:f.top + 2, width:40, height:f.height - 4}};
  });
  const [fieldInk] = await inkCentres(page, [opened.text]);
  const geometry = await page.evaluate(async () => {
    const row = window.side.querySelectorAll(".ui-row")[1], input = row.querySelector("input");
    input.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}));
    return {cancelled:await window.naming, title:row.querySelector(".ui-row-title")?.textContent, focus:document.activeElement === row};
  });
  Object.assign(geometry, {head:opened.head, x:opened.x, baseline:Math.abs(fieldInk - titleInk) <= .5 || `${fieldInk} vs ${titleInk}`, height:opened.height, value:opened.value});
  assert.deepEqual(geometry, {head:true, x:true, baseline:true, height:true, value:["Low cost", 0, 8], cancelled:null, title:"Low cost", focus:true},
    "a row named in place keeps its title's place and height, and the focus comes back to it");
  const focused = () => page.evaluate(() => document.activeElement.matches("input") ? "field" : document.activeElement.getAttribute("aria-label") || document.activeElement.textContent);
  await plus.click();
  assert.deepEqual(await field.evaluate(n => [n.value, n.selectionStart, n.selectionEnd, n === document.activeElement]), ["Variant 3", 0, 9, true]);
  await field.fill("Low cost");
  await field.press("Enter");
  // The reason is rendered on the field's error line under it, inside the 240 px side list, and describes the field.
  assert.deepEqual(await field.evaluate(n => { const line = n.parentElement.querySelector(":scope > .ui-prop-error"), side = n.closest(".ui-manager-side").getBoundingClientRect(), r = line?.getBoundingClientRect();
    return [n.isConnected, n.getAttribute("aria-invalid"), line?.textContent, !!r && r.height > 0 && r.top >= n.getBoundingClientRect().bottom - .5 && r.right <= side.right && getComputedStyle(line).visibility === "visible",
      document.getElementById(n.getAttribute("aria-describedby"))?.textContent]; }),
    [true, "true", "A variant named Low cost exists", true, "A variant named Low cost exists"], "a refused name stays open and shows why on its error line");
  await field.press("Escape");
  assert.equal(await field.count(), 0);
  assert.equal(await focused(), "New variant", "Escape drops the row and focus returns to +");
  await plus.click();
  await field.fill("");
  await field.press("Enter");
  assert.deepEqual([await side.locator(".ui-row").count(), await focused()], [2, "New variant"], "an empty name drops the row");
  await plus.click();
  await field.fill("Prototype");
  await field.press("Enter");
  assert.deepEqual(await page.evaluate(() => [window.sideNames, [...window.side.querySelectorAll(".ui-row-title")].map(n => n.textContent), document.activeElement.textContent]),
    [["Base design", "Low cost", "Prototype"], ["Base design", "Low cost", "Prototype"], "Prototype"], "Enter creates the item and the focus is on its row");
  // The named row is the list's one tab stop (the keys of a K.list of choices).
  assert.deepEqual(await page.evaluate(() => [document.activeElement.tabIndex, [...window.side.querySelectorAll(".ui-row")].filter(r => r.tabIndex === 0).length]), [0, 1]);
  await page.evaluate(() => window.side.remove());
}

// A side list's rows in a dialog: removing, renaming and duplicating live in each row's context menu (K.row({menu})),
// which opens on a right-click and on Shift+F10, and paints as it does outside a dialog: idle items have no fill, the
// active one takes the menu highlight. A row that has actions beside rows that do not keeps the meta column in line,
// whether its actions show or not.
async function rowMenus(page) {
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    window.menuRuns = [];
    const entries = name => [{label:"Rename", run:() => window.menuRuns.push("Rename " + name)}, {label:"Delete", run:() => window.menuRuns.push("Delete " + name)}];
    const rows = [["Base design", "7 fitted", false], ["Low cost", "5 fitted", true], ["Evaluation kit", "12 fitted", false]].map(([title, meta, removable]) =>
      K.row({title, meta, menu:() => entries(title), actions:removable ? [K.iconButton("delete", "Delete " + title, {size:"sm"})] : []}));
    window.menuDialog = WaffleShell.dialog({title:"Variants", body:[K.list(rows, {label:"Variants"})], actions:[{label:"Close", role:"primary"}]});
  });
  const dialog = page.getByRole("dialog", {name:"Variants"}), rows = dialog.locator(".ui-row");
  const metaEnds = () => rows.evaluateAll(all => all.map(r => Math.round(r.querySelector(".ui-row-meta").getBoundingClientRect().right)));
  const atRest = await metaEnds();
  await rows.nth(1).hover();
  assert.equal(await rows.nth(1).locator(".ui-row-actions").evaluate(n => getComputedStyle(n).visibility), "visible");
  assert.deepEqual([new Set(atRest).size, await metaEnds()], [1, atRest], "every row's meta ends on one line, actions shown or not");
  const faces = async menu => menu.locator(".nav-menu-item").evaluateAll(items => {
    const probe = document.createElement("i"); items[0].closest(".nav-menu").append(probe);
    probe.style.color = "var(--selection)";
    const selection = getComputedStyle(probe).color;
    probe.remove();
    return items.map(item => item === document.activeElement ? getComputedStyle(item).backgroundColor === selection : getComputedStyle(item).backgroundColor);
  });
  await rows.nth(2).click({button:"right"});
  const menu = page.getByRole("menu", {name:"Evaluation kit"});
  await menu.waitFor();
  await page.keyboard.press("ArrowDown");
  assert.deepEqual((await faces(menu)).sort(), ["rgba(0, 0, 0, 0)", true], "a context menu in a dialog: an idle item has no fill, the active one the highlight");
  const onRow = n => rows.nth(n).evaluate(row => document.activeElement === row);
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"detached"});
  assert.ok(await onRow(2), "Escape gives the focus back to the row");
  await rows.nth(2).click({button:"right"});
  await menu.getByRole("menuitem", {name:"Delete"}).click();
  assert.ok(await onRow(2), "a command gives the focus back to the row");
  await rows.nth(1).focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menu", {name:"Low cost"}).getByRole("menuitem", {name:"Rename"}).click();
  assert.ok(await onRow(1));
  assert.deepEqual(await page.evaluate(() => window.menuRuns), ["Delete Evaluation kit", "Rename Low cost"]);
  assert.ok(await dialog.isVisible(), "a context menu's Escape and commands leave the dialog open");
  await page.evaluate(() => window.menuDialog.close());
}

// Contracts the new options must not break: a row's role (a run row is a plain button, a row is an option, a menu or
// press row keeps its role), a popover's default close giving the focus back to its opener, a disabled menu item drawn
// the same inside a dialog as outside, and a wrapping toolbar that still wraps while its buttons keep one line.
async function kitContracts(page) {
  const roles = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), role = r => [r.tagName, r.getAttribute("role")];
    return {run:role(K.row({title:"Open", run() {}})), plain:role(K.row({title:"R12"})), menu:role(K.row({title:"R12", menu:[]})),
      press:role(K.row({title:"Open the board", press:true, run() {}})), tree:role(K.row({title:"Board", depth:1}))};
  });
  assert.deepEqual(roles, {run:["BUTTON", null], plain:["DIV", "option"], menu:["DIV", "option"], press:["BUTTON", null], tree:["DIV", "treeitem"]});

  // The popover's default close: Escape and × remove it and focus its opener.
  await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit"), opener = K.button("Snap");
    document.body.append(opener);
    window.openPopover = () => {
      opener.focus();
      const pop = K.popover({title:"Snap targets", body:[K.checkbox("Grid")]});
      pop.style.cssText = "position:fixed;inset:80px auto auto 80px";
      document.body.append(pop);
      pop.querySelector("input").focus();
    };
    window.popOpener = opener;
  });
  const popover = page.getByRole("dialog", {name:"Snap targets"}), onOpener = () => page.evaluate(() => document.activeElement === window.popOpener);
  await page.evaluate(() => window.openPopover());
  await page.keyboard.press("Escape");
  assert.deepEqual([await popover.count(), await onOpener()], [0, true], "Escape closes the popover and focuses its opener");
  await page.evaluate(() => window.openPopover());
  await popover.getByRole("button", {name:"Close Snap targets"}).click();
  assert.deepEqual([await popover.count(), await onOpener()], [0, true], "× closes the popover and focuses its opener");
  await page.evaluate(() => window.popOpener.remove());

  // A disabled menu item, in a dropdown opened from the page and from a control in a dialog.
  const disabledFace = inDialog => page.evaluate(async inDialog => {
    const K = await WaffleLazy.need("WaffleUIKit"), menus = await WaffleLazy.need("WaffleContextMenu"), trigger = K.button("Edit");
    const d = inDialog ? WaffleShell.dialog({title:"Menu host", body:[trigger], actions:[{label:"Close", role:"primary"}]}) : document.body.appendChild(trigger);
    menus.dropdown(trigger, [{label:"Copy", run() {}}, {label:"Paste", enabled:false}]);
    const item = [...document.querySelectorAll(".nav-menu .nav-menu-item")].find(n => n.textContent.includes("Paste")), cs = getComputedStyle(item);
    const face = {inDialog:!!item.closest("dialog"), opacity:cs.opacity, color:cs.color, fill:cs.backgroundColor, weight:cs.fontWeight};
    menus.close();
    if (inDialog) d.close(); else trigger.remove();
    return face;
  }, inDialog);
  const outside = await disabledFace(false), inside = await disabledFace(true);
  assert.equal(outside.opacity, "0.38", "a disabled menu item outside a dialog draws as on main");
  assert.deepEqual(inside, {...outside, inDialog:true}, "a disabled menu item looks the same in a dialog as outside it");

  // A wrapping toolbar wraps whole buttons onto a second line; its buttons keep one line.
  const wrap = await page.evaluate(async () => {
    const K = await WaffleLazy.need("WaffleUIKit");
    const bar = K.toolbar([K.button("Add separator", {variant:"quiet", size:"sm"}), K.button("Reset all bars", {variant:"quiet", size:"sm"}), K.button("Import", {variant:"quiet", size:"sm"})], {label:"Bars", wrap:true});
    bar.style.cssText = "position:fixed;inset:40px auto auto 40px;inline-size:180px";
    document.body.append(bar);
    const buttons = [...bar.querySelectorAll(".ui-button")], tops = new Set(buttons.map(b => Math.round(b.getBoundingClientRect().top)));
    const starts = [...tops].map(top => buttons.find(b => Math.round(b.getBoundingClientRect().top) === top).getBoundingClientRect().left);
    const out = {lines:tops.size, aligned:new Set(starts).size === 1, oneLine:buttons.every(b => b.getBoundingClientRect().height === 20)};
    bar.remove();
    return out;
  });
  assert.deepEqual(wrap, {lines:2, aligned:true, oneLine:true}, "K.toolbar({wrap}) still wraps its buttons, each on one line");
}

// The parts the dialog standard adds to the library (docs/ui-library.md) and its library defects L1 to L7, measured in
// the real stylesheets: each builder's markup, the geometry that makes it one shape everywhere, and each defect's fix.
async function libraryParts(browser, touch) {
  const page = await browser.newPage({hasTouch:touch, viewport:{width:1200, height:800}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(appURL, {waitUntil:"domcontentloaded"});
    // The Start page opens on launch, modal: close it so presses reach the parts.
    await page.locator("dialog.sp-dialog[open]").waitFor();
    await page.evaluate(() => { for (const d of document.querySelectorAll("dialog.sp-dialog[open]")) d.close(); });
    // L5: a button paints at its size whatever it holds (an icon, a menu's chevron): 20 / 24 px, 44 px on touch.
    const heights = await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), host = K.el("div");
      document.body.append(host);
      const iconed = size => { const b = K.button("Show history", {variant:"quiet", size}); b.prepend(K.icon("history")); return b; };
      const buttons = {sm:iconed("sm"), md:iconed(), menu:K.menuButton("Export", [{label:"Gerber", run() {}}]), plain:K.button("Plain", {size:"sm"})};
      host.append(...Object.values(buttons));
      const out = Object.fromEntries(Object.entries(buttons).map(([k, b]) => [k, b.getBoundingClientRect().height]));
      host.remove();
      return out;
    });
    assert.deepEqual(heights, touch ? {sm:44, md:44, menu:44, plain:44} : {sm:20, md:24, menu:20, plain:20}, "L5: a button with an icon paints at its size");
    {
      const gaps = await migrationGaps(page), tip = "Every change with its before and after.";
      for (const [k, v] of Object.entries(gaps.trailing)) assert.ok(Math.abs(v) <= .5, `the trailing edge: ${k} is ${v} px off`);
      delete gaps.trailing;
      assert.deepEqual(gaps, {nameRow:{overlap:0, x:true, height:true}, help:{stacked:0, stackedError:0, oneColumn:1, lone:0, faces:["11px", true]},
        height:{free:300, dockedOwn:true}, sizes:{compact:20, dot:8, check:14, mark:16}, stackedCaption:"none", popoverHead:[9, 200, 0, true, true], labelWidth:{popover:120, tool:160},
        dimmed:["0.45", "0.45"], wraps:true, icons:[true, true, true], update:["5 commits", "Draft", true, true], emptyMenu:{inMenu:true, menuClosed:true, dialogOpen:true},
        emptySub:{inSub:"Move to", subClosed:true, menuOpen:true, focus:"Move to", dialogOpen:true},
        lead:{narrower:true, x:0, y:true}, bodyRhythm:{sectionRow:12, rowSection:12, sectionSection:12, sectionList:12, listSection:12, rowRow:0, noticeCode:12},
        menuTips:{pastMenu:0, hovered:tip, plainHover:"", sameHover:"", sameDescription:null, markedFocus:"", keyed:"Report (HTML) | " + tip, description:tip}},
        "the migrations' defects and options (items 14 and 18 to 32)");
    }
    assert.deepEqual(await enterInNumber(page), {form:{ran:1, open:false}, formNoDefault:{ran:0, open:true}, noForm:{ran:0, open:true}},
      "Enter in a number field runs the default action in a form dialog (not with default:false); without form it only commits, as on main");
    for (const [preset, faces] of Object.entries(await wellEmpties(page))) for (const [face, ratios] of Object.entries(faces))
      assert.ok(ratios.every(r => r >= 4.5), `an empty state's title and line in a ${face} well read at 4.5:1 (${preset}): ${ratios}`);
    assert.deepEqual(await page.evaluate(async () => { const K = await WaffleLazy.need("WaffleUIKit");
      return [K.diff("1.27 mm", "0.95 mm"), K.diff(null, "0.95 mm"), K.diff("", "0.95 mm"), K.diff("—", "0.95 mm"), K.diff("1.27 mm", null)].map(d => [...d.children].map(n => n.className)); }),
      [["ui-diff-before", "ui-diff-arrow", "ui-diff-after"], ["ui-diff-after"], ["ui-diff-after"], ["ui-diff-after"], ["ui-diff-before"]], "K.diff only marks the side that exists");
    assert.deepEqual(await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), gap = (a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().bottom;
      const q = K.section("Quiet", {quiet:true}, K.propRow("A", "1")), n = K.section("Next", {}, K.propRow("B", "2"));
      const ws = K.el("div", "ui-split-workspace"), rail = K.el("div", "ui-workspace-controls"), s1 = K.section("One", {}, K.propRow("A", "1")), s2 = K.section("Two", {}, K.propRow("B", "2"));
      rail.append(s1, s2); ws.append(rail, K.el("div", "ui-workspace-stage"));
      const d1 = WaffleShell.dialog({title:"Sections", body:[q, n], actions:[{label:"Close", role:"dismiss"}]});
      const d2 = WaffleShell.dialog({title:"Rail", size:"large", body:[ws], actions:[{label:"Close", role:"dismiss"}]});
      const out = [gap(q, n), gap(s1, s2)]; d1.close(); d2.close(); return out;
    }), [12, 12], "12 px between sections: after a quiet one, and in a workspace rail");
    // A plain row of start-aligned small buttons in a body is K.toolbar: its first button's box on the content edge.
    assert.deepEqual(await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), bar = K.toolbar([K.button("Add pad", {size:"sm"}), K.button("Renumber", {size:"sm"})], {label:"Pads"});
      const title = K.section("Pads", {}, K.propRow("Count", "12")), inSection = K.toolbar([K.button("Import", {size:"sm"})], {label:"Import"}); title.append(inSection);
      const d = WaffleShell.dialog({title:"Pads", body:[bar, title], actions:[{label:"Close", role:"dismiss"}]});
      const edge = title.querySelector(".ui-section-head").getBoundingClientRect().left;
      const out = [bar, inSection].map(t => +(t.firstElementChild.getBoundingClientRect().left - edge).toFixed(2)); d.close(); return out;
    }), [0, 0], "a toolbar in a body starts its first button on the content edge");
    assert.deepEqual(await captionTables(page), {96:[0, 0], 120:[0, 0], 160:[0, 0]}, "a caption table's second column stands on the dialog's caption line");
    assert.deepEqual(await cadWells(page), Object.fromEntries(["light", "dark", "classic", "hc"].map(p => [p, Object.fromEntries(["canvas", "paper"].map(f => [f,
      {positioned:true, labelInCorner:true, drawingReads:true, faintMarks:[], labelReads:true}]))])), "a CAD well holds an overlay label and gives its drawing the face's ink");
    {
      const edges = await toolbarEdges(page), near = v => Math.abs(v) <= .5;
      assert.ok(near(edges.body.lead) && near(edges.body.trail) && Object.values(edges.band).every(near) && near(edges.sectionHead.trail) && near(edges.managerBar.trail),
        `E1/E2: a toolbar's quiet ends sit on the title's text edge and the footer's trailing edge (body, section head, manager bar): ${JSON.stringify(edges)}`);
    }
    assert.deepEqual(await menuLeaves(page), {modal:{dialog:true, menus:0}, held:{portal:false, within:true}, early:{left:0, opened:1}, reopen:{menus:1, live:1}},
      "a closed menu leaves the document: under a modal its item opened, when its exit is held, when Escape came before it loaded, and when it opens again at once");
    assert.deepEqual(await menuKeys(page), {keys:2, atEnd:true, signs:["none", "none"]}, "the keys in a button's menu stand at its end; no button draws a sign but the menu button's chevron");
    assert.deepEqual(await menuExits(page), {hidden:{running:true, left:0}, cancelled:{running:true, left:0}},
      "F: a closing menu leaves the document when its exit cannot run (the document hidden) or is cancelled");
    const segSteps = {start:{focus:"net", checked:"net", stops:1}, right:{focus:"connection", checked:"connection", stops:1}, end:{focus:"component", checked:"component", stops:1},
      wrap:{focus:"all", checked:"all", stops:1}, home:{focus:"all", checked:"all", stops:1}, left:{focus:"component", checked:"component", stops:1},
      changes:["connection", "component", "all", "all", "component", "net", "radiogroup", true]};
    assert.deepEqual(await segmentKeys(page), {band:segSteps, popover:segSteps, dialog:segSteps},
      "A: a segmented control is a radio group with one tab stop; arrows, Home and End move the choice in a toolbar band, a popover and a dialog");
    assert.deepEqual(await segmentRoom(page), {faults:[], count:0, seen:true}, "a segmented control keeps every label in its segment at every width");
    assert.deepEqual(await listKeys(page), {
      radio:{stops:1, down:"Shortest first", wrap:"Fanout first", after:{runs:["Shortest first", "Balanced", "Fanout first"], checked:"Fanout first"}, stopsAfter:1},
      box:{stops:1, down:"U2", end:"U3", clamped:"U3", clicks:["U3", "U1"], open:true, replacedStops:1, replaced:"Q2"},
      multi:{stops:1, multiselectable:"true", down:"VCC", extended:"VCC,SDA,SCL", moved:["SDA", "VCC,SDA,SCL"], toggled:"VCC,SCL", all:"GND,VCC,SDA,SCL", reported:"GND,VCC,SDA,SCL"},
      mixed:{reorder:"B", own:"M2", naming:"input true", menu:true}},
      "B: a K.list of choices: one tab stop and arrows in each mode, beside reorderable, naming, a row menu and a caller's own arrows");
    assert.deepEqual(await pagerEscape(page), {unedited:{open:false, inField:false, value:null}, edited:{open:true, inField:true, value:"3"},
      selected:"5", second:{open:false, inField:false, value:null}},
      "D: the pager's Escape reverts only an edit and keeps the focus in the field; unedited, one Escape closes the dialog");
    assert.deepEqual(await pickerList(page), {
      handIn:{focus:"Base design", selected:[], picks:[], stops:1}, down:{focus:"Low cost", selected:[], picks:[], stops:1},
      end:{focus:"Prototype", selected:[], picks:[], stops:1}, pastEnd:{focus:"Prototype", selected:[], picks:[], stops:1},
      home:{focus:"Base design", selected:[], picks:[], stops:1}, pastStart:{focus:"Base design", selected:[], picks:[], stops:1},
      enter:{focus:"Low cost", selected:["Low cost"], picks:["Low cost"], stops:1}, space:{focus:"Evaluation kit", selected:["Evaluation kit"], picks:["Evaluation kit"], stops:1},
      tabOut:{focus:"After", selected:["Evaluation kit"], picks:[], stops:1}, tabIn:{focus:"Evaluation kit", selected:["Evaluation kit"], picks:[], stops:1},
      click:{focus:"Base design", selected:["Base design"], picks:["Base design"], stops:1}, rowAction:{focus:"Delete Prototype", selected:["Base design"], picks:[], stops:1}},
      "a picker list: one tab stop, arrows move, Enter, Space and a click pick, the search field hands the focus in");
    assert.deepEqual(await smallParts(page), {bare:[true, true, false], fits:{percent:true, decimal:true, millimetres:true}, ends:1, badgeFits:true, linkFace:[true, "none"]},
      "the close is bare at rest in dialogs; a slider's output holds its widest value, and the sliders of one form end together; a badge is as wide as its word; a link has one face");
    for (const [check, off] of await listColumns(page)) assert.ok(Math.abs(off) <= .5, `list columns: ${check} is ${off} px off`);
    assert.deepEqual(await codeBlocks(page), {padding:"6px 8px", font:["11px", true], clipped:false}, "a code block keeps its face in a hand-built dialog and is not clipped in a property value");
    for (const [value, off] of Object.entries(await helpLines(page))) assert.ok(Math.abs(off) <= .5, `a help line under a ${value} value is ${off} px off its text`);
    assert.deepEqual(await quietPressed(page), Object.fromEntries(["light", "dark", "hc"].map(p => [p, {anyPlace:true, current:[true, true, true, false], sameFace:true, filled:true, readable:true, ...(p === "hc" ? {} : {segment:true})}])),
      "a pressed quiet button shows the pressed face, readable, in light, dark and high contrast");
    for (const [where, unit] of Object.entries(await fieldUnits(page)))
      assert.deepEqual(unit, {refused:true, face:["1px", "0px"], height:28, unitEnd:9, baseline:true}, `a number's unit inside its field in a ${where} (${touch ? "touch" : "desktop"})`);
    for (const [check, off] of await emptyStates(page)) assert.ok(Math.abs(off) <= .5, `empty state: ${check} is ${off} px off (${touch ? "touch" : "desktop"})`);
    for (const [check, off] of await managerLayouts(page)) assert.ok(Math.abs(off) <= .5, `manager layout: ${check} is ${off} px off (${touch ? "touch" : "desktop"})`);
    if (touch) await touchTargets(page);
    await sideList(page);
    await rowMenus(page);
    if (touch) { assert.deepEqual(errors, []); return; }
    await kitContracts(page);

    const parts = await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), root = document.documentElement;
      const host = K.el("div");
      host.style.cssText = "position:fixed;inset:40px auto auto 40px;inline-size:420px;z-index:100";
      document.body.append(host);
      const css = (node, prop) => getComputedStyle(node).getPropertyValue(prop);
      const box = node => node.getBoundingClientRect();
      const probe = K.el("i"); host.append(probe);
      const token = name => { probe.style.color = `var(${name})`; return getComputedStyle(probe).color; };
      // A computed colour as rgb() (color-mix and color() resolve through the canvas).
      const canvas = Object.assign(document.createElement("canvas"), {width:1, height:1}), ctx = canvas.getContext("2d", {willReadFrequently:true});
      const rgb = c => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data; return `rgb(${r}, ${g}, ${b})`; };
      const out = {};

      // L1: a radio group with nothing chosen paints no circle as chosen; a chosen one takes the primary fill.
      const radios = K.radioGroup([["keep", "Keep"], ["update", "Update"]], {label:"Source"});
      host.append(radios);
      const circles = [...radios.querySelectorAll("input")];
      out.L1 = {indeterminate:circles.every(r => r.matches(":indeterminate")), empty:circles.every(r => css(r, "background-color") === token("--field"))};
      circles[1].click();
      out.L1.chosen = [css(circles[0], "background-color") === token("--field"), css(circles[1], "background-color") === token("--primary")];

      // L3: a row without an icon starts its text on the row's 8 px inset; an icon is 6 px from the title.
      const plain = K.row({title:"R12"}), iconed = K.row({title:"Board", icon:"board"});
      host.append(K.list([plain], {label:"Rows"}), K.list([iconed], {label:"Documents"}));
      const title = row => box(row.querySelector(".ui-row-title"));
      out.L3 = {text:title(plain).left - box(plain).left, icon:box(iconed.querySelector(".ui-row-icon")).left - box(iconed).left,
        gap:title(iconed).left - box(iconed.querySelector(".ui-row-icon")).right};

      // L4: a list's rows share its columns, so badges and text meta end on one line (a badge keeps its own width: it is
      // not stretched to the column) and actions line up.
      const remove = name => K.iconButton("delete", "Remove " + name, {size:"sm"});
      const badged = K.list([K.row({title:"R1", meta:K.badge("Stale", "warning"), actions:[remove("R1")], reveal:false}),
        K.row({title:"A much longer row title", meta:K.badge("Ok"), actions:[remove("R2")], reveal:false})], {label:"Badges"});
      const metas = K.list([K.row({title:"C1", meta:"0402"}), K.row({title:"C2", meta:"10 µF 0805"}), K.row({title:"C3"})], {label:"Meta"});
      host.append(badged, metas);
      const ends = list => [...list.querySelectorAll(".ui-badge")].map(n => Math.round(box(n).right));
      const rights = (list, sel) => [...list.querySelectorAll(sel)].map(n => Math.round(box(n).right));
      const [stale, ok] = badged.querySelectorAll(".ui-badge");
      out.L4 = {badges:new Set(ends(badged)).size, ownWidth:box(ok).width < box(stale).width, actions:new Set(rights(badged, ".ui-row-actions")).size, meta:new Set(rights(metas, ".ui-row-meta")).size};

      // The popover frame: its head (title and ×) on its 8/12/12 inset; × and Escape run onClose; a commit's footer
      // groups 12 px under the body; 340 px, or 480 px for a table; its lists flush.
      let closes = 0;
      const list = K.list([K.row({title:"Grid"})], {label:"Snap targets"});
      const pop = K.popover({title:"Snap", body:[list], status:"2 targets", actions:[K.button("Apply", {variant:"primary"})], onClose:() => closes++});
      host.append(pop);
      const head = pop.firstElementChild, close = head.querySelector(".ui-close"), popFoot = pop.querySelector(":scope > .ui-dialog-actions");
      const inset = side => parseFloat(css(pop, "padding-" + side));
      close.click();
      pop.querySelector(".ui-row").dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}));
      out.popover = {role:pop.getAttribute("role"), name:document.getElementById(pop.getAttribute("aria-labelledby")).textContent,
        head:head.matches(".ui-section-head.ui-popover-head"), close:close.getAttribute("aria-label"), closes,
        inset:[inset("top"), inset("left"), inset("right"), inset("bottom")], max:css(pop, "max-inline-size"),
        foot:[popFoot.querySelector(".ui-split-foot-start .ui-status-text").textContent, popFoot.querySelector(".ui-split-foot-end > button").textContent,
          Math.round(box(popFoot).top - box(list).bottom)],
        flush:Math.round(box(list.firstElementChild.querySelector(".ui-row-title")).left - box(head.querySelector("h2")).left)};
      pop.dataset.table = "";
      out.popover.table = css(pop, "max-inline-size");
      pop.remove();

      // Sections: collapsible (details and summary, the library chevron) and a foot under the list for its rows.
      const open = K.section("Advanced", {collapsible:true}), closed = K.section("Output", {collapsible:true, open:false});
      const withFoot = K.section("Parts", {foot:[K.button("Remove", {size:"sm"})]}, K.list([K.row({title:"R1"})], {label:"Parts"}));
      host.append(open, closed, withFoot);
      out.section = {tag:open.tagName, summary:open.firstElementChild.matches("summary.ui-section-head.ui-disclosure-marker"), open:[open.open, closed.open],
        marker:css(open.firstElementChild, "list-style-type"), foot:Math.round(box(withFoot.lastElementChild).top - box(withFoot.querySelector(".ui-list")).bottom)};

      // Property rows: help in the value column (an error takes its place), the stacked value's caption on the first
      // field's centre line, the headline and code faces, and a short field.
      host.style.setProperty("--ui-prop-label", "120px");
      const helped = K.propRow("Prefix", K.field({value:"TP", short:true, label:"Prefix"}), {help:"Added before each number."});
      const errored = K.propRow("Prefix", K.field({value:"", label:"Prefix"}), {help:"Added before each number.", error:"Required"});
      const stacked = K.el("div"); stacked.append(K.field({value:"VREF", label:"Name"}), K.checkbox("Rename labels too"));
      const topRow = K.propRow("Name", stacked, {top:true});
      const headline = K.propRow("Impedance", "50.2 Ω", {headline:true}), code = K.propRow("Query", "InNet('GND')", {code:true});
      host.append(helped, errored, topRow, headline, code);
      const helpNode = helped.querySelector(".ui-prop-help"), field = helped.querySelector("input");
      const centre = n => (box(n).top + box(n).bottom) / 2, caption = topRow.firstElementChild;
      out.propRow = {help:[css(helpNode, "grid-column-start"), Math.round(box(helpNode).left - box(field).left), helpNode.textContent],
        error:[!!errored.querySelector(".ui-prop-help"), errored.querySelector(".ui-prop-error").textContent],
        short:box(field).width, top:Math.abs(box(caption).top + (box(caption).height + parseFloat(css(caption, "padding-top"))) / 2 - centre(stacked.querySelector("input"))) <= 1,
        headline:css(headline.lastElementChild, "font-size"), code:/mono/i.test(css(code.lastElementChild, "font-family"))};

      // Options with a sentence: the box on the label's line, the detail under it, the meta at the row's end.
      const option = K.checkbox("Include drawings", {detail:"Adds the assembly pages.", meta:K.badge("PDF")});
      const radio = K.radioGroup([{value:"merge", label:"Merge", detail:"Keeps both histories."}], {value:"merge"}).firstElementChild;
      host.append(option, radio);
      const label = option.querySelector(".ui-option-text > span"), detail = option.querySelector(".ui-option-text > .ui-row-detail");
      out.option = {detail:[option.hasAttribute("data-detail"), detail.textContent, box(detail).top >= box(label).bottom - .5],
        box:Math.abs(centre(option.querySelector("input")) - centre(label)) <= 1, meta:Math.round(box(option).right - box(option.lastElementChild).right),
        radio:[radio.hasAttribute("data-detail"), radio.querySelector(".ui-row-detail").textContent],
        named:(n => [n.textContent, n.querySelector("input").getAttribute("aria-label")])(K.checkbox("Include J1.1", {hideLabel:true}))};

      // A slider with its value, a field with its button, a menu button, a toolbar field, a code block.
      const slider = K.slider({value:40, label:"Opacity", output:v => v + " %"});
      const withButton = K.fieldWith(K.field({value:"Board", label:"Project"}), K.iconButton("locate", "Show on board"));
      const menu = K.menuButton("Export", () => [{label:"Gerber", run() {}}]);
      const captioned = K.toolbarField("Before", K.select(["Rev A", "Rev B"], {label:"Before"}));
      const block = K.codeBlock(["line 1", "  line 2"]);
      const narrow = K.toolbar([K.button("Add separator"), K.button("Reset"), K.search({placeholder:"Filter"})], {label:"Narrow"});
      narrow.style.inlineSize = "160px";
      host.append(slider, withButton, menu, captioned, block, narrow);
      slider.input.value = "65"; slider.input.dispatchEvent(new Event("input", {bubbles:true}));
      const [entry, control] = withButton.children;
      out.controls = {slider:[slider.matches(".ui-slider-row"), slider.querySelector("output").value],
        withButton:[Math.round(box(withButton).right - box(control).right), Math.abs(centre(entry) - centre(control)) <= .5, box(entry).width > 300],
        menu:[menu.getAttribute("aria-haspopup"), menu.querySelector("use").getAttribute("href"), getComputedStyle(menu, "::after").content],
        toolbarField:[captioned.matches("label.ui-toolbar-field"), css(captioned.firstElementChild, "color") === token("--muted")],
        code:[block.tagName, css(block, "white-space"), block.textContent, css(block, "margin-left")],
        toolbar:[...narrow.querySelectorAll(".ui-button")].map(b => [b.getBoundingClientRect().height, css(b, "white-space")])};

      // A fixed list is eight rows high and keeps each row's own height; a pressable row's title is in the accent ink.
      const two = () => K.row({title:"AP2112K-3.3", detail:"LDO · SOT-23-5"});
      const free = two(), fixed = K.list([two(), ...Array.from({length:12}, (_, i) => K.row({title:"R" + i}))], {label:"Parts", fixed:true});
      const press = K.row({title:"Open the board", press:true, run() {}});
      host.append(K.list([free], {label:"Free"}), fixed, K.list([press], {label:"Commands"}));
      out.lists = {fixed:box(fixed).height, row:box(fixed.firstElementChild).height === box(free).height,
        press:css(press.querySelector(".ui-row-title"), "color") === token("--accent-text")};

      // Table row actions follow the row rule: hidden at rest with a pointer, shown on the selected row.
      const table = K.el("table", "ui-table"), body = K.el("tbody");
      for (const selected of [false, true]) {
        const tr = K.el("tr"), td = K.el("td"), acts = K.el("span", "ui-row-actions");
        acts.dataset.reveal = ""; acts.append(K.iconButton("delete", "Remove", {size:"sm"}));
        if (selected) tr.setAttribute("aria-selected", "true");
        td.append(acts); tr.append(K.el("td", null, "R1"), td); body.append(tr);
      }
      table.append(body); host.append(table);
      out.tableActions = [...table.querySelectorAll(".ui-row-actions")].map(n => css(n, "opacity"));

      // Settings rows: actions on the heading row, a badge after the caption, a fitted column, a dependent row, a stack.
      const group = K.settingGroup("Updates", {actions:[K.button("Check now", {variant:"quiet", size:"sm"}), K.button("Open log", {variant:"quiet", size:"sm"})]},
        K.settingRow("Check for updates", K.switchRow("Check for updates", {hideLabel:true}), {badge:["Beta", "info"]}),
        K.settingRow("Include previews", K.switchRow("Include previews", {hideLabel:true}), {depends:true}),
        K.settingRow("Server", [K.field({value:"https://example.test", label:"Server"}), K.button("Test", {size:"sm"})], {stack:true}));
      host.append(group);
      const [switched, dependent, stack] = group.querySelectorAll(".ui-settings-row");
      out.settings = {actions:group.querySelectorAll(".ui-settings-group-head > .ui-section-actions > .ui-button").length,
        badge:switched.querySelector(".ui-settings-label > .ui-badge").textContent, fit:switched.querySelector(".ui-settings-control").getBoundingClientRect().width < 60,
        depends:[css(dependent, "padding-left"), getComputedStyle(dependent, "::before").display],
        stack:[css(stack.querySelector(".ui-settings-control"), "flex-direction"), box(stack.querySelector(".ui-button")).top > box(stack.querySelector("input")).bottom]};

      // Faces: a printed page stays white in the dark theme, "No colour", the locate glyph, the workspace heads.
      root.dataset.theme = "dark";
      const print = K.thumb({label:"Sheet 1", face:"print"}), none = K.colorWell({empty:true, label:"Fill"});
      const sec = K.el("div", "ui-workspace-sec-hd"); sec.append(K.el("span", null, "Setup"));
      host.append(print, none, sec);
      out.faces = {print:rgb(css(print.firstElementChild, "background-color")), empty:css(none, "border-top-style"),
        locate:!!document.querySelector("symbol#i-locate"), head:[css(sec, "font-size"), css(sec.firstElementChild, "text-transform"), css(sec, "color") === token("--head-ink")]};
      none.dispatchEvent(new Event("input"));
      out.faces.picked = none.hasAttribute("data-empty");
      root.dataset.theme = "light";
      host.remove();
      return out;
    });
    assert.deepEqual(parts.L1, {indeterminate:true, empty:true, chosen:[true, true]}, "L1: a radio group with nothing chosen paints none chosen");
    // L2: an empty state in a CAD well and in a paper well reads at 4.5:1, title and line, in the light and dark themes and
    // on a light canvas (a theme may make the canvas light).
    assert.deepEqual(await wellContrast(page, true), [true, true, true, true, true, true], "L2: an empty state in a well reads at 4.5:1");
    assert.deepEqual(parts.L3, {text:8, icon:8, gap:6}, "L3: row text on the row's inset");
    assert.deepEqual(parts.L4, {badges:1, ownWidth:true, actions:1, meta:1}, "L4: a list's rows share its columns");
    assert.deepEqual(parts.popover, {role:"dialog", name:"Snap", head:true, close:"Close Snap", closes:2, inset:[8, 12, 12, 12], max:"340px",
      foot:["2 targets", "Apply", 12], flush:0, table:"480px"});
    assert.deepEqual(parts.section, {tag:"DETAILS", summary:true, open:[true, false], marker:"none", foot:8});
    assert.deepEqual(parts.propRow, {help:["2", 0, "Added before each number."], error:[false, "Required"], short:132, top:true, headline:"20px", code:true});
    assert.deepEqual(parts.option, {detail:[true, "Adds the assembly pages.", true], box:true, meta:0, radio:[true, "Keeps both histories."], named:["", "Include J1.1"]});
    assert.deepEqual(parts.controls, {slider:[true, "65 %"], withButton:[0, true, true], menu:["menu", "#i-chevron", "none"],
      toolbarField:[true, true], code:["PRE", "pre", "line 1\n  line 2", "-8px"], toolbar:[[24, "nowrap"], [24, "nowrap"]]});
    assert.deepEqual(parts.lists, {fixed:192, row:true, press:true});
    assert.deepEqual(parts.tableActions, ["0", "1"]);
    assert.deepEqual(parts.settings, {actions:2, badge:"Beta", fit:true, depends:["16px", "none"], stack:["column", true]});
    assert.deepEqual(parts.faces, {print:"rgb(255, 255, 255)", empty:"dashed", locate:true, head:["12px", "none", true], picked:false});

    // The builder's frames: a list is flush (its rows' text on the title's text edge), and a list that is a banded
    // body's only content fills it edge to edge; a footer keeps one row however long its status; no text box has a grip.
    const frames = await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit"), out = {};
      const textEdge = d => [d.querySelector(".ui-row-title"), d.querySelector("h2")].map(n => Math.round(n.getBoundingClientRect().left));
      for (const frame of ["plain", "banded"]) {
        const d = WaffleShell.dialog({title:"Pick a part", frame, body:[K.list([K.row({title:"R12"}), K.row({title:"C4"})], {label:"Parts"})], actions:[{label:"Close", role:"primary"}]});
        const [row, title] = textEdge(d);
        out[frame] = row - title;
        d.close();
      }
      // A text box that is the dialog's whole answer is as wide as the body's text.
      const answer = WaffleShell.dialog({title:"Import", body:[K.el("p", null, "Paste the record."), K.el("textarea", "ui-field")], actions:[{label:"Close", role:"primary"}]});
      const widths = ["textarea", "p"].map(s => Math.round(answer.querySelector(s).getBoundingClientRect().width));
      out.answer = widths[0] - widths[1];
      answer.close();
      // One edge: a sentence opens a banded body where a heading would, a head's last action on show ends on the content
      // edge even with a hidden file input after it, and a cell field's text starts on its column's head.
      await WaffleLazy.need("WaffleSchTemplates");   // loads shell/ui/spreadsheet.css
      const file = K.el("input"), cells = K.el("table", "ui-table ui-sheet-fields"); file.type = "file"; file.hidden = true;
      cells.innerHTML = "<thead><tr><th>Caption</th><th>Value</th></tr></thead><tbody><tr><td></td><td></td></tr></tbody>";
      cells.rows[1].cells[0].append(K.field({label:"Caption", value:"TITLE"})); cells.rows[1].cells[1].append(K.select(["Left", "Right"], {label:"Value"}));
      const section = K.section("Fields", {actions:[K.button("Open file…", {variant:"quiet", size:"sm"}), file]}, cells);
      const edged = WaffleShell.dialog({title:"Edges", frame:"banded", body:[K.el("p", null, "Paste the record."), section], actions:[{label:"Close", role:"primary"}]});
      const at = n => n.getBoundingClientRect(), inset = n => parseFloat(getComputedStyle(n).paddingLeft), open = section.querySelector(".ui-section-actions button");
      out.edges = {first:at(edged.querySelector("p")).top - at(edged.querySelector(".ui-dialog-body")).top, action:at(section).right - at(open).right + inset(open) + 1,
        cells:[0, 1].map(i => Math.round(at(cells.rows[1].cells[i].firstElementChild).left + 1 + inset(cells.rows[1].cells[i].firstElementChild) - at(cells.rows[0].cells[i]).left - inset(cells.rows[0].cells[i])))};
      edged.close();
      const box = K.el("textarea", "ui-field");
      const legacy = document.createElement("dialog");
      legacy.className = "work-dialog";
      legacy.innerHTML = '<h2>Export</h2><div class="work-actions"><span class="ui-dialog-status"></span><button type="button">Cancel</button><button type="button">Export</button></div>';
      legacy.querySelector(".ui-dialog-status").textContent = "Writes every layer of the board and its drill files to the folder you chose. ".repeat(3);
      legacy.style.inlineSize = "320px";
      legacy.append(box);
      WaffleShell.openDialog(legacy, {actions:legacy.querySelector(".work-actions")});
      const row = legacy.querySelector(".work-actions"), buttons = [...row.querySelectorAll("button")];
      out.footer = {oneRow:buttons.every(b => b.getBoundingClientRect().top === buttons[0].getBoundingClientRect().top) && row.getBoundingClientRect().height === buttons[0].getBoundingClientRect().height,
        inside:buttons.every(b => b.getBoundingClientRect().right <= legacy.getBoundingClientRect().right), grip:getComputedStyle(box).resize};
      legacy.close();
      return out;
    });
    assert.deepEqual(frames, {plain:0, banded:0, answer:0, edges:{first:16, action:0, cells:[0, 0]}, footer:{oneRow:true, inside:true, grip:"none"}}, "lists flush in both frames; a text box as wide as the body; a footer keeps one row");

    // L6 and the Preferences page: the current page in the sidebar takes the pale selection; the page title is 16 px
    // with Restore defaults… as a quiet small button on its row; group titles are 13 px.
    await page.evaluate(async () => { await WaffleLazy.need("WafflePrefs"); WafflePrefs.open("general"); });
    const prefs = page.locator(".prf-dialog[open]");
    await prefs.locator(".prf-page-title").waitFor();
    const preferences = await prefs.evaluate(d => {
      const probe = document.createElement("i"); d.append(probe);
      probe.style.color = "var(--selection)";
      const selection = getComputedStyle(probe).color;
      probe.remove();
      const current = d.querySelector(".prf-nav-item[aria-current=page]"), title = d.querySelector(".prf-page-title");
      const restore = [...d.querySelectorAll(".prf-content-head > .ui-section-actions > button")].find(b => b.textContent === "Restore defaults…");
      const centre = n => { const r = n.getBoundingClientRect(); return (r.top + r.bottom) / 2; };
      return {nav:[current.dataset.variant, getComputedStyle(current).backgroundColor === selection],
        title:getComputedStyle(title).fontSize, group:getComputedStyle(d.querySelector(".ui-settings-group-title")).fontSize,
        restore:[restore.dataset.variant, restore.getBoundingClientRect().height, Math.abs(centre(restore) - centre(title)) <= 1], footer:!!d.querySelector(".prf-page-footer")};
    });
    assert.deepEqual(preferences, {nav:["quiet", true], title:"16px", group:"13px", restore:["quiet", 20, true], footer:false}, "L6 and the Preferences title row");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// WaffleShell.dialog's action row: status line, declared initial focus, disabled and busy actions, value results,
// Enter, Escape and focus return to the opener.
async function ownerDialog(browser) {
  const page = await browser.newPage({reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(appURL, {waitUntil:"domcontentloaded"});
    await page.waitForFunction(() => document.querySelector("dialog.sp-dialog[open]"));
    await page.evaluate(() => document.querySelector("dialog.sp-dialog[open]").close());
    const open = () => page.evaluate(() => {
      const opener = document.createElement("button");
      opener.type = "button"; opener.textContent = "Rename…"; opener.id = "rename-opener";
      document.body.append(opener); opener.focus();
      const K = WaffleNavCommon, filter = K.el("input", null, "ui-field"), name = K.el("input", null, "ui-field");
      filter.setAttribute("aria-label", "Filter"); name.setAttribute("aria-label", "Name"); name.value = "VREF";
      const status = K.el("span", null, "Used on 3 sheets");
      window.settle = window.fail = window.signal = null; window.runs = 0; window.closes = 0;
      window.kit = WaffleShell.dialog({title:"Rename net", body:[filter, name], status, initialFocus:() => name, onClose:() => { window.closes++; }, actions:[
        {label:"Cancel", value:"cancelled"},
        {label:"Check", disabled:true, run:() => false},
        {label:"Rename", primary:true, value:{name:"renamed"}, run:(d, signal) => {
          window.runs++; window.signal = signal;
          return new Promise((resolve, reject) => { window.settle = resolve; window.fail = reject; });
        }}
      ]});
      window.kit.done.then(value => { window.result = value; });
      // The row's start group holds the status line, its end group the actions.
      return [...window.kit.querySelectorAll(".work-actions > :is(.ui-split-foot-start,.ui-split-foot-end) > *")].map(n => n.className.includes("ui-dialog-status") ? ["status", n.getAttribute("role")] : [n.textContent, n.disabled]);
    });
    const take = () => page.evaluate(() => { const settle = window.settle; window.settle = null; return settle; });
    // What reaches the shell's status line (WaffleNavHost.info), the app's place for results outside a dialog.
    await page.evaluate(() => { window.notices = []; window.realInfo = WaffleNavHost.info; WaffleNavHost.info = text => { window.notices.push(text); }; });
    assert.deepEqual(await open(), [["status", "status"], ["Cancel", false], ["Check", true], ["Rename", false]], "the status line is announced");
    const dlg = page.getByRole("dialog", {name:"Rename net"});
    const name = dlg.getByRole("textbox", {name:"Name"});
    assert.ok(await focused(name), "initialFocus names a field that is not the first");
    await name.press("Enter");
    await page.waitForFunction(() => window.settle);
    const busy = () => dlg.evaluate(d => [d.querySelector(".work-actions").getAttribute("aria-busy"), d.getAttribute("aria-busy"),
      [...d.querySelectorAll("button")].map(b => [b.inert, b.disabled])]);
    assert.deepEqual(await busy(), ["true", null, [[false, false], [true, true], [true, false]]],
      "a pending run holds the actions that have a run; Cancel stays live; aria-busy is on the action row");
    // The caller owns disabled: a change it makes during the run survives the run.
    await page.evaluate(() => { window.kit.querySelector(".is-primary").disabled = true; });
    await page.evaluate(() => { window.kit.querySelector(".is-primary").click(); });
    await page.evaluate(() => { window.kit.querySelector(".is-primary").disabled = false; window.kit.querySelector(".is-primary").click(); });
    await name.press("Enter");
    assert.deepEqual(await page.evaluate(() => [window.kit.open, window.runs]), [true, 1], "a second press, by a script or by Enter, does not start a second run");
    await page.evaluate(() => { window.kit.querySelector(".is-primary").disabled = true; });
    await page.evaluate(() => window.settle(false));
    await page.waitForFunction(() => !window.kit.querySelector(".work-actions").hasAttribute("aria-busy"));
    assert.deepEqual(await busy(), [null, null, [[false, false], [false, true], [false, true]]], "settling releases the row and keeps what the caller disabled");
    assert.equal(await page.evaluate(() => window.kit.open), true, "a run resolving false keeps the dialog open");
    await page.evaluate(() => { window.kit.querySelector(".is-primary").disabled = false; });
    await dlg.getByRole("button", {name:"Rename"}).click();
    await page.waitForFunction(() => window.runs === 2 && window.settle);
    await page.evaluate(() => { document.activeElement.blur(); const settle = window.settle; window.settle = null; settle(false); });
    await page.waitForFunction(() => !window.kit.querySelector(".work-actions").hasAttribute("aria-busy"));
    assert.ok(await focused(dlg.getByRole("button", {name:"Rename"})), "the pressed button takes back the focus that holding it lost");
    // A rejecting run reports its error and leaves the dialog open with its actions live.
    await name.press("Enter");
    await page.waitForFunction(() => window.runs === 3 && window.fail);
    await page.evaluate(() => window.fail(Error("rename refused")));
    await page.waitForFunction(() => !window.kit.querySelector(".work-actions").hasAttribute("aria-busy"));
    assert.deepEqual(await busy(), [null, null, [[false, false], [false, true], [false, false]]], "a rejecting run releases the row");
    assert.equal(await page.evaluate(() => window.kit.open), true);
    for (let t = 0; t < 40 && !errors.includes("rename refused"); t++) await page.waitForTimeout(25);
    assert.ok(errors.includes("rename refused"), "the rejection is reported");
    errors.splice(errors.indexOf("rename refused"), 1);
    // An uncaught rejection goes to the app's error handler as on main, not to a notice of the dialog's own.
    assert.ok(!(await page.evaluate(() => window.notices)).includes("rename refused"), "a rejection while open is not a dialog notice");
    // A run that shows its failure in the open dialog (its status, then false) raises no notice.
    await name.press("Enter");
    await page.waitForFunction(() => window.runs === 4 && window.settle);
    await page.evaluate(() => { window.notices = []; window.kit.querySelector(".ui-dialog-status").textContent = "Name is taken"; window.settle(false); });
    await page.waitForFunction(() => !window.kit.querySelector(".work-actions").hasAttribute("aria-busy"));
    assert.deepEqual(await page.evaluate(() => [window.kit.open, window.notices]), [true, []], "a failure the open dialog shows is not also a notice");
    await name.press("Enter");
    await page.waitForFunction(() => window.runs === 5 && window.settle);
    await page.evaluate(() => window.settle());
    assert.deepEqual(await page.evaluate(() => window.kit.done), {name:"renamed"}, "done resolves the action's value");
    await page.waitForFunction(() => document.activeElement?.id === "rename-opener");

    // Escape and Cancel stay live during a run: the close aborts the run and resolves as that close would, once.
    for (const [close, want] of [["Escape", null], ["Cancel", "cancelled"]]) {
      await open();
      await name.press("Enter");
      await page.waitForFunction(() => window.settle);
      if (close === "Escape") await page.keyboard.press("Escape");
      else await dlg.getByRole("button", {name:"Cancel"}).click();
      assert.equal(await page.evaluate(() => window.kit.done), want, close + " during a run resolves as it would");
      assert.equal(await page.evaluate(() => window.signal.aborted), true, close + " aborts the run's signal");
      await page.evaluate(() => window.settle({late:true}));
      await page.waitForFunction(() => !window.kit.isConnected);
      await page.waitForTimeout(50);
      assert.deepEqual(await page.evaluate(() => [window.result, window.closes, window.kit.isConnected]), [want, 1, false], "done resolves once");
    }
    assert.deepEqual(await page.evaluate(() => window.notices), [], "a run that succeeds after its dialog closed reports nothing");
    // A run that settles after its dialog closed is not lost: its failure, or the status it left when it would have
    // kept the dialog open, is a notice, once; a run that stops on the abort reports nothing.
    const afterClose = [
      ["fails", () => window.fail(Error("restore failed")), ["restore failed"]],
      ["leaves a status", () => { window.kit.querySelector(".ui-dialog-status").textContent = "Name is taken"; window.settle(false); }, ["Name is taken"]],
      ["resolves false", () => window.settle(false), []],
      ["stops on the abort", () => window.fail(window.signal.reason), []],
    ];
    for (const [what, finish, want] of afterClose) {
      await open();
      await page.evaluate(() => { window.kit.querySelector(".ui-dialog-status").textContent = "Used on 3 sheets"; });
      await name.press("Enter");
      await page.waitForFunction(() => window.settle);
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => window.kit.done), null);
      await page.evaluate(() => { window.notices = []; });
      await page.evaluate(finish);
      await page.waitForTimeout(50);
      assert.deepEqual(await page.evaluate(() => window.notices), want, "a run that " + what + " after its dialog closed");
    }
    assert.ok(!errors.some(e => /restore failed|abort/i.test(e)), "a reported failure is not also an uncaught error");
    await page.evaluate(() => { WaffleNavHost.info = window.realInfo; });
    await open();
    await dlg.getByRole("button", {name:"Cancel"}).click();
    assert.equal(await page.evaluate(() => window.kit.done), "cancelled");
    await page.waitForFunction(() => document.activeElement?.id === "rename-opener");
    // Like a Properties link, a pressed row can rebuild its own panel before the dialog's close frame.
    await open();
    assert.equal(await page.evaluate(async () => {
      const closed = new Promise(resolve => window.kit.addEventListener("close", resolve, {once:true}));
      window.kit.close();
      const row = document.createElement("button");
      document.body.append(row);
      row.dispatchEvent(new PointerEvent("pointerdown", {bubbles:true}));
      row.focus();
      row.remove();
      await closed;
      await new Promise(resolve => requestAnimationFrame(resolve));
      return document.activeElement === document.body;
    }), true, "a closed dialog does not take focus back after another press");
    await open();
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => window.kit.done), null, "Escape resolves null");
    // A cut-off status line shows its full text as a tooltip: a plain node, and a statusLine, whose text child clips.
    for (const kind of ["span", "statusLine"]) {
      await page.evaluate(async kind => {
        const K = await WaffleLazy.need("WaffleUIKit"), text = "3 links are broken in the Sensor board project and they need a rebind before export";
        window.kit = WaffleShell.dialog({title:"Links", body:[], status:kind === "span" ? K.el("span", null, text) : K.statusLine(text),
          actions:[{label:"Cancel"}, {label:"Rebind all", primary:true}]});
        window.kit.style.inlineSize = "360px";
      }, kind);
      await page.hover("dialog[open] .ui-dialog-status");
      await page.waitForFunction(() => { const tip = document.getElementById("waffle-tooltip"); return tip && !tip.hidden && tip.textContent === window.kit.querySelector(".ui-dialog-status").textContent; });
      await page.evaluate(() => window.kit.close());
    }
    // WaffleShell.confirm reports through the action values.
    for (const [press, want] of [["Delete", true], ["Cancel", false], ["Escape", false]]) {
      await page.evaluate(() => { window.asked = WaffleShell.confirm("Their tracks stay.", {title:"Delete 3 parts?", confirmLabel:"Delete", danger:true}); });
      const ask = page.getByRole("dialog", {name:"Delete 3 parts?"});
      if (press === "Escape") await page.keyboard.press("Escape");
      else await ask.getByRole("button", {name:press}).click();
      assert.equal(await page.evaluate(() => window.asked), want, "confirm after " + press);
    }
    // A run that closes the dialog itself (to open another, say) resolves null, as Escape would, sync or async.
    assert.deepEqual(await page.evaluate(() => Promise.all([d => { d.close(); }, async d => { d.close(); }].map(run => {
      const d = WaffleShell.dialog({title:"Hand off", body:[], actions:[{label:"Next", primary:true, value:"next", run}]});
      d.querySelector(".is-primary").click();
      return d.done;
    }))), [null, null]);
    // initialFocus wins over an action marked focus:true, which wins over the first field.
    assert.deepEqual(await page.evaluate(() => [true, false].map(declared => {
      const field = document.createElement("input"), later = document.createElement("input");
      field.setAttribute("aria-label", "First"); later.setAttribute("aria-label", "Later");
      const d = WaffleShell.dialog({title:"Order", body:[field, later], initialFocus:declared ? later : undefined,
        actions:[{label:"Cancel", focus:true}, {label:"OK", primary:true}]});
      const at = document.activeElement.getAttribute("aria-label") || document.activeElement.textContent;
      d.close();
      return at;
    })), ["Later", "Cancel"]);
    // The start point is scrolled into view as the dialog opens: a tall dialog whose first control is at the
    // bottom does not scroll there first (a scroll shows its overlay scrollbar, which unsticks the action row).
    const scrolled = await page.evaluate(async () => {
      const out = [];
      for (const pick of [d => d.querySelector("h2"), d => d.querySelector("textarea"), null]) {
        const top = document.createElement("input"), tall = document.createElement("div"), text = document.createElement("textarea"), seen = [];
        tall.style.blockSize = "2000px"; top.setAttribute("aria-label", "Name"); text.setAttribute("aria-label", "Notes");
        const onScroll = e => seen.push(e.target);
        document.addEventListener("scroll", onScroll, true);
        const d = WaffleShell.dialog({title:"Tall", body:pick ? [tall, text] : [top, tall, text], actions:[{label:"Close"}],
          initialFocus:d => { const n = pick?.(d) ?? text; n.tabIndex = -1; return n; }});
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        document.removeEventListener("scroll", onScroll, true);
        out.push([document.activeElement.tagName, d.scrollTop > 0, seen.includes(d)]);
        d.close();
      }
      return out;
    });
    assert.deepEqual(scrolled, [["H2", false, false], ["TEXTAREA", true, true], ["TEXTAREA", true, true]], "the start point is scrolled into view, and only it");
    // A dialog closes when its project is replaced (aborting a run, resolving null) and stays through a same-project
    // replace; an app dialog stays through both. No listener outlives its dialog.
    const scoped = await page.evaluate(async () => {
      const H = WaffleNavHost, on = H.on, live = new Set();
      H.on = (type, fn, options) => {
        const off = on.call(H, type, fn, options);
        if (type !== "replace") return off;
        const entry = {fn}; live.add(entry);
        return () => { live.delete(entry); return off(); };
      };
      const make = (scope, run) => WaffleShell.dialog({title:"Scoped " + (scope || "project"), scope, body:[],
        actions:[{label:"Cancel"}, {label:"Save", primary:true, run}]});
      try {
        let signal;
        const project = make(undefined, (d, s) => { signal = s; return new Promise(() => {}); }), app = make("app");
        const kept = make();
        project.querySelector(".is-primary").click();
        const listeners = live.size;
        [...live].at(-1).fn({sameProject:true});
        const keptOpen = kept.open;
        kept.close();
        const p = WaffleParts.example(); p.name = "Other";
        await H.openProject(p, {copy:true, dirty:false, forceNewSlot:true});
        const done = await Promise.race([project.done, new Promise(r => setTimeout(() => r("pending"), 1000))]);
        const out = {listeners, keptOpen, project:[project.open, done, signal.aborted], app:app.open, left:live.size};
        app.close();
        return out;
      } finally { H.on = on; }
    });
    assert.deepEqual(scoped, {listeners:2, keptOpen:true, project:[false, null, true], app:true, left:0},
      "a project dialog closes on a project switch and an app dialog stays; no listener is left");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// WaffleShell.dialog's frames, sizes and action roles (docs/ui-library.md › Dialogs): plain and banded, badges, tabs,
// a toolbar, the footer's two groups in one order on every platform, Escape running the dismiss, a destructive
// primary, refusals, update() and the blocking hold.
async function builderFrames(browser, platform) {
  const page = await browser.newPage({viewport:{width:1200, height:800}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(platform => {
    Object.defineProperty(navigator, "platform", {value:platform});
    Object.defineProperty(navigator, "userAgentData", {value:undefined});
  }, platform);
  // A dialog that should have closed fails here, naming itself, instead of hanging the suite.
  const done = () => page.evaluate(() => Promise.race([window.kit.done,
    new Promise((_, reject) => setTimeout(() => reject(Error(`"${window.kit.querySelector("h2").textContent}" is still open`)), 3000))]));
  const isOpen = () => page.evaluate(() => window.kit.open);
  try {
    await page.goto(appURL, {waitUntil:"domcontentloaded"});
    await page.waitForFunction(() => document.querySelector("dialog.sp-dialog[open]"));
    await page.evaluate(async () => { document.querySelector("dialog.sp-dialog[open]").close(); await WaffleLazy.need("WaffleUIKit"); });

    // Sizes: small and medium draw the plain frame, large and workspace the banded one.
    const sizes = await page.evaluate(() => Object.fromEntries(["small", "medium", "large", "workspace"].map(size => {
      const d = WaffleShell.dialog({title:"Size " + size, size, body:[WaffleUIKit.el("p", null, "Body")]});
      const width = d.getBoundingClientRect().width, avail = parseFloat(getComputedStyle(d).maxInlineSize);
      d.close();
      return [size, [size === "workspace" ? width === avail : Math.round(width), d.classList.contains("ui-split-dialog") ? "banded" : "plain"]];
    })));
    assert.deepEqual(sizes, {small:[470, "plain"], medium:[560, "plain"], large:[880, "banded"], workspace:[true, "banded"]}, platform + " sizes");

    // Plain frame with a state badge: the title and badge share a head row; a lone Close (the dismiss) is the primary,
    // and Escape runs it, resolving its value.
    const plain = await page.evaluate(() => {
      const K = WaffleUIKit;
      window.kit = WaffleShell.dialog({title:"Release · Sensor board", badges:[["Ready", "success"]], status:"12 files",
        body:[K.el("p", null, "The release is ready.")], actions:[{label:"Export CSV…", role:"utility"}, {label:"Close", role:"dismiss", value:"closed"}]});
      const d = window.kit, head = d.querySelector(":scope > .ui-dialog-head");
      return {head:[...head.querySelectorAll(":scope > .ui-split-head-main > *")].map(n => [n.tagName, n.textContent, n.dataset.tone || null]),
        close:!!d.querySelector(".ui-close"), close2:d.querySelector(".ui-split-foot-end > button").dataset.variant,
        focus:document.activeElement.textContent};
    });
    assert.deepEqual(plain, {head:[["H2", "Release · Sensor board", null], ["SPAN", "Ready", "success"]], close:false, close2:"primary", focus:"Close"},
      platform + " plain head with a badge; a lone Close beside a utility is the primary and takes focus, not the utility");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "closed", platform + " Escape runs the dismiss and resolves its value");

    // Banded frame: head (title, badge, meta, head action), strip tabs, toolbar, one body region, foot; a fixed height
    // keeps the frame when a tab changes the body.
    await page.evaluate(() => {
      const K = WaffleUIKit, row = name => K.propRow(name, K.field({value:name, label:name}));
      window.kit = WaffleShell.dialog({title:"Layer stack manager", size:"large", height:480, labelWidth:96,
        badges:[["Modified", "warning"]], meta:"6 layers", headActions:[K.button("Import…", {variant:"quiet"})],
        tabs:{items:[["layers", "Layers", 6], ["vias", "Vias"]], onChange:value => window.kit.update({body:[row(value === "vias" ? "Drill" : "Name")]})},
        toolbar:[K.button("Add", {variant:"quiet"}), "|", K.button("Delete", {variant:"quiet"}), "->", K.search({label:"Filter"})],
        body:[row("Name")], status:"1.6 mm", actions:[{label:"Save", role:"primary"}, {label:"Cancel", role:"dismiss"}]});
    });
    const banded = () => page.evaluate(() => {
      const d = window.kit, region = d.querySelector(":scope > .ui-dialog-body"), caption = region.querySelector(".ui-prop-row > :first-child");
      return {parts:[...d.children].map(n => n.tagName.toLowerCase() + "." + n.classList[0]),
        head:[...d.querySelectorAll(".ui-split-head-main > *, .ui-split-head-actions > *")].map(n => n.textContent),
        tabs:[...d.querySelectorAll(".ui-tabs[data-strip] > [role=tab]")].map(t => [t.textContent, t.getAttribute("aria-selected")]),
        panel:region.getAttribute("role") === "tabpanel" && d.querySelector("[aria-selected=true]").getAttribute("aria-controls") === region.id,
        toolbar:[...d.querySelector(".ui-sheet-toolbar[role=toolbar]").children].map(n => n.textContent || n.className),
        caption:[caption.textContent, Math.round(caption.getBoundingClientRect().width)],
        height:d.getBoundingClientRect().height, close:!!d.querySelector(".ui-close")};
    });
    const first = await banded();
    assert.deepEqual(first.parts, ["header.ui-split-head", "div.ui-tabs", "div.ui-sheet-toolbar", "div.ui-dialog-body", "footer.ui-split-foot"]);
    assert.deepEqual(first.head, ["Layer stack manager", "Modified", "6 layers", "Import…"], platform + " banded head");
    assert.deepEqual(first.tabs, [["Layers 6", "true"], ["Vias", "false"]]);
    assert.equal(first.panel, true, "the body region is the tab strip's panel");
    assert.deepEqual(first.toolbar.map(text => text.split(" ")[0]), ["Add", "ui-toolbar-sep", "Delete", "ui-toolbar-spacer", "ui-search"]);
    assert.deepEqual([first.caption, first.height, first.close], [["Name", 96], 480, false], platform + " labelWidth and height; no × beside a footer");
    await page.getByRole("tab", {name:"Vias"}).click();
    const second = await banded();
    assert.deepEqual([second.caption[0], second.height, second.tabs[1][1]], ["Drill", 480, "true"], platform + " a tab changes the body, not the frame");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Cancel");

    // The extension console can finish reloading after the user returns to the canvas.
    assert.deepEqual(await page.evaluate(async () => {
      const K = WaffleUIKit, outside = K.button("Canvas"), pending = Promise.withResolvers();
      const reload = {label:"Reload", role:"primary", run:() => pending.promise};
      document.body.append(outside);
      const d = WaffleShell.dialog({title:"Log", modeless:true, toolbar:[K.button("Clear")], tabs:{items:["Output"]}, actions:[reload]});
      reload.button.focus();
      reload.button.click();
      outside.focus();
      d.update({title:"Log · Updated"});
      pending.resolve(false);
      await pending.promise;
      const result = [d.open, d.matches(":modal"), document.activeElement === outside, d.querySelector("h2").textContent,
        ...[...d.querySelectorAll("[role=toolbar],[role=tablist]")].map(n => n.getAttribute("aria-label"))];
      d.close(); outside.remove();
      return result;
    }), [true, false, true, "Log · Updated", "Log · Updated", "Log · Updated"], "a modeless action leaves focus in the workbench");

    // The footer's groups and order are the same on every platform: utilities and the status at the start;
    // alternatives, the dismiss, Back and the primary at the end, the primary at the far right.
    const footer = await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"New board", status:"Step 2 of 3", footStart:[WaffleUIKit.checkbox("Open when done", {checked:true})],
        actions:[{label:"Next", role:"primary"}, {label:"Skip", role:"utility"},
        {label:"Back", role:"back"}, {label:"Cancel", role:"dismiss"}, {label:"Use template", role:"alternative"}, {label:"Reset", role:"utility"}]});
      const d = window.kit, text = selector => [...d.querySelectorAll(selector)].map(n => n.textContent);
      // A wider system font wraps the end group: the far right is then that of its last row.
      const box = b => b.getBoundingClientRect();
      const right = [...d.querySelectorAll(".ui-dialog-actions button")].sort((a, b) => box(b).right - box(a).right || box(b).bottom - box(a).bottom)[0];
      return {start:text(".ui-split-foot-start > *").map(t => t.trim()), end:text(".ui-split-foot-end > *"), right:right.textContent,
        focus:document.activeElement.textContent};
    });
    assert.deepEqual(footer, {start:["Open when done", "Skip", "Reset", "Step 2 of 3"], end:["Use template", "Cancel", "Back", "Next"], right:"Next",
      focus:"Next"}, platform + " footer order: footStart first, then utilities and status; focus starts on the primary, never a utility");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Cancel");

    // A dismiss with a run: Escape runs it as its button would.
    await page.evaluate(() => {
      window.ran = 0;
      window.kit = WaffleShell.dialog({title:"Pending changes", body:[WaffleUIKit.el("p", null, "Three edits are pending.")],
        actions:[{label:"Keep pending", role:"dismiss", value:"kept", run:() => { window.ran++; }}, {label:"Apply", role:"primary"}]});
    });
    await page.keyboard.press("Escape");
    assert.deepEqual([await done(), await page.evaluate(() => window.ran)], ["kept", 1], platform + " Escape runs the dismiss's run");

    // A destructive primary is not the Enter default, and focus starts on the dismiss.
    await page.evaluate(() => {
      const name = WaffleUIKit.field({value:"Widen tracks", label:"Rule"});
      window.kit = WaffleShell.dialog({title:"Delete Widen tracks?", body:[name],
        actions:[{label:"Delete", role:"primary", variant:"danger"}, {label:"Cancel", role:"dismiss"}]});
    });
    assert.ok(await focused(page.getByRole("textbox", {name:"Rule"})), platform + " focus starts on the body's first control");
    await page.getByRole("textbox", {name:"Rule"}).press("Enter");
    assert.equal(await isOpen(), true, platform + " Enter does not press a destructive primary");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Cancel");
    await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"Delete Widen tracks?", body:[WaffleUIKit.el("p", null, "The rule goes from every class.")],
        actions:[{label:"Delete", role:"primary", variant:"danger"}, {label:"Cancel", role:"dismiss"}, {label:"Export…", role:"utility"}]});
    });
    assert.ok(await focused(page.getByRole("button", {name:"Cancel"})), platform + " without a body control, focus starts on the dismiss beside a destructive primary");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Cancel");

    // One action in both roles ("primary dismiss"): drawn once with the primary's face; Enter and Escape both run it.
    for (const key of ["Escape", "Enter"]) {
      const both = await page.evaluate(() => {
        window.kit = WaffleShell.dialog({title:"Routing paused", body:[WaffleUIKit.field({value:"12", label:"Passes"})],
          actions:[{label:"Details…", role:"utility"}, {label:"Resume", role:"primary dismiss", value:"resumed"}]});
        const b = [...window.kit.querySelectorAll(".ui-split-foot-end > button")];
        return b.map(n => [n.textContent, n.dataset.variant, n.classList.contains("is-primary")]);
      });
      assert.deepEqual(both, [["Resume", "primary", true]], platform + " a primary dismiss is one primary button");
      await page.getByRole("textbox", {name:"Passes"}).press(key);
      assert.equal(await done(), "resumed", platform + " " + key + " runs the primary dismiss");
    }

    // The × comes with no action buttons, even when the footer holds a status line or footStart.
    const statusOnly = await page.evaluate(() => [{status:"Nothing to export"}, {footStart:[WaffleUIKit.checkbox("Show hidden layers")]}].map(extra => {
      const d = WaffleShell.dialog({title:"Export", body:[WaffleUIKit.el("p", null, "No layers are visible.")], actions:[], ...extra});
      const shape = [!!d.querySelector(".ui-dialog-actions"), !!d.querySelector(".ui-dialog-head > .ui-close")];
      d.close();
      return shape;
    }));
    assert.deepEqual(statusOnly, [[true, true], [true, true]], platform + " a footer without buttons keeps the ×");

    // What the standard forbids is refused, naming the dialog.
    const refused = await page.evaluate(() => [
      {actions:[{label:"Save", role:"primary"}, {label:"Apply", primary:true}]},
      {close:true, actions:[{label:"Cancel", role:"dismiss"}]},
      {close:true, actions:[{label:"Save", role:"primary"}]},
      {actions:[{label:"Resume", role:"primary dismiss"}, {label:"Cancel", role:"dismiss"}]},
      {meta:"6 layers"},
      {headActions:[WaffleUIKit.button("Import…")]},
      {actions:[{label:"Cancel", role:"dismiss", focus:true}, {label:"Save", role:"primary"}]},
    ].map(options => { try { WaffleShell.dialog({title:"Refused", ...options}); return "opened"; } catch (error) { return error.message; } })
      .concat(document.querySelectorAll("dialog[open]").length));
    assert.deepEqual(refused, ['Dialog "Refused": it has two primary actions.', 'Dialog "Refused": a × and action buttons both close it.',
      'Dialog "Refused": a × and action buttons both close it.', 'Dialog "Refused": it has two dismiss actions.',
      'Dialog "Refused": meta, head actions, tabs and a toolbar need the banded frame.',
      'Dialog "Refused": meta, head actions, tabs and a toolbar need the banded frame.',
      'Dialog "Refused": focus starts on the primary, not on the dismiss.', 0]);

    // One rule for Enter: it presses the primary from where a question starts and from a box or an option in it.
    for (const at of [null, "checkbox", "radio"]) {
      await page.evaluate(() => {
        const K = WaffleUIKit;
        window.kit = WaffleShell.dialog({title:"Save changes to 2 documents?", body:[K.el("p", null, "Tick what to save."), K.checkbox("Top.SchDoc", {checked:true}),
          K.radioGroup([["here", "Here"], ["copy", "As a copy"]], {value:"here", label:"Where"})],
          actions:[{label:"Don’t save"}, {label:"Cancel", role:"dismiss"}, {label:"Save", role:"primary"}]});
      });
      if (at) await page.getByRole(at).first().focus();
      await page.keyboard.press("Enter");
      assert.equal(await done(), "Save", platform + " Enter presses the primary from " + (at || "the start"));
    }
    // A dialog that starts in a radio group starts on the chosen option, built by the shell or by hand, so Space changes nothing.
    assert.deepEqual(await page.evaluate(() => [body => WaffleShell.dialog({title:"Scope", body, actions:[{label:"Apply", role:"primary"}]}), body => {
      const d = document.createElement("dialog"), title = document.createElement("h2");
      title.textContent = "Scope"; d.append(title, ...body); WaffleShell.openDialog(d);
      return d;
    }].map(open => {
      const d = open([WaffleUIKit.radioGroup([["automatic", "Automatic"], ["global", "Global"]], {value:"global", label:"Scope"})]), at = document.activeElement.value;
      d.close();
      return at;
    })), ["global", "global"], platform + " a dialog starts on the chosen option of its first radio group");
    // The title of a yes/no question asks it, in any script.
    assert.deepEqual(await page.evaluate(() => [undefined, "Delete draft", "Delete the draft?", "削除しますか？"].map(title => {
      try { WaffleShell.confirm("Its edits go with it.", {title}); } catch (error) { return error.message; }
      document.querySelector("dialog[open]").close();
      return true;
    })), ['Confirmation "undefined": its title asks the question.', 'Confirmation "Delete draft": its title asks the question.', true, true], platform + " a confirmation's title asks");
    // The shell's yes/no question follows it too, and never presses a red answer.
    for (const [danger, want] of [[false, true], [true, false]]) {
      await page.evaluate(danger => { window.asked = WaffleShell.confirm("The design changes.", {title:"Apply the merge?", danger}); }, danger);
      await page.keyboard.press("Enter");
      assert.equal(await page.evaluate(() => window.asked), want, platform + (danger ? " a red answer is not Enter's" : " Enter gives the blue answer"));
    }

    // update(): progress and its result share one frame. A Cancel that stops work is secondary; when the result
    // replaces it, focus moves to the new Close.
    const progress = await page.evaluate(() => {
      const K = WaffleUIKit;
      window.kit = WaffleShell.dialog({title:"Export Gerbers", body:[K.progress({value:0.4, label:"Writing layers"})],
        actions:[{label:"Cancel", role:"dismiss", variant:"secondary"}]});
      return [document.activeElement.textContent, document.activeElement.dataset.variant, window.kit.getBoundingClientRect().width];
    });
    assert.deepEqual(progress, ["Cancel", "secondary", 560]);
    const result = await page.evaluate(() => {
      const d = window.kit;
      d.update({body:[WaffleUIKit.el("p", null, "12 files written.")], status:"Done in 2.1 s", actions:[{label:"Close", role:"dismiss"}]});
      return {same:d === window.kit && d.open, body:[...d.querySelectorAll(".ui-dialog-body")].map(n => n.textContent),
        status:d.querySelector(".ui-split-foot-start .ui-status-text").textContent, focus:[document.activeElement.textContent, document.activeElement.dataset.variant],
        width:d.getBoundingClientRect().width};
    });
    assert.deepEqual(result, {same:true, body:["12 files written."], status:"Done in 2.1 s", focus:["Close", "primary"], width:560}, platform + " update()");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Close");

    // update() keeps what it is not given: a status alone swaps only the status line, so the focused Cancel and a
    // press on it survive, and a focused head select keeps the focus. A refused update changes nothing.
    const keep = await page.evaluate(() => {
      const K = WaffleUIKit, units = K.select([["mm", "mm"], ["mil", "mil"]], {label:"Units"});
      window.kit = WaffleShell.dialog({title:"Check clearances", frame:"banded", headActions:[units], status:"Checking…",
        body:[K.field({value:"0.2", label:"Clearance"})], actions:[{label:"Cancel", role:"dismiss"}, {label:"Run", role:"primary"}]});
      const d = window.kit, cancel = d.querySelector(".ui-split-foot-end > button"), head = d.querySelector(".ui-split-head");
      cancel.focus();
      d.update({status:"Checked 12 nets"});
      const kept = [cancel.isConnected, document.activeElement === cancel, head.isConnected, d.querySelector(".ui-status-text").textContent];
      units.focus();
      d.update({status:"Checked 40 nets"});
      kept.push(document.activeElement === units);
      let refused;
      try { d.update({body:[K.el("p", null, "gone")], actions:[{label:"A", role:"primary"}, {label:"B", role:"primary"}]}); } catch (error) { refused = error.message; }
      kept.push(refused, d.querySelector(".ui-dialog-body input")?.getAttribute("aria-label"), cancel.isConnected);
      return kept;
    });
    assert.deepEqual(keep, [true, true, true, "Checked 12 nets", true, 'Dialog "Check clearances": it has two primary actions.', "Clearance", true],
      platform + " update() keeps the buttons, the head and the focus; a refused update changes nothing");
    const cancelBox = await page.getByRole("button", {name:"Cancel"}).boundingBox();
    await page.mouse.move(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2);
    await page.mouse.down();
    await page.evaluate(() => window.kit.update({status:"Checked 80 nets"}));
    await page.mouse.up();
    assert.equal(await done(), "Cancel", platform + " a press on Cancel survives a status update");

    // The dismiss is never held: during a run, Escape (and a click on the dismiss) stops the run, then runs the dismiss.
    // A button that update() adds during the run is held like the others. A disabled dismiss lets Escape close (null).
    const during = await page.evaluate(async () => {
      window.log = [];
      window.kit = WaffleShell.dialog({title:"Pending changes", body:[WaffleUIKit.el("p", null, "Three edits are pending.")],
        actions:[{label:"Keep pending", role:"dismiss", value:"kept", run:() => { window.log.push("dismiss"); }},
          {label:"Apply", role:"primary", run:(d, signal) => new Promise((resolve, reject) => {
            d.update({actions:[{label:"Keep pending", role:"dismiss", value:"kept", run:() => { window.log.push("dismiss"); }},
              {label:"Retry", role:"alternative", run:() => {}}, {label:"Apply", role:"primary", run:() => {}}]});
            signal.addEventListener("abort", () => { window.log.push("aborted"); reject(new DOMException("Stopped", "AbortError")); });
          })}]});
      window.kit.querySelector(".is-primary").click();
      await new Promise(requestAnimationFrame);
      const button = name => [...window.kit.querySelectorAll("button")].find(b => b.textContent === name);
      return [button("Retry").inert, button("Apply").inert, button("Keep pending").inert, window.kit.querySelector(".ui-dialog-actions").getAttribute("aria-busy")];
    });
    assert.deepEqual(during, [true, true, false, "true"], platform + " the run holds every action but the dismiss, the added ones too");
    await page.keyboard.press("Escape");
    assert.deepEqual([await done(), await page.evaluate(() => window.log)], ["kept", ["aborted", "dismiss"]], platform + " Escape stops the run, then runs the dismiss");
    await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"Saving", body:[WaffleUIKit.el("p", null, "Writing the project.")],
        actions:[{label:"Cancel", role:"dismiss", disabled:true}, {label:"Save", role:"primary"}]});
    });
    await page.keyboard.press("Escape");
    assert.equal(await done(), null, platform + " Escape closes past a disabled dismiss, resolving null");

    // A blocking hold has no footer and no ×, and Escape does nothing; it ends when its owner updates or closes it.
    const hold = await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"Waiting for the board", body:[WaffleUIKit.el("p", null, "Waiting for the routing worker.")], actions:[], close:false});
      return [!!window.kit.querySelector(".ui-dialog-actions"), !!window.kit.querySelector(".ui-close")];
    });
    assert.deepEqual(hold, [false, false], platform + " a hold has no footer and no ×");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    assert.equal(await isOpen(), true, platform + " Escape does not end a hold");
    await page.evaluate(() => window.kit.update({actions:[{label:"Close", role:"dismiss"}]}));
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Close");

    // Without a footer the dialog has a × in its head, in both frames; it closes the dialog, resolving null.
    for (const size of ["medium", "large"]) {
      await page.evaluate(size => {
        window.kit = WaffleShell.dialog({title:"Pin report", size, body:[WaffleUIKit.el("p", null, "No pins swapped.")], actions:[]});
      }, size);
      assert.equal(await page.locator(size === "large" ? ".ui-split-head-actions > .ui-close" : ".ui-dialog-head > .ui-close").count(), 1, size + " ×");
      await page.getByRole("button", {name:"Close"}).click();
      assert.equal(await done(), null);
    }

    // The footer keeps one row at 470 px: the status line gives way first, the utility and the end group keep their width.
    const geometry = () => {
      const d = window.kit, status = d.querySelector(".ui-dialog-status"), buttons = [...d.querySelectorAll(".ui-dialog-actions button")];
      const box = d.getBoundingClientRect(), text = status?.querySelector(".ui-status-text");
      const rows = new Set(buttons.map(n => Math.round(n.getBoundingClientRect().top)));
      return {width:box.width, rows:rows.size, cut:text ? text.scrollWidth > text.clientWidth : null,
        whole:buttons.every(b => b.getBoundingClientRect().right <= box.right && b.getBoundingClientRect().left >= box.left && b.scrollWidth <= b.clientWidth && b.getClientRects().length === 1),
        last:buttons.sort((x, y) => y.getBoundingClientRect().bottom - x.getBoundingClientRect().bottom || y.getBoundingClientRect().right - x.getBoundingClientRect().right)[0].textContent};
    };
    await page.evaluate(`window.footGeometry = ${geometry}`);
    const narrow = await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"Re-annotate", size:"small",
        status:"Checked 1,284 nets on 14 sheets; 37 designators change and 12 keep their place on the board",
        actions:[{label:"Preview…", role:"utility"}, {label:"Cancel", role:"dismiss"}, {label:"Re-annotate 37 parts", role:"primary"}]});
      return footGeometry();
    });
    assert.deepEqual(narrow, {width:470, rows:1, cut:true, whole:true, last:"Re-annotate 37 parts"}, platform + " a long status at 470 px gives way first");
    await page.hover("dialog[open] .ui-dialog-status");
    await page.waitForFunction(() => { const tip = document.getElementById("waffle-tooltip"); return tip && !tip.hidden && tip.textContent.startsWith("Checked 1,284 nets") && tip.textContent.endsWith("on the board"); });
    await page.mouse.move(0, 0);
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Cancel");
    // As the last resort, an end group too wide for the dialog wraps, the primary still last; no action is cut.
    const wide = await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"Annotate", size:"small", status:"37 parts",
        actions:[{label:"Behalte die bisherigen Bezeichner bei", role:"alternative"}, {label:"Abbrechen", role:"dismiss"},
          {label:"Alle 37 Bauteile neu annotieren", role:"primary"}]});
      return footGeometry();
    });
    assert.deepEqual([wide.width, wide.rows > 1, wide.whole, wide.last], [470, true, true, "Alle 37 Bauteile neu annotieren"], platform + " a too-wide end group wraps");
    await page.keyboard.press("Escape");
    assert.equal(await done(), "Abbrechen");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

function checkNativeActionButtons() {
  const vm = require("node:vm");
  const root = path.join(__dirname, "../..");
  const retired = [
    "app/packages/pdn/pdn-view.js", "app/packages/thermal/thermal-view.js", "app/packages/si/si.js", "app/packages/stress/stress.js",
    "app/shell/project-io-staging/release-ui.js", "app/packages/fab-outputs/fab-profiles-ui.js", "app/packages/pcb-stackup/stackup-ui.js"
  ];
  for (const file of retired) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.equal(/\bfunction button\s*\(/.test(source), false, file + " restored a local button factory");
    assert.equal(source.includes("WaffleUI.nativeButton"), true, file);
  }
  assert.match(fs.readFileSync(path.join(root, "app/shell/project-io-staging/release-ui.js"), "utf8"), /ariaLabel: title/);
  assert.match(fs.readFileSync(path.join(root, "app/packages/pcb-stackup/stackup-ui.js"), "utf8"), /ariaLabel: title/);
  const css = fs.readFileSync(path.join(root, "app/shell/ui/controls.css"), "utf8");
  assert.match(css, /\.ui-button\[data-variant=primary\][\s\S]{0,500}?--ui-button-fill:var\(--primary\)/);
  assert.match(css, /\.ui-button\[data-variant=danger\][\s\S]{0,240}?--ui-button-fill:var\(--danger-fill\)/);

  const doc = {activeElement: null};
  function create(tag) {
    const attrs = new Map(), classes = new Set(), listeners = new Map();
    let typeValue = "";
    const node = {
      tagName: String(tag).toUpperCase(), form: null, disabled: false, title: "", textContent: "", onclick: null, dataset: {},
      tabIndex: String(tag).toUpperCase() === "BUTTON" ? 0 : -1,
      classList: {
        add(...names) { for (const name of names) if (name) classes.add(name); },
        remove(...names) { for (const name of names) classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      get className() { return [...classes].join(" "); },
      set className(value) { classes.clear(); for (const name of String(value || "").split(/\s+/)) if (name) classes.add(name); },
      setAttribute(name, value) { attrs.set(name, String(value)); if (name === "type") typeValue = String(value); if (name === "class") node.className = String(value); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      hasAttribute(name) { return attrs.has(name); },
      matches(selector) { return String(selector).split(",").some(part => { const item = part.trim(); return item.startsWith(".") && classes.has(item.slice(1)); }); },
      addEventListener(type, fn) { const list = listeners.get(type) || []; list.push(fn); listeners.set(type, list); },
      focus() { if (node.tagName === "BUTTON" ? !node.disabled : node.tabIndex >= 0) doc.activeElement = node; },
      click() {
        if (node.disabled) return;
        const event = {type: "click", target: node, currentTarget: node};
        if (typeof node.onclick === "function") node.onclick(event);
        for (const fn of listeners.get("click") || []) fn(event);
      }
    };
    Object.defineProperty(node, "type", {get() { return typeValue; }, set(value) { typeValue = value == null ? "" : String(value); attrs.set("type", typeValue); }});
    return node;
  }
  doc.createElement = create;
  globalThis.document = doc;
  vm.runInThisContext(fs.readFileSync(path.join(root, "app/shell/ui/dialog.js"), "utf8"), {filename: "app/shell/ui/dialog.js"});
  vm.runInThisContext(fs.readFileSync(path.join(root, "app/shell/ui/kit.js"), "utf8"), {filename: "app/shell/ui/kit.js"});
  const nameOf = node => node.getAttribute("aria-label") || node.textContent || node.title || "";
  const roleOf = node => node.getAttribute("role") || (node.tagName === "BUTTON" ? "button" : "generic");
  // Enter and Space activate an enabled native button. This is the HTML precondition, not a browser dispatcher.
  function keyActivates(node, key) {
    if (key !== "Enter" && key !== " ") return false;
    if (node.tagName !== "BUTTON" || (node.type !== "button" && node.type !== "submit") || node.disabled) return false;
    let fired = 0;
    node.addEventListener("click", () => { fired += 1; });
    node.click();
    return fired === 1;
  }
  const kept = doc.createElement("button");
  kept.textContent = "Keep"; kept.className = "already"; kept.type = "button";
  assert.equal(WaffleUI.button(kept, "quiet", "sm"), kept);
  assert.equal(kept.dataset.variant, "quiet");
  assert.equal(kept.dataset.size, "sm");
  assert.equal(kept.classList.contains("ui-button"), true);
  const adoptedTab = doc.createElement("button");
  adoptedTab.className = "ui-tab"; adoptedTab.type = "button";
  WaffleUI.button(adoptedTab);
  assert.equal(adoptedTab.classList.contains("ui-button"), true, "adopt-only keeps ui-button on a tab");
  let primaryClicks = 0, dangerClicks = 0;
  const primary = WaffleUI.nativeButton("Save", () => { primaryClicks += 1; }, "is-primary", "Save board");
  const danger = WaffleUI.nativeButton("Delete", () => { dangerClicks += 1; }, "vs-danger", "Delete item");
  primary.focus();
  assert.equal(doc.activeElement, primary);
  danger.focus();
  assert.equal(doc.activeElement, danger);
  assert.equal(primary.type, "button");
  assert.equal(danger.type, "button");
  assert.equal(roleOf(primary), "button");
  assert.equal(roleOf(danger), roleOf(primary));
  assert.equal(nameOf(primary), "Save");
  assert.equal(primary.getAttribute("aria-label"), null);
  assert.equal(nameOf(danger), "Delete");
  assert.equal(primary.dataset.variant, "primary");
  assert.equal(danger.dataset.variant, "danger");
  assert.equal(primary.classList.contains("ui-button"), true);
  assert.equal(danger.classList.contains("ui-button"), true);
  assert.equal(keyActivates(primary, "Enter"), true);
  assert.equal(keyActivates(primary, " "), true);
  assert.equal(keyActivates(danger, "Enter"), true);
  assert.equal(keyActivates(danger, " "), true);
  assert.equal(primaryClicks, 2);
  assert.equal(dangerClicks, 2);
  const generic = doc.createElement("span");
  generic.tabIndex = 0; generic.textContent = "Delete"; generic.dataset.variant = "danger";
  generic.focus();
  assert.equal(doc.activeElement, generic);
  assert.equal(roleOf(generic), "generic");
  assert.equal(keyActivates(generic, "Enter"), false);
  assert.equal(keyActivates(generic, " "), false);
  assert.notEqual(roleOf(generic), roleOf(primary));
  const tab = WaffleUI.nativeButton("Views", () => {}, "pdn-tab ui-tab");
  const segment = WaffleUI.nativeButton("A", () => {}, "ui-segment");
  assert.equal(tab.classList.contains("ui-button"), false);
  assert.equal(segment.classList.contains("ui-button"), false);
  assert.equal(tab.type, "button");
  const apply = WaffleUI.nativeButton("Apply profile", () => {}, "fp-go");
  assert.equal(apply.dataset.variant, "primary");
  assert.equal(apply.classList.contains("ui-button"), true);
  const named = WaffleUI.nativeButton("Release", () => {}, "is-primary", "Run pre-flight, then make the versioned release package", {ariaLabel: "Run pre-flight, then make the versioned release package"});
  assert.equal(nameOf(named), "Run pre-flight, then make the versioned release package");
  assert.equal(named.dataset.variant, "primary");
  let kitClicks = 0, blocked = 0;
  const kitButton = WaffleUIKit.button("Pause", {variant: "secondary", size: "sm", title: "Pause run", pressed: false, run() { kitClicks += 1; }});
  assert.equal(kitButton.type, "button");
  assert.equal(kitButton.dataset.variant, "secondary");
  assert.equal(kitButton.dataset.size, "sm");
  assert.equal(kitButton.getAttribute("aria-pressed"), "false");
  assert.equal(kitButton.classList.contains("ui-button"), true);
  assert.equal(nameOf(kitButton), "Pause");
  kitButton.click();
  assert.equal(kitClicks, 1);
  const disabled = WaffleUIKit.button("Delete", {variant: "danger", disabled: true, pressed: true, run() { blocked += 1; }});
  assert.equal(disabled.getAttribute("aria-pressed"), "true");
  assert.equal(keyActivates(disabled, "Enter"), false);
  assert.equal(keyActivates(disabled, " "), false);
  disabled.click();
  assert.equal(blocked, 0);
}

if (require.main === module && process.argv.includes("--native-button")) {
  checkNativeActionButtons();
  console.log("PASS UI03 native action button");
} else if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; });
}
