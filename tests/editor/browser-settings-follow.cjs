"use strict";
// A setting is one thing, wherever it is shown. Window B changes settings while window A shows them:
//   1. every panel, card and dialog open in A shows what a window opened later shows, and so it does after its own
//      switches were pressed (they store what they show);
//   2. so does every tick of the menus, before its command is used in that window;
//   3. and what the ticks stand for: the minimap, the cross-references on a sheet, live pours;
//   4. and none of it takes away what is being typed: the field keeps its text and the focus, and the design is as it was.
// Run: node tests/editor/browser-settings-follow.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {isDeepStrictEqual} = require("node:util");

// Each surface: how it opens (in the page), where it is, and what the other window changes.
const card = async tab => { if (!globalThis.WaffleViewConfig?.isOpen()) WaffleNavHost.act("view-config"); while (!document.querySelector(".vc-panel .ui-tab")) await new Promise(r => setTimeout(r, 20)); [...document.querySelectorAll(".vc-panel .ui-tab")].find(n => n.textContent === tab).click(); };
const SURFACES = {
  "Snap options": {open:() => WaffleNavHost.act("snap-options"), root:".pcb-edit-snap-pop", change() { WafflePrefs.set({"pcb.snapGrid":false, "pcb.snapObjects":false, "pcb.snapRadius":21}); WafflePCBEdit.setSnap("vias", false); }},
  "Selection filter": {open() {}, root:"#selection-filter", change() { for (const kind of ["tracks", "vias"]) document.querySelector(`#selection-filter [data-selection-kind=${kind}]`).click(); }},
  "Board connectivity": {open:() => WaffleNavHost.act("connectivity"), root:"dialog[open]", change:() => WaffleNavHost.act("unrouted")},
  "Software update": {open:() => WaffleNavHost.act("check-updates"), root:"dialog[open]", change:() => WafflePrefs.set("general.updateCheck", true)},
  "Workspace layouts": {open:() => WaffleNavHost.act("layout-manage"), root:"dialog[open]", change:() => WafflePrefs.set({"general.layoutByKind":true, "workbench.layouts":{Mine:WafflePrefs.get("workbench.layout") || {}}})},
  "Collaboration": {open:() => WaffleNavHost.act("collab-status"), root:"dialog[open]", change:() => WafflePrefs.set("collab.displayName", "Grace")},
  "View configuration, layers": {open:card, tab:"Layers and colours", root:".vc-panel", change() { WafflePCBAppearance.setColor("Top", "#123456"); WafflePCBAppearance.setLayerOpacity("Top", .5); }},
  "View configuration, options": {open:card, tab:"View options", root:".vc-panel", change() { WafflePCBAppearance.setOpacity("track", .4); WaffleTheme.set({canvas:{follow:false}}); }},
  // It is there while something is placed, and goes with the next click.
  "Placement": {sheet:true, open() { WaffleNavHost.act("label"); }, key:"Tab", root:".sp-pop"}
};
// Fields with a value half typed, each in a window of its own while the others change every setting.
const TYPED = {
  "Properties of a via": {select:"v1", root:"#inspector", field:'[aria-label="X (mm)"]'},
  "Properties of a port": {sheet:true, select:"p1", root:"#inspector", field:'[aria-label="Name"]'},
  "Snap distance": {...SURFACES["Snap options"], field:'[aria-label="Snap distance in pixels"]'},
  "Display name": {...SURFACES.Collaboration, field:"input[maxlength='64']"}
};
// Ticks that are no stored setting: the view, what a window has open, and what belongs to the document.
const OF_THE_WINDOW = /^(?:view-|grid$|comment|rooms-show|gerber-overlay|route-corridor|split-follow|zen-mode|frame-monitor|dfa-live|sch-hop-overs|selection-memory|messages|calculators|pour-manager|pcb-list|components-panel|library-panel|scripting-console|butter\.|toggle-|z-clearance-overlay$|agent-toggle$)|-panel$/;
// Tools that keep their own setting and read it when they start (prefs-storage.js): a later window shows it, an open one does not.
const READ_AT_START = new Set(["net-colours", "cross-select", "drc-online"]);

