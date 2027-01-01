"use strict";
// What is half typed in a field outlives everything that draws its surface again: every kind of object in Properties,
// every dock panel, Preferences, the tools and panels that need something in them first, and every dialog the geometry
// fixtures open. In each field half a value is typed, then the design changes under it (another object, the same object,
// Undo), findings, a library and a setting arrive, and the project is refreshed as from another window. After each the
// text, the caret, the keyboard and the scroll are as they were, and the design has no half value. Then Enter gives it to
// the project in front. A name field that was only opened creates nothing.
// "extension panels" are those the bundled extensions declare: opening one brings it to the front, what is entered in its
// forms also stays after its field is left, until the form is sent or a command uses or sets the same values itself, and a
// chat stays at its newest message. "numbers" leaves a number for the next field while the module that reads numbers is still
// loading, so that the number is given under what is typed next. "units" changes the units after each length was given: none
// is read in the other unit.
// "forms" leaves each field that keeps its text for a button of its own, and asks for it after the same updates, also with
// its section folded meanwhile. Then its button is pressed: the fields are emptied when the project took the text, not before.
// Run: node tests/editor/browser-typed-text.js [group ...]; the groups are below, each fixture group (fixtures: all of them) and "<kind> dialogs".
const assert = require("node:assert/strict");
const {chromium} = require("../support/playwright.cjs");
const geometry = require("./browser-dialog-geometry.cjs");
const profile = geometry.profiles.find(item => item.id === "light");
const show = process.argv.includes("--show");

function inPage() {
  const TEXT = "textarea,[contenteditable=true],input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=hidden],[type=file],[type=range],[type=color],[type=date])";
  const seen = n => n.getClientRects().length > 0 && n.checkVisibility({checkVisibilityCSS:true, checkOpacity:true}) && !n.closest("[inert]");
  const name = n => (n.getAttribute("aria-label") || [...(n.labels || [])].map(l => l.textContent).join(" ") || document.getElementById(n.getAttribute("aria-labelledby"))?.textContent || n.placeholder || "").replace(/\s+/g, " ").trim();
  const text = n => n.isContentEditable ? n.textContent : n.value;
  // (A field is known by its name and its row, as K.keepFocus knows it.)
  const id = n => [n.localName, name(n).replace(/\d+/g, "#").replace(/\((mm|mil)\)/, "").trim(), n.closest("[data-key]")?.dataset.key || ""].join("|");
  const fields = within => [...document.querySelector(within)?.querySelectorAll(TEXT) || []].filter(n => seen(n) && !n.disabled && !n.readOnly);
  const isNumber = n => n.type === "number" || n.inputMode === "decimal" || n.inputMode === "numeric" || n.matches(".ui-field-number");
  const unit = n => /\b(mm|mil)\b/.exec([name(n), n.placeholder, n.parentElement.textContent].join(" "))?.[1];
  const design = () => JSON.stringify(WaffleNavHost.project(), (key, v) => typeof v === "number" ? +v.toFixed(6) : v);
  let count = 0;
  globalThis.Typed = {
    fields: within => [...new Set(fields(within).map(id))],
    numbers: (within, yes = true) => [...new Set(fields(within).filter(n => isNumber(n) === yes && n.type !== "search").map(id))],
    length(within, field) { const n = fields(within).find(n => id(n) === field); return n && {text:n.value, unit:unit(n), refused:n.getAttribute("aria-invalid") === "true"}; },
    // Of these fields those of each form, the heading that folds the section a field is in, and the button of its form.
    forms(within, names) { return [...new Set(fields(within).map(n => n.form))].filter(Boolean).map(form => names.filter(name => fields(within).some(n => n.form === form && id(n) === name))).filter(names => names.length); },
    fold(within, field) { return fields(within).find(n => id(n) === field)?.closest("details[data-disclosure-key]")?.dataset.disclosureKey; },
    button(within, field) { const all = [...fields(within).find(n => id(n) === field).form.querySelectorAll("button")]; return all.find(b => b.type === "submit") || all[0]; },
    // Points at a field, and says what to type in it: a value the design does not hold yet.
    aim(within, field) {
      const n = fields(within).find(n => id(n) === field); if (!n) return null;
      n.focus(); if (document.activeElement !== n) return null; // behind a dialog
      n.scrollIntoView({block:"nearest", behavior:"instant"});
      const number = isNumber(n), all = design(); let mark;
      do mark = String(2003 + 7 * ++count); while (mark.endsWith("0") || all.includes(mark));
      const r = n.getBoundingClientRect(), x = r.left + Math.min(r.width / 2, 40), y = r.top + Math.min(r.height / 2, 12), top = document.elementFromPoint(x, y);
      return {x, y, press:top === n || n.contains(top), text:number ? "1." + mark : "Qz" + mark, mark};
    },
    now(within) {
      const n = document.activeElement, scroll = []; let at = null;
      try { at = n.selectionStart; } catch { /* a number has none */ }
      for (let p = n.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(p).overflowY)) scroll.push(Math.round(p.scrollTop));
      return {open:!!document.querySelector(within)?.getClientRects().length, field:n === document.body ? "the page" : n.localName === "canvas" ? "the drawing" : id(n), text:text(n) ?? null, at, scroll};
    },
    holds: mark => design().includes(mark),
    design,
    async update(kind) {
      const h = WaffleNavHost, chosen = new Set(h.selection()), docs = h.project().documents, moves = i => "x" in i || i.points;
      const board = docs.find(d => d.kind === "pcb" && d.items.some(moves)) || docs.find(d => d.items?.some(moves));
      const move = (d, i) => h.edit(() => { if (i.points) i.points = i.points.map(p => [p[0] + .5, p[1]]); else i.x += .5; }, "Move", [{doc:d, items:[i]}]);
      if (kind === "held") {
        const other = board?.items.findLast(i => moves(i) && !chosen.has(i.id) && !i.locked), own = h.doc().items?.find(i => chosen.has(i.id) && !i.locked && moves(i));
        if (other) move(board, other); if (own) move(h.doc(), own);
        await new Promise(done => setTimeout(done, 80));
        if (other) await h.act("undo"); if (own) await h.act("undo");
        globalThis.WaffleChecks?.publish?.("project", "typed-text", [], x => x, {at:++count});
        dispatchEvent(new Event("waffle-library-sources"));
        WafflePrefs.set("general.autosaveMinutes", 3 + count % 5); WaffleTheme.set({accent:count % 2 ? "#112233" : "#aa2233"});
      } else if (kind === "other units") await h.act("toggle-units");
      else { // as project-window-client.js shows the project of the window that owns it
        const view = h.captureViewState(), selection = h.selection(), project = structuredClone(h.project());
        const other = project.documents.find(d => d.id === board?.id)?.items.findLast(i => "x" in i); if (other) other.x += .5;
        if (kind === "refreshed in other units") project.units = project.units === "mil" ? "mm" : "mil";
        await h.replaceProject(project, {force:true, dirty:false, workspaceMirror:true, sameRevision:false, document:h.currentId()});
        h.applyViewState({...view, selection});
      }
    }
  };
}

