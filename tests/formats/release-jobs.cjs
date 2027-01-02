"use strict";
// A release's checks in its worker are the page's checks: the whole result, each board's full rule check included, from
// the packaged worker on a real thread. The board is one whose checks read all that is not in its file: a folded flex
// board with STEP parts, a loaded enclosure, voltages, waivers, a variant, a second language, the user's preferences and fab profiles, and the modules loaded.
require("../support/utc.cjs");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const threads = require("../support/worker-threads.cjs");
const app = path.join(__dirname, "../../app/");
require(app + "translator-worker-modules.js"); require(app + "worker-source.js");
require(app + "shell/prefs-theme-i18n/i18n.js"); require(app + "shell/prefs-theme-i18n/i18n-core.js"); require(app + "locales/en-XA.js");
const ALL = WaffleTranslatorWorkerModules.design;
for (const name of ALL) require(app + name);
for (const name of WaffleTranslatorWorkerModules["revision-store"]) require(app + name);
for (const name of ["shell/loader-workers/worker-pool.js", "packages/library/parts.js"]) require(app + name);
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WaffleNavHost = {afterWorkspaceGesture: copy => copy()};
// What the browser keeps for its user: a leading backslash written as it is, and a fab profile with its own placement file.
globalThis.WafflePref = {get: (key, fallback) => key === "schematic.singleNegation" ? false : fallback};
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {getItem: key => key !== "atrium.fabProfiles.v1" ? null :
  JSON.stringify([{id: "user-mine", name: "Mine", track: .1, space: .1, viaDrill: .2, viaDiameter: .4, annularRing: .1, pickAndPlace: {centroidMode: "origin"}}])}});
const page = threads.install();
require(app + "shell/loader-workers/job-host.js"); for (const name of ["import-worker-client", "translator-jobs"]) require(app + "packages/translator-worker/" + name + ".js");
globalThis.WafflePartModels || require(app + "packages/mcad-dxf/part-models.js"); require(app + "packages/mcad-dxf/part-files.js");
globalThis.WaffleLazy = {need: async name => globalThis[name]}; // all is loaded
const A = Waffle, R = WaffleRules, RF = WaffleRigidFlex, ST = WaffleStackup, S = WaffleSTEP, options = {git: {available: false}};
const JOB = {name: "Checks", outputs: [{id: "drc", kind: "drc"}, {id: "bom", kind: "bom"}]};
const rect = (x0, y0, x1, y1) => { const p = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; return p.map((a, i) => ({a, b: p[(i + 1) % 4]})); };
const box = (x0, y0, x1, y1, z0, z1) => {
  const doc = {id: "s", kind: "pcb", name: "Box", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
  const m = S.model({name: "Box", documents: [doc], library: []}, "s", {components: false});
  m.board.bodies = [{name: "Box", prism: {loops: [rect(x0, y0, x1, y1)], z0, z1}}]; m.parts = []; m.layers = [];
  return S.step(m, {deterministic: true});
};

function design() {
  const pad = (number, x) => ({number, x, y: 0, w: .8, h: .8});
  const lib = [{id: "block", name: "Block", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "Block", shapes: [], pads: [pad("1", 0)], model3d: {stepText: box(-3, -3, 3, 3, 0, 6), offset: [0, 0, 0], rotation: [0, 0, 0]}}},
    {id: "two", name: "Two", prefix: "J", value: "AC inlet IEC 60320 C14", symbol: {pins: [], shapes: []}, footprint: {name: "Two", pads: [pad("1", 0), pad("2", 1.6)], shapes: []}}];
  const p = A.project("Release", lib), b = p.documents.find(d => d.kind === "pcb"), id = k => "i" + k;
  b.outline = [[0, 0], [100, 0], [100, 30], [0, 30]];
  const st = ST.preset(4); delete st.derived;
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], st.layers.filter(ST.isCopper))}];
  b.stackup = JSON.parse(JSON.stringify(st));
  ST.splitRegion(b, {a: [35, -1], b: [35, 31]}); ST.splitRegion(b, {a: [70, -1], b: [70, 31]});
  ST.assignStack(b, RF.regions(b).find(g => RF.geometry.inside([50, 15], g.points)).id, "flex");
  RF.addBend(b, {a: [50, 0], b: [50, 30], angle: 90, radius: 2, name: "B1"});
  for (const [k, x] of [[1, 12], [2, 17], [3, 60]]) b.items.push({id: id("p" + k), kind: "part", def: "block", ref: "U" + k, x, y: 15, angle: 0, layer: "Top", pinNets: {}});
  b.items.push({id: "j1", kind: "part", def: "two", ref: "J1", x: 80, y: 20, angle: 0, layer: "Top", pinNets: {1: "L", 2: "GND"}});
  for (let i = 0; i < 260; i++) b.items.push({id: "thin" + i, kind: "track", layer: "Top", net: i % 2 ? "L" : "GND", width: .05, points: [[72 + i % 20, 2 + i * .1], [72.4 + i % 20, 2 + i * .1]]});
  b.fabProfile = {id: "user-mine"}; b.items.push({id: "text", kind: "label", layer: "Silk", text: "\\RESET", x: 20, y: 5, size: 1.5, angle: 0});
  p.signals = {version: 1, signals: [], tags: [{name: "Mains", params: {voltage: 230}}], nets: {L: {tags: ["Mains"]}}};
  WaffleSignals.attach(p);
  const rule = (type, extra) => ({id: type + "-1", type, name: type, comment: "", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"},
    ...R.types[type].fields.reduce((o, f) => (o[f.key] = f.def, o), {}), ...extra});
  WaffleProjectRules.edit(p, book => { book.list.push(rule("creepage"), rule("componentClearance", {gap: .3, vertical: .3})); });
  return {p, b};
}
// What the user reads when a worker does not start, and the area that its time is recorded under.
assert.deepEqual(["check", "package", "preview", "freeze"].map(id => WaffleJobs.wordsOf("release." + id)),
  ["check", "release", "preview", "release"].map(name => ({name, record: "manufacturing"})));
