"use strict";
// The extensions group's dialogs do their job through their controls (dialog redesign, 2026-12-18): install consent,
// the Extensions manager, New extension, Browse extensions, Save script, the scripting console, the snap grid, the
// keyboard shortcuts editor, Import macro and AI integration. Each case fails if its main action does nothing, if a
// required field is dropped or if two buttons swap their effects.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {pathToFileURL} = require("node:url");
const automation = require("../support/dialog-geometry-automation.cjs");

const root = path.join(__dirname, "../..");
const sample = path.join(root, "extensions/examples/silk-labels");
const manifest = JSON.parse(fs.readFileSync(path.join(sample, "waffle-extension.json"), "utf8"));
manifest.contributes.keybindings = ["Ctrl+Alt+Shift+F8", "Ctrl+Alt+Shift+F9"].map(key => ({command:"silkLabels.generate", key}));
const packageOf = manifest => Buffer.from(JSON.stringify({manifest, files:{"main.js":fs.readFileSync(path.join(sample, "main.js"), "utf8")}}));
const samplePackage = packageOf(manifest);

async function demo(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:800}, reducedMotion:"reduce"});
  page.setDefaultTimeout(8000);
  page.on("dialog", d => d.dismiss());
  await page.goto(pathToFileURL(path.join(root, "app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click(); // by its action, not its caption
  await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
  return page;
}
const act = (page, name) => page.evaluate(async name => {
  const host = WaffleNavHost, deps = WaffleLazy.forAction(name, host.doc().kind);
  if (deps) await WaffleLazy.need(deps);
  host.act(name);
}, name);
const dialog = (page, name) => page.getByRole("dialog", {name, exact:true});
const button = (scope, name) => scope.getByRole("button", {name, exact:true});
async function manager(page) {
  await act(page, "extensions");
  const d = dialog(page, "Extensions");
  await button(d, "Install").waitFor();
  return d;
}
async function choose(page, trigger, file) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), trigger.click()]);
  await chooser.setFiles(file);
}
async function consent(page, m, buffer = samplePackage) {
  await button(m, "Install").click();
  await choose(page, page.getByRole("menuitem", {name:"Install from package…", exact:true}),
    {name:"silk-labels.waffle-extension", mimeType:"application/json", buffer});
  const d = dialog(page, "Install Silkscreen Label Generator?");
  await d.waitFor();
  return d;
}
const installed = page => page.evaluate(id => WaffleExtensions.list().some(e => e.id === id), manifest.id);