const count = {fields:0};
const settle = page => page.waitForTimeout(320);
async function type(page, within, field, press = true) {
  const to = await page.evaluate(([within, field]) => Typed.aim(within, field), [within, field]); if (!to) return null;
  if (to.press && press) await page.mouse.click(to.x, to.y);
  await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type(to.text); await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(40);
  return {...to, before:await page.evaluate(within => Typed.now(within), within), given:await page.evaluate(mark => Typed.holds(mark), to.mark)};
}
const enter = async (page, mark) => { await page.keyboard.press("Enter"); await settle(page); return page.evaluate(mark => Typed.holds(mark), mark); };
// (Some fields give nothing: a search, a value that is refused or rounded. This one, with nothing else happening?)
const gives = async (page, within, field) => { const alone = await type(page, within, field); return !!alone && enter(page, alone.mark); };
// Types in each field of what `within` shows, and lists what each kind of update loses. open() shows it (again). given:
// whether Enter is to give the value. done: the fields checked already, by the group.
async function check(page, within, surface, faults, {open = async () => {}, given = true, done = new Set(), most = 40, updates = ["held", "refreshed"], follow = settle} = {}) {
  await open(); await settle(page); // (a dialog that is still fading in shows no field yet)
  for (const field of (await page.evaluate(within => Typed.fields(within), within)).filter(f => !done.has(f)).slice(0, most)) {
    done.add(field);
    const fault = text => { faults.push(`${surface} / ${field.split("|")[1] || field}: ${text}`); if (show) console.log("  " + faults.at(-1)); };
    const shown = async () => { if (!(await page.evaluate(within => Typed.fields(within), within)).includes(field)) await open(); };
    for (const update of updates) {
      await shown();
      const typed = await type(page, within, field); if (!typed) { done.delete(field); break; }
      if (typed.before.text !== typed.text) { if (show) console.log(`  (${surface} / ${field}, before ${update}: the keyboard is on ${typed.before.field}, "${typed.before.text}")`); continue; } // a picker of its own, a masked field
      count.fields++;
      await page.evaluate(update => Typed.update(update), update); await follow(page);
      const {before} = typed, now = await page.evaluate(within => Typed.now(within), within);
      if (!now.open) { if (show) console.log(`  (${surface} closed)`); return; } // (what a refresh closes is not this check's)
      if (now.field !== before.field) fault(`${update}, the keyboard is on ${now.field}`);
      else if (now.text !== before.text) fault(`${update}, "${before.text}" is "${now.text}"`);
      else if (now.at !== before.at) fault(`${update}, the caret went from ${before.at} to ${now.at}`);
      else if (before.scroll.some((v, i) => Math.abs(v - (now.scroll[i] ?? 0)) > 3)) fault(`${update}, scrolled from ${before.scroll} to ${now.scroll}`);
      if (!typed.given && await page.evaluate(mark => Typed.holds(mark), typed.mark)) fault(`${update}, half a value is in the design`);
      if (given && now.field === before.field && !typed.given && !await enter(page, typed.mark)) {
        await page.keyboard.press("Escape"); await shown();
        if (await gives(page, within, field)) fault(`${update}, Enter gave nothing to the project`);
      }
      if (given) await page.evaluate(() => { document.activeElement.blur(); });
    }
  }
}

