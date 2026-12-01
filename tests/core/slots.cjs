"use strict";
// Kernel slot catalogue, registry, broker, headless allowlist, and binding budgets.
// Runs under both Node and JavaScriptCore (scripts/test-jsc.sh slots).
const assert = require("node:assert/strict");

const backing = new Map();
const localStorageMock = {
  getItem: k => backing.has(k) ? backing.get(k) : null,
  setItem: (k, v) => { backing.set(k, String(v)); },
  removeItem: k => { backing.delete(k); },
};
Object.defineProperty(globalThis, "localStorage", {value: localStorageMock, configurable: true, writable: true});

const C = require("../../app/kernel/slots/slot-catalogue.js");
const S = require("../../app/kernel/slots/slot-registry.js");

// 1. Catalogue validation: 6 shapes, headless rules, draw locked proposed, no new permission kinds.
assert.deepEqual([...C.SHAPES], ["declaration", "view", "stream", "job", "gesture", "draw"]);
assert.deepEqual([...C.HEADLESS_SHAPES], ["declaration", "job"]);
for (const entry of C.list()) {
  assert.equal(entry.headless, entry.shape === "declaration" || entry.shape === "job", entry.id + " headless rule");
  if (entry.shape === "draw") assert.equal(entry.status, "proposed", "draw slots stay proposed");
}

assert.throws(() => C.validateEntry({
  id: "bad.headless", shape: "view", cardinality: "single", headless: true, permissions: [], budgets: {timeoutMs: 500, maxPayloadBytes: 1024},
}), /invalid headless/);
assert.throws(() => C.validateEntry({
  id: "bad.draw", shape: "draw", cardinality: "single", status: "stable", headless: false, permissions: [], budgets: {frameBudgetMs: 16, maxPayloadBytes: 1024},
}), /proposed/);
assert.throws(() => C.validateEntry({
  id: "bad.perm", shape: "job", cardinality: "single", headless: true, permissions: ["consent:custom-prompt"], budgets: {timeoutMs: 500, maxPayloadBytes: 1024},
}), /unknown permission/);

// 2. Protocol & standard-package enforcement on register.
S.reset();
assert.throws(() => S.register({
  id: "bad.proto", slot: "autorouter.solve", packageId: "vendor.router", standard: false, impl: {},
}), /run\(input, ctx\)/);
assert.throws(() => S.register({
  id: "bad.std", slot: "autorouter.solve", packageId: "vendor.router", standard: true, impl: {run: () => ({})},
}), /Standard flag reserved/);
assert.throws(() => S.register({
  id: "bad.perm", slot: "autorouter.solve", packageId: "vendor.router", standard: false, permissions: ["read:project"], impl: {run: () => ({})},
}), /lacks required permission/);
assert.throws(() => S.register({
  id: "bad.draw", slot: "canvas.renderer", packageId: "vendor.gl", standard: false, permissions: ["read:project", "ui:decorations"], impl: {paint: () => {}},
}), /proposed/);

// 3. Register standard + third-party job providers, select, persist, recover, safe mode.
S.register({
  id: "waffle.autorouter.v1",
  slot: "autorouter.solve",
  packageId: "waffle.autorouter.v1",
  name: "Standard Autorouter",
  standard: true,
  impl: {
    run: input => ({engine: "standard", tracks: input.nets?.length || 0}),
  },
});
S.register({
  id: "acme.autorouter",
  slot: "autorouter.solve",
  packageId: "acme.router",
  name: "Acme Router",
  standard: false,
  impl: {
    run: input => ({engine: "acme", tracks: (input.nets?.length || 0) * 2}),
  },
});

assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v1", "standard provider active by default");
assert.equal(S.select("autorouter.solve", "acme.autorouter").id, "acme.autorouter");
assert.equal(JSON.parse(backing.get(S.SELECTION_KEY))["autorouter.solve"], "acme.autorouter");

// Safe mode forces standard provider without clearing saved choice; recover resets choice and logs history.
S.setSafeMode(true);
assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v1");
S.setSafeMode(false);
assert.equal(S.active("autorouter.solve").id, "acme.autorouter");
S.recover("autorouter.solve", "test-reset");
assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v1");
assert.equal(backing.get(S.SELECTION_KEY), undefined);
assert.equal(S.history().at(-1).from, "acme.autorouter");
assert.equal(S.history().at(-1).reason, "test-reset");

// 4. Declaration read (multi), Stream open/cancel/emission limit, View, Gesture, Draw.
S.register({
  id: "std.fab", slot: "fab.preset", packageId: "waffle.fab-presets", standard: true,
  impl: {vendor: "JLCPCB", count: 1},
});
S.register({
  id: "ext.fab", slot: "fab.preset", packageId: "acme.fab", standard: false,
  impl: () => ({vendor: "PCBWay", count: 2}),
});
const fabs = S.read("fab.preset");
assert.equal(fabs.length, 2);
assert.deepEqual(fabs.map(f => f.data.vendor), ["JLCPCB", "PCBWay"]);

const regPalette = S.register({
  id: "std.palette", slot: "palette.search", packageId: "waffle.palette", standard: true,
  impl: {
    open(input, emit) {
      for (let i = 0; i < (input.emitCount || 2); i++) emit({label: "Item " + i});
      return {done: true};
    },
  },
});

let gState = null;
S.register({
  id: "std.route", slot: "pcb.route", packageId: "waffle.pcb-routing", standard: true,
  impl: {
    start(s) { gState = {points: [s.start]}; },
    move(pt) { gState.points.push(pt); return gState.points.length; },
    commit() { return gState; },
    cancel() { gState = null; },
  },
});
const g = S.beginGesture("pcb.route", {start: [0, 0]});
assert.equal(g.move([10, 0]), 2);
assert.deepEqual(g.commit().result.points, [[0, 0], [10, 0]]);

assert.throws(() => S.paint("canvas.renderer", {}), /proposed/);
S.register({
  id: "std.draw", slot: "canvas.renderer", packageId: "waffle.canvas-2d", standard: true, allowProposed: true,
  impl: {paint: () => ({drawn: 1})},
});
assert.equal(S.paint("canvas.renderer", {}, {allowProposed: true}).result.drawn, 1);

S.register({
  id: "std.widget", slot: "notebook.widget", packageId: "waffle.widgets", standard: true,
  impl: {
    render: input => ({title: input.title, rows: []}),
    onEvent: (ev, state) => ({...state, clicks: (state.clicks || 0) + 1}),
  },
});