async function installConsent(browser) {
  const page = await demo(browser);
  try {
    const m = await manager(page);
    // The checkboxes are real boxes (they were squashed into 3 px bars); nothing installs on Enter, Escape or Cancel.
    let d = await consent(page, m);
    const boxes = d.getByRole("checkbox");
    assert.equal(await boxes.count(), manifest.permissions.length, "one box per permission, in the manifest's order");
    for (let i = 0; i < manifest.permissions.length; i++) {
      const box = boxes.nth(i);
      assert.match(await box.evaluate(b => b.closest("label").textContent), new RegExp(manifest.permissions[i].replace(":", "\\:")));
      const {width, height} = await box.boundingBox();
      assert.ok(width >= 12 && height >= 12, `the ${manifest.permissions[i]} box is visible (${width} × ${height})`);
      assert.equal(await box.isChecked(), true, "these permissions start ticked, as before");
    }
    await boxes.first().focus();
    await page.keyboard.press("Enter");
    assert.equal(await d.isVisible(), true, "Enter on a box does not install");
    await page.keyboard.press("Escape");
    await d.waitFor({state:"hidden"});
    assert.equal(await installed(page), false, "Escape grants nothing");
    d = await consent(page, m);
    await button(d, "Cancel").click();
    await d.waitFor({state:"hidden"});
    assert.equal(await installed(page), false, "Cancel grants nothing");
    // Install grants exactly what is ticked.
    d = await consent(page, m);
    await d.getByRole("checkbox", {name:/propose:edits/}).uncheck();
    await button(d, "Install").click();
    await d.waitFor({state:"hidden"});
    await m.getByText(manifest.name + " " + manifest.version + " installed.").waitFor();
    assert.equal(await installed(page), true, "Install installs");
    const live = await page.evaluate(id => WaffleExtensions.permissions(id).live, manifest.id);
    assert.equal(live["read:project"], true);
    assert.equal(live["propose:edits"], false, "an unticked permission is not granted");
    // Its details show the keys as the user has them: one row for the command, whatever kind of document it is for.
    const row = m.locator('.ui-manager-side [data-extension="' + manifest.id + '"]'), other = m.locator('.ui-manager-side [data-extension="waffle.ai-assistant"]');
    const keys = async list => {
      if (list) await page.evaluate(list => WaffleKeymap.setBindings("silkLabels.generate", list), list);
      await other.click(); await row.click();
      const text = m.locator(".ui-prop-row", {hasText:"→ silkLabels.generate"}); await text.first().waitFor();
      return text.evaluateAll(rows => rows.map(r => r.querySelector(".ui-prop-value").textContent.replace(/\s/g, "")));
    };
    const shown = keys => page.evaluate(keys => [(keys.map(key => WaffleKeymap.display(key) + WaffleKeymap.display(key, true)).join("/") || "None") + "→silkLabels.generate"], keys);
    assert.deepEqual(await keys(), await shown(["Ctrl+Alt+Shift+F8", "Ctrl+Alt+Shift+F9"]));
    assert.deepEqual(await keys([{key:"Alt+F9"}]), await shown(["Alt+F9"]), "a key that was changed");
    assert.deepEqual(await keys([]), await shown([]), "a key that was removed");
    // Uninstall (on the detail bar) asks first, then removes it.
    await row.click();
    await button(m.locator(".ui-manager-bar"), "Uninstall").click();
    await button(dialog(page, "Uninstall " + manifest.name + "?"), "Uninstall").click();
    await page.waitForFunction(id => !WaffleExtensions.list().some(e => e.id === id), manifest.id);
    // An extension that asks for nothing is installed, and allowed again after its answer is forgotten, by the same question.
    d = await consent(page, m, packageOf({...manifest, permissions:[], contributes:{}}));
    await d.getByText("No permissions. It cannot read or change the design.").waitFor();
    await button(d, "Install").click();
    await page.waitForFunction(id => WaffleExtensions.list().some(e => e.id === id), manifest.id);
    await page.evaluate(id => { const all = JSON.parse(localStorage.getItem("atrium.ext.grants.v1")); delete all[id]; localStorage.setItem("atrium.ext.grants.v1", JSON.stringify(all)); }, manifest.id);
    await row.click();
    await button(m.locator(".ui-manager-bar"), "Activate").click();
    d = dialog(page, "Allow " + manifest.name + "?");
    await button(d, "Allow").click();
    await m.locator('[data-extension="' + manifest.id + '"] .ui-badge', {hasText:"Active"}).waitFor();
  } finally { await page.close(); }
}

