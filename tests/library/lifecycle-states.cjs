"use strict";
// Comprehensive tests for component lifecycle states across every library,
// release gate, catalogue search/facets, obsolete placement blocking (UI + API + MCP),
// placed obsolete part preservation with ERC/DRC/BOM/health/inspector warnings, and group-library compatibility.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "connectivity", "parts", "component-families", "library-store", "library-panel",
  "footprint-wizard", "starter-library", "catalogue", "sexpr", "import-kicad", "library-sources",
  "library-import-altium", "library-import-kicad", "library-import-dblib", "import-eagle",
  "symbol-wizard", "sch-author", "atrium-api", "erc", "stackup", "viastack", "polygon-pour",
  "rules", "drc-fixes", "bom", "group-library", "library-editor", "component-swap",
  "legacy-command-contract", "edit-selection", "commands-headless", "palette-actions"
]) {
  require(appFile(m));
}
require("../../mcp/authoring.js");

const A = Waffle;
const L = WaffleLibrary;
const S = WaffleLibraryStore;
const C = WaffleCatalogue;
const SL = WaffleStarterLibrary;
const G = WaffleGroupLibrary;
const clone = v => JSON.parse(JSON.stringify(v));

function makeGoodDef(overrides = {}) {
  const p = A.project("Tmp", []);
  const def = L.createFootprint(p, {family: "chip", preset: "0603"}).def;
  def.symbol = {
    pins: [
      {number: "1", name: "A", x: -5.08, y: 0, orientation: "left", length: 2.54},
      {number: "2", name: "B", x: 5.08, y: 0, orientation: "right", length: 2.54}
    ],
    shapes: [{kind: "path", style: "body", closed: true, points: [[-2.54, -1], [2.54, -1], [2.54, 1], [-2.54, 1]]}]
  };
  def.prefix = "R";
  def.value = "10k";
  def.name = "Test Resistor";
  def.parameters = {MPN: "RC0603FR-0710KL"};
  def.verified = {by: "alice", date: "2026-12-01", against: "datasheet rev A"};
  return Object.assign(def, overrides);
}

