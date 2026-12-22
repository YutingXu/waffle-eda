"use strict";
// An edit the user makes in a panel while a move is held: Escape must not take it away, and one undo must take back
// the edit and nothing else. No list of panels or controls: every command that opens a panel is run to find them, and
// every control they show is used with real pointer and key presses; the edits are those that add an undo step.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// These leave the project or the page, go through its history, or rearrange the window.
const LEAVES = /^(?:new|open|save|close|import|export|print|fab|exit|undo|redo|next-project|prev-project|reopen|add-existing|reload|reveal|start-page|tutorial|share|view-3d|toggle|split|layout|zen)(?:-|$)/;
const CONTROLS = "button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=checkbox],[role=switch],[role=option],[role=gridcell],[role=treeitem],tr[aria-selected]";

const PADS = [1, 2].map(n => ({number:String(n), name:String(n), x:n * 2 - 3, y:0, w:1, h:1, shape:"rect", layer:"Top"}));
const DEF = {id:"r", name:"R", category:"R", prefix:"R", value:"1k", symbol:{pins:PADS.map(p => ({number:p.number, name:p.name, x:p.x * 5, y:0})), shapes:[]}, footprint:{pads:PADS, shapes:[]}};
const part = (id, x, y, extra) => ({id, kind:"part", def:"r", ref:id.toUpperCase(), value:"1k", x, y, angle:0, ...extra});
const onBoard = {layer:"Top", pinNets:{1:"USB_P", 2:"USB_N"}};
const FIXTURES = {
  pcb:{held:"m", fields:{grid:.5, netColors:{USB_P:"#ff8800"}, outline:[[0, 0], [60, 0], [60, 40], [0, 40]],
    rooms:[{id:"room", name:"Room", layer:"Top", points:[[30, 5], [58, 5], [58, 20], [30, 20]]}]},
    items:[part("m", 10, 10, onBoard), part("r2", 40, 12, onBoard), {id:"t", kind:"track", layer:"Top", width:.2, net:"USB_P", points:[[20, 30], [30, 30]]},
      {id:"v", kind:"via", x:46, y:30, diameter:1, drill:.5, layer:"Multi", net:"GND"}, {id:"p", kind:"polygon", layer:"Top", net:"GND", points:[[40, 22], [58, 22], [58, 38], [40, 38]], closed:true, clearance:.2}]},
  schematic:{held:"m", fields:{grid:2.54}, items:[part("m", 25.4, 25.4), part("r2", 76.2, 50.8), {id:"w", kind:"wire", points:[[81.28, 50.8], [101.6, 50.8]]}, {id:"n", kind:"netlabel", text:"NET", x:96.52, y:50.8}]}
};