// Every action main offered for a state is reachable without a right-click: the bar's buttons plus its More menu.
async function reachable(page, m) {
  const bar = m.locator(".ui-manager-bar"), shown = await bar.locator(".ui-toolbar > button.ui-button").allTextContents();
  await bar.getByRole("button", {name:"More extension actions", exact:true}).click();
  // The open menu: a menu that has just closed (the row's) is still fading out, inert, for its exit's length.
  const open = page.locator(".nav-menu[role=menu]:not([inert])");
  await open.getByRole("menuitem").first().waitFor();
  const menu = (await open.getByRole("menuitem").allTextContents()).map(t => t.trim());
  await page.keyboard.press("Escape");
  return {shown, all:[...new Set([...shown, ...menu])].sort()};
}
async function extensionsManager(browser) {
  const page = await demo(browser);
  try {
    const m = await manager(page);
    const row = m.locator('.ui-manager-side [data-extension="waffle.ai-assistant"]');
    await row.click();
    const bar = m.locator(".ui-manager-bar");
    // The side list is one tab stop: the arrows move the focus, Enter shows the focused extension and keeps the focus.
    const side = m.getByRole("listbox", {name:"Extensions"});
    assert.equal(await side.locator('[tabindex="0"]').count(), 1, "the side list is one tab stop");
    await row.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches?.('[role=option][aria-selected="true"]') && document.activeElement.dataset.extension !== "waffle.ai-assistant");
    await row.click();
    let state = await reachable(page, m);
    assert.deepEqual(state.shown, ["Activate"], "Installed: the bar shows Activate, not Disable beside it");
    assert.deepEqual(state.all, ["Activate", "Disable"], "Installed (built-in): Disable and Activate are both reachable");
    await bar.getByText("AI assistant", {exact:true}).waitFor();
    // An extension that is only installed offers Activate; Disable is in its row's menu (OWNER-DECISIONS section 7).
    assert.equal(await m.locator('[data-extension="waffle.ai-assistant"] .ui-badge', {hasText:"Installed"}).count(), 1);
    await button(bar, "Activate").waitFor();
    assert.equal(await button(bar, "Disable").count(), 0);
    await row.focus();
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menuitem", {name:"Disable", exact:true}).click();
    await m.locator('[data-extension="waffle.ai-assistant"] .ui-badge', {hasText:"Disabled"}).waitFor();
    assert.equal(await page.evaluate(() => WaffleExtensions.list().find(e => e.id === "waffle.ai-assistant").enabled), false, "Disable disables");
    state = await reachable(page, m);
    assert.deepEqual(state.all, ["Enable"], "Disabled (built-in): Enable");
    assert.equal(await button(bar, "Enable").getAttribute("data-variant"), "primary", "Enable keeps its emphasis");
    await button(bar, "Enable").click();
    await button(bar, "Activate").waitFor();
    assert.equal(await page.evaluate(() => WaffleExtensions.list().find(e => e.id === "waffle.ai-assistant").enabled), true, "Enable enables");
    // A user extension, installed then active.
    await consent(page, m).then(d => button(d, "Install").click());
    await m.getByText(manifest.name + " " + manifest.version + " installed.").waitFor();
    await m.locator('.ui-manager-side [data-extension="' + manifest.id + '"]').click();
    state = await reachable(page, m);
    assert.deepEqual(state.all, ["Activate", "Add to project", "Disable", "Uninstall"], "Installed (user)");
    await button(bar, "Activate").click();
    await m.locator('[data-extension="' + manifest.id + '"] .ui-badge', {hasText:"Active"}).waitFor();
    state = await reachable(page, m);
    assert.deepEqual(state.all, ["Add to project", "Disable", "Reload", "Uninstall"], "Active (user)");
    // The tabs switch the body: Output shows the log.
    await m.getByRole("tab", {name:"Output"}).click();
    await m.locator(".ext-output").waitFor();
    await m.getByRole("tab", {name:"Installed"}).click();
    await row.waitFor();
    await button(m, "Close").click();
    await m.waitFor({state:"hidden"});
  } finally { await page.close(); }
}

async function newExtension(browser) {
  const page = await demo(browser);
  try {
    await page.evaluate(() => { globalThis.savedScaffolds = []; WaffleIO.exportFile = async name => { savedScaffolds.push(name); }; });
    const m = await manager(page);
    await button(m, "New extension…").click();
    let d = dialog(page, "New extension");
    const id = d.getByRole("textbox", {name:/^Extension id/});
    await d.getByText("publisher.name, for example yourname.my-extension").waitFor();
    await id.fill("not an id");
    await button(d, "Save scaffold…").click();
    await d.locator(".ui-prop-error", {hasText:/Use an id like yourname.my-extension/}).waitFor();
    assert.equal(await id.getAttribute("aria-invalid"), "true", "a refused id stays open and marks the field");
    assert.equal(await d.getByText("publisher.name, for example").count(), 0, "the error takes the help line's slot");
    await button(d, "Cancel").click();
    await d.waitFor({state:"hidden"});
    assert.deepEqual(await page.evaluate(() => savedScaffolds), [], "Cancel saves nothing");
    await button(m, "New extension…").click();
    d = dialog(page, "New extension");
    await id.fill("probe.inspect-nets");
    await id.press("Enter");
    await d.waitFor({state:"hidden"});
    await page.waitForFunction(() => savedScaffolds.length === 1);
    assert.deepEqual(await page.evaluate(() => savedScaffolds), ["inspect-nets.zip"], "Save scaffold… saves the id's folder");
  } finally { await page.close(); }
}

