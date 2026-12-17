"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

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
        sizes:{Delete:touch ? 44 : 20, Cancel:touch ? 44 : 24, Save:touch ? 44 : 28}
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
      if (platform === "MacIntel") {
        await page.locator('dialog.sp-dialog[open] [data-start-action="demo"]').click();
        await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
        await page.evaluate(() => { WaffleNavHost.act("rule-sets"); });
        const rules = page.locator("dialog.rset-dialog[open]");
        await rules.getByRole("textbox", {name:"Rule set name"}).fill("Board rule fixture");
        await rules.getByRole("button", {name:"New", exact:true}).click();
        await rules.getByRole("option", {name:/Board rule fixture/, selected:true}).waitFor();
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
    assert.deepEqual(await page.evaluate(() => [window.kit.open, window.detailClosures, !!window.focusedDetachedOpener]),
      [true,2,false]);

    await field.press("Enter");
    await form.waitFor();
    await field.fill("Retained form validation");
    await field.press("Enter");
    await page.waitForFunction(() => !window.kit.isConnected && window.formDisposed === true);
    assert.deepEqual(await page.evaluate(() => [window.kit.returnValue,window.formDisposed]), ["submitted",true]);
  } finally { await page.close(); }
  await ownerDialog(browser);
  for (const platform of ["MacIntel", "Win32"]) await builderFrames(browser, platform);
  console.log("PASS shared UI kit in Chromium · button themes and sizes, primary-last order, safe defaults, forms, keyboard selection and nested modal focus");
};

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
      await page.evaluate(() => { window.asked = WaffleShell.confirm("Delete 3 parts?", {confirmLabel:"Delete", danger:true}); });
      const ask = page.getByRole("dialog", {name:"Confirm"});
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
    // scope:"project" closes the dialog when its project is replaced (aborting a run, resolving null) and keeps it for a
    // same-project replace; an app dialog stays. No listener outlives its dialog.
    const scoped = await page.evaluate(async () => {
      const H = WaffleNavHost, on = H.on, live = new Set();
      H.on = (type, fn, options) => {
        const off = on.call(H, type, fn, options);
        if (type !== "replace") return off;
        const entry = {fn}; live.add(entry);
        return () => { live.delete(entry); return off(); };
      };
      const make = (scope, run) => WaffleShell.dialog({title:"Scoped " + scope, scope, body:[],
        actions:[{label:"Cancel"}, {label:"Save", primary:true, run}]});
      try {
        let signal;
        const project = make("project", (d, s) => { signal = s; return new Promise(() => {}); }), app = make("app");
        const kept = make("project");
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

    // The footer's groups and order are the same on every platform: utilities and the status at the start;
    // alternatives, the dismiss, Back and the primary at the end, the primary at the far right.
    const footer = await page.evaluate(() => {
      window.kit = WaffleShell.dialog({title:"New board", status:"Step 2 of 3", footStart:[WaffleUIKit.checkbox("Open when done", {checked:true})],
        actions:[{label:"Next", role:"primary"}, {label:"Skip", role:"utility"},
        {label:"Back", role:"back"}, {label:"Cancel", role:"dismiss"}, {label:"Use template", role:"alternative"}, {label:"Reset", role:"utility"}]});
      const d = window.kit, text = selector => [...d.querySelectorAll(selector)].map(n => n.textContent);
      const right = [...d.querySelectorAll(".ui-dialog-actions button")].sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0];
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
    ].map(options => { try { WaffleShell.dialog({title:"Refused", ...options}); return "opened"; } catch (error) { return error.message; } })
      .concat(document.querySelectorAll("dialog[open]").length));
    assert.deepEqual(refused, ['Dialog "Refused": it has two primary actions.', 'Dialog "Refused": a × and action buttons both close it.',
      'Dialog "Refused": a × and action buttons both close it.', 'Dialog "Refused": it has two dismiss actions.',
      'Dialog "Refused": meta, head actions, tabs and a toolbar need the banded frame.',
      'Dialog "Refused": meta, head actions, tabs and a toolbar need the banded frame.', 0]);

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
  const fs = require("node:fs");
  const vm = require("node:vm");
  const root = path.join(__dirname, "../..");
  const retired = [
    "app/packages/pdn/pdn-view.js", "app/packages/thermal/thermal-view.js", "app/packages/si/si.js", "app/packages/stress/stress.js",
    "app/shell/project-io-staging/release-ui.js", "app/packages/fab-outputs/fab-profiles.js", "app/packages/pcb-stackup/stackup.js"
  ];
  for (const file of retired) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.equal(/\bfunction button\s*\(/.test(source), false, file + " restored a local button factory");
    assert.equal(source.includes("WaffleUI.nativeButton"), true, file);
  }
  assert.match(fs.readFileSync(path.join(root, "app/shell/project-io-staging/release-ui.js"), "utf8"), /ariaLabel: title/);
  assert.match(fs.readFileSync(path.join(root, "app/packages/pcb-stackup/stackup.js"), "utf8"), /ariaLabel: title/);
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
