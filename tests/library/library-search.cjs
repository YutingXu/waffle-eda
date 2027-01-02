"use strict";
// Exact parity of the prepared folder index and the independent catalogue query. The optional
// cached official KiCad archives exercise the production 36k-component search budget.
const assert = require("node:assert/strict"), fs = require("node:fs");
const store = new Map(); globalThis.localStorage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); }};
for (const m of ["model", "parts", "component-families", "library-store", "library-panel", "sexpr", "import-formats", "import-kicad", "library-import-kicad", "catalogue", "translator-table", "translator-registry", "library-sources", "theme", "kicad-models"]) require(require("../support/app-source-paths.cjs").appFile(m));
const C = WaffleCatalogue, S = WaffleLibrarySources;
const cmp = (defs, index, text, options = {}) => {
  const expected = C.query(options.accept ? defs.filter(options.accept) : defs, text, options);
  const {matching, ...actual} = C.queryPrepared(defs, index, text, options);
  assert.deepEqual(actual, expected, JSON.stringify(text));
  assert.equal(matching, expected.items.length);
};

async function scanRace() {
  const rec = {id: "library-race-test", name: "Test library", kind: "memory"};
  const make = names => new Map(names.map((name, i) => [
    "components/" + i + ".json", {mtime: i + 1, data: JSON.stringify({...WaffleParts.catalogue[0], id: "part-" + name, name})}]));
  const initial = S.providers.memory(make(["stable-R", "stable-C"]));
  S.addFolder(rec);
  const first = await S.scan(rec, {provider: initial});
  assert.equal(first.stats.read, 2);
  const again = await S.scan(rec);
  assert.equal(again.stats.read, 0);
  assert.equal(again.library.search, first.library.search, "an unchanged rescan reuses its prepared results");

  const delayed = S.providers.memory(make(["partial-X", "stale-Y"]));
  const read = delayed.read.bind(delayed);
  let release, blocked;
  const entered = new Promise(resolve => { blocked = resolve; });
  delayed.read = async p => {
    if (p.endsWith("1.json")) { blocked(); await new Promise(resolve => { release = resolve; }); }
    return read(p);
  };
  const listing = delayed.list.bind(delayed);
  delayed.list = async () => (await listing()).map(e => ({...e, mtime: 100 + e.mtime}));
  const stale = S.scan(rec, {provider: delayed}).then(() => null, e => e);
  await entered;
  const partial = S.library(rec.id);
  assert.ok(partial.scan);
  assert.deepEqual(C.queryPrepared(partial.defs, partial.search, "partial").items.map(d => d.name), ["partial-X"]);
  const next = await S.scan(rec, {provider: S.providers.memory(make(["replacement", "replacement second"]))});
  release();
  assert.equal((await stale).name, "AbortError");
  assert.equal(S.library(rec.id), next.library);
  assert.deepEqual(next.library.defs.map(d => d.name), ["replacement", "replacement second"]);
  assert.deepEqual(first.library.defs.map(d => d.name), ["stable-R", "stable-C"]);

  const less = S.providers.memory(make(["replacement"]));
  const removed = await S.scan(rec, {provider: less});
  assert.equal(removed.stats.removed, 1);
  assert.equal(C.queryPrepared(removed.library.defs, removed.library.search, "second").items.length, 0);

  const abort = new AbortController();
  const stuck = {async list() { abort.abort(); return []; }};
  await assert.rejects(S.scan(rec, {provider: stuck, signal: abort.signal}), {name: "AbortError"});
  assert.equal(S.library(rec.id), removed.library, "cancelling restores the committed library");
  await S.removeFolder(rec.id);
}