module.exports = async browser => {
  const context = await browser.newContext({viewport:{width:1400, height:900}, reducedMotion:"reduce"}), errors = [], failed = [];
  await context.route(/^https?:/, r => r.abort());
  const show = (page, kind) => page.evaluate(kind => { const H = WaffleNavHost; H.selectDocument(H.project().documents.find(d => d.kind === kind).id); H.canvas().focus(); }, kind);
  const open = async () => {
    const page = await context.newPage(); page.setDefaultTimeout(8000); page.on("pageerror", e => errors.push(e.message));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href); await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async () => {
      WafflePref.set("general.startPage", "never"); globalThis.WaffleStartPage?.close?.();
      const p = Waffle.project("Settings"), port = (id, x, text = "SIG") => ({id, kind:"port", x, y:20, text, io:"input", width:10, angle:0});
      // The ports left and right of p1 keep its cross-reference in view.
      const sheet = p.documents.find(d => d.kind === "schematic"); sheet.items = [port("left", 20, "L"), port("p1", 80), port("right", 140, "R")];
      p.documents.find(d => d.kind === "pcb").items = [{id:"v1", kind:"via", x:10, y:10, diameter:.6, drill:.3, net:"A"}];
      p.documents.push({...structuredClone(sheet), id:"sheet2", name:"Second", items:[port("p2", 40)]});
      await WaffleNavHost.replaceProject(p, {force:true, dirty:false}); await WaffleLazy.need(["WafflePrefs", "WafflePCBEdit", "WaffleChannelTabs", "WafflePolygonPour"]);
    });
    await show(page, "pcb"); await page.waitForFunction(() => document.querySelector("#selection-filter")); return page;
  };
  const show1 = async (page, S) => {
    await show(page, S.sheet ? "schematic" : "pcb"); await (S.select ? page.evaluate(id => WaffleNavHost.select([id]), S.select) : page.evaluate(S.open, S.tab));
    if (S.key) { await page.waitForFunction(() => WaffleNavHost.tool() !== "select"); await page.mouse.move(700, 450); await page.evaluate(() => WaffleNavHost.canvas().focus()); await page.keyboard.press(S.key); }
    await page.locator(S.root).first().waitFor({state:"attached"}); await page.waitForTimeout(250);
  };
  const fields = (page, S) => page.evaluate(root => [...document.querySelector(root).querySelectorAll("input,select,button[aria-pressed],.ui-segment,.vc-swatch,.ui-row-title")].map(n =>
    [n.getAttribute("aria-label") || (n.labels?.[0] || n).textContent, n.type === "checkbox" ? n.checked : n.getAttribute("aria-pressed") ?? n.getAttribute("aria-checked") ?? n.value].join(": ")), S.root);
  const close = async page => { await page.evaluate(() => { document.querySelectorAll("dialog[open]").forEach(d => d.close()); globalThis.WaffleViewConfig?.close(); }); await page.keyboard.press("Escape"); await page.evaluate(() => WaffleNavHost.act("select")); };
  // As the user sees them, with a menu opened.
  const ticks = async page => { const menu = page.locator('.work-menu[data-menu="view"] > summary'); await menu.click(); await menu.click(); return page.evaluate(() => Object.fromEntries([...document.querySelectorAll(".menu-items [data-checkable]")].map(n => [n.dataset.action, n.getAttribute("aria-checked")]))); };
  const same = async (name, get, want) => {
    let is; for (let k = 0; k < 15; k++) { is = await get(); if (isDeepStrictEqual(is, want)) return; await new Promise(r => setTimeout(r, 100)); }
    try { assert.deepEqual(is, want); } catch (e) { failed.push(name); console.log("FAIL " + name + ": " + e.message); }
  };
  const typing = [], held = ({page, field}) => page.evaluate(field => { const n = document.querySelector(field); return {text:n?.value, focus:!!n && n === document.activeElement, design:JSON.stringify(WaffleNavHost.project().documents)}; }, field);
  const type = async (name, S) => {
    const page = await open(), field = S.root + " " + S.field; await show1(page, S); const design = (await held({page, field})).design;
    await page.locator(field).fill("7"); await page.waitForTimeout(100); typing.push({name, page, field, want:{text:"7", focus:true, design}});
  };
  const keepsTyped = async after => {
    for (const t of [...typing]) { const is = await held(t); if (isDeepStrictEqual(is, t.want)) continue; typing.splice(typing.indexOf(t), 1); failed.push(t.name); console.log("FAIL " + t.name + ", half typed, after " + after + ": " + JSON.stringify({...is, design:is.design === t.want.design})); }
  };
  try {
    for (const [name, S] of Object.entries(TYPED)) await type(name, S);
    const A = await open(), B = await open(), last = {}, before = await ticks(A);
    for (const [name, S] of Object.entries(SURFACES)) if (S.change) {
      await show1(A, S);
      const was = await fields(A, S); await B.evaluate(S.change); await show1(B, S);
      const now = await fields(B, S); assert.notDeepEqual(now, was, name + " shows what changed");
      await same(name + ", changed in the other window", () => fields(A, S), now); await keepsTyped(name); await close(B); await close(A);
    }
    // (In a pass of their own: a window that changed something in the last second keeps its own change, theme.js.)
    for (const [name, S] of Object.entries(SURFACES)) {
      await show1(A, S);
      for (const box of await A.locator(S.root).first().locator("input[type=checkbox]:enabled").all()) if (await box.isVisible()) await box.click();
      last[name] = await fields(A, S); await keepsTyped("the switches of " + name); await close(A);
    }
    const C = await open();
    for (const [name, S] of Object.entries(SURFACES)) { await show1(C, S); await same(name + ", in a window opened after its switches were pressed", () => fields(C, S), last[name]); await close(C); }
    await C.close();

    const stored = Object.keys(before).filter(a => !OF_THE_WINDOW.test(a)), start = await ticks(B); await show(A, "schematic"); await A.evaluate(() => WaffleNavHost.act("fit")); await A.waitForTimeout(800);
    // The drawn sheet: nothing else moves here, so only a redraw for the setting changes the picture.
    const picture = () => A.evaluate(() => WaffleNavHost.canvas().toDataURL()), drawn = await picture();
    await B.evaluate(() => WaffleNavHost.act("sch-cross-refs"));
    await same("the cross-references on the open sheet", async () => (await picture()) !== drawn, true); await B.evaluate(() => WaffleNavHost.act("sch-cross-refs"));
    const effects = page => page.evaluate(() => ({minimap:!!globalThis.WaffleMinimap?.isOpen(), pours:WafflePolygonPour.live.mode()}));
    for (const a of stored) { await B.evaluate(a => WaffleNavHost.act(a), a); await B.waitForTimeout(80); }
    await B.waitForTimeout(600); await keepsTyped("the menu entries"); const D = await open(); await D.waitForTimeout(600); const later = await ticks(D);
    assert.deepEqual(stored.filter(a => later[a] === start[a]), [], "each is stored");
    const without = t => Object.fromEntries(stored.filter(a => !READ_AT_START.has(a)).map(a => [a, t[a]]));
    await same("the ticks of a window opened later", async () => Object.fromEntries(stored.map(a => [a, later[a]])), Object.fromEntries(await ticks(B).then(t => stored.map(a => [a, t[a]]))));
    await same("the ticks of the other open window", async () => without(await ticks(A)), without(later));
    assert.equal(await D.evaluate(() => globalThis.WaffleTiming?.always()), true, "Timing vision, left on, colours a board from the start");
    await show(D, "schematic"); await D.waitForTimeout(500); await same("what the ticks stand for", () => effects(A), await effects(D));
    // No preference is an edit of what is open in another window (hop-overs are the open sheet's own).
    const flipped = await B.evaluate(() => { const flip = Object.fromEntries(Object.entries(WafflePrefs.get()).filter(([k, v]) => typeof v === "boolean" && !k.startsWith("butter.")).map(([k, v]) => [k, !v])); WafflePrefs.set(flip); return Object.keys(flip); });
    assert.ok(flipped.includes("schematic.hopOvers")); await B.waitForTimeout(600); await keepsTyped("every switch in Preferences");
    assert.deepEqual([...failed, ...errors.map(e => "page error: " + e)], []);
    console.log("PASS settings follow: " + Object.keys(SURFACES).length + " open surfaces and " + stored.length + " menu ticks, in two windows and in one opened later, and " + typing.length + " half-typed fields");
  } finally { await context.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless:true, channel:"chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
