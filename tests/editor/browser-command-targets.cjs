"use strict";
// What a command acts on, asked the same way everywhere (keymap.js NEEDS, editor.js picked, editor-keys.js placeOf):
//   1. command x surface (menu bar, toolbar, context menu, palette, key) x selection: enabled state, action and shown key;
//   2. where the keyboard is x {Delete, Save, Undo, search};
//   3. route that selects x {union member, filtered kind, hidden layer}.
// Run: node tests/editor/browser-command-targets.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const DEF = {id:"d1", name:"R", category:"R", prefix:"R", value:"1k",
  symbol:{pins:[{number:"1", name:"1", x:-5.08, y:0}, {number:"2", name:"2", x:5.08, y:0}], shapes:[{kind:"path", points:[[-2.54,-1],[2.54,-1],[2.54,1],[-2.54,1]], closed:true}]},
  footprint:{pads:[{number:"1", x:-1, y:0, w:.8, h:1, shape:"rect", layer:"Top"}, {number:"2", x:1.5, y:0, w:.8, h:1, shape:"rect", layer:"Top"}], shapes:[{kind:"path", layer:"Silk", points:[[-2,-1],[2,-1],[2,1]], width:.15}]}};
const PCB = [
  {id:"part", kind:"part", def:"d1", ref:"R1", value:"1k", x:10, y:10, pinNets:{1:"A", 2:"B"}},
  {id:"part2", kind:"part", def:"d1", ref:"R2", value:"2k", x:22, y:12, pinNets:{1:"A", 2:"B"}},
  {id:"track", kind:"track", points:[[10,20],[20,20]], width:.25, layer:"Top", net:"A"},
  {id:"via", kind:"via", x:28, y:22, diameter:1.6, drill:.6, layer:"Multi", net:"A"},
  {id:"pour", kind:"polygon", points:[[40,5],[55,5],[55,15],[40,15]], closed:true, layer:"Top", width:.2, net:"A", name:"P1"},
  {id:"pour2", kind:"polygon", points:[[40,18],[55,18],[55,25],[40,25]], closed:true, layer:"Top", width:.2, net:"A", name:"P2"},
  {id:"line", kind:"graphic", layer:"Top Overlay", points:[[34,28],[40,30]], width:.2},
  {id:"string", kind:"label", layer:"Top Overlay", text:"HELLO", x:44, y:30, size:1.5},
  {id:"u1", kind:"track", points:[[10,30],[18,30]], width:.25, layer:"Top", net:"C", unionId:"union:1"},
  {id:"u2", kind:"track", points:[[10,34],[18,34]], width:.25, layer:"Top", net:"D", unionId:"union:1"}];
const SCH = [
  {id:"part", kind:"part", def:"d1", ref:"R1", value:"1k", x:25.4, y:12.7},
  {id:"part2", kind:"part", def:"d1", ref:"R2", value:"2k", x:50.8, y:12.7},
  {id:"wire", kind:"wire", points:[[30.48,12.7],[45.72,12.7]], net:"A"},
  {id:"text", kind:"label", x:50.8, y:25.4, text:"note"},
  {id:"sheet", kind:"sheetsymbol", name:"U_A", sheet:"", x:38.1, y:30.48, w:12.7, h:7.62, entries:[]}];

// The states a command can act in, by what the selection must hold (written out here, not read from the app).
const of = (...kinds) => items => items.some(i => kinds.includes(i.kind));
const some = items => items.length > 0, two = items => items.length > 1, part = of("part");
const onNet = items => items.some(i => i.net && i.kind !== "part"), pours = items => items.filter(i => i.kind === "polygon").length;
const ALLOWED = {
  cut:some, copy:some, duplicate:some, delete:some, "find-similar":some, "camera-zoom-selection":some, "align-grid":some,
  "align-left":two, "align-dialog":two, "distribute-h":two, "swap-components":items => items.filter(i => i.kind === "part").length > 1,
  "swap-variant-pick":part, "swap-library":part, "rename-object":items => items.length === 1, "sch-hierarchy-down":of("sheetsymbol"),
  lock:some, unlock:some, "union-create":two, "union-break":items => items.some(i => i.unionId), "union-add":items => items.some(i => i.unionId) && items.some(i => !i.unionId),
  "designators-place":items => !items.length || part(items), "arrange-rect":part, "polygon-combine":items => pours(items) > 1, "polygon-subtract":items => pours(items) > 0,
  "repour-selected":items => pours(items) > 0, "measure-selected":of("track", "graphic"), "delete-net-copper":onNet};

