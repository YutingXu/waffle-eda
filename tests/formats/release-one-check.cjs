"use strict";
// One release makes one full design rule check: the pre-flight's, which the DRC reports of the same release then use
// (release.js approval and readings, rules.js reportInput). The reports are byte for byte what a check of their own
// gives, and anything that can have changed the result since makes another check.
require("../support/utc.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs"), {release: made} = require("../support/release-here.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup", "board-shape", "zip", "fab-outputs",
  "variants", "bom", "sch-objects", "hierarchy", "project-session", "waivers", "drc-waivers", "output-jobs", "release", "sch-appearance"]) require(appFile(m));
require("../support/app-source-paths.cjs").need("WaffleCollision3D");
const J = WaffleOutputJobs, R = WaffleRelease, date = new Date(Date.UTC(2026, 10, 19, 12));
const boardOf = p => p.documents.find(d => d.kind === "pcb");
// The check of poured copper is the last part of every whole check (rules.js checkBoard): counted here, with what `during`
// adds to its findings.
const check = WaffleRules.checkBoard, pours = WaffleDRCPours;
let runs = 0, during = () => {};
globalThis.WaffleDRCPours = {...pours, steps: (doc, defs, rules, o) => { runs++; during(o); return pours.steps(doc, defs, rules, o); }};
const counted = async make => { runs = 0; const result = await make(); return {result, runs}; };
const bytes = out => JSON.stringify([out.record, out.files.map(f => [f.name, J.sha256(f.data)])]);
const force = {date, force: true};
const modified = {id: "mod", type: "modifiedPolygon", name: "Modified Polygon", comment: "", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), allowModified: false, allowShelved: false};
const job = (options = {}, extra = {}) => ({name: "Checks", outputs: [{id: "drc", kind: "drc", options}], ...extra});

// More findings of one rule than the gate lists, waived on both sides of its limit.
function flawed() {
  const p = WaffleParts.example(), board = boardOf(p);
  for (let i = 0; i < 260; i++) board.items.push({id: "thin" + i, kind: "track", layer: "Top", net: "", width: .05, points: [[i % 20, 2 + i * .1], [i % 20 + .4, 2 + i * .1]]});
  const all = check(board, new Map(p.library.map(d => [d.id, d])), WaffleRules.stored(board, p) || WaffleRules.defaults(), {project: p, checkMode: "all", limit: Infinity});
  const thin = all.violations.filter(v => v.type === "width");
  assert.ok(thin.length > 250);
  for (const k of [0, 199, 200, 230]) WaffleDRCWaivers.add(board, thin[k], {note: "Accepted " + k});
  return p;
}
// Imported copper that shorts more nets than the gate lists, over the tracks of flawed().
function shorted() {
  const p = flawed(), board = boardOf(p);
  board.items.forEach(i => { if (/^thin/.test(i.id)) i.net = "N" + i.id; });
  board.pcbDrawing = {...board.pcbDrawing, pours: [WafflePCBPours.region([[[-1, 1.9], [21, 1.9], [21, 29], [-1, 29]]], "Top", "GND")]};
  return p;
}
// The editor with this project open.
function open(p) {
  const at = {epoch: 1, authored: 1, view: 1};
  globalThis.WaffleNavHost = {project: () => p, projectEpoch: () => at.epoch, authoredRevision: () => at.authored, revision: () => at.view};
  return at;
}
const frozen = p => ({...p, revision: {id: "a", letter: "A", status: "released", date: "2026-11-19"}});
const unshared = async (p, set, opts) => {
  const input = WaffleRules.reportInput;
  globalThis.WaffleRules = {...WaffleRules, reportInput: (doc, o) => input(doc, {...o, keep: 0, kept: undefined})};
  try { return await made(p, set, opts); } finally { globalThis.WaffleRules = {...WaffleRules, reportInput: input}; }
};

