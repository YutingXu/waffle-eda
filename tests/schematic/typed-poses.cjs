"use strict";
// A typed place, rotation, mirror or size on a sheet follows the rules of a drag whatever the route: Properties (one and
// several), the List, a live value, edit_components, the scripting API and the resize grip give the same sheet, the
// lines follow and the nets stay, or nothing changes and the reason is told. A sweep over random sheets holds every
// typed edit to that, and every wire a script draws to its dots (issue 862). Then the API's layer on a board component
// (issue 631).
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {load, defsOf} = require("./support/helpers.cjs");
load(["model", "parts", "source-file", "format-2-codec", "sch-objects", "sch-harness", "hierarchy", "pcb-appearance", "stackup", "viastack",
  "wire-edit", "auto-wire", "edit-selection", "sch-place", "sheet-sync", "paste-special", "pcb-edit", "pcb-list", "rules", "project-rules", "note-fields", "calculation-intent", "calculation-core",
  "query-fields", "calculators", "calculation-helpers", "calculation-records", "calculation-graph", "calculation-design", "calculations", "numeric-fields",
  "legacy-command-contract", "commands-headless", "erc", "proposal", "commit", "headless-keeper", "atrium-api", "ai"]);
let AI;
globalThis.WaffleButter = {register: (feature, commands) => { AI = commands; }};
load(["ai-service"]);
const A = Waffle, S = WaffleSchObjects, N = WaffleNumericFields, E = WafflePCBEdit, WE = WaffleWireEdit, G = 2.54;
const R = WaffleParts.catalogue.find(d => d.id === "std-r");
let checks = 0;
const failed = [];
async function check(name, fn) { checks++; try { await fn(); } catch (e) { failed.push(name + ": " + String(e.message).split("\n").slice(0, 12).join(" ")); } }

// ------------------------------------------------------------------ the routes
const host = s => {
  const h = {said: "", steps: 0, doc: () => s.sch, defs: () => s.defs, project: () => s.p, selection: () => [], info: m => { h.said = m; }, followDesignators: () => [],
    edit(fn) { h.steps++; fn(); return true; }};
  return h;
};
const told = fn => { try { fn(); return ""; } catch (e) { return e.message; } };
const LIST = {x: "x", y: "y", angle: "rotation", mirror: "mirrored", w: "w", h: "h"}, sizes = key => key === "w" || key === "h";
const ROUTES = {
  Properties(s, id, key, value) { const h = host(s); E.setField(h, [s.at(id)], key, value); return h.said; },
  List(s, id, key, value) { return E.resultText(WafflePCBList.apply(s.sch, s.defs, [id], LIST[key], key === "mirror" ? "Yes" : String(value), {unit: "mm"})); },
  async "live value"(s, id, key, value) {
    if (key === "mirror") return null;
    const target = {scope: "item", documentId: s.sch.id, itemId: id, path: [key]}, unit = key === "angle" ? "deg" : "mm";
    const r = await N.evaluate("=" + value + " " + unit, {unit, storageUnit: unit, target}, {project: s.p});
    N.remember(s.p, target, r.entry);
    s.p.numericExpressions = A.clone(s.p.numericExpressions); // as read from a file: not evaluated yet
    const live = N.attachHost({project: () => s.p, revision: () => 0, on: () => {}, derive: fn => fn()});
    live.inspect(target);
    for (let n = 0; n < 200 && (live.queued || live.pending.size || live.batch); n++) await Promise.resolve();
    return N.issue(s.p, target)?.message || "";
  },
  edit_components(s, id, key, value) {
    return s.at(id).kind !== "part" ? null : told(() => WaffleCommandsHeadless.run(s.p, "edit_components", {document_id: s.sch.id, changes: [{component_id: id, [key]: value}]}));
  },
  // (A script writes a size as it is.)
  "API update"(s, id, key, value) { return sizes(key) ? null : told(() => WaffleAPI.applyOps(s.p, [{op: "update", id, set: {[key]: value}}], s.sch.id)); },
  "API transform"(s, id, key, value) {
    return s.at(id).kind !== "part" || key === "mirror" || sizes(key) ? null : told(() => WaffleAPI.applyOps(s.p, [{op: "transform", id, set: {[key]: value}}], s.sch.id));
  },
  "API move"(s, id, key, value) {
    if (key !== "x" && key !== "y") return null;
    return told(() => WaffleAPI.applyOps(s.p, [{op: "move", id, dx: 0, dy: 0, ["d" + key]: value - s.at(id)[key]}], s.sch.id));
  },
  grip(s, id, key, value) {
    if (!sizes(key)) return null;
    const i = s.at(id), k = key === "w" ? 0 : 1, {at} = S.grips(i).find(g => (key === "w" ? g.u : g.v) === 1 && (key === "w" ? g.v : g.u) === .5);
    const size = S.resizeAt(i, at, .1, s.sch, s.defs), beforePolys = WE.wireSnapshot(s.sch, s.defs, [i]), by = value - i[key];
    for (const part of [.5, 2, 1]) size.move(at.map((v, n) => n === k ? v + by * part : v), s.sch.grid);
    const why = size.conflict();
    if (why) size.cancel(); else { size.finish(); WE.finish(s.sch, s.defs, size.affected, {beforePolys}); }
    return why;
  }
};