async function opened(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.efficiency":"always", "general.startPage":"never"}})));
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WafflePCBDraw", "WafflePCBEdit", "WafflePalette", "WaffleContextMenu", "WaffleCrossProbe", "WaffleAltiumKeys", "WaffleAltiumTools", "WaffleSelectionMemory"]));
  const setup = async (kind, items, more = []) => {
    await page.evaluate(async a => {
      const p = Waffle.project("Targets", a.defs), d = p.documents.find(x => x.kind === a.kind);
      d.grid = a.kind === "pcb" ? .5 : 1.27; if (a.kind === "pcb") d.outline = [[0,0],[60,0],[60,40],[0,40]];
      d.items = a.items;
      await WaffleNavHost.openProject(p); await WaffleNavHost.selectDocument(d.id);
      const v = WaffleNavHost.view(); v.restoreCamera({...v.camera(), cx:30, cy:20, scale:14}); WaffleNavHost.redraw(); WaffleNavHost.canvas().focus();
    }, {defs:[DEF, ...more], kind, items});
    await page.waitForFunction(k => WaffleNavHost.doc().kind === k && document.activeElement === WaffleNavHost.canvas(), kind);
  };
  const select = async ids => {
    // A change first, so that controls which joined the page since the last one are brought up to date too.
    await page.evaluate(() => {WaffleNavHost.select([WaffleNavHost.doc().items[0]?.id]); WaffleNavHost.flushChrome();});
    return page.waitForFunction(ids => {
    if (String(WaffleNavHost.selection()) !== String(ids)) { WaffleNavHost.select(ids, ids[0]); WaffleNavHost.flushChrome(); return false; }
    return true;
    }, ids, {polling:60});
  };
  const at = p => page.evaluate(p => {const c = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(p); return [c.left + s[0], c.top + s[1]];}, p);
  const items = () => page.evaluate(() => WaffleNavHost.doc().items.map(i => i.id));
  return {page, errors, setup, select, at, items, selection:() => page.evaluate(() => [...WaffleNavHost.selection()].sort())};
}

// 1. Each surface's own account of each command in one state: [{surface, action, enabled, key}], and the key map's.
const SURFACES = async actions => {
  const H = WaffleNavHost, K = WaffleKeymap, kind = H.doc().kind, out = [], want = new Set(actions);
  H.flushChrome();
  const key = b => b.querySelector(".ui-shortcut")?.dataset.binding ?? "";
  for (const b of document.querySelectorAll("[data-action]")) {
    const a = b.dataset.action, scope = b.dataset.scope || b.closest("[data-scope]")?.dataset.scope;
    if (want.has(a) && (!scope || scope === kind) && !b.closest(".nav-menu")) out.push({surface:b.closest(".menubar") ? "menu" : "toolbar", action:a, enabled:!b.disabled, key:b.dataset.hint ?? null});
  }
  for (const e of WafflePalette.entries(">")) if (want.has(e.action)) out.push({surface:"palette", action:e.action, enabled:!e.disabled, key:e.hint});
  H.act("context-menu");
  for (let n = 0; n < 40 && !document.querySelector(".nav-menu [data-menu-action]"); n++) await new Promise(r => setTimeout(r, 25));
  for (const b of document.querySelectorAll(".nav-menu [data-menu-action]")) if (want.has(b.dataset.menuAction)) out.push({surface:"context menu", action:b.dataset.menuAction, enabled:!b.disabled, key:key(b)});
  WaffleContextMenu.close();
  return {out, hints:Object.fromEntries(actions.map(a => [a, K.hintKey(a, kind)]))};
};
// The command itself, from a key: what it says, and whether the document or the selection changed.
const RUN = async action => {
  const H = WaffleNavHost, before = JSON.stringify([H.doc().items, H.selection()]);
  H.info(""); H.executeKey(action);
  await new Promise(r => setTimeout(r, 30));
  return {changed:JSON.stringify([H.doc().items, H.selection()]) !== before, said:document.querySelector("#status").textContent, dialog:!!document.querySelector("dialog[open]")};
};

