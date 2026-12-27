"use strict";
// The history dialogs do what their buttons say, through the real dialogs:
//  - Board revisions: Enter in "Reason to release anyway" releases nothing; the chosen variants reach the checks;
//    Release freezes Rev A. Its checks, gates and DRC report are one full design rule check.
//  - Output jobs: old variant names still resolve, and selecting a variant named Base saves its ID.
//  - Release history: a missing part in the second package identifies its variant.
//  - Create Git branch (History view and History panel): Enter with an empty name says so under the field, and the
//    field keeps the focus and what is typed; a name Git refuses keeps them too.
//  - Resolve merge conflicts: Take ours and Take theirs put that side's value in the editor.
//  - Merge three files: copper that an earlier build signed, right on the files, is current in the merged design, also in its comparison.
//  - Comparison: a routing delta row filters the change list to its net; the Export menu carries each report's
//    explanation.
// Run: node tests/history/browser-history-dialogs.cjs
const assert = require("node:assert/strict");
const native = require("../support/dialog-geometry-native.cjs");
const {appServer} = require("./browser-project-history.js");

// Served over http, as the app is, so the comparison worker can read a revision.
async function page_(browser, url) {
  const page = await browser.newPage({viewport: {width: 1280, height: 860}, reducedMotion: "reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.accept());
  page.setDefaultTimeout(15000);
  await page.goto(url + "/app/index.html");
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb");
  return {page, errors};
}
const act = (page, action) => page.evaluate(async action => {
  const deps = WaffleLazy.forAction(action, WaffleNavHost.doc()?.kind);
  if (deps) await WaffleLazy.need(deps);
  WaffleNavHost.act(action);
}, action);

async function boardRevisions(page) {
  // A track too thin for the board's rules, so the checks fail and ask for a reason.
  await page.evaluate(() => {
    const h = WaffleNavHost;
    h.edit(() => h.doc().items.push({id: "thin-track", kind: "track", layer: "Top", width: .001, net: "", points: [[0, 0], [5, 0]]}), "Thin track");
  });
  await page.evaluate(async () => {
    const h = WaffleNavHost, V = await WaffleLazy.need("WaffleVariants");
    h.edit(() => V.setActive(h.project(), V.create(h.project(), {name:"Lite"}).id), "Select Lite");
  });
  await act(page, "revisions");
  const dialog = page.getByRole("dialog", {name: "Board revisions", exact: true});
  await dialog.getByRole("button", {name: "Start Rev A"}).click();
  await dialog.getByRole("button", {name: "Release Rev A…"}).click();
  await dialog.locator("#rev-outputs").uncheck();
  await dialog.getByRole("combobox", {name: "Variants"}).selectOption("all");
  // The chosen variants reach the checks (WaffleRelease, loaded by the release view).
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleOutputJobs"); // it registers WaffleReleaseUI
    await WaffleLazy.need("WaffleReleaseUI");
    const R = WaffleRelease;
    window.releaseVariants = [];
    globalThis.WaffleRelease = {...R, preflightAsync: (p, job, o) => { releaseVariants.push(o.variants); return R.preflightAsync(p, job, o); }};
  });
  await dialog.getByRole("button", {name: "Run checks"}).click();
  await dialog.getByRole("button", {name: "Run checks again"}).waitFor();
  assert.deepEqual(await page.evaluate(() => releaseVariants), ["all"], "the checks run for the chosen variants");
  const reasons = dialog.getByRole("textbox", {name: /^Reason to release despite/});
  assert.ok(await reasons.count(), "the thin track fails a check, which asks for a reason");
  for (const why of await reasons.all()) await why.fill("Bench board");
  await reasons.first().press("Enter");
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => WaffleNavHost.project().revisions?.length || 0), 0, "Enter in a reason releases nothing");
  // An approval belongs to the result that was reviewed. Changing variants hides the checks,
  // then a design edit adds another failure of the same kind before the next run.
  await dialog.getByRole("combobox", {name: "Variants"}).selectOption("active");
  await page.evaluate(() => {
    const h = WaffleNavHost, doc = h.doc();
    const track = {id: "second-thin-track", kind: "track", layer: "Top", width: .001, net: "", points: [[0, 1], [5, 1]]};
    h.edit(() => doc.items.push(track), "Another thin track", [{doc, items: [track]}]);
  });
  await dialog.getByRole("button", {name: "Run checks", exact: true}).click();
  await dialog.getByRole("button", {name: "Run checks again"}).waitFor();
  assert.equal(await reasons.first().inputValue(), "", "a previous reason cannot approve another result");
  await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
  await dialog.getByText(/Fix or give a reason for/).waitFor();
  assert.equal(await page.evaluate(() => WaffleNavHost.project().revision.status), "draft");
  for (const why of await reasons.all()) await why.fill("Both tracks reviewed");
  // Cancel while gathering the design. The reviewed controls must stay fixed until the action finishes.
  await page.evaluate(() => {
    const h = WaffleNavHost, read = h.requireProjectClosure;
    h.requireProjectClosure = () => new Promise(resolve => {
      window.resumeRelease = () => { h.requireProjectClosure = read; resolve(); };
    });
  });
  await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
  await page.waitForFunction(() => !!window.resumeRelease);
  for (const name of ["Output job set", "Variants"]) assert.ok(await dialog.getByRole("combobox", {name}).isDisabled());
  assert.ok(await dialog.locator("#rev-outputs").isDisabled());
  assert.ok(await reasons.first().isDisabled());
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.evaluate(() => { window.resumeRelease(); delete window.resumeRelease; });
  await dialog.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(() => WaffleNavHost.project().revisions?.length || 0), 0, "a cancelled release cannot freeze the design");
  await act(page, "revision-release");
  await dialog.getByRole("button", {name: "Run checks again"}).waitFor();
  await dialog.locator("#rev-outputs").uncheck();
  await page.evaluate(() => {
    const h = WaffleNavHost, read = h.requireRevisions;
    h.requireRevisions = async () => {
      h.requireRevisions = read;
      await read();
      window.previousLive = window.WaffleCollabLive;
      window.WaffleCollabLive = {...window.previousLive, active: () => true};
    };
  });
  for (const why of await reasons.all()) await why.fill("Bench board");
  await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
  await dialog.getByText(/Leave the live session to change board revisions/).waitFor();
  await page.evaluate(() => {
    window.WaffleCollabLive = window.previousLive;
    delete window.previousLive;
  });
  await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
  await page.waitForFunction(() => WaffleNavHost.project().revisions?.length === 1);
  await page.keyboard.press("Escape");

  // A saved revision and its working design agree even with a local variant.
  await act(page, "revision-compare");
  await page.locator("#rev-pick-0").click();
  const compared = () => page.waitForFunction(() => globalThis.WaffleDiffView?.session()?.model.done);
  await compared();
  assert.deepEqual(await page.evaluate(() => {
    const {a, model} = WaffleDiffView.session();
    return [!!WaffleNavHost.project().activeVariant, !!a.project.activeVariant, model.changes.length];
  }), [true, false, 0]);
  await page.evaluate(() => {
    const h = WaffleNavHost;
    WaffleRevisionRecord.allow(() => h.edit(() => { h.project().name = "Updated board"; }, "Rename project", [{fields:["name"]}]), h.project());
  });
  await page.getByRole("button", {name:"Refresh comparison"}).click();
  await compared();
  assert.deepEqual(await page.evaluate(() => {
    const {a, model} = WaffleDiffView.session();
    return [a.project.name, !!a.project.activeVariant, model.changes.length];
  }), ["Updated board", false, 1]);
  await page.evaluate(() => WaffleDiffView.close());
}

