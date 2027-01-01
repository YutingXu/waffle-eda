"use strict";
// WaffleAPI v1 and headless scripting. Runs in Node and under JavaScriptCore.
const {assert, eq, load, throwsAll, withGlobals, withProps, withFakeLazy, tick, docOf, docById, itemByRef, permHost, scriptHost, propV2} = require("../support/kernel-test.cjs");
load("model", "parts", "spatial", "altium-rules", "rules", "connectivity", "zip", "bom", "length-tuning", "sch-appearance", "pcb-appearance", "stackup", "sch-objects",
  "wire-edit", "auto-wire", "edit-selection", "sch-place", "pcb-edit", "proposal", "commit", "headless-keeper", "atrium-api", "scripting", "project-session");
require("../support/api-calls.cjs");
const A = Waffle, API = WaffleAPI, S = WaffleScripting, base = WaffleParts.example(), cl = () => A.clone(base), J = JSON.stringify;
const board = docOf(base, "pcb"), sheet = docOf(base, "schematic"), frozen = J(base);
const track = board.items.find(i => i.kind === "track"), u1 = itemByRef(base, board, "U1");
const byId = (p, d, id) => docById(p, d.id).items.find(i => i.id === id), idsOf = (p, d, k) => docById(p, d.id).items.filter(i => i.kind === k).map(i => i.id);
const mvTx = (a, nm, id, w) => a.transaction(nm, async tx => { await (w ? w() : null); tx.move(id, 1, 0); });
const mkSess = over => { const h = {activeProjectId: () => "slot", projectEpoch: () => 1, revision: () => 1, capture: o => WaffleProjectSession.capture(h, o), ...over}; return h; };
// Reads & Netlist
let h = permHost(cl(), {...API.SCRIPT_PERMISSIONS, "ui:command": true}, {extId: "script"}), api = h.api;
const info = api.project.info(), parts = api.items.list({kind: "part", fields: ["ref"]}), copy = api.items.get(track.id); copy.points[0][0] = 999; copy.net = "HACK";
eq([api.version, info.documents.length, info.activeDocument, info.apiVersion, parts.length, Object.keys(parts[0]), api.items.list({doc: sheet.id, kind: "wire"}).length,
  api.items.count({kinds: ["track", "via"]}), api.items.list({kind: "part", limit: 2, offset: 1}).length, api.parts.list({fields: ["ref"]}),
  api.parts.list({kinds: ["track"], limit: 2, offset: 1}), api.items.get(track.id).document, api.items.list({where: {net: "VIN"}, kind: "track"}).length, byId(h.project, board, track.id).net],
[1, 2, board.id, 1, 7, ["ref"], 7, 21, 2, parts, api.items.list({kind: "part", limit: 2, offset: 1}), board.id, board.items.filter(i => i.kind === "track" && i.net === "VIN").length, track.net]);
assert.ok(api.items.get(track.id).points[0][0] !== 999 && api.nets.list().some(n => n.name === "GND" && n.objects > 3));
assert.ok(api.nets.list({doc: sheet.id}).some(n => n.name === "FILTER") && api.nets.items("VIN", {fields: ["id", "kind"]}).some(i => i.kind === "track"));
  const p = cl(), s = docById(p, sheet.id), nl0 = s.items.find(i => i.kind === "netlabel"), tag = (k, x, t) => ({...WaffleSchObjects.make(k, [x, 0], {text: t}), id: k + "-" + t});
  s.items.push({...A.clone(s.items.find(i => i.kind === "wire")), id: "w-clk", points: [[200, 0], [220, 0]]}, {...A.clone(nl0), id: "netlabel-CLK", x: 200, y: 0, text: "CLK"},
    tag("power", 205, "CLK"), tag("port", 210, "CLK"), tag("offsheet", 215, "CLK"), {...A.clone(nl0), id: "netlabel-CLK_ALT", x: 220, y: 0, text: "CLK_ALT"});
  eq(scriptHost(p).api.nets.items("CLK", {doc: s.id, fields: ["id"]}).map(i => i.id).sort(), ["netlabel-CLK", "netlabel-CLK_ALT", "offsheet-CLK", "port-CLK", "power-CLK", "w-clk"]);
  const pins = api.parts.pins(u1.id), near = api.query.spatial([3.5, 10.7, 4.1, 11.3], {fields: ["id", "kind", "ref"]});