async function commands(h) {
  const seen = new Set();
  for (const [kind, all, mixed] of [["pcb", PCB, ["part", "part2", "track", "pour", "string"]], ["schematic", SCH, ["part", "part2", "wire", "text"]]]) {
    const actions = Object.keys(ALLOWED);
    const states = [[], ...all.map(i => [i.id]), mixed, ...(kind === "pcb" ? [["pour", "pour2"], ["u1", "u2"], ["u1", "u2", "track"]] : [])];
    await h.setup(kind, all);
    for (const ids of states) {
      const chosen = ids.map(id => all.find(i => i.id === id)), name = kind + " [" + ids + "] ";
      await h.select(ids);
      const {out, hints} = await h.page.evaluate(SURFACES, actions);
      for (const r of out) {
        seen.add(r.surface + " " + r.action);
        assert.equal(r.enabled, ALLOWED[r.action](chosen), name + r.surface + " " + r.action + ": enabled");
        if (r.key !== null && r.surface !== "toolbar") assert.equal(r.key, hints[r.action], name + r.surface + " " + r.action + ": shown key");
      }
      for (const action of actions.filter(a => !ALLOWED[a](chosen))) {
        if (kind === "schematic" && !out.some(r => r.action === action)) continue;
        await h.select(ids);
        const r = await h.page.evaluate(RUN, action);
        assert.ok(!r.changed && !r.dialog && /^(?:Select|The selection)/.test(r.said), name + action + " from a key: " + JSON.stringify(r));
      }
    }
  }
  for (const want of ["menu delete", "context menu delete", "palette delete", "menu polygon-combine", "context menu polygon-combine", "palette swap-components"]) assert.ok(seen.has(want), "no " + want + " was seen");
  // One action from each surface leaves the same board.
  for (const action of ["delete", "lock", "align-left", "union-create"]) {
    const after = {};
    for (const surface of ["menu", "palette", "context menu", "key"]) {
      await h.setup("pcb", PCB); await h.select(["part", "part2", "string"]);
      const ran = await h.page.evaluate(async ([surface, action]) => {
        const H = WaffleNavHost;
        if (surface === "menu") {const b = document.querySelector('.menubar [data-action="' + action + '"]'); b.click(); return true;}
        if (surface === "palette") {const e = WafflePalette.entries(">").find(e => e.action === action); e.run(); return true;}
        if (surface === "key") {H.executeKey(action); return true;}
        H.act("context-menu");
        for (let n = 0; n < 40 && !document.querySelector(".nav-menu [data-menu-action]"); n++) await new Promise(r => setTimeout(r, 25));
        const b = document.querySelector('.nav-menu [data-menu-action="' + action + '"]'); if (!b) {WaffleContextMenu.close(); return false;}
        b.click(); return true;
      }, [surface, action]);
      if (!ran) continue;
      await h.page.waitForTimeout(80);
      after[surface] = await h.page.evaluate(() => {
        const names = new Map();
        return JSON.stringify(WaffleNavHost.doc().items.map(({id, unionId, ...rest}) => [rest, unionId && (names.get(unionId) ?? names.set(unionId, names.size).get(unionId))]));
      });
    }
    assert.ok(new Set(Object.values(after)).size === 1, action + " does the same from " + Object.keys(after));
    assert.notEqual(after.key, JSON.stringify(PCB.map(({id, unionId, ...rest}) => [rest, unionId && 0])), action + " did something");
  }
  // Replace component changes every selected part of that library part, and names the ones it leaves.
  const other = {...DEF, id:"d2", name:"R2"};
  await h.setup("pcb", [PCB[0], PCB[1], {...PCB[0], id:"part3", ref:"R9", def:"d2", x:34}], [other]); await h.select(["part", "part2", "part3"]);
  await h.page.evaluate(() => WaffleNavHost.act("swap-library"));
  await h.page.locator("dialog[open]").getByRole("option").first().click();
  await h.page.locator("dialog[open]").getByRole("button", {name:"Replace", exact:true}).click();
  await h.page.waitForFunction(() => /Not changed/.test(document.querySelector("#status").textContent));
  assert.deepEqual(await h.page.evaluate(() => WaffleNavHost.doc().items.map(i => i.def)), ["d2", "d2", "d2"], "Replace component");
  assert.match(await h.page.evaluate(() => document.querySelector("#status").textContent), /^R1, R2: .*Not changed, another library part: R9\.$/);
}