async function browseExtensions(browser) {
  const page = await demo(browser);
  try {
    const m = await manager(page);
    await button(m, "Browse…").click();
    const d = dialog(page, "Browse extensions");
    const url = d.getByRole("textbox", {name:"Registry URL"});
    await url.focus();
    await page.keyboard.press("Enter");
    assert.equal(await d.isVisible(), true, "Enter in the registry URL does not close the dialog");
    const index = {format:"atrium-extension-index", version:1, name:"Waffle samples", extensions:[{...manifest, size:samplePackage.length, license:"MIT",
      sha256:createHash("sha256").update(samplePackage).digest("hex"), download:"https://example.org/silk-labels.waffle-extension"}]};
    await choose(page, button(d, "Open index file…"), {name:"waffle-samples.json", mimeType:"application/json", buffer:Buffer.from(JSON.stringify(index))});
    await d.getByText("Waffle samples · 1 extension", {exact:true}).waitFor();
    await d.getByText("Loaded waffle-samples.json. Choose each package file to install; it is checked against the index.").waitFor();
    for (const label of ["SHA-256", "Package", "Signature"]) await d.locator(".ui-prop-row", {hasText:label}).first().waitFor();
    // Install from file… is the main action on the selected package, beside a plain Close; it installs through the consent prompt.
    const install = button(d, "Install from file…");
    assert.deepEqual(await d.locator('.ui-split-foot [data-variant="primary"]').allTextContents(), ["Install from file…"]);
    await choose(page, install, {name:"silk-labels.waffle-extension", mimeType:"application/json", buffer:samplePackage});
    const prompt = dialog(page, "Install Silkscreen Label Generator?");
    await button(prompt, "Install").click();
    await d.getByText(manifest.name + " " + manifest.version + " installed.").waitFor();
    assert.equal(await installed(page), true);
    await d.locator(".ui-manager-bar .ui-badge", {hasText:"Installed"}).waitFor();
    assert.equal(await button(d, "Install from file…").count(), 0, "an installed package offers no install");
    await button(d, "Close").click();
    await d.waitFor({state:"hidden"});
  } finally { await page.close(); }
}

async function scripting(browser) {
  const page = await demo(browser);
  try {
    await act(page, "scripting-console");
    const panel = page.locator("#script-console");
    const clear = button(panel, "Clear");
    await panel.getByText("No output yet", {exact:true}).waitFor();
    assert.equal(await clear.isDisabled(), true, "Clear is off while there is no output");
    await panel.getByRole("spinbutton", {name:"Time limit"}).waitFor();
    await panel.getByRole("textbox", {name:"Script", exact:true}).fill('return "probe result";');
    await button(panel, "Run script").click();
    await panel.getByRole("log").getByText("probe result").waitFor();
    assert.equal(await clear.isDisabled(), false);
    await clear.click();
    await panel.getByText("No output yet", {exact:true}).waitFor();
    // Save script: Save stores it under its name in the chosen place; Cancel stores nothing.
    const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("atrium.scripts.v1") || "[]").map(s => s.name));
    await button(panel, "Save this script").click();
    let d = dialog(page, "Save script");
    await d.getByRole("textbox", {name:"Script name"}).fill("Probe script");
    await button(d, "Cancel").click();
    await d.waitFor({state:"hidden"});
    assert.deepEqual(await saved(), []);
    await button(panel, "Save this script").click();
    d = dialog(page, "Save script");
    await d.getByRole("textbox", {name:"Script name"}).fill("Probe script");
    await d.getByRole("combobox", {name:"Save location"}).selectOption("user");
    await button(d, "Save").click();
    await d.waitFor({state:"hidden"});
    assert.deepEqual(await saved(), ["Probe script"]);
  } finally { await page.close(); }
}

