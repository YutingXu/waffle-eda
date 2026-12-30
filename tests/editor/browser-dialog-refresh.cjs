"use strict";
// A dialog or tool belongs to its project, draft and document, not to the objects that hold them. A second window
// gets the project as new objects after every edit made in any window (replaceProject(..., {workspaceMirror: true}),
// project-window-client.js). Every command of the key map and of the modules is run on a board and on a sheet. Where it opens a dialog, a
// tool or a panel, each button that edits the design is pressed again after such a refresh, which brings an edit of
// another sheet. The surface is still there, with what was typed in it, and the button makes the same edit as without
// the refresh, on the design shown now: the objects the refresh replaced are emptied and frozen, so a write to them fails
// and what is read from them is missed. An editor that writes back a whole value refuses when the refresh brings another
// one. The walk goes on through what a surface leads to: its commands and the choices of its lists that end in "…", and
// those of its menus and of the menu of each object on the canvas. A command that waits for points on the canvas gets
// them, up to its dialog; a refresh between them ends a pick, which says so. An export after the refresh has the files of the design with that edit in it.
// Run: node tests/editor/browser-dialog-refresh.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the commands
// whose name contains it; ONLY= runs all. With either, it prints what each did. pcb or schematic after the file name
// walks the board or the sheet alone, as the two steps of integration-browser.cjs do.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// These leave the project or the page.
const LEAVES = /^(?:new|open|save|close|exit|quit|next-project|prev-project|reopen|add-existing|reload|reveal|recover|start-page|tutorial|share|undo|redo|mcp|preferences|ui-gallery|crash|update)(?:-|$)/;