async function oneRuleCheck(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    await WaffleLazy.need(["WaffleOutputJobs", "WaffleRules"]);
    h.edit(() => WaffleOutputJobs.save(h.project(), {name: "Checks", outputs: [{kind: "drc"}]}), "Save job", [{fields: ["outputJobs"]}]);
    const R = WaffleRules;
    window.ruleChecks = 0; window.asked = [];
    globalThis.WaffleRules = {...R, reportInput: (...a) => { ruleChecks++; return R.reportInput(...a); }};
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, ...rest) { if (m?.type === "solve") asked.push(m.work); return post.call(this, m, ...rest); };
  });
  await act(page, "revisions");
  const dialog = page.getByRole("dialog", {name: "Board revisions", exact: true});
  await dialog.getByRole("button", {name: "Start Rev A"}).click();
  await dialog.getByRole("button", {name: "Release Rev A…"}).click();
  await dialog.getByRole("combobox", {name: "Output job set"}).selectOption({label: "Checks"});
  await dialog.getByRole("button", {name: "Run checks", exact: true}).click();
  await dialog.getByRole("button", {name: "Run checks again"}).waitFor();
  assert.deepEqual(await page.evaluate(() => [ruleChecks, asked]), [0, ["release.check"]], "the checks shown are one full check, off the page");
  for (const why of await dialog.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
  await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
  await page.waitForFunction(() => WaffleNavHost.project().revisions?.length === 1);
  const {page: here, asked} = await page.evaluate(() => ({page: ruleChecks, asked}));
  assert.deepEqual([here, asked.filter(k => k === "release.check").length], [0, 1], "the release's gates and its DRC report use the check that was shown");
  assert.ok(asked.length > 1, "the release is made off the page too: " + asked);
}

