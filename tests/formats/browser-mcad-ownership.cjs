"use strict";
// Exercise the real panel and STEP dialog handlers with delayed translation, saves and animation.
const assert = require("node:assert/strict");
const {open, step} = require("../support/declared-edits.cjs");

async function ownership(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleMCADPanel", "WaffleUIKit"]);
      const left = structuredClone(WaffleNavHost.project()), right = structuredClone(left);
      const board = p => p.documents[1], actions = {}, events = {}, files = [], messages = [];
      let active = left, revision = 0, index = 1, translate, save, finish, dialog, reports = 0;
      const host = {project: () => active, doc: () => active.documents[index], revision: () => revision,
        activeProjectId: () => active === left ? "a" : "b", currentId: () => active.documents[index].id,
        selectDocument: id => { index = active.documents.findIndex(d => d.id === id); },
        showImportReport: () => reports++,
        edit: fn => { fn(); revision++; }, info: text => messages.push(text),
        exportFile: async name => { files.push(name); return save ? save() : true; },
        registerAction: (id, fn) => actions[id] = fn, on: (id, fn) => events[id] = fn};
      WaffleMCADPanel.attach(host);
      const lazy = WaffleLazy;
      globalThis.WaffleLazy = {...lazy, need: async name => name === "WaffleTranslatorClient" ?
        {export: (...args) => translate(...args), import: (...args) => translate(...args)} : lazy.need(name)};
      const check = (ok, label) => { if (!ok) throw Error(label); };
      const result = {files: [{name:"board.emn", text:"A"}, {name:"board.emp", text:"B"}],
        details: {stats:{parts:1, holes:1, keepouts:0, changed:1}, notes:[], problems:[], baseline:{seq:2, objects:{}}}};
      const proposal = {id:"p1", status:"pending", kind:"place", key:"br", label:"Move R1", source:"idx",
        before:{x:9,y:10,side:"Top",angle:0}, after:{x:11,y:10,side:"Top",angle:0}};
      for (const project of [left, right]) WaffleMCAD.store(board(project)).inbox =
        [structuredClone(proposal), {id:"p2", ident:{number:"2"}, status:"accepted"}];
      const baseline = WaffleMCAD.store(board(left)).baseline = {seq:1, objects:{}};

      // Both boards have proposal p1. Complete the animation only after switching.
      globalThis.WaffleMotion = {enabled: () => true, duration: () => 100, animate: o => { finish = o.done; }};
      WaffleMCADPanel.toggle(true);
      check(/Changed here since the import/.test(document.querySelector(".mcad-row .ui-row-detail").textContent), "a local edit under a pending proposal is not pointed out");
      const click = label => [...document.querySelectorAll(".panel-mcad button")].find(b => [b.textContent, b.ariaLabel].includes(label)).click();
      click("Accept");
      active = right;
      finish();
      click("Reject all");
      check(WaffleMCAD.pending(board(right)).length === 1 && revision === 0, "stale row changed the second board");
      active = left;
      click("Accept"); finish();
      check(board(left).items.find(i => i.id === "br").x === 11 && revision === 1, "fresh row was not applied");
      // The board is measured once for each revision, however often the panel is painted.
      const mcad = WaffleMCAD, painted = async () => { events.document(); await new Promise(resolve => setTimeout(resolve, 100)); return reads; };
      let reads = 0;
      globalThis.WaffleMCAD = {...mcad, status: (...a) => { reads++; return mcad.status(...a); }};
      const first = await painted(), again = await painted();
      revision++;
      const edited = await painted();
      revision--;
      globalThis.WaffleMCAD = mcad;
      check(first === 1 && again === 1 && edited === 2, "status was measured " + [first, again, edited] + " times");
      index = 0; events.document();
      await new Promise(resolve => setTimeout(resolve, 100));
      check(index === 0, "delayed paint switched back to a layout");
      index = 1;
      globalThis.WaffleShell = {dialog: spec => { dialog = spec; }};

      const deferred = () => { let release; const wait = new Promise(resolve => { release = resolve; }); return {wait, release}; };
      async function duringTranslation(run, change, response = result) {
        const started = deferred(), gate = deferred();
        translate = () => { started.release(); return gate.wait; };
        const pending = Promise.resolve(run());
        await Promise.race([started.wait, pending.then(() => { throw Error("Action completed without translation"); })]);
        change();
        gate.release(response);
        await pending;
      }
      for (const id of ["export-idx-baseline","export-idx-changes","export-idx-response","export-idf"]) {
        await duringTranslation(actions[id], () => { active = right; });
        active = left;
      }
      const original = board(left);
      await duringTranslation(actions["export-idx-baseline"], () => { left.documents[1] = structuredClone(original); });
      left.documents[1] = original;
      check(!files.length && revision === 1, "stale translation was saved");
      // The no-baseline notice offers another command. Its button belongs to the original board.
      active = right;
      await actions["export-idx-changes"]();
      active = left;
      let translated = false;
      translate = () => { translated = true; return result; };
      dialog.actions.find(a => a.role === "primary").run({close() {}});
      await Promise.resolve();
      check(!translated, "old notice started another board's baseline");
      translate = () => result;
      save = () => { baseline.objects.br = "concurrent"; revision++; return true; };
      await actions["export-idx-changes"]();
      check(board(left).mcad.baseline === baseline && revision === 2, "save overwrote an in-place baseline edit");
      save = null;
      await actions["export-idx-baseline"]();
      check(board(left).mcad.baseline.seq === 2 && revision === 3, "fresh baseline was not recorded");
      messages.length = files.length = 0;
      save = () => { active = right; return true; };
      await actions["export-idf"]();
      check(files.join() === "board.emn,board.emp" && !messages.length, "IDF pair split or message leaked");
      save = null;
      active = left;

      const file = {name:"from.idx", size:1, text: async () => "x"};
      globalThis.WaffleIO = {...WaffleIO, pickFile: async () => file};
      const imported = {report:{translator:"idx"}, provenance:{files:[file], mechanical:{design:{source:"idx", kind:"changes", parts:[]}}}};
      for (const id of ["import-idx","import-step-outline","import-enclosure"]) {
        await duringTranslation(actions[id], () => { active = right; active = left; revision++; }, imported);
        check(!reports && !board(left).mcad.received, "late import changed the returned board");
      }
      translate = () => imported;
      await actions["import-idx"]();
      check(reports === 1 && board(left).mcad.received.length === 1, "fresh import failed");
      host.lastInfo = () => "locked";
      host.edit = () => false;
      await actions["import-idx"]();
      check(reports === 1 && messages.at(-1) === "locked", "rejected import published a report");

      let authored = 0;
      async function step(authoredRevision) {
        await WaffleSTEP.open({project:active, doc:host.doc(), revision:host.revision, authoredRevision,
          exportFile:host.exportFile, info:host.info, isCurrent:WaffleProjectSession.capture(host,{document:true})});
        return dialog.actions.find(a => a.role === "primary").run({update() {}}, new AbortController().signal);
      }
      files.length = 0;
      left.variants = [{id:"lean",name:"Lean",parts:{}}]; left.activeVariant = "lean";
      await duringTranslation(step, () => { active = right; });
      await duringTranslation(step, () => { revision++; });
      const editorStep = () => step(() => authored);
      await duringTranslation(editorStep, () => { revision++; authored++; });
      check(!files.length, "stale STEP export");
      await duringTranslation(editorStep, () => { revision++; });
      check(files.length === 1, "background repour cancelled STEP export");
      files.length = 0;
      let options;
      translate = (id,p,o) => { options = o; return result; };
      await step();
      check(files.length === 1 && options.variant == null, "STEP carried a variant to a different project");
    });
    assert.deepEqual(page.declaredErrors, []);
    console.log("PASS MCAD ownership across repeated board IDs, edits and delayed callbacks");
  } finally { await page.close(); }
}