const APP = path.join(__dirname, "../../app");
// The commands that modules register (host.registerAction), some of which the key map does not have.
const registered = () => ["packages", "shell"].flatMap(dir => fs.readdirSync(path.join(APP, dir), {recursive: true}).filter(f => f.endsWith(".js"))
  .flatMap(f => [...fs.readFileSync(path.join(APP, dir, f), "utf8").matchAll(/registerAction(?:\?\.)?\("([a-z0-9-]+)",/g)].map(m => m[1])));

// The editors that write back a whole value, and the button that does.
const WHOLE = {stackup: "Save stackup", rules: "Save"};

// What to type where a letter will not do.
const TEXT = {"import-spice-model": ".subckt RX 1 2\nR1 1 2 1k\n.ends\n"};

// (The walk is long: pages of one browser share it.)
const PAGES = 4;
// The least a walk of one kind reaches: [surfaces, edits]. Runs reach 119 to 148 and 38 to 58.
const LEAST = {pcb: [110, 45], schematic: [95, 30]};

const def = (id, prefix) => ({id, name: prefix, category: prefix, prefix, value: "1k",
  symbol: {pins: [{number: "1", name: "1", x: -5.08, y: 0}, {number: "2", name: "2", x: 5.08, y: 0}], shapes: [{kind: "path", points: [[-2.54, -1], [2.54, -1], [2.54, 1], [-2.54, 1]], closed: true}]},
  footprint: {name: prefix, pads: [{number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}],
    shapes: [{kind: "path", layer: "Silk", points: [[-2, -1], [2.5, -1], [2.5, 1], [-2, 1]], closed: true}]}});
const DEFS = [def("r", "R"), def("c", "C")];
DEFS[1].footprint.model3d = {name: "c.step", stepText: "ISO-10303-21;"};
const part = (id, ref, x, y, o = {}) => ({id, kind: "part", def: "r", ref, value: "1k", x, y, angle: 0, ...o}), nets = {layer: "Top", pinNets: {1: "A", 2: "B"}};
const ITEMS = {
  pcb: [part("p1", "R1", 10, 10, nets), part("p2", "R2", 20, 11.3, nets), part("p3", "C1", 30, 12.1, {...nets, def: "c"}),
    {id: "t1", kind: "track", layer: "Top", width: .3, net: "A", points: [[9, 10], [9, 20], [19, 20], [19, 11.3]]},
    {id: "t2", kind: "track", layer: "Top", width: .3, net: "DP_P", points: [[5, 30], [45, 30]]}, {id: "t3", kind: "track", layer: "Top", width: .3, net: "DP_N", points: [[5, 30.6], [40, 30.6]]},
    {id: "v1", kind: "via", layer: "Multi", x: 9, y: 20, diameter: .8, drill: .4, net: "A"}, {id: "d1", kind: "pad", number: "1", x: 40, y: 10, w: 1.5, h: 1.5, shape: "rect", layer: "Multi", drill: .6, net: "B"},
    {id: "l1", kind: "label", x: 40, y: 20, angle: 0, size: 1.5, text: "TXT", layer: "Silk"}, {id: "g1", kind: "graphic", layer: "Silk", width: .2, points: [[40, 25], [48, 25]]},
    {id: "y1", kind: "polygon", layer: "Bottom", net: "B", points: [[30, 32], [50, 32], [50, 38], [30, 38]]},
    {id: "v2", kind: "via", layer: "Multi", x: 45, y: 36, diameter: .8, drill: .4, net: "B"}],
  schematic: [part("p1", "R1", 25.4, 25.4), part("p2", "R2", 50.8, 26.67), part("p3", "C1", 76.2, 27.94, {def: "c"}), part("p4", "R?", 76.2, 50.8),
    {id: "w1", kind: "wire", points: [[30.48, 25.4], [45.72, 25.4], [45.72, 26.67]]}, {id: "n1", kind: "netlabel", x: 38.1, y: 25.4, text: "NET1"},
    {id: "pt", kind: "port", x: 101.6, y: 50.8, text: "IN", angle: 0, io: "input"}]};
// The points given to a command that waits for them.
const POINTS = {pcb: [[4, 14], [48, 27], [20, 20], [30, 5]], schematic: [[20.32, 15.24], [91.44, 60.96], [60.96, 45.72], [30.48, 60.96]]};

async function open(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  page.setDefaultTimeout(8000);
  page.on("popup", p => p.close().catch(() => {}));
  page.on("dialog", d => d.dismiss().catch(() => {}));
  await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "never", "pcb.livePours": "manual"}})));
  await page.goto(pathToFileURL(path.join(APP, "index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(async ([DEFS, ITEMS, POINTS, TEXT]) => {
    const host = WaffleNavHost, status = document.querySelector("#status"), wait = ms => new Promise(done => setTimeout(done, ms));
    await WaffleLazy.need(["WafflePCBEdit", "WaffleUndoStore", "WaffleProposal", "WaffleUIKit", "WaffleRevisions", "WafflePolygonPour"]);
    // written: the project after the last press.
    let written = null;
    const files = [], errors = [], exportFile = async (name, data) => { files.push(name + " " + (data?.length ?? data?.byteLength ?? data?.size)); return true; };
    globalThis.WaffleIO = {...WaffleIO, exportFile}; addEventListener("error", e => errors.push(e.message)); addEventListener("unhandledrejection", e => errors.push(String(e.reason?.message || e.reason)));
    const SURFACE = "dialog[open],[data-tool-surface],[data-dock-panel]:not(.ext-panel),.ui-popover[role=dialog]";
    HTMLCanvasElement.prototype.setPointerCapture = () => {};
    const shown = n => n.isConnected && n.getClientRects().length > 0;
    // (A dialog that is not about the open project says so: data-ui-scope.)
    const surfaces = () => [...document.querySelectorAll(SURFACE)].filter(s => shown(s) && s.dataset.uiScope !== "app" && !s.querySelector(".nav-palette-foot"));
    const nameOf = c => (c.getAttribute("aria-label") || c.textContent || c.title).replace(/\s+/g, " ").trim();
    const FOOT = ".work-actions,.ui-dialog-actions,.ui-split-foot,.ui-tool-foot,footer";
    const buttons = s => [...s.querySelectorAll("button")].filter(b => shown(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true" && nameOf(b));
    const freeze = o => { if (o && typeof o === "object" && !Object.isFrozen(o) && !ArrayBuffer.isView(o)) { Object.freeze(o); for (const v of Object.values(o)) freeze(v); } };
    const menu = () => [...document.querySelectorAll("[role^=menuitem]")].filter(b => b.closest(".nav-menu") && b.getAttribute("aria-disabled") !== "true" && !b.disabled);
    const leadsOn = list => list.map(nameOf).filter(n => n.endsWith("…"));
    const mouse = (target, type, x, y, o) => target.dispatchEvent(new PointerEvent(type, {bubbles: true, cancelable: true, composed: true, view: window, pointerId: 1, isPrimary: true, clientX: x, clientY: y, ...o}));
    const at = p => { const c = host.canvas(), box = c.getBoundingClientRect(), [x, y] = host.view().worldToScreen(p); return [c, box.x + x, box.y + y]; };
    const click = p => { const [c, x, y] = at(p); mouse(c, "pointermove", x, y); mouse(c, "pointerdown", x, y, {buttons: 1}); mouse(c, "pointerup", x, y); };
    const settled = async () => { for (let last = "", same = 0, n = 0; same < 4 && n < 120; n++) { await wait(15); const now = document.querySelectorAll("*").length + status.textContent + host.revision(); same = now === last && !document.querySelector("[aria-busy=true]") && !/^(Loading|Checking|Repouring)/.test(status.textContent) ? same + 1 : 0; last = now; }
      for (let bar, end = performance.now() + 12000; bar = [...document.querySelectorAll("dialog[open] [role=progressbar]")].find(shown);) { if (performance.now() > end) throw Error(nameOf(bar.closest("dialog").querySelector("h1,h2,h3")) + " still shows progress"); await wait(15); } };
    const field = s => [...s.querySelectorAll("input:not([type=hidden]):not([type=radio]):not([type=file]):not([type=color]),textarea")].find(c => shown(c) && !c.disabled && !c.readOnly && !/filter|search|find/i.test(c.type + nameOf(c) + c.placeholder));
    const change = (c, text) => {
      if (c.type === "checkbox") return c.click();
      c.focus(); c.value = text || (c.type === "number" || /^[\d.]+$/.test(c.value) ? String((parseFloat(c.value) || 1) + .01) : "Z9");
      for (const type of ["input", "change"]) c.dispatchEvent(new Event(type, {bubbles: true}));
    };
    const panels = () => [...document.querySelectorAll("[data-dock-panel]")].filter(shown).map(p => p.dataset.dockPanel), home = panels();
    // What another window's edit brings: a label on another sheet, and copper of the board that is out of date.
    const edited = p => {
      p.documents.find(d => d.id === "sheet2").items.push({id: Waffle.id(), kind: "netlabel", x: 50.8, y: 50.8, text: "ELSEWHERE"});
      p.documents.find(d => d.id === "pcb").pcbDrawing.pourSignatures.y1 += "0";
      return p;
    };
    const renew = async written => {
      // (As project-window-client.js shows a snapshot.)
      const old = host.project(), view = {...host.captureViewState(), selection: host.selection(), netHighlight: host.highlight()};
      const next = written ? {...written, id: old.id} : edited(structuredClone(old));
      await host.replaceProject(next, {force: true, dirty: false, workspaceMirror: true, document: host.currentId()});
      host.applyViewState(view);
      for (const doc of old.documents) doc.items = [];
      old.library = [];
      freeze(old); await settled();
    };
    const wrote = before => WaffleProposal.diff(before, host.project()).filter(o => o.document !== "sheet2" && !/^revision(Store|Assets)$/.test(o.path?.[0])).map(o => [o.op, o.target, o.document || o.id || "", (o.path || []).join(".")].join(" ").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "#")).sort();
    // Choosing the last row of a surface's list, for what it shows of that row.
    const ROW = "last row", chooseRow = async surface => {
      const row = [...surface?.querySelectorAll("[role=option],[role=treeitem]") || []].filter(shown).at(-1), box = row?.getBoundingClientRect();
      if (row) for (const type of ["pointerdown", "pointerup", "click"]) mouse(row, type, box.x + box.width / 2, box.y + box.height / 2);
      await settled(); return !!row;
    };
    // A step on the way to a surface: a button of the last one, a choice of one of its lists, or an item of the open menu.
    const step = async (name, surface) => {
      if (name === ROW) { await chooseRow(surface); return; }
      const list = [...surface?.querySelectorAll("select") || []].find(s => [...s.options].some(o => o.text === name));
      if (list) { list.value = [...list.options].find(o => o.text === name).value; for (const type of ["input", "change"]) list.dispatchEvent(new Event(type, {bubbles: true})); }
      else (menu().find(b => nameOf(b) === name) || buttons(surface || document.body).find(b => nameOf(b) === name))?.click();
      await settled();
      return list && name;
    };
    // The ways on from a surface: its commands, choices and menu items that end in "…", and those that choosing a row adds.
    const ways = async surface => {
      const out = [...leadsOn(buttons(surface)), ...[...surface.querySelectorAll("select")].filter(shown).flatMap(s => [...s.options].map(o => o.text).filter(t => t.endsWith("…")))].map(n => [n]);
      for (const b of buttons(surface).filter(b => b.getAttribute("aria-haspopup") === "menu")) { b.click(); await settled(); out.push(...leadsOn(menu()).map(n => [nameOf(b), n])); globalThis.WaffleContextMenu?.close?.(); }
      return out;
    };
    const leads = async surface => {
      const own = await ways(surface), known = new Set(own.map(String));
      return [...own, ...await chooseRow(surface) && surface.isConnected ? (await ways(surface)).filter(w => !known.has(String(w))).map(w => [ROW, ...w]) : []];
    };
    // What a command does whose every wait for code meets a refresh: [the project it is on, how it is asked, whether it is done].
    const until = async (what, done) => { for (let n = 0; !done(); n++) { if (n > 300) throw Error("no " + what + ": " + status.textContent); await wait(20); } };
    const pressed = (what, text) => until(what, () => { const b = [...document.querySelectorAll("button,[role=menuitem]")].find(b => shown(b) && nameOf(b) === text); b?.click(); return b; });
    const source = "|RECORD=Rule|RULEKIND=Clearance|NAME=Wide|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|NETSCOPE=DifferentNets|GAP=10mil";
    const board = () => host.project().documents.find(d => d.id === "pcb"), sheet = () => host.project().documents.find(d => d.id === "schematic");
    const LOADS = {
      "a component class is renamed": ["pcb", p => {
        const d = p.documents.find(d => d.id === "pcb"), set = WaffleRules.create(); WaffleComponentClasses.set(d, "Power", ["R1"]);
        set.list.push({...set.list.find(r => r.type === "clearance"), id: "class-rule", name: "Class", priority: 2, scope: WaffleDesignQueryRecord.selector("componentclass", "Power")}); WaffleRules.store(d, p, set);
      }, async () => {
        host.act("component-classes"); await until("class", () => [...document.querySelectorAll("[role=option]")].some(r => shown(r) && /Power/.test(r.textContent)));
        const row = [...document.querySelectorAll("[role=option]")].find(r => shown(r) && /Power/.test(r.textContent)), box = row.getBoundingClientRect(); for (const type of ["pointerdown", "pointerup", "click"]) mouse(row, type, box.x + 5, box.y + 5);
        await pressed("rename", "Rename…"); const input = document.activeElement; input.value = "Supply"; input.dispatchEvent(new Event("input", {bubbles: true})); return () => input.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}));
      }, () => !!board().componentClasses?.Supply && JSON.stringify(host.project().rules).includes("Supply")],
      "a frame becomes a sheet": ["schematic", p => { p.documents.find(d => d.id === "schematic").items.push(WaffleSchObjects.make("frame", [15, 15], {id: "frame", w: 20, h: 20, text: "Filter"})); WaffleProjectRules.setNetScope(p, "hierarchical"); }, async () => {
        const f = sheet().items.find(i => i.role === "frame"), [c, x, y] = at([f.x + 2, f.y + .35]); host.select([f.id], f.id); mouse(c, "contextmenu", x, y, {button: 2});
        return () => pressed("item", "Convert frame to sheet");
      }, () => sheet().items.some(i => i.kind === "sheetsymbol")],
      "a board takes its imported rules": ["pcb", p => { p.documents.find(d => d.id === "pcb").sourceRules = [source]; }, async () => {
        WafflePrefs.set("pcb.importRules", "ask"); await WaffleImportRules.offer(host); if (!WaffleMessages.isOpen()) host.act("messages"); WafflePrefs.reset(["pcb.importRules"]); return async () => { await pressed("menu", "More message actions"); await pressed("action", "Use the board's rules"); };
      }, () => WaffleImportRules.pending(host.project()).length === 0]
    };
    globalThis.refreshTest = {
      loads: Object.keys(LOADS),
      async load(name) {
        const [kind, prepare, ask, done] = LOADS[name], real = globalThis.WaffleLazy;
        await real.need(["WaffleImportRules", "WaffleMessages", "WafflePrefs", "WaffleRules", "WaffleComponentClassesUI", "WaffleDesignQuery"]);
        const project = Waffle.project("Main", structuredClone(DEFS)), copy = structuredClone(ITEMS);
        for (const doc of project.documents) if (copy[doc.kind]) { doc.id = doc.kind; doc.items = copy[doc.kind]; if (doc.kind === "pcb") doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; }
        prepare(project); await host.openProject(project); await host.selectDocument(kind); await settled();
        const go = await ask(); await settled();
        // (The code is here already, but for the command: each asks for it and has it after a refresh.)
        const Q = globalThis.WaffleDesignQuery; let met = 0, busy = false; errors.length = 0;
        globalThis.WaffleDesignQuery = undefined;
        globalThis.WaffleLazy = {...real, need: async (...a) => {
          if (!busy) { busy = true; globalThis.WaffleDesignQuery = Q; met++; const old = host.project(); await host.replaceProject(structuredClone(old), {force: true, dirty: false, workspaceMirror: true, document: host.currentId()}); for (const doc of old.documents) doc.items = []; freeze(old); busy = false; }
          return real.need(...a);
        }};
        try { await go(); await until("result", done); return {met, errors: errors.splice(0)}; }
        catch (e) { return {met, failed: e.message}; }
        finally { globalThis.WaffleLazy = real; globalThis.WaffleDesignQuery = Q; }
      },
      // The items of the menu of an object on the canvas.
      async menuOf(id, kind) { await this.run(["menu:" + id], kind); return leadsOn(menu()); },
      async run([action, ...path], kind, {press, refresh, edit, find, elsewhere, exports, changed, picking} = {}) {
        globalThis.WaffleContextMenu?.close?.();
        for (const p of panels().filter(id => !home.includes(id))) document.querySelector(`[data-dock-close="${p}"]`)?.click();
        for (const d of [...document.querySelectorAll("dialog[open]")].reverse()) d.close();
        for (const s of document.querySelectorAll("[data-tool-surface]")) globalThis.WaffleToolSurface?.close?.(s.dataset.toolSurface);
        const project = Waffle.project("Main", structuredClone(DEFS)), copy = structuredClone(ITEMS);
        for (const doc of project.documents) if (copy[doc.kind]) { doc.id = doc.kind; doc.items = copy[doc.kind]; doc.grid = doc.kind === "pcb" ? .5 : 1.27; if (doc.kind === "pcb") { doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; doc.rooms = [{id: "room", name: "Room", points: [[2, 2], [50, 2], [50, 28], [2, 28]]}]; } }
        project.documents.push({...structuredClone(project.documents.find(d => d.kind === "schematic")), id: "sheet2", name: "Sheet 2", items: [{id: "far", kind: "netlabel", x: 38.1, y: 25.4, text: "FAR"}]});
        { const board = project.documents.find(d => d.id === "pcb"); WafflePolygonPour.apply(board, new Map(project.library.map(d => [d.id, d])), {project}); }
        if (elsewhere) edited(project);
        project.revision = {letter: "A", status: "draft", date: "2026-12-20"};
        await host.openProject(project); await host.selectDocument(kind);
        host.select(ITEMS[kind].map(i => i.id), ITEMS[kind][0].id);
        if (/paste|stamp/.test(action)) host.act("copy");
        await wait(20); errors.length = 0; status.textContent = "";
        const was = new Set(surfaces());
        const front = () => surfaces().filter(s => !was.has(s)).at(-1);
        if (action.startsWith("menu:")) {
          const item = host.doc().items.find(i => "menu:" + i.id === action), [c, x, y] = at(item.points ? item.points[0].map((v, k) => (v + item.points[1][k]) / 2) : [item.x, item.y]);
          host.select([item.id], item.id); mouse(c, "contextmenu", x, y, {button: 2});
        } else try { await Promise.race([Promise.resolve(host.act(action)), wait(1500)]); } catch (e) { return {refused: String(e.message)}; }
        await settled();
        let chosen; for (const name of path) chosen = await step(name, front());
        // A command that waits for points.
        const picks = !front() && host.tool() === "pick-point";
        for (const p of POINTS[kind]) if (!front() && /^(pick-point|sch-place)$/.test(host.tool())) {
          if (picking) { await renew(); return {picked: status.textContent}; }
          click(p); await settled();
        }
        const surface = front();
        if (!surface) return {none: true, picks};
        const id = surface.dataset.toolSurface, live = () => id ? document.querySelector(`[data-tool-surface="${id}"]`) : surface.isConnected && shown(surface) ? surface : null;
        const input = field(surface);
        if (edit && input) { change(input, TEXT[action]); await settled(); }
        const typed = input && (input.type === "checkbox" ? input.checked : input.value), names = buttons(live() || surface).map(nameOf), foot = buttons(live() || surface).filter(b => b.closest(FOOT)).map(nameOf);
        if (!live()) return {names: [], closed: "field"};
        if (refresh) {
          await renew(changed && written);
          if (!live()) return {names, closed: "refresh", said: status.textContent};
        }
        // find: the first of these buttons that edits the design.
        if (find) {
          for (const name of find) {
            const steps = host.undoSteps().history.length;
            buttons(live() || document.createElement("p")).find(b => nameOf(b) === name)?.click(); await settled();
            if (host.undoSteps().history.length > steps) return {found: name};
          }
          return {};
        }
        const before = structuredClone(host.project()), result = {names, foot, picks, chosen, field: input && nameOf(input), typed, title: nameOf(surface.querySelector("h1,h2,h3") || surface)};
        if (input && refresh && edit) { const now = input.isConnected ? input : field(live()); result.kept = !!now && (now.type === "checkbox" ? now.checked : now.value) === typed; }
        if (press) {
          const b = buttons(live()).find(b => nameOf(b) === press);
          if (!b) return {...result, missing: true, now: buttons(live()).map(nameOf)};
          errors.length = files.length = 0; status.textContent = ""; b.click(); await settled();
          // (An export of an older design is made again, and says so: the second press writes it.)
          for (let n = 0; exports && !files.length && n < 160; n++) { await wait(50); if (n % 40 === 20) buttons(live() || document.createElement("p")).find(b => nameOf(b) === press)?.click(); }
          result.files = files.slice();
          // (Copper that a press made stale is stored by the refill it starts.)
          for (let n = 0; globalThis.WaffleFollow?.pending("refill", host.doc()) && n < 200; n++) await wait(15);
          result.wrote = wrote(before);
          written = structuredClone(host.project()); result.open = !!live(); result.said = [status, ...live()?.querySelectorAll(".ui-dialog-status,.ui-status-text") || []].map(n => n.textContent).filter(Boolean).join(" | ");
        }
        result.errors = errors.splice(0);
        if (!press && !refresh) result.leads = await leads(live() || surface);
        return result;
      }
    };
  }, [DEFS, ITEMS, POINTS, TEXT]);
  return page;
}