module.exports = async function panelEdits(browser) {
  const only = process.env.PANEL_EDITS_ONLY && new RegExp(process.env.PANEL_EDITS_ONLY), failures = [], edited = new Map();
  let page, controls = 0;
  const load = async () => {
    await page?.close();
    page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"});
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "routing.suggest":false, "routing.livePours":false}})));
    page.on("dialog", d => d.dismiss().catch(() => {}));
    page.on("popup", p => p.close().catch(() => {}));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WaffleUndoStore", "WafflePolygonPour", "WafflePCBDrawUI", "WafflePCBEdit", "WaffleRouter", "WaffleRooms", "WaffleAltiumKeys", "WaffleSchPlace", "WaffleSchObjects", "WaffleWireEdit"].filter(n => WaffleLazy.modules().includes(n))));
  };
  const wait = ms => page.waitForTimeout(ms);
  const setup = kind => page.evaluate(async ({kind, DEF, fixture}) => {
    const h = WaffleNavHost, p = Waffle.project("Panels", [DEF]), d = p.documents.find(d => d.kind === kind);
    Object.assign(d, fixture.fields, {items:fixture.items});
    if (kind === "pcb") WafflePolygonPour.apply(d, new Map([["r", DEF]]), {project:p});
    await h.replaceProject(p, {force:true, copy:true}); h.selectDocument(d.id); h.setTool("select");
    if (kind === "pcb") h.view().fit(h.doc(), h.defs(), "board"); else h.view().restoreCamera({...h.view().camera(), cx:60, cy:40, scale:6});
    h.redraw();
  }, {kind, DEF, fixture:FIXTURES[kind]});
  // A place on the canvas that no floating panel covers, with room to move in.
  const free = () => page.evaluate(() => {
    const c = WaffleNavHost.canvas(), b = c.getBoundingClientRect(), on = (x, y) => document.elementFromPoint(x, y) === c;
    for (let y = b.top + 90; y < b.bottom - 90; y += 30) for (let x = b.left + 60; x < b.right - 90; x += 30) if (on(x, y) && on(x + 30, y + 30) && on(x + 60, y + 60)) return [x, y];
  });
  // The design without what a refill stamps on it.
  const design = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project(), (k, v) => k === "pouredAt" || k === "copperBasis" || k === "modified" ? undefined : v));
  const steps = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
  const closeDialogs = () => page.evaluate(() => { document.querySelectorAll("dialog[open]").forEach(d => d.close()); });
  // The panels open now; with an id, its controls: what each is called (rows of a list differ in their text) and where.
  const panels = () => page.evaluate(() => WaffleDock.panels().filter(p => p.open).map(p => p.id));
  const seek = (root, name) => page.evaluate(async ([root, name, CONTROLS]) => {
    const hosts = root === "over" ? [...document.querySelectorAll("dialog[open],[role=menu]")] : [document.querySelector('[data-dock-panel="' + root + '"]')].filter(Boolean), out = [], seen = new Map();
    for (const e of hosts.flatMap(h => [...h.querySelectorAll(CONTROLS + (root === "over" ? ",[role^=menuitem]" : ""))])) {
      if (!e.checkVisibility({checkVisibilityCSS:true, checkOpacity:true}) || e.disabled || e.readOnly || e.getAttribute("aria-disabled") === "true" || e.closest(".dock-tabs,.ui-tool-head,.pane-heading")) continue;
      if (e.getAttribute("aria-expanded") === "true" || e.tagName === "SUMMARY" && e.parentElement.open) continue;   // (closing a section hides what it holds)
      const label = [e.tagName, e.type || e.getAttribute("role") || "", e.getAttribute("aria-label") || e.labels?.[0]?.textContent || e.textContent || e.name || e.title].join(" ").replace(/\s+/g, " ").trim().slice(0, 80);
      const n = (seen.get(label) || 0) + 1; seen.set(label, n);
      const id = label + (n > 1 ? " #" + n : "") + (e.tagName === "SUMMARY" || e.hasAttribute("aria-expanded") ? " +" : "");
      if (name === undefined) { out.push(id); continue; }
      if (id !== name) continue;
      e.scrollIntoView({block:"center", inline:"center", behavior:"instant"});
      let b = e.getBoundingClientRect();
      for (let k = 0, was; k < 20 && (b.y !== was?.y || b.height !== was.height); k++) { was = b; await new Promise(r => setTimeout(r, 20)); b = e.getBoundingClientRect(); }
      const x = b.left + b.width / 2, y = b.top + b.height / 2, top = document.elementFromPoint(x, y);
      return top && (e.contains(top) || [...e.labels || []].some(l => l.contains(top))) ? {x, y, tag:e.tagName, type:e.type || "", value:e.value || "", row:e.matches("tr,[role=option]")} : null;
    }
    return name === undefined ? out : null;
  }, [root, name, CONTROLS]);
  // Uses a control as the user does. Typed fields take another value and Enter; a row of a list, Delete.
  async function use(c) {
    await page.mouse.click(c.x, c.y);
    if (c.tag === "SELECT") { await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); }
    else if (c.tag === "TEXTAREA" || c.tag === "INPUT" && !/^(?:checkbox|radio|button|color|range|file|submit)$/.test(c.type)) {
      const number = parseFloat(c.value), next = Number.isFinite(number) ? c.value.replace(/-?[\d.]+/, String(number + 1)) : (c.value || "X") + "1";
      await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type(next); await page.keyboard.press("Enter"); await page.keyboard.press("Tab");
    }
    else if (c.row) await page.keyboard.press("Delete");
    await wait(60);
  }
  async function hold(kind) {
    const {held} = FIXTURES[kind];
    for (let k = 0; k < 20; k++) { await page.evaluate(id => { WaffleNavHost.select([id], id); }, held); await wait(15); if (k && await page.evaluate(() => WaffleNavHost.selection().length === 1)) break; }
    await page.evaluate(() => { WaffleNavHost.canvas().focus(); });
    const [x, y] = await free(); await page.mouse.move(x, y);
    await page.evaluate(() => { WaffleNavHost.act("move-selection"); }); await page.waitForFunction(() => WaffleNavHost.tool() === "pick-point");
    await page.mouse.down(); await page.mouse.up(); await page.waitForFunction(() => WaffleNavHost.drag()?.sticky);
    for (const n of [30, 60]) await page.mouse.move(x + n, y + n);
    await wait(15);
    assert.ok(await page.evaluate(() => !!WaffleNavHost.drag()?.before), "the move is held");
  }
  // Uses the controls of the trail (a control, then what it opened) under a held move, and returns what that opened.
  // The move stays in the hand from one control to the next, until one edits.
  let clean = null;   // the design before the move was taken up
  async function held(kind, fresh) {
    if (!clean || !await page.evaluate(() => !!WaffleNavHost.drag()?.before && WaffleNavHost.selection().join() === "m")) {
      // (A control may have filtered the object out, or left a tool: then from a new page.)
      await reset(kind); await hold(kind).catch(async () => { await fresh(); await hold(kind); });
    }
    await fresh.open();
  }
  async function attempt(kind, panel, trail, fresh) {
    const name = kind + ", " + panel + ": " + trail.join(" > ");
    await held(kind, fresh);
    const n = await steps();
    for (const [k, id] of trail.entries()) { const c = await seek(k ? "over" : panel, id); if (!c) { await closeDialogs(); return []; } await use(c); } controls++;
    const over = await seek("over"), step = await steps();
    await closeDialogs();
    if (step === n) return over;
    edited.set(name, step - n);
    await page.evaluate(() => { WaffleNavHost.canvas().focus(); }); await page.keyboard.press("Escape"); await wait(40);
    const before = clean, kept = await design(); clean = null;
    if (kept === before) failures.push(name + ": the edit is gone after Escape");
    else if (await page.evaluate(() => !!WaffleNavHost.drag())) failures.push(name + ": Escape did not end the move");
    else {
      for (let k = n; k < step; k++) await page.evaluate(() => { WaffleNavHost.act("undo"); });
      const now = await design(), k = [...now].findIndex((c, k) => c !== before[k]);
      if (now !== before) failures.push(name + ": undo does not give back the design as it was: " + now.slice(k - 60, k + 60) + " for " + before.slice(k - 60, k + 60));
    }
    return [];
  }
  // At rest, with the design as it was set up.
  async function reset(kind) {
    await closeDialogs(); await page.evaluate(() => { WaffleNavHost.canvas().focus(); }); await page.keyboard.press("Escape");
    await page.evaluate(kind => { const h = WaffleNavHost; if (h.doc().kind !== kind) h.selectDocument(h.project().documents.find(d => d.kind === kind).id); h.setTool("select"); }, kind);
    if (await design() !== clean) await setup(kind);
    clean = await design();
  }

  for (const kind of ["pcb", "schematic"]) {
    await load(); clean = null; await setup(kind);
    // Where the panels are: a command each. (The panels open at startup need none.)
    const other = kind === "pcb" ? "schematic" : "pcb", found = new Map((await panels()).map(id => [id, null]));
    const actions = process.env.PANEL_EDITS_ONLY && process.env.PANEL_EDITS_FAST ? [] : (await page.evaluate(other => [...new Set(WaffleKeymap.commands().filter(c => !c.run && !c.focus && !c.edits && !new RegExp("^" + other + "\\b").test(c.when || "")).map(c => c.action))], other)).filter(a => !LEAVES.test(a));
    for (const action of actions) {
      const was = new Set(await panels());
      let timer; await Promise.race([page.evaluate(async ([a, kind]) => { const n = WaffleLazy.forAction(a, kind); if (n) await WaffleLazy.need(n).catch(() => {}); try { WaffleNavHost.act(a); } catch { /* not here */ } await new Promise(r => setTimeout(r, 60)); }, [action, kind]), new Promise(done => { timer = setTimeout(done, 8000); })]); clearTimeout(timer);
      for (const id of await panels()) if (!was.has(id)) { if (!found.has(id)) found.set(id, action); await page.evaluate(id => { WaffleDock.toggle(id); }, id); }
      await closeDialogs();
    }
    for (const [panel, action] of found) {
      if (only && !only.test(kind + " " + panel)) continue;
      const open = async () => {
        if (!(await panels()).includes(panel) && action) await page.evaluate(a => { WaffleNavHost.act(a); }, action);
        await page.waitForFunction(id => { WaffleDock.reveal(id); return document.querySelector('[data-dock-panel="' + id + '"]')?.checkVisibility(); }, panel);
      };
      const fresh = async () => { await load(); await setup(kind); clean = await design(); await open(); };
      fresh.open = open; await fresh();
      // What a control shows (an opened section, another object's rows) is used before the next: it may go again.
      const tried = new Set(); let left = [];
      for (let id, idle = 0; tried.size < 150 && idle < 4;) {
        await held(kind, fresh); const now = await seek(panel);
        left = [...now.filter(id => !tried.has(id) && !left.includes(id)), ...left];
        if (!(id = left.find(id => now.includes(id)))) { idle++; await wait(60); continue; }   // (a panel may still be drawing)
        idle = 0; left.splice(left.indexOf(id), 1); tried.add(id);
        if (process.env.PANEL_EDITS_LOG) console.log(Math.round(performance.now() / 1000), kind, panel, id);
        try { for (const next of (await attempt(kind, panel, [id], fresh)).slice(0, 12)) await attempt(kind, panel, [id, next], fresh); }
        catch (e) { failures.push(kind + ", " + panel + ": " + id + ": " + e.message.split("\n")[0]); await fresh(); }
        // (An edit draws the panel anew, its sections closed: they are opened again for what was not used yet.)
        if (!clean) for (const id of tried) if (id.endsWith(" +")) tried.delete(id);
      }
    }
  }
  await page.close();
  if (process.env.PANEL_EDITS_LOG) console.log([...edited.keys()].join("\n"));
  assert.deepEqual(failures, [], "edits made in a panel while a move is held");
  const from = new Set([...edited.keys()].map(k => k.split(":")[0]));
  assert.ok(only || ["pcb, properties", "schematic, properties", "pcb, nets", "pcb, pcb-list", "pcb, component-classes"].every(p => from.has(p)), "control: panels seen to edit: " + [...from].join("; "));
  console.log("PASS panel edits: " + controls + " controls used, " + edited.size + " edits from " + from.size + " panels, all kept");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error.message); process.exitCode = 1;});
}
