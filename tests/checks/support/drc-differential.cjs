"use strict";
// Differential: a persistent DRC worker mirror (journal deltas, incremental rules) against a fresh
// worker's full check after each edit. Run by drc-worker-mirror.cjs; by hand:
//   node tests/checks/support/drc-differential.cjs [repo] [seed] [steps]
// Env: BOARD=bench (dense board), SCOPED=1 (component-scoped rules), SCOPES=1 (with BOARD=bench: rules scoped by a net
// name, a net class, a room and a distance from a part, and edits that move those scopes' answers: the part moved or renamed,
// parts renamed in and out of a designator scope, a net put in or out of a class, the room reshaped), EXTRA=1 (schematic, in-place rule,
// outline and undone-delete edits, and checks superseded by the next edit), UNDODEL=1 / SCH=1 (scripted
// list-order and other-document edits), STRICT=1 (a scripted step must not reset the mirror),
// ORDER=1 (pour findings in the same order), NOPC=1 (leave out Polygon Connect), STACK=1, DBG=1, WHY=1,
// MANUAL=1 (the persistent client works as the editor does: it names the reply whose findings it holds
// and fills a partial reply from them, and a Manual DRC re-seeds the engine after every third step),
// UNROUTED=1 (as the editor: the persistent client's requests leave Un-Routed Net to it, and its net-wide
// findings hold none, and the un-routed nets of the editor's connectivity, as a set, are a fresh worker's).
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const root = process.argv[2] || resolve(__dirname, "../../.."), app = resolve(root, "app");
const SEED = +(process.argv[3] || 1), STEPS = +(process.argv[4] || 80);
const {appFileFrom} = require(resolve(root, "tests/support/app-source-paths.cjs")), {thread} = require("../../support/packed-mirror.cjs");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "viastack.js", "rooms.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "diagnostics.js"])
  require(appFileFrom(app, file));
require(resolve(app, "drc-worker-source.js"));
const PAGE_UNROUTED = !!process.env.UNROUTED;
if (PAGE_UNROUTED) for (const file of ["connectivity.js", "connectivity-live.js"]) require(appFileFrom(app, file));
// The reply also says how the pour check ran, and whether the fix extras kept their indexes ("kept") or built them anew.
{const before = WaffleDRCWorkerSource; WaffleDRCWorkerSource = WaffleDRCWorkerSource.replace("pours,poured:engine.poured(),...", "pours,poured:engine.poured(),pourMode:copper?.mode,extrasMode:state.extrasSeen === extras.state() ? 'kept' : (state.extrasSeen = extras.state(), 'built'),..."); if (before === WaffleDRCWorkerSource) throw Error("patch failed");
 if (process.env.WHY) WaffleDRCWorkerSource = WaffleDRCWorkerSource.replace("const copper = same ? P().copperChange?.(st.pours, all) : null;", "const copper = same ? P().copperChange?.(st.pours, all) : null; if (!same && st && !st.cold) console.log('POURFULL', JSON.stringify({doc:st.doc===doc,key:o.key!=null&&st.key===o.key,rules:st.rulesSig===rulesSig,poly:st.polySig===polySig,reach:st.reach===reach,planes:st.planes===planeIds.size>0,ids:ids instanceof Set,local:local(C)})); if (same && !copper) console.log('NOCHANGE');");}