// ------------------------------------------------------------------ the sheets
const part = (id, x, y, more) => ({id, kind: "part", def: R.id, ref: id.toUpperCase(), value: "1k", x: x * G, y: y * G, ...more});
const wire = (id, ...points) => ({id, kind: "wire", points: points.map(p => p.map(v => +(v * G).toFixed(6)))});
const named = (kind, id, x, y, text) => ({...S.make(kind, [x * G, y * G], {text}), id});
const sheetOf = items => {
  const p = A.project("Typed", [R]), sch = p.documents.find(d => d.kind === "schematic");
  sch.grid = G / 2; sch.items = A.clone(items);
  return {p, sch, defs: defsOf(p), at: id => sch.items.find(i => i.id === id)};
};
// A resistor's pins are 2 steps from its centre.
const between = [part("a", 10, 10), part("b", 22, 10), wire("w", [12, 10], [20, 10]), wire("v", [8, 10], [4, 10]), {id: "n", kind: "netlabel", x: 4 * G, y: 10 * G, text: "IN"}];
const connector = {...S.make("harnessconnector", [8 * G, 8 * G], {w: 8 * G, h: 6 * G, harnessType: "SPI", side: "right", offset: 3 * G, entries: ["clk", "cs"].map((id, n) => ({id, name: id.toUpperCase(), side: "left", offset: (n + 1) * G, io: "input"}))}), id: "a"};
const symbol = {...S.make("sheetsymbol", [10 * G, 10 * G], {name: "S"}), id: "a", sheet: "child", w: 10 * G, h: 8 * G, entries: [["l", "left", 2], ["r", "right", 2], ["q", "right", 4], ["d[0..3]", "right", 6]].map(([name, side, at]) => ({id: name[0], name, side, offset: at * G, io: "unspecified"}))};
const sized = [symbol, part("b", 30, 12), part("c", 30, 14), wire("w", [10, 12], [4, 12]), wire("u", [20, 12], [28, 12]), wire("v", [20, 14], [28, 14]), {...wire("t", [20, 16], [24, 16]), kind: "bus"}];
const SHEETS = {
  "wired resistor": {items: between, id: "a", set: [["angle", 90], ["angle", 180], ["angle", 270], ["mirror", true], ["x", 11 * G], ["x", 5 * G], ["y", 14 * G], ["y", 3 * G]]},
  "turned resistor": {items: [part("a", 10, 10, {angle: 90}), wire("w", [10, 12], [20, 12]), wire("v", [10, 8], [4, 8])], id: "a", set: [["angle", 0], ["angle", 270], ["mirror", true], ["x", 14 * G]]},
  "pin to pin": {items: [part("a", 10, 10), part("b", 14, 10)], id: "a", set: [["y", 14 * G], ["angle", 90], ["x", 6 * G]]},
  "tag on a pin": {items: [part("a", 10, 10), named("power", "g", 12, 10, "GND"), wire("v", [8, 10], [4, 10])], id: "a", set: [["angle", 180], ["angle", 90], ["y", 12 * G]]},
  "onto another net": {items: [...between, part("c", 10, 20), wire("u", [12, 20], [20, 20])], id: "a", set: [["y", 20 * G]], refused: true},
  "power port": {items: [named("power", "a", 4, 4, "GND"), wire("w", [4, 4], [12, 4])], id: "a", set: [["x", 2 * G], ["y", 9 * G]]},
  port: {items: [named("port", "a", 4, 4, "P"), wire("w", [4, 4], [-6, 4])], id: "a", set: [["y", 9 * G], ["angle", 180]]},
  "sheet symbol": {items: [{...S.make("sheetsymbol", [10 * G, 10 * G], {name: "S"}), id: "a", sheet: "child", w: 10 * G, h: 8 * G, entries: [{id: "e", name: "E", side: "left", offset: 2 * G, io: "unspecified"}]}, wire("w", [10, 12], [4, 12])], id: "a", set: [["x", 12 * G], ["y", 13 * G]]},
  "harness connector": {items: [connector, wire("w", [8, 9], [2, 9]), wire("v", [8, 10], [2, 10]), {id: "h", kind: "signalharness", points: [[16 * G, 11 * G], [24 * G, 11 * G]]}], id: "a", set: [["x", 10 * G], ["y", 12 * G], ["y", 3 * G], ["w", 6 * G], ["w", 11 * G], ["h", 3 * G]]},
  "a symbol's size": {items: sized, id: "a", set: [["w", 13 * G], ["w", 8 * G], ["h", 12 * G], ["h", 5 * G]]},
  "a symbol's size onto another net": {items: [...sized, part("e", 25, 14, {angle: 90})], id: "a", set: [["w", 15 * G]], refused: true},
  frame: {items: [...between, {...S.make("textframe", [2 * G, 6 * G], {}), id: "f", role: "frame", text: "F", w: 14 * G, h: 8 * G}], id: "f", set: [["y", 2 * G]]}
};
const nets = s => A.pinGroups(s.sch.items, s.defs);
// Which contact of a box each end of a bus or signal harness is on.
const held = s => s.sch.items.filter(i => i.kind === "bus" || i.kind === "signalharness").flatMap(line => [line.points[0], line.points.at(-1)].map(end =>
  s.sch.items.filter(i => i !== line).map(i => i.id + S.hotspots(i).findIndex(at => A.same(at, end))).filter(at => !at.endsWith("-1")) + ""));
