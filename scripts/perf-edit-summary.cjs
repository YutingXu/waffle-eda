"use strict";
// What one change summary per edit costs (app/kernel/transactions/edit-summary.js, issue #295), beside
// what each consumer works out for itself today, on small boards and on large ones.
//
//   node --expose-gc scripts/perf-edit-summary.cjs [--project NAME=FILE.json ...] [--only NAME,...] [--drc] [--json]
//
// Boards: the built-in demo; the vendored PiDP-11 I/O expander (an Altium import with its rules);
// Garganturam from the fixture cache when it is there; the 25,600-object board of tests/pcb/dense-board.js
// with plain rules and with scoped ones; and any saved project given with --project (AFC v4).
// Per board: what the consumers keep per object today (time to build, heap), and per moved part, via,
// track and 500-object group (through the real undo journal): the summary's cost for the first edit
// of an object and for the same object edited again, beside the consumers' own journal reads and
// derivations, and what the rule kit's recheckFor flags say of the edit (the pour engine still reads them;
// online DRC and pour DRC read the scope table) against what the scope table answers.
// --drc also runs the real online DRC engine, to show which edits it re-checks whole.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const {appFile} = require("../tests/support/app-source-paths.cjs");
const O = require("../tests/support/pour-oracle.cjs");
for (const m of ["lazy", "i18n", "geometry", "land-contours", "nav-common", "undo-store", "edit-summary", "design-query-record", "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index", "design-query", "length-tuning", "rooms"]) require(appFile(m + ".js"));
const args = process.argv.slice(2), flag = n => args.includes(n);
const U = WaffleUndoStore, J = WaffleJournal, E = WaffleEditSummary, R = WaffleRules, K = R.kit, A = Waffle;
const TYPES = ["clearance", "polygonConnect", "width"];
const now = () => performance.now(), gc = () => { if (globalThis.gc) { gc0(); gc0(); } }, gc0 = () => globalThis.gc();
const heap = () => { gc(); return process.memoryUsage().heapUsed; };
const median = list => { const s = [...list].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const r3 = v => v == null ? null : Math.round(v * 1000) / 1000, mb = v => Math.round(v / 1048576 * 10) / 10;
const union = (a, b) => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

// ------------------------------------------------------------------ boards
function wrap(doc, library, name) { const project = A.project(name); project.documents = [doc]; project.library = library; return {project, doc}; }
function dense(scoped) {
  require("../tests/pcb/dense-board.js");
  const {d, defs} = makeWaffleBenchmarkBoard();
  for (const [i, item] of d.items.entries()) {
    if (item.kind === "part") item.pinNets = {1: "N" + i % 64, 2: "GND"};
    else item.net = "N" + i % 64;
  }
  const out = wrap(d, [...defs.values()], "Dense");
  if (scoped) {
    const templates = R.create().list, rec = source => ({languageVersion: 1, source});
    const rule = (type, id, source, extra) => ({...templates.find(r => r.type === type), id, name: id, priority: 1, scope: rec(source), ...extra});
    const parts = d.items.filter(i => i.kind === "part");
    d.componentClasses = {Supplies: parts.slice(0, 40).map(p => p.ref)};
    // Into the project's rule book, where the editor keeps a board's rules.
    R.store(d, out.project, {...R.create(), netClasses: {Power: ["GND", "N1", "N2"], Fast: ["N5", "N6", "N7"]},
      list: [...templates,
        rule("clearance", "power", 'object in class "Power"', {scope2: rec("object"), gap: .3}),
        rule("clearance", "keepouts", "keepout", {scope2: rec("object"), gap: .4}),
        rule("polygonConnect", "supplies", 'object where in component class "Supplies"'),
        rule("width", "fast", 'track in class "Fast"', {min: .1, preferred: .2, max: null}),
        rule("clearance", "near", "object near origin of " + parts[100].ref + " within 3 mm", {scope2: rec("object"), gap: .5})]});
  }
  return out;
}
const imported = (dir, files) => () => { const l = O.load(files.map(name => ({name, bytes: new Uint8Array(fs.readFileSync(path.join(dir, name)))}))); return {project: l.project, doc: l.board}; };
const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "waffle/altium-fidelity");
const cached = (id, file) => { try { const dir = path.join(cache, id), rev = fs.readdirSync(dir)[0]; return fs.existsSync(path.join(dir, rev, file)) ? imported(path.join(dir, rev), [file]) : null; } catch { return null; } };
const boards = new Map([
  ["demo", () => { const p = WaffleParts.example(); return {project: p, doc: p.documents.find(d => d.kind === "pcb")}; }],
  ["pidp11", imported(path.join(__dirname, "../tests/fixtures/altium/pidp11-io-expander"), ["PiDP11IOExpander.PcbDoc"])],
  ["garganturam", cached("garganturam", "MainBoard_6_layers.PcbDoc")],
  ["dense", () => dense(false)],
  ["dense-scoped", () => dense(true)]]);