const act = (page, action) => page.evaluate(async action => { const module = WaffleLazy.forAction(action, WaffleNavHost.doc().kind); if (module) await WaffleLazy.need(module); void WaffleNavHost.act(action); }, action);
const go = (page, kind) => page.evaluate(kind => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === kind).id), kind);
const dock = id => `[data-dock-panel="${id}"]`, tool = id => `[data-tool-surface="${id}"]`;

// What Properties can show of a document: [name, open].
async function objects(page, kind) {
  await go(page, kind);
  return (await page.evaluate(() => [null, ...new Set(WaffleNavHost.doc().items?.map(i => i.kind)), "two parts"])).map(item => [`Properties of ${item || "nothing"}, ${kind}`, page => page.evaluate(async item => {
    const h = WaffleNavHost, all = h.doc().items || []; WaffleDock.reveal("properties");
    h.select((item === "two parts" ? all.filter(i => i.kind === "part").slice(0, 2) : all.filter(i => i.kind === item).slice(0, 1)).map(i => i.id));
    await new Promise(done => setTimeout(done, 250));
    for (const more of document.querySelectorAll("#inspector details:not([open])")) more.open = true;
  }, item)]);
}
async function properties(page, faults, kind) {
  for (const [name, open] of await objects(page, kind)) await check(page, "#inspector", name, faults, {open:() => open(page)});
}

