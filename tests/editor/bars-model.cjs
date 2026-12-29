"use strict";
// The customisable bars model (app/shell/workbench/bars.js, headless): normalising stored values, the default
// read from the static #tools markup, unknown ids, limits, malformed data and per-kind storage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
const N = require(appFile("shell/workbench/nav-common.js")) && globalThis.WaffleNavCommon;
const B = require(appFile("shell/workbench/bars.js"));
const {SEP, LIMITS} = B;

// The markup's entries, as bars.js reads them from the DOM: [{id, scope} | {sep:true}].
const html = fs.readFileSync(appFile("index.html"), "utf8");
const bar = html.slice(html.indexOf('<div id="tools"'), html.indexOf("</div>", html.indexOf('<div id="tools"')));
const entries = [...bar.matchAll(/<span class="tool-divider"[^>]*>|<button\b([^>]*)>/g)].map(m => {
  if (!m[1]) return {sep:true};
  const attr = name => (new RegExp("\\s" + name + '="([^"]*)"').exec(m[1]) || [])[1];
  return {id:attr("data-power-net") ? "power:" + attr("data-power-net") : attr("data-action"), scope:attr("data-scope") || ""};
});

{
  // The default is the markup, per kind: scoped buttons only on their kind, separators tidied.
  assert.deepEqual(B.defaults(entries, "schematic"),
    ["select", "pan", SEP, "library", "route", "junction", "label", "power:GND", "power:VDD", "insert-palette", SEP, "measure", "comment-mode"]);
  assert.deepEqual(B.defaults(entries, "pcb"), ["select", "pan", SEP, "library", "route", "via", "polygon-pour", "label", SEP, "measure", "comment-mode"]);
  assert.deepEqual(B.defaults(entries, "drawing"),
    ["select", "pan", SEP, "drawing-view", "drawing-dim-linear", "drawing-callout", "drawing-table", "drawing-text", "drawing-line", SEP, "comment-mode"]);
  assert.deepEqual(B.defaults(entries, "panel"), ["select", "pan", SEP, "measure", "comment-mode"]);
  // Extension buttons follow, for the kinds their context allows.
  const extra = [{id:"ext.a", when:""}, {id:"ext.pcb", when:"pcb"}];
  const allows = (when, kind) => !when || when === kind;
  assert.deepEqual(B.defaults(entries, "schematic", extra, allows).slice(-2), ["comment-mode", "ext.a"]);
  assert.deepEqual(B.defaults(entries, "pcb", extra, allows).slice(-2), ["ext.a", "ext.pcb"]);
}
{
  // Malformed values are no bar at all: the editor draws the default.
  for (const bad of [null, undefined, 3, "x", [], {}, {version:2, active:{}}, {active:[]}, {active:"pcb"}, {version:"1", active:{}}])
    assert.equal(B.normalize(bad), null, JSON.stringify(bad));
  // Items keep their shape; anything else is dropped, kinds must look like kinds.
  const v = B.normalize({version:1, active:{
    pcb:["select", SEP, {face:"route", more:["route-diffpair", 7, "", "length-tune"]}, {face:3}, {more:["x"]}, "", " spaced ", "a\"b", null, ["nested"], "power:+3V3"],
    "Bad Kind":["select"], schematic:"select", drawing:[]}});
  assert.deepEqual(v, {version:1, active:{
    pcb:["select", SEP, {face:"route", more:["route-diffpair", "length-tune"]}, "power:+3V3"], drawing:[]}});
  // A missing version reads as version 1.
  assert.deepEqual(B.normalize({active:{pcb:["pan"]}}), {version:1, active:{pcb:["pan"]}});
  // Unknown ids are kept: the registry decides later whether they draw.
  assert.deepEqual(B.normalize({version:1, active:{pcb:["ext.switched-off.command", "butter.macros.alias.gone"]}}).active.pcb,
    ["ext.switched-off.command", "butter.macros.alias.gone"]);
  // One that another command replaced (keymap.js) is that command.
  const keymap = globalThis.WaffleKeymap; globalThis.WaffleKeymap = {successor:id => id === "gone" ? "now" : id};
  assert.deepEqual(B.normalize({active:{pcb:["gone", {face:"gone", more:["route", "gone"]}]}}).active.pcb, ["now", {face:"now", more:["route", "now"]}]);
  globalThis.WaffleKeymap = keymap;
}
{
  // Limits: 24 items per bar, 16 per flyout.
  const many = Array.from({length:40}, (_, i) => "cmd-" + i);
  const v = B.normalize({version:1, active:{pcb:[...many, {face:"route", more:many}]}});
  assert.equal(LIMITS.bar, 24); assert.equal(LIMITS.flyout, 16);
  assert.equal(v.active.pcb.length, 24);
  assert.equal(B.normalize({version:1, active:{pcb:[{face:"route", more:many}]}}).active.pcb[0].more.length, 16);
}
{
  // Storing: only kinds that differ from the default, nothing at all when no kind differs.
  const def = B.defaults(entries, "pcb");
  assert.equal(B.put(null, "pcb", def, def), null, "a bar equal to the default is not stored");
  const one = B.put(null, "pcb", ["select", "via"], def);
  assert.deepEqual(one, {version:1, active:{pcb:["select", "via"]}});
  const two = B.put(one, "schematic", ["select"], B.defaults(entries, "schematic"));
  assert.deepEqual(Object.keys(two.active).sort(), ["pcb", "schematic"]);
  assert.deepEqual(B.put(two, "pcb", null, def), {version:1, active:{schematic:["select"]}}, "null restores one kind");
  assert.equal(B.put({version:1, active:{pcb:["x"]}}, "pcb", def, def), null);
  // A malformed stored value is replaced, not merged.
  assert.deepEqual(B.put("garbage", "pcb", ["pan"], def), {version:1, active:{pcb:["pan"]}});
}
{
  // Extension buttons a customised bar has met: a new one joins once; a removed one stays removed.
  const def = B.defaults(entries, "pcb");
  let v = B.put(null, "pcb", ["select", "ext.a"], def, ["ext.a"]);
  assert.deepEqual(v.seen, {pcb:["ext.a"]});
  assert.deepEqual(B.newcomers(v, "pcb", ["ext.a", "ext.b"]), ["ext.b"], "a new extension button is offered once");
  v = B.put(v, "pcb", ["select", "ext.a", "ext.b"], def, ["ext.a", "ext.b"]);
  v = B.put(v, "pcb", ["select"], def, ["ext.a", "ext.b"]);
  assert.deepEqual(B.newcomers(v, "pcb", ["ext.a", "ext.b"]), [], "removed buttons stay removed");
  assert.deepEqual(B.newcomers(v, "schematic", ["ext.a"]), [], "a kind on the default bar takes extensions as the default does");
  assert.equal(B.put(v, "pcb", null, def), null, "restoring the kind forgets what it met");
  assert.deepEqual(B.normalize({version:1, active:{pcb:[]}, seen:{pcb:["a", "a", 3, "b c"], schematic:["x"]}}), {version:1, active:{pcb:[]}, seen:{pcb:["a"]}},
    "seen lists are ids, deduplicated, and only for customised kinds");
}
{
  // A full bar that has met as many buttons as it keeps: the write that cannot add a newcomer still
  // records it as met, so the next pass finds nothing to add (and writes nothing).
  const def = B.defaults(entries, "pcb"), full = Array.from({length:LIMITS.bar}, (_, i) => "cmd-" + i);
  const v = B.normalize({version:1, active:{pcb:full}, seen:{pcb:Array.from({length:64}, (_, i) => "gone." + i)}});
  assert.deepEqual(B.newcomers(v, "pcb", ["ext.late"]), ["ext.late"]);
  const next = B.put(v, "pcb", [...full, "ext.late"].slice(0, LIMITS.bar), def, ["ext.late"]);
  assert.deepEqual(next.active.pcb, full, "the full bar cannot take it");
  assert.deepEqual(B.newcomers(next, "pcb", ["ext.late"]), [], "the buttons present now are kept in the seen list first");
  assert.deepEqual(B.put(next, "pcb", next.active.pcb, def, ["ext.late"]), next, "a second pass leaves the stored value as it was");
}
{
  // Flyouts and separators.
  assert.deepEqual(B.members({face:"route", more:["a", "b"]}), ["route", "a", "b"]);
  assert.deepEqual(B.members({face:"route", more:["a", "route", "b"]}), ["a", "route", "b"], "the list may place the face");
  assert.deepEqual(B.members("route"), []);
  assert.deepEqual(B.tidy([SEP, "a", SEP, SEP, "b", SEP]), ["a", SEP, "b"]);
}
{
  // Sticky flyout faces: per kind and button; ids or provided entries; junk dropped.
  assert.deepEqual(B.cleanFaces({schematic:{select:"pan", "insert-palette":{id:"widget:todo", label:"To-do list", icon:"", group:"widgets"}, bad:3},
    pcb:{}, drawing:"x", nope:{"a b":"c"}}),
    {schematic:{select:"pan", "insert-palette":{id:"widget:todo", label:"To-do list", icon:"", group:"widgets"}}});
  assert.deepEqual(B.cleanFaces("[]"), {});
}
{
  // A markup tool advertises a flyout (corner mark, aria-haspopup, "hold for more") on a document kind only where its
  // built-in group has two rows or more for that kind (app/shell/workbench/active-bar.js). A group the markup names
  // that is not built in is a drawing's own (drawing tools only) or one a module provides (Widgets, schematic only).
  // The tools the bar shows on each kind come from the markup's data-scope; titles() runs on a
  // stand-in for the page that holds those buttons.
  const tools = [...bar.matchAll(/<button\b([^>]*)>/g)].map(m => {
    const attrs = Object.fromEntries([...m[1].matchAll(/\s([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    const dataset = Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith("data-"))
      .map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v]));
    const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
    return {id:dataset.action, group:dataset.toolGroup, scope:dataset.scope || "", dataset, title:attrs.title || "",
      classList:{contains:c => classes.has(c), toggle:(c, on) => (on ? classes.add(c) : classes.delete(c), on), add:c => classes.add(c), remove:c => classes.delete(c)},
      getAttribute:k => k in attrs ? attrs[k] : null, setAttribute:(k, v) => { attrs[k] = String(v); }, removeAttribute:k => { delete attrs[k]; }};
  }).filter(t => t.group);
  const page = {readyState:"loading", addEventListener() {}, body:{dataset:{}}, querySelector:() => null,
    querySelectorAll:sel => sel.includes(".menubar") ? [] : tools.filter(t => sel.includes("data-tool-group") ? t.group : t.id)};
  const saved = {document:globalThis.document, nav:globalThis.WaffleNavCommon, keymap:globalThis.WaffleKeymap};
  globalThis.document = page;
  globalThis.WaffleNavCommon = {commandName:N.commandName, shortcutTitle:(b, title) => { b.title = title; }};
  delete globalThis.WaffleKeymap;
  require(appFile("shell/workbench/active-bar.js"));
  const A = globalThis.WaffleActiveBar, advertised = {};
  for (const kind of ["schematic", "pcb", "drawing", "panel"]) {
    page.body.dataset.kind = kind;
    A.titles();
    const shown = tools.filter(t => N.inScope(t.scope, kind));
    advertised[kind] = shown.filter(t => t.getAttribute("aria-haspopup") === "menu").map(t => t.id);
    for (const t of shown) {
      const on = t.getAttribute("aria-haspopup") === "menu";
      assert.equal(t.classList.contains("has-flyout"), on, `${t.id} on ${kind}: its corner mark follows aria-haspopup`);
      if (t.id !== "route" && t.id !== "label") assert.equal(/hold for more/.test(t.title), on, `${t.id} on ${kind}: "${t.title}"`);
    }
  }
  // Panel documents: Place component and Net label hold only Component, Draw wire holds nothing (Junction is a
  // schematic tool). Widgets (insert-palette) and the drawing tools are groups their modules provide.
  assert.deepEqual(advertised.panel, ["select", "pan", "measure"], "on a panel document only groups with two rows or more advertise a flyout");
  assert.deepEqual(advertised.schematic, ["select", "pan", "library", "route", "junction", "label", "insert-palette", "measure"]);
  assert.deepEqual(advertised.pcb, ["select", "pan", "library", "route", "via", "polygon-pour", "label", "measure"]);
  for (const t of tools.filter(t => !A.GROUPS[t.group])) assert.ok(["drawing", "schematic"].includes(t.scope), t.id + " names a group it does not own");
  for (const kind of ["schematic", "pcb", "drawing", "panel"]) for (const t of tools.filter(t => A.GROUPS[t.group])) {
    const rows = A.rows(t.group, kind).length;
    assert.equal(A.flyout(t.group, kind), rows > 1, `${t.id} on ${kind}: ${rows} row(s)`);
  }
  globalThis.document = saved.document; globalThis.WaffleNavCommon = saved.nav;
  if (saved.keymap) globalThis.WaffleKeymap = saved.keymap;
}
console.log("bars model: ok");