// File > Release refuses when a module the checks use loads after them, and offers the reasons typed before.
async function reviewAgain(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    await WaffleLazy.need("WaffleOutputJobs");
    h.edit(() => WaffleOutputJobs.save(h.project(), {name: "Checks", outputs: [{kind: "drc"}]}), "Save job", [{fields: ["outputJobs"]}]);
  });
  await act(page, "output-jobs");
  const dialog = page.locator("dialog.rel-dialog[open]"), checks = dialog.getByRole("button", {name: "Run checks", exact: true}).first();
  await dialog.locator("#rel-job").selectOption({label: "Checks"});
  await checks.click();
  await dialog.getByRole("tab", {name: /^Pre-flight/}).click();
  const override = dialog.getByRole("button", {name: "Override…"}), reason = dialog.getByRole("textbox", {name: /^Reason for overriding/});
  await override.first().waitFor();
  const failed = await override.count();
  for (let n = failed; n; n--) {
    await override.first().click();
    await reason.fill("Bench board " + n);
    await dialog.getByRole("button", {name: "Override", exact: true}).click();
  }
  await page.evaluate(() => { if (globalThis.WaffleSchHarness) throw Error("the module is loaded already"); return WaffleLazy.need("WaffleSchHarness"); });
  await dialog.getByRole("button", {name: "Release", exact: true}).click();
  await dialog.getByText("Something the checks read has changed since pre-flight. Run the checks again.").waitFor();
  await checks.click();
  await override.first().waitFor();
  assert.equal(await override.count(), failed, "no reason is applied unseen");
  await override.first().click();
  assert.equal(await reason.inputValue(), "Bench board " + failed);
}

