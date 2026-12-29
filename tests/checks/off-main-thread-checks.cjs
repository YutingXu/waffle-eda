"use strict";
// Off-main-thread checks (#262):
//   1. insights-ui.js: creepage worker-start failure surfaces visibly (host.info + WaffleChecks.fault)
//      and never silently falls back to running creepage on the editor thread.
//   2. merge-ui.js: page DRC checks route through WaffleLivePourClient.check (operation "report",
//      limit 1000) instead of WaffleRules.checkBoard, surface worker failures honestly, and guard
//      stale/closed sessions via WaffleProjectSession.capture.
//   3. diff-model.js + drc-worker.js: diff-model accepts an off-thread checkBoard runner with active()
//      cancellation; drc-worker supports report limit and operation "pours".
//   4. fab-outputs.js + fab-outputs-ui.js: dialog preview routes pour verification off the main thread
//      without calling WaffleDRCPours.verify on the editor thread, cancels on close/board switch,
//      guards stale sessions via WaffleProjectSession.capture, and keeps headless analyse() intact.
// Run: node tests/checks/off-main-thread-checks.cjs   (or scripts/test-jsc.sh off-main-thread-checks)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const P = require("../support/app-source-paths.cjs");

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const turn = () => new Promise(resolve => realSetTimeout(resolve, 0));