async function snapGridAndKeys(browser) {
  const page = await demo(browser);
  try {
    const grid = () => page.evaluate(() => WaffleNavHost.doc().grid);
    const before = await grid();
    await act(page, "grid-picker");
    let d = dialog(page, "PCB snap grid");
    const other = await d.getByRole("combobox", {name:"Grid spacing"}).evaluate((s, now) => [...s.options].map(o => o.value).find(v => v !== "custom" && Number(v) !== now), before);
    await d.getByRole("combobox", {name:"Grid spacing"}).selectOption(other);
    await button(d, "Cancel").click();
    await d.waitFor({state:"hidden"});
    assert.equal(await grid(), before, "Cancel keeps the spacing");
    await act(page, "grid-picker");
    d = dialog(page, "PCB snap grid");
    await d.getByRole("combobox", {name:"Grid spacing"}).selectOption(other);
    await button(d, "Apply").click();
    await d.waitFor({state:"hidden"});
    assert.equal(await grid(), Number(other), "Apply sets the spacing");

    // Keyboard shortcuts: Enter in the search keeps it open; Restore defaults… needs a binding of yours.
    await page.evaluate(() => WaffleKeymap.open());
    const keys = dialog(page, "Keyboard shortcuts");
    const search = keys.getByRole("searchbox", {name:"Search shortcuts"});
    await search.waitFor();
    await search.press("Enter");
    assert.equal(await keys.isVisible(), true);
    // The category rail is one tab stop and the arrows, Home and End choose, as on main.
    const rail = keys.getByRole("radiogroup", {name:"Command categories"}), checked = () => rail.locator('[aria-checked="true"]').textContent();
    assert.equal(await rail.locator('[tabindex="0"]').count(), 1, "the rail is one tab stop");
    await rail.locator('[aria-checked="true"]').focus();
    assert.match(await checked(), /^All categories/);
    await page.keyboard.press("ArrowDown");
    assert.match(await checked(), /^Conflicts/);
    await page.keyboard.press("End");
    assert.doesNotMatch(await checked(), /^(All categories|Conflicts)/);
    await page.keyboard.press("Home");
    assert.match(await checked(), /^All categories/);
    const restore = button(keys, "Restore defaults…");
    assert.equal(await restore.isDisabled(), true, "nothing to restore without a binding of yours");
    await page.evaluate(() => WaffleKeymap.setBindings("save", ["F7"]));
    await keys.locator('tr[data-command="save"] .ui-badge', {hasText:"User"}).waitFor();
    assert.equal(await restore.isDisabled(), false);
    await restore.click();
    await button(dialog(page, "Restore defaults for keyboard shortcuts?"), "Restore defaults").click();
    await keys.locator('tr[data-command="save"] .ui-badge', {hasText:"User"}).waitFor({state:"detached"});
    await keys.getByText("All bindings reset to the preset.").waitFor();
    await button(keys, "Close").click();
    await keys.waitFor({state:"hidden"});
    // Export… writes the key map through the host.
    await page.evaluate(() => { globalThis.exportedKeys = []; WaffleKeymap.open({exportFile:async (name, text) => { exportedKeys.push([name, text]); }}); });
    await button(keys, "Export…").click();
    await keys.getByText("Exported keybindings.waffle-keys.").waitFor();
    assert.deepEqual(await page.evaluate(() => exportedKeys.map(([name, text]) => [name, text === WaffleKeymap.exportJSON()])), [["keybindings.waffle-keys", true]]);
    await button(keys, "Close").click();
  } finally { await page.close(); }
}

async function macroAndAI(browser) {
  const page = await demo(browser);
  try {
    const cases = automation.cases(page), open = name => cases.find(c => c.name === name).open();
    // Run a macro: the review is small, its source is the footer status, each step a section with its count and the
    // change rows captioned by field. Cancel changes nothing; Apply applies the reviewed widths.
    const widths = () => page.evaluate(ids => ids.map(id => WaffleNavHost.doc().items.find(i => i.id === id).width), tracks);
    const tracks = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "track" && !i.locked).slice(0, 2).map(i => i.id));
    const before = await widths();
    const review = async () => {
      await open("Review a macro replay before it changes the design");
      const r = page.locator("dialog[open].intel-review-dialog");
      assert.equal(await r.evaluate(d => d.classList.contains("ui-sheet")), true, "the review is small");
      await r.locator(".ui-dialog-status", {hasText:/^Macro widen · .+ · revision \d+$/}).waitFor();
      const step = r.locator(".ui-section").first();
      assert.equal(await step.locator(".ui-section-title").textContent(), await page.evaluate(() => WaffleButterCatalog.macros.commands.find(c => c.id === "set-track-width").title));
      await step.locator(".ui-section-actions", {hasText:"2 changes"}).waitFor();
      assert.deepEqual(await step.locator(".ui-row-detail").allTextContents(), ["Width", "Width"]);
      return r;
    };
    let r = await review();
    await button(r, "Cancel").click();
    await r.waitFor({state:"hidden"});
    assert.deepEqual(await widths(), before, "Cancel changes nothing");
    r = await review();
    await button(r, "Apply 2 changes").click();
    await r.waitFor({state:"hidden"});
    assert.deepEqual(await widths(), [0.5, 0.5], "Apply applies the reviewed widths");

    await open("Import a portable macro record");
    const d = dialog(page, "Import macro"), record = d.getByRole("textbox", {name:"Macro record", exact:true});
    await record.fill("{");
    await button(d, "Open in editor").click();
    await d.getByText("This is not a macro record.").waitFor();
    assert.equal(await record.getAttribute("aria-invalid"), "true", "a record that does not parse keeps the dialog open");
    await button(d, "Cancel").click();
    await d.waitFor({state:"hidden"});
    // A record that parses opens in the macro editor.
    await open("Import a portable macro record");
    await record.fill(JSON.stringify({format:"waffle-macro", version:1, name:"Imported probe", alias:"probe", steps:[{command:"butter.macros.set-track-width", args:{width:0.3}}]}));
    await button(d, "Open in editor").click();
    await d.waitFor({state:"hidden"});
    const editor = page.locator(".panel-macros");
    assert.equal(await editor.getByRole("textbox", {name:"Name", exact:true}).inputValue(), "Imported probe", "Open in editor opens the record");

    await act(page, "mcp");
    const ai = dialog(page, "AI integration");
    const project = ai.getByRole("textbox", {name:"Saved project"});
    await project.fill("/home/designer/board.waffle");
    await project.press("Enter");
    assert.equal(await ai.isVisible(), true, "Enter in a field does not close AI integration");
    await ai.getByText("Client configuration", {exact:true}).click();
    assert.match(await ai.locator("[data-config-preview]").textContent(), /board\.waffle/, "the configuration follows the saved project");
    await button(ai.locator(".ui-split-foot-start"), "Review proposal…").waitFor();
    await button(ai, "Close").click();
    await ai.waitFor({state:"hidden"});
  } finally { await page.close(); }
}

