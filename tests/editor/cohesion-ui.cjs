"use strict";
// Schematic ↔ PCB cohesion in the real editor DOM:
// one word per concept (Component, Comment, Rotation), the same Properties behaviour in both
// editors (Locked with the same guard, multi-object editing with <varies>, the Parameters grid),
// Tab while placing docks the placement form in the Properties pane, and click-only insight cards.
// Node: node tests/editor/cohesion-ui.cjs (LinkeDOM, as tests/integration/integration.cjs).
const assert = require("node:assert/strict");
const {setup} = require("../integration/integration.cjs");

async function run() {
  const {window, document} = await setup();
  const step = () => new Promise(done => setTimeout(done, 8));
  async function until(fn, what, timeout = 3500) { const end = Date.now() + timeout; while (!fn()) { if (Date.now() > end) assert.fail(what + "; status = " + document.getElementById("status").textContent); await step(); } }
  const H = globalThis.WaffleNavHost, $ = s => document.querySelector(s), inspector = () => $("#inspector");
  const label = text => inspector().querySelector('[aria-label="' + text + '"]');
  const change = (input, value) => { input.value = value; input.dispatchEvent(new window.Event("change", {bubbles: true})); };
  const sheet = () => H.project().documents.find(d => d.kind === "schematic"), board = () => H.project().documents.find(d => d.kind === "pcb");
  const parts = d => d.items.filter(i => i.kind === "part");
  let passed = 0;
  const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };

  await test("Place › Component is one menu item in both editors, and the context menu names it the same", async () => {
    const items = [...document.querySelectorAll('[data-menu="place"] [data-action="library"]')];
    assert.equal(items.length, 1); assert.equal(items[0].textContent, "Component"); assert.equal(items[0].dataset.scope, undefined);
    assert.ok(!document.querySelector('[data-menu="place"]').textContent.includes("Part…"));
    for (const kind of ["schematic", "pcb"]) {
      const place = globalThis.WaffleContextMenu.labels(kind).filter(e => e.type === "canvas" && e.action === "library");
      assert.deepEqual(place.map(e => e.label), ["Component"], kind + " context menu");
    }
    const button = $('#tools [data-action="library"]');
    assert.equal(button.getAttribute("aria-haspopup"), "menu");
    const bar = globalThis.WaffleActiveBar.GROUPS[button.dataset.toolGroup];
    for (const a of ["sch-power", "sch-port", "sch-text"]) assert.ok(bar.some(([action, , scope]) => action === a && scope === "schematic"), a + " on the schematic Active Bar");
  });

  H.selectDocument(sheet().id);
  const [a, b] = parts(sheet());
  await test("a schematic component shows Comment, Rotation (°), Show comment and Locked, as on the board", async () => {
    H.select([a.id]);
    await until(() => label("Locked"), "Locked on a schematic component");
    assert.equal(label("Comment").value, a.value || "");
    assert.ok(label("Rotation (°)"), "Rotation (°)"); assert.ok(label("Show comment")); assert.equal(label("Value"), null); assert.equal(label("Show value"), null);
  });

  await test("locking a schematic component refuses Delete silently with padlock cue, status hint and singular unlock grammar", async () => {
    H.select([a.id]); await until(() => label("Locked"), "Locked");
    label("Locked").checked = true; label("Locked").dispatchEvent(new window.Event("change", {bubbles: true}));
    assert.equal(sheet().items.find(i => i.id === a.id).locked, true);
    H.select([a.id]);
    $('[data-action="delete"]').click();
    assert.equal($("dialog.pcb-edit-lock[open]"), null, "no Locked objects modal dialog opens");
    assert.match(document.getElementById("status").textContent, /is locked — unlock in Inspector/);
    assert.ok(sheet().items.some(i => i.id === a.id), "Delete keeps the locked component");
    H.act("unlock");
    assert.equal(document.getElementById("status").textContent, "1 object unlocked.");
    assert.notEqual(sheet().items.find(i => i.id === a.id).locked, true);
    H.act("lock");
    assert.equal(document.getElementById("status").textContent, "1 object locked.");
    H.act("undo"); H.act("undo"); H.act("undo");
    assert.notEqual(sheet().items.find(i => i.id === a.id).locked, true);
  });

  await test("a schematic multi-selection edits shared fields with <varies>, in one undo step", async () => {
    H.select([a.id, b.id]);
    await until(() => [...inspector().querySelectorAll("h3")].some(h => h.textContent.startsWith("Components · 2")), "Components · 2 section");
    const comment = label("Comment");
    if (a.value !== b.value) { assert.equal(comment.value, ""); assert.equal(comment.placeholder, "<varies>"); }
    assert.ok(label("Rotation (°)")); assert.ok(label("Locked")); assert.equal(label("Side"), null, "no board side on a sheet");
    const before = [a.value, b.value];
    change(comment, "SHARED");
    assert.deepEqual(parts(sheet()).filter(p => p.id === a.id || p.id === b.id).map(p => p.value), ["SHARED", "SHARED"]);
    H.act("undo");
    assert.deepEqual([a.id, b.id].map(id => sheet().items.find(i => i.id === id).value), before);
    // Mixed kinds: chips narrow the selection, as on the board.
    const wire = sheet().items.find(i => i.kind === "wire");
    if (wire) {
      H.select([a.id, wire.id]);
      await until(() => inspector().querySelector(".pcb-edit-chips"), "kind chips");
      assert.deepEqual([...inspector().querySelectorAll(".pcb-edit-chips .pcb-edit-chip")].map(c => c.textContent).sort(), ["Components (1)", "Wires (1)"]);
    }
  });

  // A name that cannot be empty: the field shows it again, and the object keeps it.
  const keepsName = (id, key) => {
    const field = ["Text", "Net", "Name", "Designator"].map(label).find(Boolean), was = sheet().items.find(i => i.id === id)[key];
    assert.equal(field.value, was, id + ": shown");
    change(field, " ");
    assert.equal(field.value, was, id + ": shown after an empty entry"); assert.equal(sheet().items.find(i => i.id === id)[key], was, id + ": kept");
  };

  await test("one object and several of its kind show the shared properties in one order, by one name, with one control", async () => {
    // Each row: its name, its control and the words of its choices, by value.
    const rows = () => [...inspector().querySelectorAll(".ui-prop-row")].map(row => {
      const input = row.querySelector("input,select,textarea"), name = row.querySelector("span").textContent;
      return input && {name, control: input.tagName + (input.type === "checkbox" ? " switch" : ""),
        words: new Map([...input.querySelectorAll("option")].map(o => [o.getAttribute("value"), o.textContent]))};
    }).filter(Boolean);
    const alike = async (kind, ids) => {
      H.select([ids[0]]); H.flushChrome();
      await until(() => label("Locked"), kind + ": one");
      const one = rows(), said = [...inspector().querySelectorAll(".ui-prop-row :is(input,select,textarea)")].map(input => input.getAttribute("aria-label"));
      assert.deepEqual(said.filter((name, k) => said.indexOf(name) !== k), [], kind + ": no property twice");
      if (["netlabel", "label", "power", "port", "offsheet"].includes(kind)) keepsName(ids[0], "text"); else if (kind === "sheetsymbol") keepsName(ids[0], "name");
      H.select(ids); H.flushChrome();
      await until(() => label("Locked") && /· 2/.test(inspector().textContent), kind + ": two");
      // Locked ends the object's own rows. For one via the Via Stack section, with Diameter and Drill, follows it.
      const both = rows(), names = both.map(r => r.name).filter(name => name !== "Locked" && one.some(r => r.name === name));
      assert.ok(names.length > 1, kind + ": shared rows"); assert.equal(both.at(-1).name, "Locked", kind + ": Locked ends the list");
      for (const name of names) {
        const [x, y] = [one, both].map(list => list.find(r => r.name === name));
        assert.equal(y.control, x.control, kind + ": " + name);
        for (const [value, text] of y.words) if (x.words.has(value)) assert.equal(text, x.words.get(value), kind + ": " + name + " " + value);
      }
      assert.deepEqual(one.map(r => r.name).filter((name, k, all) => names.includes(name) && all.indexOf(name) === k), names, kind + ": order");
      const at = names.indexOf("X");
      if (at >= 0) assert.ok(names.slice(0, at).every(name => name === "Comment"), kind + ": its place comes first");
    };
    await globalThis.WaffleLazy.need("WafflePCBSelectionInspector");
    const make = globalThis.WaffleSchObjects.make, kinds = ["power", "port", "offsheet", "sheetsymbol", "noerc", "compilemask", "blanket", "directive"], plain = ["netlabel", "label", "junction", "busentry"];
    H.edit(() => { for (const kind of [...kinds, ...plain]) for (const k of [0, 1]) {
      const at = [100 + 20 * k, 100], text = "T" + k;
      sheet().items.push({...(kinds.includes(kind) ? make(kind, at, {text}) : {kind, x: at[0], y: at[1], text}), id: "one-order-" + kind + k});
    } });
    await alike("component", [a.id, b.id]);
    for (const kind of [...kinds, ...plain]) await alike(kind, [0, 1].map(k => "one-order-" + kind + k));
    H.act("undo");
    H.selectDocument(board().id);
    for (const kind of ["track", "via", "part", "label"]) {
      const ids = board().items.filter(i => i.kind === kind && i.layer !== "Keepout").slice(0, 2).map(i => i.id);
      if (ids.length === 2) await alike("board " + kind, ids);
    }
    H.selectDocument(sheet().id);
  });

  await test("a board component shows the schematic's Parameters grid read-only, with Edit on Sheet", async () => {
    H.selectDocument(board().id);
    const p = parts(board())[0]; H.select([p.id]);
    await until(() => [...inspector().querySelectorAll("summary")].some(s => s.textContent.startsWith("Parameters")), "Parameters disclosure");
    const d = [...inspector().querySelectorAll("details")].find(x => x.querySelector("summary").textContent.startsWith("Parameters"));
    d.open = true; d.ontoggle?.(); d.dispatchEvent(new window.Event("toggle"));
    const editOnSheet = () => [...d.querySelectorAll("button")].find(button => button.textContent === "Edit on Sheet ↗");
    await until(editOnSheet, "Parameters body with Edit on Sheet");
    const grid = d.querySelector(".sch-param-grid");
    if (grid) for (const input of grid.querySelectorAll("input")) assert.ok(input.readOnly || input.disabled, "read-only " + input.getAttribute("aria-label"));
    assert.equal(editOnSheet().type, "button");
    assert.ok(label("Comment") && label("Rotation (°)") && label("Show comment"), "the same field names on the board");
  });

  await test("Tab while placing on a sheet docks the placement form at the top of Properties", async () => {
    H.selectDocument(sheet().id);
    const def = H.project().library.find(d => d.symbol);
    globalThis.WaffleSchPlace.beginPart(def);
    const ctx = {tool: () => "place", pending: () => def, project: () => H.project(), doc: () => H.doc(), draw() {}, info() {}, canvas: $("#canvas")};
    assert.equal(globalThis.WaffleSchPlace.popover(ctx), true);
    // (the first one of a session waits for the UI kit, #563)
    await until(() => inspector().firstElementChild?.classList.contains("sp-docked"), "docked in #inspector");
    const form = inspector().firstElementChild;
    assert.equal(form.getAttribute("role"), "region");
    assert.ok(form.querySelector('[aria-label="Comment"]'));
    assert.equal(globalThis.WaffleSchPlace.isOpen(), true);
    H.select([]); H.flushChrome(); // a Properties refresh replaces it (Properties is drawn when the task ends, or on request)
    assert.equal(globalThis.WaffleSchPlace.isOpen(), false);
    globalThis.WaffleSchPlace.closePopover();
  });

  await test("one List panel: SCH List on a sheet, PCB List on a board, with domain columns", async () => {
    H.selectDocument(sheet().id);
    globalThis.WafflePCBList.open({scope: "all"});
    const panel = $(".pl-panel"), heads = () => [...panel.querySelectorAll("thead th")].map(th => th.textContent.replace(/ \(.*\)$/, ""));
    assert.equal(panel.querySelector("h2").textContent, "SCH List");
    assert.ok([...panel.querySelectorAll('[aria-label="Object kind"] option')].some(o => o.textContent === "Wires"));
    // The sheet's own Net column (#334) replaces the board's: one Net heading, the schematic net.
    assert.ok(heads().includes("Comment") && !heads().includes("Layer") && heads().filter(h => h === "Net").length === 1, heads().join(","));
    const keys = globalThis.WafflePCBList.columns().map(f => f.key);
    assert.ok(keys.includes("schNet") && !keys.includes("net"), keys.join(","));
    assert.ok(panel.querySelectorAll("tbody tr").length > 0 || globalThis.WafflePCBList.rows(H.doc(), H.defs()).length > 0);
    H.selectDocument(board().id);
    await until(() => panel.querySelector("h2").textContent === "PCB List", "PCB List title on the board");
    await until(() => heads().includes("Layer"), "board columns");
    globalThis.WafflePCBList.toggle(false);
    assert.equal($('#sub-window-panels [data-action="pcb-list"]').dataset.scope, undefined, "Window › Panels › List serves both editors");
  });

  await test("Design Insights cards open on click only by default (no hover pop-ups)", async () => {
    assert.equal(globalThis.WaffleInsightsUI.expandOnHover(), false);
    globalThis.WafflePref?.set?.("insights.expand", "hover");
    assert.equal(globalThis.WaffleInsightsUI.expandOnHover(), globalThis.WafflePref ? true : false);
    globalThis.WafflePref?.set?.("insights.expand", "click");
  });

  console.log("PASS cohesion-ui: " + passed + " checks");
}
require("../support/async-suite.cjs")(run, {exit: true});
