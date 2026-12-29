"use strict";
// A saved project keeps the STEP files of its parts beside it and opens with references to them. Every output and check of a
// reopened project must use the same shapes as before the save; and every mechanical import must leave a project that saves.
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const {StepModel} = require("../support/step-model.cjs");
const ROOT = path.join(__dirname, "../.."), FIXTURE = path.join(ROOT, "tests/fixtures/mcad/native");
// The model of R1: a cube of 5 mm, far higher than what its footprint gives, and a plate 0.5 mm above it.
const cube = (size, at) => { const m = new StepModel(); m.product(m.shape([m.cube(size, at)]), "Body"); return m.text(); };
const TALL = cube(5, [-2.5, -2.5, 0]);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-mcad-saved-"));
  const server = createStaticServer({root: path.join(ROOT, "app"), decode: true, requireFile: true});
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  const project = name => { const to = path.join(dir, name); fs.cpSync(FIXTURE, to, {recursive: true}); return path.join(to, "Board.waffle"); };
  const open = async manifest => {
    host.pick(manifest);
    const s = await host.session();
    s.page.setDefaultTimeout(30000);
    await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f?.hasPresented(f.activeId); });
    await s.page.evaluate(async () => {
      const H = WaffleNavHost, id = H.project().documents.find(d => d.kind === "pcb").id;
      H.selectDocument(id);
      while (!H.folderProject().hasPresented(id)) await new Promise(done => setTimeout(done, 20));
      await WaffleLazy.need(["WaffleMCADPanel", "WaffleSTEP", "WaffleMCADStep", "WaffleCollision3D", "WaffleTranslatorClient", "WaffleDRCView", "WaffleReleaseUI"]);
    });
    return s;
  };
  const save = page => page.evaluate(async () => [await WaffleNavHost.saveProject({all: true}), document.getElementById("status").textContent]);

  try {
    // Every mechanical import leaves a project that saves.
    const tray = fs.readFileSync(path.join(ROOT, "tests/fixtures/mcad/tray.step"));
    for (const action of ["import-enclosure", "import-step-outline", "drop"]) {
      const s = await open(project(action));
      await s.page.evaluate(async ({text, action}) => {
        const H = WaffleNavHost, d = H.doc(), outline = action === "import-step-outline";
        const given = new File([outline ? WaffleSTEP.export(H.project(), d, {components: false}) : text], "case.step");
        const said = () => d.mcad?.enclosure || d.mcad?.inbox || /drawing|outline|match/i.test(document.getElementById("status").textContent);
        if (action === "drop") await H.openFiles([given]);
        else { globalThis.WaffleIO = {...WaffleIO, pickFile: async () => given}; await H.act(action); }
        for (let i = 0; i < 250 && !said(); i++) await new Promise(done => setTimeout(done, 20));
        H.selectDocument(d.id);
        H.edit(() => { d.items.find(i => i.kind === "part").x += 1; }, "Move");
      }, {text: tray.toString(), action});
      const [ok, status] = await save(s.page);
      assert.equal(ok, true, action + " leaves a project that saves: " + status);
      assert.deepEqual(s.errors, []);
      await s.close();
    }

    // R1 gets a model, and the board a clearance rule; saved, and opened in a fresh window.
    const manifest = project("models");
    let s = await open(manifest);
    await s.page.evaluate(text => {
      const H = WaffleNavHost, d = H.doc(), r1 = d.items.find(i => i.ref === "R1"), j1 = d.items.find(i => i.ref === "J1"), res = H.project().library.find(x => x.id === r1.def);
      const rules = structuredClone(WaffleRules.stored(d, H.project()) || WaffleRules.defaults());
      rules.list.push({...WaffleRules.create?.("componentClearance"), id: "cc", type: "componentClearance", name: "Bodies", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: .5, vertical: .5});
      H.edit(() => {
        res.model3d = {file: "tall.step", stepText: text, offset: [0, 0, 0], rotation: [0, 0, 0]};
        res.footprint.bodies3d = [];
        WaffleProjectRules.store(H.project(), d, rules);
        H.project().documents.push(Waffle.sheet("schematic", "Sheet"));
        // Well clear of R1's footprint, and 0.2 mm from the 5 mm cube that its model is.
        const box = WaffleCollision3D.bodies(d, new Map(H.project().library.map(x => [x.id, x])), {project: H.project()}).list.find(b => b.id === j1.id).box;
        j1.locked = false; j1.x += r1.x + 2.7 - box[0]; j1.y += r1.y + (box[1] + box[4]) / 2;
      }, "Model", H.touchedAll);
    }, TALL);
    const look = page => page.evaluate(async plate => {
      const H = WaffleNavHost, d = H.doc(), P = H.project(), r1 = d.items.find(i => i.ref === "R1"), out = {};
      const slot = P.library.find(x => x.id === r1.def).model3d;
      out.held = typeof slot.stepText;
      out.files = {};
      for (const [id, options] of [["step", {}], ["glb", {}], ["altium", {}], ["kicad", {scope: "document", primaryOnly: true}], ["idx", {}], ["idf", {}]]) {
        const made = await WaffleTranslatorClient.export(id, P, {documentId: d.id, deterministic: true, timestamp: "2026-01-01T00:00:00", date: "2026-01-01T00:00:00Z", ...options});
        out.files[id] = [...await Promise.all(made.files.map(async f => f.name + " " + WaffleSHA256.bytes(new Uint8Array(await new Blob([f.bytes ?? f.data ?? f.buffer ?? f.text]).arrayBuffer())))),
          ...(made.details.notes || made.details.warnings || []).filter(n => /R1|model/.test(n))];
      }
      // The output of a job set, made by the release's worker.
      const S = WaffleReleaseSession.open(), set = {name: "3D", outputs: [{id: "s", kind: "step", enabled: true, options: {}}]};
      const made = await S.preview(P, set, {documentId: d.id}).done;
      out.job = made.report.outputs.map(o => [o.status, o.files.map(f => f.bytes), o.warnings, o.translationReports.flatMap(r => r.kinds.map(k => [k.kind, k.kept, k.approximated, k.dropped]))]);
      S.close();
      // The enclosure check of the MCAD panel, against a plate 0.5 mm above the model.
      const M = WaffleMCADStep, enc = M.enclosure(plate, {name: "plate"});
      M.attach(d, enc);
      WaffleMCADPanel.runClearance();
      for (let i = 0; i < 250 && !WaffleMCADPanel.clearance(d); i++) await new Promise(done => setTimeout(done, 20));
      out.panel = WaffleMCADPanel.clearance(d)?.findings.filter(f => f.ref === "R1").map(f => [f.kind, f.distance]);
      M.attach(d, null);
      // The design rule check, in its own worker.
      await WaffleLazy.need("WaffleLivePourClient");
      const checked = await WaffleLivePourClient.check(d, H.defs(), P, () => true, {operation: "batch", folder: H.folderProject()});
      out.rules = checked.result.violations.filter(v => v.type === "componentClearance").map(v => [v.title, v.detail]);
      // api.drc() of a script reads the same shapes.
      await WaffleLazy.need(["WaffleAPICalls", "WaffleEngineCalls"]);
      const called = await WaffleEngineCalls.run("drc", {document: d.id, options: {}, tool: "test"}).done;
      out.called = [called.violations.filter(v => v.type === "componentClearance").map(v => [v.title, v.detail]), called.complete, called.unassessed];
      await WaffleDRCView.run();
      out.run = document.getElementById("status").textContent.replace(/ · [\d.]+ ms.*/, "");
      // Without a rule about bodies, a component keep-out from 3 mm up measures them too.
      H.edit(() => {
        const rules = structuredClone(WaffleRules.stored(d, P)), x = r1.x, y = r1.y;
        rules.list = rules.list.filter(r => !["componentClearance", "componentHeight"].includes(r.type));
        WaffleProjectRules.store(P, d, rules);
        d.items.push({id: "low", kind: "graphic", layer: "Top", keepout: true, points: [[x - 2, y - 2], [x + 2, y - 2], [x + 2, y + 2], [x - 2, y + 2]], fill: true, closed: true, width: 0, mcadKind: "component", mcadZ: [3, null]});
      }, "Low area");
      const low = await WaffleLivePourClient.check(d, H.defs(), P, () => true, {operation: "batch", folder: H.folderProject()});
      out.area = [...low.result.violations, ...low.result.unassessed].filter(v => v.type === "componentArea").map(v => v.title || v.text);
      await H.act("undo");
      return out;
    }, cube(1, [9.5, -10.5, 7.045]));
    // What the panel says has changed since the board was sent to MCAD, and what the worker then sends.
    const sent = (page, mode) => page.evaluate(async mode => {
      const H = WaffleNavHost, d = H.doc(), said = WaffleMCAD.status(H.project(), d).changes_since_baseline;
      const made = await WaffleTranslatorClient.export("idx", H.project(), {documentId: d.id, mode, date: "2026-01-01T00:00:00Z", captureBaseline: true});
      if (mode === "baseline") H.edit(() => { WaffleMCAD.store(d).baseline = made.details.baseline; }, "Baseline", [{doc: d, items: [], fields: ["mcad"]}]);
      return [said?.changed, made.details.stats.changed];
    }, mode);
    await sent(s.page, "baseline");
    assert.deepEqual(await sent(s.page, "changes"), [0, 0]);
    const before = await look(s.page);
    assert.equal(before.rules.length, 1, "the model of R1 stands too close to J1");
    assert.match(before.run, /1 rule violation$/);
    assert.deepEqual(before.called.slice(0, 2), [before.rules, true], "api.drc() finds what Run DRC finds");
    assert.deepEqual(before.panel, [["clearance", .5]], "the plate stands 0.5 mm above the model of R1");
    assert.deepEqual(before.area, ["R1 is in a component keep-out that starts 3 mm above the board"]);
    assert.deepEqual((await save(s.page))[0], true);
    await s.close();
    s = await open(manifest);
    // The files of parts are read by a check of the whole board, once, and not by the online one. One that was away is read by
    // the next check, in the rules' worker and in the MCAD panel.
    const models = path.join(path.dirname(manifest), "models"), checks = () => s.page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc(), P = H.project(), F = H.folderProject(), out = [];
      let reads = 0;
      const folder = {readModel: a => { reads++; return F.readModel(a); }};
      globalThis.heldSession ||= {};
      for (const operation of ["online", "batch"]) {
        const {result} = await WaffleLivePourClient.check(d, H.defs(), P, () => true, {operation, folder}, heldSession);
        out.push([operation, reads, ...(operation === "batch" ? [result.violations.filter(v => v.type === "componentClearance").length, result.unassessed.filter(u => /R1.*not readable/.test(u.text)).length] : [])]);
      }
      const M = await WaffleLazy.need("WafflePartModels"), ask = () => M.meshes(P, d, folder, WaffleSTEPImport, WaffleSTEPJobs), r1 = P.library.find(x => x.model3d?.model);
      await ask().reading;
      out.push(ask().modelMesh(r1.model3d, null)?.parts.length || 0);
      return out;
    });
    await s.page.evaluate(() => WaffleLazy.need(["WaffleLivePourClient", "WaffleSTEPJobs"]));
    fs.renameSync(models, models + "-away");
    const away = await checks();
    // An open 3D view says so too, and asks for the file again when the collisions are switched on again.
    const collisions = (how, test) => s.page.evaluate(async ([how, test]) => {
      const H = WaffleNavHost, line = () => document.querySelector(".v3d-hud")?.textContent || "";
      if (how === "open") { H.act("view-3d"); for (let i = 0; i < 400 && !line(); i++) await new Promise(r => setTimeout(r, 50)); H.act("view3d-collisions"); }
      if (how === "switch") { H.act("view3d-collisions"); H.act("view3d-collisions"); }
      for (let i = 0; i < 200 && !new RegExp(test).test(line()); i++) await new Promise(r => setTimeout(r, 50));
      return line();
    }, [how, test]);
    assert.match(await collisions("open", "omitted[^]*not fully checked|not fully checked[^]*omitted"), /not fully checked/);
    fs.renameSync(models + "-away", models);
    assert.doesNotMatch(await collisions("switch", "(?:collision|clearance)(?![^]*not fully checked)"), /not fully checked|omitted/);
    await s.page.evaluate(() => WaffleNavHost.act("view-3d"));
    assert.deepEqual(away, [["online", 0], ["batch", 1, 0, 2], 0], "both checks of bodies say that the model of R1 was not read");
    assert.deepEqual(await checks(), [["online", 0], ["batch", 1, 1, 0], 1]);
    assert.deepEqual((await checks())[1], ["batch", 0, 1, 0]);
    const after = await look(s.page);
    assert.equal(after.held, "undefined", "the open project holds a reference, not the file");
    for (const what of ["files", "job", "panel", "rules", "called", "run", "area"]) assert.deepEqual(after[what], before[what], what + ": a reopened project gives what it gave before the save");
    // Its file is the one that was sent. Another of the same name is a change.
    assert.deepEqual(await sent(s.page, "changes"), [0, 0]);
    await s.page.evaluate(text => {
      const H = WaffleNavHost, res = H.project().library.find(x => x.model3d?.model);
      H.edit(() => { res.model3d = {file: "tall.step", stepText: text, offset: [0, 0, 0], rotation: [0, 0, 0]}; }, "Model");
    }, cube(8, [-4, -4, 0]));
    assert.deepEqual(await sent(s.page, "changes"), [1, 1]);
    assert.deepEqual(s.errors, []);
    await s.close();
    // While the files of parts are read for the enclosure check, the user goes to another tab, and stays there.
    s = await open(manifest);
    assert.deepEqual(await s.page.evaluate(async plate => {
      const H = WaffleNavHost, d = H.doc(), project = await H.folderProject().requireClosure({purpose: "project"});
      WaffleMCADStep.attach(d, WaffleMCADStep.enclosure(plate, {name: "plate"}));
      const at = WaffleMCADPanel.runClearance();
      H.selectDocument(project.documents.find(x => x.kind === "schematic").id);
      for (let i = 0; i < 250 && !WaffleMCADPanel.clearance(d); i++) await new Promise(done => setTimeout(done, 20));
      return [at, WaffleMCADPanel.clearance(d)?.findings.filter(f => f.ref === "R1").length, H.doc().kind];
    }, cube(1, [9.5, -10.5, 7.045])), [null, 1, "schematic"]);
    assert.deepEqual(s.errors, []);
    await s.close();
    await moved({project, open, save, host});
  } finally {
    await browser.close(); server.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
}
// A part with a STEP body, copied from an Altium board into a project, raised, and copied on to another project.
async function moved({project, open, save, host}) {
  // Into the project of this manifest, with the app's own commands; what the status line says once the part stands.
  const paste = async (page, manifest, at) => {
    host.pick(manifest);
    await page.evaluate(() => { WaffleNavHost.act("open"); });
    const there = () => page.evaluate(() => { const f = WaffleNavHost.folderProject(); return WaffleNavHost.project() !== pasteFrom.deref() && !!f?.hasPresented(f.activeId) && /^Opened /.test(document.getElementById("status").textContent); });
    for (const end = Date.now() + 30000; !await there(); await page.waitForTimeout(50)) {
      assert.ok(Date.now() < end, "the other project opens");
      const leave = page.locator("dialog[open] button").filter({hasText: /don.t save|discard/i}).first();
      if (await leave.isVisible()) await leave.click();
    }
    const [x, y] = await page.evaluate(async at => {
      const H = WaffleNavHost, id = H.project().documents.find(d => d.kind === "pcb").id;
      H.selectDocument(id);
      while (!H.folderProject().hasPresented(id)) await new Promise(done => setTimeout(done, 20));
      H.canvas().focus(); await H.act("paste");
      for (let i = 0; i < 250 && H.tool() !== "paste"; i++) await new Promise(done => setTimeout(done, 20));
      const box = H.canvas().getBoundingClientRect(), [sx, sy] = H.view().worldToScreen(at);
      return [box.left + sx, box.top + sy];
    }, at);
    await page.mouse.move(x - 5, y - 5); await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.up();
    await page.waitForFunction(() => WaffleNavHost.tool() !== "paste");
    return page.evaluate(() => document.getElementById("status").textContent);
  };
  const copy = page => page.evaluate(async () => {
    const H = WaffleNavHost, part = H.doc().items.find(i => i.bodies3d?.some(b => b.type === "step"));
    globalThis.pasteFrom = new WeakRef(H.project());
    H.select([part.id], part.id); await H.act("copy");
  });
  const raise = page => page.evaluate(async () => {
    const H = WaffleNavHost, d = H.doc(), part = d.items.find(i => i.bodies3d);
    if (part.locked) H.edit(() => { part.locked = false; }, "Unlock");
    await WaffleLazy.need("WaffleView3DEdit");
    return WaffleView3DEdit.setPartStandoff({doc: d, project: H.project(), edit: (...a) => H.edit(...a)}, new Set([part.id]), 1, {absolute: false}).ok;
  });
  const top = page => page.evaluate(async () => {
    const H = WaffleNavHost, d = H.doc(), P = H.project(), {ref, bodies3d} = d.items.find(i => i.bodies3d), left = bodies3d.filter(b => b.type === "step").length;
    const made = await WaffleTranslatorClient.export("step", P, {documentId: d.id, deterministic: true, timestamp: "2026-01-01T00:00:00"});
    return [left, (made.details.notes || []).filter(n => n.includes(ref + ":")), WaffleSHA256.bytes(new Uint8Array(await new Blob([made.files[0].bytes ?? made.files[0].data ?? made.files[0].text]).arrayBuffer()))];
  });
  const manifest = project("pasted");
  let s = await open(project("source"));
  await s.page.evaluate(async bytes => {
    const H = WaffleNavHost, was = H.project();
    H.openFiles([new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], "PiDP11IOExpander.PcbDoc")]);
    while (H.project() === was || H.doc()?.kind !== "pcb" || !H.doc().items.length) await new Promise(done => setTimeout(done, 20));
  }, fs.readFileSync(path.join(ROOT, "tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc")).toString("base64"));
  await copy(s.page);
  assert.equal(await paste(s.page, manifest, [33, 33]), "1 placed");
  assert.equal(await raise(s.page), true);
  const shape = await top(s.page);
  assert.ok(shape[0] > 0); assert.deepEqual(shape[1], []);
  // A block that is placed from its dialog brings the STEP files of its bodies too.
  const block = await s.page.evaluate(async () => {
    await WaffleLazy.need("WaffleBlocks");
    const H = WaffleNavHost, P = H.project(), fresh = Waffle.sheet("pcb", "Other"), click = text => [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === text).click();
    const made = WaffleBlocks.capture(H.doc(), H.defs(), [-500, -500], [500, 500], "All");
    const placed = Promise.withResolvers();
    await WaffleBlocks.open({project: {...P, library: [...P.library], layoutBlocks: [made]}, doc: fresh, defs: H.defs(), info: text => placed.reject(Error(text)), placePlan(plan) { plan.commit([0, 0]); placed.resolve(); }});
    click("Place"); click("Choose position"); await placed.promise;
    return [fresh.items.flatMap(i => i.bodies3d || []).filter(b => b.type === "step").map(b => b.modelId), (fresh.bodyModels || []).map(m => [m.id, !!(m.stepText || m.zlib)])];
  });
  assert.deepEqual(block[1], [...new Set(block[0])].map(id => [id, true])); assert.ok(block[0].length);
  assert.deepEqual((await save(s.page))[0], true, "a pasted and raised STEP body saves");
  assert.deepEqual(s.errors, []); await s.close();
  s = await open(manifest);
  assert.deepEqual(await top(s.page), shape, "the reopened project has the shape of before the save");
  assert.equal(await raise(s.page), true);
  assert.deepEqual((await save(s.page))[0], true, "raised after a save");
  // Only this project's folder has the file: the paste into another says so.
  await copy(s.page);
  const onward = project("onward"), said = await paste(s.page, onward, [33, 33]);
  assert.match(said, /^1 placed\. 3D models left behind in the folder of the project the parts come from: \S.*\.$/);
  assert.deepEqual((await save(s.page))[0], true);
  // Nor does that project refer to the file: one that names a file it lacks is refused by every reader that wants it whole.
  const board = fs.readFileSync(path.join(path.dirname(onward), "Board.wpcb"), "utf8");
  assert.match(board, /"kind":"modelAlias"/); assert.doesNotMatch(board, /"mediaType":"model\/step"/);
  assert.deepEqual(s.errors, []); await s.close();
}
if (require.main === module) main().then(() => console.log("mechanical data of saved projects: ok"), error => { console.error(error); process.exit(1); });
