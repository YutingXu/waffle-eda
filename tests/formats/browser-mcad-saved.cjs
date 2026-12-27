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
        // Well clear of R1's footprint, and 0.2 mm from the 5 mm cube that its model is.
        const box = WaffleCollision3D.bodies(d, new Map(H.project().library.map(x => [x.id, x])), {project: H.project()}).list.find(b => b.id === j1.id).box;
        j1.locked = false; j1.x += r1.x + 2.7 - box[0]; j1.y += r1.y + (box[1] + box[4]) / 2;
      }, "Model");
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
      const checked = await WaffleLivePourClient.check(d, H.defs(), P, () => true, {operation: "batch", folder: H.folderProject()});
      out.rules = checked.result.violations.filter(v => v.type === "componentClearance").map(v => [v.title, v.detail]);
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
    const before = await look(s.page);
    assert.equal(before.rules.length, 1, "the model of R1 stands too close to J1");
    assert.match(before.run, /1 rule violation$/);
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
    fs.renameSync(models + "-away", models);
    assert.deepEqual(away, [["online", 0], ["batch", 1, 0, 2], 0], "both checks of bodies say that the model of R1 was not read");
    assert.deepEqual(await checks(), [["online", 0], ["batch", 1, 1, 0], 1]);
    assert.deepEqual((await checks())[1], ["batch", 0, 1, 0]);
    const after = await look(s.page);
    assert.equal(after.held, "undefined", "the open project holds a reference, not the file");
    for (const what of ["files", "job", "panel", "rules", "run", "area"]) assert.deepEqual(after[what], before[what], what + ": a reopened project gives what it gave before the save");
    assert.deepEqual(s.errors, []);
    await s.close();
  } finally {
    await browser.close(); server.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
}
if (require.main === module) main().then(() => console.log("mechanical data of saved projects: ok"), error => { console.error(error); process.exit(1); });