async function jobVariants(page) {
  const ids = await page.evaluate(async () => {
    const h = WaffleNavHost, p = h.project();
    await WaffleLazy.need(["WaffleVariants", "WaffleOutputJobs"]);
    const ids = {};
    h.edit(() => {
      for (const name of ["Lite", "Base"]) ids[name] = WaffleVariants.create(p, {name}).id;
      for (const [name, variants] of [["Legacy", ["Lite"]], ["Assembly", "base"], ["Missing", ["Retired"]]])
        WaffleOutputJobs.save(p, {name, variants, outputs: [{id: "parts", kind: "bom"}]});
      const retired = WaffleVariants.create(p, {name:"Retiring"});
      WaffleOutputJobs.save(p, {name:"Stale", variants:[retired.id], outputs:[{kind:"bom"}]});
      WaffleVariants.remove(p, retired.id);
      WaffleVariants.create(p, {name:retired.id});
    }, "Set up assembly jobs", [{fields: ["variants", "outputJobs"]}]);
    return ids;
  });
  await act(page, "output-jobs");
  const dialog = page.locator("dialog.rel-dialog[open]"), jobs = dialog.locator("#rel-job"), variants = dialog.locator("#rel-variant");
  await jobs.selectOption({label: "Stale"});
  assert.equal(await variants.inputValue(), "");
  assert.match(await dialog.locator(".rel-pkgname").innerText(), /no assembly variant/i);
  await jobs.selectOption({label: "Missing"});
  assert.equal(await variants.inputValue(), "");
  assert.match(await dialog.locator(".rel-pkgname").innerText(), /Retired/);
  await jobs.selectOption({label: "Legacy"});
  assert.equal(await variants.inputValue(), "v:" + ids.Lite);
  await jobs.selectOption({label: "Assembly"});
  assert.equal(await variants.inputValue(), "base");
  await variants.selectOption({label: "Base"});
  await dialog.getByRole("button", {name: "Save the job set", exact: true}).click();
  assert.deepEqual(await page.evaluate(() => {
    const p = WaffleNavHost.project(), job = WaffleOutputJobs.find(p, "Assembly");
    return [WaffleOutputJobs.find(p, "Legacy").variants, job.variants, WaffleRelease.targets(p, job)[0].ref];
  }), [["Lite"], [ids.Base], ids.Base]);
  await jobs.selectOption({label: "Legacy"});
  await jobs.selectOption({label: "Assembly"});
  assert.equal(await variants.inputValue(), "v:" + ids.Base);
  await variants.selectOption("base");
  await dialog.getByRole("button", {name: "Save the job set", exact: true}).click();
  assert.deepEqual(await page.evaluate(() => {
    const p = WaffleNavHost.project(), job = WaffleOutputJobs.find(p, "Assembly");
    return ["variantIds" in job, WaffleRelease.targets(p, job)[0].ref];
  }), [false, null]);
}

async function releaseComparison(page) {
  // Base is identical. Only the second package of the newer release drops R1.
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleOutputJobs");
    await WaffleLazy.need("WaffleReleaseUI");
    const h = WaffleNavHost, resistor = ["R1", "10k", "0603", "R10K", false];
    h.edit(() => {
      for (const revision of ["A", "B"]) WaffleRelease.add(h.project(), {
        id: "release-" + revision, name: "Build " + revision, revision, job: "Assembly", date: "2026-01-01T00:00:00Z",
        packages: [
          {name: "Base", variant: "Base", variantId: null, files: [], bom: [resistor]},
          {name: "Lite", variant: "Lite", variantId: "lite", files: [], bom: revision === "A" ? [resistor] : []}
        ]
      });
    }, "Record assembly releases", [{fields: ["releases"]}]);
  });
  await act(page, "output-jobs");
  const dialog = page.locator("dialog.rel-dialog[open]");
  await dialog.getByRole("tab", {name: /Releases/}).click();
  await dialog.getByRole("radio", {name: "Compare from Build A"}).check();
  await dialog.getByRole("radio", {name: "Compare to Build B"}).check();
  await dialog.getByRole("button", {name: "Compare A → B"}).click();
  const result = dialog.getByRole("region", {name: "Comparison"});
  const removed = result.locator("details").filter({hasText: "Parts removed"}).getByRole("listitem");
  const text = await removed.innerText();
  assert.match(text, /\bLite\b/);
  assert.match(text, /\bR1\b/);
  assert.doesNotMatch(await result.innerText(), /No BOM changes/);
  await dialog.getByRole("radio", {name: "Compare to Build A"}).check();
  assert.equal(await result.isVisible(), false, "changing the selection clears the previous comparison");
}

async function createBranch(page) {
  const steps = native.cases(page);
  const run = name => steps.find(step => step.name === name).open();
  // An opened copy of the demo (the starter project keeps no history), then the Git fixture.
  await page.evaluate(() => WaffleNavHost.replaceProject(structuredClone(WaffleNavHost.project()), {force: true, dirty: false}));
  await run("Git history branch comparison with refs");
  await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
  for (const entry of ["Create a branch from Git history", "Create a branch at a commit in the History view"]) {
    await run(entry);
    const dialog = page.getByRole("dialog", {name: "Create Git branch", exact: true});
    const field = dialog.getByRole("textbox", {name: "Branch name", exact: true}), focused = () => field.evaluate(n => n === document.activeElement);
    await field.press("Enter");
    await dialog.getByText("Enter a branch name.", {exact: true}).waitFor();
    assert.ok(await focused(), entry + ": the field keeps the focus after an empty name");
    await page.keyboard.type("abc");
    assert.equal(await field.inputValue(), "abc", entry + ": typing after the error goes into the field");
    assert.equal(await dialog.getByText("Enter a branch name.").count(), 0, entry + ": typing clears the error");
    // The fixture's Git refuses every branch: its message goes to the status and the field keeps what was typed.
    await field.press("Enter");
    await dialog.getByRole("status").getByText(/createBranch/).waitFor();
    assert.ok(await focused(), entry + ": the field keeps the focus after a refused name");
    await page.keyboard.type("d");
    assert.equal(await field.inputValue(), "abcd", entry + ": typing after a refused name goes into the field");
    await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    await steps.find(step => step.name === entry).finish?.();
  }
  await page.evaluate(() => { delete window.WaffleHost; });
}