async function boardShape(page, tab) {
  await go(page, "pcb"); await page.evaluate(() => { WaffleNavHost.select([]); }); await act(page, "board-shape");
  await page.locator("#bsh-tab-" + tab).click(); await page.locator(`#bsh-panel-${tab} input`).first().waitFor();
}
async function widget(page, kind) {
  await go(page, "schematic");
  await page.evaluate(async kind => {
    const h = WaffleNavHost, editor = await WaffleLazy.need("WaffleSheetWidgetEditor"); let item = h.doc().items.find(i => i.typed === kind);
    if (!item) { item = Object.assign(WaffleSheetWidgets.make(kind, [12, 20], {argument:"Check"}), {typed:kind}); h.edit(() => { h.doc().items.push(item); }, "Place", [item]); }
    if (!document.querySelector("dialog.sw-editor[open]")) { h.select([item.id], item.id); editor.open(item.id, h); }
  }, kind);
  await settle(page);
}
// What a panel or a tool needs in it before its fields show.
const seeded = {
  "a comment reply": [dock("comments"), async page => {
    await go(page, "pcb"); if (!await page.locator(dock("comments")).isVisible()) await act(page, "comments-panel"); await page.locator(dock("comments") + " input[type=search]").fill("");
    await page.evaluate(() => { const h = WaffleNavHost; if (!WaffleReviewComments.threads(h.project(), {status:"all"}).length) h.edit(() => { WaffleReviewComments.add(h.project(), {doc:h.doc().id, anchor:{kind:"point", at:[1, 1], label:"Point"}, text:"Check this", author:"A"}); }, "Comment", [{fields:true}]); });
    const reply = page.locator(dock("comments") + " textarea[aria-label=Reply]"), head = page.locator(dock("comments") + " .rc-head").first(); await head.waitFor(); await settle(page);
    if (!await reply.count()) await head.click(); await reply.waitFor();
  }, {given:false}],
  "a pour": [dock("pours"), async page => { await go(page, "pcb"); await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); if (!d.items.some(i => i.kind === "polygon")) h.edit(() => d.items.push({id:"typed-pour", kind:"polygon", name:"P", net:"GND", layer:"Bottom", points:[[1, 1], [9, 1], [9, 9], [1, 9]]}), "Pour"); }); await act(page, "pour-manager"); await page.evaluate(async () => { WafflePourManagerUI.toggle(WaffleNavHost, true); await new Promise(done => setTimeout(done, 250)); if (!document.querySelector(".pm-detail .ui-prop-row")) document.querySelector('[data-dock-panel="pours"] [role=option]').click(); }); }],
  "a note": ["#review-notes-panel", async page => { await go(page, "schematic"); await act(page, "review-notes"); await page.evaluate(() => { const h = WaffleNavHost, note = h.doc().items.find(i => i.callout); if (note) h.select([note.id]); else WaffleReviewNotes.place("callout", [20, 20]); }); await settle(page); await page.evaluate(() => { document.querySelectorAll("dialog[open]").forEach(d => d.close()); }); }],
  "a class name": [tool("component-classes"), async page => { await go(page, "pcb"); await act(page, "component-classes"); await page.locator(tool("component-classes") + " [aria-label='New class']").click(); await page.locator(tool("component-classes") + " [data-editing] input").waitFor(); }],
  "the board's size": [tool("board-shape"), page => boardShape(page, "dims")],
  "a new outline": [tool("board-shape"), page => boardShape(page, "wizard"), {given:false}],
  "a board cutout": [tool("board-shape"), page => boardShape(page, "cutouts"), {given:false}],
  "a spacing rule": [tool("constraints"), async page => { await go(page, "pcb"); await act(page, "constraints"); await page.locator(tool("constraints") + " [data-tab=spacing]").click(); await settle(page); }, {most:4}],
  "a checklist": ["dialog.sw-editor", page => widget(page, "todo")],
  "a table": ["dialog.sw-editor", page => widget(page, "table")],
  "a slide": [dock("views"), async page => { await page.evaluate(async () => { WafflePrefs.set("butter.savedViews", true); WafflePrefs.set("butter.slides", true); await WaffleLazy.need("WaffleButterEditor"); const p = () => WaffleNavHost.project(); if (!p().slides?.length) { await WaffleButterEditor.apply("butter.savedViews.capture", {name:"One"}); await WaffleButterEditor.apply("butter.slides.add", {name:"S", source:{kind:"savedView", savedViewId:p().savedViews[0].id}}); } if (!document.querySelector('[data-dock-panel="views"]')?.getClientRects().length) await WaffleKeymap.command("butter.savedViews.panel").run(); }); await settle(page); await page.locator(dock("views")).getByRole("tab", {name:/slides/i}).click(); await settle(page); await page.locator(dock("views") + " .ui-thumb[data-id]").first().click(); await settle(page); }],
  "a macro": [dock("macros"), async page => { await page.evaluate(async () => { WafflePrefs.set("butter.macros", true); await WaffleLazy.need("WaffleMacrosUI"); await WaffleMacrosUI.open(); WaffleMacrosUI.edit({format:"waffle-macro", version:1, name:"M", alias:"m", parameters:[{name:"a", type:"number"}], steps:[]}); }); await settle(page); }, {given:false}]
};
async function panels(page, faults, group) {
  for (const [name, [within, open, options]] of Object.entries(seeded)) {
    if (group && group !== name) continue;
    try { await check(page, within, name, faults, {open:() => open(page), ...options}); } catch (error) { faults.push(`${name}: ${error.message.split("\n")[0]}`); }
    await page.evaluate(() => { document.activeElement.blur(); }); await geometry.dismiss(page);
  }
  if (group && group !== "every panel") return;
  // A name field that was only opened is no answer when its list is drawn again.
  if (!group) {
    const [, open] = seeded["a class name"], classes = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().componentClasses || null));
    await go(page, "pcb"); const before = await classes();
    for (const update of ["held", "refreshed"]) { await open(page); await page.evaluate(update => Typed.update(update), update); await settle(page); await page.keyboard.press("Escape"); await geometry.dismiss(page); }
    const after = await classes(); if (after !== before) faults.push(`a class name: an update made ${before} ${after}`);
  }
  for (const kind of ["pcb", "schematic"]) {
    await go(page, kind);
    for (const id of await page.evaluate(async () => {
      for (const c of WaffleKeymap.commands()) if (/-panel$|^messages$/.test(c.action || "") && !c.run) { const module = WaffleLazy.forAction(c.action, WaffleNavHost.doc().kind); if (module) await WaffleLazy.need(module).catch(() => {}); if (!WaffleDock.panels().some(p => p.open && p.action === c.action)) void WaffleNavHost.act(c.action); await new Promise(done => setTimeout(done, 60)); }
      for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close(); // (Move panel… has the name of a panel)
      return WaffleDock.panels().filter(p => p.open && p.id !== "properties").map(p => p.id);
    })) await check(page, dock(id), `panel ${id}, ${kind}`, faults, {open:async () => { await page.evaluate(id => { WaffleDock.reveal(id); }, id); await settle(page); }, given:false, most:8});
  }
}