// 2. Only the drawing hears Delete; Save, Undo and search reach as far as each makes sense.
async function focusPlaces(h) {
  const {page} = h;
  const places = {
    canvas:() => WaffleNavHost.canvas().focus(),
    "Projects tree":() => document.querySelector("#projects-tree [tabindex='0'], #projects-tree button").focus(),
    "docked tool":() => {
      const s = document.createElement("section"); s.className = "ui-tool-surface probe-place"; s.innerHTML = '<button type="button">Tool</button><input aria-label="Field">';
      document.querySelector("#workbench").append(s); s.querySelector("button").focus();
    },
    "field in a docked tool":() => document.querySelector(".probe-place input").focus(),
    dialog:() => {const d = document.createElement("dialog"); d.className = "probe-place"; d.innerHTML = '<button type="button">Ok</button>'; document.body.append(d); d.showModal();}
  };
  const expected = {canvas:{Delete:true, save:true, undo:true, search:true}, "Projects tree":{Delete:false, save:true, undo:true, search:true},
    "docked tool":{Delete:false, save:true, undo:true, search:true}, "field in a docked tool":{Delete:false, save:true, undo:false, search:true},
    dialog:{Delete:false, save:false, undo:false, search:false}};
  // What the key dispatcher runs, by command; nothing is carried out.
  await page.evaluate(() => {globalThis.__ran = []; const invoke = WaffleKeymap.invoke; WaffleKeymap.invoke = rec => {__ran.push(rec.id); return true;}; globalThis.__restore = () => {WaffleKeymap.invoke = invoke;};});
  const mod = await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta" : "Control");
  const KEYS = {Delete:["Delete", "delete"], save:[mod + "+s", "save"], undo:[mod + "+z", "undo"], search:["F1", "command-palette"]};
  for (const [place, focus] of Object.entries(places)) {
    if (place !== "field in a docked tool") await h.setup("pcb", PCB);
    await h.select(["string"]); await page.evaluate(focus);
    const got = {};
    for (const [name, [key, id]] of Object.entries(KEYS)) {
      await page.evaluate(() => {__ran.length = 0;});
      await page.keyboard.press(key); await page.waitForTimeout(40);
      got[name] = (await page.evaluate(() => __ran)).includes(id);
    }
    assert.deepEqual(got, expected[place], place);
    if (place !== "docked tool") await page.evaluate(() => document.querySelectorAll(".probe-place").forEach(n => {n.close?.(); n.remove();}));
  }
  await page.evaluate(() => __restore());
}