for (let k = 0; k < args.length; k++) if (args[k] === "--project") {
  const [name, file] = args[++k].split("=");
  boards.set(name, () => {
    const text = fs.readFileSync(file, "utf8"), json = JSON.parse(text.startsWith("globalThis") ? text.slice(text.indexOf("=") + 1).replace(/;\s*$/, "") : text);
    const project = typeof json === "string" ? JSON.parse(json) : json;
    return {project, doc: project.documents.find(d => d.kind === "pcb")};
  });
}
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1].split(",")) : null;

// ------------------------------------------------------------------ what the consumers derive today
// Restated from each consumer with its source, as in tests/checks/edit-summary.cjs.
const today = (doc, defs, copper) => ({
  insights: i => {   // insights.js entry(): {nets, box, kind}
    const nets = i.kind === "part" ? [...new Set(Object.values(i.pinNets || {}).filter(Boolean))] : i.net ? [i.net] : [];
    let box = null;
    try { const b = WaffleNavCommon.itemBox(doc, defs, i); if (b && b.every(Number.isFinite)) box = b; } catch { /* fall back */ }
    if (doc.kind === "pcb" && (i.kind === "part" || i.kind === "pad")) {
      const C = WaffleLandContours, part = i.kind === "part" ? i : null, pads = i.kind === "pad" ? [i] : WafflePCBAppearance.readDefinition(defs, i.def, doc)?.footprint?.pads || [];
      for (const p of pads) if (p.padStack || p.poly) for (const q of C.placedCopper(p, part, copper)) box = union(box, C.contactBox(q));
    }
    if (!box && Number.isFinite(i.x)) { const r = i.kind === "part" ? 2 : Math.max(+i.diameter || 0, +i.w || 0, +i.h || 0) / 2 || .5; box = [i.x - r, i.y - r, i.x + r, i.y + r]; }
    return {nets, box, kind: i.kind};
  },
  fixes: i => {      // drc-fixes.js extras() index(): {nets, kind, item, box}
    const nets = i.kind === "part" ? [...new Set(Object.values(i.pinNets || {}).map(n => n ?? ""))] :
      i.kind === "track" || i.kind === "via" || i.kind === "pad" ? [i.net || ""] : (i.kind === "polygon" || i.kind === "graphic" && i.fill) && i.net ? [i.net] : [];
    let b = null;
    const C = WaffleLandContours, PCB = WafflePCBAppearance;
    if (i.kind === "track" && i.points?.length) { const w = (i.width || 0) / 2; for (const q of i.points) b = union(b, [q[0] - w, q[1] - w, q[0] + w, q[1] + w]); }
    else if (i.kind === "via" || i.kind === "pad") for (const p of C.placedCopper(i, null, copper)) b = union(b, C.contactBox(p));
    else if (i.kind === "part") for (const pad of PCB.readDefinition(defs, i.def, doc)?.footprint?.pads || []) for (const p of C.placedCopper(pad, i, copper)) b = union(b, C.contactBox(p));
    else if (i.points?.length) for (const q of i.points) b = union(b, [q[0], q[1], q[0], q[1]]);
    return {nets, kind: i.kind, item: i, box: b};
  },
  query: i => !i.net && !i.pinNets ? null : [...new Set([i.net, ...Object.values(i.pinNets || {})])].filter(n => typeof n === "string" && n)   // design-query-index.js netsByOwner
});
// What the recheckFor flags say of one edit for the rules online DRC runs: "local", or why a reader of the
// flags would check the board whole. (Online DRC made this test before it read the scope table.)
function onlineGate(compiled, types, items) {
  const dep = compiled.recheckFor(types), scoped = dep.dependencies ?? compiled.dependencies, geometry = scoped.has("geometry:body") || scoped.has("geometry:origin");
  if (compiled.diagnostics.length || compiled.measurementIssues.size || dep.length) return "whole board: rule scope dependencies";
  if (dep.bound || dep.usesParts || geometry) for (const item of items)
    if (dep.anchors.has(item.id) || dep.names.has(item.ref) || dep.names.has(item.name) || dep.usesParts && item.kind === "part") return "whole board: referenced object";
  return "local";
}
// The same for the Clearance rules alone (pour DRC made this test before it read the scope table).
function pourGate(compiled) {
  const dep = compiled.recheckFor(["clearance"]), deps = dep?.dependencies ?? compiled.dependencies;
  return !compiled.diagnostics?.length && !compiled.measurementIssues?.size && !!dep && !dep.length && !dep.bound && !dep.usesParts &&
    !dep.anchors?.size && !dep.names?.size && !deps?.has("geometry:body") && !deps?.has("geometry:origin") ? "local" : "whole board";
}