// The panels that the bundled extensions declare: the document, then the commands that open each and show its other forms.
const shows = {"waffle.spice":["schematic", ["spice.show"], ["spice.run"], ["spice.modelWizard", "U1"]], "waffle.ai-assistant":["schematic", ["ai.show"], ["ai.toggleSettings"]], "waffle.si":["pcb", ["si.show"], ["si.simulateNet", {net:"FILTER"}]]};
// The commands that use or set what a form shows, by the form's main button. It then shows those values, and what is entered
// in the other forms stays. (A form with no command holds only what the user writes; "" is for commands that use none.)
const uses = {
  "waffle.spice":{"Run transient":[["spice.run"]], "Set probes":[["spice.clearProbes"], ["spice.setProbes", {}]],
    "Set cursors and view":[["spice.run"], ["spice.view", "fit"], ["spice.zoom", {fit:true}], ["spice.cursors", {}]], "Preview bench":[["spice.modelWizard", "U1"]], Exclude:[], "":[["spice.toggleNetlist"]]},
  "waffle.ai-assistant":{Save:[["ai.setModel", "claude-opus-5-5"]], Send:[]},
  "waffle.si":{Simulate:[["si.run"]], "":[["si.sweep"]]}
};
const front = (page, within) => page.evaluate(within => WaffleDock.reveal(document.querySelector(within).dataset.dockPanel), within);
async function extensionPanels(page, faults) {
  const answered = page => page.waitForTimeout(700); // (the extension reads the design again, in its worker)
  await page.waitForFunction(() => globalThis.WaffleExtensions?.attached);
  for (const {id, title} of await page.evaluate(() => WaffleBuiltinExtensionManifests.flatMap(({manifest}) => manifest.contributes.panels || []))) {
    const within = `.ext-panel[data-extension="${id}"]`, options = {given:false, follow:answered};
    assert.ok(shows[id], `a command that opens ${title}`);
    const [kind, ...commands] = shows[id]; await go(page, kind);
    for (const command of commands) await page.evaluate(command => WaffleExtensions.execute(...command), command);
    await page.evaluate(command => { WaffleDock.reveal("properties"); return WaffleExtensions.execute(...command); }, commands[0]); await settle(page);
    if (!await page.locator(within).isVisible()) { faults.push(`${title}: the command that opens it leaves it behind another tab`); await front(page, within); }
    const fields = () => page.evaluate(within => Typed.fields(within), within), all = await fields();
    const text = field => page.evaluate(([within, field]) => Typed.length(within, field)?.text, [within, field]);
    const fault = (field, what) => faults.push(`${title} / ${field.split("|")[1]}: ${what}`);
    await check(page, within, title, faults, options);
    const left = await fields(); for (const field of all) if (!left.includes(field)) fault(field, "gone after an edit elsewhere");
    for (const update of ["held", "refreshed"]) {
      const entered = new Map();
      for (const field of left) { await type(page, within, field); await page.keyboard.press("Tab"); await settle(page); entered.set(field, await text(field)); }
      await page.evaluate(update => Typed.update(update), update); await answered(page);
      for (const [field, was] of entered) { const now = await text(field); if (now !== was) fault(field, `${update}, "${was}", entered and not sent, is "${now}"`); }
    }
    await commandsOnForms(page, within, uses[id], (form, what) => faults.push(`${title} / ${form}: ${what}`), answered);
    if (await page.locator(within + " textarea").count()) await chatFollows(page, within, title, faults);
  }
}
async function commandsOnForms(page, within, uses, fault, answered) {
  const values = () => page.evaluate(within => Object.fromEntries([...document.querySelectorAll(within + " form")].map(f =>
    [f.querySelector("[type=submit]").textContent, [...f.querySelectorAll("input:not([type=checkbox]),textarea")].map(i => i.value).join("|")])), within);
  // (A run may bring its messages in front of the panel.)
  const execute = async command => { await page.evaluate(command => WaffleExtensions.execute(...command), command); await front(page, within); await answered(page); };
  const forms = Object.keys(uses).filter(Boolean); assert.deepEqual(Object.keys(await values()).sort(), forms.sort(), "the forms of " + within);
  for (const text of new Set(Object.values(uses).flat().map(command => JSON.stringify(command)))) {
    const command = JSON.parse(text), at = form => uses[form].some(c => JSON.stringify(c) === text);
    await execute(command); const shown = await values(); // (nothing is entered in its forms)
    for (const field of await page.evaluate(within => Typed.fields(within), within)) { await type(page, within, field); await page.keyboard.press("Tab"); }
    await settle(page); const entered = await values();
    await execute(command); const now = await values();
    for (const form of forms) {
      const want = (at(form) ? shown : entered)[form];
      if (now[form] !== want) fault(form, `${text} leaves "${now[form]}", not ${at(form) ? "the values it uses or sets," : "what is entered,"} "${want}"`);
    }
  }
}
// Messages sent with Enter, more than the panel can show: it stays at the newest one and the box for the next.
async function chatFollows(page, within, title, faults) {
  const end = () => page.evaluate(within => { const box = document.querySelector(within + " textarea"); let n = box; while (n && !(n.scrollHeight > n.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(n).overflowY))) n = n.parentElement; return n && {at:Math.ceil(n.scrollTop + n.clientHeight), of:n.scrollHeight}; }, within);
  let over = 0;
  for (let i = 0; i < 20 && over < 3; i++) {
    await page.locator(within + " textarea").click(); await page.keyboard.type("Message " + i); await page.keyboard.press("Enter");
    await page.waitForFunction(within => document.querySelector(within + " textarea")?.value === "", within); await settle(page);
    const now = await end(); if (now) { over++; if (now.at < now.of - 2) faults.push(`${title}: after message ${i + 1} the panel is at ${now.at} of ${now.of}`); }
  }
  assert.ok(over, title + ": the chat grows past its panel");
}

