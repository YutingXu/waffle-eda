"use strict";
// The 3D models that a KiCad board names, as a user meets them: the board opens with bodies drawn from the footprints and a line
// that says why, the folder is chosen in the dialog, the 3D view then has the models, and the STEP file has the same ones. A release
// that is already open, and a full check after another folder or another file at the path, have the files that are there now.
// The chosen folders are the browser's own private ones, so that no system window opens. SHOTS=<folder> keeps pictures.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {openDocument} = require("../support/open-document.cjs");
const {StepModel} = require("../support/step-model.cjs");
const box = size => { const m = new StepModel(); m.product(m.shape([m.cube(size, [-size / 2, -size / 2, 0])]), "Body"); return m.text(); };
const model = (file, z) => `(model "${file}" (offset (xyz 0 0 ${z})) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`;
const print = (ref, x, models) => `(footprint "Own:Part" (layer "F.Cu") (uuid "0000000${ref.slice(1)}-0000-4000-8000-000000000000") (at ${x} 20) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS"))
  (pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu") (uuid "0000000${ref.slice(1)}-0000-4000-8000-000000000001")) ${models})`;
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (gr_rect (start 0 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-4000-8000-0000000000aa"))
  ${print("U1", 15, model("${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.wrl", 0) + model("${KIPRJMOD}/parts/lid.step", 6))} ${print("U2", 40, model("${KICAD8_3DMODEL_DIR}/Own.3dshapes/gone.step", 0))})`;

module.exports = async function kicadModels(browser) {
  const server = createStaticServer({root: path.join(__dirname, "../../app"), decode: true, requireFile: true});
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, acceptDownloads: true}), page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(30000);
  const shot = name => process.env.SHOTS && page.screenshot({path: path.join(process.env.SHOTS, name + ".png")});
  const hud = () => page.locator(".v3d-hud:visible").textContent();
  try {
    await page.goto("http://127.0.0.1:" + server.address().port + "/index.html");
    await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
    await page.evaluate(async ({board, body, lid}) => {
      const root = await navigator.storage.getDirectory();
      const put = async (folders, name, text) => {
        let at = root; for (const f of folders) at = await at.getDirectoryHandle(f, {create: true});
        const out = await (await at.getFileHandle(name, {create: true})).createWritable(); await out.write(text); await out.close();
      };
      await put(["3dmodels", "Own.3dshapes"], "body.step", body); await put(["own-project", "parts"], "lid.step", lid);
      globalThis.showDirectoryPicker = () => root.getDirectoryHandle(globalThis.folderToPick);
      await WaffleNavHost.openFiles([new File([board], "Own.kicad_pcb")]);
    }, {board: BOARD, body: box(5), lid: box(3)});
    await page.waitForFunction(() => WaffleNavHost.project()?.documents.some(d => d.kind === "pcb"));
    await openDocument(page, {kind: "pcb"});
    await page.evaluate(() => WaffleNavHost.act("view-3d"));
    await page.waitForFunction(() => /KiCad 3D models were not found/.test(document.querySelector(".v3d-hud")?.textContent));
    assert.match(await hud(), /3 KiCad 3D models were not found\. No folder is chosen for KICAD8_3DMODEL_DIR under KiCad 3D model folders\..*Bodies drawn from the footprints stand in for them\./);
    await shot("1-no-folder");

    // A release that is open before the folders are chosen.
    await page.evaluate(async () => { for (const n of ["WaffleOutputJobs", "WaffleReleaseUI"]) await WaffleLazy.need(n); globalThis.release = WaffleReleaseSession.open(); });
    const lost = () => page.evaluate(async () => {
      const set = {id: "s", name: "S", folder: "", outputs: [{id: "o", kind: "step", enabled: true, options: {format: "step", copper: false, silkscreen: false}}]};
      const r = await release.preview(WaffleNavHost.project(), set, {}).done;
      const text = JSON.stringify(r, (k, v) => v instanceof Uint8Array || typeof v === "string" && v.length > 4000 ? undefined : v);
      return ["body.step", "lid.step", "gone.step"].filter(f => text.includes(f + " was not found"));
    });
    assert.deepEqual(await lost(), ["body.step", "gone.step"], "a part gives its first reason");

    // The folders, chosen as a user does.
    await page.evaluate(async () => (await WaffleLazy.need("WaffleLibrarySourcesUI")).modelFolders());
    const dialog = page.getByRole("dialog", {name: "KiCad 3D model folders"}), choose = async (folder, variable) => {
      await page.evaluate(name => { globalThis.folderToPick = name; }, folder);
      await dialog.getByRole("textbox", {name: "Path variable"}).fill(variable);
      await dialog.getByRole("button", {name: "Choose folder…", exact: true}).click();
    };
    await choose("3dmodels", "KICAD10_3DMODEL_DIR");
    await dialog.getByRole("listitem").filter({hasText: "KICAD10_3DMODEL_DIR"}).waitFor();
    await choose("own-project", "kiprjmod");
    await dialog.getByRole("listitem").filter({hasText: "KIPRJMOD (this project)"}).waitFor();
    await shot("2-folders");
    await dialog.getByRole("button", {name: "Close", exact: true}).last().click();
    await dialog.waitFor({state: "detached"});
    await page.waitForFunction(() => /A body drawn from the footprint stands in for it\./.test(document.querySelector(".v3d-hud")?.textContent));
    assert.match(await hud(), /^There is no such file in the folder 3dmodels\. The KiCad 3D model \S+gone\.step was not found\./);
    await shot("3-models");

    // The STEP file: the body and the lid of U1, a footprint body for U2, and the missing file by name.
    const made = await page.evaluate(async () => {
      const H = WaffleNavHost, C = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
      const r = await C.export("step", H.project(), {documentId: H.doc().id, copper: false, silkscreen: false}), f = r.files[0];
      await WaffleLazy.need("WaffleSTEPImport");
      return {box: WaffleSTEPImport.ensure(f.text ?? new TextDecoder().decode(f.bytes ?? f.data)).bbox, notes: r.details.notes || r.details.warnings, saved: JSON.stringify(H.project()).includes("ISO-10303-21")};
    });
    assert.ok(Math.abs(made.box[5] - (1.6 + 6 + 3)) < .1, "the lid stands 6 mm over the board: " + made.box);
    assert.ok(made.notes.some(n => /U2.*gone\.step was not found/.test(n)) && !made.notes.some(n => /lid|body\.step/.test(n)), made.notes.join("\n"));
    assert.equal(made.saved, false, "the project keeps the names, not the files");
    assert.deepEqual(await lost(), ["gone.step"], "the open release has the files too");
    await page.evaluate(() => release.close());

    // A full check of a height rule: the lid is 9 mm up here, 26 mm in another folder, and then another file is saved there.
    await page.evaluate(async () => {
      for (const n of ["WaffleRules", "WaffleLivePourClient"]) await WaffleLazy.need(n);
      const H = WaffleNavHost, d = H.doc();
      H.edit(() => {
        const rules = structuredClone(WaffleRules.stored(d, H.project())); rules.list = rules.list.filter(r => r.type !== "componentHeight");
        rules.list.push({id: "h", type: "componentHeight", name: "Height", comment: "", enabled: true, priority: 1, scope: structuredClone(rules.list[0].scope), min: 0, max: 12});
        WaffleProjectRules.store(H.project(), d, rules);
      }, "rule");
    });
    const high = () => page.evaluate(async () => { await WaffleDRCView.run(); return WaffleDRCView.violations(WaffleNavHost.doc().id).filter(v => v.type === "componentHeight").length; });
    const put = (folder, text) => page.evaluate(async ([folder, text]) => {
      const root = await navigator.storage.getDirectory(), at = await (await root.getDirectoryHandle(folder, {create: true})).getDirectoryHandle("parts", {create: true});
      const out = await (await at.getFileHandle("lid.step", {create: true})).createWritable(); await out.write(text); await out.close();
    }, [folder, text]);
    assert.equal(await high(), 0);
    await put("other-project", box(20));
    await page.evaluate(async () => { globalThis.folderToPick = "other-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    assert.equal(await high(), 1, "the file of the folder that is chosen now");
    await page.evaluate(async () => { globalThis.folderToPick = "own-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    assert.equal(await high(), 0, "back to the first folder");
    await page.evaluate(async () => { globalThis.folderToPick = "other-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    assert.equal(await high(), 1, "tall again before replacing in place");
    await put("other-project", box(3)); assert.equal(await high(), 0, "the file that is at the path now");

    // Online Component Height (without any Component Clearance rule) updates when the KiCad model folder changes.
    await put("other-project", box(20));
    const waitHeights = (want, label) => page.waitForFunction(want => {
      const d = WaffleNavHost.doc();
      if (WaffleDRCView.status() !== null || WaffleDRCView.unchecked()?.busy) return false;
      return WaffleDRCView.violations(d.id).filter(v => v.type === "componentHeight").length === want;
    }, want).catch(async e => {
      const snap = await page.evaluate(() => {
        const d = WaffleNavHost.doc();
        return {status: WaffleDRCView.status(), unchecked: WaffleDRCView.unchecked(), heights: WaffleDRCView.violations(d.id).filter(v => v.type === "componentHeight").length};
      });
      throw Error(label + ": " + JSON.stringify(snap) + " (" + e.message + ")");
    });
    await page.evaluate(async () => { globalThis.folderToPick = "own-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    await waitHeights(0, "online height initial clear");
    await page.evaluate(async () => { globalThis.folderToPick = "other-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    await waitHeights(1, "online height after switching to tall model folder");
    await page.evaluate(async () => { globalThis.folderToPick = "own-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    await waitHeights(0, "online height after switching back to short model folder");

    // Online Component Clearance follows a KiCad model folder change without running Batch DRC.
    const wide = (() => { const m = new StepModel(); m.product(m.shape([m.cube(60, [-30, -30, -6])]), "Body"); return m.text(); })();
    await put("other-project", wide);
    await page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc();
      H.edit(() => {
        const rules = structuredClone(WaffleRules.stored(d, H.project()));
        rules.list = rules.list.filter(r => r.type !== "componentClearance");
        rules.list.push({id: "cc", type: "componentClearance", name: "Bodies", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: 0.5, vertical: 0.5});
        WaffleProjectRules.store(H.project(), d, rules);
      }, "clearance rule");
    });
    const waitBodies = (want, label) => page.waitForFunction(want => {
      const d = WaffleNavHost.doc();
      if (WaffleDRCView.status() !== null || WaffleDRCView.unchecked()?.busy) return false;
      const n = WaffleChecks.violations({doc: d.id, source: "drc-net"}).filter(v => v.raw?.type === "componentClearance").length;
      return n === want;
    }, want).catch(async e => {
      const snap = await page.evaluate(() => {
        const d = WaffleNavHost.doc();
        return {status: WaffleDRCView.status(), unchecked: WaffleDRCView.unchecked(), cc: WaffleChecks.violations({doc: d.id, source: "drc-net"}).filter(v => v.raw?.type === "componentClearance").map(v => v.message)};
      });
      throw Error(label + ": " + JSON.stringify(snap) + " (" + e.message + ")");
    });
    await waitBodies(0, "initial clear");
    await page.evaluate(async () => { globalThis.folderToPick = "other-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    await waitBodies(1, "after switching to wide model folder");
    await page.evaluate(async () => { globalThis.folderToPick = "own-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    await waitBodies(0, "after switching back to small model folder");

    // Background PCB tab: changing KiCad model folders while viewing a schematic updates Component Clearance on return.
    await page.evaluate(async () => {
      const H = WaffleNavHost, p = H.project();
      p.documents.push(Waffle.sheet("schematic", "Sheet"));
      await H.replaceProject(p, {force: true, dirty: false});
      H.selectDocument(p.documents.find(d => d.kind === "pcb").id);
    });
    await waitBodies(0, "background-tab setup clear");
    await page.evaluate(async () => {
      const H = WaffleNavHost, p = H.project();
      H.selectDocument(p.documents.find(d => d.kind === "schematic").id);
      await new Promise(done => setTimeout(done, 150));
      globalThis.folderToPick = "other-project";
      await WaffleKiCadModels.choose("KIPRJMOD", p.id);
      await new Promise(done => setTimeout(done, 150));
      H.selectDocument(p.documents.find(d => d.kind === "pcb").id);
    });
    await waitBodies(1, "background PCB tab after switching to wide model folder");
    await page.evaluate(async () => { globalThis.folderToPick = "own-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    await waitBodies(0, "background PCB tab after switching back to small model folder");

    // Online DRC off: changing KiCad model folders never throws or spawns a worker, and invalidates Batch DRC.
    const offCheck = await page.evaluate(async () => {
      const OrigWorker = globalThis.Worker;
      let spawned = 0;
      globalThis.Worker = function (...args) { spawned++; return new OrigWorker(...args); };
      try {
        WaffleDRCView.setEnabled(false);
        globalThis.folderToPick = "other-project";
        await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id);
        return spawned;
      } finally { globalThis.Worker = OrigWorker; }
    });
    assert.equal(offCheck, 0, "changing model folders with Online DRC off must not spawn a worker");
    await page.evaluate(async () => {
      globalThis.folderToPick = "own-project";
      await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id);
      await WaffleDRCView.run();
    });
    assert.equal(await page.evaluate(() => WaffleChecks.meta(WaffleNavHost.doc().id, "drc-net")?.batch), true, "batch DRC current before folder change");
    await page.evaluate(async () => { globalThis.folderToPick = "other-project"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id); });
    const invalidated = await page.evaluate(() => ({
      batch: WaffleChecks.meta(WaffleNavHost.doc().id, "drc-net")?.batch,
      staleNote: !!document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision.")
    }));
    assert.deepEqual(invalidated, {batch: false, staleNote: true}, "folder change invalidates batch DRC with Online DRC off");

    // Online DRC off from the start (WaffleDRCBodiesLive unloaded, Height-only batch DRC): folder change invalidates batch DRC.
    const offContext = await browser.newContext({viewport: {width: 1280, height: 900}}), offPage = await offContext.newPage();
    offPage.on("pageerror", e => errors.push(e.message));
    offPage.setDefaultTimeout(30000);
    try {
      await offPage.goto("http://127.0.0.1:" + server.address().port + "/index.html");
      await offPage.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
      const offBatch = await offPage.evaluate(async ({board, small, tall}) => {
        const root = await navigator.storage.getDirectory();
        const putFile = async (folders, name, text) => {
          let at = root; for (const f of folders) at = await at.getDirectoryHandle(f, {create: true});
          const out = await (await at.getFileHandle(name, {create: true})).createWritable(); await out.write(text); await out.close();
        };
        await putFile(["off-small", "parts"], "lid.step", small); await putFile(["off-tall", "parts"], "lid.step", tall);
        globalThis.showDirectoryPicker = () => root.getDirectoryHandle(globalThis.folderToPick);
        await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleProjectRules", "WaffleKiCadModels"]);
        WaffleDRCView.setEnabled(false);
        await WaffleNavHost.openFiles([new File([board], "Own.kicad_pcb")]);
        const H = WaffleNavHost, d = H.project().documents.find(x => x.kind === "pcb");
        H.selectDocument(d.id);
        H.edit(() => {
          const rules = structuredClone(WaffleRules.stored(d, H.project()));
          rules.list = [{id: "h", type: "componentHeight", name: "Height", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, min: 0, max: 12}];
          WaffleProjectRules.store(H.project(), d, rules);
        }, "height rule");
        globalThis.folderToPick = "off-small";
        await WaffleKiCadModels.choose("KIPRJMOD", H.project().id);
        await WaffleDRCView.run();
        const before = {bodiesLive: !!globalThis.WaffleDRCBodiesLive, batch: WaffleChecks.meta(d.id, "drc-net")?.batch};
        globalThis.folderToPick = "off-tall";
        await WaffleKiCadModels.choose("KIPRJMOD", H.project().id);
        return {before, after: {batch: WaffleChecks.meta(d.id, "drc-net")?.batch, staleNote: !!document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision.")}};
      }, {board: BOARD, small: box(3), tall: box(20)});
      assert.deepEqual(offBatch, {before: {bodiesLive: false, batch: true}, after: {batch: false, staleNote: true}},
        "folder change invalidates Height-only batch DRC when WaffleDRCBodiesLive is unloaded");
    } finally { await offContext.close(); }

    // Multi-model board: replacing a second linked KiCad model in place during Batch DRC must not drop earlier untouched models
    // (tested with Online DRC both off and on).
    const multiBoard = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
      (gr_rect (start 0 0) (end 70 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-4000-8000-0000000000ab"))
      ${print("U1", 15, model("${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step", 0))}
      ${print("U3", 25, model("${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step", 0))}
      ${print("U2", 55, model("${KIPRJMOD}/parts/lid.step", 0))})`;
    for (const online of [false, true]) {
      const mCtx = await browser.newContext({viewport: {width: 1280, height: 900}}), mPage = await mCtx.newPage();
      mPage.on("pageerror", e => errors.push(e.message));
      mPage.setDefaultTimeout(30000);
      try {
        await mPage.goto("http://127.0.0.1:" + server.address().port + "/index.html");
        await mPage.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
        const multiRes = await mPage.evaluate(async ({board, body15, lid4, lid3, online}) => {
          const root = await navigator.storage.getDirectory();
          const putFile = async (folders, name, text) => {
            let at = root; for (const f of folders) at = await at.getDirectoryHandle(f, {create: true});
            const out = await (await at.getFileHandle(name, {create: true})).createWritable(); await out.write(text); await out.close();
          };
          await putFile(["multi-3d", "Own.3dshapes"], "body.step", body15);
          await putFile(["multi-proj", "parts"], "lid.step", lid4);
          globalThis.showDirectoryPicker = () => root.getDirectoryHandle(globalThis.folderToPick);
          await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleProjectRules", "WaffleKiCadModels"]);
          WaffleDRCView.setEnabled(online);
          await WaffleNavHost.openFiles([new File([board], "Multi.kicad_pcb")]);
          const H = WaffleNavHost, d = H.project().documents.find(x => x.kind === "pcb");
          H.selectDocument(d.id);
          H.edit(() => {
            const rules = structuredClone(WaffleRules.stored(d, H.project()));
            rules.list = [
              {id: "h", type: "componentHeight", name: "Height", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, min: 0, max: 12},
              {id: "cc", type: "componentClearance", name: "Bodies", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: 0.5, vertical: 0.5}
            ];
            WaffleProjectRules.store(H.project(), d, rules);
          }, "multi rules");
          globalThis.folderToPick = "multi-3d"; await WaffleKiCadModels.choose("KICAD8_3DMODEL_DIR", H.project().id);
          globalThis.folderToPick = "multi-proj"; await WaffleKiCadModels.choose("KIPRJMOD", H.project().id);
          const snap = () => ({
            heights: WaffleDRCView.violations(d.id).filter(v => v.type === "componentHeight").length,
            cc: WaffleChecks.violations({doc: d.id, source: "drc-net"}).filter(v => v.raw?.type === "componentClearance").length,
            batchMeta: WaffleChecks.meta(d.id, "drc-net")?.batch,
            missingNote: !!document.querySelector(".msg-list")?.textContent.includes("3D model missing or not readable")
          });
          await WaffleDRCView.run();
          const first = snap();
          await putFile(["multi-proj", "parts"], "lid.step", lid3);
          await WaffleDRCView.run();
          const second = snap();
          return {first, second};
        }, {board: multiBoard, body15: box(15), lid4: box(4), lid3: box(3), online});
        assert.deepEqual(multiRes.first, {heights: 2, cc: 1, batchMeta: true, missingNote: false}, `multi-model initial batch DRC (online=${online})`);
        assert.deepEqual(multiRes.second, {heights: 2, cc: 1, batchMeta: true, missingNote: false}, `multi-model after in-place lid.step replacement (online=${online})`);
        if (online) {
          await mPage.waitForFunction(() => {
            const d = WaffleNavHost.doc();
            return WaffleDRCView.status() === null && !WaffleDRCView.unchecked()?.busy &&
              WaffleDRCView.violations(d.id).filter(v => v.type === "componentHeight").length === 2;
          });
        }
      } finally { await mCtx.close(); }
    }

    // Changing KiCad 3D model folders while Batch DRC is in flight must not publish the stale pre-change result as current.
    const inFlightBoard = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
      (gr_rect (start 0 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-4000-8000-0000000000ac"))
      ${print("U1", 15, model("${KIPRJMOD}/parts/lid.step", 0))}
      ${print("U2", 30, model("${KIPRJMOD}/parts/lid.step", 0))})`;
    const fCtx = await browser.newContext({viewport: {width: 1280, height: 900}}), fPage = await fCtx.newPage();
    fPage.on("pageerror", e => errors.push(e.message));
    fPage.setDefaultTimeout(30000);
    try {
      await fPage.goto("http://127.0.0.1:" + server.address().port + "/index.html");
      await fPage.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
      const inFlightRes = await fPage.evaluate(async ({board, small, big}) => {
        const root = await navigator.storage.getDirectory();
        const putFile = async (folders, name, text) => {
          let at = root; for (const f of folders) at = await at.getDirectoryHandle(f, {create: true});
          const out = await (await at.getFileHandle(name, {create: true})).createWritable(); await out.write(text); await out.close();
        };
        await putFile(["inflight-small", "parts"], "lid.step", small);
        await putFile(["inflight-big", "parts"], "lid.step", big);
        globalThis.showDirectoryPicker = () => root.getDirectoryHandle(globalThis.folderToPick);
        await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleProjectRules", "WaffleKiCadModels"]);
        WaffleDRCView.setEnabled(false);
        await WaffleNavHost.openFiles([new File([board], "InFlight.kicad_pcb")]);
        const H = WaffleNavHost, d = H.project().documents.find(x => x.kind === "pcb");
        H.selectDocument(d.id);
        H.edit(() => {
          const rules = structuredClone(WaffleRules.stored(d, H.project()));
          rules.list = [{id: "cc", type: "componentClearance", name: "Bodies", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: 0.5, vertical: 0.5}];
          WaffleProjectRules.store(H.project(), d, rules);
        }, "inflight rule");
        globalThis.folderToPick = "inflight-small"; await WaffleKiCadModels.choose("KIPRJMOD", H.project().id);
        const origPost = Worker.prototype.postMessage;
        let triggered = false, switchDone = null;
        Worker.prototype.postMessage = function (msg, ...rest) {
          if (!triggered && msg?.type === "drc" && msg.operation === "batch") {
            triggered = true;
            const origMsg = this.onmessage;
            globalThis.folderToPick = "inflight-big";
            switchDone = WaffleKiCadModels.choose("KIPRJMOD", H.project().id);
            this.onmessage = function (ev) {
              if (ev.data?.type === "result" && ev.data.id === msg.id) {
                this.onmessage = origMsg;
                switchDone.then(() => origMsg.call(this, ev));
                return;
              }
              return origMsg.call(this, ev);
            };
          }
          return origPost.call(this, msg, ...rest);
        };
        try {
          await WaffleDRCView.run();
          if (switchDone) await switchDone;
        } finally { Worker.prototype.postMessage = origPost; }
        return {
          triggered,
          cc: WaffleChecks.violations({doc: d.id, source: "drc-net"}).filter(v => v.raw?.type === "componentClearance").length,
          batchMeta: WaffleChecks.meta(d.id, "drc-net")?.batch,
          staleNote: !!document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision.")
        };
      }, {board: inFlightBoard, small: box(4), big: box(20)});
      assert.deepEqual(inFlightRes, {triggered: true, cc: 1, batchMeta: true, staleNote: false},
        "folder change during in-flight batch DRC retries and publishes the post-change violation instead of stale 0 violations");
    } finally { await fCtx.close(); }

    // Cross-alias in-place replacement: two path-variable aliases resolving to the same file must both be dropped and updated
    // under Online DRC + WaffleKiCadModels.look() and Batch DRC, while an unrelated linked model stays cached.
    const aliasBoard = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
      (gr_rect (start 0 0) (end 100 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-4000-8000-0000000000ad"))
      ${print("U1", 15, model("${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step", 0))}
      ${print("U3", 25, model("${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step", 0))}
      ${print("U2", 55, model("${KISYS3DMOD}/Own.3dshapes/body.step", 0))}
      ${print("U4", 80, model("${KIPRJMOD}/parts/lid.step", 0))})`;
    const aCtx = await browser.newContext({viewport: {width: 1280, height: 900}}), aPage = await aCtx.newPage();
    aPage.on("pageerror", e => errors.push(e.message));
    aPage.setDefaultTimeout(30000);
    try {
      await aPage.goto("http://127.0.0.1:" + server.address().port + "/index.html");
      await aPage.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
      const waitAliasSettled = () => aPage.waitForFunction(() => {
        const d = WaffleNavHost.doc();
        return !!d && !!globalThis.WaffleDRCBodiesLive && WaffleDRCView.status() === null && WaffleDRCView.unchecked() === null;
      });
      await aPage.evaluate(async ({board, small, lid}) => {
        const root = await navigator.storage.getDirectory();
        const putFile = async (folders, name, text) => {
          let at = root; for (const f of folders) at = await at.getDirectoryHandle(f, {create: true});
          const out = await (await at.getFileHandle(name, {create: true})).createWritable(); await out.write(text); await out.close();
        };
        await putFile(["alias-3d", "Own.3dshapes"], "body.step", small);
        await putFile(["alias-proj", "parts"], "lid.step", lid);
        globalThis.showDirectoryPicker = () => root.getDirectoryHandle(globalThis.folderToPick);
        await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleProjectRules", "WaffleKiCadModels"]);
        WaffleDRCView.setEnabled(true);
        await WaffleNavHost.openFiles([new File([board], "Alias.kicad_pcb")]);
        const H = WaffleNavHost, d = H.project().documents.find(x => x.kind === "pcb");
        H.selectDocument(d.id);
        H.edit(() => {
          const rules = structuredClone(WaffleRules.stored(d, H.project()));
          rules.list = [
            {id: "h", type: "componentHeight", name: "Height", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, min: 0, max: 12},
            {id: "cc", type: "componentClearance", name: "Bodies", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: 0.5, vertical: 0.5}
          ];
          WaffleProjectRules.store(H.project(), d, rules);
        }, "alias rules");
        globalThis.folderToPick = "alias-3d"; await WaffleKiCadModels.choose("KICAD10_3DMODEL_DIR", H.project().id);
        globalThis.folderToPick = "alias-proj"; await WaffleKiCadModels.choose("KIPRJMOD", H.project().id);
      }, {board: aliasBoard, small: box(4), lid: box(4)});
      await waitAliasSettled();
      const aliasSnap = () => aPage.evaluate(() => {
        const d = WaffleNavHost.doc();
        return {
          heights: WaffleDRCView.violations(d.id).filter(v => v.type === "componentHeight").map(v => v.title).sort(),
          cc: WaffleChecks.violations({doc: d.id, source: "drc-net"}).filter(v => v.raw?.type === "componentClearance").length,
          status: WaffleDRCView.status(),
          unchecked: WaffleDRCView.unchecked()
        };
      });
      assert.deepEqual(await aliasSnap(), {heights: [], cc: 0, status: null, unchecked: null}, "cross-alias initial settle");
      await aPage.evaluate(async big => {
        const root = await navigator.storage.getDirectory();
        const at = await (await root.getDirectoryHandle("alias-3d")).getDirectoryHandle("Own.3dshapes");
        const out = await (await at.getFileHandle("body.step")).createWritable(); await out.write(big); await out.close();
        globalThis._aliasTrace = {dropped: [], sent: []};
        globalThis._origPost = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (msg, ...rest) {
          if (msg?.type === "models" && Array.isArray(msg.rows)) {
            for (const r of msg.rows) (r.drop ? globalThis._aliasTrace.dropped : globalThis._aliasTrace.sent).push(r.key);
          }
          return globalThis._origPost.call(this, msg, ...rest);
        };
        await WaffleKiCadModels.look();
      }, box(15));
      await waitAliasSettled();
      const afterLook = await aPage.evaluate(() => ({
        dropped: [...new Set(globalThis._aliasTrace.dropped)].sort(),
        sent: [...new Set(globalThis._aliasTrace.sent)].sort()
      }));
      const bothAliases = ["${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step", "${KISYS3DMOD}/Own.3dshapes/body.step"];
      assert.deepEqual(await aliasSnap(), {heights: ["U1", "U2", "U3"], cc: 1, status: null, unchecked: null},
        "cross-alias in-place replace updates both aliases under Online DRC + look()");
      assert.deepEqual(afterLook, {dropped: bothAliases, sent: bothAliases},
        "cross-alias look() drops and reloads only the two aliases while keeping unrelated lid.step cached");
      const afterBatch = await aPage.evaluate(async small => {
        try {
          globalThis._aliasTrace = {dropped: [], sent: []};
          const root = await navigator.storage.getDirectory();
          const at = await (await root.getDirectoryHandle("alias-3d")).getDirectoryHandle("Own.3dshapes");
          const out = await (await at.getFileHandle("body.step")).createWritable(); await out.write(small); await out.close();
          await WaffleDRCView.run();
          const d = WaffleNavHost.doc();
          return {
            heights: WaffleDRCView.violations(d.id).filter(v => v.type === "componentHeight").map(v => v.title).sort(),
            cc: WaffleChecks.violations({doc: d.id, source: "drc-net"}).filter(v => v.raw?.type === "componentClearance").length,
            batchMeta: WaffleChecks.meta(d.id, "drc-net")?.batch,
            dropped: [...new Set(globalThis._aliasTrace.dropped)].sort(),
            sent: [...new Set(globalThis._aliasTrace.sent)].sort()
          };
        } finally { Worker.prototype.postMessage = globalThis._origPost; }
      }, box(3));
      assert.deepEqual(afterBatch, {heights: [], cc: 0, batchMeta: true, dropped: [], sent: bothAliases},
        "cross-alias in-place replace during Batch DRC reloads only the two aliases in place without re-entrant drops while keeping unrelated lid.step cached");
    } finally { await aCtx.close(); }

    // 3D view cache invalidation when closed (<60s) and pure find() (never dispatches atrium-kicad-models-change during reads).
    const cCtx = await browser.newContext({viewport: {width: 1280, height: 900}}), cPage = await cCtx.newPage();
    cPage.on("pageerror", e => errors.push(e.message));
    cPage.setDefaultTimeout(30000);
    try {
      await cPage.goto("http://127.0.0.1:" + server.address().port + "/index.html");
      await cPage.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
      await cPage.evaluate(async ({board, body, lid}) => {
        const root = await navigator.storage.getDirectory();
        const putFile = async (folders, name, text) => {
          let at = root; for (const f of folders) at = await at.getDirectoryHandle(f, {create: true});
          const out = await (await at.getFileHandle(name, {create: true})).createWritable(); await out.write(text); await out.close();
        };
        await putFile(["reopen-3d", "Own.3dshapes"], "body.step", body);
        await putFile(["reopen-proj", "parts"], "lid.step", lid);
        globalThis.showDirectoryPicker = () => root.getDirectoryHandle(globalThis.folderToPick);
        await WaffleNavHost.openFiles([new File([board], "Reopen.kicad_pcb")]);
      }, {board: BOARD, body: box(5), lid: box(3)});
      await cPage.waitForFunction(() => WaffleNavHost.project()?.documents.some(d => d.kind === "pcb"));
      await openDocument(cPage, {kind: "pcb"});
      await cPage.evaluate(() => WaffleNavHost.act("view-3d"));
      await cPage.waitForFunction(() => /No folder is chosen for KICAD8_3DMODEL_DIR/.test(document.querySelector(".v3d-hud")?.textContent));
      // Close 3D view (2D), configure folders while 3D view is closed (within 60s retain window), then reopen 3D view.
      await cPage.evaluate(async () => {
        WaffleNavHost.act("view-2d");
        await WaffleLazy.need("WaffleKiCadModels");
        globalThis.folderToPick = "reopen-3d"; await WaffleKiCadModels.choose("KICAD10_3DMODEL_DIR", WaffleNavHost.project().id);
        globalThis.folderToPick = "reopen-proj"; await WaffleKiCadModels.choose("KIPRJMOD", WaffleNavHost.project().id);
        WaffleNavHost.act("view-3d");
      });
      await cPage.waitForFunction(() => /There is no such file in the folder reopen-3d.*gone\.step/.test(document.querySelector(".v3d-hud")?.textContent));
      // Pure find() + read(): replacing a file on disk and calling find() / WafflePartModels.read() must NOT
      // synchronously dispatch events or overwrite seen's announced stamp, so a subsequent look() still detects
      // the on-disk replacement, bumps changes(), and emits atrium-kicad-models-refresh.
      const pureAfterRead = await cPage.evaluate(async big => {
        await WaffleLazy.need("WafflePartModels");
        const H = WaffleNavHost, p = H.project(), link = "${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step";
        const root = await navigator.storage.getDirectory();
        const at = await (await root.getDirectoryHandle("reopen-3d")).getDirectoryHandle("Own.3dshapes");
        const out = await (await at.getFileHandle("body.step")).createWritable(); await out.write(big); await out.close();
        const beforeChanges = WaffleKiCadModels.changes();
        let readEvents = 0, refreshEvents = 0, refreshedLinks = [];
        const onRead = () => { readEvents++; };
        const onRefresh = e => { refreshEvents++; refreshedLinks.push(...(e.detail?.links || [])); };
        addEventListener("atrium-kicad-models-change", onRead);
        addEventListener("atrium-kicad-models-refresh", onRead);
        let readRows;
        try {
          await WaffleKiCadModels.find(link, p.id);
          readRows = await WafflePartModels.read(p, [H.doc()], H.folderProject());
        } finally {
          removeEventListener("atrium-kicad-models-change", onRead);
          removeEventListener("atrium-kicad-models-refresh", onRead);
        }
        const afterReadChanges = WaffleKiCadModels.changes();
        addEventListener("atrium-kicad-models-refresh", onRefresh);
        let firstLook, secondLook;
        try {
          firstLook = await WaffleKiCadModels.look(p);
          secondLook = await WaffleKiCadModels.look(p);
        } finally {
          removeEventListener("atrium-kicad-models-refresh", onRefresh);
        }
        return {
          readEvents,
          readGotBody: readRows.some(r => r.key === link && r.bytes?.length > 0),
          readDelta: afterReadChanges - beforeChanges,
          lookDelta: WaffleKiCadModels.changes() - afterReadChanges,
          firstLook,
          secondLook,
          refreshEvents,
          refreshedLinks
        };
      }, box(9));
      assert.deepEqual(pureAfterRead, {
        readEvents: 0,
        readGotBody: true,
        readDelta: 0,
        lookDelta: 1,
        firstLook: {changed: true, links: ["${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step"]},
        secondLook: {changed: false, links: []},
        refreshEvents: 1,
        refreshedLinks: ["${KICAD8_3DMODEL_DIR}/Own.3dshapes/body.step"]
      }, "replace -> find()/read() -> look() must stay pure during reads yet still detect replacement on look()");
    } finally { await cCtx.close(); }

    assert.deepEqual(errors, []);
    console.log("PASS KiCad 3D models: stand-ins and the reason, the folders, the 3D view, online clearance/height, background tab, online-off, multi-model replacement, in-flight folder switch, cross-alias replacement and the STEP file");
  } finally { await context.close(); server.closeAllConnections?.(); await new Promise(done => server.close(done)); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; });
}