// What is drawn, without the identity of what the edit added.
const drawn = (s, was) => JSON.stringify(s.sch.items.map(i => Object.fromEntries(Object.entries({...i, id: was.has(i.id) ? i.id : "new"}).sort())).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
const reason = text => /would (be joined|lose their connection)|long way round/.exec(text)?.[0] || text;

async function sameSheet() {
  for (const [name, {items, id, set, refused}] of Object.entries(SHEETS)) for (const [key, value] of set) {
    const was = new Set(items.map(i => i.id)), start = drawn(sheetOf(items), was), results = new Map();
    for (const [route, run] of Object.entries(ROUTES)) {
      const s = sheetOf(items), before = nets(s), said = await run(s, id, key, value);
      if (said === null) continue;
      const now = drawn(s, was);
      results.set(route, now + reason(said));
      await check([name, key, value, route].join(" · "), () => {
        assert.ok(A.sameGroups(before, nets(s)), "the nets changed");
        assert.deepEqual(held(s), held(sheetOf(items)), "a bus or signal harness was left behind");
        assert.equal(now === start, !!refused, refused ? "a refused edit changes nothing" : said || "nothing changed");
        if (refused) assert.match(said, /would be joined/);
        A.validate(s.p);
      });
    }
    await check([name, key, value, "every route alike"].join(" · "), () => { for (const [route, r] of results) assert.equal(r, results.get("Properties"), route); });
  }
}

// ------------------------------------------------------------------ entries added to a symbol, which grows to hold them
async function entries() {
  const port = {...S.make("port", [0, 0], {text: "AN_ENTRY_WITH_A_LONG_NAME", io: "input"}), id: "p"}, wide = S.layoutEntries([{name: port.text, io: port.io}], symbol.entries);
  const grown = S.fitSymbol({...symbol, entries: [...symbol.entries, ...wide]}).w / G, right = 10 + grown;
  const WAYS = {
    form: s => { const h = host(s); S.editEntries(h, s.at("a"), () => { s.at("a").entries.push(...A.clone(wide)); S.fitSymbol(s.at("a")); }); return h.said; },
    "Sync entries": (s, child) => told(() => S.syncEntries(s.at("a"), child, s.sch, s.defs)),
    sync_sheet_entries: s => told(() => WaffleCommandsHeadless.run(s.p, "sync_sheet_entries", {document_id: s.sch.id, id: "a"})),
    "Synchronise dialog": s => told(() => WaffleSheetSync.apply(s.p, WaffleSheetSync.diff(s.p).rows.filter(r => r.kind === "missing-entry").map(r => ({...r, action: "add-entry"})))),
    "Smart Paste": s => told(() => WafflePasteSpecial.smartBuild(s.p, s.sch, [port].map(({text, io}) => ({name: text, io})), s.defs, {targetKind: "sheetentries", symbol: s.at("a")}).apply()),
  };
  assert.ok(grown > 10, "the entry makes the symbol wider");
  // The right side of the grown symbol meets a part's pin, or a wire of its own that waits for the new entry.
  const free = [...sized.filter(i => !["b", "c"].includes(i.id)), part("b", 60, 12), part("c", 60, 14), wire("x", [10, 10 + wide[0].offset / G], [6, 10 + wide[0].offset / G])];
  for (const [way, add] of Object.entries(WAYS)) for (const [name, items, refused] of [["room", free], ["onto another net", [...free, part("e", right, 14, {angle: 90})], true]]) await check(["entries", way, name].join(" · "), () => {
    const s = sheetOf(items), child = {...A.sheet("schematic", "Child"), id: "child", items: [port]};
    s.p.documents.push(child);
    const said = add(s, child), lines = () => held(s).filter(Boolean);
    if (refused) { assert.match(said, /Nothing moved: .* would be joined\.$/); assert.deepEqual(s.sch.items, items); return; }
    assert.deepEqual([said, s.at("a").w / G, s.at("a").entries.length, lines()], ["", grown, 5, ["a3"]]);
    for (const [id, entry] of [["u", 1], ["v", 2], ["x", 4]]) assert.ok(s.at(id).points.some(p => A.same(p, S.hotspots(s.at("a"))[entry])), id + " is on its entry");
  });
}

// ------------------------------------------------------------------ several objects, and what is still being placed
async function several() {
  await check("several objects are one step, judged where all end up", () => {
    const s = sheetOf([part("a", 10, 10), part("b", 10, 14), wire("w", [12, 10], [12, 14])]), h = host(s), before = nets(s);
    E.setField(h, ["a", "b"].map(s.at), "x", 20 * G);
    assert.deepEqual([h.steps, h.said, s.at("a").x, s.at("b").x], [1, "", 20 * G, 20 * G]);
    assert.ok(A.sameGroups(before, nets(s)));
  });
  await check("several objects that cannot all keep their nets stay", () => {
    const items = [part("a", 10, 10), part("b", 10, 14), part("c", 24, 10)], s = sheetOf(items), h = host(s);
    E.setField(h, ["a", "b"].map(s.at), "x", 20 * G);
    assert.match(h.said, /^Nothing moved: A\.2 and C\.1 would be joined\.$/);
    assert.deepEqual(s.sch.items, items);
  });
  await check("edit_components places all its components together", () => {
    const s = sheetOf([part("a", 10, 10), part("b", 14, 14), wire("w", [12, 10], [12, 14])]), before = nets(s);
    WaffleCommandsHeadless.run(s.p, "edit_components", {document_id: s.sch.id, changes: [{component_id: "a", x: 14 * G, y: 14 * G}, {component_id: "b", x: 10 * G, y: 10 * G}]});
    assert.deepEqual(["a", "b"].map(id => [s.at(id).x, s.at(id).y]), [[14 * G, 14 * G], [10 * G, 10 * G]]);
    assert.ok(A.sameGroups(before, nets(s)));
  });
  await check("a transaction moves a part and its wire together", () => {
    const s = sheetOf(between), before = nets(s);
    WaffleAPI.applyOps(s.p, s.sch.items.map(i => ({op: "move", id: i.id, dx: G, dy: G})), s.sch.id);
    assert.deepEqual(s.sch.items.length, between.length);
    assert.deepEqual(s.at("w").points.map(p => p.map(v => Math.round(v / G * 1e6) / 1e6)), [[13, 11], [21, 11]]);
    assert.ok(A.sameGroups(before, nets(s)));
  });
  await check("a transaction leaves the original objects alone", () => {
    const s = sheetOf(between), live = JSON.stringify(s.sch.items), work = {...s.p, documents: s.p.documents.map(d => ({...d, items: d.items.slice()}))};
    WaffleAPI.applyOps(work, [{op: "update", id: "a", set: {angle: 90, value: "2k"}}, {op: "move", id: "b", dx: G, dy: 0}], s.sch.id, true);
    assert.equal(JSON.stringify(s.sch.items), live);
    assert.deepEqual(work.documents.find(d => d.id === s.sch.id).items.filter(i => i.kind === "part").map(i => [i.angle, i.value, i.x]), [[90, "2k", 10 * G], [undefined, "1k", 23 * G]]);
  });
  await check("null puts an angle back to 0, and a place needs a number", () => {
    const s = sheetOf(SHEETS["turned resistor"].items), api = set => WaffleAPI.applyOps(s.p, [{op: "update", id: "a", set}], s.sch.id);
    api({angle: null}); assert.equal(s.at("a").angle, 0);
    assert.throws(() => api({x: null}), /Operation 1 \(update\): x must be a number\./);
  });
  await check("a removed wire holds nothing back", () => {
    const s = sheetOf(between);
    WaffleAPI.applyOps(s.p, [{op: "remove", id: "w"}, {op: "remove", id: "v"}, {op: "move", id: "a", dx: 0, dy: 10 * G}], s.sch.id);
    assert.deepEqual(s.sch.items.map(i => i.id).sort(), ["a", "b", "n"]);
  });
  await check("a part the transaction adds takes its place as given", () => {
    const s = sheetOf(between);
    WaffleAPI.applyOps(s.p, [{op: "add", doc: s.sch.id, item: part("c", 2, 30)}, {op: "transform", id: "c", set: {x: 40 * G, y: 30 * G, angle: 90}}], s.sch.id);
    assert.deepEqual([s.at("c").x, s.at("c").y, s.at("c").angle, s.sch.items.length], [40 * G, 30 * G, 90, between.length + 1]);
  });
  await check("a loose part typed onto a wire in line goes into it; a script asks", () => {
    const items = [part("c", 16, 4), ...between], s = sheetOf(items), h = host(s);
    E.setField(h, [s.at("c")], "y", 10 * G);
    assert.equal(h.said, "C inserted into the wire");
    const g = nets(s); assert.notEqual(g.get("c/1"), g.get("c/2"));
    const t = sheetOf(items), run = more => WaffleCommandsHeadless.run(t.p, "edit_components", {document_id: t.sch.id, changes: [{component_id: "c", y: 10 * G}], ...more});
    assert.throws(() => run({}), /would be joined/);
    assert.equal(run({split_wire: true}).split_wire, true);
  });
  await check("live values that move on each other keep the ones that can", async () => {
    const s = sheetOf([part("a", 10, 10), part("b", 24, 10), part("c", 10, 20)]), target = (id, f) => ({scope: "item", documentId: s.sch.id, itemId: id, path: [f]});
    const rows = [["a", 20 * G], ["c", 14 * G]].map(([id, value]) => ({entry: {target: target(id, "x")}, at: {doc: s.sch, owner: s.at(id), object: s.at(id), field: "x"}, value})), why = [];
    const kept = N.validateChanges(s.p, rows, (_, text) => why.push(text));
    assert.deepEqual([kept.map(r => r.at.owner.id), why.map(reason)], [["c"], ["would be joined"]]);
  });
}

// ------------------------------------------------------------------ an angle is the angle it ends at, or there is none
async function angles() {
  const blanket = {...S.make("blanket", [8 * G, 8 * G], {w: 8 * G, h: 6 * G, text: "B"}), id: "a"};
  for (const [name, items, id] of [["power port", SHEETS["power port"].items, "a"], ["sheet symbol", SHEETS["sheet symbol"].items, "a"],
    ["harness connector", SHEETS["harness connector"].items, "a"], ["blanket", [blanket], "a"], ["frame", SHEETS.frame.items, "f"]])
    for (const [route, run] of Object.entries(ROUTES)) await check(["no angle", name, route].join(" · "), async () => {
      const s = sheetOf(items);
      for (let n = 0; n < 2; n++) {
        const said = await run(s, id, "angle", 90);
        if (said === null) return;
        assert.deepEqual(s.sch.items, items, "it turned");
        assert.match(said, /The object does not have this property\.$/);
      }
    });
  for (const [route, run] of Object.entries(ROUTES)) await check("an angle set twice · " + route, async () => {
    const s = sheetOf(SHEETS.port.items);
    for (let n = 0; n < 2; n++) if (await run(s, "a", "angle", 90) === null) return;
    assert.equal(s.at("a").angle, 90);
  });
}

// ------------------------------------------------------------------ a transaction is judged by where it ends
const orders = ops => [["as listed", ops], ["reversed", ops.slice().reverse()], ["wires first", [...ops].sort((a, b) => ("points" in (b.set || {})) - ("points" in (a.set || {})))]];
async function transactions() {
  const api = (s, ops) => WaffleAPI.applyOps(s.p, ops, s.sch.id), spot = i => i.points ? {points: i.points} : {x: i.x, y: i.y, ...(i.angle != null ? {angle: i.angle} : {})};
  // Writes every object of `to` that differs from `from`.
  const writes = (from, to) => to.filter((i, n) => JSON.stringify(i) !== JSON.stringify(from[n])).map(i => ({op: "update", id: i.id, set: spot(i)}));
  const shifted = (items, dx, dy) => items.map(i => i.points ? {...i, points: i.points.map(([x, y]) => [x + dx * G, y + dy * G])} : {...i, x: i.x + dx * G, y: i.y + dy * G});
  const row = [part("a", 10, 10), part("b", 18, 10), part("c", 10, 12), part("d", 18, 12), wire("w", [12, 10], [16, 10]), wire("v", [12, 12], [16, 12])];
  const states = {
    "a whole sheet one row down": [row, shifted(row, 0, 2)],
    "a part and its wires": [between, between.map(i => i.id === "a" ? {...i, y: 16 * G} : i.id === "w" ? wire("w", [12, 16], [20, 16], [20, 10]) : i.id === "v" ? wire("v", [8, 16], [4, 16], [4, 10]) : i)],
    "two parts that change places": [row, row.map(i => ({a: part("a", 10, 12), c: part("c", 10, 10), w: wire("w", [12, 12], [13, 12], [13, 8], [16, 8], [16, 10]), v: wire("v", [12, 10], [15, 10], [15, 12], [16, 12])})[i.id] || i)],
  };
  for (const [name, [from, to]] of Object.entries(states)) for (const [order, ops] of orders(writes(from, to))) await check(["written whole", name, order].join(" · "), () => {
    const s = sheetOf(from), before = nets(s);
    assert.ok(A.sameGroups(before, nets(sheetOf(to))), "the sheet to write keeps the nets");
    api(s, ops);
    assert.deepEqual(s.sch.items, to);
  });
  for (const [order, ops] of orders([{op: "update", id: "w", set: {points: wire("w", [12, 14], [20, 14], [20, 10]).points}}, {op: "move", id: "a", dx: 0, dy: 4 * G}])) await check("a wire it leaves alone follows · " + order, () => {
    const s = sheetOf(between), before = nets(s);
    api(s, ops);
    assert.deepEqual(s.at("w").points, wire("w", [12, 14], [20, 14], [20, 10]).points);
    assert.notDeepEqual(s.at("v").points, between.find(i => i.id === "v").points);
    assert.ok(A.sameGroups(before, nets(s)));
  });
  for (const [order, ops] of orders([{op: "update", id: "v", set: {points: wire("v", [8, 10], [2, 10]).points}}, {op: "move", id: "a", dx: 0, dy: 10 * G}])) await check("a place on another net is refused · " + order, () => {
    const s = sheetOf(SHEETS["onto another net"].items);
    assert.throws(() => api(s, ops), /would be joined/);
  });
  await check("wires in one transaction and the parts in the next: the refusal says what to do", () => {
    const s = sheetOf(between), move = {op: "move", id: "a", dx: 0, dy: 6 * G};
    api(s, [{op: "update", id: "w", set: {points: wire("w", [12, 16], [20, 16], [20, 10]).points}}]);
    assert.throws(() => api(s, [move]), /^Error: Operation 1 \(move\): Nothing moved: .* would be joined\. Write the wires and the move in one transaction\.$/);
    assert.throws(() => api(sheetOf(SHEETS["onto another net"].items), [{op: "update", id: "v", set: {points: wire("v", [8, 10], [2, 10]).points}}, {...move, dy: 10 * G}]), /would be joined\.$/);
  });
  await check("wires drawn again around a part that moves", () => {
    const s = sheetOf(between), before = nets(s);
    api(s, [{op: "remove", id: "w"}, {op: "add", doc: s.sch.id, item: wire("z", [12, 16], [20, 16], [20, 10])}, {op: "move", id: "a", dx: 0, dy: 6 * G}]);
    assert.ok(A.sameGroups(before, nets(s)));
    assert.deepEqual([s.at("z").points, s.at("w")], [wire("z", [12, 16], [20, 16], [20, 10]).points, undefined]);
  });
}

// ------------------------------------------------------------------ an AI proposal goes to the same writer
async function proposals() {
  const suggest = (s, field, value) => {
    const live = JSON.stringify(s.p), {ops} = AI.draft({componentId: "a", field, value}, {project: s.p, selection: ["a"], documentId: s.sch.id});
    assert.equal(JSON.stringify(s.p), live, "a draft changes nothing");
    return WaffleProposal.apply(s.p, WaffleProposal.guarded(s.p, "butter.ai.draft", ops));
  };
  const version1 = changes => s => {
    const proposal = {format: "atrium-ai", version: 1, project: s.p.name, changes: changes(s)};
    WaffleAI.apply({project: s.p, defs: s.defs, edit: fn => fn()}, proposal);
  };
  const change = (s, id, field, after) => ({document: s.sch.id, id, field, before: s.at(id)[field], after});
  for (const [key, value] of [["x", 5 * G], ["y", 14 * G], ["angle", 90]]) for (const [route, run] of [["draft", s => suggest(s, key, value)], ["proposal", version1(s => [change(s, "a", key, value)])]])
    await check(["AI", route, key, value].join(" · "), () => {
      const s = sheetOf(between.map(i => i.id === "a" ? {angle: 0, ...i} : i)), before = nets(s);
      run(s);
      assert.ok(Math.abs(s.sch.items.find(i => i.id === "a")[key] - value) < 1e-6);
      assert.ok(A.sameGroups(before, nets(s)), "the nets changed");
    });
  for (const [route, run] of [["draft", s => suggest(s, "y", 20 * G)], ["proposal", version1(s => [change(s, "a", "y", 20 * G)])]]) await check("AI · " + route + " · refused", () => {
    const {items} = SHEETS["onto another net"], s = sheetOf(items);
    assert.throws(() => run(s), /would be joined/);
    assert.deepEqual(s.sch.items, items);
  });
  await check("AI · an answer outlives a refused suggestion", async () => {
    const s = sheetOf(SHEETS["onto another net"].items), before = JSON.stringify(s.p);
    const r = await WaffleAIProviders.capture({provider: "stub", prompt: "Move it."}, {project: s.p, documentId: s.sch.id, selection: ["a"], revision: 1},
      {decision: {providers: ["stub"], documents: [s.sch.id], objects: ["a"], fields: ["id"], tools: [], mayPropose: () => true},
        provider: () => ({type: "answer", text: "Put it lower.", suggestion: {componentId: "a", field: "y", value: 20 * G}})});
    assert.deepEqual([r.status, r.text, r.proposal], ["answered", "Put it lower.", undefined]);
    assert.match(r.suggestionRefused, /^Nothing moved: .* would be joined\.$/);
    assert.equal(JSON.stringify(s.p), before);
  });
  await check("AI · draft deep-clones doc (never mutates live wires) and refuses locked parts", () => {
    const s = sheetOf(between.map(i => i.id === "a" ? {angle: 0, ...i} : i)), before = JSON.stringify(s.sch.items);
    const realPCBEdit = globalThis.WafflePCBEdit;
    globalThis.WafflePCBEdit = {...realPCBEdit, placeAll(docCopy, ...rest) {
      const w = docCopy.items.find(i => i.kind === "wire");
      if (w) w.points[0][0] += 99; // simulates in-place wire.points mutation on copy
      return realPCBEdit.placeAll(docCopy, ...rest);
    }};
    try {
      const {ops} = AI.draft({componentId: "a", field: "y", value: 14 * G}, {project: s.p, selection: ["a"], documentId: s.sch.id});
      assert.equal(JSON.stringify(s.sch.items), before, "live schematic wire.points must not mutate during draft()");
      assert.ok(ops.some(op => op.path?.[0] === "points"), "proposal must include wire points diff");
    } finally { globalThis.WafflePCBEdit = realPCBEdit; }

    const lockedSheet = sheetOf(between.map(i => i.id === "a" ? {angle: 0, locked: true, ...i} : i)), lockedBefore = JSON.stringify(lockedSheet.sch.items);
    for (const suggestion of [{componentId: "a", field: "y", value: 14 * G}, {componentId: "a", field: "value", value: "99k"}]) {
      assert.throws(() => AI.draft(suggestion, {project: lockedSheet.p, selection: ["a"], documentId: lockedSheet.sch.id}),
        err => err.code === "permission_denied" && /locked/i.test(err.message), "locked part must refuse " + suggestion.field);
      assert.equal(JSON.stringify(lockedSheet.sch.items), lockedBefore);
    }

    // Union/group lock: unlocked part sharing unionId or groupId with a locked sibling refuses geometric edits, allows value edits.
    for (const key of ["unionId", "groupId"]) {
      const grpSheet = sheetOf(between.map(i => i.id === "a" ? {angle: 0, [key]: "u1", ...i} : i.id === "b" ? {locked: true, [key]: "u1", ...i} : i));
      for (const suggestion of [{componentId: "a", field: "x", value: 5 * G}, {componentId: "a", field: "y", value: 14 * G}, {componentId: "a", field: "angle", value: 90}]) {
        assert.throws(() => AI.draft(suggestion, {project: grpSheet.p, selection: ["a"], documentId: grpSheet.sch.id}),
          err => err.code === "permission_denied" && /Grouped objects stay together/.test(err.message) && /B is locked/.test(err.message),
          key + " must refuse geometric " + suggestion.field);
      }
      const valRes = AI.draft({componentId: "a", field: "value", value: "4.7k"}, {project: grpSheet.p, selection: ["a"], documentId: grpSheet.sch.id});
      assert.equal(valRes.ops.length, 1, key + " allows non-geometric value edit");
    }
    const unrelatedLock = sheetOf(between.map(i => i.id === "a" ? {angle: 0, ...i} : i.id === "b" ? {locked: true, ...i} : i));
    assert.ok(AI.draft({componentId: "a", field: "y", value: 14 * G}, {project: unrelatedLock.p, selection: ["a"], documentId: unrelatedLock.sch.id}).ops.length > 0,
      "unrelated locked sibling does not block unlocked part");
  });
  await check("AI · several parts are judged together", () => {
    const s = sheetOf([part("a", 10, 10), part("c", 10, 12), wire("w", [12, 10], [12, 12])]), before = nets(s);
    version1(s => ["a", "c"].map(id => change(s, id, "y", s.at(id).y + 2 * G)))(s);
    assert.deepEqual([s.at("a").y, s.at("c").y].map(y => Math.round(y / G * 1e6) / 1e6), [12, 14]);
    assert.ok(A.sameGroups(before, nets(s)));
  });
}

// ------------------------------------------------------------------ locked objects (Waffle.locks), through a host that checks every edit
async function locked() {
  const LOCK = {locked: true}, withLock = (id, items = between) => items.map(i => i.id === id ? {...i, ...LOCK} : i);
  const open = (items, kind = "schematic") => {
    const s = sheetOf([]), d = s.p.documents.find(x => x.kind === kind), said = [];
    d.items = A.clone(items);
    const h = WaffleAPI.headless(s.p, {documentId: d.id, extension: {id: "t", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, info: text => said.push(text)});
    const doc = () => h.project.documents.find(x => x.id === d.id);
    return {h, said, doc, at: id => doc().items.find(i => i.id === id), whole: () => JSON.stringify([h.project, h.steps])};
  };
  for (const [route, run] of Object.entries(ROUTES)) if (!route.startsWith("API")) for (const [key, value] of [["y", 14 * G], ["angle", 90]]) await check(["a locked part", route, key].join(" · "), async () => {
    const s = sheetOf(withLock("a")), before = JSON.stringify(s.sch.items), said = await run(s, "a", key, value);
    if (said === null) return;
    assert.equal(JSON.stringify(s.sch.items), before);
    if (route !== "live value") assert.match(said, /A is locked/); // it waits for the unlock
  });
  const SCRIPTS = {
    move: tx => tx.move("a", 0, 4 * G), update: tx => tx.update("a", {y: 14 * G}), turn: tx => tx.update("a", {angle: 90}),
    "one of several": tx => { tx.move("b", 0, G); tx.update("b", {value: "9k"}); tx.move("a", 0, G); tx.update("n", {text: "OUT"}); },
    "with wires and a new part": tx => { tx.add(part("c", 30, 30)); tx.update("w", {points: [[12 * G, 14 * G], [20 * G, 10 * G]]}); tx.remove("v"); tx.move("a", 0, 4 * G); },
  };
  for (const [name, script] of Object.entries(SCRIPTS)) await check("a script and a locked part · " + name, async () => {
    const s = open(withLock("a")), before = s.whole(), r = await s.h.api.transaction("Move", script);
    assert.deepEqual([r.applied, r.blocked, s.said], [0, true, ["A is locked — unlock in Inspector"]]);
    assert.equal(s.whole(), before, "something was left behind");
  });
  await check("a script and a locked part · a board, with a flip", async () => {
    const s = open([part("r", 4, 4), part("q", 12, 4, LOCK)], "pcb"), before = s.whole();
    const r = await s.h.api.transaction("Flip", tx => { tx.update("r", {layer: "Bottom"}); tx.update("q", {layer: "Bottom"}); });
    assert.deepEqual([r.applied, s.said], [0, ["Q is locked — unlock in Inspector"]]);
    assert.equal(s.whole(), before, "something was left behind");
  });
  await check("a script that unlocks the part moves it", async () => {
    const s = open(withLock("a"));
    await s.h.api.transaction("Move", tx => { tx.update("a", {locked: false}); tx.move("a", 0, 4 * G); });
    assert.equal(s.at("a").y, 14 * G);
  });
  for (const [key, value] of [["y", 14 * G], ["angle", 90], ["mirror", true]]) await check("a locked wire follows its part · " + key, () => {
    const s = open(withLock("w")), {host: edits} = s.h, defs = defsOf(s.h.project), before = A.pinGroups(s.doc().items, defs), was = JSON.stringify(s.at("w").points);
    const done = E.setField({...edits, doc: s.doc, defs: () => defs, followDesignators: () => []}, [s.at("a")], key, value);
    assert.notEqual(done, false, s.said.join());
    assert.equal(s.h.steps.length, 1);
    assert.notEqual(JSON.stringify(s.at("w").points), was);
    assert.equal(s.at("w").locked, true);
    assert.ok(A.sameGroups(before, A.pinGroups(s.doc().items, defs)));
  });
  await check("a locked wire and a script: refused as on the other scripted edits of it", async () => {
    const s = open(withLock("w")), before = s.whole(), r = await s.h.api.transaction("Move", tx => tx.move("a", 0, 4 * G));
    assert.deepEqual([r.applied, s.said], [0, ["Wire is locked — unlock in Inspector"]]);
    assert.equal(s.whole(), before, "something was left behind");
  });
  await check("a frame leaves a locked member where it is, by script too", async () => {
    const items = withLock("c", [...SHEETS.frame.items, part("c", 8, 12)]), s = sheetOf(items), o = open(items);
    E.setField(host(s), [s.at("f")], "y", 2 * G);
    await o.h.api.transaction("Move", tx => { tx.update("b", {value: "9k"}); tx.move("f", 0, -4 * G); tx.add(part("z", 60, 60)); });
    for (const [at, how] of [[s.at, "typed"], [o.at, "script"]]) assert.deepEqual([at("f").y, at("c").y, at("a").y].map(y => Math.round(y / G * 1e6) / 1e6), [2, 12, 6], how);
  });
}

// ------------------------------------------------------------------ issue 631: the API's layer is a flip
async function sides() {
  const board = (items = [part("r", 4, 4, {angle: 90})]) => {
    const p = A.project("Sides", [R]), d = p.documents.find(x => x.kind === "pcb");
    d.items = A.clone(items);
    return {p, d, set: (set, ...more) => WaffleAPI.applyOps(p, [{op: "update", id: "r", set}, ...more], d.id)};
  };
  const pads = ({p, d}) => A.placedFootprint(defsOf(p), d.items[0], d).pads.map(q => [q.number, q.layer, q.x]);
  await check("layer turns the part over as Flip does", () => {
    const flipped = board(), b = board();
    WaffleBoardEdit.flip(flipped.d, flipped.p, ["r"]); b.set({layer: "Bottom"});
    const of = s => { const {def, ...rest} = s.d.items[0]; return rest; };
    assert.deepEqual(of(b), of(flipped)); assert.deepEqual(pads(b), pads(flipped));
    assert.equal(b.d.items[0].angle, 270);
    assert.equal(b.p.library.find(d => d.id === b.d.items[0].def).mirrorOf, R.id);
  });
  await check("an angle beside the layer is the one it ends at", () => {
    const b = board();
    b.set({layer: "Bottom", angle: 30, value: "2k"}, {op: "move", id: "r", dx: 1, dy: 0});
    const i = b.d.items[0];
    assert.deepEqual([i.layer, i.angle, i.value, i.x], ["Bottom", 30, "2k", 4 * G + 1]);
  });
  await check("a component has two sides", () => {
    const b = board();
    assert.throws(() => b.set({layer: "Inner 1"}), /Operation 1 \(update\): A component is on the Top or the Bottom side\./);
  });
  await check("the dimension on it follows, and the open board is not written", () => {
    const note = {id: "note", kind: "graphic", layer: "Mechanical", width: .1, points: [[4 * G, 4 * G + 2], [40, 20]], dimension: {type: "aligned", offset: 2, refs: [{id: "r", local: [2, 0], at: [4 * G, 4 * G + 2]}, null]}};
    const b = board([part("r", 4, 4, {angle: 90}), note]), live = JSON.stringify(b.p), work = {...b.p, library: [...b.p.library], documents: b.p.documents.map(d => ({...d, items: d.items.slice()}))};
    WaffleAPI.applyOps(work, [{op: "update", id: "r", set: {layer: "Bottom"}}], b.d.id, true);
    assert.equal(JSON.stringify(b.p), live);
    WaffleBoardEdit.flip(b.d, b.p, ["r"]);
    assert.deepEqual(work.documents.find(d => d.id === b.d.id).items[1].dimension.refs, b.d.items[1].dimension.refs);
  });
}

// A typed vertex of a wire follows the rules of a drag too: a move that would cut the tap of another wire is refused.
async function vertices() {
  const s = sheetOf([part("a", 10, 10), part("b", 24, 10), part("c", 17, 2, {angle: 90}), wire("w", [12, 10], [12, 7], [22, 7], [22, 10]), wire("tap", [17, 7], [17, 4])]);
  await check("a typed vertex that would cut a tap", () => {
    const h = host(s), was = A.clone(s.sch.items);
    E.setField(h, [s.at("w")], "vertex", [1, [12 * G, 6 * G]]);
    assert.match(h.said, /^Nothing moved: .* would lose their connection\.$/);
    assert.deepEqual(s.sch.items, was);
  });
  await check("a typed vertex that cuts nothing", () => {
    const h = host(s);
    E.setField(h, [s.at("w")], "vertex", [2, [23 * G, 7 * G]]);
    assert.deepEqual([h.said, s.at("w").points[2], h.steps], ["", [23 * G, 7 * G], 1]);
  });
  // The vertices typed one after another ([index, x, y]) and the sheet's wires after them.
  const type = async (name, items, typed, ...wires) => check(name, () => {
    const s = sheetOf(items), h = host(s);
    for (const [index, ...at] of typed) E.setField(h, [s.at("w")], "vertex", [index, at.map(v => v * G)]);
    assert.equal(h.said, "");
    assert.deepEqual(s.sch.items.filter(i => i.kind === "wire").map(i => i.points), wires.map(points => wire("", ...points).points));
  });
  const bent = [[12, 10], [15, 10], [15, 14], [22, 14], [22, 10]], ends = [part("a", 10, 10), part("b", 24, 10)];
  await type("a vertex typed onto its neighbour and back", [...ends, wire("w", ...bent)], [[2, 15, 10], [2, 15, 14]], bent);
  await type("a wire typed to no length and back", [ends[0], wire("w", [12, 10], [15, 10])], [[1, 12, 10], [1, 15, 10]], [[12, 10], [15, 10]]);
  await type("a wire typed past the port at its end", [ends[0], wire("w", [12, 10], [15, 10]), named("port", "p", 15, 10, "P")], [[1, 17, 10]], [[12, 10], [17, 10]]);
  await check("a typed end that lands on a pin of another net joins it, as a drop does", () => {
    const s = sheetOf([...ends, wire("w", [12, 10], [12, 7], [15, 7]), wire("v", [8, 10], [8, 4])]), h = host(s);
    E.setField(h, [s.at("w")], "vertex", [2, [22 * G, 10 * G]]);
    const pins = A.connectivity(s.sch, s.defs).byPin;
    assert.deepEqual([h.said, pins.get("a/2") === pins.get("b/1")], ["", true]);
  });
}

// ------------------------------------------------------------------ every typed edit, and every drawn wire, on random sheets
// Three parts and a sheet symbol, joined by wires that bend and cross at random.
function randomSheet(rnd) {
  const items = [], cells = new Set(), at = () => { for (;;) { const c = [4 + rnd(5) * 6, 4 + rnd(5) * 5]; if (!cells.has(c + "")) { cells.add(c + ""); return c; } } };
  for (const id of ["a", "b", "c"]) items.push(part(id, ...at(), rnd(2) ? {angle: 90} : {}));
  items.push({...symbol, ...Object.fromEntries(at().map((v, k) => ["xy"[k], v * G])), id: "s", w: 4 * G, h: 4 * G, entries: symbol.entries.slice(0, 3).map((e, n) => ({...e, offset: (n + 1) * G}))});
  const s = sheetOf(items), ends = s.sch.items.flatMap(i => A.terminalContacts(i, s.defs)).map(p => p.map(v => Math.round(v / G))), end = () => ends[rnd(ends.length)];
  for (let n = 1 + rnd(4); n--;) {
    const a = end(), b = rnd(3) ? end() : a.map(v => v + rnd(9) - 4), m = a[0] + rnd(9) - 4;
    const points = [[a, [a[0], b[1]], b], [a, [b[0], a[1]], b], [a, [m, a[1]], [m, b[1]], b]][rnd(3)].filter((p, n, all) => !n || p + "" !== all[n - 1] + "");
    if (points.length > 1) s.sch.items.push(wire("w" + n, ...points));
  }
  WE.finish(s.sch, s.defs, s.sch.items.slice());
  return s.sch.items;
}
// The length two wires share.
function shared(a, b) {
  const legs = w => w.points.slice(1).map((q, n) => [w.points[n], q]).filter(([p, q]) => !A.same(p, q));
  return legs(a).reduce((sum, [p, q]) => {
    const long = Math.hypot(q[0] - p[0], q[1] - p[1]), u = [(q[0] - p[0]) / long, (q[1] - p[1]) / long];
    return sum + legs(b).reduce((sum, leg) => {
      const [c, d] = leg.map(([x, y]) => [(x - p[0]) * u[0] + (y - p[1]) * u[1], Math.abs((x - p[0]) * u[1] - (y - p[1]) * u[0])]);
      return sum + (c[1] > 1e-4 || d[1] > 1e-4 ? 0 : Math.max(0, Math.min(long, Math.max(c[0], d[0])) - Math.max(0, Math.min(c[0], d[0]))));
    }, 0);
  }, 0);
}
async function sweep(sheets) {
  let seed = 862;
  const rnd = n => { seed = seed * 1103515245 + 12345 & 0x7fffffff; return (seed >>> 8) % n; }, wrong = new Map(), done = {typed: 0, refused: 0, leads: 0};
  const fault = (what, before, edit, after) => { if (!wrong.has(what)) wrong.set(what, []); wrong.get(what).push(JSON.stringify([before, edit, after])); };
  const pins = (groups, i) => ["1", "2"].map(n => groups.get(i.id + "/" + n));
  for (let n = 0; n < sheets; n++) {
    const items = randomSheet(rnd), wires = items.filter(i => i.kind === "wire"), was = new Set(items.map(i => i.id)), step = () => (rnd(9) - 4 || 1) * G;
    const moved = p => { const k = rnd(2); return p.map((v, n) => n === k ? v + step() : v); };
    const w = wires[rnd(wires.length)], v = w && rnd(w.points.length), i = items[rnd(4)], side = i.kind === "part" ? [["angle", 90 * rnd(4)], ["mirror", !i.mirror]] : [["w", (2 + rnd(9)) * G], ["h", (4 + rnd(6)) * G]];
    const typed = [...(w ? [[w.id, "vertex", [v, moved(w.points[v])]]] : []), ...["x", "y"].map(key => [i.id, key, i[key] + step()]), ...side];
    for (const [id, key, value] of typed.map(e => e.length === 3 ? e : [i.id, ...e])) {
      const s = sheetOf(items), h = host(s), before = nets(s);
      E.setField(h, [s.at(id)], key, value);
      const after = nets(s), wrongly = what => fault(what, items, [id, key, value], s.sch.items);
      done.typed++;
      if (h.said.startsWith("Nothing moved")) { done.refused++; if (JSON.stringify(s.sch.items) !== JSON.stringify(items)) wrongly("a refused edit changed the sheet"); continue; }
      for (const i of items) if (i.kind === "part") { const [[a, b], [c, d]] = [before, after].map(g => pins(g, i)); if (a !== b && c === d) wrongly("a part was shorted"); }
      if (key !== "vertex" && !h.said && !A.sameGroups(before, after)) wrongly("the nets changed");
      const all = s.sch.items.filter(i => i.kind === "wire"), leads = all.filter(w => !was.has(w.id));
      done.leads += leads.length;
      if (leads.some(lead => all.some(w => w !== lead && shared(lead, w) > 1e-3))) wrongly("a wire the edit added lies on another");
    }
    // What a script draws has the dots that it would have when drawn by hand.
    const end = p => p.map(v => v + step()), {points} = w || {points: [[0, 0], [G, 0]]};
    for (const op of [...(w ? [{op: "update", id: w.id, set: {points: points.map((p, n) => n === v ? moved(p) : p)}}, {op: "update", id: w.id, set: {points: [points[0], end(points[0])]}}] : []),
      {op: "add", item: {id: "new", kind: "wire", points: [points[0], end(points[0])]}}, {op: "add", item: {...part("new", 0, 0), x: points[0][0], y: points[0][1] + 2 * G}}, {op: "remove", id: items[rnd(4 + wires.length)].id}]) {
      const s = sheetOf(items);
      WaffleAPI.applyOps(s.p, [op], s.sch.id);
      const {points} = op.item || op.set || {}, written = JSON.stringify(s.sch.items);
      if (points && JSON.stringify(s.at(op.id || "new").points) !== JSON.stringify(points)) fault("a script's points were changed", items, op, s.sch.items);
      WE.finish(s.sch, s.defs, s.sch.items.filter(i => i.kind !== "junction"));
      if (JSON.stringify(s.sch.items) !== written) fault("a script left the dots unsettled", items, op, JSON.parse(written));
    }
  }
  await check("random sheets", () => {
    assert.deepEqual([...wrong].map(([what, cases]) => what + ": " + cases.length + ", such as " + cases.sort((a, b) => a.length - b.length)[0]), []);
    assert.ok(done.refused > sheets / 20 && done.leads > sheets / 5, "the sweep reaches refusals and leads: " + JSON.stringify(done));
  });
}

require("../support/async-suite.cjs")(async () => {
  await sameSheet(); await entries(); await sweep(400); await several(); await angles(); await transactions(); await proposals(); await locked(); await sides(); await vertices();
  for (const f of failed) console.error("FAIL " + f);
  assert.equal(failed.length, 0, failed.length + " of " + checks + " checks failed");
  console.log("PASS typed-poses: " + checks + " checks, one sheet from every route");
});