if (process.env.STACK) WaffleDRCWorkerSource = WaffleDRCWorkerSource.replace("error:String(error?.message || error)", "error:String(error?.stack || error)");
const sent = [];
require(appFileFrom(app, "drc-pours.js"));
const G = globalThis, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules;
G.document = {baseURI: "https://waffle.test/app/index.html"};
const workers = [];
let tabled = 0;
function port() {
  const worker = thread(`
    const {parentPort,workerData} = require("node:worker_threads");
    globalThis.postMessage = msg => parentPort.postMessage(msg);
    new Function("require","module",workerData)();
    parentPort.on("message",data => globalThis.onmessage({data}));
  `, {later: true, workerData: WaffleDRCWorkerSource});
  workers.push(worker);
  const p = {postMessage(data) {sent.push(data.type); worker.postMessage(data);}, terminate: () => worker.terminate()};
  // (an editor that reads finding tables gets its findings as tables)
  worker.on("message", data => { if (data?.result && ["violationsTable", "poursTable", "listTable"].some(f => data.result[f])) tabled++; p.onmessage?.({data}); });
  worker.on("error", error => p.onerror?.(error));
  return p;
}
let seed = SEED;
const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Diff"), doc = p.documents.find(d => d.kind === "pcb");
const defs = new Map(p.library.map(d => [d.id, d]));
doc.outline = rect(0, 0, 40, 30);
const NETS = ["GND", "SIG", "A", "B", "C"];
let uid = 0;
const newTrack = () => ({id: "t" + uid++, kind: "track", layer: rnd() < .7 ? "Top" : "Bottom", net: NETS[1 + Math.floor(rnd() * 4)], width: .15 + Math.round(rnd() * 10) / 50,
  points: [[2 + rnd() * 36, 2 + rnd() * 26], [2 + rnd() * 36, 2 + rnd() * 26]]});