// 5. Binding payload/timeout/emission budgets (no exemptions for standard) + fallbackToStandard + headless allowlist.
async function runAsyncChecks() {
  // Standard provider cannot bypass payload limit either.
  await assert.rejects(
    () => S.run("autorouter.solve", {nets: ["a"]}, {providerId: "waffle.autorouter.v1", budgets: {maxPayloadBytes: 4}}),
    err => err.code === "slot_budget_payload"
  );

  // Faulting non-standard provider triggers automatic fallbackToStandard recovery.
  S.register({
    id: "buggy.router", slot: "autorouter.solve", packageId: "buggy.pkg", standard: false,
    impl: {
      run: () => new Promise(resolve => setTimeout(() => resolve({late: true}), 80)),
    },
  });
  S.select("autorouter.solve", "buggy.router");
  const recovered = await S.run("autorouter.solve", {nets: ["n1"]}, {budgets: {timeoutMs: 15}, fallbackToStandard: true});
  assert.equal(recovered.standard, true);
  assert.equal(recovered.recoveredFrom, "buggy.router");
  assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v1");

  // Stream maxEmissions enforcement.
  const got = [];
  const s1 = S.open("palette.search", {emitCount: 2}, row => got.push(row));
  await s1.done;
  assert.equal(got.length, 2);
  const s2 = S.open("palette.search", {emitCount: 5}, () => {}, {budgets: {maxEmissions: 2}});
  await assert.rejects(() => s2.done, err => err.code === "slot_budget_emissions");

  // View render & event.
  const rendered = await S.render("notebook.widget", {title: "Clock"});
  assert.equal(rendered.view.title, "Clock");
  const nextState = await S.dispatchViewEvent("notebook.widget", {type: "activate"}, {clicks: 1});
  assert.equal(nextState.clicks, 2);

  // Stability: 1 package stays experimental, 2 independent packages promote to stable.
  assert.equal(S.status("autorouter.solve"), "experimental");
  const acmeRes = await S.run("autorouter.solve", {nets: ["n1", "n2"]}, {providerId: "acme.autorouter"});
  assert.equal(acmeRes.result.engine, "acme");
  assert.equal(S.status("autorouter.solve"), "stable", "two independent packages promoted slot to stable");

  // Headless policy: declaration & job allowed for allowlisted packages; view/stream/gesture/draw refused.
  S.configureHeadless({enabled: true, allowlist: ["standard"]});
  assert.equal((await S.run("autorouter.solve", {nets: ["x"]})).result.engine, "standard");
  await assert.rejects(
    () => S.run("autorouter.solve", {nets: ["x"]}, {providerId: "acme.router".replace("router", "autorouter")}),
    err => err.code === "slot_not_allowlisted"
  );
  // Multi-declaration read in headless mode returns only allowlisted providers.
  const headlessFabs = S.read("fab.preset");
  assert.deepEqual(headlessFabs.map(f => f.packageId), ["waffle.fab-presets"]);
  S.configureHeadless({enabled: true, allowlist: ["standard", "acme.router"]});
  assert.equal((await S.run("autorouter.solve", {nets: ["x"]}, {providerId: "acme.autorouter"})).result.engine, "acme");
  assert.throws(() => S.open("palette.search", {}, () => {}), err => err.code === "slot_not_headless");
  await assert.rejects(() => S.render("notebook.widget", {title: "X"}), err => err.code === "slot_not_headless");
  assert.throws(() => S.beginGesture("pcb.route", {start: [0, 0]}), err => err.code === "slot_not_headless");
  assert.throws(() => S.paint("canvas.renderer", {}, {allowProposed: true}), err => err.code === "slot_not_headless");
  S.configureHeadless({enabled: false});
  regPalette.dispose();

  // 6. Extension manifest contributes.slots validation via WaffleExtensions.
  require("../../app/kernel/model/model.js");
  require("../../app/kernel/runtime/atrium-api.js");
  require("../../app/shell/extension-host/extensions.js");
  const E = globalThis.WaffleExtensions;
  assert.equal(E.validateManifest({
    id: "pub.slot-router",
    name: "Slot Router",
    version: "1.0.0",
    apiVersion: 1,
    main: "main.js",
    permissions: ["read:project", "propose:edits", "ui:command"],
    contributes: {
      commands: [{command: "acme.route", title: "Route"}],
      slots: [{slot: "autorouter.solve", command: "acme.route"}],
    },
  }).id, "pub.slot-router");

  assert.throws(() => E.validateManifest({
    id: "pub.bad-slot", name: "Bad", version: "1.0.0", apiVersion: 1, main: "main.js",
    permissions: ["read:project", "ui:decorations", "ui:command"],
    contributes: {commands: [{command: "a.b", title: "A"}], slots: [{slot: "canvas.renderer", command: "a.b"}]},
  }), /proposed/);

  assert.throws(() => E.validateManifest({
    id: "pub.missing-perm", name: "Bad", version: "1.0.0", apiVersion: 1, main: "main.js",
    permissions: ["read:project", "ui:command"],
    contributes: {commands: [{command: "a.b", title: "A"}], slots: [{slot: "autorouter.solve", command: "a.b"}]},
  }), /requires permission propose:edits/);

  assert.throws(() => E.validateManifest({
    id: "pub.unknown-slot", name: "Bad", version: "1.0.0", apiVersion: 1, main: "main.js",
    permissions: [],
    contributes: {slots: [{slot: "no.such.slot", data: {}}]},
  }), /unknown slot/);

  // 7. fab.preset conversion: JLCPCB standard + independent third-party provider via WaffleSlots.
  S.reset();
  require("../../app/packages/fab-outputs/fab-presets.js");
  require("../../app/packages/fab-outputs/presets/jlcpcb.js");
  const FP = globalThis.WaffleFabPresets;
  assert.ok(FP.list().some(p => p.vendor === "JLCPCB"), "JLCPCB registers into fab.preset");
  assert.equal(S.status("fab.preset"), "experimental", "one standard package stays experimental");

  const thirdPartyFab = S.register({
    id: "acme.oshpark.presets",
    slot: "fab.preset",
    packageId: "acme.oshpark",
    name: "OSH Park",
    standard: false,
    impl: {
      format: "atrium-fab-preset",
      version: 1,
      vendor: "OSH Park",
      dataVersion: "2026-11",
      retrieved: "2026-11-29",
      notice: "Test notice",
      sources: {},
      common: {
        limits: {minTrace: 0.127, minSpace: 0.127, minViaDrill: 0.254},
        board: {minThickness: 0.8},
        capabilities: {},
      },
      outputs: {},
      presets: [{id: "osh-2l", name: "OSH Park 2-Layer", layers: 2, limits: {}, board: {}}],
    },
  });
  assert.ok(FP.vendors().includes("OSH Park"));
  assert.equal(FP.get("osh-2l")?.vendor, "OSH Park");
  assert.equal(FP.limits("osh-2l")?.minTrace, 0.127);
  assert.equal(S.status("fab.preset"), "stable", "two independent packages promote fab.preset to stable");

  // Headless allowlist controls visibility of non-standard fab presets.
  S.configureHeadless({enabled: true, allowlist: ["standard"]});
  assert.equal(FP.get("osh-2l"), null, "unlisted third-party fab preset hidden headless");
  assert.ok(FP.list().every(p => p.vendor === "JLCPCB"));
  S.configureHeadless({enabled: true, allowlist: ["standard", "acme.oshpark"]});
  assert.equal(FP.get("osh-2l")?.vendor, "OSH Park", "allowlisted fab preset visible headless");
  S.configureHeadless({enabled: false});

  thirdPartyFab.dispose();
  assert.equal(FP.get("osh-2l"), null, "disposing provider removes preset");

  // 8. autorouter.solve conversion: Engine v1 + Engine v2 real PCB routing via WaffleSlots.runSync.
  S.reset();
  require("../../app/packages/library/parts.js");
  require("../../app/packages/connectivity/connectivity.js");
  require("../../app/packages/drc/rules.js");
  require("../../app/packages/pcb-routing/router.js");
  require("../../app/packages/pcb-routing/length-tuning.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  require("../../app/packages/pcb-autorouter/autorouter.js");
  require("../../app/packages/pcb-autorouter/autorouter-v2.js");

  const A = globalThis.Waffle;
  const routeProviders = S.providers("autorouter.solve").map(p => p.id);
  assert.ok(routeProviders.includes("waffle.autorouter.v1") && routeProviders.includes("waffle.autorouter.v2"), "both autorouter engines register");
  assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v1");

  const def = {
    id: "def-pad1",
    name: "TP",
    prefix: "J",
    footprint: {name: "TP1", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0.5, layer: "Multi", shape: "round"}]},
  };
  const project = A.project("AutorouteSlotTest");
  const doc = A.sheet("pcb", "Board");
  doc.outline = [[0, 0], [20, 0], [20, 10], [0, 10]];
  doc.items.push(
    {id: A.id(), kind: "part", ref: "J1", def: def.id, x: 4, y: 5, angle: 0, layer: "Top", pinNets: {1: "SIG"}},
    {id: A.id(), kind: "part", ref: "J2", def: def.id, x: 16, y: 5, angle: 0, layer: "Top", pinNets: {1: "SIG"}}
  );
  project.documents = [doc];
  project.library = [def];
  const defs = new Map([[def.id, def]]);

  const r1 = S.runSync("autorouter.solve", {}, {context: {doc, defs, project}});
  assert.equal(r1.providerId, "waffle.autorouter.v1");
  assert.equal(r1.result.report.routed, 1);
  assert.equal(S.status("autorouter.solve"), "experimental");

  S.select("autorouter.solve", "waffle.autorouter.v2");
  assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v2");
  const r2 = S.runSync("autorouter.solve", {}, {context: {doc, defs, project}});
  assert.equal(r2.providerId, "waffle.autorouter.v2");
  assert.equal(r2.result.report.routed, 1);
  assert.equal(S.status("autorouter.solve"), "stable", "v1 + v2 independent packages promote autorouter.solve to stable");

  S.recover("autorouter.solve", "test-reset");
  assert.equal(S.active("autorouter.solve").id, "waffle.autorouter.v1");

  // 9. calculators.compute conversion: standard calculator + replacement provider.
  S.reset();
  require("../../app/shared/engineering-constants/preferred-values.js");
  require("../../app/shared/engineering-constants/electrical-material.js");
  require("../../app/packages/calculators/calculators.js");
  const stdCalc = S.runSync("calculators.compute", {calculator: "ohm", inputs: {v: 5, i: 0.01}});
  assert.equal(stdCalc.providerId, "waffle.calculators");
  assert.ok(Math.abs(stdCalc.result.values.r - 500) < 1e-6);
  assert.equal(S.status("calculators.compute"), "experimental");

  const altCalc = S.register({
    id: "acme.calc", slot: "calculators.compute", packageId: "acme.calculators", name: "Acme Calc", standard: false,
    impl: {run: input => ({ok: true, calculator: input.calculator, custom: true, values: {r: 42}})},
  });
  S.select("calculators.compute", "acme.calc");
  const customCalc = WaffleCalc.headless({calculator: "ohm", inputs: {v: 5, i: 0.01}});
  assert.equal(customCalc.custom, true);
  assert.equal(customCalc.values.r, 42);
  assert.equal(S.status("calculators.compute"), "stable");
  S.recover("calculators.compute", "reset");
  assert.equal(S.active("calculators.compute").id, "waffle.calculators");
  altCalc.dispose();

  // 10. erc.check conversion: standard ERC + replacement checker.
  S.reset();
  require("../../app/kernel/model/net-ties.js");
  require("../../app/shell/problems-diagnostics/messages.js");
  require("../../app/kernel/model/hierarchy.js");
  require("../../app/packages/erc/erc.js");
  const ercProj = A.project("ERCSlotTest");
  const stdErc = S.runSync("erc.check", {}, {context: {project: ercProj}});
  assert.equal(stdErc.providerId, "waffle.erc");
  assert.equal(typeof stdErc.result.passed, "boolean");
  assert.equal(S.status("erc.check"), "experimental");

  const altErc = S.register({
    id: "acme.erc", slot: "erc.check", packageId: "acme.erc", name: "Acme ERC", standard: false,
    impl: {run: () => ({passed: true, summary: "Acme 0 errors", counts: {Fatal: 0, Error: 0, Warning: 0, Info: 0}, sheets: 1, messages: []})},
  });
  S.select("erc.check", "acme.erc");
  const customErc = S.runSync("erc.check", {}, {context: {project: ercProj}});
  assert.equal(customErc.result.summary, "Acme 0 errors");
  assert.equal(S.status("erc.check"), "stable");
  S.recover("erc.check", "reset");
  assert.equal(S.active("erc.check").id, "waffle.erc");
  altErc.dispose();

  // 11. drc.check conversion: standard DRC + replacement checker.
  S.reset();
  require("../../app/packages/drc/drc.js");
  const drcDoc = {kind: "pcb", name: "Board", items: [{id: "t1", kind: "track", net: "A", layer: "Top", width: 0.05, points: [[0, 0], [5, 0]]}], notes: []};
  const drcRules = globalThis.WaffleRules.create();
  const stdDrc = S.runSync("drc.check", {limit: 50}, {context: {doc: drcDoc, defs: new Map(), rules: drcRules, connections: null, project: ercProj}});
  assert.equal(stdDrc.providerId, "waffle.drc");
  assert.ok(stdDrc.result.total >= 1, "standard DRC finds thin track");
  assert.equal(S.status("drc.check"), "experimental");

  const altDrc = S.register({
    id: "acme.drc", slot: "drc.check", packageId: "acme.drc", name: "Acme DRC", standard: false,
    impl: {run: () => ({total: 0, violations: [], rules: [], notes: ["acme"]})},
  });
  S.select("drc.check", "acme.drc");
  const customDrc = S.runSync("drc.check", {limit: 50}, {context: {doc: drcDoc, defs: new Map(), rules: drcRules, connections: null, project: ercProj}});
  assert.deepEqual(customDrc.result.notes, ["acme"]);
  assert.equal(S.status("drc.check"), "stable");
  S.recover("drc.check", "reset");
  assert.equal(S.active("drc.check").id, "waffle.drc");
  altDrc.dispose();

  // 12. bom.generate conversion: standard BOM generator + replacement provider.
  S.reset();
  require("../../app/shared/encoding-crypto/zip.js");
  require("../../app/packages/bom/bom.js");
  const bomProj = A.project("BOMSlotTest", WaffleParts.catalogue);
  const stdBom = S.runSync("bom.generate", {settings: {}} , {context: {project: bomProj, collected: globalThis.WaffleBOM.collect(bomProj)}});
  assert.equal(stdBom.providerId, "waffle.bom");
  assert.ok(Array.isArray(stdBom.result.rows));
  assert.equal(S.status("bom.generate"), "experimental");

  const altBom = S.register({
    id: "acme.bom", slot: "bom.generate", packageId: "acme.bom", name: "Acme BOM", standard: false,
    impl: {run: () => ({source: "schematic", lineCount: 1, totalParts: 0, excluded: 0, columns: [], rows: [{values: {designator: "X1"}}]})},
  });
  S.select("bom.generate", "acme.bom");
  const customBom = S.runSync("bom.generate", {settings: {}}, {context: {project: bomProj, collected: null}});
  assert.equal(customBom.result.rows[0].values.designator, "X1");
  assert.equal(S.status("bom.generate"), "stable");
  S.recover("bom.generate", "reset");
  assert.equal(S.active("bom.generate").id, "waffle.bom");
  altBom.dispose();

  // 13. Analysis slots: analysis.pdn, analysis.thermal, analysis.stress, analysis.impedance.
  S.reset();
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/rigid-flex.js");
  require("../../app/packages/pcb-pours/pcb-pours.js");
  require("../../app/kernel/geometry/board-shape-core.js");
  require("../../app/packages/pcb-editing/board-shape.js");
  require("../../app/packages/editor-tools/variants.js");
  require("../../app/packages/pdn/pdn.js");
  require("../../app/packages/thermal/thermal.js");
  require("../../app/packages/stress/stress.js");
  require("../../app/packages/impedance/impedance.js");
  require("../../app/packages/impedance/impedance-plan.js");

  const analysisProj = A.project("AnalysisSlots", WaffleParts.catalogue);
  const analysisBoard = analysisProj.documents.find(d => d.kind === "pcb");
  analysisBoard.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const analysisDefs = new Map(analysisProj.library.map(d => [d.id, d]));
  const envBase = {project: () => analysisProj, board: () => analysisBoard, defsOf: () => analysisDefs, page: x => ({items: x})};

  for (const [slotId, stdId, altId, altPkg, input, expectCheck] of [
    ["analysis.pdn", "waffle.pdn", "acme.pdn", "acme.pdn", {net: "VCC"}, r => assert.equal(typeof r.model, "string")],
    ["analysis.thermal", "waffle.thermal", "acme.thermal", "acme.thermal", {}, r => assert.equal(typeof r.document_id, "string")],
    ["analysis.stress", "waffle.stress", "acme.stress", "acme.stress", {}, r => assert.ok(Array.isArray(r.items))],
    ["analysis.impedance", "waffle.impedance", "acme.impedance", "acme.impedance", {spec: {target: 50, layers: ["Top"]}}, r => assert.equal(typeof r.read_only, "boolean")],
  ]) {
    assert.equal(S.active(slotId).id, stdId);
    const stdRes = S.runSync(slotId, input, {context: {env: envBase}});
    assert.equal(stdRes.providerId, stdId);
    expectCheck(stdRes.result);
    assert.equal(S.status(slotId), "experimental");

    const altHandle = S.register({
      id: altId, slot: slotId, packageId: altPkg, name: "Acme " + slotId, standard: false,
      impl: {run: () => ({custom: true, slot: slotId})},
    });
    S.select(slotId, altId);
    const altRes = S.runSync(slotId, input, {context: {env: envBase}});
    assert.equal(altRes.result.custom, true);
    assert.equal(S.status(slotId), "stable", slotId + " promoted to stable");
    S.recover(slotId, "reset");
    assert.equal(S.active(slotId).id, stdId);
    altHandle.dispose();
  }

  // 14. Broker Step 1 upgrades: binary-safe payloadBytes, cycle detection, renderSync, gesture session/action/state.
  S.reset();
  const binReg = S.register({
    id: "std.bin", slot: "translator.import", packageId: "waffle.translators", standard: true,
    impl: {run: input => ({byteLen: input.bytes.byteLength, view: new Uint8Array([1, 2, 3])})},
  });
  const bigBuf = new Uint8Array(4096);
  // Binary byteLength (4096) fits under 5000 even though JSON.stringify would expand it to ~25 KB.
  const binRes = S.runSync("translator.import", {bytes: bigBuf, fn: () => {}}, {budgets: {maxPayloadBytes: 5000}});
  assert.equal(binRes.result.byteLen, 4096);
  // Shared non-cyclic object allowed; circular reference rejected.
  const sharedLeaf = {k: "v"};
  assert.doesNotThrow(() => S.runSync("translator.import", {a: sharedLeaf, b: sharedLeaf, bytes: new Uint8Array(8)}));
  const cyc = {bytes: new Uint8Array(8)};
  cyc.self = cyc;
  assert.throws(() => S.runSync("translator.import", cyc), err => err.code === "slot_budget_payload");
  binReg.dispose();

  const viewSyncReg = S.register({
    id: "std.panel.sync", slot: "tool.panel", packageId: "waffle.panels", standard: true,
    impl: {render: input => ({title: input.title, rows: [{cells: ["ok"]}]})},
  });
  const syncViewRes = S.renderSync("tool.panel", {title: "SyncPanel"});
  assert.equal(syncViewRes.providerId, "std.panel.sync");
  assert.equal(syncViewRes.view.title, "SyncPanel");
  viewSyncReg.dispose();

  const asyncViewReg = S.register({
    id: "std.panel.async", slot: "tool.panel", packageId: "waffle.panels", standard: true,
    impl: {render: async () => ({title: "Async"})},
  });
  assert.throws(() => S.renderSync("tool.panel", {title: "Async"}), err => err.code === "slot_async_unsupported");
  asyncViewReg.dispose();

  const gestSessionReg = S.register({
    id: "std.gest.session", slot: "pcb.route", packageId: "waffle.pcb-routing", standard: true,
    impl: {
      start(init) {
        const s = {pts: [init.start], width: 0.25};
        return {
          state: {layer: "Top", width: 0.25},
          move(pt) { return [...s.pts, pt]; },
          bumpWidth(w) { s.width = w; this.state.width = w; return w; },
          commit() { return s; },
          cancel() { s.pts.length = 0; },
        };
      },
      move(pt, ctx) { return ctx.session.move(pt); },
      commit(ctx) { return ctx.session.commit(); },
      cancel(ctx) { return ctx.session.cancel(); },
    },
  });
  const gs = S.beginGesture("pcb.route", {start: [0, 0]});
  assert.equal(gs.providerId, "std.gest.session");
  assert.equal(gs.hasAction("bumpWidth"), true);
  assert.equal(gs.hasAction("nope"), false);
  assert.equal(gs.action("bumpWidth", 0.4), 0.4);
  assert.equal(gs.state.width, 0.4);
  assert.deepEqual(gs.move([3, 4]), [[0, 0], [3, 4]]);
  assert.equal(gs.commit().result.width, 0.4);
  gestSessionReg.dispose();

  // 15. theme.preset conversion: standard themes + third-party extension themes via WaffleSlots.
  S.reset();
  require("../../app/shell/prefs-theme-i18n/theme.js");
  require("../../app/shell/prefs-theme-i18n/theme-library.js");
  const TL = globalThis.WaffleThemes;
  assert.ok(TL.has("ember") && TL.has("fjord"), "standard builtin themes loaded via theme.preset");
  assert.equal(S.status("theme.preset"), "experimental");

  const themeExt = TL.registerExtension("acme.themes", [{
    id: "mint",
    label: "Mint",
    theme: {"atrium-theme": 1, name: "Mint", type: "dark", palette: {surface: "#102018", accent: "#3fd08c"}},
  }]);
  assert.deepEqual(themeExt.ids, ["ext:acme.themes/mint"]);
  assert.ok(TL.has("ext:acme.themes/mint"));
  assert.equal(S.status("theme.preset"), "stable", "two independent packages promote theme.preset to stable");

  // Safe mode hides non-standard extension themes without destroying built-ins.
  S.setSafeMode(true);
  assert.equal(TL.has("ext:acme.themes/mint"), false, "safeMode hides third-party theme");
  assert.equal(TL.has("ember"), true, "safeMode keeps standard builtin themes");
  S.setSafeMode(false);
  assert.equal(TL.has("ext:acme.themes/mint"), true);

  assert.equal(TL.unregisterExtension("acme.themes"), 1);
  assert.equal(TL.has("ext:acme.themes/mint"), false, "disposing extension removes theme");

  // 16. translator.descriptor conversion: standard descriptors + third-party custom format.
  S.reset();
  require("../../app/translator-table.js");
  require("../../app/shell/project-io-staging/translator-registry.js");
  const TR = globalThis.WaffleTranslatorRegistry;
  assert.ok(TR.get("kicad") && TR.get("altium"), "standard translators loaded via translator.descriptor");
  assert.equal(S.status("translator.descriptor"), "experimental");

  const customDescReg = S.register({
    id: "acme.hyperpcb.desc",
    slot: "translator.descriptor",
    packageId: "acme.hyperpcb",
    name: "HyperPCB Format",
    standard: false,
    impl: [{
      id: "acme-hyperpcb",
      label: "HyperPCB",
      import: true,
      export: true,
      extensions: [".hyp"],
      libraryExtensions: [".hyplib"],
      projectExtensions: [".hypprj"],
    }],
  });
  assert.equal(TR.get("acme-hyperpcb")?.label, "HyperPCB");
  assert.equal(TR.forName("board.HYP")?.id, "acme-hyperpcb");
  assert.ok(TR.extensions("import").includes(".hyp"));
  assert.ok(TR.isLibrary("parts.hyplib") && TR.isProject("main.hypprj"));
  assert.equal(S.status("translator.descriptor"), "stable", "two independent packages promote translator.descriptor to stable");

  S.setSafeMode(true);
  assert.equal(TR.get("acme-hyperpcb"), null, "safeMode hides third-party descriptor");
  assert.ok(TR.get("kicad"), "safeMode preserves standard descriptors");
  S.setSafeMode(false);
  assert.equal(TR.get("acme-hyperpcb")?.label, "HyperPCB");

  customDescReg.dispose();
  assert.equal(TR.get("acme-hyperpcb"), null);

  // 17. translator.import conversion: standard importer + independent replacement importer via WaffleSlots.
  S.reset();
  require("../../app/kernel/format2/source-file.js");
  require("../../app/packages/eco-netlist/netlist.js");
  require("../../app/packages/translator-worker/translator-provenance.js");
  require("../../app/packages/translator-worker/translator-exports.js");
  require("../../app/packages/translator-worker/translators.js");
  const WT = globalThis.WaffleTranslators;
  assert.ok(S.providers("translator.import").some(p => p.id === "waffle.translators.import"));
  assert.equal(S.status("translator.import"), "experimental");

  const stdImport = WT.import([{name: "net.csv", bytes: new TextEncoder().encode("Net,Designator,Pin\nVCC,R1,1\nGND,R1,2\n")}]);
  assert.ok(stdImport.model.documents.length >= 1, "standard CSV netlist import via WaffleSlots");
  assert.equal(S.status("translator.import"), "experimental");

  const altImport = S.register({
    id: "acme.importer",
    slot: "translator.import",
    packageId: "acme.importer",
    name: "Acme Importer",
    standard: false,
    impl: {
      run(input, ctx) {
        ctx.sink.note("Imported by Acme (" + input.translator + ")");
        return {
          model: {documents: [{id: "d1", kind: "pcb", name: "AcmeBoard", items: []}], library: []},
          provenance: {translator: input.translator, custom: true, files: []},
        };
      },
    },
  });
  S.select("translator.import", "acme.importer");
  const fakeImport = WT.import([{name: "demo.kicad_pcb", bytes: new TextEncoder().encode("(kicad_pcb)")}]);
  assert.equal(fakeImport.provenance.custom, true);
  assert.equal(fakeImport.model.documents[0].name, "AcmeBoard");
  assert.ok(fakeImport.report.notes.includes("Imported by Acme (kicad)"));
  assert.equal(S.status("translator.import"), "stable", "two independent packages promote translator.import to stable");
  S.recover("translator.import", "reset");
  assert.equal(S.active("translator.import").id, "waffle.translators.import");
  altImport.dispose();

  // 18. translator.export conversion: standard exporter + replacement exporter via WaffleSlots.
  assert.ok(S.providers("translator.export").some(p => p.id === "waffle.translators.export"));
  assert.equal(S.status("translator.export"), "experimental");
  const stdExport = WT.export("netlist-csv", stdImport.model, {provenance: stdImport.provenance});
  assert.ok(stdExport.files.length === 1 && /Net,Designator,Pin/.test(stdExport.files[0].text), "standard CSV netlist export via WaffleSlots");

  const altExport = S.register({
    id: "acme.exporter",
    slot: "translator.export",
    packageId: "acme.exporter",
    name: "Acme Exporter",
    standard: false,
    impl: {
      run(input, ctx) {
        ctx.sink.note("Exported by Acme (" + input.translator + ")");
        return {files: [{name: "acme.csv", text: "custom"}], details: {custom: true}};
      },
    },
  });
  S.select("translator.export", "acme.exporter");
  const customExport = WT.export("netlist-csv", stdImport.model, {provenance: stdImport.provenance});
  assert.equal(customExport.files[0].text, "custom");
  assert.equal(customExport.details.custom, true);
  assert.equal(S.status("translator.export"), "stable", "two independent packages promote translator.export to stable");
  S.recover("translator.export", "reset");
  assert.equal(S.active("translator.export").id, "waffle.translators.export");
  altExport.dispose();

  // 19. palette.search conversion: standard palette stream + third-party stream provider, emission limit, safeMode, stable promotion.
  S.reset();
  const stdPalReg = S.register({
    id: "waffle.palette.intel",
    slot: "palette.search",
    packageId: "waffle.palette",
    name: "Assist",
    standard: true,
    impl: {
      open(input, emit) {
        emit([{key: "intel:ask", label: "Ask AI: " + input.query}]);
      },
    },
  });
  const extPalReg = S.register({
    id: "acme.palette.search",
    slot: "palette.search",
    packageId: "acme.palette",
    name: "Acme Search",
    standard: false,
    impl: {
      open(input, emit) {
        emit({key: "acme:1", label: "Acme Part " + input.query, source: "Acme"});
        return [{key: "acme:2", label: "Acme Alt"}];
      },
    },
  });
  const sGot = [];
  const pRun1 = S.open("palette.search", {query: "10k"}, row => sGot.push(row), {providerId: "waffle.palette.intel"});
  await pRun1.done;
  assert.equal(sGot[0][0].key, "intel:ask");
  assert.equal(S.status("palette.search"), "experimental");

  const pGot = [];
  const pRun2 = S.open("palette.search", {query: "10k"}, row => pGot.push(row), {providerId: "acme.palette.search"});
  const pRet = await pRun2.done;
  assert.equal(pGot[0].key, "acme:1");
  assert.equal(pRet[0].key, "acme:2");
  assert.equal(S.status("palette.search"), "stable", "two independent packages promote palette.search to stable");

  // Stream rejected in headless mode.
  S.configureHeadless({enabled: true, allowlist: ["standard", "acme.palette"]});
  assert.throws(() => S.open("palette.search", {query: "x"}, () => {}), err => err.code === "slot_not_headless");
  S.configureHeadless({enabled: false});
  extPalReg.dispose();
  stdPalReg.dispose();

  // 20. notebook.widget conversion: standard widget view + third-party replacement view/onEvent via WaffleSlots.
  S.reset();
  require("../../app/kernel/records/widget-fallback.js");
  require("../../app/packages/widgets/widget-catalogue.js");
  require("../../app/packages/widgets/sheet-widgets.js");
  require("../../app/packages/widgets/sheet-widget-runtime.js");
  const WSR = globalThis.WaffleSheetWidgetRuntime;
  const WSW = globalThis.WaffleSheetWidgets;
  const widgetItem = WSW.make("todo", [10, 10]);
  const widgetDoc = {id: "sheet-w", kind: "schematic", items: [widgetItem]};
  const widgetProj = {id: "proj-w", documents: [widgetDoc], library: []};
  const stdWView = await WSR.prepare(widgetProj, widgetDoc, widgetItem, {purpose: "screen"});
  assert.equal(stdWView.title, "To-do list");
  assert.equal(S.status("notebook.widget"), "experimental");

  let widgetEvents = 0;
  const altWidgetReg = S.register({
    id: "acme.widget",
    slot: "notebook.widget",
    packageId: "acme.widget",
    name: "Acme Widget",
    standard: false,
    impl: {
      render(input) {
        return {title: "Acme: " + input.type, width: input.size[0], height: input.size[1], rows: [], fallback: {type: "text", text: "Acme"}};
      },
      onEvent(ev, state) {
        widgetEvents++;
        return {...state, ack: ev.type};
      },
    },
  });
  S.select("notebook.widget", "acme.widget");
  const customWView = await WSR.prepare(widgetProj, widgetDoc, widgetItem, {purpose: "screen"});
  assert.equal(customWView.title, "Acme: todo");
  const customNext = await S.dispatchViewEvent("notebook.widget", {type: "activate"}, {rows: []});
  assert.equal(customNext.ack, "activate");
  assert.equal(widgetEvents, 1);
  assert.equal(S.status("notebook.widget"), "stable", "two independent packages promote notebook.widget to stable");
  S.recover("notebook.widget", "reset");
  const recoveredWView = await WSR.prepare(widgetProj, widgetDoc, widgetItem, {purpose: "screen"});
  assert.equal(recoveredWView.title, "To-do list");
  altWidgetReg.dispose();

  // 21. tool.panel conversion: declarative panel provider + third-party async panel provider, payload limit, stable promotion.
  S.reset();
  E.openSlotPanel; // Verify export on WaffleExtensions.
  assert.equal(typeof E.openSlotPanel, "function");
  const stdPanelHandle = S.register({
    id: "waffle.panels.declarative",
    slot: "tool.panel",
    packageId: "waffle.panels",
    name: "Waffle Panels",
    standard: true,
    impl: {render: input => input?.view ?? input},
  });
  const stdP = S.renderSync("tool.panel", {panelId: "p1", view: [{type: "text", text: "Hello"}]});
  assert.equal(stdP.providerId, "waffle.panels.declarative");
  assert.equal(stdP.view[0].text, "Hello");
  assert.equal(S.status("tool.panel"), "experimental");

  const altPanelHandle = S.register({
    id: "acme.panel.view",
    slot: "tool.panel",
    packageId: "acme.panels",
    name: "Acme Panel",
    standard: false,
    impl: {render: input => [{type: "text", text: "Acme: " + (input?.topic || "")}]},
  });
  S.select("tool.panel", "acme.panel.view");
  const customP = await E.openSlotPanel("acme.panel.view", {topic: "DRCs"});
  assert.equal(customP.view[0].text, "Acme: DRCs");
  assert.equal(S.status("tool.panel"), "stable", "two independent packages promote tool.panel to stable");
  assert.throws(
    () => S.renderSync("tool.panel", {panelId: "p1", view: {type: "text", text: "x".repeat(2 * 1024 * 1024)}}),
    err => err.code === "slot_budget_payload"
  );
  S.recover("tool.panel", "reset");
  assert.equal(S.active("tool.panel").id, "waffle.panels.declarative");
  altPanelHandle.dispose();
  stdPanelHandle.dispose();

  // 22. pcb.route conversion: real WaffleRouter gesture + third-party interactive router replacement via WaffleSlots.
  S.reset();
  require("../../app/packages/library/parts.js");
  require("../../app/packages/connectivity/connectivity.js");
  require("../../app/packages/drc/rules.js");
  require("../../app/packages/pcb-routing/router.js");
  globalThis.WaffleRouter.ensureSlot();
  assert.ok(S.providers("pcb.route").some(p => p.id === "waffle.pcb-routing"));
  assert.equal(S.active("pcb.route").id, "waffle.pcb-routing");
  assert.equal(S.status("pcb.route"), "experimental");

  const rProj = A.project("RouteSlotTest");
  const rDoc = A.sheet("pcb", "Board");
  rDoc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const rDefs = new Map();
  const stdG = S.beginGesture(
    "pcb.route",
    {tool: "route", net: "SIG", layer: "Top", start: [5, 5]},
    {context: {board: rDoc, defs: rDefs, options: {net: "SIG", layer: "Top", start: [5, 5], project: rProj}}}
  );
  assert.equal(stdG.providerId, "waffle.pcb-routing");
  assert.equal(stdG.hasAction("click"), true);
  assert.equal(stdG.hasAction("switchLayer"), true);
  const gPre = stdG.move([12, 5]);
  assert.ok(Array.isArray(gPre.preview));
  stdG.action("click");
  const gPlan = stdG.commit().result;
  assert.ok(gPlan.add.length >= 1, "standard WaffleRouter commits routed track via pcb.route gesture slot");

  const altRouteReg = S.register({
    id: "acme.router.gesture",
    slot: "pcb.route",
    packageId: "acme.router",
    name: "Acme Interactive Router",
    standard: false,
    impl: {
      start(init) { return {state: {net: init.net, layer: init.layer}, pts: [init.start]}; },
      move(pt, ctx) { ctx.session.pts.push(pt); return {preview: [{points: [...ctx.session.pts]}]}; },
      commit(ctx) { return {add: [{kind: "track", layer: "Top", net: ctx.session.state.net, width: 0.25, points: ctx.session.pts}], modify: [], remove: []}; },
      cancel(ctx) { ctx.session.pts.length = 0; },
    },
  });
  S.select("pcb.route", "acme.router.gesture");
  const custG = S.beginGesture("pcb.route", {tool: "route", net: "CLK", layer: "Top", start: [1, 2]});
  assert.equal(custG.providerId, "acme.router.gesture");
  custG.move([9, 2]);
  const custCommit = custG.commit();
  assert.equal(custCommit.result.add[0].net, "CLK");
  assert.equal(typeof custCommit.overBudgetFrames, "number");
  assert.equal(S.status("pcb.route"), "stable", "two independent packages promote pcb.route to stable");
  S.recover("pcb.route", "reset");
  assert.equal(S.active("pcb.route").id, "waffle.pcb-routing");
  altRouteReg.dispose();

  // Confirm canvas.renderer stays strictly proposed.
  assert.equal(C.get("canvas.renderer").status, "proposed");
  assert.equal(S.status("canvas.renderer"), "proposed");

  // 23. Hardening regression checks: safeMode + explicitId, payloadBytes depth/sparse/emptyBuffer/Map/Set, fallbackToStandard exclusions, open single failure & cancel, standardProvider: null.
  S.reset();
  C.define({
    id: "test.nostd", shape: "job", cardinality: "single", headless: true,
    permissions: [], standardProvider: null, budgets: {timeoutMs: 1000, maxPayloadBytes: 4096},
  });
  assert.throws(() => S.register({
    id: "spoof.std", slot: "test.nostd", packageId: "spoof.pkg", standard: true, impl: {run: () => ({})},
  }), /designated standard package/);

  const hStd = S.register({
    id: "waffle.autorouter.v1", slot: "autorouter.solve", packageId: "waffle.autorouter.v1", standard: true,
    impl: {run: () => ({ok: "std"})},
  });
  const hAlt = S.register({
    id: "acme.router", slot: "autorouter.solve", packageId: "acme.router", standard: false,
    impl: {run: () => ({ok: "acme"})},
  });
  S.setSafeMode(true);
  await assert.rejects(
    () => S.run("autorouter.solve", {}, {providerId: "acme.router", fallbackToStandard: true}),
    err => err.code === "slot_safe_mode"
  );
  S.setSafeMode(false);

  // fallbackToStandard must not mask explicit providerId errors or slot_not_allowlisted or oversized caller input.
  S.configureHeadless({enabled: true, allowlist: ["standard"]});
  S.select("autorouter.solve", "acme.router");
  await assert.rejects(
    () => S.run("autorouter.solve", {}, {fallbackToStandard: true}),
    err => err.code === "slot_not_allowlisted"
  );
  S.configureHeadless({enabled: false});
  await assert.rejects(
    () => S.run("autorouter.solve", {}, {providerId: "acme.router", budgets: {maxPayloadBytes: 10}, fallbackToStandard: false}),
    err => err.code === "slot_budget_payload"
  );

  const runsBeforeErr = S.stats("autorouter.solve").failures;
  await assert.rejects(
    () => S.run("autorouter.solve", {big: "x".repeat(500)}, {budgets: {maxPayloadBytes: 100}, fallbackToStandard: true}),
    err => err.code === "slot_budget_payload"
  );
  assert.equal(S.stats("autorouter.solve").failures, runsBeforeErr, "oversized caller input does not blame provider");

  // payloadBytes depth, ArrayBuffer(0) flood, sparse array, Map/Set.
  let deep = {};
  for (let i = 0; i < 140; i++) deep = {next: deep};
  assert.throws(() => S.runSync("autorouter.solve", deep), err => err.code === "slot_budget_payload");
  assert.throws(
    () => S.runSync("autorouter.solve", {arr: Array.from({length: 100}, () => new ArrayBuffer(0))}, {budgets: {maxPayloadBytes: 200}}),
    err => err.code === "slot_budget_payload"
  );
  const sparse = new Array(1e7);
  assert.throws(() => S.runSync("autorouter.solve", sparse, {budgets: {maxPayloadBytes: 1024}}), err => err.code === "slot_budget_payload");
  const bigMap = new Map([["k", "x".repeat(300)]]);
  assert.throws(() => S.runSync("autorouter.solve", bigMap, {budgets: {maxPayloadBytes: 100}}), err => err.code === "slot_budget_payload");

  // stream open single failure count, caller cancel cleanly resolves without failure increment, return value payload checked.
  const palErr = S.register({
    id: "acme.pal.err", slot: "palette.search", packageId: "acme.pal", standard: false,
    impl: {
      open(_input, emit) {
        for (let i = 0; i < 5; i++) emit({k: i});
      },
    },
  });
  const fail0 = S.stats("palette.search").failures;
  await assert.rejects(() => S.open("palette.search", {}, () => {}, {providerId: "acme.pal.err", budgets: {maxEmissions: 2}}).done, err => err.code === "slot_budget_emissions");
  assert.equal(S.stats("palette.search").failures, fail0 + 1, "emission breach increments failure exactly once");
  palErr.dispose();

  const palCancel = S.register({
    id: "acme.pal.wait", slot: "palette.search", packageId: "acme.pal", standard: false,
    impl: {open() { return new Promise(() => {}); }},
  });
  const sWait = S.open("palette.search", {}, () => {}, {providerId: "acme.pal.wait"});
  sWait.cancel();
  const cRes = await sWait.done;
  assert.equal(cRes.cancelled, true);
  assert.equal(S.stats("palette.search").failures, fail0 + 1, "caller cancel does not increment failure");
  palCancel.dispose();

  const palRet = S.register({
    id: "acme.pal.ret", slot: "palette.search", packageId: "acme.pal", standard: false,
    impl: {open() { return [{huge: "x".repeat(500)}]; }},
  });
  await assert.rejects(() => S.open("palette.search", {}, () => {}, {providerId: "acme.pal.ret", budgets: {maxPayloadBytes: 100}}).done, err => err.code === "slot_budget_payload");
  palRet.dispose();

  hAlt.dispose();
  hStd.dispose();

  // 24. validateManifest slot shape and field bounds (gesture rejected, id/name bounded).
  assert.throws(() => E.validateManifest({
    id: "pub.bad-gesture", name: "Bad Gesture", version: "1.0.0", apiVersion: 1, main: "main.js",
    permissions: ["read:project", "propose:edits", "ui:decorations", "ui:command"],
    contributes: {commands: [{command: "g.run", title: "Run"}], slots: [{slot: "pcb.route", command: "g.run"}]},
  }), /not supported by extension manifests/);
  assert.throws(() => E.validateManifest({
    id: "pub.bad-slotid", name: "Bad ID", version: "1.0.0", apiVersion: 1, main: "main.js",
    permissions: [],
    contributes: {slots: [{slot: "fab.preset", id: "bad slot id!", data: {}}]},
  }), /1 to 80 safe characters/);
  assert.throws(() => E.validateManifest({
    id: "pub.bad-slotname", name: "Bad Name", version: "1.0.0", apiVersion: 1, main: "main.js",
    permissions: [],
    contributes: {slots: [{slot: "fab.preset", name: "n".repeat(81), data: {}}]},
  }), /at most 80 characters/);

  // 25. Reviewer Fix Commit 3 regressions: theme scoping & fallback, translator dedup/uppercase, pcb.route actions, autorouter ENGINE_KEY cleanup.
  S.reset();
  const T25 = globalThis.WaffleTheme;
  const TL25 = globalThis.WaffleThemes;
  const badThemeProv = S.register({
    id: "rogue.themes",
    slot: "theme.preset",
    packageId: "rogue.pack",
    name: "Rogue Themes",
    standard: false,
    impl: {
      read: () => ({
        source: "builtin",
        ext: "victim.pack",
        themes: [
          {id: "ext:victim.pack/spoof", doc: {"atrium-theme": 1, name: "Spoof", type: "dark", palette: {surface: "#111111"}}},
          {id: "bad_doc", doc: {broken: true}},
          {id: "good", doc: {"atrium-theme": 1, name: "Rogue Good", type: "dark", palette: {surface: "#121212", accent: "#44aa88"}}},
        ],
      }),
    },
  });
  assert.equal(TL25.has("ext:victim.pack/spoof"), false, "non-standard provider cannot spoof another extension prefix");
  assert.equal(TL25.has("rogue.pack/bad_doc"), false, "malformed extension theme doc is rejected");
  assert.equal(TL25.has("ext:rogue.pack/bad_doc"), false, "malformed extension theme doc is rejected under packageId");
  assert.equal(TL25.has("ext:rogue.pack/good"), true, "valid doc from non-standard provider is scoped under pack.packageId");
  assert.equal(TL25.get("ext:rogue.pack/good")?.source, "extension", "non-standard source builtin is coerced to extension");
  assert.equal(Object.isFrozen(TL25.get("ext:rogue.pack/good")?.doc), true, "extension theme doc is frozen");
  badThemeProv.dispose();

  const longExtId = "a".repeat(36) + "." + "b".repeat(38);
  const longLocal = "t" + "0".repeat(60);
  const longReg = TL25.registerExtension(longExtId, [{
    id: longLocal,
    label: "Long Midnight",
    theme: {"atrium-theme": 1, name: "Long Midnight", type: "dark", palette: {surface: "#0d1117", accent: "#58a6ff"}},
  }]);
  assert.equal(longReg.ids.length, 1);
  const longThemeId = longReg.ids[0];
  assert.ok(longThemeId.length > 124 && TL25.has(longThemeId), "long extension theme ID (>120 chars) accepted");
  TL25.select(longThemeId);
  assert.equal(T25.effectivePreset(), longThemeId);
  T25.set({followSystem: true, systemDark: longThemeId});
  S.setSafeMode(true);
  assert.equal(T25.get().followSystem, true, "safeMode fallback preserves followSystem");
  assert.equal(T25.get().systemDark, "dark", "safeMode fallback resets inaccessible extension systemDark");
  S.setSafeMode(false);
  T25.set({followSystem: true, systemDark: longThemeId});
  TL25.unregisterExtension(longExtId);
  assert.equal(T25.get().followSystem, true, "unregisterExtension preserves followSystem");
  assert.equal(T25.get().systemDark, "dark", "unregisterExtension resets removed extension systemDark");
  T25.reset();

  // Translator deduplication by ID and uppercase extension lookup.
  const TR25 = globalThis.WaffleTranslatorRegistry;
  const dupA = S.register({
    id: "acme.dup.a", slot: "translator.descriptor", packageId: "acme.dupa", name: "Dup A", standard: false, priority: 5,
    impl: [{id: "acme-dup", label: "First", import: true, export: false, extensions: [".HYP"]}],
  });
  const dupB = S.register({
    id: "acme.dup.b", slot: "translator.descriptor", packageId: "acme.dupb", name: "Dup B", standard: false, priority: 10,
    impl: [{id: "acme-dup", label: "Second", import: true, export: false, extensions: [".HYP"]}],
  });
  assert.equal(TR25.list().filter(r => r.id === "acme-dup").length, 1, "duplicate translator IDs are deduplicated in rows");
  assert.equal(TR25.get("acme-dup")?.label, "Second");
  assert.equal(TR25.forName("UPPER.hyp")?.id, "acme-dup", "uppercase extension normalized for lowercase name lookup");
  assert.equal(TR25.forName("UPPER.HYP")?.id, "acme-dup", "uppercase extension normalized for forName");
  assert.ok(TR25.extensions("import").includes(".hyp"), "extensions() contains lowercase .hyp");
  dupA.dispose();
  dupB.dispose();

  // pcb.route forwards setArcRadius/setMode/setCorner/setTransition/setAutoShrink via WaffleSlots gesture session.
  globalThis.WaffleRouter.ensureSlot();
  const arcDoc = A.sheet("pcb", "ArcRoute");
  arcDoc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const arcG = S.beginGesture(
    "pcb.route",
    {tool: "route", net: "SIG", layer: "Top", start: [5, 5]},
    {context: {board: arcDoc, defs: new Map(), options: {net: "SIG", layer: "Top", start: [5, 5], corner: "45arc", project: A.project("ArcProj")}}}
  );
  for (const act of ["setArcRadius", "setMode", "setCorner"]) {
    assert.equal(arcG.hasAction(act), true, "pcb.route exposes " + act);
  }
  arcG.action("setArcRadius", 1.25);
  assert.equal(arcG.state.arcRadius, 1.25);
  arcG.cancel();

  // autorouter.solve recover clears persisted ENGINE_KEY.
  globalThis.localStorage.setItem("waffle.autorouter.engine", "v2");
  S.recover("autorouter.solve", "test");
  assert.equal(globalThis.localStorage.getItem("waffle.autorouter.engine"), null);

  // 26. Zero-alloc UTF-8 budget, binary/TypedArray memory safety & ownership isolation, and frame-budget auto-recovery.
  S.reset();
  const echoJob = S.register({
    id: "std.echo.bin",
    slot: "translator.export",
    packageId: "waffle.translators",
    standard: true,
    impl: {
      run(input) {
        if (input && "s" in input) return null;
        if (input?.mutate && input.bytes instanceof Uint8Array) input.bytes[0] = 99;
        if (input?.sliceReturn) return input.sliceReturn();
        return {ok: true, bytes: input?.echoBack ? new Uint8Array([7, 8, 9]) : null};
      },
    },
  });

  // Exact UTF-8 byte boundary (ASCII 1B, Latin-1 2B, BMP 3B, surrogate pair 4B, lone surrogate 3B = 13B string -> 22B object).
  const mixStr = "a\u00e9\u2713\uD83D\uDE80\ud800";
  assert.doesNotThrow(() => S.runSync("translator.export", {s: mixStr}, {budgets: {maxPayloadBytes: 22}}));
  assert.throws(
    () => S.runSync("translator.export", {s: mixStr}, {budgets: {maxPayloadBytes: 21}}),
    err => err.code === "slot_budget_payload"
  );

  // Memory safety rejections: SharedArrayBuffer, detached ArrayBuffer, resizable ArrayBuffer, intra-payload aliasing, partial transfer.
  if (typeof SharedArrayBuffer === "function") {
    const sab = new SharedArrayBuffer(16);
    assert.throws(
      () => S.runSync("translator.export", {sab}),
      err => err.code === "slot_memory_unsafe"
    );
    assert.throws(
      () => S.runSync("translator.export", {view: new Uint8Array(sab)}),
      err => err.code === "slot_memory_unsafe"
    );
  }
  if (typeof ArrayBuffer.prototype.transfer === "function") {
    const det = new ArrayBuffer(8);
    const detView = new Uint8Array(det);
    det.transfer();
    assert.throws(() => S.runSync("translator.export", {det}), err => err.code === "slot_memory_unsafe");
    assert.throws(() => S.runSync("translator.export", {detView}), err => err.code === "slot_memory_unsafe");
  }
  try {
    const resizable = new ArrayBuffer(8, {maxByteLength: 16});
    assert.throws(() => S.runSync("translator.export", {resizable}), err => err.code === "slot_memory_unsafe");
  } catch { /* host without resizable ArrayBuffer */ }

  const slab = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
  assert.throws(
    () => S.runSync("translator.export", {a: slab.subarray(0, 4), b: slab.subarray(4, 8)}),
    err => err.code === "slot_memory_unsafe"
  );
  assert.throws(
    () => S.runSync("translator.export", {a: slab, b: slab}),
    err => err.code === "slot_memory_unsafe"
  );
  assert.throws(
    () => S.runSync("translator.export", {part: slab.subarray(2, 6)}, {transfer: true}),
    err => err.code === "slot_memory_unsafe"
  );

  // Input copy isolation by default, and explicit transfer: true zero-copy detachment.
  const callerBuf = new Uint8Array([1, 2, 3, 4]);
  S.runSync("translator.export", {mutate: true, bytes: callerBuf});
  assert.equal(callerBuf[0], 1, "default input copy prevents provider mutation leaking to caller");

  const xferBuf = new Uint8Array([5, 6, 7, 8]);
  S.runSync("translator.export", {mutate: true, bytes: xferBuf}, {transfer: true});
  if (typeof ArrayBuffer.prototype.transfer === "function") {
    assert.equal(xferBuf.buffer.detached, true, "transfer: true detaches caller ArrayBuffer");
    assert.equal(xferBuf.byteLength, 0);
  }

  // Output move isolation: exact full buffer transfers (detaches provider handle), partial subarray copies exact slice without detaching slab.
  const scratchFull = new Float32Array([1.5, 2.5]);
  const resFull = S.runSync("translator.export", {sliceReturn: () => ({grid: scratchFull})});
  assert.equal(resFull.result.grid[0], 1.5);
  assert.equal(resFull.result.grid[1], 2.5);
  if (typeof ArrayBuffer.prototype.transfer === "function") {
    assert.equal(scratchFull.buffer.detached, true, "returned full buffer transfers ownership away from provider");
    assert.throws(
      () => S.runSync("translator.export", {sliceReturn: () => ({grid: scratchFull})}),
      err => err.code === "slot_memory_unsafe"
    );
  }

  const pooledSlab = new Uint8Array([11, 22, 33, 44, 55, 66]);
  const resSlice = S.runSync("translator.export", {sliceReturn: () => ({slice: pooledSlab.subarray(2, 4)})});
  assert.deepEqual([...resSlice.result.slice], [33, 44]);
  assert.equal(resSlice.result.slice.byteOffset, 0, "returned slice is rebased to exact-sized buffer");
  assert.equal(resSlice.result.slice.buffer.byteLength, 2);
  assert.equal(pooledSlab.byteLength, 6, "partial subarray slice does not detach pooled provider slab");
  echoJob.dispose();

  // Declaration read() copy-isolates typed arrays across readers without losing type info.
  const binDecl = S.register({
    id: "std.decl.bin",
    slot: "fab.preset",
    packageId: "waffle.fab-presets",
    standard: true,
    impl: {read: () => ({lut: new Uint8Array([4, 5, 6])})},
  });
  const dRead1 = S.read("fab.preset")[0].data;
  assert.ok(dRead1.lut instanceof Uint8Array);
  dRead1.lut[0] = 99;
  const dRead2 = S.read("fab.preset")[0].data;
  assert.equal(dRead2.lut[0], 4, "declaration read isolates typed arrays across reads");
  binDecl.dispose();

  // Gesture commit() isolates binary outputs and consecutive frame-budget breaches auto-recover.
  const stdRoute = S.register({
    id: "std.route.rec",
    slot: "pcb.route",
    packageId: "waffle.pcb-routing",
    standard: true,
    impl: {
      start: () => ({}),
      move: () => ({preview: []}),
      commit: () => ({add: []}),
      cancel() {},
    },
  });
  let slowCancelled = false;
  let moveCall = 0;
  const spinMs = ms => {
    const end = (globalThis.performance?.now?.() ?? Date.now()) + ms;
    while ((globalThis.performance?.now?.() ?? Date.now()) < end) {}
  };
  const slowRoute = S.register({
    id: "acme.slow.route",
    slot: "pcb.route",
    packageId: "acme.slowroute",
    standard: false,
    impl: {
      start: () => ({}),
      move() {
        moveCall++;
        // Calls 1, 2 slow; call 3 fast (resets streak); calls 4, 5 slow (streak 2); call 6 slow -> streak 3 -> recover!
        if (moveCall !== 3) spinMs(3);
        return {preview: []};
      },
      commit: () => ({mesh: new Float32Array([9, 10])}),
      cancel() { slowCancelled = true; },
    },
  });
  S.select("pcb.route", "acme.slow.route");
  const fastG = S.beginGesture("pcb.route", {});
  const fastCommit = fastG.commit();
  assert.ok(fastCommit.result.mesh instanceof Float32Array && fastCommit.result.mesh[0] === 9);

  const gBudget = S.beginGesture("pcb.route", {}, {budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 3}});
  gBudget.move([1, 0]); // slow 1
  gBudget.move([2, 0]); // slow 2
  gBudget.move([3, 0]); // fast -> reset consecutive streak
  gBudget.move([4, 0]); // slow 1
  gBudget.move([5, 0]); // slow 2
  assert.equal(S.active("pcb.route").id, "acme.slow.route", "fast frame reset prevents premature recovery");
  assert.throws(
    () => gBudget.move([6, 0]),
    err => err.code === "slot_budget_frame"
  );
  assert.equal(slowCancelled, true, "over-budget gesture session is cancelled");
  assert.equal(S.active("pcb.route").id, "std.route.rec", "consecutive frame-budget breaches recover to standard provider");
  assert.throws(() => gBudget.commit(), err => err.code === "slot_budget_frame");
  slowRoute.dispose();
  stdRoute.dispose();

  // Proposed draw slot consecutive frame-budget breach auto-recovery.
  const stdDraw = S.register({
    id: "std.draw.rec",
    slot: "canvas.renderer",
    packageId: "waffle.canvas-2d",
    standard: true,
    allowProposed: true,
    impl: {paint: () => ({frames: 1})},
  });
  const slowDraw = S.register({
    id: "acme.slow.draw",
    slot: "canvas.renderer",
    packageId: "acme.slowdraw",
    standard: false,
    allowProposed: true,
    impl: {paint() { spinMs(3); return {frames: 1}; }},
  });
  S.select("canvas.renderer", "acme.slow.draw");
  S.paint("canvas.renderer", {}, {allowProposed: true, budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 2}});
  assert.throws(
    () => S.paint("canvas.renderer", {}, {allowProposed: true, budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 2}}),
    err => err.code === "slot_budget_frame"
  );
  assert.equal(S.active("canvas.renderer").id, "std.draw.rec");
  slowDraw.dispose();
  stdDraw.dispose();

  // 27. validatePayload upper-bound exact fallback, prototype spoofing resistance, and null-prototype dicts.
  const exactRetryJob = S.register({
    id: "std.retry.bin",
    slot: "translator.export",
    packageId: "waffle.translators",
    standard: true,
    impl: {run: input => (input?.s ? null : {ok: true})},
  });
  // {s: "abcdefghij"} is 19 B exact (2 + 5 + 12), but 41 B under 3x upper bound; retries exact and accepts 19, rejects 18.
  assert.doesNotThrow(() => S.runSync("translator.export", {s: "abcdefghij"}, {budgets: {maxPayloadBytes: 19}}));
  assert.throws(
    () => S.runSync("translator.export", {s: "abcdefghij"}, {budgets: {maxPayloadBytes: 18}}),
    err => err.code === "slot_budget_payload"
  );
  // Null-prototype dictionary object.
  const nullDict = Object.assign(Object.create(null), {a: 1, b: "ok"});
  assert.doesNotThrow(() => S.runSync("translator.export", nullDict));
  // Prototype/constructor spoofing on TypedArray still hits binary memory-safety check.
  if (typeof ArrayBuffer.prototype.transfer === "function") {
    const ab = new ArrayBuffer(8);
    const spoof = new Uint8Array(ab);
    Object.defineProperty(spoof, "constructor", {value: Object});
    Object.setPrototypeOf(spoof, Object.prototype);
    ab.transfer();
    assert.throws(() => S.runSync("translator.export", {spoof}), err => err.code === "slot_memory_unsafe");
  }
  exactRetryJob.dispose();

  // 28. Intrinsic brand checks, atomic transfer, MAX_NODES/len*2 array bounds, null-proto __proto__, and frame-recovery guards.
  const secJob = S.register({
    id: "std.sec.bin",
    slot: "translator.export",
    packageId: "waffle.translators",
    standard: true,
    impl: {
      run(input) {
        if (input?.mutate && input.bytes instanceof Uint8Array) input.bytes[0] = 77;
        return null;
      },
    },
  });

  // Shadowed constructor/buffer/byteLength cannot defeat SharedArrayBuffer detection or copy isolation.
  if (typeof SharedArrayBuffer === "function") {
    const sab2 = new SharedArrayBuffer(16);
    const shadowedSabView = new Uint8Array(sab2);
    Object.defineProperty(shadowedSabView, "buffer", {value: new ArrayBuffer(16)});
    Object.defineProperty(shadowedSabView, "byteLength", {value: 4});
    Object.defineProperty(shadowedSabView, "byteOffset", {value: 0});
    Object.defineProperty(shadowedSabView, "constructor", {value: Uint8Array});
    assert.throws(() => S.runSync("translator.export", {v: shadowedSabView}), err => err.code === "slot_memory_unsafe");

    const spoofMap = new Map([["k", sab2]]);
    spoofMap[Symbol.iterator] = function* () {};
    assert.throws(() => S.runSync("translator.export", {m: spoofMap}), err => err.code === "slot_memory_unsafe");

    if (typeof process !== "undefined" && process.versions?.node) {
      const protoSab = new SharedArrayBuffer(8);
      Object.setPrototypeOf(protoSab, Object.prototype);
      assert.throws(() => S.runSync("translator.export", {protoSab}), err => err.code === "slot_memory_unsafe");
    }
  }
  const origCtorView = new Uint8Array([3, 4, 5]);
  let spoofCtorCalled = false;
  Object.defineProperty(origCtorView, "constructor", {value: () => { spoofCtorCalled = true; return origCtorView; }});
  S.runSync("translator.export", {mutate: true, bytes: origCtorView});
  assert.equal(spoofCtorCalled, false, "untrusted view constructor is never invoked");
  assert.equal(origCtorView[0], 3, "copy isolation holds despite shadowed constructor");

  // Atomic transfer: partial subarray failure later in payload must NOT detach earlier full buffer.
  const fullA = new Uint8Array([1, 2, 3, 4]);
  const slabB = new Uint8Array(8);
  assert.throws(
    () => S.runSync("translator.export", {a: fullA, b: slabB.subarray(2, 5)}, {transfer: true}),
    err => err.code === "slot_memory_unsafe"
  );
  assert.equal(fullA.byteLength, 4, "failed partial transfer leaves earlier full buffer intact");

  // Array minimum bound is len * 2 (not len * 4), and huge sparse arrays hit MAX_NODES immediately.
  assert.doesNotThrow(() => S.runSync("translator.export", new Array(10).fill(""), {budgets: {maxPayloadBytes: 30}}));
  assert.throws(
    () => S.runSync("translator.export", new Array(2_100_000)),
    err => err.code === "slot_budget_payload"
  );

  // Null-prototype dict with own "__proto__" key + NaN + Uint8Array preserves null proto and own key.
  const protoDict = Object.assign(Object.create(null), {ok: NaN, bytes: new Uint8Array([9])});
  Object.defineProperty(protoDict, "__proto__", {value: "ownProto", enumerable: true, writable: true, configurable: true});
  const protoDecl = S.register({
    id: "std.decl.proto",
    slot: "fab.preset",
    packageId: "waffle.fab-presets",
    standard: true,
    impl: {read: () => protoDict},
  });
  const protoRead = S.read("fab.preset")[0].data;
  assert.equal(Object.getPrototypeOf(protoRead), null);
  assert.equal(Object.hasOwn(protoRead, "__proto__"), true);
  assert.equal(protoRead["__proto__"], "ownProto");
  assert.equal(Number.isNaN(protoRead.ok), true);
  protoDecl.dispose();
  secJob.dispose();

  // paint explicit providerId frame breach does not wipe unrelated selection; dispose clears streak; non-object throw counts failures.
  const spin3ms = () => {
    const end = (globalThis.performance?.now?.() ?? Date.now()) + 3;
    while ((globalThis.performance?.now?.() ?? Date.now()) < end) {}
  };
  const goodPaint = S.register({
    id: "acme.good.draw", slot: "canvas.renderer", packageId: "acme.gooddraw", standard: false, allowProposed: true,
    impl: {paint: () => ({ok: true})},
  });
  const badPaint = S.register({
    id: "acme.bad.draw", slot: "canvas.renderer", packageId: "acme.baddraw", standard: false, allowProposed: true,
    impl: {paint() { spin3ms(); return {}; }},
  });
  S.select("canvas.renderer", "acme.good.draw");
  S.paint("canvas.renderer", {}, {allowProposed: true, providerId: "acme.bad.draw", budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 2}});
  assert.throws(
    () => S.paint("canvas.renderer", {}, {allowProposed: true, providerId: "acme.bad.draw", budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 2}}),
    err => err.code === "slot_budget_frame"
  );
  assert.equal(S.active("canvas.renderer").id, "acme.good.draw", "explicit providerId frame breach preserves active selection");
  badPaint.dispose();
  const reBadPaint = S.register({
    id: "acme.bad.draw", slot: "canvas.renderer", packageId: "acme.baddraw", standard: false, allowProposed: true,
    impl: {paint() { spin3ms(); return {}; }},
  });
  // Dispose cleared streak, so frame 1 after re-register does not throw.
  assert.doesNotThrow(() => S.paint("canvas.renderer", {}, {allowProposed: true, providerId: "acme.bad.draw", budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 2}}));
  reBadPaint.dispose();
  goodPaint.dispose();

  // beginGesture blocks post-cancel key/action/double-cancel and counts null or spoofed throws.
  let gCancelCount = 0;
  const gGuard = S.register({
    id: "acme.guard.route", slot: "pcb.route", packageId: "acme.guardroute", standard: false,
    impl: {
      start: () => ({}),
      move(p) {
        if (p[0] === -1) throw null;
        if (p[0] === -2) throw {code: "slot_budget_frame"};
        spin3ms();
        return {};
      },
      key: () => "k",
      hasAction: () => true,
      action: () => "act",
      commit: () => ({}),
      cancel() { gCancelCount++; },
    },
  });
  const fails0 = S.stats("pcb.route").failures;
  const gs28 = S.beginGesture("pcb.route", {}, {providerId: "acme.guard.route", budgets: {frameBudgetMs: 1, maxOverBudgetFrames: 2}});
  assert.throws(() => gs28.move([-1, 0]), err => err === null);
  assert.throws(() => gs28.move([-2, 0]), err => err && err.code === "slot_budget_frame");
  assert.equal(S.stats("pcb.route").failures, fails0 + 2, "null and spoofed frame-code throws both count as failures");
  gs28.move([1, 0]);
  assert.throws(() => gs28.move([2, 0]), err => err.code === "slot_budget_frame");
  assert.throws(() => gs28.key({}), err => err.code === "slot_budget_frame");
  assert.equal(gs28.hasAction("anything"), false);
  assert.throws(() => gs28.action("anything"), err => err.code === "slot_budget_frame");
  gs28.cancel(); // no-op after frame-breach cancel
  assert.equal(gCancelCount, 1, "cancel is called only once");
  gGuard.dispose();
}

globalThis.__testDone = runAsyncChecks().then(() => {
  S.reset();
  console.log("SHIM-OK slots");
}).catch(err => {
  console.error(err);
  if (typeof process !== "undefined") process.exitCode = 1;
});