module.exports = async function dialogRefresh(browser, ...given) {
  const kinds = given.length ? given : Object.keys(ITEMS);
  for (const kind of kinds) assert.ok(ITEMS[kind], "a kind is one of: " + Object.keys(ITEMS).join(", "));
  const only = process.env.ONLY, say = (...a) => { if (only !== undefined) console.log(...a); };
  const faults = [], counts = {surfaces: 0, edits: 0, exports: 0, picks: 0}, walked = new Set(), first = await open(browser);
  const actions = [...new Set([...await first.evaluate(() => WaffleKeymap.commands().map(c => c.action || c.id)), ...registered()])].filter(a => !LEAVES.test(a) && a.includes(only || ""));
  const jobs = kinds.flatMap(kind => actions.map(action => [[action], kind, true]));
  for (const kind of kinds) for (const {id} of ITEMS[kind]) for (const name of await first.evaluate(a => refreshTest.menuOf(...a), [id, kind])) if (("menu:" + id + " " + name).includes(only || "")) jobs.push([["menu:" + id, name], kind]);
  if (kinds.includes("pcb")) for (const name of await first.evaluate(() => refreshTest.loads)) if (name.includes(only || "")) {
    const got = await first.evaluate(name => refreshTest.load(name), name); say(name, JSON.stringify(got));
    if (!got.met || got.failed || got.errors.length) faults.push(name + " after a refresh while it loads: " + JSON.stringify(got));
  }
  await Promise.all(Array.from({length: Math.min(PAGES, jobs.length)}, (_, i) => walk(browser, i ? open(browser) : first, jobs, {faults, counts, walked, say})));
  console.log(JSON.stringify(counts));
  assert.deepEqual(faults, []);
  const least = at => kinds.reduce((sum, kind) => sum + LEAST[kind][at], 0);
  if (!only) assert.ok(counts.surfaces > least(0) && counts.edits > least(1), "the walk reached too few dialogs");
};