async function run() {
  // 1. Canonical states, labels, tones, and defaults by provenance
  assert.deepEqual(S.LIFECYCLE_STATES, ["draft", "review", "released", "deprecated", "obsolete"]);
  assert.deepEqual(G.states, ["draft", "review", "released", "deprecated", "obsolete"]);
  assert.equal(S.LIFECYCLE_TONES.draft, "");
  assert.equal(S.LIFECYCLE_TONES.review, "info");
  assert.equal(S.LIFECYCLE_TONES.released, "success");
  assert.equal(S.LIFECYCLE_TONES.deprecated, "warning");
  assert.equal(S.LIFECYCLE_TONES.obsolete, "danger");

  // Starter library parts default to "released" and have no spurious no-mpn/unverified health warnings
  const starterDefs = SL.defs();
  assert.ok(starterDefs.length >= 40);
  assert.ok(starterDefs.every(d => d.state === "released"), "every starter part is released");
  assert.ok(starterDefs.every(d => S.lifecycleOf(d) === "released" && S.isPlaceable(d)));
  const starterHealth = S.health(starterDefs);
  assert.ok(!starterHealth.issues.some(i => i.code === "no-mpn" || i.code === "unverified"), "starter parts do not emit no-mpn/unverified warnings");

  // Built-in parts (parts.js) without explicit def.state normalize cleanly to "released"
  assert.ok(WaffleParts.catalogue.every(d => S.lifecycleOf(d) === "released" && S.isPlaceable(d)));

  // Legacy project defs without def.state normalize to "draft" and remain placeable
  const legacyDef = makeGoodDef({id: "legacy-1"});
  delete legacyDef.state;
  assert.equal(S.lifecycleOf(legacyDef), "draft");
  assert.equal(S.isPlaceable(legacyDef), true);

  // New library-editor, createFootprint, createSymbol, and symbol-wizard defs default to "draft"
  {
    const p = A.project("Prov", []);
    const fp = L.createFootprint(p, {family: "chip", preset: "0603"}).def;
    assert.equal(fp.state, "draft");
    const sym = L.createSymbol(p, {name: "CustomIC", prefix: "U", pins: [{number: "1", name: "IN", type: "input"}, {number: "2", name: "OUT", type: "output"}]}).def;
    assert.equal(sym.state, "draft");
    const edDef = WaffleLibraryEditor.build({...WaffleLibraryEditor.draft(null), name: "EdPart", prefix: "J"});
    assert.equal(edDef.state, "draft");
    // Duplicating a released or obsolete part resets to draft and clears verified
    fp.state = "obsolete";
    fp.verified = {by: "alice", date: "2026-12-01"};
    const dup = L.duplicate(p, fp);
    assert.equal(dup.state, "draft");
    assert.equal(dup.verified, undefined);
  }

  // Folder library sources preserve explicit lifecycle states in stubs and materialised defs
  {
    const src = WaffleLibrarySources;
    const obsDef = makeGoodDef({id: "folder-obs-1", name: "Legacy Amp", state: "obsolete"});
    const relDef = makeGoodDef({id: "folder-rel-1", name: "Current Amp", state: "released"});
    const libText = L.libraryFile({id: "lab-folder", name: "Lab Folder", defs: [obsDef, relDef]}).text;
    const provider = src.providers.memory(new Map([
      ["library.json", {data: JSON.stringify({format: "atrium-library-dir", formatVersion: "1.0", id: "lab-folder", name: "Lab Folder"}), mtime: 1}],
      ["lab.atrlib", {data: libText, mtime: 1}]
    ]));
    const folder = {id: "f-life", name: "Lab Folder", kind: "memory", root: "Lab Folder"};
    const {library: lib} = await src.refresh(folder, provider);
    const obsStub = lib.defs.find(d => d.stub?.entry === "folder-obs-1" || d.id === "folder-obs-1");
    const relStub = lib.defs.find(d => d.stub?.entry === "folder-rel-1" || d.id === "folder-rel-1");
    assert.equal(obsStub.state, "obsolete");
    assert.equal(S.isPlaceable(obsStub), false);
    assert.equal(relStub.state, "released");
    assert.equal(S.isPlaceable(relStub), true);
    const matFiles = new Map();
    for (const path of src.needs(obsStub)) matFiles.set(path, await provider.read(path));
    const matObs = src.materialise(obsStub, matFiles, lib.attribution, lib);
    assert.equal(matObs.state, "obsolete");
    assert.equal(S.isPlaceable(matObs), false);
  }

  // Imported parts (KiCad, Altium, DbLib, EAGLE) default to "draft"
  {
    const fs = require("node:fs");
    const kicadSym = fs.readFileSync(__dirname + "/../fixtures/kicad/Lab_Amp.kicad_sym", "utf8");
    const kicadMod = fs.readFileSync(__dirname + "/../fixtures/kicad/Lab_Package.pretty/SOIC-8_Test.kicad_mod", "utf8");
    const ki = WaffleLibraryImportKiCad.pair([
      {name: "Lab_Amp.kicad_sym", text: kicadSym},
      {name: "Lab_Package.pretty/SOIC-8_Test.kicad_mod", text: kicadMod}
    ]);
    assert.ok(ki.library.length > 0 && ki.library.every(d => d.state === "draft"), "KiCad imports start as draft");

    // Altium pair() defaults imported components to "draft"
    const symStub = makeGoodDef({id: "alt-sym-1", name: "ALT_AMP", footprintName: "SOIC8_ALT"});
    delete symStub.footprint; delete symStub.state;
    const fpStub = makeGoodDef({id: "alt-fp-1", name: "SOIC8_ALT"});
    fpStub.footprint.name = "SOIC8_ALT";
    delete fpStub.symbol; delete fpStub.state;
    const alt = WaffleLibraryImportAltium.pair([
      {name: "Lab.SchLib", kind: "schlib", sha256: "a".repeat(64), library: [symStub]},
      {name: "Lab.PcbLib", kind: "pcblib", sha256: "b".repeat(64), library: [fpStub]}
    ]);
    assert.ok(alt.library.length > 0 && alt.library.every(d => d.state === "draft"), "Altium imports start as draft");

    // DbLib buildDefinitions() defaults imported components to "draft"
    const csvParsed = WaffleLibraryImportDbLib.parseCsv("Part Number,Library Ref,Footprint Ref,Value\nDB-AMP-1,ALT_AMP,SOIC8_ALT,OPA2333\n");
    const dbBuilt = WaffleLibraryImportDbLib.buildDefinitions({
      headers: csvParsed.headers,
      rows: csvParsed.rows,
      libraries: [{name: "Lab", defs: [symStub, fpStub]}],
      fileName: "Parts.DbLib"
    });
    assert.ok(dbBuilt.library.length === 1 && dbBuilt.library.every(d => d.state === "draft"), "DbLib imports start as draft");

    // EAGLE readLibrary() defaults imported components to "draft"
    const lbrXml = `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><library name="Test"><packages><package name="R0603"><smd name="1" x="-0.8" y="0" dx="0.8" dy="0.9" layer="1"/><smd name="2" x="0.8" y="0" dx="0.8" dy="0.9" layer="1"/></package></packages><symbols><symbol name="RES"><pin name="1" x="-5.08" y="0" length="short"/><pin name="2" x="5.08" y="0" length="short" rot="R180"/></symbol></symbols><devicesets><deviceset name="R_CHIP" prefix="R"><gates><gate name="G$1" symbol="RES" x="0" y="0"/></gates><devices><device name="" package="R0603"><connects><connect gate="G$1" pin="1" pad="1"/><connect gate="G$1" pin="2" pad="2"/></connects></device></devices></deviceset></devicesets></library></drawing></eagle>`;
    const eagle = WaffleEagleImport.readLibrary("Test.lbr", new TextEncoder().encode(lbrXml));
    assert.ok(eagle.library.length > 0 && eagle.library.every(d => d.state === "draft"), "EAGLE imports start as draft");
  }
  console.log("PASS provenance defaults across starter, built-in, project, folder, and imported libraries");

  // 2. State transitions, release gate, and MCP enforcement
  {
    const good = makeGoodDef({id: "tr-good", state: "draft"});
    assert.equal(S.canTransition(good, "review").ok, true);
    const r1 = S.setLifecycle(good, "review");
    assert.equal(r1.previous, "draft");
    assert.equal(r1.state, "review");
    assert.equal(good.state, "review");

    // Release gate passes for valid def and preserves existing fields
    const r2 = S.setLifecycle(good, "released", {reason: "Checked against datasheet"});
    assert.equal(r2.state, "released");
    assert.equal(good.state, "released");
    assert.equal(good.releaseNote, "Checked against datasheet");
    assert.equal(good.parameters.MPN, "RC0603FR-0710KL");
    assert.equal(good.symbol.pins.length, 2);

    // Release gate blocks invalid def (duplicate pin numbers / unmapped pin)
    const broken = makeGoodDef({id: "tr-bad", state: "draft"});
    broken.symbol.pins.push({number: "1", name: "DUP", x: 0, y: 5.08, orientation: "down", length: 2.54});
    const chk = S.canTransition(broken, "released");
    assert.equal(chk.ok, false);
    assert.ok(chk.errors.length > 0);
    assert.throws(() => S.setLifecycle(broken, "released"), /Pin number 1|pad/i);
    assert.equal(broken.state, "draft", "failed transition leaves state unchanged");
    // Explicit force bypasses gate when requested
    assert.equal(S.setLifecycle(broken, "released", {force: true}).state, "released");

    // Unknown state rejected
    assert.equal(S.canTransition(good, "archived").ok, false);
    assert.throws(() => S.setLifecycle(good, "archived"), /Unknown lifecycle state/);

    // MCP enforcement (§12): MCP can never set "released" or "verified"
    const aiDef = makeGoodDef({id: "ai-1", state: "draft"});
    assert.equal(S.canTransition(aiDef, "released", {mcp: true}).ok, false);
    assert.throws(() => S.setLifecycle(aiDef, "released", {actor: "mcp"}), /MCP cannot set/);
    assert.throws(() => S.setLifecycle(aiDef, "review", {mcp: true, verified: {by: "bot"}}), /MCP cannot set/);
    assert.equal(S.setLifecycle(aiDef, "review", {mcp: true}).state, "review");

    const p = A.project("MCP", []);
    assert.throws(() => L.createSymbol(p, {_mcp: true, name: "BotIC", state: "released", pins: [{number: "1", name: "A", type: "passive"}]}), /MCP cannot set/);
    assert.throws(() => L.createSymbol(p, {_mcp: true, name: "BotIC", verified: {by: "bot"}, pins: [{number: "1", name: "A", type: "passive"}]}), /MCP cannot set/);
    assert.throws(() => L.createFootprint(p, {_mcp: true, family: "chip", preset: "0603", state: "released"}), /MCP cannot set/);
    assert.throws(() => WaffleSymbolWizard.headless({table: "Pin\tName\tType\n1\tIN\tinput\n", name: "WizBot", state: "released"}, {project: () => p, mutable: () => p, touched() {}}), /MCP cannot set/);
    assert.throws(() => WaffleSymbolWizard.headless({table: "Pin\tName\tType\n1\tIN\tinput\n", name: "WizBot", verified: {by: "bot"}}, {project: () => p, mutable: () => p, touched() {}}), /MCP cannot set/);
    const wiz = WaffleSymbolWizard.headless({table: "Pin\tName\tType\n1\tIN\tinput\n2\tOUT\toutput\n", name: "WizBot"}, {project: () => p, mutable: () => p, touched() {}});
    const wizDef = p.library.find(d => d.id === wiz.def_id);
    assert.equal(wizDef.state, "draft");
    assert.equal(wizDef.source?.kind, "ai");

    // C8: MCP modifying an existing released/verified component's geometry/pins clears verified & releaseNote and demotes state to draft
    const altFp = {name: "R_0805_ALT", pads: [{number: "1", x: -1, y: 0, w: 1, h: 1, drill: 0, shape: "rect", angle: 0}, {number: "2", x: 1, y: 0, w: 1, h: 1, drill: 0, shape: "rect", angle: 0}], shapes: []};
    const makeReleasedRich = id => {
      const d = makeGoodDef({id, name: "Released_" + id, state: "released"});
      d.verified = {by: "alice", at: "2026-01-01T00:00:00Z"};
      d.releaseNote = "Signed off rev 1";
      S.addFootprint(d, altFp);
      d.pinMap = {"1": ["1"], "2": ["2"]};
      d.spiceModel = {name: "RMOD", kind: "model", pinMap: {"1": "A", "2": "B"}};
      d.ibisModel = {component: "COMP", model: "MOD", pinMap: {"1": "1"}};
      d.models = [{type: "SIM", name: "RMOD"}];
      return d;
    };
    const pSec = A.project("MCPSec", [makeReleasedRich("rel-fp"), makeReleasedRich("rel-sym"), makeReleasedRich("rel-wiz")]);
    const mcpFp = L.createFootprint(pSec, {_mcp: true, replace_def_id: "rel-fp", family: "chip", preset: "0805"}).def;
    assert.equal(mcpFp.state, "draft", "MCP createFootprint(replace_def_id) demotes released def to draft");
    assert.equal(mcpFp.verified, undefined, "MCP createFootprint(replace_def_id) clears verified");
    assert.equal(mcpFp.releaseNote, undefined, "MCP createFootprint(replace_def_id) clears releaseNote");
    assert.ok(Array.isArray(mcpFp.footprints) && mcpFp.footprints.some(f => f.name === "R_0805_ALT"), "createFootprint preserves alternate footprints");
    assert.deepEqual(mcpFp.pinMap, {"1": ["1"], "2": ["2"]}, "createFootprint preserves pinMap");
    assert.equal(mcpFp.spiceModel?.name, "RMOD", "createFootprint preserves spiceModel");
    assert.equal(mcpFp.ibisModel?.component, "COMP", "createFootprint preserves ibisModel");
    assert.equal(mcpFp.models?.length, 1, "createFootprint preserves models");

    const mcpSym = L.createSymbol(pSec, {actor: "mcp", def_id: "rel-sym", pins: [{number: "1", name: "A", type: "passive"}, {number: "2", name: "B", type: "passive"}]}).def;
    assert.equal(mcpSym.state, "draft", "MCP createSymbol(def_id) demotes released def to draft");
    assert.equal(mcpSym.verified, undefined, "MCP createSymbol(def_id) clears verified");
    assert.equal(mcpSym.releaseNote, undefined, "MCP createSymbol(def_id) clears releaseNote");

    WaffleSymbolWizard.headless({def_id: "rel-wiz", table: "Pin\tName\tType\n1\tA\tpassive\n2\tB\tpassive\n"}, {project: () => pSec, mutable: () => pSec, touched() {}});
    const mcpWiz = pSec.library.find(d => d.id === "rel-wiz");
    assert.equal(mcpWiz.state, "draft", "symbol-wizard headless demotes released def to draft");
    assert.equal(mcpWiz.verified, undefined, "symbol-wizard headless clears verified");
    assert.equal(mcpWiz.releaseNote, undefined, "symbol-wizard headless clears releaseNote");
    assert.ok(Array.isArray(mcpWiz.footprints) && mcpWiz.footprints.some(f => f.name === "R_0805_ALT"), "symbol-wizard headless preserves footprints");
    assert.deepEqual(mcpWiz.pinMap, {"1": ["1"], "2": ["2"]}, "symbol-wizard headless preserves pinMap");
    assert.equal(mcpWiz.spiceModel?.name, "RMOD", "symbol-wizard headless preserves spiceModel");
    assert.equal(mcpWiz.ibisModel?.component, "COMP", "symbol-wizard headless preserves ibisModel");
    assert.equal(mcpWiz.models?.length, 1, "symbol-wizard headless preserves models");
  }
  console.log("PASS state transitions, release gate, and MCP enforcement");

  // 3. Catalogue search, prepared index, and facet filtering
  {
    const dDraft = makeGoodDef({id: "c-draft", name: "Amp Draft", state: "draft"});
    const dRev = makeGoodDef({id: "c-rev", name: "Amp Review", state: "review"});
    const dRel = makeGoodDef({id: "c-rel", name: "Amp Released", state: "released"});
    const dDep = makeGoodDef({id: "c-dep", name: "Amp Deprecated", state: "deprecated"});
    const dObs = makeGoodDef({id: "c-obs", name: "Amp Obsolete", state: "obsolete"});
    const all = [dDraft, dRev, dRel, dDep, dObs];

    for (const st of S.LIFECYCLE_STATES) {
      const q1 = C.query(all, "state:" + st);
      assert.equal(q1.items.length, 1, "query state:" + st);
      assert.equal(q1.items[0].state, st);
      assert.ok(C.matches(q1.items[0], "lifecycle:" + st));
      const fallback = L.search(all, "state:" + st);
      assert.equal(fallback.length, 1, "fallback search state:" + st);
    }

    // Prepared index query + facets
    const idx = C.prepare(all);
    const pq = C.queryPrepared(all, idx, "state:obsolete");
    assert.deepEqual(pq.items.map(d => d.id), ["c-obs"]);
    const fq = C.query(all, "", {state: {state: new Map([["released", "Released"], ["deprecated", "Deprecated"]])}});
    assert.deepEqual(fq.items.map(d => d.id).sort(), ["c-dep", "c-rel"]);
    assert.equal(fq.counts.state.get("obsolete").n, 1);
    assert.equal(fq.counts.state.get("draft").n, 1);

    // Mutating def.state invalidates catalogue cache immediately
    S.setLifecycle(dDraft, "obsolete");
    assert.equal(C.query(all, "state:obsolete").items.length, 2);
  }
  console.log("PASS catalogue search, prepared index, and lifecycle facets");

  // 4. Obsolete placement blocking (headless sch-author, MCP authoring v2, programmatic API)
  //    AND already-placed obsolete parts remain intact with health/ERC/DRC/BOM warnings
  {
    const p = A.project("ObsoleteBoard", []);
    const sch = p.documents.find(d => d.kind === "schematic");
    const pcb = p.documents.find(d => d.kind === "pcb");
    pcb.outline = [[-20, -20], [20, -20], [20, 20], [-20, 20]];

    const activeDef = makeGoodDef({id: "r-active", name: "Active 10k", state: "released"});
    const depDef = makeGoodDef({id: "r-dep", name: "Deprecated 10k", state: "deprecated"});
    const obsDef = makeGoodDef({id: "r-obs", name: "Obsolete 10k", state: "obsolete"});
    const laterObs = makeGoodDef({id: "r-later-obs", name: "Later Obsolete 10k", state: "released"});
    p.library.push(activeDef, depDef, obsDef, laterObs);

    // Placing active and deprecated succeeds; placing obsolete fails
    const placedActive = WaffleSchAuthor.placePart(p, {def: "r-active", x: 10.16, y: 10.16, designator: "R1"});
    assert.equal(placedActive.ref, "R1");
    const placedDep = WaffleSchAuthor.placePart(p, {def: "r-dep", x: 20.32, y: 10.16, designator: "R2"});
    assert.equal(placedDep.ref, "R2");
    assert.throws(() => WaffleSchAuthor.placePart(p, {def: "r-obs", x: 30.48, y: 10.16}), /obsolete/i);

    // Place laterObs while still released (on both schematic and PCB), then mark it obsolete
    const placedLater = WaffleSchAuthor.placePart(p, {def: "r-later-obs", x: 40.64, y: 10.16, designator: "R3"});
    const pcbPart = {...A.instantiate(p, laterObs, [0, 0]), id: "pcb-r3", ref: "R3", link: placedLater.link, pinNets: {"1": "N1", "2": "N2"}};
    pcb.items.push(pcbPart);
    S.setLifecycle(laterObs, "obsolete");

    // Already-placed part remains valid and intact
    A.validate(JSON.parse(JSON.stringify(p)));
    assert.ok(sch.items.some(i => i.ref === "R3" && i.def === "r-later-obs"));
    assert.ok(pcb.items.some(i => i.ref === "R3" && i.def === "r-later-obs"));

    // Programmatic API (atrium-api.js): blocks adding new obsolete part (direct and via mirrorOf), allows moving existing placed obsolete part
    const mirObs = {...clone(obsDef), id: "r-obs-mirror", mirrorOf: obsDef.id};
    delete mirObs.state;
    p.library.push(mirObs);
    assert.throws(() => WaffleSchAuthor.placePart(p, {def: mirObs.id, x: 50.8, y: 10.16}), /obsolete/i, "sch-author resolves mirrorOf primary def for obsolete blocking");
    assert.throws(() => WaffleAPI.applyOps(p, [{op: "add", doc: sch.id, item: {...A.instantiate(p, obsDef, [50.8, 10.16]), id: "new-obs-1", ref: "R99"}}], sch.id), /obsolete/i);
    assert.throws(() => WaffleAPI.applyOps(p, [{op: "add", doc: pcb.id, item: {...A.instantiate(p, mirObs, [5, 5]), id: "new-obs-mir", ref: "R98"}}], pcb.id), /obsolete/i);
    assert.throws(() => WaffleAPI.applyOps(p, [{op: "update", id: placedActive.id, set: {def: obsDef.id}}], sch.id), /obsolete/i, "atrium-api update blocks switching part def to obsolete");
    assert.throws(() => WaffleAPI.applyOps(p, [{op: "update", id: placedActive.id, set: {def: mirObs.id}}], sch.id), /obsolete/i, "atrium-api update blocks switching part def to mirrorOf obsolete");
    assert.doesNotThrow(() => WaffleAPI.applyOps(p, [{op: "update", id: placedLater.id, set: {value: "12k"}}], sch.id), "atrium-api update allows editing non-def fields on existing obsolete part");
    const apiRel = makeGoodDef({id: "api-rel", state: "released"}); delete apiRel.verified;
    const apiDraft = makeGoodDef({id: "api-draft", state: "draft"}); delete apiDraft.verified;
    assert.throws(() => WaffleAPI.applyOps(p, [{op: "definition", def: apiRel}], sch.id), /released/i, "atrium-api definition rejects state: released");
    assert.throws(() => WaffleAPI.applyOps(p, [{op: "definition", def: {...makeGoodDef({id: "api-ver", state: "draft"}), verified: {by: "bot"}}}], sch.id), /verified/i, "atrium-api definition rejects verified");
    assert.doesNotThrow(() => WaffleAPI.applyOps(p, [{op: "definition", def: apiDraft}], sch.id), "atrium-api definition allows draft without verified");
    assert.doesNotThrow(() => WaffleAPI.applyOps(p, [{op: "move", id: placedLater.id, dx: 2.54, dy: 0}], sch.id), "moving existing placed obsolete part still works");

    // Headless run_command("add_items") and run_command("duplicate"): blocks obsolete part (direct and via mirrorOf)
    assert.throws(() => WaffleCommandsHeadless.run(p, "add_items", {
      document_id: sch.id,
      items: [{id: "hl-obs-1", kind: "part", def: obsDef.id, ref: "R91", value: "10k", x: 50.8, y: 10.16}]
    }), /obsolete/i);
    assert.throws(() => WaffleCommandsHeadless.run(p, "add_items", {
      document_id: pcb.id,
      items: [{id: "hl-obs-mir", kind: "part", def: mirObs.id, ref: "R92", value: "10k", x: 5, y: 5}]
    }), /obsolete/i);
    assert.throws(() => WaffleCommandsHeadless.run(p, "duplicate", {
      document_id: sch.id,
      ids: [placedLater.id]
    }), /obsolete/i, "headless duplicate blocks duplicating placed obsolete part");

    // Quick Search / Insert Palette (WafflePaletteActions.placeLibrary): blocks obsolete defs
    const paletteHost = {
      project: () => p,
      doc: () => sch,
      docById: id => p.documents.find(d => d.id === id),
      currentId: () => sch.id,
      defs: () => new Map(p.library.map(d => [d.id, d])),
      edit: fn => fn(),
      setTool() {},
      select() {},
      canvas: () => ({focus() {}})
    };
    await assert.rejects(
      () => WafflePaletteActions.placeLibrary(obsDef, {context: {host: paletteHost, kind: "schematic", docId: sch.id, point: [25.4, 25.4]}}),
      /obsolete/i
    );
    await assert.rejects(
      () => WafflePaletteActions.placeLibrary(mirObs, {context: {host: {...paletteHost, doc: () => pcb, currentId: () => pcb.id}, kind: "pcb", docId: pcb.id, point: [5, 5]}}),
      /obsolete/i
    );

    // Interop design-drop-service (butter.drop.place-library): blocks obsolete defs (direct and via mirrorOf)
    const registeredDrop = {};
    const prevButter = globalThis.WaffleButter;
    globalThis.WaffleButter = {register: (ns, cmds) => { if (ns === "drop") Object.assign(registeredDrop, cmds); }};
    try {
      delete require.cache[require.resolve(appFile("design-drop-service"))];
      require(appFile("design-drop-service"));
    } finally {
      globalThis.WaffleButter = prevButter;
    }
    assert.throws(() => registeredDrop["place-library"]({documentId: sch.id, definitionId: obsDef.id, x: 10, y: 10}, {project: p}), /obsolete/i);
    assert.throws(() => registeredDrop["place-library"]({documentId: pcb.id, definitionId: mirObs.id, x: 10, y: 10}, {project: p}), /obsolete/i);

    // Component Swap: filters obsolete parts out of libraryCandidates and rejects obsolete targets in planLibrary
    const swapDefs = new Map(p.library.map(d => [d.id, d]));
    const swapCands = WaffleSwap.libraryCandidates(sch, swapDefs, placedActive.id);
    assert.ok(!swapCands.some(c => c.id === obsDef.id || c.id === laterObs.id || c.id === mirObs.id), "obsolete and mirrored defs excluded from swap candidates");
    const swapPlan = WaffleSwap.planLibrary(sch, swapDefs, placedActive.id, obsDef.id);
    assert.equal(swapPlan.ok, false);
    assert.match(swapPlan.message, /obsolete/i);

    // MirrorOf resolution in BOM (PCB source with mirrored bottom-side part referencing an obsolete primary def)
    const mirLater = {...clone(laterObs), id: "r-later-mirror", mirrorOf: laterObs.id};
    delete mirLater.state;
    p.library.push(mirLater);
    pcb.items.push({...A.instantiate(p, mirLater, [8, 0]), id: "pcb-r4-mir", ref: "R4", pinNets: {}});
    assert.throws(() => WaffleCommandsHeadless.run(p, "duplicate", {
      document_id: pcb.id,
      ids: ["pcb-r4-mir"]
    }), /obsolete/i, "headless duplicate blocks duplicating placed mirrorOf obsolete part");
    const pcbBomCol = WaffleBOM.collect(p, {source: "pcb", board: pcb.id});
    const pcbBomRows = WaffleBOM.build(pcbBomCol, {groupBy: []});
    const r4Row = pcbBomRows.find(r => r.refs.includes("R4"));
    assert.ok(r4Row && r4Row.status.includes("obsolete"), "BOM resolves mirrorOf primary def lifecycle state");

    // MCP Authoring v2: find_parts hides obsolete & mirrorOf copies by default, shows state & placeable:false when placeable_only:false; place_part rejects obsolete (direct & via mirrorOf)
    const mcpCtx = {
      project: () => p,
      mutable: () => p,
      touched() {},
      page: (items) => ({items, total: items.length}),
      author: {place_part: args => WaffleSchAuthor.placePart(p, args)}
    };
    const foundDefault = WaffleAuthorV2.headless("find_parts", {sources: ["project"]}, mcpCtx);
    assert.ok(!foundDefault.items.some(x => x.def_id === "r-obs" || x.def_id === "r-later-obs" || x.def_id === "r-obs-mirror" || x.def_id === "r-later-mirror"), "obsolete parts and mirrors excluded from placeable find_parts");
    const foundAll = WaffleAuthorV2.headless("find_parts", {sources: ["project"], placeable_only: false}, mcpCtx);
    assert.ok(!foundAll.items.some(x => x.def_id === "r-obs-mirror" || x.def_id === "r-later-mirror"), "mirrorOf copies skipped in find_parts pool");
    const obsRow = foundAll.items.find(x => x.def_id === "r-obs");
    assert.equal(obsRow.state, "obsolete");
    assert.equal(obsRow.placeable, false);
    assert.throws(() => WaffleAuthorV2.headless("place_part", {def: "r-obs", x: 50.8, y: 10.16}, mcpCtx), /obsolete/i);
    assert.throws(() => WaffleAuthorV2.headless("place_part", {def: "r-later-obs", x: 50.8, y: 10.16}, mcpCtx), /obsolete/i);
    assert.throws(() => WaffleAuthorV2.headless("place_part", {def: "r-obs-mirror", x: 50.8, y: 10.16}, mcpCtx), /obsolete/i, "MCP place_part blocks mirrorOf obsolete def");

    // Health check (validateProject): reports obsolete, obsolete-placed, deprecated, deprecated-placed
    const health = S.validateProject(p);
    assert.ok(health.issues.some(i => i.code === "obsolete" && i.def === "r-obs"));
    assert.ok(health.issues.some(i => i.code === "obsolete-placed" && i.def === "r-later-obs" && /R3/.test(i.message)));
    assert.ok(health.issues.some(i => i.code === "deprecated-placed" && i.def === "r-dep" && /R2/.test(i.message)));

    // ERC reports obsoletePart warning on R3
    const erc = WaffleERC.run(p);
    assert.ok(erc.messages.some(m => m.check === "obsoletePart" && /R3/.test(m.text)), "ERC reports obsoletePart warning");

    // DRC reports obsoletePart warning on PCB R3
    const defsMap = new Map(p.library.map(d => [d.id, d]));
    const drcExtra = WaffleDRCFixes.checks(pcb, defsMap);
    assert.ok(drcExtra.some(v => v.type === "obsoletePart" && /R3/.test(v.title)), "DRC checks report obsoletePart warning");
    const baseDrc = WaffleRules.drc(pcb, defsMap, WaffleRules.create());
    const augDrc = WaffleDRCFixes.augment(baseDrc, pcb, defsMap);
    assert.ok(augDrc.violations.some(v => v.type === "obsoletePart" && /R3/.test(v.title)), "DRC augment includes obsoletePart warning");

    // BOM reports Obsolete on R3 and Deprecated on R2
    const bomCol = WaffleBOM.collect(p, {source: "schematic"});
    const bomRows = WaffleBOM.build(bomCol, {groupBy: []});
    const r3Row = bomRows.find(r => r.refs.includes("R3"));
    const r2Row = bomRows.find(r => r.refs.includes("R2"));
    assert.ok(r3Row.status.includes("obsolete") && /Obsolete/.test(r3Row.values.status), "BOM flags obsolete part");
    assert.ok(r2Row.status.includes("deprecated") && /Deprecated/.test(r2Row.values.status), "BOM flags deprecated part");
  }
  console.log("PASS obsolete placement blocking (sch-author, API, MCP) and placed-part warnings (health, ERC, DRC, BOM)");

  // 5. Group library supports "obsolete" lifecycle state cleanly
  {
    const author = {id: "local-tester", name: "Tester", localOnly: true};
    const group = G.create({id: "lab-g", name: "Lab Group"});
    const p = A.project("Grp", []);
    const def = makeGoodDef({id: "g-part", name: "Group OpAmp", state: "released"});
    p.library.push(def);
    const rev1 = await group.propose(def, {author, note: "Initial release", project: p, state: "released"});
    await group.decide(group.preview(rev1.key), "approved", author);
    const rev2 = await group.propose(def, {parents: [rev1.key], author, note: "Mark obsolete", project: p, state: "obsolete"});
    await group.decide(group.preview(rev2.key), "approved", author);
    const installed = group.library().defs.find(d => d.id === "g-part");
    assert.equal(installed.state, "obsolete");
    assert.equal(S.isPlaceable(installed), false);
    assert.equal(L.validateDef(installed, {footprintWarnings: false}).ok, true);
  }
  console.log("PASS group-library supports obsolete revisions");

  // 6. UI integration: badges, notices, selectors, and obsolete placement blocking
  {
    let hasLinkedom = false;
    if (typeof process?.versions?.node === "string") {
      try { require.resolve("linkedom"); hasLinkedom = true; } catch { /* run with lightweight DOM shim */ }
    }
    if (hasLinkedom) {
      const {setup} = require("../integration/integration.cjs");
      const {document} = await setup();
      const H = WaffleNavHost;
      const p = H.project();
      const obs = makeGoodDef({id: "ui-obs", name: "UI Obsolete Part", state: "obsolete"});
      const dep = makeGoodDef({id: "ui-dep", name: "UI Deprecated Part", state: "deprecated"});
      const drf = makeGoodDef({id: "ui-drf", name: "UI Draft Part", state: "draft"});
      H.edit(() => { p.library.push(obs, dep, drf); });

      assert.equal(H.placeDef(obs, "schematic"), false, "editor placeDef rejects obsolete part");
      assert.equal(WaffleLibraryRows.place(H, obs, "schematic"), false, "WaffleLibraryRows.place rejects obsolete part");
      assert.equal(H.placeDef(dep, "schematic"), true, "deprecated part remains placeable");
      H.act("select");

      const rowObs = WaffleLibraryRows.componentRow({def: obs, facts: L.facts(obs)});
      const badgeObs = rowObs.querySelector(".ui-badge");
      assert.ok(badgeObs, "row renders lifecycle badge");
      assert.equal(badgeObs.textContent.trim(), "Obsolete");
      assert.equal(badgeObs.dataset.tone, "danger");

      const inspHost = document.createElement("div");
      let changedTo = null;
      WaffleLibraryInspector.render(inspHost, {
        def: obs, project: p, facts: L.facts(obs), used: [], validation: L.validateDef(obs),
        currentKind: "schematic",
        onChangeLifecycle: next => { changedTo = next; return true; },
        actions: {place: () => assert.fail("obsolete place should be disabled")}
      });
      const placeBtn = [...inspHost.querySelectorAll("button")].find(b => b.textContent.trim() === "Place");
      assert.equal(placeBtn.disabled, true, "Place button disabled for obsolete part");
      assert.ok(inspHost.querySelector('.ui-notice[data-tone="danger"]'), "Obsolete danger notice shown");
      const lifeSelect = inspHost.querySelector('select[aria-label="Lifecycle state"]');
      assert.ok(lifeSelect && lifeSelect.value === "obsolete", "Lifecycle select rendered in library inspector");
      lifeSelect.value = "deprecated";
      lifeSelect.dispatchEvent(new Event("change"));
      assert.equal(changedTo, "deprecated");

      const sch = p.documents.find(d => d.kind === "schematic");
      const placed = {...A.instantiate(p, obs, [50.8, 50.8]), ref: "R55"};
      H.edit(() => { sch.items.push(placed); });
      const PI = await WaffleLazy.need("WafflePartInspector");
      const sec = document.createElement("div");
      const msgs = [];
      const editMeta = [];
      PI.extend(sec, placed, obs, {
        pcb: false,
        ui: {
          row: (parent, caption, val) => { const d = document.createElement("div"); d.textContent = caption + ":" + val; parent.append(d); return d; },
          disclosure: () => {}
        },
        edit: (fn, label, touched) => { editMeta.push({label, touched}); H.edit(fn, label, touched); },
        info: m => msgs.push(m)
      });
      const piBadge = sec.querySelector('.ui-badge[data-tone="danger"]');
      assert.ok(piBadge && piBadge.textContent.trim() === "Obsolete", "Part Inspector shows Obsolete badge");
      assert.ok(sec.querySelector('.ui-notice[data-tone="danger"]'), "Part Inspector shows Obsolete warning notice");
      const piSelect = sec.querySelector('select[aria-label="Lifecycle state"]');
      assert.ok(piSelect && piSelect.value === "obsolete", "Part Inspector has lifecycle selector");
      piSelect.value = "released";
      piSelect.onchange();
      assert.equal(obs.state, "released", "Part Inspector lifecycle selector updates def.state");
      assert.equal(editMeta.at(-1).label, "Change lifecycle state", "Part Inspector passes lifecycle edit label");
      assert.deepEqual(editMeta.at(-1).touched, [{library: [obs]}], "Part Inspector names the definition it changes for undo & save");
      assert.ok(msgs.some(m => /Released/.test(m)));
      // Verify Undo reverts lifecycle state change via WaffleUndoStore!
      H.act("undo");
      assert.equal(H.project().library.find(d => d.id === obs.id).state, "obsolete", "Undo reverts Part Inspector lifecycle state change");
      H.act("redo");
      assert.equal(H.project().library.find(d => d.id === obs.id).state, "released", "Redo re-applies Part Inspector lifecycle state change");
    } else {
      // Minimal DOM shim so UI modules (kit, library-ui, part-inspector) verify cleanly with zero npm dependencies.
      class MiniEl {
        constructor(tag) {
          this.tagName = String(tag).toUpperCase();
          this.nodeType = 1;
          this.children = [];
          this.attributes = new Map();
          this.dataset = {};
          this.style = {setProperty() {}};
          this.listeners = new Map();
          this._className = "";
          this.classList = {
            add: (...cs) => { const s = new Set(this._className.split(/\s+/).filter(Boolean)); for (const c of cs) if (c) s.add(c); this._className = [...s].join(" "); },
            remove: (...cs) => { const s = new Set(this._className.split(/\s+/).filter(Boolean)); for (const c of cs) s.delete(c); this._className = [...s].join(" "); },
            contains: c => this._className.split(/\s+/).includes(c)
          };
          this._text = "";
          this.value = "";
          this.disabled = false;
          this.title = "";
          this.options = [];
        }
        get textContent() { return this._text + this.children.map(c => c.textContent || "").join(""); }
        set textContent(v) { this._text = String(v ?? ""); this.children = []; }
        get className() { return this._className; }
        set className(v) { this._className = String(v || ""); }
        get childElementCount() { return this.children.length; }
        get firstElementChild() { return this.children[0] || null; }
        get lastChild() { return this.children[this.children.length - 1] || null; }
        append(...nodes) { for (const n of nodes) if (n != null && n !== false) { if (typeof n === "string") this._text += n; else { n.parentNode = this; this.children.push(n); } } }
        replaceChildren(...nodes) { this.children = []; this._text = ""; this.append(...nodes); }
        add(opt) { this.options.push(opt); this.children.push(opt); }
        setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === "class") this.className = String(v); }
        getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
        hasAttribute(k) { return this.attributes.has(k); }
        removeAttribute(k) { this.attributes.delete(k); }
        closest() { return null; }
        matches() { return false; }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
        dispatchEvent(ev) { for (const fn of this.listeners.get(ev.type) || []) fn(ev); if (typeof this["on" + ev.type] === "function") this["on" + ev.type](ev); }
        findAll(pred, out = []) {
          for (const c of this.children) { if (pred(c)) out.push(c); if (c.findAll) c.findAll(pred, out); }
          return out;
        }
        querySelectorAll(sel) {
          return this.findAll(el => {
            if (sel === "button") return el.tagName === "BUTTON";
            if (sel === ".ui-badge") return el.classList.contains("ui-badge");
            if (sel === ".ui-notice") return el.classList.contains("ui-notice");
            if (sel === "select") return el.tagName === "SELECT";
            if (sel === ".lib-inspector-body, .lib-single-preview") return el.classList.contains("lib-inspector-body") || el.classList.contains("lib-single-preview");
            return false;
          });
        }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      }
      const prevDoc = globalThis.document, prevOpt = globalThis.Option, prevRaf = globalThis.requestAnimationFrame, prevCaf = globalThis.cancelAnimationFrame;
      globalThis.requestAnimationFrame = () => 1;
      globalThis.cancelAnimationFrame = () => {};
      globalThis.Option = function Option(text, value) { const o = new MiniEl("option"); o.textContent = text; o.value = value; return o; };
      globalThis.document = {
        createElement: tag => new MiniEl(tag),
        createElementNS: (_ns, tag) => new MiniEl(tag),
        createDocumentFragment: () => new MiniEl("fragment"),
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getElementById() { return null; },
        body: new MiniEl("body")
      };
      try {
        require(appFile("nav-common"));
        require(appFile("dialog"));
        require(appFile("kit"));
        require(appFile("library-ui"));
        require(appFile("part-inspector"));
        const p = A.project("ShimUI", []);
        const obs = makeGoodDef({id: "ui-obs", name: "UI Obsolete Part", state: "obsolete"});
        const dep = makeGoodDef({id: "ui-dep", name: "UI Deprecated Part", state: "deprecated"});
        p.library.push(obs, dep);

        const infos = [];
        let placedDef = null;
        const fakeCtx = {placeDef: d => { placedDef = d; return true; }, info: m => infos.push(m)};
        assert.equal(WaffleLibraryRows.place(fakeCtx, obs, "schematic"), false, "WaffleLibraryRows.place blocks obsolete");
        assert.equal(placedDef, null);
        assert.ok(infos.some(m => /obsolete/i.test(m)), "obsolete placement notice emitted");
        assert.equal(WaffleLibraryRows.place(fakeCtx, dep, "schematic"), true, "deprecated part still placeable");
        assert.equal(placedDef, dep);

        // Drag-to-place: normal click (<4px) is silent; dragging (>=4px) blocks obsolete with toast and cleans up listeners
        const dragInfos = [];
        const winListeners = new Map();
        const prevAdd = globalThis.addEventListener, prevRem = globalThis.removeEventListener;
        globalThis.addEventListener = (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); };
        globalThis.removeEventListener = (type, fn) => { winListeners.get(type)?.delete(fn); };
        try {
          // 1) Normal click (pointerdown + pointerup without dragging >= 4px): zero error toasts
          WaffleLibraryRows.startDragPlace({button: 0, pointerType: "mouse", pointerId: 1, clientX: 10, clientY: 10}, {def: obs, info: m => dragInfos.push(m)});
          assert.equal(dragInfos.length, 0, "pointerdown on obsolete row must not fire error toast");
          for (const fn of [...(winListeners.get("pointerup") || [])]) fn({pointerId: 1, clientX: 10, clientY: 10});
          assert.equal(dragInfos.length, 0, "normal click on obsolete row stays silent");
          // 2) Dragging past 4px threshold: fires obsolete toast and detaches listeners
          WaffleLibraryRows.startDragPlace({button: 0, pointerType: "mouse", pointerId: 2, clientX: 10, clientY: 10}, {def: obs, info: m => dragInfos.push(m)});
          for (const fn of [...(winListeners.get("pointermove") || [])]) fn({pointerId: 2, clientX: 20, clientY: 10});
          assert.ok(dragInfos.some(m => /obsolete/i.test(m)), "dragging obsolete row fires obsolete toast");
          assert.equal(winListeners.get("pointermove")?.size || 0, 0, "listeners cleaned up after blocked drag");
        } finally {
          globalThis.addEventListener = prevAdd;
          globalThis.removeEventListener = prevRem;
        }

        // Component row displays lifecycle ui-badge with semantic tone
        const rowObs = WaffleLibraryRows.componentRow({def: obs, facts: L.facts(obs)});
        const badgeObs = rowObs.querySelector(".ui-badge");
        assert.ok(badgeObs && badgeObs.textContent === "Obsolete" && badgeObs.dataset.tone === "danger");

        // Library Inspector disables Place, renders danger notice and lifecycle select
        const inspHost = document.createElement("div");
        let changedTo = null;
        WaffleLibraryInspector.render(inspHost, {
          def: obs, project: p, facts: L.facts(obs), used: [], validation: L.validateDef(obs),
          currentKind: "schematic",
          onChangeLifecycle: next => { changedTo = next; return true; },
          actions: {place: () => assert.fail("obsolete place should be disabled")}
        });
        const placeBtn = inspHost.querySelectorAll("button").find(b => b.textContent.trim() === "Place");
        assert.equal(placeBtn.disabled, true, "Place button disabled for obsolete part");
        const notice = inspHost.querySelector(".ui-notice");
        assert.ok(notice && notice.dataset.tone === "danger" && /Obsolete/i.test(notice.textContent));
        const lifeSelect = inspHost.querySelectorAll("select").find(s => s.getAttribute("aria-label") === "Lifecycle state");
        assert.ok(lifeSelect && lifeSelect.value === "obsolete");
        lifeSelect.value = "deprecated";
        lifeSelect.dispatchEvent({type: "change"});
        assert.equal(changedTo, "deprecated");

        // Part Inspector shows Obsolete badge, lifecycle selector, and danger notice on placed obsolete part
        const sch = p.documents.find(d => d.kind === "schematic");
        const placed = {...A.instantiate(p, obs, [50.8, 50.8]), ref: "R55"};
        sch.items.push(placed);
        const sec = document.createElement("div");
        const piMsgs = [];
        const shimEdits = [];
        let seenProjectInCanTransition = null;
        const origCanTransition = S.canTransition;
        WaffleLibraryStore = {...S, canTransition: (d, next, opts) => { seenProjectInCanTransition = opts?.project ?? null; return origCanTransition(d, next, opts); }};
        try {
          WafflePartInspector.extend(sec, placed, obs, {
            pcb: false,
            project: () => p,
            ui: {
              row: (parent, caption, val) => { const d = document.createElement("div"); d.textContent = caption + ":" + val; parent.append(d); return d; },
              disclosure: () => {}
            },
            edit: (fn, label, touched) => { shimEdits.push({label, touched}); fn(); },
            info: m => piMsgs.push(m)
          });
          const piBadge = sec.querySelectorAll(".ui-badge").find(b => b.dataset.tone === "danger");
          assert.ok(piBadge && piBadge.textContent === "Obsolete", "Part Inspector shows Obsolete badge");
          const piNotice = sec.querySelector(".ui-notice");
          assert.ok(piNotice && piNotice.dataset.tone === "danger" && /Obsolete/i.test(piNotice.textContent), "Part Inspector shows danger notice");
          const piSelect = sec.querySelectorAll("select").find(s => s.getAttribute("aria-label") === "Lifecycle state");
          assert.ok(piSelect && piSelect.value === "obsolete", "Part Inspector has lifecycle selector");
          piSelect.value = "released";
          piSelect.onchange();
          assert.equal(obs.state, "released", "Part Inspector lifecycle selector updates def.state");
          assert.equal(seenProjectInCanTransition, p, "Part Inspector passes {project} to canTransition");
          assert.equal(shimEdits.at(-1).label, "Change lifecycle state");
          assert.deepEqual(shimEdits.at(-1).touched, [{library: [obs]}], "Part Inspector names the definition it changes");
          assert.ok(piMsgs.some(m => /Released/.test(m)));
        } finally {
          WaffleLibraryStore = S;
        }
        // Part Inspector: resolves mirrorOf primary def so badge & edits target the primary definition
        const mirObsUi = {...clone(obs), id: "ui-obs-mir", mirrorOf: obs.id};
        delete mirObsUi.state;
        obs.state = "obsolete";
        p.library.push(mirObsUi);
        const mirSec = document.createElement("div");
        const mirPlaced = {...A.instantiate(p, mirObsUi, [10, 10]), ref: "R56"};
        WafflePartInspector.extend(mirSec, mirPlaced, mirObsUi, {
          pcb: false,
          project: () => p,
          ui: {
            row: (parent, caption, val) => { const d = document.createElement("div"); d.textContent = caption + ":" + val; parent.append(d); return d; },
            disclosure: () => {}
          },
          edit: fn => fn(),
          info: () => {}
        });
        assert.ok(mirSec.querySelectorAll(".ui-badge").some(b => b.dataset.tone === "danger" && b.textContent === "Obsolete"), "Part Inspector resolves mirrorOf obsolete badge");
        const mirSelect = mirSec.querySelectorAll("select").find(s => s.getAttribute("aria-label") === "Lifecycle state");
        mirSelect.value = "deprecated";
        mirSelect.onchange();
        assert.equal(obs.state, "deprecated", "Part Inspector lifecycle edit updates primary def, not mirror");
      } finally {
        globalThis.document = prevDoc;
        globalThis.Option = prevOpt;
        globalThis.requestAnimationFrame = prevRaf;
        globalThis.cancelAnimationFrame = prevCaf;
      }
    }
  }
  console.log("PASS UI integration: badges, notices, selectors, and obsolete placement blocking");
  console.log("SHIM-OK lifecycle-states");
}

globalThis.__testDone = run().then(() => { if (typeof process?.versions?.node === "string") process.exit(0); }).catch(e => { console.error(e); process.exitCode = 1; });
