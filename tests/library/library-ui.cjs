"use strict";
// The library-management dialogs in the real editor (LinkeDOM, integration.cjs): Place › Placeholder…,
// Resolve…, the visual library update review and Library › Check…. Each opens, renders and applies one
// undo step without errors.
const assert = require("node:assert/strict"), fs = require("node:fs");
const {setup} = require("../integration/integration.cjs");

async function run() {
  const {document} = await setup();
  const H = WaffleNavHost, GP = WaffleGenericParts, SW = WaffleSymbolWizard;
  // A dialog by its accessible name: its aria-label, or (a builder dialog) its title.
  const named = d => d.getAttribute("aria-label") || d.querySelector(".ui-dialog-title")?.textContent || "";
  const open = label => { const d = [...document.querySelectorAll("dialog[open]")].find(x => named(x).startsWith(label)); assert.ok(d, "dialog " + label); return d; };
  const button = (d, text) => { const b = [...d.querySelectorAll("button")].find(x => x.textContent.trim() === text); assert.ok(b, "button " + text + " in " + d.getAttribute("aria-label")); return b; };
  const tick = () => new Promise(r => setTimeout(r, 10));

  // Place › Placeholder…: the dialog builds every family's form and preview.
  H.act("generic-placeholder"); await tick();
  const place = open("Place placeholder"), status = () => place.querySelector(".ui-dialog-status")?.textContent || "";
  // Choosing a family rebuilds the rows, so each is found again by its place.
  const families = place.querySelectorAll('[role="radio"]').length;
  assert.ok(families, "the placeholder families are radio rows");
  for (let i = 0; i < families; i++) { const tile = place.querySelectorAll('[role="radio"]')[i]; tile.click(); await tick(); assert.ok(status() && !/Unknown|Cannot/.test(status()), tile.textContent + ": " + status()); }
  button(place, "Cancel").click();

  // A placeholder on the sheet, a real dual op-amp in the library, then Resolve….
  const p = H.project(), sch = p.documents.find(d => d.kind === "schematic");
  let part;
  H.edit(() => { part = GP.place(p, sch, [254, 254], {family: "opamp", params: {units: 2}, package: "SOIC-8"}).part; part.ref = "U77"; }, "Place placeholder");
  const table = SW.detect("Pin\tName\tType\tGate\n1\tOUTA\toutput\tA\n2\t-INA\tinput\tA\n3\t+INA\tinput\tA\n4\tV-\tpower\t\n5\t+INB\tinput\tB\n6\t-INB\tinput\tB\n7\tOUTB\toutput\tB\n8\tV+\tpower\t");
  const real = {...SW.build(SW.pinsOf(table).pins, {layout: "gates", name: "OPA2333", prefix: "U"}).def, id: "opa2333-ui", name: "OPA2333"};
  H.edit(() => { p.library.push(real); }, "Add part");
  WafflePlaceholderUI.resolveDialog(H, part); await tick();
  const res = open("Resolve U77");
  const rows = [...res.querySelectorAll('[role="option"]')], row = rows.find(r => /OPA2333/.test(r.closest(".ui-section").textContent));
  assert.ok(row, "candidates listed: " + rows.map(r => r.closest(".ui-section").textContent).join(" | "));
  row.click(); await tick();
  assert.ok(res.querySelector(".ph-map line"), "matched pins joined by lines");
  const apply = button(res, "Apply");
  assert.equal(apply.disabled, false);
  apply.click(); await tick();
  const live = H.project().documents.flatMap(d => d.items).find(i => i.ref === "U77");
  assert.equal(live.def, "opa2333-ui"); assert.equal(live.resolvedFrom.family, "opamp");

  // Visual update review: a library copy whose pad moved.
  const q = H.project(), def = q.library.find(d => d.id === live.def);
  const lib = {id: "lab-ui", name: "Lab", defs: [{...JSON.parse(JSON.stringify(def)), id: "lab-opa", rev: 2, value: "OPA2333A"}]};
  const ctx = {currentProject: () => H.project(), edit: (fn, label, touched) => H.edit(fn, label, touched), info() {}};
  WaffleLibraryDiff.review(ctx, [{def, lib, src: lib.defs[0]}]); await tick();
  const rev = open("Update OPA2333");
  assert.ok(rev.querySelector("svg.ld-svg"), "the overlay is drawn");
  assert.match(rev.textContent, /U77/);
  button(rev, "Update all designators").click(); await tick();
  assert.equal(H.project().library.find(d => d.id === def.id).value, "OPA2333A");

  // Library › Check….
  WaffleLibraryPanelUI.checkLibrary(ctx); await tick();
  const chk = open("Check project library");
  // The counts are the footer's status: plurals, zero counts left out.
  assert.match(chk.querySelector(".ui-dialog-status").textContent, /^(\d+ (errors?|warnings?|notes?)( · )?)+ in \d+ components?$/);
  button(chk, "Close").click();

  // Inspector pin table distinguishes De Morgan pin.alt views while keeping ordinary parts unchanged.
  const stdPinsTbl = WaffleLibraryInspector.buildPinsTable({symbol: {pins: [{id: "1", number: "1", name: "IN", type: "input"}]}});
  assert.deepEqual([...stdPinsTbl.querySelectorAll("th")].map(th => th.textContent.trim()), ["#", "Name", "Type"]);
  const altPinsTbl = WaffleLibraryInspector.buildPinsTable({
    symbol: {
      alternate: true,
      pins: [
        {id: "1", number: "1", name: "VDD", type: "power"},
        {id: "2", number: "2", name: "Y", type: "output", alt: false},
        {id: "2b", number: "2", name: "Y", type: "output", alt: true}
      ]
    }
  });
  assert.deepEqual([...altPinsTbl.querySelectorAll("th")].map(th => th.textContent.trim()), ["#", "Name", "Type", "View"]);
  assert.deepEqual([...altPinsTbl.querySelectorAll("tbody tr td:last-child")].map(td => td.textContent.trim()), ["Both", "Normal", "De Morgan"]);

  // Altium DbLib wizard: UI layout rules, malformed file notice (no unhandled rejection), and folder-stub materialization.
  const DbLib = await WaffleLazy.need("WaffleLibraryImportDbLib");
  const S = WaffleLibrarySources;
  const kicadSym = fs.readFileSync(__dirname + "/../fixtures/kicad/Lab_Amp.kicad_sym", "utf8");
  const kicadMod = fs.readFileSync(__dirname + "/../fixtures/kicad/Lab_Package.pretty/SOIC-8_Test.kicad_mod", "utf8");
  const dblibFolder = {id: "f-dblib-ui", name: "DbLib KiCad", kind: "memory", root: "DbLib KiCad"};
  const dblibProvider = S.providers.memory(new Map([
    ["Lab_Amp.kicad_sym", {data: kicadSym, mtime: 1}],
    ["Lab_Package.pretty/SOIC-8_Test.kicad_mod", {data: kicadMod, mtime: 1}]
  ]));
  S.addFolder(dblibFolder);
  await S.scan(dblibFolder, {provider: dblibProvider});
  try {
    const pickFile = async (dlg, btnLabel, expectedAccept, name, bytes) => {
      button(dlg, btnLabel).click();
      const inp = [...document.querySelectorAll('input[type="file"]')].at(-1);
      assert.ok(inp, "file input for " + btnLabel);
      assert.equal(inp.accept, expectedAccept);
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      Object.defineProperty(inp, "files", {configurable: true, value: [{name, arrayBuffer: async () => buf}]});
      await inp.onchange();
      await tick();
    };
    const dbDlg = DbLib.openDialog(ctx); await tick();
    assert.equal(open("Import Altium DbLib").getAttribute("aria-label"), "Import Altium DbLib");
    assert.equal(dbDlg.querySelectorAll(".ui-prop-row .ui-row").length, 0, "no .ui-row nested inside propRow");

    await pickFile(dbDlg, "Choose .DbLib…", ".dblib,.svndblib", "bad.DbLib", new Uint8Array([0, 65]));
    assert.equal(dbDlg.querySelector(".ui-notice")?.dataset.tone, "danger");

    await pickFile(dbDlg, "Choose CSV / XLSX…", ".csv,.tsv,.txt,.xlsx", "bad.xlsx", new Uint8Array([1, 2, 3, 4]));
    assert.equal(dbDlg.querySelector(".ui-notice")?.dataset.tone, "danger");

    const tsv = new TextEncoder().encode("Part Number\tLibrary Ref\tFootprint Ref\tValue\nAMP-DB\tOPA_DUAL\tSOIC-8_Test\tOPA_UI\n");
    await pickFile(dbDlg, "Choose CSV / XLSX…", ".csv,.tsv,.txt,.xlsx", "parts.tsv", tsv);
    for (let i = 0; i < 40 && ![...dbDlg.querySelectorAll("tbody .ui-badge")].some(b => /Ready/.test(b.textContent)); i++) await tick();
    assert.match(dbDlg.textContent, /AMP-DB/);
    assert.match(dbDlg.textContent, /Ready/);
    const impBtn = button(dbDlg, "Import 1 component");
    assert.equal(impBtn.disabled, false);
    const beforeLen = H.project().library.length;
    await impBtn.click(); await tick();
    assert.equal(H.project().library.length, beforeLen + 1);
    const added = H.project().library.find(d => d.name === "AMP-DB");
    assert.ok(added, "DbLib imported component from folder stub");
    assert.ok(added.symbol?.shapes?.length > 0 && added.footprint?.pads?.length === 8, "materialized shapes and pads from folder stub");
  } finally {
    await S.removeFolder?.(dblibFolder.id);
  }

  // What a folder component leaves out shows on every route that adds it: the Library panel, the command palette
  // and a drop on the canvas. Each component here takes its footprint by filter.
  const amplifier = kicadSym.slice(kicadSym.indexOf('(symbol "OPA_DUAL"'), kicadSym.indexOf('(symbol "OPA_DUAL_DFN"')).replace("Lab_Package:SOIC-8_Test", "").replace("SOIC*3.9x4.9mm*", "SOIC*");
  const routes = {id: "f-routes", name: "Routes", kind: "memory", root: "Routes"}, names = ["PANEL", "PALETTE", "DROP"];
  S.addFolder(routes);
  await S.scan(routes, {provider: S.providers.memory(new Map([
    ["Lab.kicad_sym", {data: "(kicad_symbol_lib (version 20231120) (generator \"test\")" + names.map(n => amplifier.replaceAll("OPA_DUAL", n)).join("") + ")", mtime: 1}],
    ["Lab_Package.pretty/SOIC-8_Test.kicad_mod", {data: kicadMod, mtime: 1}]]))});
  const butter = WafflePrefs.get("butter.drop");
  try {
    const source = () => S.library("f-routes"), sheet = H.project().documents.find(d => d.kind === "schematic");
    await H.selectDocument(sheet.id);
    const load = name => S.load(source(), source().defs.find(d => d.name === name).id), said = () => document.getElementById("status").textContent;
    const shows = name => assert.match(said(), new RegExp(name + ".*\\. Its footprint .* was chosen by the symbol's footprint filter"));
    const actions = (await WaffleLazy.need("WaffleLibraryDockUI")).createActions({getCtx: () => H, api: WaffleLibrary, project: () => H.project(), currentKind: () => "schematic", getLib: source, getLibs: () => [source()], getDef: () => null, setSelected() {}, guard: () => () => true, render() {}});
    actions.ensureFromSource(source(), await load("PANEL"));
    shows("PANEL added to the project");
    await (await WaffleLazy.need("WafflePaletteActions")).placeLibrary(await load("PALETTE"), {library: source(), context: {host: H, kind: "schematic", docId: sheet.id, point: [100, 100], current: () => true}});
    shows("PALETTE placed");
    WafflePrefs.set("butter.drop", true);
    await WaffleLazy.need("WaffleDropEditor");
    let token;
    const dropped = await load("DROP");
    WaffleDropEditor.offer({isTrusted: true, type: "dragstart", target: document, dataTransfer: {setData(_, id) { token = id; }}}, {kind: "library-part", id: dropped.id}, async () => ({def: dropped, lib: source()}));
    await WaffleDropEditor.reference({isTrusted: true, token}, H, {kind: "sheet", id: sheet.id, point: [120, 120]});
    shows("DROP placed");
  } finally { WafflePrefs.set("butter.drop", butter); await S.removeFolder?.(routes.id); }

  // S3 #7: library-ui.js statusOf() and buildRow() must not serve stale caches when definitionVersion returns null.
  {
    await WaffleLazy.need("WaffleLibraryDockUI");
    const proj = H.project();
    const srcDef = {id: "src-1", name: "UI Before", prefix: "R", value: "10k",
      symbol: {pins: [{number: "1", name: "A", x: -2.54, y: 0}, {number: "2", name: "B", x: 2.54, y: 0}], shapes: []}};
    const testDef = {...JSON.parse(JSON.stringify(srcDef)), id: "s3-ui-def", libraryRef: {library: "s3-src", id: "src-1", hash: WaffleLibrary.defHash(srcDef)}};
    const srcLib = {id: "s3-src", name: "S3 Source", kind: "file", defs: [srcDef]};
    H.edit(() => { proj.library.push(testDef); }, "Add s3-ui-def");
    const origJ = globalThis.WaffleJournal;
    const origSourceList = WaffleLibrary.sourceStore.sources;
    WaffleLibrary.sourceStore.sources = () => [srcLib];
    globalThis.WaffleJournal = new Proxy({}, {get: (_, k) => k === "definitionVersion" ? () => null : origJ[k]});
    const panelCtx = {currentProject: () => H.project(), currentDoc: () => H.doc(), revision: () => H.revision(), edit: (...a) => H.edit(...a), info() {}, place() {}};
    const panel = WaffleLibraryPanelUI.mountPanel(panelCtx);
    document.body.appendChild(panel.node);
    panel.node.hidden = false;
    try {
      panel.source = "project";
      panel.search.value = "UI";
      panel.render();
      assert.ok(panel.node.textContent.includes("UI Before"), "initial row renders UI Before");
      // Mutate testDef in-place while definitionVersion returns null: buildRow & statusOf must refresh!
      testDef.name = "UI After";
      testDef.value = "47k";
      panel.search.value = "UI";
      panel.render();
      assert.ok(panel.node.textContent.includes("UI After"), "buildRow does not reuse stale row when definitionVersion is null");
      // Verify statusOf recomputes: testDef now differs from srcLib, so status badge ("Edited") must appear on re-render.
      const row = panel.node.querySelector('[data-def="s3-ui-def"]');
      const rowMeta = row ? row.textContent + " " + [...row.querySelectorAll("*")].map(n => (n.getAttribute("title") || "") + " " + (n.getAttribute("aria-label") || "")).join(" ") : "";
      assert.ok(row && /edited|✎/i.test(rowMeta), "statusOf recomputes edited status when definitionVersion is null; got: " + rowMeta);
    } finally {
      panel.dispose?.();
      panel.node.remove();
      globalThis.WaffleJournal = origJ;
      WaffleLibrary.sourceStore.sources = origSourceList;
    }
  }
  console.log("PASS library dialogs in the editor: Place Placeholder, Resolve, the visual update review, Check and Import Altium DbLib");
}
require("../support/async-suite.cjs")(run, {exit: true});
