"use strict";
// What every command does to what is live (editor.js liveTools, held, mayStart, waitForAction), asked of the key map's own
// list, by command call:
//   1. a held move, Move Object, a paste and a route stay in the hand unless the command edits, starts a tool or a mode,
//      opens a dialog, undoes or cancels; one with a document setting (the grid) leaves them too;
//   2. in the 3D view no tool, mode or placement starts;
//   3. on a released board nothing changes, nothing that edits starts or asks for a point, and the refusal is the last
//      thing said and opens no dialog;
//   4. at most one mode is ever live.
// Then with real keys and presses: a grid step in a turned move, a grid chosen in the dialog with the button down,
// everything selected during a move, Escape and other tools while a command loads, a save among them, the 3D view, and a
// released board and drawing.
// Run: node tests/editor/browser-live-commands.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the checks whose name contains it.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {showPanel} = require("../support/window-panels.cjs");
const {becomeMirror} = require("./browser-mirror-window-tools.js");

const PADS = [["1", -1], ["2", 1.5]].map(([number, x]) => ({number, name:number, x, y:0, w:.8, h:1, shape:"rect", layer:"Top"}));
const DEF = {id:"d1", name:"R", category:"R", prefix:"R", value:"1k", footprint:{pads:PADS, shapes:[]},
  symbol:{pins:PADS.map((p, k) => ({number:p.number, name:p.number, x:k * 10.16 - 5.08, y:0})), shapes:[{kind:"path", points:[[-2.54, 0], [2.54, 0]]}]}};
const part = (id, x, y, more) => ({id, kind:"part", def:"d1", ref:id.toUpperCase(), value:"1k", x, y, angle:0, ...more});
const on = {layer:"Top", pinNets:{1:"A", 2:"B"}};
const ITEMS = {
  pcb:[part("r1", 10, 10, on), part("r2", 30.2, 20.1, on), {id:"t", kind:"track", layer:"Top", width:.2, net:"A", points:[[40, 30], [50, 30]]},
    {id:"v", kind:"via", x:45.2, y:24, diameter:1, drill:.5, layer:"Multi", net:"A"}, {id:"p", kind:"polygon", layer:"Top", net:"GND", points:[[30, 2], [40, 2], [40, 12], [30, 12]], closed:true, clearance:.2}],
  schematic:[part("r1", 10, 10), part("r2", 30, 20), {id:"w", kind:"wire", points:[[40, 30], [50, 30]]}]
};
// These leave the project or the page.
const LEAVES = /^(?:new|open|save|close|import|export|print|fab|exit|next-project|prev-project|reopen|add-existing|reload|reveal|start-page|tutorial|share)(?:-|$)/;
// Commands with no `edits` that end what is live all the same, and why. The list may only shrink.
const ENDS = new Set([
  "undo", "redo", "escape", "escape-done", "escape-cancel", "select", "deselect", // they take back or end it
  "paste", "place-at-pointer", "library", "rubber-stamp", "move-object", "route", "start-wire", "route-suggest-accept", "route-suggest-word", // they start a tool, perhaps the one in hand anew
  "view-3d", "split-toggle", "split-right", "split-down", "doc-next", "doc-prev", "doc-tab-1", "doc-tab-2", "doc-tab-3", // another view or document
  "compile", "eco", "eco-reverse", "output-jobs", "drc", "erc", "annotate", "board-channel-overrides", "board-cutouts", // they read the finished design
  "layer-next", "layer-prev" // (a route ends on a layer without copper)
]);
// These build their files from the board or check it, so they put a move back. What is laid or pasted is not in it yet, and stays.
const READS = ["gerber-viewer", "gerber-overlay", "gerber-diff", "drc-check-net"], PUT_BACK = {move:READS, object:READS};
// Commands that ask for a point and change nothing: a released design takes them.
const PICKS = ["select-inside", "select-outside", "select-touching", "select-connection", "select-physical", "select-net", "route-corridor"];
// Modes that only look at the design: a released one takes them too.
const LOOKS = ["lasso", "region snip"];

// In the page: the commands of one editor, a fresh design, each state, and what is live.
const PAGE = async ({DEF, ITEMS, leaves}) => {
  const H = WaffleNavHost, wait = ms => new Promise(done => setTimeout(done, ms)), modes = new Set(), add = H.addLiveTool, LEAVES = new RegExp(leaves);
  const until = async (test, what) => { for (let k = 0; k < 150; k++) { if (test()) return; await wait(10); } throw Error("not " + what + ": " + document.querySelector("#status").textContent); };
  H.addLiveTool = t => { if (t.mode) modes.add(t); return add.call(H, t); };
  const fire = (type, p) => { const c = H.canvas(), b = c.getBoundingClientRect(), s = H.view().worldToScreen(p); c.dispatchEvent(new PointerEvent(type, {bubbles:true, cancelable:true, clientX:b.left + s[0], clientY:b.top + s[1], pointerId:1, pointerType:"mouse", button:0, buttons:type === "pointerdown" ? 1 : 0})); };
  const click = p => { fire("pointermove", p); fire("pointerdown", p); fire("pointerup", p); };
  const T = globalThis.T = {
    wait, until, click, fire, modes:() => [...modes].filter(m => m.live()).map(m => m.name), status:() => document.querySelector("#status").textContent,
    design:() => JSON.stringify([H.project().documents, H.project().rules, H.project().library]),
    async commands(kind) {
      const other = kind === "pcb" ? "schematic" : "pcb";
      const rows = [...new Map(WaffleKeymap.commands().filter(c => !c.run && !c.focus && !LEAVES.test(c.action) && !new RegExp("^" + other + "\\b").test(c.when || "")).map(c => [c.action, c])).values()];
      for (const n of new Set(rows.flatMap(c => WaffleLazy.forAction(c.action, kind) || []))) await WaffleLazy.need(n).catch(() => {});
      return rows;
    },
    async setup(kind, {ids = [], released = false} = {}) {
      for (const d of document.querySelectorAll("dialog[open]")) d.close();
      for (const m of modes) while (m.live()) m.cancel();
      const p = Waffle.project("Live", [DEF]), d = p.documents.find(d => d.kind === kind);
      d.grid = .5; d.items = JSON.parse(JSON.stringify(ITEMS[kind]));
      if (kind === "pcb") { d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; d.rooms = [{id:"room", name:"Room", points:[[5, 5], [34, 5], [34, 24], [5, 24]]}]; }
      if (released) p.revision = {id:"rA", letter:"A", status:"released", date:"2026-01-01"};
      await H.replaceProject(p, {force:true, copy:true}); H.selectDocument(d.id); H.act("split-close"); H.selectDocument(d.id); H.act("view-2d"); H.setTool("select");
      H.view().restoreCamera({...H.view().camera(), cx:30, cy:20, scale:14}); H.canvas().focus();
      await until(() => { if (String(H.selection()) !== String(ids)) H.select(ids, ids[0] || null); return String(H.selection()) === String(ids) && H.doc().id === d.id; }, "selected");
      await new Promise(requestAnimationFrame); // the view takes a canvas size changed by the document's own bars in the next frame
    },
    START:{
      async move() { await T.setup(H.doc().kind, {ids:["r1"]}); H.act("move-selection"); await until(() => H.tool() === "pick-point", "picking"); click([10, 10]); await until(() => H.drag(), "held"); fire("pointermove", [14, 14]); },
      async object() { await T.setup(H.doc().kind); H.act("move-object"); await until(() => { if (!H.liveTool()) click([10, 10]); return H.liveTool(); }, "held"); fire("pointermove", [14, 14]); },
      async paste() { await T.setup(H.doc().kind, {ids:["r1"]}); H.act("duplicate"); await until(() => H.liveTool(), "held"); fire("pointermove", [14, 14]); },
      async route() {
        await T.setup(H.doc().kind); H.act("route"); const [a, b] = H.doc().kind === "pcb" ? [[40, 30], [44, 34]] : [[20, 30], [25, 30]];
        await until(() => { if (!H.liveTool()) click(a); return H.liveTool(); }, "routing"); click(b); fire("pointermove", [48, 36]); }
    },
    // The live operation, its tool and its drag.
    live:() => JSON.stringify([H.liveTool()?.name || "", H.tool(), H.drag()?.kind || "", !!H.drag()?.before]),
    dialog:() => !!document.querySelector("dialog[open]")
  };
};