require("../support/async-suite.cjs")(async () => {
  const host = globalThis.WaffleNavHost;
  // Each reader gets the list its own limit gives, with the waivers matched against that list.
  for (const p of [flawed(), shorted()]) {
    const board = boardOf(p), raw = WaffleRules.reportInput(board, {project: p, limit: 200, keep: 2000}).raw;
    assert.equal(raw.limit, 2000);
    if (board.pcbDrawing?.pours) assert.ok(raw.all.violations.filter(v => v.poured && v.type === "short").length > 250);
    for (const limit of [1, 200, 230, 2000]) {
      const alone = WaffleRules.reportInput(board, {project: p, limit}), {result: shared, runs: made} = await counted(() => WaffleRules.reportInput(board, {project: p, limit, kept: raw}));
      assert.equal(made, 0);
      for (const part of ["result", "waived"]) {
        const plain = x => JSON.stringify(x, (k, v) => k === "ms" || k === "stats" ? undefined : v);
        assert.equal(plain(shared[part]), plain(alone[part]), part + " at " + limit);
      }
    }
    assert.equal((await counted(() => WaffleRules.reportInput(board, {project: p, limit: 5000, kept: raw}))).runs, 1, "a narrower check does not answer a wider reader");
  }

  // The same bytes as two checks, for one: agent releases, releases of a closed project, and the reviewed result.
  for (const [name, set, expected = 1] of [["html", job()], ["json", job({format: "json"})], ["wide", job({format: "json", limit: 5000})], ["narrow", job({limit: 10})]]) {
    const p = flawed(), before = await unshared(p, set, force);
    const direct = await counted(() => made(p, set, force)), sync = await counted(() => R.releaseSync(p, set, force));
    const reviewed = await counted(async () => made(p, set, {...force, preflight: await R.preflightAsync(p, set, {date})}));
    for (const x of [direct, sync, reviewed]) { assert.equal(bytes(x.result), bytes(before), name); assert.equal(x.runs, expected, name); }
  }

  // Board revisions checks the open design with its new revision record, then releases another copy with the same record.
  {
    const p = flawed(), at = open(p), set = job();
    const before = await unshared(frozen(p), set, force);
    const review = () => R.preflightAsync(frozen(p), set, {date});
    const release = (preflight, extra) => counted(() => made(frozen(p), set, {...force, preflight, recheck: true, ...extra}));
    const one = await counted(async () => made(frozen(p), set, {...force, preflight: await review(), recheck: true}));
    assert.equal(one.runs, 1, "one check for the checks shown, the gates and the report");
    assert.equal(bytes(one.result), bytes(before));
    // Poured copper that lands is no authored edit, but the check read the old copper.
    let preflight = await review();
    at.view++;
    boardOf(p).items.push({id: "landed", kind: "track", layer: "Top", net: "", width: .05, points: [[1, 1], [2, 1]]});
    const landed = await release(preflight);
    assert.equal(landed.runs, 1, "derived copper landed: checked again");
    assert.notDeepEqual(landed.result.record.gates, one.result.record.gates, "the gates recorded are those of the design released");
    // It can also land while the worker makes the outputs: File > Release goes on, and all of it is of the copy checked.
    preflight = await review();
    const late = await release(preflight, {recheck: false, making: () => { at.view++; }});
    assert.equal(late.runs, 0, "derived copper landed during the release: the worker's copy still has the copper checked");
    // An edit, another project in the window, another job: checked again, or refused by a caller that does not ask for it.
    for (const change of [() => { at.authored++; at.view++; }, () => { at.epoch++; }]) {
      preflight = await review(); change();
      await assert.rejects(made(frozen(p), set, {...force, preflight}), /changed since pre-flight/);
      assert.equal((await release(preflight)).runs, 1);
    }
    preflight = await review();
    await assert.rejects(made(frozen(p), job({format: "json"}), {...force, preflight}), /changed since pre-flight/);
    // A copy that differs in anything but the revision record is not the reviewed design.
    await assert.rejects(made({...frozen(p), name: "Other"}, set, {...force, preflight}), /The design changed/);
    await assert.rejects(made({...p, revision: {letter: "B"}}, set, {...force, preflight}), /changed since pre-flight/);
    globalThis.WaffleNavHost = host;
  }

  // What the checks read besides the design. When it changes, Board revisions checks again, so a finding the checks shown
  // did not have stops the release, and File > Release refuses. Neither records a gate its own DRC report contradicts.
  {
    const p = WaffleParts.example(), board = boardOf(p), set = job({format: "json"}, {gates: {erc: false, bom: false, git: false}}), RealDate = Date;
    board.pcbDrawing = {...board.pcbDrawing, sourceFill: true};
    // Its Modified Polygon rule waits for the copper of this pour.
    board.items.push({id: "pour", kind: "polygon", layer: "Top", net: "GND", points: [[0, 0], [5, 0], [5, 5]]});
    WaffleRules.store(board, p, {format: "atrium-rules", version: 2, units: "mm", list: [...WaffleRules.create().list.filter(r => r.type === "clearance"), modified]});
    open(p);
    let found = false, pending, copper = "current", models = 0, enclosure = null, language = "en";
    const saved = Object.fromEntries(["WaffleSTEPImport", "WaffleMCADStep", "WafflePolygonPour", "WaffleI18n"].map(k => [k, globalThis[k]]));
    globalThis.WaffleSTEPImport = {...saved.WaffleSTEPImport, assetsLoaded: () => models};
    globalThis.WaffleMCADStep = {...saved.WaffleMCADStep, current: () => enclosure};
    globalThis.WafflePolygonPour = {...saved.WafflePolygonPour, inspectCopper: () => ({state: copper, stale: [], owners: {}})};
    globalThis.WaffleI18n = {...saved.WaffleI18n, locale: () => language};
    const [clearance] = WaffleRules.stored(board, p).list;
    during = o => { if (found) o.onViolation({ruleId: clearance.id, ruleName: "Clearance", type: "clearance", title: "Found now", id: "pour"}); };
    const absent = WaffleRules.readModules.find(name => !globalThis[name] && /Topology|ViaFence|ParallelSegment/.test(name));
    const kinds = {
      "a rule module loads": [() => { globalThis[absent] = {}; }, () => { delete globalThis[absent]; }],
      "a module only the ERC gate uses loads": [() => { globalThis.WaffleSchHarness = {}; }, () => { delete globalThis.WaffleSchHarness; }],
      "a 3D model loads": [() => { models++; }],
      "a 3D model loads during": [() => { models++; }],
      "an enclosure loads": [() => { enclosure = {digest: "lid"}; }],
      "imported copper is adopted": [() => { delete board.pcbDrawing.sourceFill; }],
      "the day changes": [() => { globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.now() + 864e5])); } }; }, () => { globalThis.Date = RealDate; }],
      "the language changes": [() => { language = "de"; }],
      "the negation preference changes": [() => { WaffleSchAppearance.singleNegation(false, true); }, () => { WaffleSchAppearance.singleNegation(true, true); }],
      "waiting copper is verified": [() => { copper = "current"; }],
    };
    const opts = {date};
    try {
      for (const [kind, [change, undo]] of Object.entries(kinds)) {
        found = false; pending = /copper is verified/.test(kind); copper = pending ? "pending" : "current";
        const review = () => R.preflightAsync(frozen(p), set, {date});
        const same = await counted(async () => made(frozen(p), set, {...opts, preflight: await review(), recheck: true}));
        assert.equal(same.runs, pending ? 3 : 1, kind + ": nothing changed yet");
        const kept = await made(frozen(p), set, {...opts, preflight: await review()});
        assert.ok(kept.ok, kind + ": File > Release goes on while nothing changed, also with copper that stays unverified");
        const preflight = await review();
        assert.equal(preflight.checks.find(c => c.id === "drc").status, "pass");
        if (/during/.test(kind)) {
          // The window can load one while the worker makes the outputs: all of the release is of the copy checked.
          const during = await counted(() => made(frozen(p), set, {...opts, preflight, recheck: true, making: change}));
          assert.equal(during.runs, 0, kind + " while the outputs are made");
          assert.ok(during.result.ok);
          await assert.rejects(made(frozen(p), set, {...opts, preflight}), /changed since pre-flight/);
          continue;
        }
        const ungated = job({format: "json"}, {gates: {...set.gates, drc: false}}), free = await R.preflightAsync(frozen(p), ungated, {date});
        change(); found = true;
        try {
          // Without the rule check, the other gates still use modules, and nothing else of what it reads.
          const other = made(frozen(p), ungated, {...opts, preflight: free});
          if (/module/.test(kind)) await assert.rejects(other, /Something the checks read has changed since pre-flight/, kind + ": the other gates");
          else assert.ok(await other, kind + ": a job without the rule check is not refused");
          for (const overrides of [[], [{check: "drc", reason: "Given before the checks found it"}]]) await assert.rejects(made(frozen(p), set, {...opts, preflight, recheck: true, overrides}),
            e => /^Not released: other problems now in Design rules \(DRC\)\. Give a reason again\.$/.test(e.message) && e.others.join() === "drc" && e.preflight.checks.find(c => c.id === "drc").status === "fail", kind + ": Board revisions");
          await assert.rejects(made(frozen(p), set, {...opts, preflight}), /changed since pre-flight/, kind + ": File > Release");
          assert.throws(() => R.releaseSync(frozen(p), set, {...opts, preflight}), /changed since pre-flight/, kind);
        } finally { undo?.(); }
      }
    } finally { during = () => {}; globalThis.Date = RealDate; for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; globalThis.WaffleNavHost = host; }
  }

  // The check says when poured copper waits for its verification, and in which state.
  {
    const p = flawed(), board = boardOf(p), pour = globalThis.WafflePolygonPour;
    WaffleRules.store(board, p, {format: "atrium-rules", version: 2, units: "mm", list: [modified]});
    const thermal = flawed(), poured = boardOf(thermal), outline = [[0, 0], [5, 0], [5, 5]];
    WaffleRules.store(poured, thermal, {format: "atrium-rules", version: 2, units: "mm", list: WaffleRules.create().list.filter(r => r.type === "polygonConnect")});
    for (const b of [board, poured]) b.items.push({id: "pour", kind: "polygon", layer: "Top", net: "GND", points: outline});
    poured.pcbDrawing = {...poured.pcbDrawing, pours: [{polygon: "pour", net: "GND", layer: "Top", outer: outline, holes: []}]};
    try {
      for (const state of ["pending", "unknown", "current"]) {
        globalThis.WafflePolygonPour = {...pour, inspectCopper: () => ({state, stale: [], owners: {}})};
        for (const [rule, b, project] of [["Modified Polygon", board, p], ["thermal relief", poured, thermal]]) {
          const {stats, notes} = WaffleRules.reportInput(b, {project}).raw.all;
          assert.equal(stats.copperPending, state === "current" ? undefined : state, rule + ", " + state);
          if (state !== "current") assert.ok(notes.some(n => n.toLowerCase().startsWith(rule.toLowerCase())), rule + " is the check that waits");
        }
      }
    } finally { globalThis.WafflePolygonPour = pour; }
  }

  // A result kept after its project closed (release history) does not keep the project.
  if (typeof process?.versions?.node === "string") {
    require("node:v8").setFlagsFromString("--expose-gc");
    const gc = require("node:vm").runInNewContext("gc"), results = [];
    const closed = await (async () => { const p = flawed(); open(p); results.push((await R.preflightAsync(p, job(), {date})).checks); return new WeakRef(p); })();
    const next = flawed(); open(next); // module memos follow the last project
    await R.preflightAsync(next, job(), {date});
    for (let i = 0; i < 20 && closed.deref(); i++) { await new Promise(done => setTimeout(done, 10)); gc(); }
    assert.equal(closed.deref(), undefined, results.length + " kept result holds its closed project");
    globalThis.WaffleNavHost = host;
  }

  // A variant's package reports on its own copy of the design, which the gate did not check.
  {
    const p = flawed(), lite = WaffleVariants.create(p, {name: "Lite"}), part = p.documents.find(d => d.kind === "schematic").items.find(i => i.ref === "U1");
    WaffleVariants.setParts(p, lite.id, [WaffleVariants.keyOf(part)], {fitted: false});
    const set = job({}, {variants: "all"}), before = await unshared(p, set, force), out = await counted(() => made(p, set, force));
    assert.equal(bytes(out.result), bytes(before));
    assert.equal(out.runs, 2, "the base package uses the gate's check, the variant's makes its own");
  }

  // A model that loads moves what the judge compares.
  {
    const saved = globalThis.WaffleSTEPImport;
    require(appFile("step-import"));
    const I = globalThis.WaffleSTEPImport, board = boardOf(flawed()), before = WaffleRules.surroundings(board);
    const asset = {id: "m", stepText: fs.readFileSync(require("node:path").join(__dirname, "../fixtures/mcad/tray.step"), "utf8")};
    assert.equal(I.cachedAsset(asset), null);
    I.rememberAsset(asset, I.tessellate(asset.stepText));
    assert.ok(I.cachedAsset(asset));
    assert.notEqual(WaffleRules.surroundings(board), before);
    globalThis.WaffleSTEPImport = saved;
  }

  { // What tells a check's findings from others, for a release that checks again: every finding by its key and value, not
    // how many there are, and not only those that the dialog lists.
    const close = (other, width = .2, order = i => i) => {
      const p = WaffleParts.example(), board = boardOf(p), track = (id, net, x, y) => board.items.push({id, kind: "track", layer: "Top", net, width, points: [[x, y], [x + 1, y]]});
      for (let n = 0; n < 60; n++) { const i = order(n); track("a" + i, "A", 200 + 3 * (i % 8), 200 + 3 * i); track(i === 59 ? other : "b" + i, "B", 200 + 3 * (i % 8), 200.25 + 3 * i); }
      return p;
    };
    const drc = p => { const {checks, found} = R.examine(p, job()), row = checks.find(c => c.id === "drc"); return {row, found: found.get("drc")}; };
    const one = drc(close("b59")), other = drc(close("c59"));
    assert.ok(one.row.more > 10 && one.row.items.every(i => !("finding" in i))); assert.deepEqual(other.row.summary, one.row.summary);
    const same = drc(close("b59", .2, i => 59 - i)); assert.notDeepEqual(same.row.items[0].text + same.row.items[0].target.id, one.row.items[0].text + one.row.items[0].target.id); assert.equal(same.found, one.found, "found in another order");
    assert.notEqual(other.found, one.found, "the same place and number, another object");
    const nearer = drc(close("b59", .21)); assert.equal(nearer.row.summary, one.row.summary); assert.notEqual(nearer.found, one.found, "the same objects, nearer");
  }
  // Every lazily loaded module that a script of the check, or of a module it checks with, names is in the list or is here with its reason.
  // (A global that lazy.js does not register is not seen.)
  {
    const NOT_READ = {
      "the check itself, or applied by each reader": "WaffleRules WaffleDRCWaivers",
      "editor views, panels and motion": "WaffleUIKit WaffleLayer WafflePourPreview WafflePourAnim WafflePourPaint WaffleCanvasFast WaffleQuery WaffleMotion WafflePCBTextInspector WaffleQueryPresentation WaffleQueryFields WaffleQueryFilter WaffleBoardEdit WaffleChecks WaffleCamera WaffleConnectionPreview WaffleCrossProbe WaffleMentions WaffleMessages WaffleViaStackUI WaffleContextMenu WaffleNumericFields WaffleSelectPopup WaffleMotionUI WaffleSignalsPanel WaffleInsights",
      "edits and routes": "WaffleBoardShapeAuthoring WaffleBoardShapeEditing WafflePinSwap WaffleRouteSuggest WafflePCBEdit WaffleDesignators WaffleDesignatorPlan WaffleTeardrops",
      "the electrical rules of the rule book": "WaffleERC",
      "schedules work or runs it elsewhere": "WaffleWorkerPool WaffleLivePourClient WaffleAdaptive WaffleAdaptiveSensors WaffleTranslatorClient WaffleJobs WaffleJobHost WaffleTrace",
      "the same answer, kept up to date": "WaffleConnectivityLive",
      "WafflePartModels.changes() counts its changes, which unrecorded() has": "WaffleKiCadModels",
      "loads the change journal, which the list has by its own name": "WaffleUndoStore",
      "import, export and tables": "WaffleBase64 WaffleSHA256 WaffleXML WaffleZip WaffleBoardShapeSources WaffleImportFormats WaffleFabOutputs WaffleImportReports WafflePanel WafflePickAndPlace WaffleTableData",
    };
    require(appFile("lazy"));
    const lazy = new Set(WaffleLazy.modules()), known = new Set([...WaffleRules.readModules, ...Object.values(NOT_READ).flatMap(s => s.split(" "))]);
    const listed = WaffleRules.readModules.filter(name => lazy.has(name));
    assert.ok(listed.length > 40);
    // Every script of those modules and of the ones they need, so a read in a companion file counts too.
    const read = new Set(WaffleLazy.files(["WaffleRules", ...listed]).flatMap(file => fs.readFileSync(appFile(file), "utf8").replace(/\/\/[^\n]*/g, "").match(/\bWaffle[A-Z]\w*/g) || []));
    assert.deepEqual([...read].filter(name => lazy.has(name) && !known.has(name)), [], "add it to READ_MODULES in rules.js, or here with the reason");
  }
  // The same for the gates that are not the rule check: what each one's own script names.
  {
    const NOT_USED = "WaffleRules WaffleERC WaffleBOM WaffleDFM WaffleZip WaffleLibrary WaffleSymbolWizard WaffleChecks WaffleMessages"; // the gates (checkKey), Excel export, dialogs
    const known = new Set([...WaffleRules.readModules, ...R.GATE_MODULES, ...NOT_USED.split(" ")]), lazy = new Set(WaffleLazy.modules());
    const named = ["erc", "bom", "variants", "placeholder-parts", "dfm"].flatMap(f => fs.readFileSync(appFile(f), "utf8").replace(/\/\/[^\n]*/g, "").match(/\bWaffle[A-Z]\w*/g));
    assert.deepEqual([...new Set(named)].filter(name => lazy.has(name) && !known.has(name)), [], "add it to GATE_MODULES in release.js, or here");
  }
  console.log("PASS release-one-check: one full check per release, the same bytes, and another check when anything it read can have changed");
});