async function preferences(page, faults) {
  await page.evaluate(() => { WafflePrefs.open("general"); });
  for (const id of await page.evaluate(() => WafflePrefs.pages().map(p => p.id))) await check(page, ".prf-dialog[open] .prf-page", `Preferences, ${id}`, faults, {given:false,
    open:async () => { await page.evaluate(id => { WafflePrefs.open(id); }, id); await page.locator(`.prf-dialog[open] .prf-page[data-shown="${id}"] .prf-page-body`).waitFor(); await settle(page); }});
}

// Every surface with fields of its own: [name, within, open, options].
const surfaces = async page => [
  ...(await objects(page, "pcb")).map(([name, open]) => [name, "#inspector", async page => { await go(page, "pcb"); await open(page); }]),
  ...(await objects(page, "schematic")).map(([name, open]) => [name, "#inspector", async page => { await go(page, "schematic"); await open(page); }]),
  ...Object.entries(seeded).map(([name, [within, open, options]]) => [name, within, open, options])
];
async function numbers(page, faults, fresh) {
  for (const [name, within, open, {given = true} = {}] of await surfaces(page)) for (const text of [true, false]) await fresh(["WafflePrefs", "WaffleUIKit"], async page => {
    const fault = what => faults.push(`${name}: a number, then a ${text ? "text" : "number"}: ${what}`);
    let arrive, asked = false; const arrived = new Promise(done => { arrive = done; });
    await page.route(/numeric-fields\.js/, async route => { asked = true; await arrived; await route.continue(); });
    await open(page);
    const [all, next] = await page.evaluate(([within, text]) => [Typed.numbers(within), Typed.numbers(within, !text)], [within, text]);
    const from = all.at(-1), to = next.find(field => field !== from); if (!from || !to) return;
    if (await page.evaluate(() => !!globalThis.WaffleNumericFields)) { fault("the module that reads numbers was there already"); return; }
    const left = await type(page, within, from), typed = left && await type(page, within, to, false); if (!typed || typed.before.text !== typed.text || !asked) return;
    count.fields++; arrive(); await page.waitForFunction(() => globalThis.WaffleNumericFields); await settle(page); await settle(page);
    const now = await page.evaluate(within => Typed.now(within), within), where = `${from.split("|")[1]}, then ${to.split("|")[1]}: `;
    if (now.field !== typed.before.field) fault(where + `the keyboard is on ${now.field}`);
    else if (now.text !== typed.before.text) fault(where + `"${typed.before.text}" is "${now.text}"`);
    else if (given) {
      const landed = await page.evaluate(mark => Typed.holds(mark), left.mark), entered = await enter(page, typed.mark);
      for (const [field, ok] of [[from, landed], [to, entered]]) if (!ok) { await page.keyboard.press("Escape"); if (entered) await act(page, "undo"); await open(page); if (await gives(page, within, field)) fault(where + field.split("|")[1] + " gave nothing to the project"); }
    }
  });
}

