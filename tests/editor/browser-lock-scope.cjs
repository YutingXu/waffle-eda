"use strict";
// What a lock leaves open in the editor, and what the dialogs say when an edit is refused.
// - Text, parameters, the fitted state and pin nets of a locked part change, through the dialogs people use.
// - Tracks, pairs, buses, vias and wires end on locked objects.
// - A dialog whose edit is refused says why, keeps what was staged in it and does not report success.
// - 3D moves, imports, the MCAD panel, back-drilling and a restored draft on a board with locked objects.
// browser-object-locks.cjs runs every editing action; tests/core/object-locks.cjs has the rule.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {execFileSync} = require("node:child_process");
const {open, part, ITEMS} = require("./browser-object-locks.cjs");

const IDF = `.HEADER
BOARD_FILE 3.0 "Mechanical" 2026/12/20.00:00:00 1
Board MM
.END_HEADER
.PLACEMENT
R "1k" R1
15 15 0 90 TOP PLACED
R "1k" R2
25 15 0 90 TOP PLACED
.END_PLACEMENT
`;

// The DDR board of tests/pcb/ddr-board.js with a stub on each byte-lane pad of U1, in a process of its own: the
// routing modules expect no browser.
function ddrProject() {
  const root = path.join(__dirname, "../.."), dir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-lock-bus-")), file = path.join(dir, "ddr.json");
  const code = `const fs = require("node:fs"), {appFile} = require("./tests/support/app-source-paths.cjs");
    for (const m of ["model","altium-rules","pcb-draw","component-classes","net-intent","signals","rules","connectivity","stackup","query","length-tuning","topology","router","pin-swap","multi-route","bus-route"]) require(appFile(m + ".js"));
    require("./tests/pcb/ddr-board.js");
    const {board, defs, BYTE} = makeAtriumDDRBoard();
    WaffleBusRoute.membersNear(board, defs, BYTE, [18, 25]).forEach((m, k) => board.items.push({id: "stub" + k, kind: "track", net: m.net, layer: m.layer || "Top", width: .1, points: [m.at.slice(), m.at.slice()]}));
    const p = Waffle.project("DDR", [...defs.values()]), i = p.documents.findIndex(d => d.kind === "pcb"), rules = board.rules;
    delete board.rules; p.documents[i] = {...p.documents[i], ...board, id: p.documents[i].id}; WaffleRules.store(p.documents[i], p, rules);
    fs.writeFileSync(process.argv[1], JSON.stringify(p));`;
  try { execFileSync(process.execPath, ["-e", code, file], {cwd: root}); return JSON.parse(fs.readFileSync(file, "utf8")); }
  finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

async function run(browser, only) {
  const page = await open(browser), failures = [], wait = ms => page.waitForTimeout(ms);
  const check = async (name, fn) => {
    if (only && !name.includes(only)) return;
    try { await fn(); } catch (e) { failures.push(name + ": " + String(e.message).slice(0, 900)); }
    await page.evaluate(() => { document.querySelectorAll("dialog[open]").forEach(d => d.close()); WaffleNavHost.act("select"); });
  };
  const start = (kind, items, locked, select = []) => page.evaluate(a => lockTest.openNew(a[0], a[1], a[2]).then(() => { WaffleNavHost.select(a[3], a[3][0]); return lockTest.wait(60); }), [kind, items, locked, select]);
  const items = () => page.evaluate(() => lockTest.items()), status = () => page.evaluate(() => lockTest.status());
  const steps = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
  const act = async (action, ms = 150) => { await page.evaluate(a => { void WaffleNavHost.act(a); }, action); await wait(ms); };
  const at = point => page.evaluate(p => { const r = WaffleNavHost.canvas().getBoundingClientRect(), [x, y] = WaffleNavHost.view().worldToScreen(p); return [r.left + x, r.top + y]; }, point);
  const click = async (point, clickCount = 1) => { await page.mouse.move(...await at(point)); for (let n = 1; n <= clickCount; n++) { await page.mouse.down({clickCount: n}); await page.mouse.up({clickCount: n}); } await wait(80); };
  const route = async points => { for (const p of points.slice(0, -1)) await click(p); await click(points.at(-1), 2); await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); await wait(100); };
  // The starter example, with C2 locked on both documents.
  const example = kind => page.evaluate(async kind => {
    const p = WaffleParts.example(); for (const d of p.documents) for (const i of d.items) if (i.ref === "C2") i.locked = true;
    await WaffleNavHost.openProject(p); await WaffleNavHost.selectDocument(p.documents.find(d => d.kind === kind).id); await lockTest.wait(300);
  }, kind);
  const c2 = () => page.evaluate(() => WaffleNavHost.project().documents.flatMap(d => d.items.filter(i => i.ref === "C2").map(i => ({value: i.value, dnp: !!i.dnp, locked: i.locked}))));
  const dialogStatus = () => page.evaluate(() => [...document.querySelectorAll("dialog[open]")].at(-1)?.querySelector(".ui-dialog-status")?.innerText ?? null);
  // Refuses every edit the way a document held by another person does.
  const HELD = "Held by Ada";
  const hold = on => page.evaluate(([on, text]) => { if (on) lockTest.collabWas = globalThis.WaffleKernelHost.provide("collab", {guardDocument: () => text, isDocumentBlocked: () => true, lockingActive: () => true}); else globalThis.WaffleKernelHost.provide("collab", lockTest.collabWas); }, [on, HELD]);
  const shown = selector => page.waitForSelector(selector, {state: "visible"});

  // ---------------------------------------------------------------- the open fields, through their dialogs
  const bom = async () => {
    await act("bom", 100); await shown("dialog[open] td, dialog[open] [role=gridcell]"); await wait(900); // the table is drawn again when the board's numbers arrive
    await page.mouse.click(...await page.evaluate(() => {
      const r = [...document.querySelectorAll("dialog[open] [role=gridcell], dialog[open] td")].find(x => /^100 ?nF/.test(x.textContent.trim())).getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    }));
    await page.keyboard.press("F2"); await wait(80); await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("47k"); await page.keyboard.press("Enter"); await wait(300);
  };
  const variants = async () => {
    await act("variants", 100); await shown("dialog[open] .ui-dialog-status");
    const row = await page.evaluateHandle(() => [...document.querySelectorAll("dialog[open] td, dialog[open] [role=gridcell], dialog[open] [role=row] *")].find(x => !x.children.length && x.textContent.trim() === "C2"));
    await row.click(); await wait(120);
    await page.evaluate(() => [...document.querySelectorAll("dialog[open] button")].filter(b => b.offsetParent && !b.disabled && /^not fitted/i.test(b.innerText.trim())).at(-1).click()); await wait(200);
  };
  const stage = async () => {
    await act("sch-parameter-manager", 100); await shown("dialog[open] .pm-table tbody input");
    await page.evaluate(() => {
      const row = [...document.querySelectorAll("dialog[open] tr")].find(t => /\bC2\b/.test(t.innerText) || [...t.querySelectorAll("input")].some(i => i.value === "C2"));
      const cell = [...row.querySelectorAll("input:not([type=checkbox])")].find(i => !i.readOnly && !i.disabled);
      cell.focus(); cell.value = "EDITED"; cell.dispatchEvent(new Event("input", {bubbles: true})); cell.dispatchEvent(new Event("change", {bubbles: true})); cell.blur();
    });
    await wait(200);
  };
  const apply = async () => { await page.evaluate(() => [...document.querySelectorAll("dialog[open] button")].find(b => /^apply changes/i.test(b.innerText) && !b.disabled).click()); await wait(200); };
  const TEXT = [["BOM", bom, i => i.value, "47k"], ["Variants", variants, i => i.dnp, true], ["Parameter manager", async () => { await stage(); await apply(); }, i => i.value, "EDITED"]];
  for (const [name, change, field, value] of TEXT) {
    await check(name + " changes a locked part", async () => {
      await example("schematic"); const before = await steps(); await change();
      assert.deepEqual((await c2()).map(field), [value, value].slice(0, name === "Parameter manager" ? 1 : 2).concat(name === "Parameter manager" ? [(await c2()).map(field)[1]] : []));
      assert.ok((await c2()).every(i => i.locked), "the lock stays");
      assert.equal(await steps(), before + 1, "one undo step");
    });
    await check(name + " says why when the edit is refused", async () => {
      await example("schematic"); const was = await c2(), before = await steps();
      await hold(true); try { await change(); } finally { await hold(false); }
      assert.deepEqual([await c2(), await steps()], [was, before]);
      assert.equal(await dialogStatus(), HELD, "the reason is in the dialog, which stays open");
    });
  }
  await check("Parameter manager keeps the staged changes of a refused Apply", async () => {
    await example("schematic"); await stage();
    await hold(true); try { await apply(); } finally { await hold(false); }
    await apply();
    assert.equal((await c2())[0].value, "EDITED", "applied once the document is free");
  });
  await check("Pours panel: shelving a locked pour", async () => {
    await start("pcb", ITEMS.pcb, ["y1"], ["y1"]); await act("pour-manager", 100); await shown(".pm-status");
    const was = await items(); await wait(200);
    await page.evaluate(() => [...document.querySelectorAll("button")].find(b => !b.disabled && b.offsetParent && /^shelve$/i.test((b.innerText || b.getAttribute("aria-label") || "").trim())).click()); await wait(200);
    assert.deepEqual((await items()).find(i => i.id === "y1").shelved, was.find(i => i.id === "y1").shelved);
    assert.match(await page.evaluate(() => document.querySelector(".pm-status").innerText), /is locked — unlock in Inspector/);
    await page.locator(".panel-pours > .ui-toolbar [aria-haspopup]").click(); await page.getByRole("menuitem", {name: "Shelve all"}).click(); await wait(200);
    assert.deepEqual((await items()).filter(i => i.kind === "polygon").map(i => !!i.shelved), [false, true], "Shelve All passes over it");
    assert.match(await page.evaluate(() => document.querySelector(".pm-status").innerText), /Shelved 1 pour\. \(1 locked kept\)/);
    await act("pour-manager", 50);
  });

  // ---------------------------------------------------------------- copper and wires that end on locked objects
  const R = [part("p1", "R1", 10, 10, {pinNets: {1: "A", 2: "N"}}), part("p2", "R2", 30, 10, {pinNets: {1: "N", 2: "B"}})];
  const added = async (was, kind) => {
    const now = await items();
    assert.deepEqual(was.map(i => now.find(n => n.id === i.id)), was, "the locked objects stay as they were");
    return now.filter(i => i.kind === kind && !was.some(w => w.id === i.id));
  };
  await check("a track between two locked parts", async () => {
    await start("pcb", R, ["p1", "p2"]); const was = await items();
    await act("route"); await route([[11.5, 10], [20, 10], [29, 10]]);
    assert.ok((await added(was, "track")).length, await status());
  });
  await check("a track onto a locked track, and a via on it", async () => {
    const t = {id: "t", kind: "track", layer: "Top", width: .3, net: "N", points: [[10, 20], [40, 20]]};
    await start("pcb", [...R, t], ["p1", "p2", "t"]); const was = await items();
    await act("route"); await route([[11.5, 10], [11.5, 15], [20, 20]]);
    assert.ok((await added(was, "track")).length, await status());
    await act("via"); await click([30, 20]); await page.keyboard.press("Escape");
    assert.equal((await added(was, "via")).length, 1, await status());
  });
  await check("a differential pair between locked parts", async () => {
    const pads = x => [["DP_P", -.4], ["DP_N", .4]].map(([net, dy], k) => ({id: "d" + x + k, kind: "pad", number: String(k + 1), x, y: 20 + dy, w: .6, h: .4, shape: "rect", layer: "Top", net}));
    const all = [...pads(10), ...pads(40)]; await start("pcb", all, all.map(i => i.id)); const was = await items();
    await act("route-diffpair", 400); await route([[10, 20], [25, 20], [40, 20]]);
    assert.ok((await added(was, "track")).length >= 2, await status());
  });
  await check("a bus whose pins are swapped on a locked part", async () => {
    const project = ddrProject(), board = project.documents.find(d => d.kind === "pcb"); board.items.find(i => i.ref === "U2").locked = true;
    await page.evaluate(async ([project, id]) => {
      const h = WaffleNavHost; await h.openProject(project); await h.selectDocument(id); await lockTest.wait(500);
      const ids = h.doc().items.filter(i => String(i.id).startsWith("stub")).map(i => i.id); h.select(ids, ids[0]); h.act("fit");
      await WaffleLazy.need(["WaffleRouter", "WaffleMultiRoute", "WafflePinSwap"]); await lockTest.wait(200);
      await WaffleBusRoute.interactive(); await lockTest.wait(200);
      const s = h.routeSessionNow(); s.move([26, 24.6]); s.click(); s.move([40, 24.6]); s.click();
    }, [project, board.id]);
    const was = await items(), before = await steps();
    await page.mouse.move(...await at([43, 25])); await page.keyboard.down("ControlOrMeta"); await page.mouse.down(); await page.mouse.up(); await page.keyboard.up("ControlOrMeta"); await wait(600);
    const now = await items(), u2 = list => list.find(i => i.ref === "U2"), {pinNets: a, ...placed} = u2(was), {pinNets: b, ...after} = u2(now);
    assert.equal(now.filter(i => i.kind === "track" && !was.some(w => w.id === i.id)).length, 11, await status());
    assert.notDeepEqual(a, b, "its pins are swapped"); assert.deepEqual(after, placed, "and nothing else");
    assert.equal(await steps(), before + 1);
  });
  await check("a wire between locked symbols and onto a locked wire", async () => {
    const sheet = [part("p1", "R1", 25.4, 25.4), part("p2", "R2", 63.5, 25.4), {id: "w", kind: "wire", points: [[12.7, 38.1], [76.2, 38.1]]}];
    for (const points of [[[30.48, 25.4], [58.42, 25.4]], [[30.48, 25.4], [30.48, 38.1]]]) {
      await start("schematic", sheet, ["p1", "p2", "w"]); const was = await items();
      await act("route"); await route(points);
      assert.equal((await added(was, "wire")).length, 1, points + ": " + await status());
    }
  });

  // ---------------------------------------------------------------- 3D, MCAD, back-drilling, imports and drafts
  // (A drag in 3D is the 2D drag: tests/pcb/browser-view3d-editing.cjs.)
  await check("3D standoff", async () => {
    const solid = R.map(p => ({...p, bodies3d: [{type: "extruded", layer: "Mechanical 1", side: "Top", ownerSide: "Top", sourceRecord: "b", minZ: 0, maxZ: 2, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]}]}));
    for (const [locked, message, heights, changed] of [[["p1", "p2"], "2 objects are locked — unlock in Inspector", [0, 0], 0], [["p1"], undefined, [0, 3], 1], [[], undefined, [3, 3], 1]]) {
      await start("pcb", solid, locked); const before = await steps();
      const result = await page.evaluate(async () => {
        await WaffleLazy.need(["WaffleView3DEdit"]); const h = WaffleNavHost, ctx = {doc: h.doc(), defs: h.defs(), edit: h.edit, info: h.info};
        return WaffleView3DEdit.setPartStandoff(ctx, ["p1", "p2"], 3);
      });
      assert.deepEqual([result.ok, result.message, await steps() - before], [!!changed, message, changed]);
      assert.deepEqual((await items()).slice(0, 2).map(i => i.bodies3d[0].minZ), heights);
      if (changed) assert.equal(result.kept, locked.length ? " (1 locked kept)" : "");
    }
  });
  await check("MCAD panel: accepting all moves leaves a locked part and names it", async () => {
    for (const locked of [["p1"], []]) {
      await start("pcb", R, locked);
      await page.evaluate(async text => {
        await WaffleLazy.need(["WaffleMCADPanel"]); const h = WaffleNavHost, p = h.project(), d = h.doc();
        const design = WaffleIDF.read ? WaffleIDF.read(text) : WaffleIDF.parse(text);
        h.edit(() => WaffleMCAD.receive(p, d, design, {file: "b.emn", at: "2026-12-20T00:00:00Z", source: "idf"}), "Receive");
        WaffleMCADPanel.toggle(true);
      }, IDF);
      await wait(200); const before = await steps();
      await page.evaluate(() => [...document.querySelectorAll("button")].find(b => b.offsetParent && !b.disabled && /^accept all/i.test((b.innerText || b.getAttribute("aria-label") || "").trim())).click()); await wait(250);
      assert.deepEqual((await items()).slice(0, 2).map(i => [i.x, i.y]), [locked.length ? [10, 10] : [15, -15], [25, -15]]);
      assert.equal(await steps(), before + 1); if (locked.length) assert.match(await status(), /R1.*locked/);
      await page.evaluate(() => WaffleMCADPanel.toggle(false));
    }
  });
  await check("back-drilling passes over a locked via", async () => {
    const via = (id, x) => ({id, kind: "via", x, y: 10, diameter: .8, drill: .4, net: "N", layer: "Multi"}), t = (id, x, layer) => ({id, kind: "track", layer, width: .3, net: "N", points: [[x, 10], [x + 5, 10]]});
    await start("pcb", [via("v1", 10), t("t1", 10, "Top"), t("t2", 10, "Inner 1"), via("v2", 30), t("t3", 30, "Top"), t("t4", 30, "Inner 1")], ["v1"]);
    await page.evaluate(async () => { await WaffleLazy.need(["WaffleStackup"]); const h = WaffleNavHost; h.edit(() => WaffleStackup.applyPreset?.(h.doc(), "4"), "Stack"); });
    const was = await items(); await act("via-stubs", 400);
    const boxes = page.locator("dialog[open] input[aria-label^='Back-drill via']"); assert.equal(await boxes.count(), 2);
    for (let n = 0; n < 2; n++) { const box = boxes.nth(n); if (await box.isEnabled()) { await box.click(); await wait(100); if (n === 0) assert.match(await dialogStatus(), /is locked/); } }
    const now = await items();
    assert.deepEqual(now.find(i => i.id === "v1"), was.find(i => i.id === "v1")); assert.notDeepEqual(now.find(i => i.id === "v2"), was.find(i => i.id === "v2"));
  });
  await check("an imported design is added beside locked objects", async () => {
    await start("pcb", R, ["p1", "p2"]); const was = await items();
    const n = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleFolderProjectUI"]); const h = WaffleNavHost, p = h.project(), next = JSON.parse(JSON.stringify(p));
      next.documents.push({...next.documents.find(d => d.kind === "pcb"), id: "imported", name: "Imported"});
      WaffleFolderProjectUI.mergeImported({project: p}, next, h); return h.project().documents.length;
    });
    assert.equal(n, 3); assert.deepEqual(await items(), was);
  });
  await check("a restored draft brings back its own state of locked objects", async () => {
    await start("pcb", R, ["p1"]);
    const restored = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleFolderProjectUI"]); const h = WaffleNavHost, p = h.project(), d = h.doc(), previous = globalThis.WaffleFolderProject, session = {project: p};
      let restore; globalThis.WaffleFolderProject = {async open(_folder, opts) { restore = opts.restoreDraft; throw Error("captured"); }};
      try { await WaffleFolderProjectUI.open({host: {}}, {session: () => session, host: () => h, leave: () => ({ask: async () => true, cancel() {}})}).catch(() => {}); } finally { globalThis.WaffleFolderProject = previous; }
      const owner = JSON.parse(JSON.stringify(d)); owner.items[0].x = 17;
      await restore({separate: false, session, bundle: {header: {}, rows: [{id: d.id, kind: "pcb", owner}], originals: []}});
      return h.doc().items[0];
    });
    assert.deepEqual([restored.x, restored.locked], [17, true]);
  });
  await page.close();
  assert.deepEqual(failures, []);
  console.log("PASS lock scope: open fields, refusals in dialogs, copper and wires on locked objects, 3D, MCAD, back-drilling, import and draft");
}

if (require.main === module) require("../support/standalone-chromium.cjs")({channel: "chrome"}, browser => run(browser, process.argv[2]), error => { console.error(error); process.exitCode = 1; });
module.exports = run;