// Minimal DOM factory shared by insights-ui, merge-ui and fab-outputs dialog tests.
function makeElement(tag, cls = "", text = "") {
  const listeners = new Map(), attrs = new Map();
  const node = {
    tagName: String(tag || "div").toUpperCase(),
    className: cls || "",
    textContent: text == null ? "" : String(text),
    value: "",
    checked: false,
    disabled: false,
    open: false,
    tabIndex: 0,
    dataset: {},
    style: {},
    children: [],
    validity: {badInput: false},
    classList: {
      add(...names) { node.className = [...new Set([...node.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove(...names) { node.className = node.className.split(/\s+/).filter(n => n && !names.includes(n)).join(" "); },
      contains(name) { return node.className.split(/\s+/).includes(name); }
    },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue;
        node.children.push(typeof item === "string" ? makeElement("#text", "", item) : item);
      }
    },
    replaceChildren(...items) { node.children = []; node.append(...items); },
    after() {},
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn, opts) { (listeners.get(type) || (listeners.set(type, []), listeners.get(type))).push({fn, once: !!opts?.once}); },
    removeEventListener(type, fn) { const list = listeners.get(type); if (list) listeners.set(type, list.filter(x => x.fn !== fn)); },
    dispatchEvent(ev) {
      const list = [...(listeners.get(ev.type) || [])];
      for (const entry of list) {
        if (entry.once) node.removeEventListener(ev.type, entry.fn);
        entry.fn(ev);
      }
    },
    contains: () => false,
    matches: () => false,
    querySelector(sel) {
      if (sel === "input") return node.tagName === "INPUT" ? node : node.children.map(c => c.querySelector?.(sel)).find(Boolean) || null;
      return null;
    },
    querySelectorAll: () => [],
    focus() {},
    getBoundingClientRect: () => ({left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10})
  };
  return node;
}

const body = makeElement("body");
const pageDoc = Object.assign(makeElement("document"), {
  body,
  documentElement: makeElement("html"),
  activeElement: null,
  getElementById: () => null,
  createElement: tag => makeElement(tag),
  createElementNS: (_ns, tag) => makeElement(tag)
});
// Load headless modules before exposing page globals (document/window).
for (const m of [
  "model", "parts", "spatial", "connectivity", "pcb-appearance", "sch-objects", "hierarchy",
  "erc", "net-intent", "altium-rules", "query", "signals", "net-ties", "pcb-pours",
  "stackup", "board-shape", "viastack", "rooms", "component-classes", "pcb-draw",
  "stroke-font", "vectorize", "pcb-text", "pcb-text-rich", "sch-appearance",
  "rules", "project-rules", "drc-pours", "drc-fixes", "drc-online", "drc-worker", "polygon-pour",
  "undo-store", "project-session", "insights", "insights-sch", "insights-pcb",
  "diagnostics", "drc-findings", "erc-findings", "dfm-findings", "insights-findings",
  "checks", "nav-common", "canvas-hover", "problem-marks", "creepage",
  "diff", "diff-model", "merge3",
  "board-shape-sources", "zip", "variants", "bom", "rigid-flex", "resolved-geometry", "pick-and-place",
  "fab-outputs"
]) require(P.appFile(m + ".js"));

globalThis.document = pageDoc;
globalThis.window = {document: pageDoc};
globalThis.getComputedStyle = () => ({getPropertyValue: () => ""});
globalThis.innerWidth = globalThis.innerHeight = 800;
globalThis.WaffleLayer = {placed: (_n, put) => put()};
globalThis.WaffleUI = {labelBy() {}};
globalThis.WafflePower = {visible: () => true, efficient: () => false, onChange: () => () => {}};
for (const m of ["merge-ui", "fab-outputs-ui"]) require(P.appFile(m + ".js"));

const A = Waffle, R = WaffleRules, PP = WafflePolygonPour, F = WaffleFabOutputs, U = WaffleUndoStore, J = WaffleJournal;

function makePouredBoard() {
  const p = A.project("OffThread"), d = p.documents.find(x => x.kind === "pcb");
  d.name = "MainBoard";
  d.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  d.items = [
    PP.make([[2, 2], [25, 2], [25, 25], [2, 25]], {id: "poly1", net: "GND", layer: "Top", clearance: .1, removeDeadCopper: false}),
    {id: "t1", kind: "track", layer: "Top", net: "SIG", width: .3, points: [[10, 10], [20, 10]]}
  ];
  const defs = new Map((p.library || []).map(x => [x.id, x]));
  PP.apply(d, defs, {project: p});
  return {p, d, defs};
}

function makeUIKit() {
  return {
    list: (rows = []) => { const n = makeElement("div", "ui-list"); n.append(...rows); return n; },
    row: ({title = "", detail = ""} = {}) => makeElement("div", "ui-row", title + " " + detail),
    section: (title, _o, ...kids) => { const n = makeElement("section", "ui-section", title); n.append(...kids); return n; },
    button: (label, o = {}) => { const b = makeElement("button", "ui-button", label); b.onclick = o.run; return b; },
    badge: text => makeElement("span", "ui-badge", text),
    dot: () => makeElement("span", "ui-dot"),
    empty: ({text = ""} = {}) => makeElement("div", "ui-empty", text),
    notice: ({items = [], text = ""} = {}) => {
      const n = makeElement("div", "ui-notice", text || items.join("\n"));
      n.items = items;
      return n;
    },
    select: (values, {value = "", onChange} = {}) => {
      const s = makeElement("select", "ui-select");
      s.value = value;
      s.values = values;
      s.trigger = next => { s.value = next; onChange?.(next, s); };
      return s;
    },
    checkbox: (_label, {checked = false, onChange} = {}) => {
      const wrap = makeElement("label"), input = makeElement("input");
      input.checked = checked;
      input.onchange = () => onChange?.(input.checked, input);
      wrap.append(input);
      return wrap;
    },
    field: ({value = ""} = {}) => { const wrap = makeElement("div"), input = makeElement("input"); input.value = value; wrap.append(input); return wrap; },
    propRow: (caption, control) => { const r = makeElement("div", "ui-prop-row", caption); r.append(control); return r; },
    toolbarField: (_label, control) => control,
    segmented: () => makeElement("div", "ui-segmented"),
    dot: () => makeElement("span", "ui-dot"),
    statusLine: text => makeElement("span", "ui-status", text),
    jobProgress() {}
  };
}

function makeShell() {
  const dialogs = [];
  return {
    dialogs,
    dialog(spec) {
      const d = makeElement("dialog");
      d.open = true;
      d.spec = spec;
      d.status = spec.status || "";
      d.body = spec.body || [];
      d.update = patch => {
        if ("status" in patch) d.status = patch.status;
        if ("body" in patch) d.body = patch.body;
        if ("title" in patch) d.title = patch.title;
      };
      d.close = () => {
        if (!d.open) return;
        d.open = false;
        spec.onClose?.();
        d.dispatchEvent({type: "close"});
      };
      dialogs.push(d);
      return d;
    },
    confirm: async () => true
  };
}

require("../support/async-suite.cjs")(async () => {
  // ============================================================================
  // 1. insights-ui.js: creepage worker failure surfaces visibly, never falls back
  // ============================================================================
  {
    const timers = new Map(), listeners = new Map();
    let serial = 0;
    globalThis.setTimeout = (fn, delay) => { const id = ++serial; timers.set(id, {fn, delay}); return id; };
    globalThis.clearTimeout = id => timers.delete(id);

    const board = {kind: "pcb", id: "b-ins", name: "Board", outline: [[0, 0], [40, 0], [40, 40], [0, 40]], items: [
      {kind: "track", id: "t-hv", net: "+400V", width: .3, layer: "Top", points: [[5, 10], [30, 10]]},
      {kind: "track", id: "t-gnd", net: "GND", width: .3, layer: "Top", points: [[5, 11.3], [30, 11.3]]}
    ]};
    const project = {format: "atrium", name: "CreepFail", library: [], documents: [board]};
    const said = [];
    let revision = 1;
    const host = {
      project: () => project, doc: () => board, panes: () => [{docId: board.id}],
      docById: id => project.documents.find(d => d.id === id), defs: () => new Map(),
      revision: () => revision, authoredRevision: () => revision,
      invalidate() {}, invalidateDocument() {}, registerAction() {}, addRenderer() {},
      units: () => "mm", info: text => said.push(text),
      on(name, fn) { (listeners.get(name) || (listeners.set(name, []), listeners.get(name))).push(fn); }
    };
    globalThis.WaffleNavHost = host;
    const paged = require("../support/follow.cjs").page();
    globalThis.WaffleFollowHost.attach(host);

    // Replace creepage check with a spy that detects any local main-thread execution without worker evidence.
    let localCreepageRuns = 0, receivedEvidence = null;
    const origCreepage = WaffleInsights.check("creepage");
    WaffleInsights.register({
      ...origCreepage,
      run(ctx) {
        if (!ctx.opts.creepageEvidence) localCreepageRuns++;
        receivedEvidence = ctx.opts.creepageEvidence ?? null;
        return [];
      }
    });

    let workerCalls = 0, workerPlan = [];
    globalThis.WaffleDesignWorker = {
      run(_h, op, args) {
        if (op === "pcb-creepage-evidence") {
          workerCalls++;
          const step = workerPlan.shift();
          return typeof step === "function" ? step(args) : Promise.resolve(step);
        }
        return Promise.resolve({});
      }
    };

    U.reset(); J.touch(project); J.sync(project);
    const settle = async () => {
      for (let i = 0; i < 30; i++) {
        for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); }
        paged.settle();
        await turn();
      }
    };

    // Case 1a: worker fails to start (plain Error, NOT code: "service-failed") -> must NOT fall back locally!
    workerPlan = [() => Promise.reject(Error("The design worker could not start."))];
    require(P.appFile("insights-ui.js"));
    await settle();

    assert.equal(workerCalls, 1, "insights-ui requested pcb-creepage-evidence from design worker");
    assert.equal(localCreepageRuns, 0, "creepage must NOT silently fall back to the editor thread");
    assert.ok(said.some(m => /design worker could not start/i.test(m)), "worker failure surfaced via host.info: " + JSON.stringify(said));
    assert.ok(WaffleFollow.fault("insights", board), "WaffleFollow recorded insights failure for board");
    assert.match(WaffleChecks.fault("insights") || "", /unavailable|out of date/i, "WaffleChecks.fault reflects unavailable insights");

    // Case 1b: worker returns AbortError on first try, then succeeds with evidence on retry.
    said.length = 0;
    workerCalls = 0;
    localCreepageRuns = 0;
    const fakeEvidence = {stamp: "v1", nets: []};
    workerPlan = [
      () => Promise.reject(Object.assign(Error("The design request was cancelled."), {name: "AbortError"})),
      () => Promise.resolve(fakeEvidence)
    ];
    board.items[0].width = .35; J.touch(project); J.sync(project); revision++;
    for (const fn of listeners.get("change") || []) fn({});
    await settle();

    assert.equal(workerCalls, 2, "AbortError retried via WaffleFollow.again");
    assert.equal(localCreepageRuns, 0, "never ran creepage without worker evidence");
    assert.equal(receivedEvidence, fakeEvidence, "creepage check received worker evidence");
    assert.equal(WaffleFollow.fault("insights", board), null, "fault cleared after successful worker pass");

    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    WaffleInsights.register(origCreepage);
    console.log("ok - insights-ui creepage worker failure surfaces visibly without main-thread fallback");
  }

  // ============================================================================
  // 2. drc-worker.js: report limit and operation "pours"
  // ============================================================================
  {
    const {p, d, defs} = makePouredBoard();
    const expectedPours = WaffleDRCPours.verify(d, defs, null, {project: p}).violations;
    assert.ok(expectedPours.length > 0, "control: poured board has pour clearance violations");
    const workerPours = await WaffleDRCWorker.check(p, d, defs, {operation: "pours", preferences: {}}, {});
    assert.deepEqual(workerPours.result.violations.map(v => [v.type, v.title, v.actual, v.required]),
      expectedPours.map(v => [v.type, v.title, v.actual, v.required]),
      "drc-worker operation 'pours' matches WaffleDRCPours.verify");

    const limited = await WaffleDRCWorker.check(p, d, defs, {operation: "report", limit: 1, preferences: {}}, {});
    const counts = new Map();
    for (const v of limited.result.violations) counts.set(v.ruleId, (counts.get(v.ruleId) || 0) + 1);
    for (const [ruleId, count] of counts) assert.ok(count <= 1, "report limit caps rule " + ruleId + " to 1");
    console.log("ok - drc-worker supports report limit and operation 'pours'");
  }

  // ============================================================================
  // 3. merge-ui.js: routes board DRC through WaffleLivePourClient, guards stale/closed
  // ============================================================================
  {
    const {p: base} = makePouredBoard();
    const ours = A.clone(base), theirs = A.clone(base);
    ours.documents[1].items[1].width = .4;
    theirs.documents[1].items[1].width = .5;

    const realCheckBoard = R.checkBoard;
    const realLazy = globalThis.WaffleLazy;
    const realLiveClient = globalThis.WaffleLivePourClient;
    const realShell = globalThis.WaffleShell;
    const realUIKit = globalThis.WaffleUIKit;
    const realERC = globalThis.WaffleERC;

    let mainThreadCheckBoardCalls = 0;
    R.checkBoard = (...args) => { mainThreadCheckBoardCalls++; return realCheckBoard(...args); };
    globalThis.WaffleLazy = {need: async () => ({})};
    globalThis.WaffleUIKit = makeUIKit();
    globalThis.WaffleERC = {runAsync: async () => ({counts: {Error: 0, Fatal: 0}})};

    try {
      // Case 3a: page WaffleMergeUI.checks() routes through WaffleLivePourClient.check, never main thread.
      const workerRequests = [];
      globalThis.WaffleLivePourClient = {
        async check(doc, _defs, project, still, opts, session) {
          workerRequests.push({docId: doc.id, project, opts, still, session});
          return {result: {violations: [{type: "clearance"}, {type: "pourClearance"}]}};
        }
      };
      const res = await WaffleMergeUI.checks(ours);
      assert.equal(mainThreadCheckBoardCalls, 0, "merge-ui.checks never calls WaffleRules.checkBoard on editor thread in page");
      assert.equal(workerRequests.length, 1);
      assert.equal(workerRequests[0].opts.operation, "report");
      assert.equal(workerRequests[0].opts.limit, 1000);
      assert.equal(res.drc, 2);
      assert.equal(res.drcError, null);

      // Case 3b: worker-start failure surfaces honestly and does not fall back to main thread.
      globalThis.WaffleLivePourClient = {
        async check() { throw Error("The design rule worker could not start."); }
      };
      const failed = await WaffleMergeUI.checks(ours);
      assert.equal(mainThreadCheckBoardCalls, 0, "worker failure does not fall back to main thread");
      assert.equal(failed.drc, null);
      assert.match(failed.drcError, /could not start/i);

      // Case 3b2: schematic-only project does not misreport DRC unavailable when WaffleLazy.need fails.
      const schOnly = A.project("SchOnly");
      schOnly.documents = schOnly.documents.filter(d => d.kind === "schematic");
      const savedLazy = globalThis.WaffleLazy;
      globalThis.WaffleLazy = {need: async () => { throw Error("script load failed"); }};
      const schFailed = await WaffleMergeUI.checks(schOnly);
      globalThis.WaffleLazy = savedLazy;
      assert.equal(schFailed.drcError, null, "schematic-only project does not set drcError on lazy failure");

      // Case 3c: open() surfaces DRC unavailable once without redundant resolved() worker call,
      // still runs ERC on resolved(), and retries via worker.again() on subsequent conflict edit.
      const shell = makeShell();
      globalThis.WaffleShell = shell;
      let rev = 1, activeProj = ours, workerFail = true, workerAttempts = 0, againCalls = 0, ercCalls = 0;
      const infos = [];
      globalThis.WaffleERC = {runAsync: async () => { ercCalls++; return {counts: {Error: 0, Fatal: 0}}; }};
      globalThis.WaffleLivePourClient = {
        async check(_doc, _defs, _project, _still, _opts, session) {
          workerAttempts++;
          if (session && !session.worker) session.worker = {cancel() {}, close() {}, again() { againCalls++; }};
          if (workerFail) throw Error("The design rule worker could not start.");
          return {result: {violations: [{type: "width"}]}};
        }
      };
      const host = {
        project: () => activeProj, activeProjectId: () => "p1", revision: () => rev, authoredRevision: () => rev,
        units: () => "mm", info: m => infos.push(m)
      };
      const opened1 = await WaffleMergeUI.open(host, {base, ours, theirs});
      await new Promise(r => realSetTimeout(r, 320));
      assert.equal(workerAttempts, 1, "base worker failure skips redundant resolved() board-worker call in same tick");
      assert.equal(ercCalls, 2, "ERC still runs on both ours and resolved()");
      assert.match(opened1.dialog.status, /DRC unavailable/, "merge dialog status shows DRC unavailable: " + opened1.dialog.status);
      assert.ok(infos.some(m => /could not start/i.test(m)), "merge dialog notifies host.info on worker failure");
      // Subsequent conflict resolution retries the failed worker via again() and recovers cleanly.
      workerFail = false;
      opened1.take(opened1.result.conflicts[0].id, "ours");
      await new Promise(r => realSetTimeout(r, 320));
      assert.equal(againCalls, 1, "fresh check pass calls session.worker.again() to retry after failure");
      assert.equal(workerAttempts, 3, "recovered pass checks both ours baseline and resolved()");
      assert.match(opened1.dialog.status, /DRC 1\b/, "recovered merge dialog reports DRC count: " + opened1.dialog.status);
      opened1.dialog.close();
      globalThis.WaffleERC = {runAsync: async () => ({counts: {Error: 0, Fatal: 0}})};

      // Case 3d: stale session (WaffleProjectSession.capture revision change) drops late worker reply.
      let releaseWorker, workerClosed = 0;
      const seenStill = [];
      globalThis.WaffleLivePourClient = {
        check(_doc, _defs, _project, still, _opts, session) {
          seenStill.push(still);
          if (session) session.worker = {cancel() {}, close() { workerClosed++; }};
          return new Promise(resolve => { releaseWorker = () => resolve({result: {violations: [{type: "width"}]}}); });
        }
      };
      rev = 10;
      const opened2 = await WaffleMergeUI.open(host, {base, ours, theirs});
      await new Promise(r => realSetTimeout(r, 300));
      assert.equal(seenStill.length, 1, "worker check started");
      assert.equal(seenStill[0](), true, "still() true while session matches");
      // Design edits while check is in flight -> WaffleProjectSession.capture invalidates!
      rev = 11;
      assert.equal(seenStill[0](), false, "still() turns false when revision moves");
      assert.match(opened2.dialog.status, /working design changed/i, "dialog reports working design changed");
      const statusBefore = opened2.dialog.status;
      releaseWorker();
      await turn();
      await turn();
      assert.equal(opened2.dialog.status, statusBefore, "stale worker reply does not overwrite status");
      opened2.dialog.close();
      assert.equal(workerClosed, 1, "closing merge dialog closes its worker session");
      console.log("ok - merge-ui routes board DRC off-thread and guards stale/closed sessions");
    } finally {
      R.checkBoard = realCheckBoard;
      globalThis.WaffleLazy = realLazy;
      globalThis.WaffleLivePourClient = realLiveClient;
      globalThis.WaffleShell = realShell;
      globalThis.WaffleUIKit = realUIKit;
      globalThis.WaffleERC = realERC;
    }
  }

  // ============================================================================
  // 4. diff-model.js: async off-thread checkBoard runner & cancellation
  // ============================================================================
  {
    const {p: before} = makePouredBoard();
    const after = A.clone(before);
    after.documents[1].items[1].width = .5;

    const realCheckBoard = R.checkBoard;
    let mainThreadCalls = 0;
    R.checkBoard = (...args) => { mainThreadCalls++; return realCheckBoard(...args); };
    try {
      const workerSides = [];
      let keepGoing = true;
      const model = WaffleDiffModel.create(before, after, {
        async checkBoard(doc, _defs, project, active) {
          workerSides.push({docId: doc.id, project, active: active()});
          await turn();
          return {violations: project === after ? [{type: "width", ruleId: "w1", title: "Width violation", at: [5, 5]}] : []};
        }
      });
      await model.run({});
      const delta = await model.drcDelta({active: () => keepGoing});
      assert.equal(mainThreadCalls, 0, "diff-model drcDelta with checkBoard never calls main-thread WaffleRules.checkBoard");
      assert.equal(workerSides.length, 2, "checked both before and after via checkBoard runner");
      assert.equal(delta.added.length, 1);
      assert.equal(delta.fixed.length, 0);

      // Cancelled mid-flight: returns null and does not overwrite model.drc.
      const prevDrc = model.drc;
      let calls = 0;
      const cancelled = await model.drcDelta({
        active: () => calls < 1,
        async checkBoard() { calls++; await turn(); return {violations: []}; }
      });
      assert.equal(cancelled, null, "cancelled drcDelta returns null");
      assert.equal(model.drc, prevDrc, "cancelled drcDelta leaves previous model.drc untouched");

      // Worker error: board recorded in failed, never silently empty.
      const failed = await model.drcDelta({
        async checkBoard() { throw Error("The design rule worker could not start."); }
      });
      assert.deepEqual(failed.failed, ["MainBoard"]);
      assert.equal(failed.boards, 0);
      console.log("ok - diff-model drcDelta delegates to off-thread runner and handles cancel/failure");
    } finally {
      R.checkBoard = realCheckBoard;
    }
  }

  // ============================================================================
  // 5. fab-outputs.js + fab-outputs-ui.js: dialog preview off-thread pour check
  // ============================================================================
  {
    const {p, d, defs} = makePouredBoard();
    const expected = WaffleDRCPours.verify(d, defs, null, {project: p}).violations;
    assert.ok(expected.length > 0, "control: board has pour violations");

    // First verify headless analyse() still checks poured copper synchronously.
    const headlessModel = F.analyse(p, d);
    assert.equal(headlessModel.pourClearance.length, expected.length, "headless analyse() keeps synchronous pour check");
    assert.ok(F.warnings(headlessModel).some(w => /Poured copper breaks the board's design rules/.test(w)));

    const realDRCPours = globalThis.WaffleDRCPours;
    const realShell = globalThis.WaffleShell;
    const realLazy = globalThis.WaffleLazy;
    const realDRCView = globalThis.WaffleDRCView;
    const realNavHost = globalThis.WaffleNavHost;
    const kit = makeUIKit();

    let mainThreadVerifyCalls = 0;
    globalThis.WaffleDRCPours = {...realDRCPours, verify(...args) { mainThreadVerifyCalls++; return realDRCPours.verify(...args); }};
    globalThis.WaffleLazy = {need: async name => name === "WaffleUIKit" ? kit : globalThis[name]};
    globalThis.WaffleNavHost = {project: () => p};

    try {
      // Case 5a: via fab-outputs-ui.js registered checker -> routes through attached WaffleDRCView.boardCheck("pours").
      const shell = makeShell();
      globalThis.WaffleShell = shell;
      const boardChecks = [];
      let resolveBoardCheck;
      globalThis.WaffleDRCView = {
        attachedProject: () => p,
        boardCheck(doc, op, optsFn) {
          let cancelled = false;
          const work = {
            done: new Promise((resolve, reject) => {
              resolveBoardCheck = (v, err) => err ? reject(err) : resolve({result: {violations: v}});
            }),
            cancel() { cancelled = true; }
          };
          boardChecks.push({doc, op, opts: optsFn(), get cancelled() { return cancelled; }});
          return work;
        }
      };

      let rev = 1, activeProj = p;
      const infos = [];
      const host = {project: () => activeProj, activeProjectId: () => "fab-p", revision: () => rev, authoredRevision: () => rev};
      const ctx = {project: p, doc: d, host, isCurrent: () => activeProj === p && rev === 1, info: m => infos.push(m)};

      const dlg1 = await F.open(ctx);
      assert.equal(mainThreadVerifyCalls, 0, "fab dialog preview never calls WaffleDRCPours.verify on editor thread");
      await turn();
      assert.equal(boardChecks.length, 1, "fab-outputs-ui routed pour check through WaffleDRCView.boardCheck");
      assert.equal(boardChecks[0].op, "pours");
      assert.equal(boardChecks[0].doc, d);

      resolveBoardCheck(expected);
      await turn();
      await turn();
      const warnNode1 = dlg1.body[0];
      assert.ok(warnNode1.children.some(n => (n.items || []).some(w => /Poured copper breaks the board's design rules/.test(w))),
        "dialog warning notice updates with async pour clearance violations");
      dlg1.close();

      // Case 5b: worker failure surfaces honestly in dialog notice and ctx.info, never falls back.
      infos.length = 0;
      const dlg2 = await F.open(ctx);
      await turn();
      resolveBoardCheck(null, Error("The design rule worker could not start."));
      await turn();
      await turn();
      assert.equal(mainThreadVerifyCalls, 0, "worker failure does not fall back to main thread");
      assert.ok(dlg2.body[0].children.some(n => (n.items || []).some(w => /Poured copper could not be checked against the design rules/.test(w))),
        "dialog warning notice reports pour check failure");
      assert.ok(infos.some(m => /could not start/i.test(m)), "ctx.info reports pour check failure");
      dlg2.close();

      // Case 5c: stale session (WaffleProjectSession.capture revision change) drops late result.
      const dlg3 = await F.open(ctx);
      await turn();
      rev = 2; // edit happened while pour check was in flight!
      resolveBoardCheck(expected);
      await turn();
      await turn();
      assert.equal(dlg3.body[0].children.length, 0, "stale pour check result is ignored after session revision moves");
      dlg3.close();

      // Case 5d: closing the dialog cancels the in-flight boardCheck and ignores late answers.
      rev = 1;
      const dlg4 = await F.open(ctx);
      await turn();
      const checkIndex = boardChecks.length - 1;
      assert.equal(boardChecks[checkIndex].cancelled, false);
      dlg4.close();
      assert.equal(boardChecks[checkIndex].cancelled, true, "closing dialog aborts in-flight boardCheck");
      resolveBoardCheck(expected);
      await turn();
      assert.equal(dlg4.body[0].children.length, 0, "late answer after close does not touch warnings");

      // Case 5e: fallback WaffleLivePourClient path (absent WaffleNavHost + unattached WaffleDRCView)
      // passes a session object, closes worker on dialog close, and cleans up on completion.
      const realLive = globalThis.WaffleLivePourClient;
      let fallbackClosed = 0, resolveFallback;
      const fallbackCalls = [];
      globalThis.WaffleNavHost = undefined;
      globalThis.WaffleDRCView = {
        attachedProject: () => null,
        boardCheck() { throw Error("must not call unattached boardCheck"); }
      };
      globalThis.WaffleLivePourClient = {
        check(doc, _defs, project, still, opts, session) {
          assert.ok(session && typeof session === "object", "fallback check passes a session object");
          const worker = {cancel() {}, close() { fallbackClosed++; }};
          session.worker = worker;
          fallbackCalls.push({doc, project, opts, still, session});
          return new Promise(resolve => { resolveFallback = v => resolve({result: {violations: v}}); });
        }
      };
      const dlg5 = await F.open(ctx);
      await turn();
      assert.equal(fallbackCalls.length, 1, "unattached DRCView + absent WaffleNavHost falls back cleanly to WaffleLivePourClient");
      assert.equal(fallbackCalls[0].opts.operation, "pours");
      assert.equal(fallbackClosed, 0);
      dlg5.close();
      assert.ok(fallbackClosed >= 1, "closing dialog terminates fallback worker via session.worker.close()");
      resolveFallback(expected);
      await turn();
      assert.equal(dlg5.body[0].children.length, 0, "late fallback reply after close does not touch warnings");

      // Case 5f: active assembly variant checks the variant-resolved project/doc via fallback, NOT base board via boardCheck.
      const variantProj = A.clone(p);
      variantProj.variants = [{id: "v-proto", name: "Proto", overrides: {}}];
      variantProj.activeVariant = "v-proto";
      const variantDoc = variantProj.documents.find(x => x.kind === "pcb");
      let baseBoardCheckCalled = 0;
      globalThis.WaffleNavHost = {project: () => variantProj};
      globalThis.WaffleDRCView = {
        attachedProject: () => variantProj,
        boardCheck() { baseBoardCheckCalled++; throw Error("must not check base board when variant is active"); }
      };
      fallbackCalls.length = 0;
      const vCtx = {project: variantProj, doc: variantDoc, host: {project: () => variantProj, activeProjectId: () => "vp", revision: () => 1, authoredRevision: () => 1}, isCurrent: () => true, info() {}};
      const dlg6 = await F.open(vCtx);
      await turn();
      assert.equal(baseBoardCheckCalled, 0, "active variant does not route to base-board WaffleDRCView.boardCheck");
      assert.equal(fallbackCalls.length, 1, "active variant routes to WaffleLivePourClient with variant-resolved board");
      assert.notEqual(fallbackCalls[0].project, variantProj, "variant-resolved project clone passed to pour check");
      assert.equal(fallbackCalls[0].project.variantApplied?.id, "v-proto");
      resolveFallback(expected);
      await turn();
      await turn();
      assert.ok(dlg6.body[0].children.some(n => (n.items || []).some(w => /Poured copper breaks the board's design rules/.test(w))));
      dlg6.close();

      // Case 5g: early bailout when session becomes stale before dialog opens aborts the started pour check.
      let earlyStarted = false, earlyAborted = false, currentFlag = true;
      const earlyCtx = {
        project: p, doc: d,
        host: {project: () => p, activeProjectId: () => "early", revision: () => currentFlag ? 1 : 2, authoredRevision: () => currentFlag ? 1 : 2},
        isCurrent: () => currentFlag,
        info() {},
        checkPours(_proj, _doc, _model, _still, signal) {
          earlyStarted = true;
          assert.equal(signal.aborted, false, "pour check starts before early bailout");
          signal.addEventListener("abort", () => { earlyAborted = true; }, {once: true});
          currentFlag = false; // session becomes stale before open() creates the dialog
          return new Promise(() => {});
        }
      };
      const dlgEarly = await F.open(earlyCtx);
      assert.equal(dlgEarly, undefined, "stale open() returns without opening dialog");
      assert.equal(earlyStarted, true, "pour check had started");
      assert.equal(earlyAborted, true, "early bailout aborts in-flight pour check");

      // Case 5h: real unattached WaffleDRCView reports attachedProject() === null and rejects boardCheck cleanly.
      const prevNavReady = globalThis.WaffleNavCommon.ready;
      globalThis.WaffleNavCommon.ready = () => {};
      delete globalThis.WaffleDRCView;
      require(P.appFile("drc-view.js"));
      globalThis.WaffleNavCommon.ready = prevNavReady;
      assert.equal(globalThis.WaffleDRCView.attachedProject(), null, "unattached WaffleDRCView has null attachedProject");
      await assert.rejects(() => globalThis.WaffleDRCView.boardCheck(d, "pours", () => ({})).done, /not attached/i);
      fallbackCalls.length = 0;
      const dlgUnattached = await F.open(ctx);
      await turn();
      assert.equal(fallbackCalls.length, 1, "real unattached WaffleDRCView falls back cleanly to WaffleLivePourClient");
      dlgUnattached.close();

      globalThis.WaffleLivePourClient = realLive;
      console.log("ok - fab-outputs dialog preview routes pour checks off-thread and guards stale/closed/variant/early-bailout sessions");
    } finally {
      globalThis.WaffleDRCPours = realDRCPours;
      globalThis.WaffleShell = realShell;
      globalThis.WaffleLazy = realLazy;
      globalThis.WaffleDRCView = realDRCView;
      globalThis.WaffleNavHost = realNavHost;
    }
  }

  console.log("PASS off-main-thread-checks (#262)");
}, {exit: true});