async function tables() {
  const fixture = path => fs.readFileSync(__dirname + "/../fixtures/kicad/" + path, "utf8");
  const library = fixture("Lab_Amp.kicad_sym").replace(/Lab_Package:/g, "PackageAlias:");
  const providers = S.providers.memory(new Map([
    ["sym-lib-table", {data: '(sym_lib_table (lib (name "AmpAlias")(type "KiCad")(uri "${KIPRJMOD}/symbols/Lab_Amp.kicad_sym")) (lib (name "Outside")(type "KiCad")(uri "../secret.kicad_sym")))'}],
    ["fp-lib-table", {data: '(fp_lib_table (lib (name "PackageAlias")(type "KiCad")(uri "${KICAD10_FOOTPRINT_DIR}/Lab_Package.pretty")))'}],
    ["symbols/Lab_Amp.kicad_sym", {data: library}],
    ["footprints/Lab_Package.pretty/SOIC-8_Test.kicad_mod", {data: fixture("Lab_Package.pretty/SOIC-8_Test.kicad_mod")}]
  ]));
  const {library: source} = await S.refresh({id: "ki-table", name: "KiCad tables"}, providers);
  const stub = source.defs.find(d => d.name === "OPA_DUAL"), files = new Map();
  assert.equal(stub.stub.entry, "AmpAlias:OPA_DUAL");
  assert.equal(stub.footprint.name, "SOIC-8_Test");
  for (const p of S.needs(stub)) files.set(p, await providers.read(p));
  const full = S.materialise(stub, files);
  assert.equal(full.source.entry, "AmpAlias:OPA_DUAL");
  assert.equal(full.source.footprint.entry, "PackageAlias:SOIC-8_Test");
  assert.equal(full.footprint.pads.length, 8);
  assert.deepEqual(source.report.tableMissing, [{table: "sym-lib-table", nickname: "Outside"}]);
  {
    // The Windows app names the folder with backslashes, a KiCad table a file in it with slashes.
    const held = globalThis.WaffleHost, table = Buffer.from('(sym_lib_table (lib (name "Mine")(type "KiCad")(uri "C:/Parts/symbols/Lab_Amp.kicad_sym")))').toString("base64");
    globalThis.WaffleHost = {libraryFolderList: async () => ({root: "C:\\Parts", entries: [{path: "sym-lib-table", size: 90, mtime: 1}, {path: "symbols/Lab_Amp.kicad_sym", size: 90, mtime: 1}]}),
      libraryFolderRead: async (grant, paths) => paths.map(p => ({data: p === "sym-lib-table" ? table : fs.readFileSync(require("node:path").join(__dirname, "../fixtures/kicad/Lab_Amp.kicad_sym")).toString("base64")}))};
    const {library} = await S.refresh({id: "windows", name: "Parts"}, S.providers.nativeFolder("grant", false));
    assert.deepEqual(library.report.tableMissing, []);
    globalThis.WaffleHost = held;
  }
  // KiCad also finds libraries beside the project folder, with a closing slash, and footprints in a folder of any name.
  // Two files of one name are two libraries: a derived symbol extends its own file's.
  const symbols = (pins, more = "") => `(kicad_symbol_lib (version 20241209) (symbol "BASE" (property "Reference" "U") (property "Footprint" "Lands:SOIC-8_Test")
    (symbol "BASE_1_1" ${[...Array(pins)].map((_, n) => `(pin passive line (at 0 ${n * 2.54} 0) (length 2.54) (name "~") (number "${n + 1}"))`).join(" ")})) (symbol "KID" (extends "BASE")) ${more})`;
  const beside = S.providers.memory(new Map([
    ["board/fp-lib-table", {data: '(fp_lib_table (lib (name "Lands")(type "KiCad")(uri "${KIPRJMOD}/../lib/my-footprints/")) (lib (name "Above")(type "KiCad")(uri "${KIPRJMOD}/../../x.pretty")))'}],
    ["lib/my-footprints/SOIC-8_Test.kicad_mod", {data: fixture("Lab_Package.pretty/SOIC-8_Test.kicad_mod")}],
    ["a/Parts.kicad_sym", {data: symbols(2)}], ["b/Parts.kicad_sym", {data: symbols(3, '(symbol "ONLY_B" (extends "BASE"))')}]]));
  const {library: both} = await S.refresh({id: "ki-beside", name: "Beside"}, beside);
  assert.deepEqual(both.report.tableMissing, [{table: "board/fp-lib-table", nickname: "Above"}]);
  assert.deepEqual(both.defs.map(d => [d.name, d.symbol.pins.length, d.footprint?.name]), [["BASE", 2], ["KID", 2], ["BASE", 3], ["KID", 3], ["ONLY_B", 3]].map(d => [...d, "SOIC-8_Test"]));
  assert.equal(new Set(both.defs.map(d => d.id)).size, 5);
  const kid = both.defs[3], read = new Map();
  for (const p of S.needs(kid)) read.set(p, await beside.read(p));
  assert.equal(S.materialise(kid, read).symbol.pins.length, 3);
  assert.deepEqual(WaffleKiCadModels.resolve(full.footprint.model3d.file), {variable: "KICAD8_3DMODEL_DIR", path: "Package_SO.3dshapes/SOIC-8_Test.step"});
  for (const path of ["../escape.step", "/abs.step", "Package/.hidden.step", "bad.wrl", "http://host/file.step"]) assert.equal(WaffleKiCadModels.resolve("${KICAD10_3DMODEL_DIR}/" + path), null);
  const original = globalThis.WaffleHost, asked = [];
  globalThis.WaffleHost = {
    async chooseLibraryFolder(purpose) { assert.equal(purpose, "models"); return {grant: "test-models", name: "Models"}; },
    async libraryFolderRead(grant, paths) { asked.push([grant, paths]); return [{data: "SVNPLTEwMzAzLTIxOw=="}]; }
  };
  try {
    await WaffleKiCadModels.choose();
    const ref = full.footprint.model3d.file;
    assert.equal(new TextDecoder().decode(await WaffleKiCadModels.read(ref)), "ISO-10303-21;");
    assert.deepEqual(asked, [["test-models", ["Package_SO.3dshapes/SOIC-8_Test.step"]]]);
    await WaffleKiCadModels.remove("*");
    await assert.rejects(WaffleKiCadModels.read(ref), /^Error: No folder is chosen for KICAD8_3DMODEL_DIR .*SOIC-8_Test\.step was not found\./);
    // KiCad's models of any version are found in the folder of one; the folder of a KiCad project is that project's own.
    const legacy = "${KISYS3DMOD}/A.3dshapes/a.step", own = "${KIPRJMOD}/3d/a.step", known = () => [WaffleKiCadModels.known(ref), WaffleKiCadModels.known(legacy), WaffleKiCadModels.known(own, "p1"), WaffleKiCadModels.known(own, "p2")];
    await WaffleKiCadModels.choose("KICAD10_3DMODEL_DIR");
    assert.deepEqual(known(), [true, true, false, false]);
    await assert.rejects(WaffleKiCadModels.choose("KIPRJMOD"), /Open the project/);
    await WaffleKiCadModels.choose("KIPRJMOD", "p1");
    assert.deepEqual(known(), [true, true, true, false]);
    await assert.rejects(WaffleKiCadModels.read(own, "p2"), /No folder is chosen for KIPRJMOD/);
    // What tells a file from another at its path: it is looked for again, and a change is counted once and told.
    let data = "SVNP", told = 0; const K = WaffleKiCadModels, dispatch = globalThis.dispatchEvent, stamp = async () => (await K.find(own, "p1")).stamp;
    globalThis.WaffleHost.libraryFolderRead = async () => [{data}]; globalThis.CustomEvent ||= class { constructor(type) { this.type = type; } }; // the shell of JavaScriptCore has none
    globalThis.dispatchEvent = e => { told += e.type === "atrium-kicad-models-refresh"; return true; };
    try {
      const first = await stamp(), at = K.changes(); await K.look(); assert.deepEqual([await stamp(), K.changes(), told], [first, at, 0]);
      data = "SVNQ"; await K.look(); assert.deepEqual([K.changes(), told], [at + 1, 1], "another file of the same size"); const second = await stamp(); assert.notEqual(second, first);
      data = ""; await K.look(); await K.look(); assert.deepEqual([K.changes(), told], [at + 2, 2], "it is gone"); await assert.rejects(stamp(), /There is no such file/);
      data = "SVNQ"; await K.look(); assert.deepEqual([K.changes(), told, await stamp()], [at + 3, 3, second], "it is back");
      await K.choose("KIPRJMOD", "p1"); assert.equal(K.changes(), at + 4); assert.notEqual(await stamp(), second, "the same content in another folder is asked for again");
    } finally { globalThis.dispatchEvent = dispatch; }
    for (const [key] of WaffleKiCadModels.list()) await WaffleKiCadModels.remove(key);
    assert.deepEqual(known(), [false, false, false, false]);
  } finally { globalThis.WaffleHost = original; }
}

