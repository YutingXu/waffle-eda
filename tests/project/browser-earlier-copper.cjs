"use strict";
// Copper that an earlier build of Waffle signed, on a board that nobody has looked at: the project opens on its schematic
// sheet, and the board goes straight out of the window. A copy cannot say that a board is as its file has it, so every way
// out looks first (WaffleCopper.lookFirst): an export, a rule check in the board worker, a comparison, a Git conflict
// that is applied to the open project, a live session, an import beside the board. None of it is an edit.
// Run: node tests/project/browser-earlier-copper.cjs   (installed Chrome, playwright-core)
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const root = path.join(__dirname, "../.."), {chromium} = require("../support/playwright.cjs");
const serveApp = require("../support/browser-app-server.cjs"), {folderHost} = require("../support/browser-folder-host.cjs");
require("../e2e/modules.cjs").load(root);
const E = require("../support/earlier-copper.cjs"), temp = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-earlier-copper-"));

function save(name, {files, manifestPath}) {
  for (const [file, bytes] of files) { const f = path.join(temp, name, file); fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, bytes); }
  return path.join(temp, name, manifestPath);
}
// The board after an edit made, and filled, in the earlier build.
function moved({files, manifestPath}) {
  const p = E.open(files, manifestPath), track = E.boardOf(p).items.find(i => i.id === "track");
  track.points = [[-20, -14], [20, -14]];
  WafflePolygonPour.apply(E.boardOf(p), E.defsOf(p), {project: p, reuse: false});
  return p;
}
// The project has rules of its own, as an import would give it, one of them for the nets that are asked for. Two vias of
// ground hang on the copper alone, one pour is filled less than this build would fill it, and a mechanical CAD system
// proposes a hole beside the copper.
function board(nets) {
  const p = E.crowded(), d = E.boardOf(p), defs = E.defsOf(p), P = WafflePolygonPour, hole = {x: 29, y: 20, d: .4, plated: false};
  const first = d.items.find(i => i.id === "first"), {points} = first;
  const rules = WaffleRules.create(), query = source => ({languageVersion: 1, source});
  WaffleProjectRules.store(p, d, {...rules, list: [...rules.list, {...rules.list.find(rule => rule.type === "clearance"), id: "long", name: "Long", enabled: true, priority: 1,
    scope: query("net where " + nets), scope2: query("object"), gap: .8}]});
  for (const x of [-25, 25]) d.items.push({id: "via" + x, kind: "via", layer: "Multi", net: "GND", x, y: 10, diameter: .8, drill: .4});
  P.apply(d, defs, {project: p, reuse: false});
  first.points = E.rect(-15, 6, -13, 8);
  P.apply(d, defs, {project: p, only: ["first"], reuse: false});
  const small = d.pcbDrawing.pours.filter(r => r.polygon === "first");
  first.points = points;
  P.apply(d, defs, {project: p, reuse: false});
  d.pcbDrawing.pours = [...d.pcbDrawing.pours.filter(r => r.polygon !== "first"), ...small];
  first.copperBasis = P.copperBases(d, P.polygonSignatures(d, defs, {project: p}), ["first"]).get("first");
  WaffleMCAD.store(d).inbox = [{id: "p1", status: "pending", kind: "hole-add", key: "new", label: "Add hole", source: "idx", before: null, after: hole}];
  return p;
}
const given = E.written("schematic", board("length > 14 mm")), later = E.written("schematic", moved(given));
// Under a rule that asks for a length an export keeps the stored copper, looked at or not: this one shows the difference.
const named = E.written("schematic", board('name = "S"'));
// (The projects above need the pour engine to open.)
const plain = E.written("schematic", E.crowded());