// A floating extension panel closed and reopened at once ends open, as its menu entry says.
async function panelReopen(browser) {
  const page = await demo(browser);
  try {
    const m = await manager(page);
    const files = await page.evaluate(async () => {
      const D = await WaffleLazy.need("WaffleExtensionDev"), out = D.scaffoldFiles("probe.inspect-parts").files, manifest = JSON.parse(out["waffle-extension.json"]);
      manifest.contributes.panels[0].location = "dialog";
      return {manifest, files:{"main.js":out["main.js"]}};
    });
    await button(m, "Install").click();
    await choose(page, page.getByRole("menuitem", {name:"Install from package…", exact:true}), {name:"inspect.waffle-extension", mimeType:"application/json", buffer:Buffer.from(JSON.stringify(files))});
    await button(dialog(page, "Install Inspect Parts?"), "Install").click();
    await m.getByText("Inspect Parts 0.1.0 installed.").waitFor();
    await button(m, "Close").click();
    const tool = page.locator('[data-tool-surface^="ext:probe.inspect-parts:"]');
    await page.evaluate(() => WaffleExtensions.execute("inspectParts.show"));
    await tool.getByRole("table").waitFor();
    // Close it (as its tab's × does) and reopen it in the same task.
    await page.evaluate(() => { WaffleToolSurface.get(WaffleToolSurface.list().find(id => id.startsWith("ext:probe.inspect-parts:"))).close(); return WaffleExtensions.execute("inspectParts.show"); });
    await page.waitForTimeout(300);
    await tool.getByRole("table").waitFor();
    assert.equal(await tool.count(), 1, "the reopened panel is open");
    // And close it again: it goes.
    await page.evaluate(() => WaffleToolSurface.get(WaffleToolSurface.list().find(id => id.startsWith("ext:probe.inspect-parts:"))).close());
    await tool.waitFor({state:"detached"});
  } finally { await page.close(); }
}