async function run() {
  const source = WaffleParts.catalogue[0];
  const defs = [source, {...source, id: "starter-r-0603"}, {...source, id: "alias", name: "RÉS 20", value: "10 µF", category: "Capacitor",
    parameters: {"Tolerance": "1 %", Voltage: "50 V", MPN: "MY-RÉS"}}, {...source, id: "next", name: "RÉS 4", value: "10 uF"}, ...WaffleParts.catalogue.slice(1)];
  const index = C.prepare(defs);
  const queries = ["", "r", "é", "fo", "RÉS", "10µf", "r 10", "rés20", "10KΩ", "pins:2", "pins>2", "pads>=2", "has:3d", "has:footprint", "cat:passives",
    "v:50 tol:1%", "mount:SMD", "pkg:0603", "z pkg:0603", "r pkg:0603", "t cat:passives", "prefix:r", "id:alias", "mpn:rés", "constructor:rés", "thiscannotmatch"];
  for (const q of queries) {
    cmp(defs, index, q);
    cmp(defs, index, q, {state: {package: new Map([["0603", "0603"], ["no-such", "no-such"]]), mounting: new Map([["smd", "SMD"]])}});
    cmp(defs, index, q, {ids: new Set(defs.map(d => d.id)), accept: d => d.name !== "Resistor", keep: () => true});
  }
  const members = new Map([[source.id, {name: "Calibration", part: "Bench Model"}],
    ["alias", {name: "Calibration", part: "Surface Model"}]]);
  const grouped = C.prepare(defs, members);
  for (const text of ["", "c", "calibration", "bench model", "calibration pkg:0603", "surface pins:2", "other"]) {
    const ordinary = C.query(defs, text, {members});
    const {matching, ...prepared} = C.queryPrepared(defs, grouped, text);
    assert.deepEqual(prepared, ordinary, text);
    assert.equal(matching, ordinary.items.length);
    cmp(defs, index, text, {members});
    cmp(defs, grouped, text, {members: new Map()});
  }
  const updated = defs.findIndex(d => d.id === "alias");
  defs[updated] = {...defs[updated], description: "A newly visible keyword"};
  cmp(defs, index, "newly", {updates: new Set([index.order.indexOf(updated)])});
  console.log("PASS prepared search exactly matches catalogue item order, facet labels and populations, short and structured queries");
  await scanRace();
  console.log("PASS partial results are searchable, an unchanged rescan skips reads, removals update search, and superseded and cancelled scans cannot publish");
  await tables();
  console.log("PASS KiCad tables pair by nickname, check folder scope, and preserve portable model references");

  const dir = process.env.ATRIUM_KICAD_ARCHIVES;
  if (dir) {
    const archives = Object.fromEntries(["symbols", "footprints"].map(k => [k, new Blob([fs.readFileSync(dir + "/kicad-" + k + ".zip")])]));
    const {library: lib, stats} = await S.refresh({id: "kicad-official", name: "KiCad", kind: "zip"}, S.providers.archiveProvider(archives));
    assert.ok(lib.defs.length >= 36000);
    const queries = [..."abcdefghijklmnopqrstuvwxyz0123456789", "soic", "audio", "connector", "smd r", "pins>8", "has:3d", "cat:amplifier", "pkg:0603", "USB_C", ""];
    for (const q of queries) {
      cmp(lib.defs, lib.search, q);
      const plain = C.query(lib.defs, q), quick = C.queryPrepared(lib.defs, lib.search, q, {limit: 400, counts: false});
      assert.equal(quick.matching, plain.items.length);
      assert.deepEqual(quick.items, plain.items.slice(0, 400));
    }
    globalThis.gc?.();
    // Match the Library panel's input path with the facets disclosure closed. The parity loop
    // above separately exercises the full result and every facet population.
    const samples = queries.map(query => ({query, readings: []}));
    for (let round = 0; round < 22; round++) {
      for (const {query, readings} of samples) {
        const t = performance.now();
        C.queryPrepared(lib.defs, lib.search, query, {limit: 400, counts: false});
        readings.push(performance.now() - t);
      }
    }
    const timings = samples.map(({query, readings}) => [query, readings.slice(2).sort((a, b) => a - b)[18]]).sort((a, b) => b[1] - a[1]);
    console.log(JSON.stringify({components: lib.defs.length, indexMs: stats.ms, worstP95: timings.slice(0, 5)}));
    assert.ok(timings[0][1] <= 16, "every measured query runs within the frame budget at p95");
  }
}
require("../support/async-suite.cjs")(run);