// One page, taking the next command until none is left.
async function walk(browser, opening, jobs, {faults, counts, walked, say}) {
  let page = await opening;
  const run = async (action, kind, o) => {
    let timer;
    try { return await Promise.race([page.evaluate(a => refreshTest.run(...a), [action, kind, o]), new Promise((_, no) => { timer = setTimeout(() => no(Error("no answer in 20 s")), 20000); })]); }
    catch (e) { say("  !", action, kind, JSON.stringify(o), e.message.split("\n")[0]); await page.close().catch(() => {}); page = await open(browser); return null; }
    finally { clearTimeout(timer); }
  };
  try {
    for (let job; (job = jobs.shift());) {
      const [action, kind, own] = job;
      const first = await run(action, kind, {edit: true}), what = action.join(" › ") + " on a " + kind;
      if (first?.picks) {
        const got = await run(action, kind, {picking: true}), told = /was cancelled/.test(got?.picked);
        counts.picks++;
        if (!told) faults.push(what + ": the refresh ended the pick without a word: " + got?.picked);
        say(told ? "  ok" : "  FAULT", what, "pick:", got?.picked);
      }
      if (!first || first.none || first.refused || !first.names) continue;
      // (Several commands open the same dialog.)
      const same = [kind, first.title, first.names, first.chosen].join();
      if (walked.has(same)) continue;
      walked.add(same);
      counts.surfaces++;
      // (What a dialog leads to is the same from a sheet as from a board.)
      if (own) for (const lead of first.leads || []) if (!walked.has(first.title + lead)) { walked.add(first.title + lead); jobs.push([[...action, ...lead], kind]); }
      const still = await run(action, kind, {edit: true, refresh: true});
      if (still?.closed && !first.closed) { faults.push(what + ": the refresh closed it: " + still.said); say("CLOSED", what, still.said); continue; }
      if (still && still.kept === false) { faults.push(what + ": the refresh dropped what was typed in " + still.field); say("TYPED", what, still.field); }
      say(what, "·", first.title, "·", first.names.join(", ").slice(0, 300));
      // The buttons of the foot, or those of the body where none of the foot edits.
      const pressed = async press => {
        for (const edit of [true, false]) {
          const control = await run(action, kind, {edit, press});
          if (!control?.wrote?.length) continue;
          counts.edits++;
          const got = await run(action, kind, {edit, press, refresh: true}), label = what + ", " + press + (edit ? " (changed)" : "");
          const fault = !got?.wrote && !got?.missing ? "no answer after the refresh: " + JSON.stringify(got) : got.missing ? "the button is gone or off after the refresh; there are " + got.now : got.errors.length ? got.errors[0] + " (" + got.said + ")" :
            String(got.wrote) !== String(control.wrote) ? "wrote [" + got.wrote + "] instead of [" + control.wrote.slice(0, 6) + "], and said: " + got.said : "";
          if (fault) faults.push(label + ": " + fault);
          say(fault ? "  FAULT" : "  ok", label, fault.slice(0, 400));
          if (WHOLE[action.join()] === press) {
            await run(action, kind, {edit, press});
            const over = await run(action, kind, {edit, press, refresh: true, changed: true}), refused = over && !over.wrote.length && /changed/.test(over.said);
            if (!refused) faults.push(label + ": did not refuse to write over another window's change, and said: " + over?.said);
            say(refused ? "  ok" : "  FAULT", label, "refused:", over?.said);
          }
          return true;
        }
        return false;
      };
      const pressable = names => [...new Set(names)].filter(n => !/^(Cancel|Close|Done|Print|Export|Open|Save as)/.test(n)), inFoot = pressable(first.foot);
      let edited = false;
      for (const press of inFoot) edited = await pressed(press) || edited;
      for (const press of first.foot.filter(n => /^Export/.test(n))) {
        const control = await run(action, kind, {press, elsewhere: true, exports: true});
        // (Messages exports the results of the last check, not the design.)
        if (!control?.files?.length || /messages\.pdf/.test(control.files)) continue;
        counts.exports++;
        const got = await run(action, kind, {press, refresh: true, exports: true}), same = String(got?.files) === String(control.files);
        if (!same) faults.push(what + ", " + press + ": exported [" + got?.files + "] instead of [" + control.files + "], and said: " + got?.said);
        say(same ? "  ok" : "  FAULT", what, press, String(got?.files), String(control.files), got?.said);
      }
      const found = !edited && (await run(action, kind, {find: pressable(first.names).filter(n => !inFoot.includes(n)).slice(0, 30)}))?.found;
      if (found) await pressed(found);
      if (TEXT[action.join()] && !edited && !found) faults.push(what + ": with the text it needs, nothing in it edits the design");
    }
  } finally { await page.close(); }
}

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({channel: "chrome"});
  try { await module.exports(browser, ...process.argv.slice(2)); } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