async function mergeSides(page) {
  for (const [take, factor] of [["Take theirs", 3], ["Take ours", 2]]) {
    const width = await page.evaluate(async () => {
      const h = WaffleNavHost, base = window.mergeBase ??= structuredClone(h.project());
      const sides = [2, 3].map(f => {
        const p = structuredClone(base), t = p.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track");
        t.width *= f;
        return p;
      });
      const merge = await WaffleLazy.need("WaffleMergeUI");
      await merge.open(h, {base, ours: sides[0], theirs: sides[1]});
      return base.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track").width;
    });
    const dialog = page.getByRole("dialog", {name: /^Resolve merge conflicts · /});
    await dialog.getByRole("radiogroup", {name: "Resolution"}).getByRole("radio", {name: take, exact: true}).click();
    await dialog.getByRole("button", {name: "Apply to editor", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    await page.waitForFunction(({width, factor}) => {
      const t = WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track");
      return Math.abs(t.width - width * factor) < 1e-9;
    }, {width, factor});
    // Back to the base design, saved, for the other side.
    await page.evaluate(() => WaffleNavHost.replaceProject(structuredClone(window.mergeBase), {force: true, dirty: false}));
  }
}

// One side deletes a board, the other gives it rules of its own: the merged rules name it no more.
async function mergeDeletedBoard(page) {
  const [gone, before] = await page.evaluate(async () => {
    const [R] = await WaffleLazy.need(["WaffleRules", "WaffleMergeUI"]), h = WaffleNavHost, base = structuredClone(h.project()), copy = Waffle.sheet("pcb", "Second");
    base.documents.push(copy);
    const own = p => { const d = p.documents.find(x => x.id === copy.id), set = structuredClone(R.stored(d, p)); set.list.find(r => r.type === "clearance").gap = .77; R.store(d, p, set, undefined, {alone: true}); };
    WaffleProjectRules.edit(base, () => {});
    const ours = structuredClone(base), theirs = structuredClone(base);
    own(ours); theirs.documents = theirs.documents.filter(x => x.id !== copy.id);
    if (!JSON.stringify(ours.rules).includes(copy.id)) throw Error("The second board has no rules of its own");
    await WaffleMergeUI.open(h, {base, ours, theirs});
    return [copy.id, JSON.stringify(R.stored(base.documents.find(d => d.kind === "pcb"), base).list)];
  });
  const dialog = page.getByRole("dialog", {name: /^Merge result · /});
  await dialog.getByRole("button", {name: "Apply to editor", exact: true}).click();
  await dialog.waitFor({state: "detached"});
  assert.deepEqual(await page.evaluate(gone => { const p = WaffleNavHost.project(); return [p.documents.some(d => d.id === gone), JSON.stringify(p.rules).includes(gone)]; }, gone), [false, false]);
  assert.equal(await page.evaluate(() => { const p = WaffleNavHost.project(); return JSON.stringify(WaffleRules.stored(p.documents.find(d => d.kind === "pcb"), p).list); }), before, "the board that stays reads its rules as before");
}

async function privateBranchSwitch(page) {
  await page.evaluate(async () => {
    const panel = await WaffleLazy.need("WaffleHistoryPanel");
    let session = {};
    window.branchActions = [];
    window.WaffleCollabLive = {session:() => session, leave:() => branchActions.push("leave")};
    WaffleNavHost.historyGo = () => branchActions.push("jump");
    panel.openPrivately("tip", "Branch");
    session = {};
  });
  await page.getByRole("button", {name:"Leave and open", exact:true}).click();
  assert.deepEqual(await page.evaluate(() => branchActions), [], "a pending branch confirmation cannot leave a new live session");
}

// Three saved files whose copper an earlier build of Waffle signed: what is right on them stays as it is in the merged design.
async function mergeEarlierCopper(page) {
  const [pours, filled] = await page.evaluate(async () => {
    const h = WaffleNavHost, [P, A, merge] = await WaffleLazy.need(["WafflePolygonPour", "WaffleProjectArchiveUI", "WaffleMergeUI", "WaffleRules"]);
    P.live.setMode("manual");
    const base = structuredClone(h.project()), board = p => p.documents.find(d => d.kind === "pcb"), doc = board(base), defs = new Map(base.library.map(d => [d.id, d]));
    doc.items.push({...P.make(doc.outline, {net: "GND", layer: "Bottom", pourIndex: 0, clearance: .2}), id: "ground"});
    P.apply(doc, defs, {project: base, reuse: false});
    const words = P.polygonSignatures(doc, defs, {project: base, signatureVersion: 5}), rows = doc.items.filter(i => i.kind === "polygon" && words[i.id]);
    for (const row of rows) row.copperBasis = {...row.copperBasis, inputs: words[row.id]};
    delete doc.pcbDrawing.pourSignatures; delete doc.pcbDrawing.pourSignatureVersion;
    const files = [0, 1, 2].map(k => { const p = structuredClone(base); if (k) board(p).items.push({id: "side" + k, kind: "label", layer: "Top Overlay", x: 300, y: 10 * k, text: "Side", size: 1, angle: 0}); WaffleCopper.reads(board(p)); return p; }); // (as a saved design is read)
    globalThis.WaffleProjectArchiveUI = {...A, chooseReference: async () => ({name: "Board.zip", project: files.shift()})};
    try { await merge.openFiles(h); } finally { globalThis.WaffleProjectArchiveUI = A; }
    return [rows.length, doc.pcbDrawing.pours.length > 0];
  });
  assert.ok(pours > 0 && filled);
  const dialog = page.getByRole("dialog", {name: /^Merge result · /});
  await page.evaluate(() => { const git = WaffleGit; globalThis.WaffleGit = {...git, compare: async (ours, merged) => { globalThis.WaffleGit = git; window.compared = merged.project; }}; });
  await dialog.getByRole("button", {name: "Compare result with ours", exact: true}).click();
  await page.waitForFunction(() => window.compared);
  assert.deepEqual(await page.evaluate(() => WafflePolygonPour.stale(compared.documents.find(d => d.kind === "pcb"), new Map(compared.library.map(d => [d.id, d])), {project: compared})), []);
  await dialog.getByRole("button", {name: "Apply to editor", exact: true}).click();
  await dialog.waitFor({state: "detached"});
  assert.deepEqual(await page.evaluate(() => {
    const h = WaffleNavHost, d = h.project().documents.find(d => d.kind === "pcb"), polygons = d.items.filter(i => i.kind === "polygon" && i.copperBasis);
    return [d.items.filter(i => /^side/.test(i.id)).length, WafflePolygonPour.stale(d, h.defs(), {project: h.project()}), polygons.filter(i => i.copperBasis.inputs.startsWith("5:")).length];
  }), [2, [], pours]);
}

async function mergeSwitch(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost, base = structuredClone(h.project());
    const merge = await WaffleLazy.need("WaffleMergeUI");
    await WaffleLazy.need("WaffleRevisionsUI");
    // Exercise the confirmation without having to create and release a board.
    window.WaffleRevisions = {...WaffleRevisions, releasesAdded: () => ["B"]};
    await merge.open(h, {base, ours:base, theirs:{...base, name:"Merged"}});
  });
  const dialog = page.getByRole("dialog", {name: /^Merge result · /});
  await dialog.getByRole("button", {name:"Apply to editor", exact:true}).click();
  const confirm = page.getByRole("button", {name:"Apply merge", exact:true});
  await confirm.waitFor();
  assert.ok(await page.evaluate(async () => {
    const h = WaffleNavHost;
    return h.replaceProject({...structuredClone(h.project()), name:"Replacement"}, {force:true});
  }));
  await page.evaluate(() => {
    const h = WaffleNavHost;
    h.edit(() => { h.project().name = "Unsaved edit"; }, "Rename replacement", [{fields:["name"]}]);
  });
  await confirm.waitFor({state:"detached"});
  await dialog.waitFor({state:"detached"});
  assert.deepEqual(await page.evaluate(() => [WaffleNavHost.project().name, WaffleNavHost.isDirty()]), ["Unsaved edit", true]);
  await page.evaluate(() => WaffleNavHost.act("undo"));
  assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Replacement");
}

