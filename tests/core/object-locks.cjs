"use strict";
// Locked objects (Waffle.locks): held vs open fields, groups/unions, settled follow counts,
// automatic edits, journal lockedChanges, scripts, MCP commands, tools, editOrThrow & panel check.
const {assert, load, suite, throwsAll, eqTable, via, scriptHost, withGlobals, docOf, docById, inventoryFrom} = require("../support/kernel-test.cjs");
const WaffleCommandsHeadless = require("../support/command-host.cjs"), fs = require("node:fs"), path = require("node:path");
load("model", "parts", "spatial", "sch-objects", "hierarchy", "altium-rules", "net-intent", "signals", "undo-store", "commit", "headless-keeper",
  "atrium-api", "proposal", "rules", "more-rules", "legacy-command-contract", "commands-headless", "pcb-edit", "router", "pcb-pours",
  "length-tuning", "bus-route", "annotate", "testpoint-manager", "eco", "xsignals", "component-swap", "project-session");
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, L = A.locks, eq = assert.deepEqual, {test, finish} = suite("object locks");
globalThis.ATRIUM_UNDO_VERIFY = "throw";
const DEF = {id: "x", name: "R", category: "R", prefix: "R", value: "1k", symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
  footprint: {name: "R", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
const board = items => { const p = A.project("Locks", [DEF]), d = docOf(p, "pcb"); d.items = items; return {p, d}; }, ids = l => l.map(i => i.id).sort();
const pt = (id, ref, x, o) => ({id, kind: "part", def: "x", ref, value: "1k", x, y: 0, angle: 0, ...o});
const OPEN = ["ref", "designatorLocked", "link", "value", "parameters", "paramShow", "partChoices", "boundTo",
  "dnp", "pinNets", "unit", "part", "unionId", "groupId", "pourIndex", "priority", "copperBasis"];

test("locks hold non-open fields, group/union rules, settled counts & automatic declarations", () => {
  const before = via("a", 1, {locked: true}), refused = after => (L.begin(), ids(L.refused([{before, after}])));
  eqTable(refused, [[[{...before, x: 2}], ["a"]], [[null], ["a"]], [[{...before, note: "n"}], ["a"]], [[{...before, value: "2k", x: 2}], ["a"]],
    [[{...before, x: 2, locked: undefined}], []], [[{locked: true, ...before}], []], [[{...before, dnp: undefined}], []]]);
  eq(Object.keys(L.OPEN).sort(), [...OPEN].sort());
  for (const f of OPEN) eq([L.holds(f), refused({...before, [f]: {}})], [false, []], f);
  for (const f of ["x", "y", "angle", "mirror", "layer", "net", "points", "width", "diameter", "drill", "def", "footprintName", "shelved", "clearance", "a field added later"])
    eq([L.holds(f), refused({...before, [f]: "Z"})], [true, ["a"]], f);
  L.begin(); eq([L.refused([{before: via("a", 1), after: {...via("a", 2), locked: true}}]), L.message([{kind: "part", ref: "R1"}]),
    L.message([{kind: "via", net: "N"}, {kind: "track"}]), L.message([{kind: "netlabel", text: "SIG"}])],
  [[], "R1 is locked — unlock in Inspector", "2 objects are locked — unlock in Inspector", "SIG is locked — unlock in Inspector"]);
  const free = via("a", 1), held = via("b", 2, {locked: true}), tied = o => [{...free, unionId: "u"}, {...held, unionId: "u"}, ...o];
  eqTable((items, o) => { const g = L.group(items, o); return [ids(g.items), g.kept, g.refusal]; }, [
    [[[free]], [["a"], "", null]], [[[free, held]], [["a"], " (1 locked kept)", null]], [[[held]], [[], " (1 locked kept)", "N via is locked — unlock in Inspector"]],
    [[tied([via("c", 3)])], [[], " (1 locked kept)", "Grouped objects stay together. N via is locked — unlock in Inspector"]],
    [[tied([]), {moves: new Set()}], [["a"], " (1 locked kept)", null]], [[tied([via("c", 3)]), {moves: new Set(["c"])}], [["a", "c"], " (1 locked kept)", null]]]);
  eq([L.kept(0), L.kept(2, {opened: 1}), L.kept(2, {opened: 3}), L.kept(1, {followed: [{kind: "wire"}]}), L.kept(0, {followed: [{kind: "wire"}, {kind: "dimension"}]})],
    ["", " (2 locked kept, 1 connection opened)", " (2 locked kept, 3 connections opened)", " (1 locked kept, 1 locked wire followed)", " (2 locked objects followed)"]);
  const wire = (id, x) => ({id, kind: "wire", points: [[0, 0], [x, 0]], locked: true}), w = wire("w", 1), z = wire("z", 1);
  const dim = {id: "d", kind: "graphic", points: [[0, 0], [1, 0]], dimension: {refs: [null, null]}, locked: true}, items = [free, w, z, dim];
  const editW = (...mv) => { L.begin(); L.automatic("attached", [w]); return ids(L.refused(mv.map(i => ({before: i, after: wire(i.id, 3)})))); };
  const all = L.group(items), parts = L.group([items[0]]);
  eq([all.kept, parts.kept, editW(w, z), ids(L.followed()), all.kept, parts.kept], [" (3 locked kept)", "", ["z"], ["w"], " (2 locked kept, 1 locked wire followed)", " (1 locked wire followed)"]);
  L.settled([{before: dim, after: {...dim, points: [[0, 0], [1 + 1e-9, 0]], dimension: {...dim.dimension, anchor: [[0, 0], [1, 0]]}}}]);
  assert.equal(parts.kept, " (1 locked wire followed)");
  L.settled([{before: dim, after: {...dim, points: [[0, 0], [2, 0]]}}, {before: z, after: {...z, locked: undefined, points: []}}, {before: z, after: null}]);
  eq([all.kept, parts.kept], [" (1 locked kept, 2 locked objects followed)", " (2 locked objects followed)"]);
  L.settled([{before: w, after: w}]); const next = L.group(items); eq([parts.kept, next.kept, editW(), next.kept], [" (1 locked object followed)", " (3 locked kept)", [], " (3 locked kept)"]);
  const both = ["a", "b"].map(id => ({before: via(id, 1, {locked: true}), after: via(id, 2, {locked: true})}));
  L.begin(); L.automatic("attached", [{id: "a"}]); eq(ids(L.refused(both)), ["b"]); L.automatic("synced"); eq(L.refused(both), []); L.begin(); eq(ids(L.refused(both)), ["a", "b"]);
  eq([L.declared("restored", () => 7)(), L.refused(both)], [7, []]); assert.throws(() => L.automatic("because"), /Unknown automatic edit/);
  for (const [why, text] of Object.entries({...L.AUTOMATIC, ...L.OPEN})) assert.ok(text.length > 15, why);
});

test("journal lockedChanges, scripts, commands, tools, automatic work, editOrThrow & panel scan", () => {
  const {p, d} = board(["a", "b", "c", "d", "e"].map((id, n) => via(id, n, id === "c" ? {} : {locked: true})));
  const history = [], future = [], item = id => d.items.find(i => i.id === id), hint = (...xs) => ({doc: d, items: xs}); U.reset(); U.mark(p, {}); U.prime();
  const edit = fn => {
    const before = U.mark(p, {}), held = L.held(p), touched = fn();
    const s = [ids(J.lockedChanges(touched).map(c => c.before)), ids(J.lockedChanges(undefined).map(c => c.before)), ids(L.changes(held, p).map(c => c.before))];
    eq(s[0], s[1]); eq(s[1], s[2]); U.checkpoint(history, future, before, "e"); J.record(p, touched); return s[0];
  };
  for (const [fn, want] of [[() => (item("a").x = 9, hint(item("a"))), ["a"]], [() => (item("c").x = 9, hint(item("c"))), []],
    [() => { const b = item("b"); d.items.splice(1, 1); return hint(b); }, ["b"]], [() => { d.items = d.items.filter(i => i.id !== "d"); return hint(); }, ["d"]],
    [() => { const w = item("e"), n = {...w, x: 7}; d.items[d.items.indexOf(w)] = n; return hint(n); }, ["e"]], [() => (item("c").locked = true, hint(item("c"))), []],
    [() => (item("c").x = 3, hint(item("c"))), ["c"]], [() => (delete item("c").locked, hint(item("c"))), ["c"]], [() => (item("c").x = 4, hint(item("c"))), []],
    [() => { const n = via("n", 5, {locked: true}); d.items.unshift(n); return hint(n); }, []], [() => (item("n").x = 6, hint(item("n"))), ["n"]],
    [() => (d.items.reverse(), {doc: d, items: [], order: true}), []]]) eq(edit(fn), want);
  const {p: p2, d: d2} = board([{id: "lk-doc", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]], locked: true},
    {id: "other", kind: "track", layer: "Top", width: 0.2, points: [[0, 5], [5, 5]]}]);
  U.reset(); U.mark(p2); d2.items[0].width = 0.5;
  assert.ok(J.lockedChanges({doc: d2, items: [d2.items[1]]}).some(h => h.before?.id === "lk-doc" && h.after?.width === 0.5));
  d2.items[0].width = 0.2; const lk = d2.items[0]; lk.id = "other"; d2.items.splice(0, 1);
  assert.ok(J.lockedChanges().some(h => h.before?.id === "lk-doc" && h.after === null));
  lk.id = "lk-doc"; d2.items.unshift(lk); const idx = p2.documents.indexOf(d2);
  p2.documents[idx] = {...d2, items: [...d2.items, {id: "added", kind: "track", layer: "Top", width: 0.2, points: [[1, 1], [2, 2]]}]};
  eq(J.lockedChanges(), []); p2.documents.splice(idx, 1); eq(J.lockedChanges(), []); U.reset();
  const {p: ps} = board([via("a", 1, {locked: true}), via("b", 2)]), said = [], h = scriptHost(ps, {info: t => said.push(t)});
  const items = () => docOf(h.project, "pcb").items, snap = JSON.stringify(h.project);
  assert.equal(h.host.edit(() => { for (const i of items()) i.x += 1; }), false);
  eq([JSON.stringify(h.project), h.steps.length, h.host.revision(), said], [snap, 0, 0, ["N via is locked — unlock in Inspector"]]);
  assert.ok(h.host.edit(() => { items()[1].x = 5; }) !== false && h.host.edit(() => { delete items()[0].locked; items()[0].x = 5; }) !== false && h.steps.length === 2);
  const run = (name, args) => { const bp = board([pt("a", "R1", 0, {locked: true}), pt("b", "R2", 9)]); WaffleCommandsHeadless.run(bp.p, name, {document_id: bp.d.id, ...args}); return bp.d.items; };
  throwsAll([[() => run("swap_components", {ids: ["a", "b"]}), /R1 is locked/], [() => run("edit_components", {changes: [{component_id: "a", value: "2k", x: 5}]}), /R1 is locked/]]);
  eq([new Set(run("union", {ids: ["a", "b"], op: "create"}).map(i => i.unionId || i.id)).size, run("edit_components", {changes: [{component_id: "a", value: "2k"}]})[0].value,
    run("edit_components", {changes: [{component_id: "a", x: 5}], include_locked: true})[0].x, run("edit_components", {changes: [{component_id: "b", value: "2k"}]})[1].value,
    run("set_locked", {ids: ["a"], locked: false})[0].locked], [1, "2k", 5, "2k", undefined]);
  const tune = locked => {
    const {d: td} = board([20, 24, 30].map((x, n) => ({id: "t" + n, kind: "track", layer: "Top", width: .2, net: "D" + n,
      points: [[0, n * 6], [x, n * 6]], ...(locked && !n ? {locked: true} : {})})));
    td.lengthTuning = {version: 1, groups: [{name: "Bus", members: ["D0", "D1", "D2"], tolerance: .1}], targets: {"group:Bus": 30}};
    const r = WaffleLength.autoTune(td, new Map(), {style: "mitered", amplitude: 1, gap: .3}); return [r.fixed.length, r.locked];
  };
  const tp = board([via("a", 1, {locked: true, fabTestpoint: "Bottom"}), via("b", 5, {fabTestpoint: "Bottom"}), via("e", 9, {locked: true}), via("c", 13)]);
  tp.d.rules = WaffleRules.create(); const asgn = WaffleTestpointManager.autoAssign(tp.d, new Map(), tp.d.rules, {project: tp.p, minCount: 3});
  delete tp.d.items[3].fabTestpoint; const clr = WaffleTestpointManager.clear(tp.d, {kind: "fab"});
  const pd = board([pt("a", "U1", 0, {locked: true}), pt("b", "U2", 0)]).d, pr = WaffleXSignals.importPinDelays(pd, "Designator,Pin,Delay (ps)\nU1,1,5\nU2,1,7");
  eq([tune(false), tune(true), [asgn.assigned, asgn.locked, ids(asgn.touched)], [clr.cleared, clr.locked, ids(clr.touched), tp.d.items[0].fabTestpoint],
    [pr.parts, pr.locked, pd.items[0].pinDelays, pd.items[1].pinDelays]], [[2, []], [1, ["t0"]], [1, 1, ["c"]], [1, 1, ["b"], "Bottom"], [["U2"], ["U1"], undefined, {1: 7}]]);
  const through = (proj, change, read) => {
    for (const dm of proj.documents) for (const i of dm.items) i.locked = true;
    const th = scriptHost(proj, {info: t => assert.fail(t)}), bf = JSON.stringify(read(th.project));
    assert.ok(th.host.edit(() => change(th.project)) !== false && JSON.stringify(read(th.project)) !== bf);
  };
  const partOf = (proj, k, ref) => docOf(proj, k).items.find(i => i.ref === ref);
  const eco = WaffleParts.example(); partOf(eco, "schematic", "R1").value = "2 kΩ"; through(eco, x => WaffleECO.update(x), x => partOf(x, "pcb", "R1").value);
  const ann = WaffleParts.example(); partOf(ann, "schematic", "R1").ref = "R?";
  through(ann, x => WaffleAnnotate.apply(x, WaffleAnnotate.plan(x, {action: "annotate"})), x => x.documents[0].items.map(i => i.ref));
  const sheets = A.project("Sheets"), child = A.sheet("schematic", "Child"), top = docOf(sheets, "schematic"); sheets.documents.push(child);
  child.items.push({...WaffleSchObjects.make("port", [0, 0], {text: "IN", io: "input"}), id: "port"});
  top.items.push({...WaffleSchObjects.make("sheetsymbol", [0, 0], {name: "U", sheet: child.id}), id: "symbol"});
  through(sheets, x => WaffleSchObjects.syncEntries(docById(x, top.id).items[0], docById(x, child.id)), x => docById(x, top.id).items);
  const pins = [{number: "1", name: "1", x: -5.08, y: 0}, {number: "2", name: "2", x: 5.08, y: 0}];
  const sh = A.project("Swap", ["r", "c"].map(id => ({...DEF, id, symbol: {pins, shapes: []}}))), s = docOf(sh, "schematic");
  s.items = [...["r", "c"].map((def, k) => pt("p" + k, def.toUpperCase() + 1, 25.4 + k * 25.4, {def, y: 25.4})),
    {id: "w", kind: "wire", locked: true, points: [[20.32, 25.4], [20.32, 40.64]]}];
  const sw = scriptHost(sh, {info: t => assert.fail(t)}), plan = WaffleSwap.planSwap(docById(sw.project, s.id), new Map(sw.project.library.map(x => [x.id, x])), ["p0", "p1"], {anchor: "origin"});
  eq(plan.wires.map(w => w.id), ["w"]); assert.notEqual(sw.host.edit(() => WaffleSwap.apply(sw.project, plan)), false); eq(docById(sw.project, s.id).items[2].points[0], [45.72, 25.4]);
  const {p: poured, d: pd2} = board([{id: "y", kind: "polygon", layer: "Top", net: "N", points: [[0, 0], [9, 0], [9, 9]]}]);
  through(poured, x => { docById(x, pd2.id).items[0].copperBasis = {layer: "Top"}; }, x => docById(x, pd2.id).items);
  let calls = 0, writes = 0; const eHost = {isCurrent: () => false, edit(fn) { calls++; fn(); }};
  throwsAll([[() => A.editOrThrow(eHost, () => writes++), /project or document changed/], [() => A.editOrThrow({isCurrent: eHost.isCurrent}, () => writes++), /project or document changed/],
    [() => A.editOrThrow({edit: () => false}, () => {}), /Nothing was changed/]]);
  eq([calls, writes], [0, 0]); eHost.isCurrent = () => true; A.editOrThrow(eHost, () => writes++); eq([calls, writes], [1, 1]);
  withGlobals({WaffleNavHost: {lastInfo: () => "Another host's status"}}, () => {
    const {p: ep, d: ed} = board([]), session = {id: "window", project: ep, projectEpoch: 1};
    const host = {activeProjectId: () => session.id, session: () => session, projectEpoch: () => 1, project: () => ep, doc: () => ed, edit: () => false, lastInfo: () => "U1 is locked"};
    for (const target of [host, WaffleProjectSession.command(host), WaffleProjectSession.command(host, {live: true})]) assert.throws(() => A.editOrThrow(target, () => {}), {message: "U1 is locked"});
    assert.throws(() => A.editOrThrow({edit: () => false}, () => {}), {message: "Nothing was changed."});
  });
  const app = path.join(__dirname, "../../app"), REPORTS = /(?<![.\w])(say|message|done|notify\w*|setStatus)\(|\.update\(\{status|\.say\(|\bd(lg|ialog)?\.close\(|sctx\.close\(/, found = [];
  const close = (src, i) => {
    for (let dp = 0, q = null; i < src.length; i++) {
      const c = src[i];
      if (q) { if (c === "\\") i++; else if (c === q) q = null; }
      else if (c === '"' || c === "'" || c === "`") q = c; else if ("({[".includes(c)) dp++; else if (")}]".includes(c) && --dp <= 0) return i + 1;
    }
    return src.length;
  };
  for (const name of inventoryFrom().values()) if (name.endsWith(".js") && !/worker-source|vendor|\.min\./.test(name)) {
    const src = fs.readFileSync(path.join(app, name), "utf8");
    for (const call of src.matchAll(/(?<![\w$.#])((?:[\w$]+\??\.)+edit\??\.?)\(/g)) {
      if (call[1] === "Local.edit" || /(=|return|\(|&&|\|\||!|\?|:|=>|,|function|async)\s*$/.test(src.slice(Math.max(0, call.index - 40), call.index))) continue;
      let rest = src.slice(close(src, call.index + call[0].length - 1), close(src, call.index + call[0].length - 1) + 230), dp = 0;
      for (let i = 0; i < rest.length; i++) { if ("{(".includes(rest[i])) dp++; else if ("})".includes(rest[i]) && --dp < 0) { rest = rest.slice(0, i); break; } }
      if (REPORTS.test(rest)) found.push(name + ":" + src.slice(0, call.index).split("\n").length);
    }
  }
  eq(found, []);
});
finish();