// A docked panel without a control holds the focus itself as it opens. Back in the drawing, the user keeps it when the panel is drawn again.
async function panelWithoutControl(browser) {
  const page = await demo(browser), title = "Counter panel";
  const focused = () => page.evaluate(() => { const active = document.activeElement; return active.closest(".ext-panel") ? "panel" : active.id || active.tagName; });
  try {
    await page.evaluate(async title => {
      await WaffleLazy.need("WaffleExtensions");
      window.adding = WaffleExtensions.install({
        "waffle-extension.json":JSON.stringify({id:"test.counter", name:title, version:"1.0.0", apiVersion:1, main:"main.js", permissions:["ui:panel", "ui:command"],
          activationEvents:["onCommand:counter.show", "onCommand:counter.count"], contributes:{panels:[{id:"counter", title, location:"right"}]}}),
        "main.js":`let n = 0; const count = api => api.ui.setPanel("counter", [{type:"text", text:"Count " + ++n}]);
          exports.activate = api => {
            api.commands.register("counter.show", async () => { await count(api); return api.ui.showPanel("counter"); });
            api.commands.register("counter.count", () => count(api));
          };`});
    }, title);
    await button(page.locator("dialog.ext-consent[open]"), "Install").click();
    await page.evaluate(() => window.adding);
    await page.locator("#canvas").focus();
    await page.evaluate(() => WaffleExtensions.execute("counter.show"));
    await page.getByText("Count 1", {exact:true}).waitFor();
    await page.waitForFunction(() => document.activeElement.closest(".ext-panel"));
    await page.locator("#canvas").focus();
    for (const n of [2, 3]) {
      await page.evaluate(() => WaffleExtensions.execute("counter.count"));
      await page.getByText("Count " + n, {exact:true}).waitFor();
      assert.equal(await focused(), "canvas", "the drawing keeps the focus as the panel is drawn again");
    }
  } finally { await page.close(); }
}

// Every command that a bundled extension registers runs in its own worker, where it has none of the editor's globals: first
// those with a job to do, in this order, then the rest. Each answers, or refuses in words of its own, not with a script error.
const JOBS = {
  "waffle.spice":["schematic", ["spice.show"], ["spice.parseVendor", ".subckt RX 1 2\nR1 1 2 1k\n.ends\n"], ["spice.suggestPins", [{number:"1", name:"1"}], ["1"]],
    ...["op", "dc", "ac", "tran", "noise"].flatMap(kind => [["spice.analysis", kind], ["spice.run", {source:"VJ1"}], ["spice.exportCsv"]]),
    ["spice.modelWizard", "U1"], ["spice.wizardPreview"], ["spice.wizardSave", {}], ["spice.clearModel", "U1"], ["spice.modelWizard", "U1"], ["spice.exclude", {reason:"Off"}], ["spice.saveBench", {name:"One"}]],
  "waffle.si":["pcb", ...["rise", "pulse", "clock", "prbs7"].map(stimulus => ["si.simulateNet", {net:"FILTER", stimulus}]), ["si.tdr"], ["si.sparam"], ["si.exportTouchstone"], ["si.exportCsv"], ["si.exportPng"], ["si.sweep"], ["si.advise"],
    ["si.simulate", {net:"FILTER", sweep:"series"}], ["si.importIbis"], ["si.assignModel", "b-U1"], ["si.run", {net:"FILTER"}]],
  "waffle.ai-assistant":["pcb", ["ai.show"], ["ai.askSelection"], ["ai.send", {prompt:"Hello"}]]
};
async function bundledCommands(browser) {
  const page = await demo(browser), errors = [], faults = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("filechooser", c => c.setFiles(path.join(root, "tests/fixtures/si/atrium-demo.ibs")));
  try {
    await page.waitForFunction(() => globalThis.WaffleExtensions?.attached);
    for (const id of await page.evaluate(() => WaffleBuiltinExtensionManifests.map(({manifest}) => manifest.id))) {
      const [kind, ...jobs] = JOBS[id] || ["pcb"];
      const rest = await page.evaluate(async ([id, kind]) => {
        WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === kind).id);
        await WaffleExtensions.activate(id);
        return WaffleExtensions.commands().filter(c => c.owner === id).map(c => [c.id]);
      }, [id, kind]);
      assert.ok(rest.length, id + " registers commands");
      for (const command of [...jobs, ...rest.filter(([name]) => !jobs.some(job => job[0] === name))]) {
        const said = await page.evaluate(async command => {
          // What it asks is answered: a review with its main action, a choice with the first one.
          const answer = setInterval(() => { for (const d of document.querySelectorAll("dialog[open]")) (d.querySelector(".ext-pick button") || d.querySelector("[data-variant=primary]:not(:disabled)") || {click:() => d.close()}).click(); }, 100);
          try { return String((await WaffleExtensions.execute(...command))?.error || ""); } catch (e) { return e.message; } finally { clearInterval(answer); }
        }, command);
        if (process.env.SHOW) console.log(JSON.stringify(command).slice(0, 80), said);
        if (/Cannot (?:read|set|access|destructure)|is not (?:a |defined|iterable)|did not answer|timed out/.test(said)) faults.push(command[0] + ": " + said);
      }
    }
    assert.deepEqual([...faults, ...errors], []);
  } finally { await page.close(); }
}