const newVia = () => ({id: "v" + uid++, kind: "via", layer: "Multi", net: NETS[Math.floor(rnd() * 5)], x: 2 + rnd() * 36, y: 2 + rnd() * 26, diameter: .6, drill: .3});
const BENCH = process.env.BOARD === "bench";
if (BENCH) {
  require(appFileFrom(app, "parts.js")); require(resolve(root, "tests/pcb/dense-board.js"));
  const {d: bench, defs: bdefs} = makeWaffleBenchmarkBoard(14);
  for (const [id, def] of bdefs) if (!defs.has(id)) {defs.set(id, def); p.library.push(def);}
  let k = 0;
  for (const i of bench.items) {if (i.kind === "part") i.pinNets = {"1": NETS[k % 5], "2": NETS[(k + 1) % 5]}; else i.net = NETS[k % 5]; i.x != null && (i.x += 2); i.y != null && (i.y += 2); if (i.points) i.points = i.points.map(q => [q[0] + 2, q[1] + 2]); k++; doc.items.push(i);}
  const tie = WaffleParts.catalogue.find(x => x.id === "std-nettie-2"); if (tie && !defs.has(tie.id)) {defs.set(tie.id, tie); p.library.push(tie);}
  doc.items.push({id: "nt", kind: "part", def: "std-nettie-2", ref: "NT1", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}});
  for (let n = 0; n < 2; n++) doc.items.push({id: "ko" + n, kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[8 + n * 15, 3], [8 + n * 15, 27]]});
} else {
for (let i = 0; i < 14; i++) doc.items.push(newTrack());
for (let i = 0; i < 6; i++) doc.items.push(newVia());
}
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top"}));
doc.items.push(P.make(rect(3, 2, 20, 24), {id: "second", net: "SIG", layer: "Top", pourIndex: 1}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom"}));
// SCOPES: the part a distance scope is measured from, and a room.
const ANCHOR = doc.items.find(i => i.kind === "part" && i.ref && i.id !== "nt");
if (process.env.SCOPES) {
  if (!ANCHOR) throw Error("SCOPES needs BOARD=bench (a board with parts)");
  doc.rooms = [{id: "room-east", name: "East", points: rect(20, 0, 40, 30), layer: "Top"}];
}
const MODE = process.env.MODE || "";
WaffleSignals.attach(p);
const PR = WaffleProjectRules;
const editRules = fn => {const b = structuredClone(PR.book(p)); fn(b); p.rules = b;};
// A Matched Lengths rule made from a Clearance rule. With SCOPES the rules are also stored through
// WaffleRules.store, which accepts only a rule's own settings.
const matched = base => process.env.SCOPES ? {comment: "", enabled: true, scope: structuredClone(base.scope), withinPair: false, pairTolerance: .1} : structuredClone(base);
editRules(b => {b.list.find(r => r.type === "clearance").gap = .3;
  if (process.env.SCOPED) {
    const Q = WaffleDesignQueryRecord, base = b.list.find(r => r.type === "clearance");
    const ref = (doc.items.find(i => i.kind === "part" && i.ref) || {}).ref || "R1";
    b.list.push({...structuredClone(base), id: "cl-comp", name: "CompClearance", priority: 0, scope: Q.selector("component", ref), scope2: Q.selector("all"), gap: .45});
    b.list.push({...structuredClone(base), id: "cl-class", name: "ClassClearance", priority: 0, scope: Q.selector("componentclass", "All Components"), scope2: Q.selector("all"), gap: .35});
    b.list.push({...matched(base), id: "ml-class", name: "MLClass", type: "matchedLengths", priority: 0, scope: Q.selector("componentclass", "All Components"), tolerance: .5});
    for (const r of b.list) if (r.priority === 0) r.priority = 1; base.priority = Math.max(...b.list.map(r => r.priority || 1)) + 1;
  }
  if (process.env.SCOPES) {
    const base = b.list.find(r => r.type === "clearance" && !r.id.startsWith("cl-")), rec = source => ({languageVersion: 1, source});
    const all = rec("object"), scoped = (id, source, gap) => ({...structuredClone(base), id, name: id, priority: 1, scope: rec(source), scope2: all, gap});
    b.list.push(scoped("cl-net", 'object where net.name = "A"', .36), scoped("cl-room", 'object in room "East"', .33),
      scoped("cl-near", "object near origin of " + ANCHOR.ref + " within 3 mm", .42), scoped("cl-named", 'pad where component.designator = "RNAMED"', .38),
      scoped("cl-power", 'object in class "Power"', .37));
    base.priority = Math.max(...b.list.map(r => r.priority || 1)) + 1;
  }
});
const current = () => R.stored(doc, p) || R.defaults();
// SCOPES: a net class, kept in the project's signal model.
const powerNets = () => (R.netClasses(doc, p).Power || []).slice();
const setPower = nets => R.store(doc, p, {...current(), netClasses: {...R.netClasses(doc, p), Power: nets}, diffPairs: R.diffPairs(doc, p)});
if (process.env.SCOPES) setPower(["B"]);
const pourRules = () => R.migrate(R.defaults());
P.apply(doc, defs, {project: p, reuse: false});
const H = [], F = [];
U.reset(); U.mark(p);
const edit = fn => {U.checkpoint(H, F, U.mark(p)); fn(); J.record(p);};
const key = v => JSON.stringify(Object.keys(v).sort().filter(k => !["detail"].includes(k)).map(k => [k, v[k]]));
const list = l => (l || []).filter(v => v.type !== "short").map(key).sort();
const persistent = WaffleLivePourClient.create(port);
const editor = process.env.MANUAL ? {held: null, partial: 0, kept: 0, manual: 0, replies: 0, dropped: 0, partialAfterDrop: 0, droppedLast: false, wholeNamed: 0} : null;
async function run(client, operation = "online") {
  const version = J.documentVersions(doc, p, true);
  const outer = [version.floor, version.outer, version.project, version.parameters, version.library].join("/");
  const mine = editor && client === persistent, have = mine && operation === "online" ? editor.held?.mark : undefined;
  const unrouted = PAGE_UNROUTED && client === persistent ? {unrouted: false} : null;
  let r = await client.check(doc, defs, p, J, () => true, {operation, version, outer, preferences: {}, checkPours: true, seedOnline: true, budget: 30, have, ...unrouted});
  if (!mine) {assert.ok(!r.partial, "a request that names no reply gets every finding"); return r;}
  // (a reply is whole after the worker's engine started again since the reply the editor holds: a new
  // snapshot of the board, or a whole-board pass, makes every finding anew)
  if (sent.includes("reset") || r.mode === "full") editor.anew = true;
  if (have != null && !r.partial && !editor.anew) editor.wholeNamed++;
  if (r.partial) {
    // As drc-view.js whole(): the findings left out are the held ones, by number.
    const fill = (fresh, numbers) => {
      if (!fresh || !numbers) return fresh;
      let k = 0;
      const list = Array.from(numbers, n => editor.held.byNumber.get(n) ?? fresh[k++]);
      assert.ok(k === fresh.length && !list.includes(undefined), "a partial reply leaves out exactly the held findings");
      editor.kept += list.length - fresh.length;
      return list;
    };
    r = {...r, violations: fill(r.violations, r.serials), pours: fill(r.pours, r.pourSerials)};
    editor.partial++;
    if (editor.droppedLast) editor.partialAfterDrop++;
  }
  // As the editor does with a reply whose request an edit overtook: online replies are dropped, now and then
  // six in a row (editing, the editor drops dozens), so the next request names an older reply than the worker's last.
  editor.droppedLast = operation === "online" && (editor.dropAll || ++editor.replies % 10 >= 4);
  if (editor.droppedLast) { editor.dropped++; return r; }
  editor.anew = false;
  const byNumber = new Map();
  for (const [list, numbers] of [[r.violations ?? r.list, r.serials], [r.pours, r.pourSerials]]) if (list && numbers) list.forEach((v, k) => byNumber.set(numbers[k], v));
  editor.held = {mark: r.mark, byNumber};
  return r;
}
const modes = {};
function compare(label, inc, full) {
  const stale = P.inspectCopper(doc, defs, {project: p}).state !== "current";
  // NOPC: leave out Polygon Connect, whose incremental findings can be stale on PR 195's head too.
  const drop = l => stale || process.env.NOPC ? (l || []).filter(v => v.type !== "polygonConnect") : l;
  const a = list(drop(inc.violations)), b = list(drop(full.violations));
  const pa = list(inc.pours), pb = list(full.pours);
  const ref = list(WaffleDRCPours.verify(doc, defs, current(), {project: p}).violations);
  const diff = (x, y) => ({missing: y.filter(k => !x.includes(k)).slice(0, 3), extra: x.filter(k => !y.includes(k)).slice(0, 3)});
  if (a.join("\n") !== b.join("\n")) throw Error(label + ": online violations differ " + JSON.stringify(diff(a, b)));
  const ordered = l => (l || []).map(key).join("\n");
  if (process.env.ORDER && ordered(inc.pours) !== ordered(full.pours) && pa.join("\n") === pb.join("\n")) throw Error(label + ": pour findings same set, different order");
  if (pa.join("\n") !== pb.join("\n")) throw Error(label + ": pour findings differ inc vs fresh " + JSON.stringify(diff(pa, pb)));
  if (process.env.DBG) console.log(label.split("\n")[0], "inc.complete", inc.complete, "full.complete", full.complete, "inc.pours", inc.pours?.length, "full.pours", full.pours?.length, "ref", ref.length, "viol", a.length);
  if (pb.join("\n") !== ref.join("\n")) throw Error(label + ": fresh pour findings differ from main-thread verify " + JSON.stringify(diff(pb, ref)));
  // UNROUTED: the persistent worker keeps no un-routed finding, and the editor's, from its connectivity of the
  // whole board, are the fresh worker's.
  if (PAGE_UNROUTED) {
    if ((inc.netWide || []).some(v => v.type === "unrouted")) throw Error(label + ": the worker kept un-routed findings its request left to the editor");
    const mine = R.unroutedFindings(doc, defs, current(), WaffleConnectivity.inspect(doc, defs, J, {project: p}), {project: p, limit: Infinity});
    const ua = list(mine), ub = list((full.netWide || []).filter(v => v.type === "unrouted"));
    if (ua.join("\n") !== ub.join("\n")) throw Error(label + ": un-routed findings differ " + JSON.stringify(diff(ua, ub)));
    modes.unrouted = (modes.unrouted || 0) + mine.length;
  }
}
require("../../support/async-suite.cjs")(async () => {
  try {
    {const first = await run(persistent); const fresh0 = WaffleLivePourClient.create(port); let f0; try {f0 = await run(fresh0);} finally {fresh0.close();} compare("initial", first, f0);
     if (process.env.DBG) console.log("initial", first.mode, list(first.violations).length);}
    const log = globalThis.historyLog = [];
    // Each step: the persistent worker's incremental result against a fresh worker's full check.
    // A Manual DRC of the board just checked keeps the engine's item extents; the next steps' checks use them.
    const manual = async () => {
      if (!editor || ++editor.manual % 3) return;
      const m = await run(persistent, "batch");
      assert.ok(m.seeded && !m.partial, "a Manual DRC seeds the engine and carries every finding");
    };
    const extras = globalThis.extrasModes = {};
    const checked = async label => {
      sent.length = 0;
      const r = await run(persistent), wire = sent.includes("reset") ? "snapshot" : "delta";
      const fresh = WaffleLivePourClient.create(port);
      let full;
      try {full = await run(fresh);} finally {fresh.close();}
      compare(label, r, full);
      console.log(label, r.mode, wire, "pour:" + (r.pourMode || "-"));
      if (process.env.STRICT && wire !== "delta") throw Error(label + ": the mirror was reset");
      if (wire === "delta") extras[r.extrasMode] = (extras[r.extrasMode] || 0) + 1;
      await manual();
      return r;
    };
    if (process.env.SCH) {
      console.log("documents", p.documents.map(d => d.kind + ":" + (d.items || []).length).join(","));
      const sch = p.documents.find(d => d.kind !== "pcb");
      for (let k = 0; k < 3; k++) {
        const t = doc.items.find(i => i.kind === "track");
        edit(() => {t.width += .01;}); await checked("board edit " + k);
        if (sch) {edit(() => {sch.items.push({id: "note" + k, kind: "label", x: k, y: k, text: "n"});}); await checked("schematic edit " + k);}
        edit(() => {const b = PR.book(p); b.list.find(r => r.type === "clearance").gap = [.25, .3, .35][k];}); await checked("rule edit in place " + k);
        edit(() => {doc.outline = rect(0, 0, 40 - k * .1, 30);}); await checked("outline edit " + k);
      }
      return;
    }
    if (process.env.UNDODEL) {
      for (const k of [3, 10]) {
        const it = doc.items[k];
        edit(() => doc.items.splice(k, 1)); await checked("delete " + it.id);
        assert.ok(U.jump(H, F, U.mark(p), -1)); assert.equal(doc.items.findIndex(i => i.id === it.id), k); await checked("undo delete " + it.id);
        assert.ok(U.jump(H, F, U.mark(p), 1)); await checked("redo delete " + it.id);
        assert.ok(U.jump(H, F, U.mark(p), -1)); await checked("undo again " + it.id);
        edit(() => doc.items.splice(k, 0, newVia())); await checked("insert mid");
        edit(() => {const [a] = doc.items.splice(k + 1, 1); doc.items.splice(2, 0, a);}); await checked("move in list");
        edit(() => doc.items.push(newVia())); await checked("append");
        assert.ok(U.jump(H, F, U.mark(p), -1)); assert.ok(U.jump(H, F, U.mark(p), -1)); await checked("undo two");
      }
      return;
    }
    for (let n = 0; n < STEPS; n++) {
      const q = rnd(), items = doc.items.filter(i => i.kind === "track" || i.kind === "via" || i.kind === "part" || i.kind === "pad");
      const it = items[Math.floor(rnd() * items.length)];
      let what;
      const extra = process.env.EXTRA ? rnd() : 1, sch = p.documents.find(d => d.kind !== "pcb");
      const scopes = process.env.SCOPES ? rnd() : 1, parts = scopes < 1 ? doc.items.filter(i => i.kind === "part" && i !== ANCHOR && i.id !== "nt") : [];
      // Edits that move a scope's answer for objects no edit names.
      if (scopes < .10 && doc.items.includes(ANCHOR)) {what = "anchor move"; edit(() => {ANCHOR.x = 3 + rnd() * 30; ANCHOR.y = 3 + rnd() * 22;});}
      else if (scopes < .15 && doc.items.includes(ANCHOR)) {what = "anchor rename"; const name = ANCHOR.ref; edit(() => {ANCHOR.ref = ANCHOR.ref.endsWith("_") ? ANCHOR.ref.slice(0, -1) : ANCHOR.ref + "_";}); void name;}
      else if (scopes < .22 && parts.length) {what = "designator"; const part = parts[Math.floor(rnd() * parts.length)]; edit(() => {if (part.ref === "RNAMED") part.ref = "R" + part.id; else if (!doc.items.some(i => i.ref === "RNAMED")) part.ref = "RNAMED";});}
      else if (scopes < .32) {what = "class member"; const net = NETS[1 + Math.floor(rnd() * 4)]; edit(() => {const now = powerNets(); setPower(now.includes(net) ? now.filter(n => n !== net) : [...now, net]);});}
      else if (scopes < .37) {what = "room"; edit(() => {const x = rnd() * 20; doc.rooms = [{...doc.rooms[0], points: rect(x, 0, x + 20, 30)}];});}
      else if (extra < .04 && sch) {what = "schematic"; edit(() => sch.items.push({id: "note" + uid++, kind: "label", x: rnd() * 10, y: rnd() * 10, text: "n"}));}
      else if (extra < .08) {what = "rule in place"; edit(() => {PR.book(p).list.find(r => r.type === "clearance").gap = [.2, .3, .5][Math.floor(rnd() * 3)];});}
      else if (extra < .10) {what = "outline"; edit(() => {doc.outline = rect(0, 0, 40 - rnd(), 30);});}
      else if (extra < .18) {
        // A check superseded by the next edit is cancelled; the worker skips or discards it and keeps the delta.
        what = "superseded";
        const t = doc.items.find(i => i.kind === "track");
        edit(() => {t.width += .01;});
        const first = run(persistent);
        // Sometimes the check has reached the worker before the next edit supersedes it.
        if (rnd() < .5) await new Promise(r => setImmediate(r));
        edit(() => {t.width -= .005;});
        // The next check supersedes it unless its reply already came.
        const next = run(persistent);
        what += " " + await first.then(() => "finished", e => {if (!e.cancelled) throw e; return "cancelled";});
        await next;
      }
      else if (extra < .22) {const k = Math.floor(rnd() * doc.items.length); what = "undo delete " + doc.items[k].id; if (process.env.INPLACE) {const it = doc.items[k]; const was = structuredClone(it); edit(() => {it.x = (it.x ?? 0) + 1;}); edit(() => Object.assign(it, was));} else {edit(() => doc.items.splice(k, 1)); assert.ok(U.jump(H, F, U.mark(p), -1));}}
      else if (q < .25) {what = "move " + it.id; edit(() => {const dx = (rnd() - .5) * 2, dy = (rnd() - .5) * 2; if (it.points) it.points = it.points.map(pt => [pt[0] + dx, pt[1] + dy]); else {it.x += dx; it.y += dy;}});}
      else if (q < .33) {what = "net " + it.id; edit(() => {if (it.kind === "part") it.pinNets = {...it.pinNets, "1": NETS[Math.floor(rnd() * 5)]}; else it.net = NETS[Math.floor(rnd() * 5)];});}
      else if (q < .40 && it.kind === "track") {what = "width " + it.id; edit(() => {it.width = .1 + Math.round(rnd() * 10) / 40;});}
      else if (q < .46) {what = "add"; edit(() => rnd() < .8 ? doc.items.push(rnd() < .6 ? newTrack() : newVia()) : doc.items.splice(Math.floor(rnd() * doc.items.length), 0, rnd() < .6 ? newTrack() : newVia()));}
      else if (q < .52) {what = "remove " + it.id; edit(() => doc.items.splice(doc.items.indexOf(it), 1));}
      else if (q < .64) {what = "refill"; edit(() => P.apply(doc, defs, {project: p, derived: true}));}
      else if (q < .70) {what = "reorder pours"; edit(() => {const a = (doc.pcbDrawing?.pours || []).slice(); if (!a.length) return; for (let i = a.length - 1; i > 0; i--) {const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]];} doc.pcbDrawing.pours = a;});}
      else if (q < .74) {what = "drop region"; edit(() => {const a = (doc.pcbDrawing?.pours || []).slice(); if (!a.length) return; a.splice(Math.floor(rnd() * a.length), 1); doc.pcbDrawing.pours = a;});}
      else if (q < .80) {what = "rule gap"; edit(() => editRules(r => {r.list.find(x => x.type === "clearance").gap = [.2, .3, .5, .8][Math.floor(rnd() * 4)];}));}
      else if (q < .84) {what = "matched rule"; edit(() => editRules(r => {const i = r.list.findIndex(x => x.id === "ml"); if (i >= 0) r.list.splice(i, 1); else r.list.push({...matched(r.list.find(x => x.type === "clearance")), id: "ml", name: "ML", type: "matchedLengths", enabled: true, priority: 1, tolerance: .5});}));}
      else if (q < .88) {what = "polygon clearance"; edit(() => {const poly = doc.items.find(i => i.id === "second"); poly.clearance = [.1, .2, .4][Math.floor(rnd() * 3)];});}
      else if (q < .93 && H.length) {what = "undo"; assert.ok(U.jump(H, F, U.mark(p), -1));}
      else if (F.length) {what = "redo"; assert.ok(U.jump(H, F, U.mark(p), 1));}
      else continue;
      log.push(what);
      sent.length = 0;
      const inc = await run(persistent);
      const wire = sent.includes("reset") ? "snapshot" : "delta";
      const pm = "pour:" + (inc.pourMode || "-") + "/" + wire;
      if (wire === "delta" && inc.mode === "incremental") extras[inc.extrasMode] = (extras[inc.extrasMode] || 0) + 1;
      modes[what.split(" ")[0] + ":" + inc.mode + ":" + pm] = (modes[what.split(" ")[0] + ":" + inc.mode + ":" + pm] || 0) + 1;
      const fresh = WaffleLivePourClient.create(port);
      let full;
      try {full = await run(fresh);} finally {fresh.close();}
      compare("step " + n + " (" + what + ", mode " + inc.mode + ")\n  history: " + log.slice(-6).join(", "), inc, full);
      await manual();
    }
    // An edit of the board's objects reaches the fix extras as the rows the mirror replaced: they keep their indexes.
    // (A Manual DRC between two checks leaves the extras behind the mirror, and they start over.)
    if (!editor && !process.env.UNDODEL && !process.env.SCH) assert.ok(extras.kept > 0 && extras.kept >= (extras.built || 0), "the fix extras kept their indexes across object edits: " + JSON.stringify(extras));
    assert.ok(tabled > 0, "the worker's replies carry their findings as tables");
    if (editor) {
      // Editing, the editor drops dozens of replies in a row: twelve here, then the next reply still leaves out
      // the findings of the one it holds.
      editor.dropAll = true;
      for (let k = 0; k < 12; k++) await run(persistent);
      editor.dropAll = false;
      const named = editor.held.mark, after = await run(persistent);
      editor.deepPartial = after.partial && named !== after.mark ? 1 : 0;
    }
    if (editor) assert.ok(editor.partial > 0 && editor.kept > 0 && editor.partialAfterDrop > 0 && editor.wholeNamed === 0 && editor.deepPartial > 0, "online replies left out the findings the editor held, also after a dropped reply: " +
      JSON.stringify({partial: editor.partial, kept: editor.kept, dropped: editor.dropped, partialAfterDrop: editor.partialAfterDrop, wholeNamed: editor.wholeNamed, deepPartial: editor.deepPartial || 0}));
    console.log("ok seed " + SEED + " " + JSON.stringify(Object.entries(modes).sort(), null, 0) + " extras=" + JSON.stringify(extras) + " pours=" + (doc.pcbDrawing.pours || []).length +
      (editor ? " partial replies=" + editor.partial + " kept findings=" + editor.kept : ""));
  } catch (e) {
    console.log("FAIL seed " + SEED + ": " + e.message + "\n  history: " + (globalThis.historyLog || []).slice(-8).join(", ") + "\n" + e.stack);
    process.exitCode = 1;
  } finally {
    persistent.close();
    for (const w of workers) w.terminate();
  }
});