module.exports = async function liveCommands(browser) {
  const errors = [], failures = [];
  let page, checks = 0, stale = [];
  // A page of its own for each group of checks: commands also change what is shown (layers, panes, panels).
  const fresh = async first => {
    await page?.close();
    page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"});
    // (The Gerber views build from the board shown, which is replaced here under them.)
    // (Code that a check holds back "did not load".)
    stale = []; page.on("pageerror", e => { if (!first || !/ did not load/.test(e.stack)) (/StaleGeometryError/.test(e.stack) ? stale : errors).push(e.stack); });
    page.on("dialog", d => d.dismiss().catch(() => {})); page.on("popup", p => p.close().catch(() => {}));
    page.setDefaultTimeout(8000);
    if (first) await page.addInitScript(first);
    await page.addInitScript(() => globalThis.origin !== "null" && localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "routing.suggest":false, "pcb.livePours":"manual", "general.efficiency":"always"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(PAGE, {DEF, ITEMS, leaves:LEAVES.source});
  };
  const only = process.env.ONLY;
  const check = async (name, run, own) => {
    if (only && !name.includes(only)) return;
    checks++; if (own || !page) await fresh();
    try { await run(); } catch (e) { failures.push(name + ": " + e.message); }
  };
  const table = (name, run) => check(name, run, true);
  const inPage = (run, arg) => page.evaluate(run, arg), wait = ms => page.waitForTimeout(ms), status = () => inPage(() => T.status());
  const at = p => inPage(p => { const c = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(p); return [c.left + s[0], c.top + s[1]]; }, p);
  const move = async p => { await page.mouse.move(...await at(p), {steps:3}); await wait(20); }, key = async (k, ms = 80) => { await page.keyboard.press(k); await wait(ms); };
  // The command from its own keys, or from the menu when it has none here.
  const byKeys = async (command, ms) => {
    const keys = await inPage(a => WaffleKeymap.hintKey(a, WaffleNavHost.doc().kind), command);
    if (keys) for (const k of keys.split(" ")) await key(k.replace("Mod+", "ControlOrMeta+").replace("Ctrl+", "Control+").replace("Left", "ArrowLeft"), ms); else await inPage(a => { WaffleNavHost.executeKey(a); }, command);
    return keys;
  };
  const item = id => inPage(id => { const i = WaffleNavHost.doc().items.find(i => i.id === id); return i && [i.x, i.y, i.angle]; }, id);
  const act = async (a, ms = 60) => { await inPage(a => { WaffleNavHost.act(a); }, a); await wait(ms); };

  // ------------------------------------------------------------ 1. what stays in the hand
  for (const kind of ["pcb", "schematic"]) for (const state of ["move", "object", "paste", "route"]) await table(kind + ": what ends a live " + state, async () => {
    await inPage(kind => T.setup(kind), kind);
    const {ran, bad} = await inPage(async ({state, ends}) => {
      const H = WaffleNavHost, kind = H.doc().kind, rows = await T.commands(kind), bad = [];
      let was = null, ran = 0;
      for (const c of rows) {
        if (c.edits && c.edits !== "setting" || ends.includes(c.action)) continue; // (edits: browser-command-edits.cjs)
        if (!was) { await T.START[state](); was = T.live(); }
        const tool = H.tool();
        H.info("-"); H.executeKey(c.action, c.param); await T.wait(8); ran++;
        const now = T.live(), modes = T.modes(), dialog = T.dialog();
        if (modes.length > 1) bad.push(c.action + ": live modes " + modes);
        if (now !== was && (c.edits || !modes.length && !dialog && H.tool() === tool || H.liveTool() && H.liveTool().name !== JSON.parse(was)[0])) bad.push(c.action + ": " + was + " -> " + now + " " + T.status());
        if (now !== was || dialog || modes.length || H.doc().kind !== kind) was = null;
      }
      return {ran, bad};
    }, {state, ends:[...ENDS, ...PUT_BACK[state] || []]});
    assert.ok(ran > 60, "control: " + ran + " commands ran"); assert.deepEqual(bad, []);
  });

  // ------------------------------------------------------------ 2 and 3. where nothing starts
  await table("3D: no tool, mode or placement starts", async () => {
    const {ran, bad} = await inPage(async () => {
      const H = WaffleNavHost, bad = [], rows = await T.setup("pcb") || await T.commands("pcb"), ready = () => H.in3D() && H.tool() === "select" && !H.liveTool() && !T.modes().length && !T.dialog() && H.selection().length === 2 && H.doc().kind === "pcb";
      let ran = 0;
      for (const c of rows) {
        if (!ready()) { await T.setup("pcb", {ids:["r1", "t"]}); H.act("view-3d"); await T.until(() => H.in3D(), "in 3D"); }
        H.info("-"); H.executeKey(c.action, c.param); await T.wait(8); ran++;
        if (H.in3D() && (H.tool() !== "select" || T.modes().length || H.liveTool())) bad.push(c.action + ": " + T.live() + " " + T.modes() + " " + T.status());
      }
      await T.setup("pcb");
      return {ran, bad};
    });
    assert.ok(ran > 200, "control: " + ran + " commands ran"); assert.deepEqual(bad, []);
  });
  for (const kind of ["pcb", "schematic"]) for (const some of [true, false]) await table(kind + ": a released board refuses, and says so last" + (some ? "" : ", with nothing selected"), async () => {
    const {refused, bad} = await inPage(async ({kind, some, picks, looks}) => {
      const H = WaffleNavHost, bad = [], rest = [], refused = [], opened = new Set(), ids = !some ? [] : kind === "pcb" ? ["r1", "r2", "t", "v", "p"] : ["r1", "r2", "w"];
      await T.setup(kind); const rows = (await T.commands(kind)).filter(c => !/^(?:undo|redo)$/.test(c.action));
      const each = async (rows, released, seen) => {
        let was = null;
        for (const c of rows) {
          if (!was) { await T.setup(kind, {ids, released}); was = T.design(); }
          H.info("-"); H.executeKey(c.action, c.param); await T.wait(8);
          const changed = T.design() !== was, begun = [H.liveTool()?.name, ...T.modes()].find(m => m && !looks.includes(m));
          seen(c, changed, begun);
          if (changed || begun || T.modes().length || T.dialog() || H.tool() !== "select" || String(H.selection()) !== String(ids) || H.doc().kind !== kind || H.in3D()) was = null;
        }
      };
      let before = rows[0];
      await each(rows, true, (c, changed, begun) => {
        const tool = H.tool(), text = T.status();
        if (changed) bad.push(c.action + " changed the design");
        if (begun || !/^(?:select|pan|measure)$/.test(tool) && c.action !== "measure-primitives" && !(tool === "pick-point" && picks.includes(c.action))) bad.push(c.action + " began: " + tool + " " + begun + " " + text);
        if (/read-only/.test(text)) { refused.push(c.action); if (T.dialog()) opened.add(before).add(c); } else rest.push(c);
        before = c;
      });
      // What was not refused does not edit a draft either.
      const edits = [], ask = async (c, released) => { await T.setup(kind, {ids, released}); await T.wait(150); const was = T.design(); H.info("-"); H.executeKey(c.action, c.param); await T.wait(8); return T.design() !== was; };
      await each(rest, false, (c, changed) => { if (changed) edits.push(c); });
      // (Those are asked again, each at rest: a check or a pour still running reports, or lands, after the next command.)
      // (The answer may come after work, as Release… fills the copper first. It is the last thing said.)
      for (const c of edits) {
        if (!await ask(c, false)) continue;
        await ask(c, true); await T.until(() => /read-only/.test(T.status()), "refused").catch(() => {}); await T.wait(150);
        if (!/read-only/.test(T.status())) bad.push(c.action + " changes a draft, and on a released one says: " + T.status());
      }
      // (So are those that found a dialog open: it may be the one of a command before them.)
      for (const c of opened) { await ask(c, true); await T.wait(300); if (T.dialog() && refused.includes(c.action) && c.action !== "revision-release") bad.push(c.action + " was refused and opened a dialog"); }
      await T.setup(kind);
      return {refused, bad};
    }, {kind, some, picks:PICKS, looks:LOOKS});
    assert.ok(refused.length > (some ? 40 : 20), "control: refused: " + refused); assert.deepEqual(bad, []);
  });

  for (const released of [false, true]) await check((released ? "a released board" : "a draft") + ": Release… closed while it fills the copper leaves the status line as it was", async () => {
    const [design, said] = await inPage(async released => {
      await T.setup("pcb", {released}); await WaffleLazy.need(["WafflePolygonPour", "WaffleOutputJobs", "WaffleReleaseUI"]);
      const H = WaffleNavHost, was = T.design(), wait = H.afterWorkspaceGesture; let filling = false;
      H.info("-");
      // (The fill asks this as it begins.)
      H.afterWorkspaceGesture = fn => { if (T.dialog()) { filling = true; for (const d of document.querySelectorAll("dialog[open]")) d.close(); } return wait.call(H, fn); };
      try { H.executeKey("output-jobs"); await T.until(() => filling, "filling"); await T.wait(300); } finally { H.afterWorkspaceGesture = wait; }
      return [T.design() === was, T.status()];
    }, released);
    assert.deepEqual([design, said], [true, "-"]);
  });

  // ------------------------------------------------------------ with real keys and presses
  const PAIRS = ["lasso-select", "pin-swap", "gate-swap", "comment-mode"];
  await table("starting a mode ends the one before it", async () => {
    await inPage(() => T.commands("pcb"));
    for (const a of PAIRS) for (const b of PAIRS) if (a !== b && !(a.endsWith("swap") && b.endsWith("swap"))) {
      await inPage(() => T.setup("pcb")); await act(a, 20); const first = await inPage(() => T.modes()); await act(b, 20); const second = await inPage(() => T.modes());
      assert.equal(first.length, 1, "control: " + a); assert.equal(second.length, 1, a + ", then " + b); assert.notDeepEqual(first, second);
    }
    await inPage(() => T.setup("pcb"));
    await act("pin-swap"); await act("route"); assert.deepEqual(await inPage(() => T.modes()), [], "a tool ends the swap, whose clicks it would lose");
  });
  await check("Lasso keeps the selection it starts with, and ends a move", async () => {
    await inPage(() => T.START.move()); await act("lasso-select");
    assert.deepEqual(await inPage(() => [T.modes(), WaffleNavHost.selection(), !!WaffleNavHost.drag()]), [["lasso"], ["r1"], false]); assert.deepEqual(await item("r1"), [10, 10, 0]);
    assert.match(await status(), /^Move cancelled\. Lasso select/);
  });
  const drag = async (kind = "pcb") => { await inPage(kind => T.setup(kind, {ids:["r1"]}), kind); await move([10, 10]); await page.mouse.down(); await move([13, 13]); await move([14, 14]); };
  const grid = () => inPage(() => WaffleNavHost.doc().grid);
  const typeGrid = async () => { await byKeys("grid-custom"); const field = page.locator("dialog[open] input").first(); await field.waitFor(); await field.fill("2"); await key("Enter", 250); };
  for (const kind of ["pcb", "schematic"]) {
    await check(kind + ": a grid step in a turned move is a step of its own", async () => {
      await drag(kind); const was = await grid(); await key("Space"); const [,, turned] = await item("r1"); assert.notEqual(turned, 0, "control: it turned");
      await byKeys("grid-next"); const next = await grid(); assert.notEqual(next, was, "control: the grid steps");
      assert.equal((await item("r1"))[2], turned, "the turn stays"); assert.ok(await inPage(() => !!WaffleNavHost.drag()?.before), "it is still held");
      await move([16, 16]); await page.mouse.up(); await wait(150); assert.notDeepEqual((await item("r1")).slice(0, 2), [10, 10], "it landed");
      await act("undo"); assert.deepEqual([await item("r1"), await grid()], [[10, 10, 0], next], "one undo for the move"); await act("undo"); assert.equal(await grid(), was, "one for the grid");
    });
    await check(kind + ": a grid chosen in the dialog with the button down", async () => {
      await drag(kind); const was = await grid(); await key("Space"); const [,, turned] = await item("r1");
      await typeGrid();
      assert.equal(await page.locator("dialog[open]").count(), 0, "control: Enter takes it"); assert.equal(await grid(), 2);
      assert.ok(await inPage(() => !!WaffleNavHost.drag()?.before), "it is still held: " + await status()); assert.equal((await item("r1"))[2], turned, "the turn stays");
      await page.mouse.up(); await wait(150); assert.equal((await item("r1"))[2], turned); await act("undo"); assert.deepEqual([await item("r1"), await grid()], [[10, 10, 0], 2]); await act("undo"); assert.equal(await grid(), was);
    });
    await check(kind + ": a turn after Select All turns what the move holds", async () => {
      await drag(kind); const others = () => inPage(() => JSON.stringify(WaffleNavHost.doc().items.filter(i => i.id !== "r1"))), rest = await others();
      await key("ControlOrMeta+a"); assert.ok(await inPage(() => WaffleNavHost.selection().length > 2), "control: all are selected"); await key("Space"); assert.notEqual((await item("r1"))[2], 0, "control: it turned");
      await page.mouse.up(); await wait(150); assert.equal(await others(), rest); await act("undo"); assert.deepEqual(await item("r1"), [10, 10, 0]); assert.equal(await others(), rest);
    });
  }
  // (A drag that a module holds, too: a vertex of a pour.)
  for (const [what, kind, id, from] of [["a move", "pcb", "r1", [10, 10]], ["a move", "schematic", "r1", [10, 10]], ["a vertex", "pcb", "p", [30, 2]]]) await check(kind + ": Escape in a dialog opened with " + what + " in the hand closes the dialog alone", async () => {
    await inPage(([kind, id]) => T.setup(kind, {ids:[id]}), [kind, id]); const was = await inPage(() => T.design());
    await move(from); await page.mouse.down(); await move([from[0] + 2, from[1] + 2]); await move([from[0] + 4, from[1] + 2]);
    const held = await inPage(() => T.live()); assert.match(held, /move|vertex|shape/, "control: it is held");
    await byKeys("grid-custom"); await page.locator("dialog[open] input").first().waitFor(); await key("Escape", 250);
    assert.equal(await inPage(() => T.dialog()), false, "one press closes it"); assert.equal(await inPage(() => T.live()), held, await status());
    await page.mouse.up(); await wait(150); assert.notEqual(await inPage(() => T.design()), was, "it lands");
  });
  await check("a grid chosen while routing leaves the route", async () => {
    await inPage(async () => { await T.setup("pcb"); await T.START.route(); }); await typeGrid();
    assert.equal(await grid(), 2); assert.equal(await inPage(() => WaffleNavHost.liveTool()?.name), "route");
  });

  // A command whose code is still on its way until loaded().
  const slow = (...names) => inPage(names => {
    const real = globalThis.lazyInUse ||= globalThis.WaffleLazy, held = new Map(names.map(n => { let done; const p = new Promise(r => { done = r; }); return [n, {p, done}]; }));
    globalThis.WaffleLazy = {...real, has:list => ![list].flat().some(n => held.has(n)) && real.has(list), need:(list, o) => Promise.all([real.need(list, o), ...[list].flat().map(n => held.get(n)?.p)]).then(r => r[0])};
    globalThis.loaded = async name => { held.get(name).done(); held.delete(name); await T.wait(60); if (!held.size) globalThis.WaffleLazy = real; };
  }, names);
  const loaded = name => inPage(name => globalThis.loaded(name), name);
  await check("control: a command starts when its code arrives", async () => {
    await inPage(() => T.setup("pcb")); await slow("WaffleLasso"); await act("lasso-select"); assert.deepEqual(await inPage(() => T.modes()), []); await loaded("WaffleLasso"); assert.deepEqual(await inPage(() => T.modes()), ["lasso"]);
  });
  await check("Escape withdraws a loading command first, then ends the tool", async () => {
    await inPage(() => T.setup("pcb")); await act("measure"); await slow("WaffleLasso"); await act("lasso-select"); assert.equal(await status(), "Loading…");
    await key("Escape"); assert.equal(await status(), "The command that was loading was cancelled."); assert.equal(await inPage(() => WaffleNavHost.tool()), "measure");
    await loaded("WaffleLasso"); assert.deepEqual(await inPage(() => [T.modes(), WaffleNavHost.tool()]), [[], "measure"]);
    await key("Escape"); assert.equal(await inPage(() => WaffleNavHost.tool()), "select");
    await slow("Waffle3D"); await act("view-3d"); assert.equal(await status(), "Loading…"); await key("Escape"); await loaded("Waffle3D"); await wait(200); assert.equal(await inPage(() => WaffleNavHost.in3D()), false);
  });
  await check("a new tool withdraws a loading command", async () => {
    await inPage(() => T.setup("pcb")); await slow("WaffleLasso"); await act("lasso-select");
    const keys = await byKeys("measure", 40);
    assert.equal(await inPage(() => WaffleNavHost.tool()), "measure", "control: " + keys); await loaded("WaffleLasso"); assert.deepEqual(await inPage(() => [T.modes(), WaffleNavHost.tool()]), [[], "measure"]);
  });
  await check("length tuning that loads: only Escape, another tool and another document withdraw it", async () => {
    const leave = {nothing:() => {}, Undo:() => inPage(() => WaffleNavHost.act("undo")), Escape:() => key("Escape"), "another tool":() => act("measure"), 
      "another document":() => inPage(() => { const h = WaffleNavHost; return h.selectDocument(h.project().documents.find(d => d !== h.doc()).id); })};
    for (const [how, run] of Object.entries(leave)) {
      await inPage(async () => { await T.setup("pcb"); const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.name = "Renamed"; }, undefined, [{doc:d, items:[], fields:["name"]}]); }); await slow("WaffleLengthUI"); await act("length-tune"); assert.equal(await status(), "Loading…", "control: it loads"); await run(); await loaded("WaffleLengthUI"); await wait(150);
      assert.equal(await inPage(() => WaffleNavHost.tool()), {nothing:"length-tune", Undo:"length-tune", "another tool":"measure"}[how] || "select", how);
    }
  });
  await check("two commands that load start in the order they were asked, whichever arrives first", async () => {
    for (const first of ["WaffleLasso", "WafflePinSwap"]) {
      await inPage(() => T.setup("pcb")); await slow("WaffleLasso", "WafflePinSwap"); await act("lasso-select"); await act("pin-swap");
      await loaded(first); await loaded(first === "WaffleLasso" ? "WafflePinSwap" : "WaffleLasso"); assert.deepEqual(await inPage(() => T.modes()), ["swap"], first + " arrives first");
    }
  });
  // (Its own code: the save, and what the first save of a session once waited for.)
  for (const then of ["escape", "measure", "select", "shortcuts"]) await table("a first save is written whatever comes next: " + then, async () => {
    await inPage(async () => { await T.setup("pcb"); WaffleNavHost.edit(() => { WaffleNavHost.doc().grid = 1; }); const write = WaffleIO.exportFile; WaffleIO.exportFile = function (...a) { T.written = (T.written || 0) + 1; return write.apply(this, a); }; });
    await slow("WaffleECO", "WaffleFolderProjectUI"); await key("ControlOrMeta+s", 40);
    if (then === "escape") await key("Escape", 40); else await act(then, 300);
    await loaded("WaffleECO"); await loaded("WaffleFolderProjectUI");
    await page.waitForFunction(() => T.written, null, {timeout:6000}).catch(async () => { throw Error("nothing was written: " + await status()); });
  });
  await check("a report that loads opens beside the tool taken up meanwhile, and Escape still withdraws it", async () => {
    await inPage(() => T.setup("pcb")); await slow("WaffleBOMUI"); await act("bom"); assert.equal(await status(), "Loading…", "control: it loads"); await act("measure");
    await loaded("WaffleBOMUI"); await inPage(() => T.until(T.dialog, "open")); assert.equal(await inPage(() => WaffleNavHost.tool()), "measure");
    await inPage(() => T.setup("pcb")); await slow("WaffleBOMUI"); await act("bom"); await key("Escape"); assert.equal(await status(), "The command that was loading was cancelled.");
    await loaded("WaffleBOMUI"); await wait(200); assert.equal(await inPage(() => T.dialog()), false);
  });
  await check("a pour that loads leaves the tool taken up meanwhile", async () => {
    await inPage(() => T.setup("pcb")); await slow("WafflePCBDrawUI"); await act("polygon-pour"); assert.equal(await status(), "Loading…", "control: it loads"); await act("measure");
    await loaded("WafflePCBDrawUI"); await wait(100); assert.deepEqual(await inPage(() => [WaffleNavHost.tool(), T.dialog()]), ["measure", false]);
  });
  await check("the prompt of a tool stands again once what was loading is here or withdrawn", async () => {
    const ROUTE = /^Click to start routing/;
    // The command asked before Route is withdrawn while the router still loads; and Route after a command that loaded for a report.
    for (const [before, code] of [["lasso-select", "WaffleLasso"], ["bom", "WaffleBOMUI"]]) for (const last of [code, "WaffleRouter"]) {
      await inPage(() => T.setup("pcb")); await slow(code, "WaffleRouter"); await act(before); assert.equal(await status(), "Loading…", "control: it loads"); await act("route"); assert.equal(await status(), "Loading…");
      await loaded(last === code ? "WaffleRouter" : code); if (last !== code) assert.equal(await status(), "Loading…", "the router is still loading"); await loaded(last);
      assert.match(await status(), ROUTE, before + ", " + last + " arrives last"); await inPage(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
    }
  });
  await check("a command that ends the tool takes its prompt away, loaded or loading", async () => {
    const said = async why => { assert.deepEqual(await inPage(() => [WaffleNavHost.tool(), T.status()]), ["select", "Ready"], why); await inPage(() => T.setup("pcb")); };
    for (const tool of ["route", "measure", "pcb-line"]) for (const command of ["bom", "stackup", "output-jobs", "eco"]) { await inPage(() => T.setup("pcb")); await act(tool, 250); const prompt = await status(); assert.notEqual(prompt, "Ready", "control"); await act(command, 400); assert.equal(await inPage(() => WaffleNavHost.tool()), "select"); assert.notEqual(await status(), prompt, tool + ", " + command); }
    await inPage(() => T.setup("pcb"));
    // Its code comes in one step or two, or after that of another report.
    for (const names of [["WaffleBOMUI"], ["WaffleEditorWorkflows"], ["WaffleEditorWorkflows", "WaffleBOMUI"]]) { await act("measure"); await slow(...names); await act("bom"); for (const n of names) await loaded(n); await wait(200); await said("measure, " + names); }
    await act("measure"); await slow("WaffleBOMUI", "WaffleStackupUI"); await act("bom"); await act("stackup"); await loaded("WaffleBOMUI"); await loaded("WaffleStackupUI"); await wait(200); await said("two reports");
    // The router is still loading when the tool is ended.
    await slow("WaffleRouter"); await act("route"); assert.equal(await status(), "Loading…", "control: it loads"); await act("bom", 300); await loaded("WaffleRouter"); await wait(200); await said("route while it loads");
  });
  for (const [mode, name] of [["lasso-select", "lasso"], ["pin-swap", "swap"], ["comment-mode", "annotation"]]) await check("Select and Deselect end " + name, async () => {
    for (const command of ["select", "deselect"]) {
      await inPage(() => T.setup("pcb")); await act(mode, 250); assert.deepEqual(await inPage(() => T.modes()), [name], "control: " + await status());
      await inPage(c => { WaffleNavHost.executeKey(c); }, command); assert.deepEqual(await inPage(() => [T.modes(), WaffleNavHost.tool(), T.status()]), [[], "select", "Ready"], command);
    }
  });
  // Asks a command whose code is held back. arrive() lets the code in.
  const loading = async command => {
    // (Duplicate finds out what it needs as it runs.)
    const names = await inPage(a => [a === "duplicate" ? "WafflePastePlan" : WaffleLazy.forAction(a, "pcb")].flat().filter(n => n && globalThis[n] == null), command);
    assert.ok(names.length, "control: " + command + " has code to load"); await slow(...names); await act(command); assert.match(await status(), /^(?:Loading|Checking)…$/, "control: it loads");
    return async () => { for (const n of names) await loaded(n); await wait(200); };
  };
  const pull = async (from, to) => { await move(from); await page.mouse.down(); await move([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]); await move(to); };
  const routed = () => inPage(() => { T.click([40, 30]); T.click([44, 34]); }), lifted = () => inPage(() => { T.click([10, 10]); T.fire("pointermove", [14, 14]); });
  // [the command, what is live when it arrives, the tool in hand when it is asked, what is begun meanwhile]
  for (const [command, state, tool, begin] of [
    ["unroute-connection", "route", "", async () => { await act("route"); await routed(); }], ["unroute-connection", "route", "route", routed],
    ["route-gloss", "move", "", () => pull([10, 10], [14, 14])], ["route-gloss", "move", "move-object", lifted],
    ["route-gloss", "shape edit", "", () => pull([30, 2], [34, 4])], ["lasso-select", "move", "", () => pull([10, 10], [14, 14])]
  ]) await table(command + " that loads leaves a " + state + " begun meanwhile" + (tool && " with the tool in hand"), async () => {
    await inPage(async ids => { await T.setup("pcb", {ids}); await WaffleLazy.need("WafflePCBDrawUI"); }, state === "shape edit" ? ["p"] : []);
    if (tool) { await act(tool); await wait(300); }
    const arrive = await loading(command); await begin();
    const was = await inPage(() => T.live()); assert.equal(JSON.parse(was)[0], state, "control: it is live");
    await arrive(); assert.deepEqual(await inPage(() => [T.live(), T.modes()]), [was, []]);
    if (command !== "lasso-select") assert.equal(await status(), "The command that was loading did not start: the " + state + " goes on.");
    if (state === "shape edit" || state === "move" && !tool) {
      const points = () => inPage(() => JSON.stringify(WaffleNavHost.doc().items.map(i => i.points || [i.x, i.y]))), before = await points();
      await page.mouse.up(); await wait(150); if (state === "move") assert.notDeepEqual((await item("r1")).slice(0, 2), [10, 10], "it landed"); else assert.notEqual(await points(), before, "it landed");
    }
  });
  // A window opens beside such a move, whose part stays in the hand. A check, which would wait for its end, puts it back.
  for (const [command, puts, shown] of [["logo", false, () => T.dialog()], ["symbol-wizard", false, () => T.dialog()], ["drc", true, () => /rule violation/.test(T.status())]]) await check(command + " that loads " + (puts ? "puts back" : "leaves") + " a move begun meanwhile", async () => {
    await fresh(); await inPage(() => T.setup("pcb")); const arrive = await loading(command); await pull([10, 10], [14, 14]);
    const held = await item("r1"); assert.notDeepEqual(held, [10, 10, 0], "control: it is held elsewhere");
    await arrive(); await page.waitForFunction(shown).catch(async () => { throw Error("it did not start: " + await status()); });
    assert.deepEqual([await inPage(() => !!WaffleNavHost.drag()?.before), await item("r1")], puts ? [false, [10, 10, 0]] : [true, held]);
    await page.mouse.up();
  });
  // (A drag that is over, or that was held when the command was asked, takes nothing from it.)
  const STARTED = {"lasso-select":() => T.modes().includes("lasso"), "view-3d":() => WaffleNavHost.in3D(), duplicate:() => WaffleNavHost.tool() === "paste"};
  for (const [command, started] of Object.entries(STARTED)) await table(command + " that loads starts after a drag made and dropped meanwhile", async () => {
    await inPage(() => T.setup("pcb", {ids:["r1"]})); const arrive = await loading(command);
    await pull([10, 10], [14, 14]); await page.mouse.up(); await wait(150); assert.notDeepEqual((await item("r1")).slice(0, 2), [10, 10], "control: it moved");
    await arrive(); await page.waitForFunction(started, null, {timeout:4000}).catch(async () => { throw Error("it did not start: " + await status()); });
  });
  for (const command of ["lasso-select", "view-3d"]) await table(command + " that loads starts though the move it was asked in is lifted later", async () => {
    await inPage(async () => { await T.setup("pcb", {ids:["r1"]}); WaffleNavHost.act("move-selection"); await T.until(() => WaffleNavHost.tool() === "pick-point", "picking"); T.click([10, 10]); await T.until(() => WaffleNavHost.drag(), "held"); });
    const arrive = await loading(command); await move([12, 12]); await move([14, 14]); assert.ok(await inPage(() => !!WaffleNavHost.drag()?.before), "control: it is lifted");
    await arrive(); await page.waitForFunction(STARTED[command], null, {timeout:4000}).catch(async () => { throw Error("it did not start: " + await status()); });
  });
  // [what is asked, what it shows]. (The first move of a page begins before the code of the history is here, which is held
  // back: what is put back then is still the open project, its board and its parts, which the last two were given before.)
  // (Not configurable: the loader lets go of the global of a script that did not define it.)
  const HISTORY_LATER = () => { let store; Object.defineProperty(globalThis, "WaffleUndoStore", {get:() => globalThis.historyHere ? store : undefined, set(v) { store = v; }}); };
  const heldBefore = async () => assert.equal(await inPage(() => typeof WaffleNavHost.drag().before.project), "string", "control: the move began before the history was here");
  const diff = () => globalThis.WaffleGerberDiff?.current()?.state().beforeEntries.length, SHOWN = {
    "gerber-viewer":[() => WaffleNavHost.executeKey("gerber-viewer"), () => globalThis.WaffleGerberViewer?.current()?.layers().length],
    "gerber-overlay":[() => WaffleNavHost.executeKey("gerber-overlay"), () => globalThis.WaffleGerberOverlay?.state().layers.length],
    "gerber-diff":[() => WaffleNavHost.executeKey("gerber-diff"), diff],
    "a comparison with a given board":[() => { const H = WaffleNavHost, board = {project:H.project(), doc:H.doc()}; void WaffleLazy.need("WaffleGerberDiff").then(d => d.open(board)); }, diff],
    "a comparison of a given board with files":[() => { const H = WaffleNavHost, given = {project:H.project(), doc:H.doc(), vsPcb:true, afterFiles:[{name:"Job.GTL", data:"%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX1000000Y1000000D03*\nM02*\n"}]}; void WaffleLazy.need("WaffleGerberDiff").then(d => d.open(given)); },
      () => { const s = globalThis.WaffleGerberDiff?.current()?.state(); return s?.beforeEntries.length && s.afterEntries.length; }]
  };
  for (const state of ["move", "object"]) for (const [what, [ask, shown]] of Object.entries(SHOWN)) await check(what + " puts a held " + state + " back and builds the board without it", async () => {
    await fresh(HISTORY_LATER);
    await inPage(async state => {
      const fab = await WaffleLazy.need("WaffleFabOutputs"), H = WaffleNavHost, r1 = d => { const i = d.items.find(i => i.id === "r1"); return [i.x, i.y, i.angle]; }; T.built = [];
      globalThis.WaffleFabOutputs = {...fab, build(p, d, ...more) { T.built.push([p === H.project(), d === H.doc(), p === T.was, r1(d)]); return fab.build(p, d, ...more); }};
      await T.setup("pcb"); await T.START[state](); H.act("rotate"); T.was = H.project();
    }, state);
    const [x,, angle] = await item("r1"); assert.ok(x !== 10 && angle, "control: it is held elsewhere and turned"); assert.deepEqual(await inPage(() => T.built), []); await heldBefore();
    await inPage(ask); await inPage(() => { globalThis.historyHere = true; });
    await page.waitForFunction(shown, null, {timeout:6000}).catch(async () => { throw Error("it shows nothing: " + await status()); });
    assert.deepEqual(await inPage(() => [T.built, !!WaffleNavHost.drag()]), [[[true, true, true, [10, 10, 0]]], false], "[the open project, its board, the one held before, where r1 is]");
    assert.deepEqual(await item("r1"), [10, 10, 0]); assert.deepEqual(stale, []);
  });
  // The same for what analyses, exports and compares the board: [what gives it the board, what asks]. An analysis is
  // given it by a wrapper around its engine or its job; an export is read back from its file. (The current capacity check names no project.)
  const READERS = {
    "the DFM check":[async () => { const D = await WaffleLazy.need("WaffleDFM"); globalThis.WaffleDFM = {...D, inputs(p, b) { T.read(p, b); return D.inputs(p, b); }}; }, () => WaffleNavHost.act("dfm-check")],
    "Check design":[async () => { await WaffleLazy.need(["WaffleChecks", "WaffleDRCView", "WaffleERCUI"]); }, () => { const H = WaffleNavHost; void WaffleChecks.checkDesign(H).then(() => T.read(H.project(), H.doc())); }],
    "Run DRC":[async () => { await WaffleLazy.need("WaffleDRCView"); }, () => { const H = WaffleNavHost; void Promise.resolve(WaffleDRCView.run()).then(r => r && T.read(H.project(), H.doc())); }],
    "the check of a net":[async () => { await WaffleLazy.need("WaffleDRCView"); }, () => {
      globalThis.historyHere = true; const H = WaffleNavHost;   // (the history starts the board's versions anew, which ends a check)
      void T.wait(500).then(() => WaffleDRCView.checkNet("A")).then(r => r && T.read(H.project(), H.doc()));
    }],
    "the temperature map":[async () => { await T.jobs("WaffleThermalView", "thermal-map"); }, () => { void WaffleThermalView.solve(); }],
    "the current capacity check":[async () => { await T.jobs("WaffleThermalView", "thermal-map"); }, () => { void WaffleThermalView.check(); }],
    "a rail of the PDN analyser":[async () => { await T.jobs("WafflePDNView", "pdn-analysis"); await T.until(() => WafflePDNView.state().setup?.nets.length, "a rail"); }, () => { void WafflePDNView.analyse(); }],
    "a KiCad export":[async () => { await WaffleLazy.need("WaffleTranslatorClient"); }, () => {
      const H = WaffleNavHost, p = H.project(), d = H.doc();
      void WaffleTranslatorClient.export("kicad", p, {documentId:d.id, scope:"document"}).then(r => { const at = r.files.map(f => String(f.text)).join("\n").match(/\(footprint [^\n]*[\s\S]{0,200}?\(at ([0-9. -]+)\)/)[1].split(" ").map(Number); T.built.push([p === H.project(), d === H.doc(), p === T.was, [at[0], at[1], at[2] || 0]]); });
    }],
    "Changes since last save":[async () => {
      await WaffleLazy.need(["WaffleDiffView", "WaffleAutosave"]); const text = JSON.stringify(WaffleNavHost.project());
      globalThis.WaffleAutosave = {...WaffleAutosave, slot:() => "s", list:async () => [{id:"a", slot:"s", reason:"saved", ts:Date.now()}], read:async () => ({meta:{slot:"s"}, text})};
    }, () => { void WaffleDiffView.sinceSave().then(() => { const s = WaffleDiffView.session(), {project:p} = [s?.a, s?.b].find(x => x?.working); T.read(p, p.documents.find(d => d.kind === "pcb")); }); }],
    "Macros › Run":[async () => {
      WafflePrefs.set("butter.macros", true); WafflePrefs.set("butter.query", true);
      await T.until(() => globalThis.WaffleButterEditor && globalThis.WaffleMacros, "macros");
    }, () => {
      const H = WaffleNavHost, macro = {id:Waffle.id(), format:"waffle-macro", version:1, name:"Find held", alias:"find-held",
        steps:[{id:Waffle.id(), command:"butter.query.search", select:true, args:{source:"part where designator = 'R1' and x < 12 mm", documentId:H.currentId()}}]};
      void WaffleButter.run("butter.macros.run", {macro}, {mode:"proposal"}).then(r => { if (r.result?.status === "ready" && r.result.selection?.includes("r1")) T.read(H.project(), H.doc()); });
    }],
    "step-by-step macro replay":[async () => {
      WafflePrefs.set("butter.macros", true); WafflePrefs.set("butter.query", true);
      await T.until(() => globalThis.WaffleButterEditor && globalThis.WaffleMacros, "macros");
    }, () => {
      const H = WaffleNavHost, macro = {id:Waffle.id(), format:"waffle-macro", version:1, name:"Step held", alias:"step-held",
        steps:[{id:Waffle.id(), command:"butter.query.search", select:true, args:{source:"part where designator = 'R1' and x < 12 mm", documentId:H.currentId()}}]};
      void WaffleMacros.runStepwise({macro}, {approve:async () => true}).then(r => { if (r.status === "completed" && r.selection?.includes("r1")) T.read(H.project(), H.doc()); });
    }],
    "selection SVG export":[async () => {
      WafflePrefs.set("butter.drop", true);
      await T.until(() => globalThis.WaffleButterEditor, "drop");
      const H = WaffleNavHost; H.select(["r1"]);
      const orig = H.exportFile; H.exportFile = async (name, data) => {
        const text = typeof data === "string" ? data : data?.text ? await data.text() : new TextDecoder().decode(data);
        if (text.includes("<svg")) T.read(H.project(), H.doc());
        H.exportFile = orig; return true;
      };
    }, () => {
      void T.until(() => globalThis.historyHere, "history").then(() =>
        WaffleButterEditor.apply("butter.drop.export-selection", {format:"svg", objectIds:["r1"]}));
    }],
    "saved views PDF export":[async () => {
      WafflePrefs.set("butter.savedViews", true);
      await T.until(() => globalThis.WaffleButterEditor, "savedViews");
      const H = WaffleNavHost;
      const orig = H.exportFile; H.exportFile = async (name, data) => { if (data?.byteLength > 100 || data?.size > 100) T.read(H.project(), H.doc()); H.exportFile = orig; return true; };
      await WaffleButterEditor.apply("butter.savedViews.capture", {name:"Top"});
    }, () => {
      void WaffleButterEditor.apply("butter.savedViews.export-pdf", {});
    }],
    "the classic Filter panel":[async () => {
      await WaffleLazy.need("WaffleQueryView");
    }, () => {
      const H = WaffleNavHost;
      void WaffleQueryView.applyIndexed("IsComponent And X < 12mm").then(r => { if (r?.ok && r.count === 1 && r.ids.includes("r1")) T.read(H.project(), H.doc()); });
    }],
    "the Query panel":[async () => {}, () => {
      const H = WaffleNavHost;
      void (async () => {
        await T.until(() => globalThis.historyHere, "history");
        const Q = await WaffleLazy.need("WaffleQueryUI");
        await Q.open({source:"part where designator = 'R1' and x < 12 mm"});
        await T.until(() => Q.state().kind === "complete", "query complete");
        if (Q.rows().length === 1) T.read(H.project(), H.doc());
      })().catch(e => { H.info("ERR: " + e.message); });
    }]
  };
  for (const [what, [prepare, ask]] of Object.entries(READERS)) await check(what + " puts a held part back and reads the board without it", async () => {
    await fresh(HISTORY_LATER);
    await inPage(() => {
      const H = WaffleNavHost, r1 = d => { const i = d.items.find(i => i.id === "r1"); return [i.x, i.y, i.angle]; }; T.built = [];
      T.read = (p, d) => T.built.push([!p || p === H.project(), d === H.doc(), !p || p === T.was, r1(d)]);
      T.jobs = async (view, command) => { await WaffleLazy.need(["WaffleJobHost", view]); const J = WaffleJobHost; globalThis.WaffleJobHost = {...J, run(kind, input, ...more) { T.read(input.opts?.project, input.doc); return J.run(kind, input, ...more); }}; H.act(command); await T.wait(300); };
      return T.setup("pcb");
    });
    await inPage(prepare); await inPage(async () => { const H = WaffleNavHost; H.act("move-object"); await T.until(() => { if (!H.liveTool()) T.click([10, 10]); return H.liveTool(); }, "held"); T.fire("pointermove", [14, 14]); H.act("rotate"); T.was = H.project(); });
    const [x,, angle] = await item("r1"); assert.ok(x !== 10 && angle, "control: it is held elsewhere and turned"); assert.deepEqual(await inPage(() => T.built), []); await heldBefore();
    await inPage(ask); await inPage(() => { globalThis.historyHere = true; });
    await page.waitForFunction(() => T.built.length, null, {timeout:6000}).catch(async () => { throw Error("it read nothing: " + await status()); });
    assert.deepEqual(await inPage(() => [T.built, !!WaffleNavHost.drag()]), [[[true, true, true, [10, 10, 0]]], false], "[the open project, its board, the one held before, where r1 is]");
  });
  await check("the Nets panel opened under a held part leaves it in the hand, and lists the nets once it is dropped", async () => {
    await fresh(); await inPage(() => T.setup("pcb")); await inPage(() => T.START.object()); const held = await item("r1");
    await showPanel(page, "nets"); await wait(600); const rows = () => page.locator(".nets-table tbody tr[data-r]").count();
    assert.deepEqual([await inPage(() => !!WaffleNavHost.drag()?.before), await item("r1")], [true, held], "it is still held where it was");
    await inPage(() => T.click([14, 14])); assert.equal(await inPage(() => !!WaffleNavHost.drag()), false, "control: it is dropped");
    await page.waitForFunction(() => document.querySelector(".nets-table tbody tr[data-r]")); assert.ok(await rows() > 1);
  });
  // (The code of the router is held back, so a drop on the end of a track waits for it.)
  const ROUTER_LATER = () => { const append = Element.prototype.append; Element.prototype.append = function (...nodes) { if (nodes[0]?.tagName !== "SCRIPT" || !/pcb-routing\/(?:router|diffpair|route-feel|drag-reroute)\.js$/.test(nodes[0].src)) append.apply(this, nodes); }; };
  for (const what of ["gerber-viewer", "gerber-overlay", "gerber-diff"]) await check(what + " that loads the board again lands a drop that waits for the router, and shows it", async () => {
    await fresh(ROUTER_LATER);
    const [waits, x, loaded] = await inPage(async what => {
      const H = WaffleNavHost, view = () => what === "gerber-viewer" ? globalThis.WaffleGerberViewer?.current() : what === "gerber-diff" ? globalThis.WaffleGerberDiff?.current() : globalThis.WaffleGerberOverlay;
      const layers = () => what === "gerber-viewer" ? view()?.layers() : what === "gerber-diff" ? view()?.state().beforeEntries : view()?.state().layers;
      await T.setup("pcb"); H.edit(() => { H.doc().items.push({id:"end", kind:"track", layer:"Top", width:.2, net:"A", points:[[9, 10], [9, 25]]}); });
      H.act(what); await T.until(() => layers()?.length, "shown"); const was = layers()[0]; globalThis.WaffleDocViews?.showCanvas(); await T.wait(300);
      T.fire("pointermove", [10, 10]); T.fire("pointerdown", [10, 10]); T.fire("pointermove", [12, 12]); T.fire("pointermove", [14, 14]); T.fire("pointerup", [14, 14]);
      const waits = !!H.drag()?.finishing; await (what === "gerber-diff" ? view().loadPcbAs("before") : view().loadFromPCB());
      return [waits, H.doc().items.find(i => i.id === "r1").x, layers()[0] !== was];
    }, what);
    assert.ok(waits, "control: the drop waits"); assert.deepEqual([x, loaded], [14, true], "[where r1 is, whether the layers are new]");
  });
  await check("Undo after the first move of a page was put back leaves the part where it was", async () => {
    await fresh(HISTORY_LATER);
    const [held, back, undone] = await inPage(async () => {
      const H = WaffleNavHost, at = () => ["r1", "r2"].map(id => H.doc().items.find(i => i.id === id).x);
      await T.setup("pcb"); H.act("move-object"); await T.until(() => { if (!H.liveTool()) T.click([10, 10]); return H.liveTool(); }, "held"); T.fire("pointermove", [14, 14]);
      // The history arrives under the move, and what reads it first (doc-tabs.js, the saved moment) shows it the part held.
      await WaffleLazy.need("WaffleUndoStore").catch(() => {}); globalThis.historyHere = true; WaffleJournal.sync(H.project()); const held = at();
      H.putMoveBack(); const back = at(), r2 = H.doc().items.find(i => i.id === "r2"); H.edit(() => { r2.x = 40; }, undefined, [{doc:H.doc(), items:[r2]}]); H.act("undo");
      return [held, back, at()];
    });
    assert.notEqual(held[0], 10, "control: it is held elsewhere"); assert.deepEqual([back, undone], [[10, 30.2], [10, 30.2]]);
  });
  await check("Tune Bus Group with nothing to tune leaves the tool", async () => {
    await inPage(async () => { await T.setup("pcb"); await WaffleLazy.need(["WaffleMultiRoute", "WaffleLength"]); const H = WaffleNavHost; H.edit(() => { H.doc().items.push(...[0, 1].map(n => ({id:"b" + n, kind:"track", layer:"Top", width:.15, net:"D" + n, points:[[10, 30 + n * 3], [40, 30 + n * 3]]}))); }); H.select(["b0", "b1"]); });
    await slow("WaffleLength"); await act("bus-tune-group"); await act("measure"); await inPage(() => WaffleNavHost.select(["b0", "b1"])); await loaded("WaffleLength"); await wait(200);
    assert.match(await status(), /^Every member is already within/); assert.equal(await inPage(() => WaffleNavHost.tool()), "measure");
  });
  await check("a command that loads starts nothing under a dialog opened meanwhile", async () => {
    await inPage(() => T.setup("pcb")); await slow("WaffleLasso"); await act("lasso-select"); await act("shortcuts", 300); assert.ok(await inPage(() => T.dialog()), "control: a dialog is open");
    await loaded("WaffleLasso"); assert.deepEqual(await inPage(() => T.modes()), []); await key("Escape", 250); assert.equal(await inPage(() => T.dialog()), false, "Escape is the dialog's");
  });

  await check("3D: a nudge, a pin swap and Annotate from their keys say where they work", async () => {
    await inPage(async () => { await T.setup("pcb", {ids:["r1"]}); WaffleNavHost.act("view-3d"); await T.until(() => WaffleNavHost.in3D(), "in 3D"); WaffleNavHost.activePane?.(); }); await wait(200);
    for (const command of ["nudge", "pin-swap", "comment-mode", "lasso-select", "select-connection"]) {
      await inPage(() => WaffleNavHost.info("-")); const keys = await byKeys(command, 60);
      assert.match(await status(), /^Press 2 to return to the 2D layout/, command + " (" + keys + ")"); assert.deepEqual(await inPage(() => T.modes()), []);
    }
    assert.deepEqual(await item("r1"), [10, 10, 0]); await inPage(() => T.setup("pcb"));
  });
  for (const kind of ["pcb", "schematic"]) await check(kind + ": on a released board a press selects and a drag does not begin", async () => {
    await inPage(kind => T.setup(kind, {released:true}), kind); const was = await inPage(() => T.design());
    await move([10, 10]); await page.mouse.down(); assert.deepEqual(await inPage(() => WaffleNavHost.selection()), ["r1"]); await move([14, 14]);
    assert.match(await status(), /read-only/); assert.equal(await inPage(() => !!WaffleNavHost.drag()), false); await page.mouse.up(); await wait(60);
    assert.equal(await inPage(() => T.design()), was); assert.match(await status(), /read-only/);
    await act("measure"); assert.equal(await inPage(() => WaffleNavHost.tool()), "measure"); await act("move-object"); assert.match(await status(), /read-only/);
  });

  await check("a refusal does not hide what the next key says", async () => {
    // (Both keys in one task, as from a queue behind a busy page.)
    const said = await inPage(async () => {
      await T.setup("pcb", {released:true}); WaffleNavHost.act("route"); const first = T.status();
      document.body.dispatchEvent(new KeyboardEvent("keydown", {key:"Shift", bubbles:true})); WaffleNavHost.act("measure"); return [first, T.status()];
    });
    assert.match(said[0], /read-only/); assert.equal(said[1], "Click the first measurement point.");
  });
  await check("a released board: an Insert row of the palette clicks no other tool", async () => {
    for (const row of ["pcb-track", "pcb-polygon"]) {
      const live = await inPage(async row => {
        await T.setup("pcb", {released:true}); await WaffleLazy.need(["WafflePalette", "WafflePCBDrawUI"]); await WaffleLazy.need("WafflePaletteActions");
        const H = WaffleNavHost, base = {host:H, kind:"pcb", docId:H.doc().id, point:[20, 30], selection:[]}, context = {...base, ...WafflePaletteActions.context(H, base)};
        H.act("measure-primitives"); if (row === "pcb-track") H.act("measure");
        const tool = H.tool(); await WafflePaletteActions.entries(context).find(e => e.key === "insert:" + row).run({context}); await T.wait(60);
        return [tool, H.tool(), H.liveTool()?.name || "", T.status()];
      }, row);
      assert.match(live[3], /read-only/, row); assert.equal(live[1], live[0], row + " leaves the tool"); assert.equal(live[2], "", row + " set a point of it");
      await page.mouse.click(...await at([25, 30])); assert.doesNotMatch(await status(), /distance/i, row + ": the first point is the user's");
    }
    await inPage(() => T.setup("pcb"));
  });
  await check("a released board: the 3D modes do not begin", async () => {
    await inPage(async () => { await T.setup("pcb", {released:true}); WaffleNavHost.act("view-3d"); await T.until(() => WaffleNavHost.in3D(), "in 3D"); }); await wait(300);
    for (const a of ["move-object", "view3d-move", "view3d-snap-face"]) { await inPage(() => WaffleNavHost.info("-")); await act(a, 250); assert.match(await status(), /read-only/, a); }
    await inPage(async () => { await T.setup("pcb"); WaffleNavHost.act("view-3d"); await T.until(() => WaffleNavHost.in3D(), "in 3D"); }); await wait(300);
    await act("move-object", 250); assert.match(await status(), /^3D Move mode/, "control: a draft takes it"); await inPage(() => T.setup("pcb"));
  });
  // A module's, an extension's or a macro's command: the same questions as for the editor's own, from its key and as a button hands it over.
  await table("a command with its own run is asked what all are asked", async () => {
    await inPage(async () => {
      await T.setup("pcb"); T.ran = [];
      for (const [k, more] of [["look", {}], ["edit", {edits:"document"}], ["need", {needs:"some"}], ["there", {when:"selection", edits:"document"}]].entries())
        WaffleKeymap.registerCommand({id:"test-" + more[0], title:"Test", defaultKeys:"Alt+Shift+F" + [6, 7, 9, 10][k], run:() => { T.ran.push(more[0]); return more[0]; }, ...more[1]});
      T.show = on => { T.shown = on; }; WaffleNavHost.addLiveTool({name:"presentation", mode:true, viewOnly:true, live:() => !!T.shown, cancel() { T.shown = false; }});
    });
    const KEYS = {look:"Alt+Shift+F6", edit:"Alt+Shift+F7", need:"Alt+Shift+F9", there:"Alt+Shift+F10"};
    const ran = async (name, want, why) => {
      for (const [how, go] of [["key", () => key(KEYS[name])], ["button", () => inPage(a => { WaffleNavHost.executeKey(WaffleKeymap.command(a)); }, "test-" + name)]]) {
        await inPage(() => { T.ran.length = 0; WaffleNavHost.info("-"); }); await go(); await wait(30);
        assert.deepEqual(await inPage(() => T.ran), want ? [name] : [], name + " by " + how + ", " + why + ": " + await status());
      }
      return status();
    };
    await ran("look", true, "at rest"); assert.equal(await inPage(() => WaffleNavHost.executeKey(WaffleKeymap.command("test-look"))), "look", "what it returns reaches the caller");
    assert.equal(await ran("need", false, "with nothing selected"), "Select an object first.");
    await inPage(() => WaffleNavHost.select(["r1"], "r1")); await ran("need", true, "with a part selected");
    await inPage(() => T.START.route()); await ran("look", true, "while routing"); assert.equal(await inPage(() => WaffleNavHost.liveTool()?.name), "route", "one that only reads leaves the route");
    await inPage(() => WaffleNavHost.select([], null)); await ran("there", false, "while routing with nothing selected");
    await inPage(() => WaffleNavHost.executeKey(WaffleKeymap.command("test-there"))); assert.equal(await status(), "Test is not available here. The route is still under way.");
    assert.equal(await inPage(() => WaffleNavHost.liveTool()?.name), "route", "one that is not offered there leaves the route");
    await ran("edit", true, "while routing"); assert.equal(await inPage(() => !!WaffleNavHost.liveTool()), false, "one that edits ends it first");
    await inPage(() => { WaffleNavHost.act("select"); T.show(true); });
    for (const name of ["look", "edit"]) assert.equal(await ran(name, false, "in a presentation"), "End the presentation first.");
    await inPage(() => T.show(false));
    await inPage(async () => { await T.setup("pcb", {released:true}); }); await ran("look", true, "on a released board");
    await inPage(async () => { await T.setup("schematic"); }); await ran("look", true, "on a sheet");
    await inPage(async () => { await T.setup("pcb"); WaffleNavHost.act("view-3d"); await T.until(() => WaffleNavHost.in3D(), "in 3D"); }); await wait(300); await ran("look", true, "in the 3D view");
  });
  // About thirty actions of the editor are no command's name, so an extension can give its own command such a name.
  await table("an extension's command with the name of an action leaves the editor's own alone", async () => {
    await inPage(async () => {
      await T.setup("pcb", {ids:["r1"]}); T.ran = [];
      for (const id of ["nudge", "rooms-lock"]) WaffleKeymap.registerCommand({id, title:"Own " + id, needs:"net", owner:"a.b", run:() => { T.ran.push(id); }});
    });
    const x = () => inPage(() => WaffleNavHost.doc().items.find(i => i.id === "r1").x);
    await key("ControlOrMeta+ArrowRight"); assert.equal(await x(), 10.5, "the key moves the part: " + await status());
    await inPage(() => WaffleNavHost.executeKey("rooms-lock")); assert.match(await status(), /^Locked 1 room/);
    const row = key => inPage(async key => {
      await WaffleLazy.need("WafflePalette"); const e = WafflePalette.entries(">").find(e => e.key === key), off = e.disabled; await e.run(); return off;
    }, key);
    assert.equal(await row("cmd:rooms:rooms-lock"), false); assert.match(await status(), /^Unlocked 1 room/);
    assert.deepEqual(await inPage(() => T.ran), []);
    assert.equal(await row("cmd:rooms-lock"), true); assert.equal(await status(), "Select an object on a net first.");
    await inPage(() => WaffleNavHost.select(["t"], "t")); assert.equal(await row("cmd:rooms-lock"), false); assert.deepEqual(await inPage(() => T.ran), ["rooms-lock"]);
  });
  await table("a macro ends the route in the hand only when a step of it edits", async () => {
    await inPage(async () => {
      await T.setup("pcb"); WafflePrefs.set("butter.macros", true); await T.until(() => globalThis.WaffleButterEditor && globalThis.WaffleMacros, "macros");
    });
    const STEPS = {rules:[{command:"butter.macros.check-design-rules", args:{}}], thin:[{command:"butter.macros.check-design-rules", args:{}}, {command:"butter.macros.set-track-width", args:{width:.3}}]};
    STEPS.thinned = STEPS.thin;
    // (The macros are the project's: each start has a fresh one.)
    const run = async (alias, start) => {
      await inPage(async ([start, alias, steps]) => {
        await T.START[start](); await WaffleButterEditor.apply("butter.macros.save", {macro:{format:"waffle-macro", version:1, name:alias, alias, steps, selectionOnly:alias === "thinned"}});
        await T.until(() => WaffleKeymap.command("butter.macros.alias." + alias), "saved");
      }, [start, alias, STEPS[alias]]);
      const [was, tracks] = await inPage(() => [T.live(), WaffleNavHost.doc().items.length]);
      await inPage(a => { WaffleNavHost.info("-"); WaffleNavHost.executeKey(WaffleKeymap.command("butter.macros.alias." + a)); }, alias);
      const now = await inPage(() => [T.live(), WaffleNavHost.doc().items.length]);
      await inPage(() => T.until(() => T.status() !== "-", "answered")); return [now[0] === was, now[1] - tracks];
    };
    assert.deepEqual(await run("rules", "route"), [true, 0], "one that only reads leaves the route");
    assert.deepEqual(await run("rules", "paste"), [true, 0], "and a paste");
    assert.deepEqual(await run("rules", "object"), [false, 0], "while a held part is put back before reading the board");
    assert.deepEqual(await run("thinned", "route"), [true, 0], "one that has no selection to act on leaves the route");
    assert.equal((await run("thin", "route"))[0], false, "one that edits ends the route first");
  });
  const TOOLS = ["drawing-dim-linear", "drawing-dim-radial", "drawing-dim-ordinate", "drawing-text", "drawing-line", "drawing-table", "drawing-view"];
  const drawing = released => inPage(async released => {
    await WaffleLazy.need(["WaffleDrawing", "WaffleDrawingUI"]); await T.setup("pcb");
    const H = WaffleNavHost, p = JSON.parse(JSON.stringify(H.project())), d = WaffleDrawing.create(p, {preset:"empty", name:"Drawing"}); d.id = "drawing"; p.documents.push(d);
    if (released) p.revision = {id:"rA", letter:"A", status:"released", date:"2026-01-01"};
    await H.replaceProject(p, {force:true, copy:true}); H.selectDocument("drawing"); await T.until(() => H.doc().id === "drawing", "the drawing");
  }, released);
  await table("a released drawing: no tool begins and no table or view is asked for", async () => {
    for (const released of [false, true]) for (const a of TOOLS) {
      await drawing(released); await act(a, 150); const begun = await inPage(() => !!WaffleNavHost.liveTool() || T.dialog());
      assert.equal(begun, !released, a + (released ? ", released: " : ", a draft: ") + await status()); if (released) assert.match(await status(), /read-only/, a);
    }
  });
  await check("a drawing tool stays when a command asked before it arrives", async () => {
    await drawing(false); await slow("WaffleLasso"); await act("lasso-select"); assert.equal(await status(), "Loading…", "control: it loads"); await act("drawing-line", 150); await loaded("WaffleLasso");
    assert.deepEqual(await inPage(() => [T.modes(), WaffleNavHost.liveTool()?.name]), [[], "line"]);
  });

  // The owner answers later, with a new copy of the project: a drag, which holds objects of the old one, ends whole.
  for (const state of ["route", "move"]) await table("in a second window a grid step " + (state === "route" ? "leaves a route" : "ends a move whole"), async () => {
    await inPage(state => T.setup("pcb", {ids:state === "move" ? ["r1"] : []}), state); await becomeMirror(page);
    if (state === "route") { await act("route"); await move([40, 30]); await page.mouse.click(...await at([40, 30])); await move([44, 34]); }
    else { await move([10, 10]); await page.mouse.down(); await move([13, 13]); await move([14, 14]); await key("Space"); assert.notEqual((await item("r1"))[2], 0, "control: it turned"); }
    await inPage(state => T.until(() => WaffleNavHost.liveTool()?.name === state, state), state);
    const was = await grid(), owned = () => inPage(() => JSON.stringify(window.__main.documents.map(d => d.items))), rest = await owned();
    await inPage(() => WaffleNavHost.executeKey("grid-next")); await page.waitForFunction(() => window.__refreshes); await wait(60);
    assert.notEqual(await grid(), was, "the grid stepped"); assert.equal(await owned(), rest, "the owner got the grid alone");
    if (state === "route") { assert.equal(await inPage(() => WaffleNavHost.liveTool()?.name), "route"); return; }
    assert.match(await status(), /^The move was cancelled/); assert.equal(await inPage(() => T.live()), '["","select","",false]');
    await page.mouse.up(); await wait(60); assert.deepEqual(await item("r1"), [10, 10, 0]); assert.equal(await owned(), rest);
  });

  await page?.close();
  assert.deepEqual([...failures, ...errors.map(e => "page error: " + e)], [], checks + " checks");
  console.log("PASS live commands: " + checks + " checks");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless:true, channel:"chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