async function units(page, faults) {
  for (const [name, within, open] of await surfaces(page)) for (const update of ["other units", "refreshed in other units"]) {
    await open(page);
    for (const field of await page.evaluate(within => Typed.numbers(within).filter(field => Typed.length(within, field).unit), within)) {
      if (!await page.evaluate(([within, field]) => Typed.length(within, field), [within, field])) await open(page);
      const typed = await type(page, within, field); if (typed?.before.text !== typed?.text || !typed) continue;
      // (Given, for units that change here; half typed, for those another window changes.)
      if (update === "other units") { await page.keyboard.press("Tab"); await settle(page); }
      const read = () => page.evaluate(([within, field]) => Typed.length(within, field), [within, field]), before = await read(); if (!before?.text) continue;
      count.fields++; await page.evaluate(update => Typed.update(update), update); await settle(page);
      const now = await read();
      if (now && now.unit !== before.unit && now.text === before.text) faults.push(`${name} / ${field.split("|")[1]}: ${update}, ${before.text} ${before.unit} is ${now.text} ${now.unit}`);
      await page.keyboard.press("Escape"); await page.evaluate(() => { document.activeElement.blur(); });
    }
    await geometry.dismiss(page);
  }
}

// An empty field that gives the design nothing when it is left waits for the button of its form: it keeps its text, with
// the keyboard in another field or nowhere.
async function forms(page, faults) {
  for (const [name, within, open, {updated = true} = {}] of [...await surfaces(page), bill]) {
    const shown = field => page.evaluate(([within, field]) => Typed.length(within, field) || {}, [within, field]), waits = [];
    await open(page); await settle(page);
    const empty = await page.evaluate(within => [...Typed.numbers(within), ...Typed.numbers(within, false)].filter(field => !Typed.length(within, field).text), within);
    for (const field of empty) for (const [update, next] of updated ? [["held", "Tab"], ["refreshed", "Tab"], ["held", "nowhere"], ["other units", "Tab"]] : []) {
      if ((await shown(field)).text === undefined) await open(page);
      const typed = await type(page, within, field); if (!typed || typed.before.text !== typed.text || typed.given) break;
      if (next === "Tab") await page.keyboard.press("Tab"); else await page.evaluate(() => { document.activeElement.blur(); });
      await settle(page);
      const left = await shown(field); if (left.text !== typed.text || left.refused || update === "other units" && left.unit || await page.evaluate(mark => Typed.holds(mark), typed.mark)) break;
      count.fields++; if (!waits.includes(field)) waits.push(field);
      await page.evaluate(update => Typed.update(update), update); await settle(page); await settle(page);
      const now = (await shown(field)).text; if (!now?.includes(typed.mark)) faults.push(`${name} / ${field.split("|")[1]}: ${update}, the keyboard ${next === "Tab" ? "in the next field" : "nowhere"}, "${typed.text}" is "${now}"`);
    }
    if (waits.length) { await open(page); await settle(page); }
    for (const fields of await page.evaluate(([within, names]) => Typed.forms(within, names), [within, updated ? waits : empty])) await pressed(page, name, within, fields, faults);
    if (show) console.log(`  ${name}: ${waits.map(field => field.split("|")[1]).join(", ") || "none waits"}`);
    await geometry.dismiss(page);
  }
}

// The bill of materials has the form of Part choices too. (Its table is made anew after an edit elsewhere.)
const bill = ["the bill of materials", "dialog.bom-dialog[open]", async page => { await go(page, "schematic"); if (!await page.locator("dialog.bom-dialog[open]").count()) await act(page, "bom"); await page.locator("dialog.bom-dialog[open] .pc-add-form").waitFor(); }, {updated:false}];
// The fields of one form together: folded over an update and typed in again, then its button while someone else holds the
// sheet, and once more when it is free.
async function pressed(page, name, within, waits, faults) {
  const fill = async () => { const all = []; for (const field of waits) all.push(await type(page, within, field)); await page.keyboard.press("Tab"); await settle(page); count.fields += all.length; return all; };
  const same = async (typed, when) => { for (const [i, field] of waits.entries()) { const now = await page.evaluate(([within, field]) => Typed.length(within, field)?.text, [within, field]); if (now !== typed[i].text) faults.push(`${name} / ${field.split("|")[1]}: ${when}, "${typed[i].text}" is "${now}"`); } };
  const update = async () => { await page.evaluate(() => Typed.update("held")); await settle(page); await settle(page); };
  const key = await page.evaluate(([within, field]) => Typed.fold(within, field), [within, waits[0]]);
  if (key) {
    const heading = page.locator(`${within} details[data-disclosure-key="${key}"] > summary`), typed = await fill();
    await heading.click(); await settle(page); await update(); await page.waitForTimeout(3200); // (longer than late parts are awaited)
    await heading.click(); await settle(page); await same(typed, "folded over an update");
    const again = await fill(); await update(); await same(again, "typed again, held");
  }
  const typed = await fill(), press = async () => { await (await page.evaluateHandle(([within, field]) => Typed.button(within, field), [within, waits[0]])).click(); await settle(page); await settle(page); return page.evaluate(mark => Typed.holds(mark), typed.at(-1).mark); };
  await page.evaluate(() => { globalThis.heldCollab = globalThis.WaffleKernelHost.provide("collab", {guardDocument: () => "Someone else holds this sheet.", isDocumentBlocked: () => true, lockingActive: () => true}); });
  let early;
  try { early = await press(); } finally { await page.evaluate(() => { globalThis.WaffleKernelHost.provide("collab", heldCollab); }); }
  if (early) faults.push(`${name}: the button was not refused`); else await same(typed, "refused");
  if (await press()) await same(typed.map(() => ({text:""})), "taken"); else faults.push(`${name}: the button gave nothing to the project`);
}