// ------------------------------------------------------------------ one board
function measureBoard(name, make) {
  let t = now();
  const {project, doc} = make(), defs = new Map((project.library || []).map(d => [d.id, d])), env = {defs, project};
  const out = {board: name, objects: doc.items.length, kinds: {}, load: r3(now() - t)};
  for (const i of doc.items) out.kinds[i.kind] = (out.kinds[i.kind] || 0) + 1;
  out.regions = doc.pcbDrawing?.pours?.length || 0;
  t = now(); U.reset(); J.touch(project); J.sync(project); out.journalStart = r3(now() - t);
  E.reset(doc);
  // Rules.
  const compile = () => R.compiled(doc, {defs, project});
  let compiled = compile();
  out.compile = r3(median(Array.from({length: 5}, () => { const t0 = now(); compiled = compile(); return now() - t0; })));
  // The rule types online DRC runs on this board (drc-online.js types()).
  const NET_WIDE = new Set(["unrouted", "modifiedPolygon", "length", "matchedLengths", "delay", "matchedDelays"]);
  const online = (R.checkedTypes || Object.keys(R.types)).filter(k => !NET_WIDE.has(k) && R.checkSelected(doc, k, {checkMode: "online"}));
  const scopedOf = types => types.flatMap(k => compiled.byType[k] || []).filter(r => !K.allScope(r.scope) || r.scope2 != null && !K.allScope(r.scope2)).length;
  out.rules = {copper: TYPES.flatMap(k => compiled.byType[k] || []).length, copperScoped: scopedOf(TYPES), online: online.length, allScoped: scopedOf(online)};
  out.gates = {pourDRC: pourGate(compiled)};
  try { require(appFile("polygon-pour.js")); out.gates.pourEngineResendsBoard = !!WafflePolygonPour._internal.scopedWorkerSnapshot(doc, project); } catch { /* not loaded */ }

  // What each consumer keeps per object today, and what building it costs.
  const copper = WaffleLandContours.copperLookup(doc, defs), own = today(doc, defs, copper);
  out.tables = {};
  for (const [key, entry] of Object.entries(own)) {
    const h0 = heap(), t0 = now(), table = new Map();
    for (const i of doc.items) { const e = entry(i); if (e) table.set(i.id, e); }
    const ms = now() - t0, bytes = heap() - h0;
    out.tables[key] = {ms: r3(ms), mb: mb(bytes), entries: table.size};
    table.clear();
  }
  // The summary keeps nothing per object. Its scope tables keep the marks.
  let cursor = E.cursor(doc, env);
  {
    const h0 = heap(), t0 = now(), S = E.of(doc, cursor, env);
    S.scope(TYPES);
    // A table that starts here has nothing to compare with; its first update reads the board.
    out.scopeTable = {firstUpdate: r3(now() - t0), mb: mb(heap() - h0)};
    cursor = S.cursor;
  }

  // Edits through the journal: every k-th object of a kind, moved four times. The first move is the
  // first edit of that object since the consumers last looked; the others are the same object edited
  // again in the next step, as a drag does.
  const samples = kind => { const list = doc.items.filter(i => i.kind === kind && (kind !== "track" || i.points?.length > 1)), n = Math.min(12, list.length), step = Math.max(1, Math.floor(list.length / n)); return Array.from({length: n}, (_, k) => list[k * step]); };
  const move = (i, d) => { if (i.points) i.points = i.points.map(q => [q[0] + d, q[1]]); else i.x += d; if (i.arc?.c) i.arc = {...i.arc, c: [i.arc.c[0] + d, i.arc.c[1]]}; };
  const tables = {insights: new Map(), fixes: new Map(), query: new Map()};
  out.edits = {};
  // Groups: up to 500 objects of every kind moved in one step, as a dragged selection is.
  const every = Math.max(1, Math.floor(doc.items.length / 500));
  const groups = [0, 1, 2].filter(o => o < every).map(o => doc.items.filter((i, k) => k % every === o && (i.points || Number.isFinite(i.x))).slice(0, 500)).filter(g => g.length > 20);
  for (const kind of ["part", "via", "track", "group"]) {
    const list = kind === "group" ? groups : samples(kind).map(i => [i]);
    if (!list.length) continue;
    const rows = [];
    for (const items of list) for (const [m, d] of [.254, -.254, .254, -.254].entries()) {
      // Today's consumers hold the objects as they were in their tables.
      if (!m) for (const item of items) for (const key of Object.keys(tables)) tables[key].set(item.id, own[key](item));
      for (const item of items) move(item, d);
      let t0 = now(); J.record(project, {doc, items}); const journal = now() - t0;
      const before = E.stats();
      t0 = now(); const S = E.of(doc, cursor, env); const of = now() - t0;
      // (The journal starts over after 8,192 records; every reader then starts over with it.)
      if (!S) { cursor = E.cursor(doc, env); continue; }
      assert.equal(S.objects.size, items.length, name + ": the edited objects");
      t0 = now();
      for (const o of S.objects.values()) for (const x of [o.was, o.now]) { void x.kind; void x.nets; void x.ref; void x.layers; x.box("copper"); x.box("extent"); }
      void S.nets; void S.components;
      const facts = now() - t0;
      t0 = now(); const answer = S.scope(TYPES); const scope = now() - t0;
      t0 = now(); const touched = S.touched(TYPES); const scan = now() - t0;
      // A second consumer at the same position.
      t0 = now(); const again = E.of(doc, cursor, env); again.scope(TYPES); for (const o of again.objects.values()) { o.was.box("extent"); o.now.box("extent"); } const second = now() - t0;
      assert.equal(again, S);
      const after = E.stats();
      // The same edit as the consumers take it today. Each reads the journal for itself
      // (Design Insights through its caller, the fix extras and the query index directly) …
      // with the versions of everything outside the items, to know whether its tables still stand …
      t0 = now(); for (let k = 0; k < 3; k++) { J.recordedChanges(doc, cursor.seq, 8192); const x = J.documentVersions(doc, project, true); void [x.floor, x.outer, x.project, x.parameters, x.library].join("/"); } const reads = now() - t0;
      // … and derives the object as it is, to compare with its table.
      t0 = now();
      for (const item of items) for (const key of Object.keys(tables)) { const was = tables[key].get(item.id), next = own[key](item); void was; tables[key].set(item.id, next); }
      const derive = now() - t0;
      t0 = now(); const c = compile(); const recompile = now() - t0;
      rows.push({again: m > 0, journal, of, facts, scope, scan, second, summary: of + facts, reads, derive, today: reads + derive, recompile, carried: after.carried - before.carried, parses: after.parses - before.parses,
        all: answer.all ? answer.why : null, touched: touched ? touched.length : null, online: onlineGate(c, online, items)});
      cursor = S.cursor;
    }
    const col = (k, list = rows) => r3(median(list.map(r => r[k]))), tally = k => { const m = {}; for (const r of rows) m[String(r[k])] = (m[String(r[k])] || 0) + 1; return m; };
    const part = list => ({n: list.length, summary: col("summary", list), journalRead: col("of", list), facts: col("facts", list), parses: col("parses", list), today: col("today", list), journalReads: col("reads", list), derivations: col("derive", list)});
    out.edits[kind] = {n: rows.length, objects: list[0].length, journal: col("journal"), first: part(rows.filter(r => !r.again)), again: part(rows.filter(r => r.again)),
      scope: col("scope"), compile: col("recompile"), scan: col("scan"), secondConsumer: col("second"), scopeTable: {all: tally("all"), touched: median(rows.map(r => r.touched ?? -1))}, onlineDRC: tally("online")};
  }
  // The real online DRC engine: which edits it re-checks whole.
  if (flag("--drc")) {
    try {
      for (const file of WaffleLazy.files(["WaffleDRC", "WaffleDRCView", "WaffleResolvedGeometry"])) require(appFile(file));
      const engine = WaffleDRCView.online(), rules = R.stored(doc, project) || R.defaults(), v = () => J.documentVersions(doc, project, true);
      const hint = from => { const ch = J.changed(doc, from, 8192), x = v(); return {from, to: ch.seq, ids: ch.ids, items: ch.items, outer: [x.floor, x.outer, x.project, x.parameters, x.library].join("/"), library: x.library, pours: x.pours, floor: x.floor, project, journal: J}; };
      let t0 = now(), at = J.changed(doc, null).seq;
      const first = engine.update(doc, defs, rules, hint(null));
      out.drc = {first: {mode: first.mode, ms: Math.round(now() - t0), violations: first.violations.length}, edits: {}};
      for (const kind of ["part", "via", "track"]) {
        const item = samples(kind)[3] ?? samples(kind)[0];
        if (!item) continue;
        const runs = [];
        for (const d of [.254, -.254]) {
          move(item, d); J.record(project, {doc, items: [item]});
          t0 = now(); const r = engine.update(doc, defs, rules, hint(at)); runs.push({mode: r.mode, why: r.why, ms: Math.round((now() - t0) * 10) / 10});
          at = J.changed(doc, null).seq;
        }
        out.drc.edits[kind] = runs;
      }
    } catch (e) { out.drc = {error: String(e?.message || e)}; }
  }
  U.reset();
  return out;
}