// The real editor: undo brings the design back, never what MCAD was sent, and each received file gets its own response.
async function afterUndo(browser) {
  const page = await open(browser);
  try {
    page.setDefaultTimeout(30000);
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleMCADPanel"]);
      const board = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
      WaffleNavHost.selectDocument(board.id);
      globalThis.saved = [];
      globalThis.WaffleIO = {...WaffleIO, exportFile: async (name, text) => { saved.push({name, text}); return true; }};
    });
    const state = () => page.evaluate(() => {
      const d = WaffleNavHost.doc(), base = d.mcad?.baseline, since = WaffleMCAD.status(WaffleNavHost.project(), d).changes_since_baseline;
      return {x: d.items.find(i => i.id === "br").x, seq: base?.seq ?? null, version: base?.versions.br ?? null, since: since && [since.added, since.changed, since.removed], undo: WaffleNavHost.undoSteps().history?.length};
    });
    const act = id => page.evaluate(id => WaffleNavHost.act(id), id), until = files => page.waitForFunction(n => saved.length === n && document.querySelectorAll("dialog[open]").length === 0, files);
    const settled = async (seq, x) => page.waitForFunction(([seq, x]) => { const d = WaffleNavHost.doc(); return (d.mcad?.baseline?.seq ?? null) === seq && d.items.find(i => i.id === "br").x === x; }, [seq, x]);
    const {x} = await state(), move = to => page.evaluate(to => { const d = WaffleNavHost.doc(); WaffleNavHost.edit(() => { d.items.find(i => i.id === "br").x = to; }, "Move R1"); }, to);
    await act("export-idx-baseline"); await until(1); await settled(1, x);
    await move(x + 5);
    await act("export-idx-changes"); await until(2); await settled(2, x + 5);
    await act("undo"); await settled(2, x + 5);
    await act("undo"); await settled(2, x);
    const undone = await state();
    assert.deepEqual([undone.seq, undone.version, undone.since], [2, 2, [0, 1, 0]], "the move MCAD was sent is a difference after its undo");
    await act("redo"); await settled(2, x + 5);
    assert.deepEqual((await state()).since, [0, 0, 0]);
    await act("undo"); await settled(2, x);
    await act("export-idx-changes"); await until(3); await settled(3, x);
    assert.match(await page.evaluate(() => saved[2].name + saved[2].text), /changes-3\.idx[^]*>br<[^]*Version>3</);

    // Two received files, both accepted: two responses. An undone accept is one again.
    await page.evaluate(() => {
      const d = WaffleNavHost.doc(), place = (id, by) => { const i = d.items.find(i => i.id === id); return {ident: {scope: "ATRIUM", number: id, version: 9}, ref: i.ref, x: i.x + by, y: i.y, angle: i.angle || 0, side: i.layer === "Bottom" ? "Bottom" : "Top"}; };
      for (const [file, id] of [["one.idx", "br"], ["two.idx", "br2"]]) WaffleMCADPanel.receive({source: "idx", kind: "changes", full: false, parts: [place(id, 1)]}, file, "idx");
      [...document.querySelectorAll(".panel-mcad button")].find(b => b.textContent === "Accept all").click();
    });
    await settled(3, x + 1);
    await act("undo"); await settled(3, x);
    assert.equal(await page.evaluate(() => WaffleMCAD.pending(WaffleNavHost.doc()).length), 2, "undo opens the proposals again");
    await act("redo"); await settled(3, x + 1);
    assert.equal((await state()).version, 9, "an accepted version is MCAD's");
    await act("export-idx-response"); await until(5);
    await page.waitForFunction(() => !WaffleMCAD.unanswered(WaffleNavHost.doc()).length);
    assert.deepEqual(await page.evaluate(() => saved.slice(3).map(f => /-(response-b\d+)/.exec(f.name)[1])), ["response-b1", "response-b2"]);

    // A keep-out of two shapes is one accept, declared in full to the undo store, and one undo.
    const click = label => page.evaluate(label => [...document.querySelectorAll(".panel-mcad button")].find(b => b.textContent === label).click(), label);
    await page.evaluate(() => { const ring = x => [[x, 2], [x + 2, 2], [x + 2, 4]]; WaffleMCADPanel.receive({source: "idx", kind: "changes", full: false, keepouts: [{ident: {scope: "SW", number: "RIB", version: 1}, kind: "component", points: ring(2), z0: 0, z1: null, areas: [{points: ring(2), z0: 0, z1: null}, {points: ring(6), z0: 1, z1: 3}]}]}, "rib.idx", "idx"); });
    await step(page, "accept a keep-out of two shapes", async () => {
      await click("Accept all");
      await page.waitForFunction(() => WaffleNavHost.doc().items.filter(i => i.mcadKind).length === 2);
    });
    // Accept all leaves one of several places to the user, also when it is all there is.
    await page.evaluate(() => { const i = WaffleNavHost.doc().items.find(i => i.id === "br"); WaffleMCADPanel.receive({source: "idx", kind: "changes", full: false, parts: [{ident: {scope: "ATRIUM", number: "br", version: 20}, ref: i.ref, x: i.x + 4, y: i.y, angle: i.angle || 0, side: "Top", places: 2}]}, "two-places.idx", "idx"); });
    await click("Accept all");
    await page.waitForFunction(() => /several places/.test(WaffleNavHost.lastInfo()));
    assert.equal(await page.evaluate(() => WaffleMCAD.pending(WaffleNavHost.doc()).length), 1);
    await click("Reject all");
    // The .emn and .emp are chosen together in the host's chooser, and a click on a row says what the new place touches.
    await page.evaluate(async () => {
      const f = WaffleIDF.write(WaffleNavHost.project(), WaffleNavHost.doc(), {date: "2026-12-26T00:00:00"}), item = WaffleNavHost.doc().items.find(i => i.id === "br");
      const emn = f.emn.text.replace(new RegExp("(\"" + item.ref + "\"\\n)(\\S+)"), (all, head, x) => head + (+x + 2)), emp = f.emp.text.replace(/ MM ([\d.]+)$/gm, (all, h) => " MM " + (+h + 1));
      globalThis.WaffleHost = {...globalThis.WaffleHost, pickFile: async (exts, {multiple}) => multiple && exts.includes(".emp") ? [new File([emp], "b.emp"), new File([emn], "b.emn")] : null};
    });
    await act("import-idx");
    await page.waitForFunction(() => WaffleMCAD.peek(WaffleNavHost.doc()).received.at(-1).file === "b.emn");
    const told = await page.evaluate(() => WaffleMCAD.peek(WaffleNavHost.doc()).inbox.filter(p => p.file === "b.emn" || p.batch === WaffleMCAD.peek(WaffleNavHost.doc()).received.at(-1).batch).map(p => p.label));
    assert.ok(told.some(l => /another component height/.test(l)) && !told.some(l => /not compared/.test(l)), told.join("; "));
    await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); [...document.querySelectorAll(".mcad-row")].find(r => /moved/.test(r.textContent)).click(); });
    await page.waitForFunction(() => /moved · (?:nets .*|no nets) · .*Poured copper is not counted\.$/.test(WaffleNavHost.lastInfo()));
    assert.deepEqual(page.declaredErrors, []);
    console.log("PASS MCAD sent record over undo and a response for each received file");
  } finally { await page.close(); }
}
const suite = async browser => { await ownership(browser); await afterUndo(browser); };
if (require.main === module)
  require("../support/standalone-chromium.cjs")(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}, suite, error => { console.error(error); process.exitCode = 1; });
module.exports = suite;
