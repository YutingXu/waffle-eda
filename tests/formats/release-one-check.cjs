"use strict";
// One release makes one full design rule check: the pre-flight's, which the DRC reports of the same release then use
// (release.js approval and readings, rules.js reportInput). The reports are byte for byte what a check of their own
// gives, and anything that can have changed the result since makes another check.
require("../support/utc.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup", "board-shape", "zip", "fab-outputs",
  "variants", "bom", "sch-objects", "hierarchy", "project-session", "waivers", "drc-waivers", "output-jobs", "release-worker-modules", "release"]) require(appFile(m));
const J = WaffleOutputJobs, R = WaffleRelease, date = new Date(Date.UTC(2026, 10, 19, 12));
const boardOf = p => p.documents.find(d => d.kind === "pcb");
const check = WaffleDRC.run;
let runs = 0;
WaffleDRC.run = (...a) => { runs++; return check(...a); };
const counted = async make => { runs = 0; const result = await make(); return {result, runs}; };
const bytes = out => JSON.stringify([out.record, out.files.map(f => [f.name, J.sha256(f.data)])]);
const force = {date, force: true};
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
  try { return await R.release(p, set, opts); } finally { globalThis.WaffleRules = {...WaffleRules, reportInput: input}; }
};

require("../support/async-suite.cjs")(async () => {
  const host = globalThis.WaffleNavHost;
  // Each reader gets the list its own limit gives, with the waivers matched against that list.
  {
    const p = flawed(), board = boardOf(p), raw = WaffleRules.reportInput(board, {project: p, limit: 200, keep: 2000}).raw;
    assert.equal(raw.limit, 2000);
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
    const direct = await counted(() => R.release(p, set, force)), sync = await counted(() => R.releaseSync(p, set, force));
    const reviewed = await counted(async () => R.release(p, set, {...force, preflight: await R.preflightAsync(p, set, {date})}));
    for (const x of [direct, sync, reviewed]) { assert.equal(bytes(x.result), bytes(before), name); assert.equal(x.runs, expected, name); }
  }

  // Board revisions checks the open design with its new revision record, then releases another copy with the same record.
  {
    const p = flawed(), at = open(p), set = job();
    const before = await unshared(frozen(p), set, force);
    const review = () => R.preflightAsync(frozen(p), set, {date});
    const release = (preflight, extra) => counted(() => R.release(frozen(p), set, {...force, preflight, recheck: true, ...extra}));
    const one = await counted(async () => R.release(frozen(p), set, {...force, preflight: await review(), recheck: true}));
    assert.equal(one.runs, 1, "one check for the checks shown, the gates and the report");
    assert.equal(bytes(one.result), bytes(before));
    // Poured copper that lands is no authored edit, but the check read the old copper.
    let preflight = await review();
    at.view++;
    boardOf(p).items.push({id: "landed", kind: "track", layer: "Top", net: "", width: .05, points: [[1, 1], [2, 1]]});
    const landed = await release(preflight);
    assert.equal(landed.runs, 1, "derived copper landed: checked again");
    assert.notDeepEqual(landed.result.record.gates, one.result.record.gates, "the gates recorded are those of the design released");
    // It can also land while the outputs are made: File > Release goes on, and its report is of the copper as it is.
    preflight = await review();
    const late = await release(preflight, {recheck: false, progress: () => { at.view++; }});
    assert.equal(late.runs, 1, "derived copper landed during the release: the report checks again");
    // An edit, another project in the window, another job: checked again, or refused by a caller that does not ask for it.
    for (const change of [() => { at.authored++; at.view++; }, () => { at.epoch++; }]) {
      preflight = await review(); change();
      await assert.rejects(R.release(frozen(p), set, {...force, preflight}), /changed since pre-flight/);
      assert.equal((await release(preflight)).runs, 1);
    }
    preflight = await review();
    await assert.rejects(R.release(frozen(p), job({format: "json"}), {...force, preflight}), /changed since pre-flight/);
    // A copy that differs in anything but the revision record is not the reviewed design.
    await assert.rejects(R.release({...frozen(p), name: "Other"}, set, {...force, preflight}), /changed since pre-flight/);
    await assert.rejects(R.release({...p, revision: {letter: "B"}}, set, {...force, preflight}), /changed since pre-flight/);
    globalThis.WaffleNavHost = host;
  }

  // Loaded modules, the day, copper made Waffle's own, and a result that read what had loaded so far.
  {
    const p = flawed(), board = boardOf(p), raw = () => WaffleRules.reportInput(board, {project: p, limit: 200, keep: 2000}).raw;
    const again = async kept => (await counted(() => WaffleRules.reportInput(board, {project: p, kept}))).runs;
    let kept = raw();
    assert.equal(await again(kept), 0);
    const absent = WaffleRules.readModules.find(name => !globalThis[name] && /Topology|ViaFence|ParallelSegment/.test(name));
    globalThis[absent] = {};
    try { assert.equal(await again(kept), 1, absent + " loaded since"); } finally { delete globalThis[absent]; }
    const RealDate = Date;
    globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.now() + 864e5])); } };
    try { assert.equal(await again(kept), 1, "another day"); } finally { globalThis.Date = RealDate; }
    board.pcbDrawing = {...board.pcbDrawing, sourceFill: true};
    kept = raw();
    delete board.pcbDrawing.sourceFill;
    assert.equal(await again(kept), 1, "imported copper adopted since");
    // A 3D model or an enclosure that loads: the component clearance and enclosure checks read what is loaded.
    let models = 0, enclosure = null;
    globalThis.WaffleSTEPImport = {assetsLoaded: () => models};
    globalThis.WaffleMCADStep = {current: () => enclosure};
    try {
      kept = raw();
      assert.equal(await again(kept), 0);
      models++;
      assert.equal(await again(kept), 1, "a 3D model loaded since");
      kept = raw();
      enclosure = {digest: "lid"};
      assert.equal(await again(kept), 1, "an enclosure loaded since");
    } finally { delete globalThis.WaffleSTEPImport; delete globalThis.WaffleMCADStep; }
    // Copper waiting for its verification: what the check could not say then, it may say now.
    const pour = globalThis.WafflePolygonPour;
    WaffleRules.store(board, p, {format: "atrium-rules", version: 2, units: "mm", list: [{id: "mod", type: "modifiedPolygon", name: "Modified Polygon", comment: "", enabled: true, priority: 1,
      scope: WaffleDesignQueryRecord.selector("all"), allowModified: false, allowShelved: false}]});
    board.items.push({id: "pour", kind: "polygon", layer: "Top", net: "GND", points: [[0, 0], [5, 0], [5, 5]]});
    globalThis.WafflePolygonPour = {...pour, inspectCopper: () => ({state: "pending", stale: [], owners: {}})};
    try { kept = raw(); assert.equal(await again(kept), 1, "copper verified since"); } finally { globalThis.WafflePolygonPour = pour; }
  }

  // A variant's package reports on its own copy of the design, which the gate did not check.
  {
    const p = flawed(), lite = WaffleVariants.create(p, {name: "Lite"}), part = p.documents.find(d => d.kind === "schematic").items.find(i => i.ref === "U1");
    WaffleVariants.setParts(p, lite.id, [WaffleVariants.keyOf(part)], {fitted: false});
    const set = job({}, {variants: "all"}), before = await unshared(p, set, force), out = await counted(() => R.release(p, set, force));
    assert.equal(bytes(out.result), bytes(before));
    assert.equal(out.runs, 2, "the base package uses the gate's check, the variant's makes its own");
  }

  // Every lazily loaded module that rules.js, or a module it checks with, names is in the list or is here with its reason.
  {
    const NOT_READ = {
      "the check itself, or applied by each reader": "WaffleRules WaffleDRCWaivers",
      "editor views, panels and motion": "WaffleUIKit WaffleLayer WafflePourPreview WafflePourAnim WaffleCanvasFast WaffleQuery WaffleMotion WafflePCBTextInspector WaffleQueryPresentation WaffleQueryFields WaffleQueryFilter WaffleBoardEdit WaffleChecks WaffleCamera WaffleConnectionPreview WaffleCrossProbe WaffleMentions WaffleMessages WaffleViaStackUI",
      "schedules work or runs it elsewhere": "WaffleWorkerPool WaffleLivePourClient WaffleAdaptive WaffleAdaptiveSensors WaffleTranslatorClient",
      "the same answer, kept up to date": "WaffleConnectivityLive",
      "import, export and tables": "WaffleBase64 WaffleImportFormats WaffleFabOutputs WaffleImportReports WafflePanel WafflePickAndPlace WaffleTableData",
    };
    require(appFile("lazy"));
    const lazy = new Set(WaffleLazy.modules()), known = new Set([...WaffleRules.readModules, ...Object.values(NOT_READ).flatMap(s => s.split(" "))]);
    const names = file => new Set(fs.readFileSync(file, "utf8").replace(/\/\/[^\n]*/g, "").match(/\bWaffle[A-Z]\w*/g));
    const text = file => fs.readFileSync(appFile(file), "utf8");
    const source = name => { const files = WaffleLazy.files([name]); return appFile(files.find(f => new RegExp("globalThis\\." + name + "\\s*=[^=]").test(text(f))) || files.at(-1)); };
    const listed = WaffleRules.readModules.filter(name => lazy.has(name));
    assert.ok(listed.length > 40);
    const read = new Set([appFile("rules"), ...listed.map(source)].flatMap(f => [...names(f)]));
    assert.deepEqual([...read].filter(name => lazy.has(name) && !known.has(name)), [], "add it to READ_MODULES in rules.js, or here with the reason");
  }
  console.log("PASS release-one-check: one full check per release, the same bytes, and another check when anything it read can have changed");
});