function show(r) {
  const t = Object.entries(r.tables).map(([k, v]) => k + " " + v.ms + " ms / " + v.mb + " MB").join(", ");
  console.log("\n" + r.board + ": " + r.objects + " objects, " + r.regions + " regions; copper rules " + r.rules.copper + " (" + r.rules.copperScoped + " scoped); online DRC runs " + r.rules.online + " rule types with " + r.rules.allScoped + " scoped rules");
  console.log("  compile " + r.compile + " ms; first scope update " + r.scopeTable.firstUpdate + " ms, " + r.scopeTable.mb + " MB; journal start " + r.journalStart + " ms");
  console.log("  kept per object today: " + t + "; by the summary: nothing");
  console.log("  recheckFor flags for Clearance: " + r.gates.pourDRC + "; pour engine resends the board per edit: " + r.gates.pourEngineResendsBoard);
  for (const [kind, e] of Object.entries(r.edits)) {
    const line = (label, x) => "    " + label.padEnd(13) + "n=" + String(x.n).padEnd(3) + " summary " + x.summary + " ms (journal read " + x.journalRead + ", facts " + x.facts + "; " + x.parses + " parsed) | today " + x.today + " ms (three journal reads " + x.journalReads + ", derivations " + x.derivations + ")";
    console.log("  " + (kind === "group" ? e.objects + " objects" : kind) + ": nets and boxes of the edited objects");
    console.log(line("first edit", e.first));
    console.log(line("edited again", e.again));
    console.log("    scope answer " + e.scope + " ms (a rules compile today: " + e.compile + "), scan " + e.scan + "; second consumer " + e.secondConsumer +
      " | table: " + JSON.stringify(e.scopeTable.all).replace(/"null"/, '"narrow"') + ", names " + e.scopeTable.touched + " | recheckFor flags: " + JSON.stringify(e.onlineDRC));
  }
  if (r.drc) console.log("  online DRC engine: " + JSON.stringify(r.drc));
}
const results = [];
for (const [name, make] of boards) {
  if (!make || only && !only.has(name)) continue;
  const r = measureBoard(name, make);
  results.push(r);
  if (!flag("--json")) show(r);
}
if (flag("--json")) console.log(JSON.stringify(results));