const kinds = ["pcb", "schematic", "drawing", "panel"], own = [...kinds.slice(0, 3).map(kind => kind + " properties"), "panels", "extension panels", "preferences", "numbers", "units", "forms"];
const groups = {
  ...Object.fromEntries(kinds.slice(0, 3).map(kind => [kind + " properties", (page, session, faults) => properties(page, faults, kind)])),
  panels: async (page, session, faults) => panels(page, faults),
  "extension panels": async (page, session, faults) => extensionPanels(page, faults),
  preferences: async (page, session, faults) => preferences(page, faults),
  numbers: (page, session, faults, fresh) => numbers(page, faults, fresh),
  units: (page, session, faults) => units(page, faults),
  forms: (page, session, faults) => forms(page, faults),
  ...Object.fromEntries(["every panel", ...Object.keys(seeded)].map(name => [name, async (page, session, faults) => panels(page, faults, name)]))
};
// Dialogs and tools by the geometry fixtures. (Enter may press a dialog's button: what it gives is the panels' check.)
function dialogs(open, options) {
  return async (page, session, faults) => {
    const done = new Map(), report = {profile:profile.id, dialogs:[], unopened:[], errors:[], strays:[], controls:[], shortcuts:[], shortcutFailures:[], actionBatches:[],
      audit:async (page, session, surface) => {
        const key = surface.name.replace(/ · .*/, ""); if (!done.has(key)) done.set(key, new Set());
        await check(page, `[data-geometry-surface="${surface.id}"]`, surface.name, faults, {given:false, done:done.get(key), most:12, ...options}); return {};
      }};
    await open(page, session, report);
    // (A refresh may close what a fixture opened, so its own ending may find nothing left to end.)
    faults.push(...report.errors.filter(error => !/ cleanup: /.test(error)).map(error => error.split("\n")[0]));
  };
}
for (const group of geometry.fixtureGroups) groups[group] = dialogs((page, session, report) => geometry.dialogFixtures(page, session, report, group, async () => {}),
  // (The notebook is a saved folder with files of its own, which a project from this page is not.)
  group === "notebook" ? {updates:["held"]} : {});
for (const kind of kinds) groups[kind + " dialogs"] = dialogs((page, session, report) => geometry.dialogs(page, session, report, {context:kind, actionStart:0, actionCount:400}, null, async () => {}));

module.exports = async function run(browser, ...names) {
  const all = [], only = names.flatMap(name => name === "fixtures" ? geometry.fixtureGroups : name);
  for (const group of only) assert.ok(groups[group], "a group is one of: " + Object.keys(groups).join(", "));
  for (const group of only.length ? only : [...own, ...geometry.fixtureGroups, ...kinds.map(kind => kind + " dialogs")]) {
    const faults = [], start = Date.now(); count.fields = 0;
    const fresh = async (modules, run) => {
      const {page, context, session, errors} = await geometry.openFixture(browser, profile);
      try {
        await geometry.demo(page); await geometry.prepareDialogProject(page);
        await page.evaluate(modules => WaffleLazy.need(modules), modules); await page.evaluate(inPage);
        await run(page, session);
      } catch (error) { faults.push(`${group}: ${error.message.split("\n")[0]}`); } finally { await context.close(); }
      faults.push(...errors);
    };
    await fresh(["WafflePrefs", "WaffleUIKit", "WaffleNumericFields"], (page, session) => groups[group](page, session, faults, fresh));
    if (!count.fields) faults.push(`${group}: no field was typed in`);
    console.log(`typed text, ${group}: typed ${count.fields} times, ${faults.length} faults, ${((Date.now() - start) / 1000).toFixed(0)} s`);
    all.push(...faults);
  }
  for (const fault of all) console.error(fault);
  assert.deepEqual(all, [], "what is half typed stays, and Enter gives it to the project in front");
};
// In a browser of its own: the project workers of some fixtures read files.
module.exports.alone = async (...names) => {
  const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files", "--use-mock-keychain"]});
  try { await module.exports(browser, ...names); } finally { await browser.close(); }
};
if (require.main === module) module.exports.alone(...process.argv.slice(2).filter(a => a !== "--show")).catch(error => { console.error(error.message); process.exitCode = 1; });