assert.ok(pins.length === 5 && pins.every(p => Number.isFinite(p.x) && typeof p.net === "string") && pins.find(p => p.number === "2").net === "GND");
assert.ok(near.some(i => i.ref === "J1") && near.some(i => i.kind === "track") && !near.some(i => i.ref === "J2") && api.layers.list().copper.includes("Top"));
api.selection.set([u1.id]); assert.ok(api.units.get() === "mm" && Math.abs(api.units.parse("10mil") - 0.254) < 1e-9);
eq([api.query.spatial([500, 500, 501, 501]), api.selection.get(), api.selection.items({fields: ["ref"]})[0].ref, api.units.format(0.254, "mil"), api.units.format(0.254, "th"),
  api.units.parse(api.units.format(0.254, "mil")), A.units.format(20.7, "mm", 2, {fixed: true}), A.units.format(22, "mm"), A.units.parse("22mm"), A.units.parse("22 mm"),
  api.geometry.pointInPolygon([5, 5], board.outline), api.geometry.pointInPolygon([50, 5], board.outline), api.geometry.length([[0, 0], [3, 4], [3, 10]]),
  api.defs.list().length, api.defs.get(u1.def).id, api.documents.active().id],
[[], [u1.id], "U1", "10 mil", "10 mil", 0.254, "20.70 mm", "22 mm", 22, 22, true, false, 11, base.library.length, u1.def, board.id]);
api.documents.activate(sheet.id); assert.equal(api.documents.active().kind, "schematic"); api.documents.activate(board.id);
throwsAll([[() => api.query.spatial([0, 0, 1]), /expects/], [() => api.documents.get("missing"), /Unknown document/], [() => api.project.netlist({format: "edif"}), /json and spice/]]);
const nl = api.project.netlist(), spice = api.project.netlist({format: "spice"}).text;
assert.ok(nl.components.length === 7 && nl.components.every(c => c.pins.every(p => p.net)) && nl.nets.find(n => n.name === "FILTER").pins.includes("R1.2"));
for (const re of [/^\* /, /\n\.end\n$/, /^R1 VIN FILTER \S+$/m, /^C1 FILTER 0 10n$/m]) assert.match(spice, re);
assert.ok(!/GND/.test(spice.split("\n").filter(l => /^C\d/.test(l)).join(" ")));
{ // A device's nodes go by what its pins do; a line that could not be right is left out in words. A net tie tells the pins it joins.
  const p = cl(), s = docOf(p, "schematic");
  for (const [ref, extra, fns] of [["D91", {}, ["K", "A"]], ["D92", {}, []], ["NT91", {componentKind: "Net Tie (No BOM)"}, []]]) {
    const def = {id: ref, name: ref, ...extra, symbol: {shapes: [], pins: [0, 1].map(i => ({number: String(i + 1), name: String(i + 1), x: 5.08 * i, y: 0, ...(fns[i] && {fn: fns[i]})}))}};
    p.library.push(def); s.items.push({...A.instantiate(p, def, [900, 900 + s.items.length * 10]), ref, value: "1N4148"});
  }
  const {text, components} = scriptHost(p).api.project.netlist({format: "spice"});
  assert.match(text, /^D91 NC_D91_2 NC_D91_1 1N4148$/m); assert.match(text, /^\* D92 1N4148 left out: its pins do not say which is which/m); assert.match(text, /^RNT91 NC_NT91_1 NC_NT91_2 1u$/m);
  eq(components.filter(c => c.tied).map(c => [c.ref, c.tied]), [["NT91", [["1", "2"]]]]);
}
{ // Multichannel SPICE netlist must iterate expanded json.components (not empty comps).
  load("hierarchy");
  const mp = cl(), child = mp.documents[0], top = A.sheet("schematic", "Top"), symbol = WaffleSchObjects.make("sheetsymbol", [40, 0], {name: "Repeat(CH,1,1)", sheet: child.id});
  mp.documents.unshift(top); top.items.push(symbol);
  assert.throws(() => scriptHost(mp).api.project.netlist(), /multichannel/, "one channel is named by the module that is not loaded yet, as several are");
  load("multichannel"); symbol.name = "Repeat(CH,1,2)";
  const mcJson = scriptHost(mp).api.project.netlist();
  const mcSpice = scriptHost(mp).api.project.netlist({format: "spice"});
  assert.equal(mcJson.components.length, 14, "multichannel JSON netlist expands both channels");
  assert.equal(mcSpice.components.length, 14);
  for (const re of [/^\* /, /\n\.end\n$/, /^R1_CH1 \S+ \S+ \S+$/m, /^R1_CH2 \S+ \S+ \S+$/m, /^C1_CH1 \S+ 0 10n$/m, /^C1_CH2 \S+ 0 10n$/m])
    assert.match(mcSpice.text, re, "multichannel SPICE netlist includes expanded components");
}
{ // Alt footprint, full-diff oracle for repeated moves & stale approval check.
  const p = cl(), r1 = itemByRef(p, sheet, "R1"), def = p.library.find(d => d.id === r1.def);
  def.footprints = [def.footprint, {...def.footprint, name: "R_ALT"}]; r1.footprintName = "R_ALT";
  assert.equal(scriptHost(p).api.project.netlist().components.find(c => c.ref === "R1").footprint, "R_ALT");
  const pm = cl(), d = docOf(pm, "pcb"), trks = idsOf(pm, d, "track").slice(0, 2), sc = A.clone(pm), ops = [trks[1], trks[0], trks[1]].map(id => ({op: "move", id, dx: 2, dy: 1}));
  API.applyOps(sc, ops, d.id); const oracle = WaffleProposal.build(pm, sc, {allowV1: false}).proposal.ops;
  let reviewed, orig = true; const host = API.headless(pm, {approve: ({proposal}) => (reviewed = proposal.ops, true)}), dr = host.api.proposals.draft("transaction", {ops});
  const sh = API.headless(cl(), {commandCurrent: () => orig, approve() { orig = false; sh.api.documents.active(); orig = true; return true; }});
  const res = sh.api.transaction(tx => tx.setDocument(board.id, {name: "Stale"}));
  eq([host.steps.length, host.api.proposals.review(dr.handle).applied, reviewed, host.project, host.steps.length, res.stale, res.applied, sh.steps, sh.api.documents.active().name],
    [0, oracle.length, oracle, sc, 1, true, 0, [], board.name]);
}
// Transactions, Pin Tags, Sheet Setup & Validation
let r = api.transaction("Add via", tx => { tx.add({kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: "GND"}); });
const viaId = r.added[0], r1 = itemByRef(base, board, "R1"), sr1 = itemByRef(base, sheet, "R1");
eq([r.applied, r.added.length, h.steps.length, byId(h.project, board, viaId).net], [1, 1, 1, "GND"]);
r = api.transaction("Several", tx => { tx.update(r1.id, {ref: "R10", value: "22k"}); tx.move(track.id, 1, 0); tx.remove(viaId); tx.select([r1.id]); return "done"; });
assert.ok(r.applied >= 3 && r.result === "done" && h.steps.length === 2);
api.transaction("Clear value", tx => tx.update(r1.id, {value: ""})); api.transaction("Move sch", tx => tx.move(sr1.id, 2.54, 0));
eq([itemByRef(h.project, board, "R10").value, api.items.get(track.id).points[0][0], api.items.get(viaId), api.selection.get(),
  api.transaction("Nothing", () => 42).applied, h.steps.length, api.items.get(sr1.id).x], ["", track.points[0][0] + 1, null, [r1.id], 0, 4, sr1.x + 2.54]);
{
  const scene = approve => {
    const p = cl(), d = docById(p, sheet.id), defs = new Map(p.library.map(x => [x.id, x])), part = d.items.find(i => i.ref === "R1");
    const at = A.pins(part, defs.get(part.def), "schematic")[0].at, port = WaffleSchObjects.make("power", at, {text: "GNDX"});
    d.items = [...d.items.filter(i => !(i.kind === "wire" && i.points.some(q => A.same(q, at)))), port];
    const sh = API.headless(p, {approve}), undo = [], edit = sh.host.edit;
    sh.host.edit = (fn, ...rest) => (undo.push(J(sh.project)), edit.call(sh.host, fn, ...rest));
    return {h: sh, undo, live: () => byId(sh.project, sheet, port.id), part, port, at, defs, angle: ((part.angle || 0) + 180) % 360};
  };
  let s = scene(() => true), b0 = J(s.h.project), seen;
  const dr = s.h.api.proposals.draft("transaction", {ops: [{op: "transform", id: s.part.id, set: {angle: s.angle}}]});
  eq([[s.live().x, s.live().y], J(s.h.project), s.h.steps.length, dr.changes.some(c => /^GNDX/.test(c.label))], [s.at, b0, 0, true]);
  s = scene(({proposal}) => (seen = proposal, false)); b0 = J(s.h.project);
  eq([s.h.api.transaction("Turn", tx => tx.transform(s.part.id, {angle: s.angle})).applied, !!seen, [s.live().x, s.live().y], J(s.h.project), s.h.steps.length], [0, true, s.at, b0, 0]);
  seen = null; s = scene(({proposal}) => (seen = proposal, true)); assert.ok(s.h.api.transaction("Turn", tx => tx.transform(s.part.id, {angle: s.angle})).applied >= 2);
  const turned = byId(s.h.project, sheet, s.part.id), rest = byId(JSON.parse(s.undo[0]), sheet, s.port.id);
  eq([[s.live().x, s.live().y], seen.ops.some(o => o.id === s.port.id && o.path?.[0] === "x" && o.before === s.at[0]), s.h.steps.length, s.undo.length, [rest.x, rest.y]],
    [A.pins(turned, s.defs.get(turned.def), "schematic")[0].at, true, 1, 1, s.at]);
  const sh = scriptHost(cl()), live = () => docById(sh.project, sheet.id), set = {op: "document", doc: sheet.id, set: {sheet: {size: "A3", orientation: "portrait"}}};
  live().sheet = {titleBlock: "iso", zones: {x: 3}}; assert.ok(sh.api.proposals.draft("transaction", {ops: [set]}).changes?.length); eq(live().sheet, {titleBlock: "iso", zones: {x: 3}});
  assert.ok(sh.api.transaction("Sheet", tx => tx.setDocument(sheet.id, set.set)).applied);
  eq([WaffleSchAppearance.sheetSetup(live()), live().sheet, sh.steps.length],
    [{size: "A3", orientation: "portrait", width: 297, height: 420}, {titleBlock: "iso", size: "A3", orientation: "portrait"}, 1]);
  assert.ok(sh.api.transaction("Sheet", tx => tx.setDocument(sheet.id, {sheet: {size: "none"}})).applied && live().sheet.infinite === true);
}
{ // Bad transactions roll back; applyOps checks unknown ops.
  const b0 = J(h.project), s0 = h.steps.length;
  for (const [fn, re] of [[tx => tx.add({kind: "blob", x: 0, y: 0}), /unknown object kind/], [tx => tx.add({kind: "track", points: [[0, 0]], width: .2, layer: "Top"}), /not valid/],
    [tx => tx.update(track.id, {id: "other"}), /cannot change/], [tx => tx.update(track.id, {width: NaN}), /plain JSON/], [tx => tx.update(track.id, {points: [[0, 0], ["a", 1]]}), /not valid/],
    [tx => tx.add({kind: "part", def: "missing-def", ref: "X1", value: "", x: 0, y: 0}), /not valid/], [tx => tx.remove("missing-id"), /does not exist/],
    [tx => tx.setDocument(board.id, {grid: -1}), /invalid grid/], [tx => tx.setDocument(board.id, {kind: "schematic"}), /cannot be set/],
    [tx => tx.setDocument(board.id, {sheet: {size: "A3"}}), /^Error: Operation 1 \(document\): The sheet setup belongs to a schematic; this document is a pcb\.$/],
    [tx => tx.setDocument(sheet.id, {sheet: {size: "B5"}}),
      /^Error: Operation 1 \(document\): size "B5" is not a size this sheet offers; it is one of A4, A3, .*, none \(none: an infinite sheet\)\.$/],
    [tx => tx.setDocument(sheet.id, {sheet: {titleBlock: "iso"}}), /sheet takes size and orientation/], [tx => tx.add({kind: "via", id: track.id, x: 0, y: 0, diameter: .5}), /already used/],
    [tx => tx.add({kind: "via", x: 0, y: 0, diameter: -1}), /not valid/], [tx => { tx.update(r1.id, {ref: "R99"}); tx.add({kind: "via", x: 0, y: 0, diameter: 0}); }, /not valid/]]) {
    assert.throws(() => api.transaction("Bad", fn), re); assert.equal(J(h.project), b0);
  }
  assert.ok(h.steps.length === s0 && !itemByRef(h.project, board, "R99")); assert.throws(() => API.applyOps(cl(), [{op: "teleport"}], board.id), /unknown operation/);
  eq(API.applyOps(cl(), [{op: "add", doc: board.id, item: {id: "v1", kind: "via", x: 1, y: 1, diameter: .5}}], board.id), {added: ["v1"], removed: 0});
}
// Permissions, Guarded Proposals, Paging, Commands, Events, Storage, Features
{
  const roHost = permHost(cl(), {"read:project": true}), ro = roHost.api, roSnap = J(roHost.project);
  const blind = permHost(cl(), {}).api, grants = {"read:project": true}, rev = permHost(cl(), grants).api;
  assert.ok(ro.items.list().length && blind.units.get() === "mm" && rev.items.count() > 0); delete grants["read:project"];
  throwsAll([[() => ro.transaction("x", tx => tx.remove(track.id)), /propose:edits or write:edits/], [() => ro.proposals.submit(propV2(undefined, [])), /propose:edits or write:edits/],
    [() => ro.pour(), /propose:edits or write:edits/], [() => ro.files.export("a.txt", "x"), /outputs:write/], [() => ro.ui.setPanel("p", {}), /ui:panel/],
    [() => ro.commands.register("a.b", () => 1), /ui:command/], [() => ro.selection.set([]), /ui:panel or ui:command/], [() => blind.items.list(), /read:project/],
    [() => blind.events.on("selectionChanged", () => {}), /read:project/], [() => rev.items.count(), /read:project/]]);
  assert.equal(J(roHost.project), roSnap);
  const pHost = permHost(cl(), {"read:project": true, "propose:edits": true}), pr = pHost.api.transaction("Proposed", tx => tx.update(track.id, {width: .9}));
  eq([pr.applied, pr.proposal.version, pHost.steps.length, byId(pHost.project, board, track.id).width], [0, 2, 0, track.width]);
  const ph = API.headless(cl()), sub = (p, l) => ph.api.proposals.submit(p, l);
  const mkProp = mut => { const c = A.clone(ph.project); mut(byId(c, board, track.id)); return WaffleProposal.build(ph.project, c, {allowV1: false}).proposal; };
  const p1 = mkProp(t => { t.width = .75; });
  assert.ok(sub(p1, "Widen").applied > 0 && byId(ph.project, board, track.id).width === .75 && ph.steps.length === 1);
  assert.throws(() => sub(p1), /changed since this proposal was drafted/); ph.api.transaction("User edit", tx => tx.update(track.id, {width: .5}));
  const later = mkProp(t => { t.width = .6; }); ph.api.transaction("Concurrent edit", tx => tx.update(track.id, {width: .4}));
  throwsAll([[() => sub(later), /changed since/], [() => sub(mkProp(t => { t.points = [[0, 0]]; })), /invalid/],
    [() => sub(propV2(base.name, [{op: "set", target: "item", document: board.id, id: track.id, path: ["__proto__"], after: 1}])), /path|invalid/],
    [() => sub(propV2(base.name, [{op: "set", target: "project", path: ["documents"], after: []}])), /protected/],
    [() => sub({version: 1}), /version 2/], [() => sub(propV2("Other", [{op: "set", target: "project", path: ["name"], after: "x"}])), /another project/]]);
  assert.equal(byId(ph.project, board, track.id).width, .4);
  const big = cl(); big.documents[1].items = Array.from({length: API.MAX_ITEMS + 1}, (_, n) => ({id: "v" + n, kind: "via", x: n % 100, y: Math.floor(n / 100), diameter: .5}));
  const bh = API.headless(big).api; assert.throws(() => bh.items.list({fields: ["id"]}), /limit and offset/);
  eq([bh.items.count(), bh.items.list({limit: 500, offset: API.MAX_ITEMS - 100, fields: ["id"]}).length], [API.MAX_ITEMS + 1, 101]);
  const reg = api.commands.register("test.echo", (a, b) => [b, a], {title: "Echo"}), seen = [], ev = api.events.on("documentChanged", e => seen.push(e));
  eq([api.commands.execute("test.echo", 1, 2), h.call("commands.execute", ["test.echo", [3, 4]])], [[2, 1], [4, 3]]);
  assert.ok(api.commands.list().some(c => c.id === "waffle.undo") && api.commands.list().some(c => c.id === "test.echo" && c.owner === "script"));
  throwsAll([[() => api.commands.execute("waffle.save"), /not available to extensions/], [() => api.commands.execute("waffle.fit"), /headless/],
    [() => api.commands.execute("nope.nothing"), /Unknown command/], [() => api.commands.register("bad id", () => {}), /letters/],
    [() => api.commands.register("waffle.fit", () => {}), /belong to Waffle/], [() => api.commands.register("Waffle.save", () => {}), /belong to Waffle/],
    [() => api.commands.register("atrium.save", () => {}), /belong to Waffle/], [() => api.commands.register("butter.run", () => {}), /Butter command IDs/],
    [() => api.commands.register("Butter.plan", () => {}), /Butter command IDs/],
    // Host-side commands.register validation (bypasses worker facade regex) & reserved/host command hijacking.
    [() => h.call("commands.register", ["bad id", {}]), /letters/],
    [() => h.call("commands.register", ["", {}]), /Command id/],
    [() => h.call("commands.register", [123, {}]), /Command id/],
    ...["save", "delete", "export", "undo", "drc", "fit-document", "doc-tab-1", "theme-toggle", "theme-picker", "escape-done", "route-suggest-accept"].map(id =>
      [() => h.call("commands.register", [id, {}]), /belong to Waffle/]),
    ...["power:GND", "menu:save", "macro:m1", "command:ext:a:b", "bus:route-bus", "assist.ask"].map(id =>
      [() => h.call("commands.register", [id, {}]), /belong to Waffle|reserved/i]),
    [() => api.storage.set("f", () => 1), /JSON/], [() => api.storage.set("big", "x".repeat(300000)), /256 KB/], [() => api.route(), /unavailable/]]);
  { // Host-side keymap ownership check blocks builtin, dynamic host (owner:""), and other-extension commands, while allowing own.
    const fakeKm = {
      "km.builtin": {id: "km.builtin", builtin: true, owner: ""},
      "km.dynamic": {id: "km.dynamic", builtin: false, owner: ""},
      "km.other": {id: "km.other", builtin: false, owner: "other.ext"},
      "km.mine": {id: "km.mine", builtin: false, owner: "caller.ext"}
    };
    const rKm = API.createRegistry();
    const cKm = API.create(h.host, {extension: {id: "caller.ext", permissions: {"ui:command": true}}, registry: rKm, keymapCommand: id => fakeKm[id] || null});
    throwsAll([
      [() => cKm.call("commands.register", ["km.builtin", {}]), /belongs to Waffle/],
      [() => cKm.call("commands.register", ["km.dynamic", {}]), /belongs to Waffle/],
      [() => cKm.call("commands.register", ["km.other", {}]), /belongs to other\.ext/]
    ]);
    assert.equal(cKm.call("commands.register", ["km.mine", {title: "Mine"}]), true);
  }
  { // In-process handler with falsy owner is still refused for untrusted callers.
    const r0 = API.createRegistry();
    let ran = 0;
    r0.commands.set("noowner.empty", {id: "noowner.empty", owner: "", handler: () => ++ran});
    r0.commands.set("noowner.undef", {id: "noowner.undef", handler: () => ++ran});
    const c0 = API.create(h.host, {extension: {id: "caller.ext", permissions: {"ui:command": true}}, registry: r0});
    throwsAll([[() => c0.call("commands.execute", ["noowner.empty", []]), /belongs to no extension/],
      [() => c0.call("commands.execute", ["noowner.undef", []]), /belongs to no extension/]]);
    assert.equal(ran, 0);
  }
  reg.dispose(); h.registry.emit("documentChanged", {revision: 7}); ev.dispose(); h.registry.emit("documentChanged", {revision: 8}); api.storage.set("k", {a: [1, 2]});
  eq([api.commands.list().some(c => c.id === "test.echo"), seen, api.storage.get("k"), api.storage.keys()], [false, [{revision: 7}], {a: [1, 2]}, ["k"]]);
  api.storage.delete("k"); eq([api.storage.get("k"), api.ui.showMessage("hello"), api.ui.showInputBox({value: "d"})], [null, true, "d"]);
  const feats = api.features(), drc = api.drc(), lengths = api.length();
  assert.ok(["bom", "drc", "connectivity", "rules", "length"].every(f => feats.includes(f)) && !feats.includes("route") && Array.isArray(drc.violations) && Number.isFinite(drc.total));
  assert.equal(globalThis.WaffleDRC, undefined); load("pcb-pours", "drc-pours");
  const pp = cl(), dp = docOf(pp, "pcb"), [x, y] = track.points[0]; dp.sourcePourSignature = "0".repeat(16);
  dp.pcbDrawing = {annotations: {}, ...dp.pcbDrawing, pours: [WafflePCBPours.region([[[x - 1, y - 1], [x + 1, y - 1], [x + 1, y + 1], [x - 1, y + 1]]], track.layer, "POURED", {})]};
  assert.ok(scriptHost(pp).api.drc().violations.some(v => v.poured && [v.id, v.otherId].includes(track.id)));
  assert.ok(api.bom().rows.length > 0 && api.rules.query("clearance", {net: "GND", layer: "Top"}).gap === .2 && api.query.connectivity().nets.some(n => n.name === "GND"));
  assert.ok(api.query.connectivity({doc: sheet.id}).nets.length > 0 && lengths.some(e => e.net === "VIN" && e.length > 0) && lengths.every(e => !("segments" in e) && e.segmentCount >= 0));
  assert.ok(api.length({segments: true, nets: ["VIN"]})[0].segments.length > 0 && api.length({nets: ["VIN"]}).length === 1);
  // api.length() forwards project to WaffleLength.lengthSteps for Format-2 diff pair odd-mode delay
  {
    load("impedance");
    const pf = cl(), bf = docOf(pf, "pcb");
    delete bf.rules;
    bf.stackup = {layers: [
      {key: "Top", type: "Signal", thickness: .035},
      {key: "Core", type: "Dielectric", thickness: .2, er: 4.2},
      {key: "Bottom", type: "Plane", thickness: .035}
    ]};
    bf.items.push(
      {id: "dp_p", kind: "track", net: "SIG_ALPHA", layer: "Top", width: .2, points: [[0, 0], [25, 0]]},
      {id: "dp_n", kind: "track", net: "SIG_BETA", layer: "Top", width: .2, points: [[0, .35], [25, .35]]}
    );
    const noRuleDelay = scriptHost(JSON.parse(JSON.stringify(pf))).api.length({nets: ["SIG_ALPHA"]})[0].delay;
    WaffleRules.store(bf, pf, {
      version: 2, units: "mm",
      diffPairs: [{name: "DP_API", positive: "SIG_ALPHA", negative: "SIG_BETA"}],
      list: [{id: "dp-api", type: "diffPairsRouting", name: "DPAPI", enabled: true, priority: 1, gapPreferred: .15, gapMin: .15, widthPreferred: .2, scope: {kind: "diffpair", value: "DP_API"}}]
    });
    const withRuleDelay = scriptHost(JSON.parse(JSON.stringify(pf))).api.length({nets: ["SIG_ALPHA"]})[0].delay;
    assert.ok(noRuleDelay > 0 && withRuleDelay > 0 && Math.abs(withRuleDelay - noRuleDelay) > 1e-4,
      `api.length() must forward project for Format-2 odd-mode pairCoupling delay (noRule=${noRuleDelay}, withRule=${withRuleDelay})`);
  }
  assert.ok(API.describe().some(m => m.method === "items.list" && m.permission === "read:project") && API.describe().some(m => m.method === "transaction.commit" && m.permission === "edit"));
}
assert.equal(J(base), frozen);
require("../support/async-suite.cjs")(async () => {
  const runH = (code, opts, inp = base) => S.runHeadless(inp, code, opts);
  const jobRes = async (code, inc = false) => { const j = S.headlessStart(J({code, timeoutMs: 1000}), frozen); await tick(); return [JSON.parse(S.headlessTake(j, {includeProject: inc})), j]; };
  const renumber = `const parts = await api.items.list({kind: "part", fields: ["id", "ref", "x"]});
    const caps = parts.filter(p => p.ref.startsWith("C")).sort((a, b) => b.x - a.x); console.log("caps", caps.length);
    await api.transaction("Reverse caps", tx => caps.forEach((p, n) => tx.update(p.id, {ref: "C" + (n + 1)})));
    await api.transaction("Tag", tx => tx.update(caps[0].id, {value: "tagged"})); return {count: caps.length, first: caps[0].ref};`;
  let out = await runH(renumber, {timeoutMs: 2000}); A.validate(out.project);
  eq([out.ok, out.result, out.transactions, out.log.find(l => l.level === "info"), itemByRef(out.project, board, "C1").x, itemByRef(out.project, board, "C1").value, J(base)],
    [true, {count: 2, first: "C2"}, 2, {level: "info", text: "caps 2"}, 19.4, "tagged", frozen]);
  eq([(await runH("return (await api.project.info()).name", {}, frozen)).result,
    (await runH("return [typeof Waffle, typeof WaffleAPI, typeof globalThis, typeof require, typeof api, typeof args]", {args: {a: 1}})).result,
    (await runH("return new Map([[1, 2]])")).result], [base.name, ["undefined", "undefined", "undefined", "undefined", "object", "object"], [[1, 2]]]);
  out = await runH(`await api.transaction("ok", tx => tx.update(${J(track.id)}, {width: .5})); await api.transaction("bad", tx => tx.add({kind: "track", points: [[0, 0]]}));`);
  assert.ok(!out.ok && /not valid/.test(out.error.message) && out.transactions === 1 && byId(out.project, board, track.id).width === .5);
  for (const [inp, code, opts, re, docsLen] of [[base, "const x = 1;\nnull.boom;", {}, /null/, 2], [base, "for (;;) await api.items.count();", {timeoutMs: 30}, /time limit/],
    [base, "return api.transaction(tx => tx.remove(" + J(track.id) + "))", {write: false}, /propose:edits or write:edits/], [{format: "nope"}, "return 1", {}, null]]) {
    out = await runH(code, opts, inp); assert.equal(out.ok, false);
    if (re) assert.match(out.error.message, re); else assert.equal(out.project, null);
    if (docsLen) assert.equal(out.project.documents.length, docsLen);
  }
  for (const [code, want] of [["return 1n", "1"], ["return new Map([['id', {key: 'real', n: 1}]])", [["id", {key: "real", n: 1}]]], ["return new Map([['id', {n: 1}]])", [{key: "id", n: 1}]],
    ["return new Map([[2n, {a: 1}], ['m', new Map([['a', 1]])], ['d', new Date(0)]])", [{key: "2", a: 1}, ["m", [["a", 1]]], ["d", "1970-01-01T00:00:00.000Z"]]],
    ["return [new Set([1n]), new BigInt64Array([5n]), new Uint8Array([1, 2]), new Date(NaN), NaN, undefined]", [["1"], ["5"], [1, 2], null, null, null]],
    ["const a = {n: 1}; a.self = a; a.again = a; return a", {n: 1, self: null, again: null}]]) {
    const [res] = await jobRes(code); eq([res.ok, res.result], [true, want], code);
  }
  // What a script returns or logs is bounded in size, and in time. The clock is the suite's: it stands still, or each look at it takes 100 ms.
  const runAt = (step, code) => { let now = Date.now(); return withProps(Date, {now: () => now += step}, () => runH(code, {timeoutMs: 300})); };
  for (const code of ["let o = {}; for (let i = 0; i < 30; i++) o = {a: o, b: o}; return o", "const a = Array(1e5).fill(0); return Array(100).fill(a)"])
    for (const [step, re] of [[0, /too large to return/], [100, /time limit while preparing its result/]]) {
      out = await runAt(step, code); assert.ok(!out.ok && re.test(out.error.message) && out.result === null, code);
    }
  out = await runAt(0, "const s = 'x'.repeat(1e6); return Array(200).fill(s)"); assert.ok(!out.ok && /too large to return/.test(out.error.message));
  const logBig = "let o = {}; for (let i = 0; i < 30; i++) o = {a: o, b: o}; console.log(o); return 1";
  out = await runAt(0, logBig); eq([out.ok, out.result, out.log], [true, 1, [{level: "info", text: "[object Object]"}]]);
  out = await runAt(100, logBig); eq([out.ok, out.error.message, out.log], [false, "The script exceeded its 300 ms time limit.", [{level: "info", text: "[object Object]"}]], "a script that ends late keeps its log");
  let bigG = {}; for (let i = 0; i < 30; i++) bigG = {a: bigG, b: bigG}; const shared = {n: 1};
  throwsAll([[() => API.toPlain(bigG, true, {values: 1e5}), /too large to return/], [() => API.toPlain(bigG, true, {deadline: Date.now() - 1, late: "late"}), /^Error: late$/]]);
  eq(API.toPlain([shared, shared], true), [{n: 1}, {n: 1}]);
  const [taken, job] = await jobRes("return (await api.items.count({kind: 'via'}))", true);
  eq([taken.done, taken.ok, taken.result, taken.project.name, JSON.parse(S.headlessTake(job)).ok], [true, true, 5, base.name, false]);
  // Lazy WaffleERC, BOM saved-view WaffleQueryFilter & folder closure wait.
  const asked = [], filter = globalThis.WaffleQueryFilter, pBom = cl();
  await withGlobals({WaffleERC: undefined}, () => withFakeLazy(async g => (asked.push(g), globalThis.WaffleERC = {run: () => ({violations: [], lazy: true})}), ["WaffleERC"],
    async () => eq([await scriptHost(cl()).api.erc(), asked], [{violations: [], lazy: true}, ["WaffleERC"]])));
  asked.length = 0; WaffleBOM.saveView(pBom, {name: "One resistor", query: 'part where ref = "R1"'}); const bApi = scriptHost(pBom).api;
  await withGlobals({WaffleQueryFilter: undefined}, () => withFakeLazy(async n => { asked.push(n); load("query-filter"); globalThis.WaffleQueryFilter ??= filter; }, async () => {
    assert.ok(bApi.bom().rows.length && WaffleBOM.prepare(pBom, {}) === undefined && !asked.length);
    eq([(await bApi.bom({view: "One resistor"})).lineCount, asked], [1, ["WaffleQueryFilter"]]);
  }));
  const p = cl(), b2 = p.documents.pop(), loads = []; let complete = false, release, perms = {"read:project": true};
  const folder = {completeFor: () => complete, requireClosure: o => (loads.push(o.purpose), new Promise(res => { release = () => { p.documents.push(b2); complete = true; res(); }; }))};
  const core = API.create({project: () => p, documentId: () => p.documents[0].id, revision: () => 0, edit: f => f(), folderProject: () => folder},
    {extension: {id: "x", get permissions() { return perms; }}});
  assert.equal(typeof core.call("units.get"), "string"); const listed = core.call("documents.list"); eq([typeof listed.then, loads], ["function", ["extension"]]);
  release(); eq([(await listed).map(d => d.id), core.call("documents.list").length], [base.documents.map(d => d.id), 2]);
  complete = false; const denied = core.call("items.list", [{kind: "part"}]); perms = {}; release(); await assert.rejects(denied, /read:project/);
  perms = {"read:project": true}; complete = false; await Promise.resolve(core.call("slides.list")).catch(() => {}); eq(loads, ["extension", "extension"]);
  { // Overlapping/nested tx, concurrent edit, lock/validation isolation, sheet prepare & raw tokens.
    const th = scriptHost(cl()), trks = idsOf(th.project, board, "track");
    const ov = await Promise.all([mvTx(th.api, "A", trks[0]), mvTx(th.api, "B", trks[1], async () => { await null; await null; })]);
    const outer = await th.api.transaction("Outer", async tx => { tx.move(trks[2], 1, 0); return (await th.api.transaction("Inner", i => i.move(trks[3], 1, 0))).applied; });
    eq([ov.map(r => r.applied), outer.applied, outer.result, th.steps], [[1, 1], 1, 1, ["A", "B", "Inner", "Outer"]]);
    const wid = await th.api.transaction("Double", async tx => {
      const seen = th.api.items.get(trks[4]).width; await null; th.host.edit(() => { byId(th.project, board, trks[4]).width = 0.77; }, "User"); tx.update(trks[4], {width: seen * 2});
    });
    eq([wid, th.api.items.get(trks[4]).width], [{applied: 0, stale: true, result: undefined}, 0.77]);
    th.host.edit(() => { byId(th.project, board, trks[5]).locked = true; }, "Lock");
    const proj = th.project, sibs = await Promise.all([mvTx(th.api, "Free", trks[6], async () => { await null; await null; }), mvTx(th.api, "Locked", trks[5]),
      th.api.transaction("Invalid", async tx => { await null; tx.update(trks[7], {kind: "via"}); }).catch(e => e.message)]);
    eq([sibs.map(r => r.applied ?? r.replace(/:.*/, "")), sibs[1].blocked, th.project === proj, th.steps.slice(-3)], [[1, 0, "Operation 1 (update)"], true, true, ["User", "Lock", "Free"]]);
    const place = globalThis.WaffleSchPlace, prevPrep = WaffleAPICalls.registerPrepare("transaction", "sch-place", ({project: q, ids}) =>
      !globalThis.WaffleSchPlace && globalThis.WaffleLazy && q.documents.some(d => d.kind === "schematic" && d.items.some(i => ids.has(i.id))) ? () => WaffleLazy.need("WaffleSchPlace") : null);
    try {
      await withGlobals({WaffleSchPlace: undefined}, () => withFakeLazy(() => tick(5).then(() => { globalThis.WaffleSchPlace = place; }), ["WaffleSchPlace"], async () => {
        const syms = idsOf(th.project, sheet, "part");
        const mv = await Promise.all([th.api.transaction("Sheet A", async tx => { await null; tx.move(syms[0], 2.54, 0); }),
          th.api.transaction("Sheet B", async tx => { await null; await null; tx.move(syms[1], 2.54, 0); })]);
        eq(mv.map(r => r.applied), [4, 3]);
      }));
    } finally { WaffleAPICalls.registerPrepare("transaction", "sch-place", prevPrep); }
    const ro2 = permHost(cl(), {"read:project": true}, {extId: "script"}), rename = n => ["Rename", [{op: "document", doc: board.id, set: {name: n}}], null];
    eq([await ro2.api.transaction(() => 42), (await runH("return api.transaction(tx => 42)", {write: false})).result, th.call("transaction.commit", rename("Raw")).applied,
      docById(th.project, board.id).name], [{applied: 0, result: 42}, {applied: 0, result: 42}, 1, "Raw"]);
    const token = th.call("transaction.begin"); assert.equal(th.call("transaction.commit", [...rename("Once"), token]).applied, 1);
    for (const u of [token, "forged"]) eq(th.call("transaction.commit", [...rename("Again"), u]), {applied: 0, stale: true});
    throwsAll([[() => ro2.call("transaction.commit", rename("RO")), /propose:edits or write:edits/], [() => th.call("transaction.commit", {length: 2}), /Transaction operations must be a list/]]);
    let cur = true; const lat = API.headless(cl(), {commandCurrent: () => cur}); cur = false; lat.api.documents.active(); cur = true;
    eq(lat.call("transaction.commit", rename("Late")), {applied: 0, stale: true});
  }
  { // Session predicate: render refill vs authored edit vs draft switch vs 100 open tx vs revocation.
    const inner = API.headless(cl(), {}); let render = 0, authored = 0, askedN = 0, loaded, ep = 0;
    const host = mkSess({...inner.host, revision: () => render, authoredRevision: () => authored, activeProjectId: () => (askedN++, "session"),
      edit(fn, l) { const ok = inner.host.edit(fn, l); if (ok !== false) { render++; authored++; } return ok; }});
    const sApi = API.create(host, {extension: {id: "script", permissions: {...API.SCRIPT_PERMISSIONS}}, approve: () => true}).api;
    const refill = () => { render++; }, trks = idsOf(inner.project, board, "track");
    assert.equal((await mvTx(sApi, "Move", trks[0], async () => { await null; refill(); })).applied, 1);
    await withGlobals({WaffleERC: undefined}, () => withFakeLazy(() => new Promise(res => { loaded = () => { globalThis.WaffleERC = {run: () => ({violations: []})}; res(); }; }),
      ["WaffleERC"], async () => {
        let rd = sApi.erc(); refill(); loaded(); eq(await rd, {violations: []});
        delete globalThis.WaffleERC; rd = sApi.erc(); host.edit(() => { inner.project.name = "Edited"; }, "Rename"); loaded(); await assert.rejects(rd, /design changed/);
      }));
    let dr = sApi.proposals.draft("transaction", {ops: [{op: "move", id: trks[4], dx: 1, dy: 0}]}); refill(); assert.equal(sApi.proposals.review(dr.handle).applied, 1);
    dr = sApi.proposals.draft("transaction", {ops: [{op: "move", id: trks[4], dx: 1, dy: 0}]}); host.edit(() => { inner.project.name = "Edited again"; }, "Rename again");
    assert.equal(sApi.proposals.review(dr.handle).stale, true);
    eq(await mvTx(sApi, "Late", trks[1], async () => { await null; inner.project.revision = {id: "B", letter: "B"}; }), {applied: 0, stale: true, result: undefined});
    const sw = await Promise.all([mvTx(sApi, "Before", trks[2]), mvTx(sApi, "After", trks[3], async () => { await null; await null; inner.project.revision = {id: "C", letter: "C"}; })]);
    const under = await sApi.transaction("Double", async tx => {
      const seen = sApi.items.get(trks[4]).width; await null; host.edit(() => { byId(inner.project, board, trks[4]).width = 0.77; }, "User"); tx.update(trks[4], {width: seen * 2});
    });
    eq([sw.map(r => r.applied), inner.steps, under, sApi.items.get(trks[4]).width],
      [[1, 0], ["Move", "Rename", "Proposed edit", "Rename again", "Before", "User"], {applied: 0, stale: true, result: undefined}, 0.77]);
    for (let n = 0; n < 100; n++) sApi.transaction(() => new Promise(() => {})); await null; askedN = 0; sApi.documents.active(); assert.ok(askedN < 10);
    const perms = {"read:project": true, "write:edits": true};
    eq(await mvTx(API.create(host, {extension: {id: "script", permissions: perms}, editEpoch: () => ep}).api, "Move", trks[5], async () => { await null; ep++; delete perms["write:edits"]; }),
      {applied: 0, revoked: true, result: undefined});
  }
  { // Workspace window client, revision store wait & security regressions.
    globalThis.crypto ??= {randomUUID: WaffleUUID.next}; load("leave-project", "project-window-client");
    const C = WaffleProjectWindowClient, copyP = p => JSON.parse(J(p)), main = {project: copyP(base), revision: 1};
    const b = docOf(main.project, "pcb"), trks = idsOf(main.project, b, "track"), trk = (p, n) => byId(p, b, trks[n]);
    main.project.id = "main"; let project = copyP(main.project), authored = 1, after = () => {};
    const host = mkSess({project: () => project, doc: () => docById(project, b.id), currentId: () => b.id, documentId: () => b.id,
      authoredRevision: () => authored, revision: () => authored, folderProject: () => null, on() {}, select() {}, selection: () => [], highlight: () => "", info() {},
      async replaceProject(p, o) { project = p; if (!o.sameRevision) authored++; return true; },
      edit(fn, l, _, sc) { const bf = copyP(project); fn(); const nw = copyP(project); project = bf;
        return {shown: C.submit(bf, nw, l, sc).catch(e => e.unknown ? {unknown: true, error: e.message} : false)}; }});
    const wHost = {async workspaceWindow({operation: op, value}) {
      if (op === "describe") return {writer: false, project: "main", window: "second", tab: b.id};
      if (op === "snapshot") { if (main.project.id !== "main") throw Error("The selected project tab is unavailable.");
        return copyP({document: b.id, revision: main.revision, epoch: "main", project: main.project}); }
      if (value.kind !== "edit") return true; if (value.data.revision !== main.revision) return {refused: "The project changed."};
      WaffleProposal.applyChecked(main.project, {...propV2(main.project.name, value.data.ops), tool: "workspace-edit", source_sha256: null}, {designators: false, trial: false});
      return {id: value.data.id, revision: ++main.revision, ...after()};
    }};
    await withGlobals({WaffleNavHost: host, WaffleHost: wHost}, () => withFakeLazy(async () => globalThis.WaffleProposal, async () => {
      await C.receive({type: "arrival", tab: b.id});
      const {api: wApi} = API.create(host, {extension: {id: "script", permissions: {"read:project": true, "write:edits": true}}, approve: async () => true, group: {}});
      const x = n => trk(main.project, n).points[0][0], from = x(0), refill = () => C.receive({type: "change"});
      const move = (n, w) => wApi.transaction("Move", async tx => { await w?.(); tx.move(trks[n], 1, 0); });
      eq(await move(0, refill), {applied: 1, added: [], removed: 0, result: undefined});
      const dr = await wApi.proposals.draft("transaction", {ops: [{op: "move", id: trks[1], dx: 1, dy: 0}]}); await refill();
      assert.equal((await wApi.proposals.review(dr.handle)).applied, 1);
      let userEdits; const user = new Promise(res => { userEdits = res; });
      after = () => { after = () => {}; const mine = copyP(project); trk(mine, 2).width += 1; userEdits(C.submit(project, mine, "Widen")); };
      const [f1, o1] = await Promise.all([move(0), move(1, () => user)]); eq([(await user).held, f1.applied, o1.applied, o1.stale], [true, 1, 0, true]);
      after = () => ({error: "The recovery store is full."}); eq(await move(0), {applied: 1, added: [], removed: 0, error: "The recovery store is full.", result: undefined});
      after = () => { throw Error("The main window has gone."); }; const [lost, ov] = await Promise.all([move(0), move(1, async () => { await null; })]);
      eq([lost, ov.applied, ov.stale], [{applied: null, unknown: true, added: [], removed: 0, error: "The main window has gone.", result: undefined}, 0, true]);
      await refill(); after = () => { main.project.id = "other"; return {}; };
      eq([(await move(0)).applied, x(0)], [1, from + 5]); main.revision++; eq([(await move(0)).blocked, x(0)], [true, from + 5]);
    }));
    const store = globalThis.WaffleRevisionStore; let rp, ep, grants, perms, loaded;
    const rHost = mkSess({project: () => rp, documentId: () => rp.documents[0].id, projectEpoch: () => ep, edit: fn => (fn(), true)});
    const op = (p, after, before) => propV2(base.name, [{op: "set", target: "project", path: [p], before, after}]);
    const revise = during => withGlobals({WaffleRevisionStore: undefined}, () => withFakeLazy(() => new Promise(res => { loaded = () => { globalThis.WaffleRevisionStore = store; res(store); }; }),
      async () => {
        rp = cl(); ep = 1; grants = 1; perms = {"read:project": true, "write:edits": true};
        const pend = API.create(rHost, {extension: {id: "script", permissions: perms}, editEpoch: () => grants}).api.proposals.submit(
          op("revision", {id: WaffleUUID.next(), letter: "A", status: "draft"}), "Revise");
        assert.equal(typeof pend.then, "function"); const askedP = rp; during(); loaded(); return [await pend, askedP.revision?.letter, rp.revision?.letter];
      }));
    eq([await revise(() => { rp = A.clone(rp); }), await revise(() => { delete perms["write:edits"]; grants++; }), await revise(() => { rp = A.clone(rp); ep++; })],
      [[{applied: 1}, undefined, "A"], [{applied: 0, revoked: true}, undefined, undefined], [{applied: 0, stale: true}, undefined, undefined]]);
    withGlobals({WaffleRevisionStore: undefined}, () => { ep = 1; perms = {"read:project": true, "write:edits": true};
      eq(API.create(rHost, {extension: {id: "script", permissions: perms}}).api.proposals.submit(op("name", "Plain", base.name), "Rename"), {applied: 1}); });
    const s2 = scriptHost(cl()).api, proto = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"x":2},"prototype":{"y":3},"safe":4}');
    eq([s2.items.list({kind: "part", fields: ["constructor", "__proto__", "ref"], limit: 1}).map(Object.keys), s2.units.toMm(100, "MIL"), s2.units.format(2.54, "MM")], [[["ref"]], 2.54, "2.54 mm"]);
    throwsAll([...["extensions", "scripts"].map(f => [() => s2.proposals.submit(propV2(s2.project.info().name, [{op: "set", target: "project", path: [f], after: []}])), /code/]),
      ...[["toMm", "parsec"], ["fromMm", "invalid"], ["toMm", "constructor"], ["fromMm", "__proto__"], ["toMm", 1n]].map(([m, u]) => [() => s2.units[m](1, u), /Unknown unit/]),
      [() => s2.transaction("proto-guard", tx => { tx.update(board.items[0].id, proto); }), /plain JSON/]]);
    assert.equal(({}).polluted, undefined);
  }
  console.log("atrium-api tests passed");
});