const raw = x => x.drc[0][1].all;
// Everything but how long it took, how many 3D meshes were at hand from the check before (meshBuilds), and the undo
// store, which a worker has and this process does not.
const plain = x => JSON.stringify(x, (k, v) => k === "modules" ? v.split(",").filter(name => !/^Waffle(Fixed)?Journal$/.test(name)) : k === "ms" || /Ms$|^meshBuilds$/.test(k) ? undefined : v === Infinity ? "Infinity" : v);
function here(p) {
  const {drc, found, ...result} = WaffleRelease.examine(p, JOB, options);
  return {...result, drc: [...drc], found: [...found]};
}
const session = (p, files = ALL) => WaffleJobHost.open({init: () => WaffleDesignCopy.design(p, {files, settings: WaffleTranslatorClient.userSettings()})});
async function there(p, {files, change} = {}) {
  const s = WaffleJobHost.open({init: function* () { for (const part of WaffleDesignCopy.design(p, {files: files || ALL, settings: WaffleTranslatorClient.userSettings()})) yield change ? change(part) : part; }});
  try { const {value} = await s.run("release.check", {ref: JOB, options}).done; return value; } finally { s.close(); }
}

require("../support/async-suite.cjs")(async () => {
  let released = 0;
  const {p, b} = design(), defs = new Map(p.library.map(d => [d.id, d]));
  const bare = here(p);
  WaffleMCADStep.attach(b, WaffleMCADStep.enclosure(box(5, -25, 25, -5, 4, 5), {name: "lid.step"}));
  WaffleVariants.create(p, {name: "Lite"});
  const all = R.drc(b, defs, R.stored(b, p), {project: p, checkMode: "all", limit: 5000});
  for (const v of all.violations.filter(v => v.type === "width").slice(0, 40)) WaffleDRCWaivers.add(b, v, {note: "Accepted"});
  await WaffleI18n.setLocale("en-XA");
  const mine = here(p);
  // The board is one where each of these matters: without them the check says something else.
  assert.ok(raw(mine).violations.some(v => v.enclosure === "lid.step"), "the loaded enclosure is hit");
  assert.ok(!raw(bare).violations.some(v => v.enclosure), "and not without it");
  assert.ok(raw(mine).violations.some(v => v.type === "componentClearance" && v.geometry === "step"), "STEP parts meet");
  assert.ok(raw(mine).violations.some(v => v.type === "creepage" && /[^\x00-\x7f]{3}/.test(plain(v))), "creepage speaks the second language");
  assert.match(mine.checks.find(c => c.id === "drc").summary, /40 waived/);
  assert.ok(raw(mine).violations.length > 250);

  assert.equal(plain(await there(p)), plain(mine), "the worker's check is the page's");
  const without = {
    "the enclosure": part => part.enclosure ? {doc: part.doc, enclosure: null} : part,
    "the language": part => part.files ? {...part, language: "en"} : part,
    "one item": part => {
      const key = ["items", "value"].find(k => Array.isArray(part[k]) && part[k].some(i => i?.id === "thin7"));
      return key ? {...part, [key]: part[key].filter(i => i.id !== "thin7")} : part;
    }
  };
  for (const [name, change] of Object.entries(without)) assert.notEqual(plain(await there(p, {change})), plain(mine), "without " + name + " it would not be");
  // A page that has not loaded a rule module: the worker does not have it either.
  const lacking = await there(p, {files: ALL.filter(name => !/creepage\.js$/.test(name))});
  assert.ok(!lacking.modules.includes("WaffleCreepage") && !raw(lacking).violations.some(v => v.type === "creepage"));

  { // The whole release: the bytes, the record and the reports of the same call without a worker, and a count that only rises.
    const everything = WaffleOutputJobs.resolve(p, "Everything", {}), drawn = everything.outputs.filter(o => o.kind === "pdf");
    const ref = {...everything, package: {mode: "folder"}, variants: "all", outputs: everything.outputs.map(o => ({...o, enabled: true}))}, date = new Date(Date.UTC(2026, 11, 25, 12));
    const made = {files: [{name: "Drawn.pdf", data: new Uint8Array([37, 80, 68, 70])}], warnings: [], summary: "1 PDF file"};
    const {drc, found, ...preflight} = WaffleRelease.examine(p, ref, options), opts = {date, revision: "A", force: true, git: {available: false}, odbEnabled: true, preflight, judged: [...drc], toolVersion: "1.2.3"};
    // The editor's files come from the translators, whose KiCad export has one more warning than an agent's.
    for (const name of ["translator-table.js", "packages/translator-worker/translator-registry.js", "packages/translator-worker/translators.js"]) require(app + name);
    globalThis.WaffleLoadTranslator = (row, direction, script) => { for (const root of row.modules[direction]) for (const name of WaffleTranslatorWorkerModules[root]) require(app + name); require(app + "packages/translator-worker/translator-provenance.js"); require(app + script); };
    const mine = WaffleRelease.releaseSync(p, ref, {...opts, translate: WaffleTranslators.exportSession(), made: out => out.kind === "pdf" ? made : undefined});
    const s = session(p), said = [], job = s.run("release.package", {ref, options: opts, given: [],
      drawn: WaffleRelease.packagesOf(p, ref, opts).flatMap(({set}) => drawn.map(({id}) => ({folder: set.folder, id, result: made})))});
    job.subscribe(x => { if (x.detail) said.push(x.detail); });
    const {value} = await job.done; s.close();
    const bytes = r => r.files.map(f => [f.name, WaffleOutputJobs.sha256(f.data)]);
    const text = r => JSON.stringify([r.record, r.packages.map(x => ({...x, report: {...x.report, ms: 0, outputs: x.report.outputs.map(({ms, translationReports, ...o}) => o)}}))]);
    assert.deepEqual(bytes(value), bytes(mine)); assert.equal(text(value), text(mine));
    assert.ok(mine.packages.length === 2 && mine.files.length > 40 && mine.packages[0].report.outputs.every(o => o.status !== "error"), mine.files.length + JSON.stringify(mine.packages[0].report.outputs.filter(o => o.status === "error")));
    assert.ok(said.length === 2 * (ref.outputs.length + 1) && said.every((x, i) => x.index === i && x.total === said.length && x.label), "one step for each output and each package");
    released = mine.files.length;
  }

  { // A preview: each output's line and files as they are done, the same as in a run on the page; the rule check is not made again.
    const set = {name: "Look", folder: "", outputs: [{id: "g", kind: "gerber"}, {id: "d", kind: "drc", options: {format: "json"}}, {id: "b", kind: "bom"}, {id: "c", kind: "pnp"}]}, job = WaffleOutputJobs.resolve(p, set, {}), opts = {date: new Date(Date.UTC(2026, 11, 25)), revision: "A"};
    const {translate} = {translate: WaffleTranslators.exportSession()}, mine = [], theirs = [], began = [], s = session(p);
    const row = ({row: {ms, translationReports, ...r}, files}) => [r, files.map(f => [f.name, WaffleOutputJobs.sha256(f.data)])];
    const report = WaffleOutputJobs.run(p, job, {...opts, translate, each: x => mine.push(row(x))}).report;
    const run = () => { const h = s.run("release.preview", {ref: job, options: opts, given: [], drawn: []}); h.subscribe(({detail: d}) => { if (d) d.row ? theirs.push(row(d)) : began.push(d.id); }); return h.done; };
    const {value} = await run(); assert.deepEqual(theirs, mine); assert.deepEqual(began, ["g", "d", "b", "c"]); assert.ok(mine.every(([, files]) => files.length));
    assert.deepEqual(value.report.outputs.map(o => o.status), report.outputs.map(o => o.status)); assert.ok(value.files.every(f => !f.data), "the files came with their outputs");
    s.close();
    // Without what the browser keeps, the worker's text and placement files would be others.
    const lost = WaffleJobHost.open({init: function* () { for (const part of WaffleDesignCopy.design(p, {files: ALL, settings: WaffleTranslatorClient.userSettings()})) yield part.files ? {...part, settings: {text: {}, profiles: ""}} : part; }});
    const other = lost.run("release.preview", {ref: job, options: opts, given: [], drawn: []}), rows = []; other.subscribe(({detail: d}) => { if (d?.row) rows.push(row(d)); });
    await other.done; lost.close();
    assert.deepEqual(rows.map((r, i) => JSON.stringify(r) === JSON.stringify(mine[i])), [false, true, true, false]);
  }
  { // The frozen copy: the edit that the page makes of it leaves the project that freezing on the page leaves.
    const S = WaffleRevisionStore, date = "2026-12-25", opts = {date, time: Date.UTC(2026, 11, 25), checks: [{id: "drc", status: "pass", summary: "OK"}], outputs: "Outputs/", release: "r1", notes: "First"};
    p.datasheets = [{id: A.id(), sha256: "ab".repeat(32), byteLength: 2048, title: "Sensor", version: "2", sourceURL: "https://example.com/sensor.pdf", pageCount: 12}];
    // A table on a sheet: the format packs it with files of its own, which the worker had not.
    p.documents.find(d => d.kind === "schematic").items.push({id: A.id(), kind: "textframe", x: 0, y: 0, width: 40, height: 20, text: "", widget: {version: 1, type: "table", state: WaffleTableData.create(2, 2)}});
    const one = JSON.parse(JSON.stringify({...p, revision: {id: A.id(), letter: "A", status: "draft", date}}));
    const files = q => { const {manifestPath, files, payloads} = WaffleFormat2Model.revisionFiles({...q, revision: undefined}); return {manifestPath, files, payloads}; };
    const s = session(p), freeze = async (q, more) => (await s.run("release.freeze", {options: {...opts, ...more}, revision: q.revision, chunks: q.revisionStore && Object.keys(q.revisionStore)}).done).value;
    const mine = JSON.parse(JSON.stringify(one)), theirs = JSON.parse(JSON.stringify(one));
    const plan = await freeze(theirs); assert.equal(JSON.stringify(theirs), JSON.stringify(one), "making the copy changes nothing");
    S.freeze(mine, opts); S.applyFreeze(theirs, plan);
    assert.ok(mine.revisions.length === 1 && Object.keys(mine.revisionStore).length > 5); assert.deepEqual(theirs, mine);
    // The next one, from the files a folder project gives, sends only what is new.
    const next = {id: A.id(), letter: "B", status: "draft", date, from: "A"}; mine.revision = next; theirs.revision = {...next};
    const given = files(one), second = await freeze(theirs, {files: given}); S.freeze(mine, {...opts, files: given}); S.applyFreeze(theirs, second);
    assert.deepEqual(theirs, mine); assert.ok(second.packed.chunks.size < plan.packed.chunks.size, "the chunks it has are not sent again");
    await assert.rejects(freeze({revision: {...next, letter: "bad letter!"}}), /./); s.close();
    // With a parked draft and files of the project's own (3D models) and its datasheets, as freezing here leaves them.
    S.newFrom(mine, "B", {letter: "C", date, files: files(mine)}); S.newFrom(mine, "A", {letter: "D", date, files: files(mine)});
    Object.assign(theirs, structuredClone(mine)); assert.ok(mine.revisions.some(r => r.letter === "C" && r.status === "draft"));
    const more = session(theirs), given2 = files(mine), third = (await more.run("release.freeze", {options: {...opts, files: given2}, revision: theirs.revision, chunks: Object.keys(theirs.revisionStore)}).done).value; more.close();
    assert.ok(third.packed.assets.length > 1);
    S.freeze(mine, {...opts, files: given2}); S.applyFreeze(theirs, third); assert.deepEqual(theirs, mine); assert.equal(theirs.revisions.find(r => r.letter === "C").status, "draft");
  }

  { // A file of the worker may read something else of the browser one day: it is sent (import-worker-client.js userSettings;
    // ODB++ is an option of each run), or it is one of those that no release reads.
    const sent = /^(general\.language|schematic\.(singleNegation|convertSpecialStrings)|butter\.odb)$/;
    const editor = /^(pcb\.(livePours|livePourDrag|speculativeRepour|trackWidth|viaDrill|viaDiameter)|routing\.liveReturnPath)$/;
    const texts = ALL.map(name => [name, fs.readFileSync(app + name, "utf8").replace(/\/\*[^]*?\*\/|(^|\s)\/\/.*$/gm, "$1")]);
    const keys = texts.flatMap(([name, text]) => [...text.matchAll(/(?:WafflePrefs?\)?\??\.get|WaffleKernelHost\??\.pref)(?:\?\.)?\(\s*(?:"([^"]+)"|([^,)]+))/g)].map(([, key, held]) => key || name + " " + held));
    const others = new Set(keys.filter(key => !sent.test(key) && !editor.test(key)));
    // Keys held in a variable: the checks that a preference turns on, none of them asked for by a release, and a panel's columns.
    assert.ok(keys.length > 10); assert.deepEqual([...others], ["packages/drc/rules.js key", "shell/problems-diagnostics/messages.js COLUMN_PREF"]);
    assert.deepEqual(Object.keys(R.OPT_IN), ["courtyard"]);
    // Any other way to a preference, and the browser's store itself: a developer's mode, panels (F5 of the net colours, which print.js never reads) and dialogs, and the fab profiles, which are sent.
    const rest = texts.filter(([, text]) => /WafflePrefs?\b(?!\)?\??\.(?:get|set|on)\b|\s*(?:\|\||\?\?)\s*globalThis\.WafflePrefs?\)\??\.get)/.test(text)).map(([name]) => name);
    assert.deepEqual(rest, ["packages/pcb-pours/polygon-pour.js", "packages/si/return-path.js"], "the editor's live pours follow the preferences; the other only asks whether there are any");
    assert.deepEqual(texts.filter(([, text]) => /localStorage/.test(text)).map(([name]) => name).sort(), ["packages/annotate/annotate.js", "packages/connectivity/nets-panel.js", "packages/drawings/drawing-templates.js", "packages/drc/rules.js",
      "packages/fab-outputs/fab-profiles.js", "packages/pcb-autorouter/autorouter.js", "packages/si/si.js", "shell/prefs-theme-i18n/i18n-core.js"]);
  }

  // One worker for two checks, the design sent once. A design that changed while it was sent fails with its own words.
  const from = page.started.length, s = session(p), first = await s.run("release.check", {ref: JOB, options}).done, second = await s.run("release.check", {ref: JOB, options}).done;
  assert.equal(plain(first.value), plain(second.value)); assert.equal(page.started.length - from, 1);
  assert.equal(page.started.at(-1).asked.filter(m => m.type === "init" && m.part.files).length, 1);
  s.close(); assert.equal(page.alive(), 0);
  const moved = WaffleJobHost.open({init: function* () { yield* [...WaffleDesignCopy.design(p, {files: ALL, settings: WaffleTranslatorClient.userSettings()})].slice(0, 5); throw Error("The design changed."); }});
  await assert.rejects(moved.run("release.check", {ref: JOB, options}).done, /^Error: The design changed\.$/);
  assert.equal(page.alive(), 0, "a worker with half a design is not kept"); moved.close();
  assert.deepEqual(WaffleTrace.openSpans(), []);

  { // Fabrication outputs on their own (File > Fabrication outputs, a worker that is kept): the release's silkscreen and
    // placement files, also after a KiCad export has loaded more, and with the settings as they are at each export.
    const opts = {documentId: b.id, date: new Date(Date.UTC(2026, 11, 25)).toISOString(), fileStem: "Look", odbEnabled: false};
    const text = f => { const t = f.data ?? f.bytes ?? f.text; return typeof t === "string" ? t : Buffer.from(t).toString(); };
    const strokes = files => text(files.find(f => /GTO$/i.test(f.name))).split(/\r?\n/).filter(l => /^X.*D0[123]\*$/.test(l)).join();
    const placed = files => text(files.find(f => /pick|pnp|cpl|centroid/i.test(f.name))).split(/\r?\n/).find(l => /\bJ1\b/.test(l));
    const direct = async () => { const {files} = await WaffleTranslatorClient.export("fabrication", p, opts); return [strokes(files), placed(files)]; };
    const set = {name: "Look", folder: "", outputs: [{id: "g", kind: "gerber"}, {id: "c", kind: "pnp"}]};
    const here = () => { const {files} = WaffleOutputJobs.run(p, set, {date: new Date(opts.date)}); return [strokes(files), placed(files)]; };
    const own = here(); assert.ok(own[0]); assert.match(own[1], /"80\.0000"/, "the centroid that the user's own profile asks for"); assert.deepEqual(await direct(), own);
    WaffleSchAppearance.singleNegation(true); const usual = here(); assert.notEqual(usual[0], own[0]); assert.deepEqual(await direct(), usual);
    await WaffleTranslatorClient.export("kicad", p, {scope: "document", documentId: b.id}); assert.deepEqual(await direct(), usual);
    WaffleSchAppearance.singleNegation(false); assert.deepEqual(await direct(), own);
    page.started.at(-1).terminate();
  }
  // The parts make the same project again, with the keys in the same order.
  const parts = [...WaffleDesignCopy.design(p, {files: ["none"], settings: WaffleTranslatorClient.userSettings()})];
  await WaffleI18n.setLocale("en");
  for (const part of parts) WaffleDesignCopy.take(structuredClone(part.files ? {...part, language: "en"} : part));
  assert.equal(JSON.stringify(WaffleDesignCopy.project()), JSON.stringify(WaffleRevisionRecord.withoutSnapshotData(p)));
  assert.equal(WaffleSignals.projectOf(WaffleDesignCopy.project().documents.find(d => d.id === b.id)), WaffleDesignCopy.project(), "a rule finds the board's project without an editor");
  await Promise.all(page.started.map(w => w.ended)); page.restore();
  console.log("PASS release-jobs: the worker's checks are the page's, " + raw(mine).violations.length + " findings and " + mine.checks.length + " checks alike; its release has the same " + released + " files");
});