const inPage = () => {
  const board = p => p.documents.find(d => d.kind === "pcb"), index = p => new Map(p.library.map(d => [d.id, d]));
  globalThis.T = {
    board, index,
    closure: options => WaffleNavHost.folderProject().requireClosure({purpose: "comparison", ...options}),
    async stale(p = WaffleNavHost.project()) { await WaffleLazy.need(["WafflePolygonPour", "WaffleRules", "WaffleLength"]); return WafflePolygonPour.stale(board(p), index(p), {project: p}); },
    state: () => [WaffleNavHost.revision(), WaffleNavHost.authoredRevision(), WaffleNavHost.isDirty(), WaffleNavHost.undoSteps().history.length]
  };
};
// The conflict of the open project with a later save of the earlier build.
async function conflict({page}, later) {
  await page.evaluate(async theirs => {
    const h = WaffleNavHost, merge = await WaffleLazy.need("WaffleMergeUI"), side = async () => (await T.closure({saved: true})).project;
    const base = await side(), ours = await side();
    theirs.documents.forEach(WaffleCopper.reads);
    await merge.open(h, {base, ours, theirs, folder: h.folderProject(), active: () => true, verifyStages: async () => {}});
  }, E.open(later.files, later.manifestPath));
  const dialog = page.getByRole("dialog", {name: /^Merge result · /});
  return {dialog, apply: () => dialog.getByRole("button", {name: "Apply to editor", exact: true}).click(),
    closed: () => dialog.waitFor({state: "detached", timeout: 8000}).catch(async error => { throw Error(await page.evaluate(() => WaffleNavHost.lastInfo()) + " / " + error.message); })};
}
// The project the host has, opened in a window. before: done to the page first.
async function open(host, before) {
  const w = await host.session();
  host.pick(host.manifest);
  await before?.(w.page);
  await w.page.evaluate(inPage);
  await w.page.evaluate(() => WaffleNavHost.act("open"));
  await w.page.waitForFunction(() => WaffleNavHost.folderProject?.()?.project.name === "Earlier copper" && WaffleNavHost.doc()?.kind === "schematic");
  return w;
}
const ENGINE = url => url.pathname.endsWith("/polygon-pour.js");
// The cases with another project than the given one, or with a page that something is done to first.
const setup = {
  "exports": {project: named},
  "other work on the project": {project: named},
  "a Git conflict while the pour engine cannot be loaded": {project: plain, before: page => page.route(ENGINE, route => route.abort())}
};
const cases = {
  async "exports"(w) {
    const found = await w.page.evaluate(async () => {
      const p = await T.closure(), before = T.state(), C = await WaffleLazy.need("WaffleTranslatorClient"), out = {};
      const all = async () => {
        const text = {};
        for (const id of ["kicad", "altium", "gerber", "odb"]) {
          const {files} = await C.export(id, p, {scope: "project", date: "2026-01-01T00:00:00Z", provenance: [], ...(id === "gerber" || id === "odb" ? {documentId: T.board(p).id, odbEnabled: true} : {})});
          text[id] = files.map(f => f.text ?? new TextDecoder("latin1").decode(f.bytes)).join("\n");
        }
        return text;
      };
      const text = await all();
      out.same = JSON.stringify(T.state()) === JSON.stringify(before);
      out.stale = await T.stale();
      const shown = await all();
      out.differ = Object.keys(text).filter(id => text[id] !== shown[id]);
      return out;
    });
    assert.deepEqual(found, {same: true, stale: [], differ: []}, "an export is no edit, and is as after a look at the board");
  },
  // Commands that no copper reads, given on the sheet: an export and Save All are those of the project without them.
  async "other work on the project"(w, host) {
    const dir = path.dirname(host.manifest), boards = () => fs.readdirSync(dir).filter(name => name.endsWith(".wpcb")).map(name => fs.readFileSync(path.join(dir, name), "utf8"));
    const gerber = page => page.evaluate(async () => {
      const p = await T.closure(), C = await WaffleLazy.need("WaffleTranslatorClient");
      return (await C.export("gerber", p, {scope: "project", documentId: T.board(p).id, date: "2026-01-01T00:00:00Z", provenance: []})).files.map(f => f.text ?? new TextDecoder("latin1").decode(f.bytes)).join("\n");
    });
    const before = boards(), plotted = await gerber(w.page), {page, errors, close} = await open(host);
    assert.deepEqual(await page.evaluate(async () => {
      const h = WaffleNavHost, p = h.project(), sheet = h.doc();
      h.act("toggle-units");
      h.edit(() => { p.variants = [{id: "lite", name: "Lite", parts: {}}]; }, "Add variant");
      const V = await WaffleLazy.need("WaffleVariants");
      h.edit(() => { V.setActive(p, "lite"); }, "Choose variant");
      await WaffleLazy.need("WaffleRevisionsUI");
      h.act("revisions");
      for (let n = 0; n < 200 && p.revision?.letter !== "A"; n++) {
        [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.startsWith("Start Rev"))?.click();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      document.querySelector("dialog[open]").close();
      h.edit(() => {
        p.library.push({...structuredClone(p.library[0]), id: "fresh", name: "Fresh"});
        sheet.items.push({id: "new", kind: "part", def: "fresh", ref: "U9", x: 60, y: 60, angle: 0});
      }, "Place part");
      return [p.units, p.activeVariant, p.revision?.letter, T.state()[3]];
    }), ["mil", "lite", "A", 4]);
    assert.ok(await gerber(page) === plotted, "the stored copper is plotted");
    await page.evaluate(() => WaffleNavHost.act("save-all"));
    await page.waitForFunction(() => !WaffleNavHost.isDirty());
    assert.deepEqual(boards(), before);
    assert.deepEqual(await page.evaluate(() => T.stale()), []);
    assert.deepEqual(errors, []);
    await close();
  },
  async "a board that is read while no pour engine is loaded"(w, host) {
    const {page, errors, close} = await host.session(), project = E.open(given.files, given.manifestPath);
    assert.deepEqual(await page.evaluate(async project => {
      const engine = () => !!globalThis.WafflePolygonPour, before = engine(), board = project.documents.find(d => d.kind === "pcb");
      await WaffleCopper.lookFirst(project);
      const unread = engine();
      WaffleCopper.reads(board);
      await WaffleCopper.lookFirst(project);
      return [before, unread, engine(), Object.keys(board.pcbDrawing.pourSignatures).length];
    }, JSON.parse(JSON.stringify(project))), [false, false, true, 3]);
    assert.deepEqual(errors, []);
    await close();
  },
  async "a rule check in the board worker"(w) {
    const [first, second] = await w.page.evaluate(async () => {
      const p = await T.closure(), C = await WaffleLazy.need("WaffleLivePourClient"), {copyProject} = await WaffleLazy.need("WaffleWorkerPool").then(() => ({copyProject: structuredClone}));
      await WaffleLazy.need("WaffleRules");
      const check = async () => (await C.check(T.board(p), T.index(p), p, () => true, {operation: "report", copy: copyProject})).result.total;
      const first = await check();
      await T.stale();
      return [first, await check()];
    });
    assert.equal(first, second, "the board nobody had looked at has the violations it has when it is shown");
  },
  async "a comparison with the saved files"(w) {
    const drc = await w.page.evaluate(async () => {
      const live = await T.closure(), {project: saved} = await T.closure({saved: true});
      const [M] = await WaffleLazy.need(["WaffleDiffModel", "WaffleRules", "WaffleConnectivity"]), out = [];
      for (const looked of [false, true]) {
        if (looked) await T.stale();
        const m = M.create(saved, live, {});
        await m.run();
        const {added, fixed, boards} = await m.drcDelta({limit: Infinity});
        out.push([added.length, fixed.length, boards]);
      }
      return out;
    });
    assert.deepEqual(drc, [[0, 0, 1], [0, 0, 1]]);
  },
  async "a Git conflict resolved in the open project"(w) {
    const {apply, closed} = await conflict(w, later);
    await apply();
    await closed();
    assert.deepEqual(await w.page.evaluate(async () => {
      const d = T.board(WaffleNavHost.project());
      return [d.items.find(i => i.id === "track").points[0][1], await T.stale(), d.items.filter(i => i.copperBasis?.inputs.startsWith("5:")).length];
    }), [-14, [], 3], "the copper of the other side came with its evidence");
  },
  async "a Git conflict while the pour engine cannot be loaded"(w) {
    const message = "Couldn't load packages/pcb-pours/polygon-pour.js.";
    const {dialog, apply, closed} = await conflict(w, E.written("schematic", moved(plain))), info = () => w.page.evaluate(() => WaffleNavHost.lastInfo());
    await dialog.getByRole("status").filter({hasText: message}).waitFor({timeout: 8000});
    assert.notEqual(await info(), message);
    await apply();
    await w.page.waitForFunction(message => WaffleNavHost.lastInfo() === message, message, {timeout: 8000});
    assert.ok(await dialog.isVisible());
    await w.page.unroute(ENGINE);
    await apply();
    await closed();
    assert.equal(await w.page.evaluate(() => T.board(WaffleNavHost.project()).items.find(i => i.id === "track").points[0][1]), -14);
  },
  async "a state in the Undo history"(w) {
    const found = await w.page.evaluate(async () => {
      const h = WaffleNavHost, sheet = h.doc();
      await T.closure();
      h.edit(() => { sheet.items.push({id: "text", kind: "text", x: 10, y: 10, text: "Note"}); }, "Add note", [{doc: sheet, items: [sheet.items.at(-1)]}]);
      const git = await WaffleLazy.need("WaffleGitPicker").then(() => WaffleGit);
      const {project} = await git.readSpec({type: "undo", mark: h.undoSteps().history.at(-1), label: "Before"}, h);
      WaffleSignals.attach(project);
      return [project.documents.find(d => d.id === sheet.id).items.some(i => i.id === "text"), await T.stale(project), h.undoSteps().history.length];
    });
    assert.deepEqual(found, [false, [], 1]);
  },
  async "an import beside the board"(w) {
    const text = fs.readFileSync(path.join(__dirname, "../fixtures/import/child.kicad_sch"), "utf8");
    assert.deepEqual(await w.page.evaluate(async text => {
      const h = WaffleNavHost, before = h.project().documents.length;
      await h.openFiles([new File([text], "child.kicad_sch")], {into: true});
      return [h.project().documents.length - before, await T.stale()];
    }, text), [2, []], "the board is read for it");
  },
  async "what mechanical CAD proposes"(w) {
    assert.deepEqual(await w.page.evaluate(async () => {
      const h = WaffleNavHost;
      await T.closure();
      await WaffleLazy.need(["WaffleMCADPanel", "WaffleGitPicker"]);
      const sides = [];
      globalThis.WaffleGit = {...WaffleGit, compare: async (...pair) => { sides.push(...pair.slice(0, 2)); }};
      WaffleMCADPanel.toggle(true);
      [...document.querySelectorAll(".panel-mcad button")].find(b => b.textContent === "Review…").click();
      for (let n = 0; n < 200 && !sides.length; n++) await new Promise(resolve => setTimeout(resolve, 20));
      const {project} = sides[1];
      WaffleSignals.attach(project);
      return [await T.stale(project), T.state()[2]];
    }), [["top", "bottom"], false], "the hole is new to the pours of ground alone");
  },
  async "a board that another person has locked"(w) {
    const {page} = w;
    await page.evaluate(async () => {
      const h = WaffleNavHost, host = WaffleHost, board = T.board(await T.closure()), lock = await WaffleLazy.need("WaffleCollabLock"), key = lock.docKey(board.id);
      const data = {kind: "edit", name: "Alice", doc: board.id, docName: board.name, started: 1}, held = {"atrium-lock": 1, machine: "other", session: "other", pid: 1, written: Date.now(), data};
      host.collabLocks = async () => ({session: "me", machine: "me", now: Date.now(), project: null, locks: [{key, text: JSON.stringify(held)}]});
      host.collabLockWrite = async (_grant, name) => ({written: name !== key});
      host.collabLockRemove = async () => true;
      host.folderGitGrant = h.folderProject().grant;
      T.blocked = 0;
      lock.on(event => { if (event.type === "blocked") T.blocked++; });
      lock.attach(h);
      await lock.enable();
      T.sheet = h.doc();
      h.selectDocument(board.id);
      if (!lock.manager().blocked(board.id) || board.pcbDrawing.pourSignatures) throw Error("The lock has to be there before the board is looked at.");
    });
    await page.waitForFunction(() => T.board(WaffleNavHost.project()).pcbDrawing.pourSignatures);
    assert.deepEqual(await page.evaluate(async () => {
      const h = WaffleNavHost, {sheet} = T, board = T.board(h.project()), {items} = board, note = {id: "text", kind: "text", x: 10, y: 10, text: "Note"};
      h.edit(() => { sheet.items.push(note); }, "Add note", [{doc: sheet, items: [note]}], {documents: [sheet.id]});
      const other = [sheet.items.includes(note), T.blocked, board.items === items, h.folderProject().modified(board.id)], track = () => board.items.find(i => i.id === "track"), y = track().points[0][1];
      // (An edit of the sheet that reaches the board.)
      const move = (fill = () => {}) => h.edit(() => { track().points = track().points.map(([x, y]) => [x, y + 1]); fill(); }, "Move track", undefined, {documents: [sheet.id]});
      move();
      const back = async () => [T.blocked, track().points[0][1] === y, await T.stale()], moved = await back();
      move(() => WafflePolygonPour.apply(board, T.index(h.project()), {project: h.project(), reuse: false}));
      return [...other, ...moved, ...await back()];
    }), [true, 0, true, false, 1, true, [], 2, true, []], "looking at it is no edit, and an edit that is put back leaves its copper current");
  },
  async "a live session"(w, host) {
    const guest = await host.session({context: w.page.context()});
    await guest.page.evaluate(inPage);
    const key = "EARLIER-COPPER-LOCAL-ROOM-KEY", invite = await w.page.evaluate(async key => {
      await T.closure({purpose: "project"});
      await WaffleLazy.need("WaffleCollabPresence");
      const {host, salt} = await WaffleCollabLive.start("local", key);
      return {host, salt};
    }, key);
    await guest.page.evaluate(async ({key, invite}) => { await WaffleLazy.need("WaffleCollabPresence"); await WaffleCollabLive.join("local", key, invite); }, {key, invite});
    await guest.page.waitForFunction(() => WaffleNavHost.project().name === "Earlier copper" && T.board(WaffleNavHost.project()));
    assert.deepEqual(await guest.page.evaluate(() => T.stale()), []);
    // The earlier build writes the board again while the session runs, and the host's window is covered: it gets no frames.
    await w.page.evaluate(() => { WafflePolygonPour.live.setMode("manual"); globalThis.requestAnimationFrame = () => 0; });
    const name = [...later.files.keys()].find(file => file.endsWith(".wpcb"));
    fs.writeFileSync(path.join(path.dirname(host.manifest), name), later.files.get(name));
    await host.deliver(w, [name]);
    await guest.page.waitForFunction(() => T.board(WaffleNavHost.project()).items.find(i => i.id === "track").points[0][1] === -14);
    await guest.page.waitForTimeout(300);
    assert.deepEqual(await guest.page.evaluate(() => T.stale()), []);
    assert.deepEqual(guest.errors, []);
  }
};
(async () => {
  const browser = await chromium.launch({headless: true, channel: "chrome"}), server = await serveApp(), host = folderHost(browser, {url: server.url});
  const wanted = process.argv.slice(2);
  try {
    let n = 0;
    for (const [name, run] of Object.entries(cases)) {
      if (wanted.length && !wanted.some(word => name.includes(word))) continue;
      const {project = given, before} = setup[name] ?? {};
      host.manifest = save("way" + n++, project);
      const w = await open(host, before);
      await run(w, host);
      assert.deepEqual(w.errors, []);
      await w.close();
      console.log("ok - " + name);
    }
  } finally { await browser.close(); await server.close?.(); fs.rmSync(temp, {recursive: true, force: true}); }
  console.log("PASS browser-earlier-copper");
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