async function comparison(page) {
  await page.evaluate(async () => {
    const view = await WaffleLazy.need("WaffleDiffView"), host = WaffleNavHost;
    const before = structuredClone(host.project()), board = host.doc();
    before.documents.find(doc => doc.id === board.id).items.find(item => item.kind === "track" && item.net).points.at(-1)[0] += 2;
    await view.start({project: before, label: "Before routing"}, {project: host.project(), label: "Working design", working: true}, {doc: board.id});
  });
  await page.waitForFunction(() => WaffleDiffView.session()?.model?.done);
  // The routing row filters the change list to its net.
  await page.locator(".dv-routing").click();
  const routing = page.getByRole("dialog", {name: "Routing delta per net", exact: true});
  const row = routing.locator("tbody tr").first(), net = await row.locator("td").first().textContent();
  await row.click();
  await routing.waitFor({state: "hidden"});
  assert.equal(await page.evaluate(() => WaffleDiffView.session().filter.net), net, "the row filters the change list to its net");
  assert.ok(await page.evaluate(net => WaffleDiffView.session().list.length && WaffleDiffView.session().list.every(c => c.net === net || c.nets?.includes(net)), net),
    "the change list shows only the net's changes");
  // Each Export entry carries its report's explanation.
  const entries = await page.evaluate(async () => {
    const menu = await WaffleLazy.need("WaffleContextMenu");
    let seen = null;
    globalThis.WaffleContextMenu = {...menu, dropdown: (trigger, list, o) => { seen = list.map(e => [e.label, e.title]); return menu.dropdown(trigger, list, o); }};
    document.querySelector(".dv-export").click();
    await new Promise(r => setTimeout(r, 200));
    globalThis.WaffleContextMenu = menu;
    return seen;
  });
  assert.deepEqual(entries, [
    ["Print…", "Print the PDF report: the system print panel picks the printer"],
    ["Export PDF…", "A PDF with the summary, change list and before/after thumbnails"],
    ["HTML report…", "A self-contained HTML page with the summary, change list and thumbnails"]]);
  // The menu shows each explanation as its entry's tooltip.
  const menu = page.getByRole("menu", {name: "Export"});
  for (const [label, title] of entries)
    assert.equal(await menu.getByRole("menuitem", {name: label}).evaluate(n => n.title || n.dataset.tooltip || n.getAttribute("aria-description")), title);
  await page.keyboard.press("Escape");
  await page.evaluate(() => WaffleDiffView.close());
}

async function run(browser) {
  const server = appServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const test of [boardRevisions, oneRuleCheck, reviewAgain, jobVariants, releaseComparison, createBranch, mergeSides, mergeDeletedBoard, mergeEarlierCopper, mergeSwitch, privateBranchSwitch, comparison]) {
      const {page, errors} = await page_(browser, "http://127.0.0.1:" + server.address().port);
      try {
        await test(page);
        assert.deepEqual(errors, [], test.name + " raised page errors");
      } finally { await page.close(); }
    }
  } finally { await new Promise(done => server.close(done)); }
  console.log("PASS history dialogs: release Enter, variants, one rule check per release, reasons kept when the checks run again, multi-variant release comparison, Create Git branch errors, Take ours and theirs, routing filter, Export explanations");
}
module.exports = run;
if (require.main === module) (async () => {
  const {chromium} = require("../support/playwright.cjs");
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try { await run(browser); } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