// Keeps tracks out of selecting, by the selection filter or by hiding their layer, and lets them back in.
const KEPT_OUT = ([state, on]) => {
  if (state === "filter") WafflePCBEdit.setFilter("tracks", !on); else WaffleNavHost.hiddenLayers()[on ? "add" : "delete"]("Top");
  WaffleNavHost.redraw();
};
// 3. Every route that selects by place: a member brings its union; a filtered kind or a hidden layer is never picked.
async function routes(h) {
  const {page} = h, member = [14, 30], track = [15, 20];
  const drag = async (a, b, options) => {await page.mouse.move(...await h.at(a)); await page.mouse.down(options); await page.mouse.move(...await h.at([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])); await page.mouse.move(...await h.at(b)); await page.mouse.up(options);};
  const click = async (p, o) => page.mouse.click(...await h.at(p), o);
  const pick = async (action, ...points) => {await page.evaluate(a => {WaffleNavHost.act(a);}, action); for (const p of points) {await page.waitForTimeout(120); await click(p);}};
  const box = p => [[p[0] - 7, p[1] - 2], [p[0] + 7, p[1] + 2]];
  const ROUTES = {
    click:p => click(p),
    "Shift-click":async p => {await page.keyboard.down("Shift"); await click(p); await page.keyboard.up("Shift");},
    marquee:p => drag(...box(p)),
    "right-click":async p => {await click(p, {button:"right"}); await page.waitForTimeout(120); await page.evaluate(() => WaffleContextMenu.close());},
    "select at the pointer":async p => {await page.mouse.move(...await h.at(p)); await page.evaluate(() => WaffleNavHost.executeKey("select-at-pointer"));},
    "select inside an area":p => pick("select-inside", ...box(p)),
    "select touching a line":p => pick("select-touching", [p[0], p[1] - 1.5], [p[0], p[1] + 1.5])
  };
  const known = await page.evaluate(() => ["select-inside", "select-touching"].filter(a => !WaffleKeymap.command(a)));
  assert.deepEqual(known, []);
  for (const [name, route] of Object.entries(ROUTES)) {
    await h.setup("pcb", PCB); await h.select([]); await route(member); await page.waitForTimeout(80);
    assert.deepEqual(await h.selection(), ["u1", "u2"], name + " on a union member");
    for (const [what, state] of [["a filtered kind", "filter"], ["a hidden layer", "hidden"]]) {
      await h.setup("pcb", PCB); await h.select([]);
      await page.evaluate(KEPT_OUT, [state, true]);
      await route(track); await page.waitForTimeout(80);
      const got = await h.selection();
      await page.evaluate(KEPT_OUT, [state, false]);
      assert.deepEqual(got, [], name + " on " + what);
    }
  }
  // Delete by clicking takes the union too; a stored selection leaves out what is filtered.
  await h.setup("pcb", PCB); await h.select([]); await pick("delete-pick", member); await page.waitForTimeout(150);
  assert.ok(!(await h.items()).some(id => /^u/.test(id)), "Delete by clicking on a union member"); await page.keyboard.press("Escape");
  await h.setup("pcb", PCB); await h.select(["track", "string"]);
  await page.evaluate(() => WaffleNavHost.act("selmem-store-1")); await h.select([]); await page.evaluate(KEPT_OUT, ["filter", true]);
  await page.evaluate(() => WaffleNavHost.act("selmem-recall-1")); await page.waitForTimeout(80);
  const recalled = await h.selection(); await page.evaluate(KEPT_OUT, ["filter", false]);
  assert.deepEqual(recalled, ["string"], "selection memory leaves out a filtered track");
  // Escape during a drag puts the objects back and keeps the selection.
  await h.setup("pcb", PCB); await h.select(["part", "part2"]);
  await page.mouse.move(...await h.at([10, 9.2])); await page.mouse.down(); await page.mouse.move(...await h.at([14, 12])); await page.mouse.move(...await h.at([15, 13]));
  await page.keyboard.press("Escape"); await page.mouse.up(); await page.waitForTimeout(80);
  assert.deepEqual(await h.selection(), ["part", "part2"], "Escape keeps the dragged selection");
  assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "part").x), 10, "Escape puts the part back");
}

// Between the sheet and the board: Cross Select Mode carries the selection over a document switch, and Cross probe
// takes every selected part.
async function crossed(h) {
  const {page} = h, parts = SCH.slice(0, 2), board = PCB.slice(0, 2).map(i => ({...i, id:"b-" + i.id}));
  await h.setup("schematic", parts);
  const show = async kind => {await page.evaluate(k => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === k).id), kind); await page.waitForTimeout(120);};
  await page.evaluate(b => {WaffleNavHost.project().documents.find(d => d.kind === "pcb").items = b;}, board);
  await h.select(["part", "part2"]);
  await page.evaluate(() => WaffleNavHost.act("cross-probe"));
  await page.waitForFunction(() => WaffleNavHost.doc().kind === "pcb" && WaffleNavHost.selection().length);
  assert.deepEqual(await h.selection(), ["b-part", "b-part2"], "Cross probe takes both parts");
  await show("schematic"); await page.evaluate(() => WaffleCrossProbe.setCrossSelect(true));
  await h.select(["part2"]); await show("pcb");
  const mirrored = await h.selection(); await page.evaluate(() => WaffleCrossProbe.setCrossSelect(false));
  assert.deepEqual(mirrored, ["b-part2"], "Cross Select Mode carries the selection to the board");
}

module.exports = async function commandTargets(browser) {
  const h = await opened(browser);
  try {
    for (const part of [commands, focusPlaces, routes, crossed]) if (!process.env.ONLY || process.env.ONLY === part.name) await part(h);
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({headless:true, channel:"chrome"}),
    async browser => {await module.exports(browser); console.log("command targets: ok");},
    e => {console.error(e); process.exit(1);});
}