// What an extension asks: its own questions, leave to change the design, and the review of a change. The extension picks
// the moment, so an Enter meant for the design neither accepts nor disables anything; Escape decides nothing for good.
async function extensionAsks(browser) {
  const page = await demo(browser), id = "test.asks", ask = page.locator("dialog.ext-prompt[open]");
  try {
    await page.evaluate(async id => {
      const h = WaffleNavHost, commands = ["input", "pick", "confirm", "write"];
      h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id);
      const tracks = h.doc().items.filter(i => i.kind === "track").slice(0, 12).map(i => i.id);
      await WaffleLazy.need("WaffleExtensions");
      window.asks = WaffleExtensions.install({
        "waffle-extension.json": JSON.stringify({id, name:"Track helper with a long name", version:"1.0.0", apiVersion:1, main:"main.js",
          permissions:["read:project", "ui:command", "propose:edits", "write:edits"], activationEvents:commands.map(c => "onCommand:asks." + c)}),
        "main.js":`let n = 0; exports.activate = api => {
          const add = (name, run) => api.commands.register("asks." + name, run);
          add("input", () => api.ui.showInputBox({title:"Label", value:"REV A"}));
          add("pick", () => api.ui.showQuickPick([{label:"Top", detail:"12 labels"}, "Bottom"], {title:"Layer"}));
          add("confirm", () => api.ui.confirm("Every label is replaced.", {title:"Replace the labels?", confirm:"Replace"}));
          add("write", () => { n++; return api.transaction("Move tracks", tx => { for (const id of ${JSON.stringify(tracks)}) tx.move(id, n, 0); }).then(r => r.applied); });
        };`});
    }, id);
    await button(page.locator("dialog.ext-consent[open]"), "Install").click();
    await page.evaluate(() => window.asks);
    const live = () => page.evaluate(id => [WaffleExtensions.list().find(e => e.id === id).status, WaffleExtensions.permissions(id).live["write:edits"]], id);
    const answers = async (command, ...presses) => {
      const answer = page.evaluate(command => WaffleExtensions.execute("asks." + command), command);
      answer.catch(() => {}); // Disable extension rejects it before the click has returned
      for (const press of presses) {
        await ask.waitFor();
        const out = await ask.evaluate(d => {
          const box = d.getBoundingClientRect(), pad = parseFloat(getComputedStyle(d).paddingInlineStart);
          return [...d.querySelectorAll(".work-actions button, input")].filter(n => { const r = n.getBoundingClientRect(); return r.width < 12 || r.left < box.left + pad - 1 || r.right > box.right - pad + 1; }).length;
        });
        assert.equal(out, 0, command + ": every button and checkbox keeps its size inside the dialog's padding");
        await (typeof press === "string" ? page.keyboard.press(press) : ask.getByRole("button", press).click());
      }
      return answer;
    };
    const named = name => ({name, exact:true});
    assert.equal(await answers("input", "Enter"), "REV A");
    assert.equal(await answers("pick", {name:/^Bottom/}), "Bottom");
    assert.equal(await answers("confirm", named("Replace")), true);
    assert.equal(await answers("confirm", "Enter"), false, "Enter as the question opens declines it");
    assert.equal(await answers("write", named("Review…"), named("Apply selected")), 12);
    assert.equal(await answers("write", named("Allow once")), 12);
    assert.equal(await answers("write", "Enter", "Escape", "Escape"), 0);
    assert.deepEqual(await live(), ["active", "ask"], "neither key disabled the extension or answered for later edits");
    assert.equal(await answers("write", named("Deny")), 0);
    assert.deepEqual(await live(), ["active", false], "Deny is remembered");
    assert.equal(await answers("input", named("Cancel")), null);
    await answers("confirm", named("Disable extension")).catch(() => {});
    assert.equal((await live())[0], "disabled");
  } finally { await page.close(); }
}

async function extensionDialogs(browser) {
  for (const check of [bundledCommands, panelReopen, panelWithoutControl, installConsent, extensionAsks, extensionsManager, newExtension, browseExtensions, scripting, snapGridAndKeys, macroAndAI]) {
    await check(browser);
    console.log("PASS " + check.name);
  }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")(() => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}, extensionDialogs, error => { console.error(error); process.exitCode = 1; });
module.exports = extensionDialogs;
