"use strict";
// Regression tests for systemic doc -> project ownership and explicit project threading across
// kernel (Waffle.projectOf), canvas (no global textProjects pollution), schematic dynamic text,
// panel historical views, diff-view, diff-export, history-artwork, docs-family, views-panel,
// visual-history, theme-picker, and import-reports.
// Run: node tests/history/diff-canvas-project.cjs
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
const H = require("../support/history-test.cjs");

// 0. Verify Waffle.projectOf works in Level 2 kernel BEFORE WaffleSignals is even loaded!
for (const m of ["uuid-v7", "model"]) require(P.appFile(m + ".js"));
{
  assert.equal(globalThis.WaffleSignals, undefined, "WaffleSignals not loaded yet");
  const p = Waffle.project("KernelOnly");
  const b = p.documents.find(d => d.kind === "pcb");
  assert.equal(Waffle.projectOf(b), p, "Waffle.project() attaches initial documents in Waffle.projectOf");
  const extra = Waffle.sheet("pcb", "Extra");
  p.documents.push(extra);
  assert.equal(Waffle.projectOf(extra), null, "newly pushed doc is unattached until attachProject/bindProjectOwner");
  Waffle.attachProject(p);
  assert.equal(Waffle.projectOf(extra), p, "Waffle.attachProject attaches all documents without WaffleSignals");
  p.documents = p.documents.filter(d => d !== extra);
  assert.equal(Waffle.projectOf(extra), null, "removed doc no longer resolves via normal ownership");
  const derived = Waffle.sheet("pcb", "DerivedView");
  Waffle.bindProjectOwner(derived, p, {derived: true});
  assert.equal(Waffle.projectOf(derived), p, "derived doc resolves via Waffle.projectOf without project.documents.includes");
  // Mutual eviction: attaching as owned evicts derived ownership, and null without {derived} clears both maps.
  const p2 = Waffle.project("KernelOwner2");
  p2.documents.push(derived);
  Waffle.attachProject(p2);
  assert.equal(Waffle.projectOf(derived), p2, "attachProject transfers ownership from derived to owned");
  p2.documents = p2.documents.filter(d => d !== derived);
  assert.equal(Waffle.projectOf(derived), null, "removing promoted doc does not fall back to stale derived owner");
  Waffle.bindProjectOwner(derived, p, {derived: true});
  assert.equal(Waffle.projectOf(derived), p);
  Waffle.bindProjectOwner(derived, null);
  assert.equal(Waffle.projectOf(derived), null, "bindProjectOwner(doc, null) without derived clears derived entry");
  Waffle.bindProjectOwner(b, p2, {derived: true});
  assert.equal(Waffle.projectOf(b), p2, "promoting owned doc to derived evicts prior owned entry");
  Waffle.bindProjectOwner(b, null, {derived: true});
  assert.equal(Waffle.projectOf(b), null, "clearing derived entry does not fall back to stale owned entry");
}

for (const m of [
  "net-ties", "parts", "spatial", "board-shape", "stackup",
  "pcb-pours", "pcb-text", "pcb-appearance", "sch-appearance", "sch-objects", "hierarchy",
  "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals", "design-query-record",
  "rules", "project-rules", "viastack", "polygon-pour", "panel-geometry", "body-models", "panel",
  "canvas", "path-record", "pdf", "print", "source-file",
  "translator-provenance", "import-reports", "undo-store", "history-edits", "project-session", "diff", "diff-model",
  "diff-export", "history-artwork", "visual-history", "diff-props", "diff-view"
]) require(P.appFile(m + ".js"));

if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const A = Waffle, PP = WafflePolygonPour, T = WafflePCBText, SCH = WaffleSchAppearance;

function waitFor(cond, label, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() >= deadline) return reject(Error("Timed out waiting for: " + label));
      setTimeout(tick, 5);
    };
    tick();
  });
}

// Build a default-ruled board whose project.rules has a non-default clearance (0.4 mm),
// a poured GND polygon (poured with that project's rules), a dynamic .Revision label, and a movable via.
function makePouredProject(name, revision, viaX, extraDocFields = {}) {
  const d = A.sheet("pcb", "Main board");
  d.id = "board-1";
  d.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  Object.assign(d, extraDocFields);
  d.items.push(
    {id: "v1", kind: "via", net: "GND", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi"},
    {id: "v2", kind: "via", net: "SIG", x: viaX, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    {id: "lbl", kind: "label", text: ".Revision", x: 2, y: 2, size: 1.5, layer: "Silk"},
    {...PP.make([[1, 1], [29, 1], [29, 19], [1, 19]], {layer: "Top", net: "GND", pourIndex: 0}), id: "poly"}
  );
  const p = A.project(name);
  p.documents = [d];
  p.library = [];
  p.parameters = {Revision: revision};
  WaffleProjectRules.edit(p, book => {
    const clearance = book.list.find(r => r.type === "clearance");
    if (clearance) clearance.gap = .4;
  });
  PP.apply(d, new Map(), {project: p});
  assert.equal(PP.displayState(d, new Map(), {project: p}), "source", name + ": poured with project rules");
  return p;
}

function makeSchProject(name, revision) {
  const s = A.sheet("schematic", "Sheet 1");
  s.id = "sch-1";
  const def = {id: "def-r", name: "R", symbol: {pins: [{number: "1", x: -5, y: 0}, {number: "2", x: 5, y: 0}], shapes: []}};
  s.items.push(
    {id: "slbl", kind: "label", text: "Rev =Revision", x: 10, y: 10, size: 2.5},
    {id: "spart", kind: "part", def: "def-r", ref: "R1", value: "=Revision", x: 30, y: 20, angle: 0,
      parameters: {Build: "=Revision"}, paramShow: {Build: true}},
    {id: "sframe", kind: "textframe", x: 50, y: 10, w: 30, h: 12, text: "Frame =Revision"}
  );
  const p = A.project(name);
  p.library = [def];
  p.documents = [s];
  p.parameters = {Revision: revision};
  return p;
}

// Reuse history-test.cjs makeRecordingDOM with canvas 2D context + multi-class classList support.
function makeCanvasDOM() {
  const dom = H.makeRecordingDOM();
  const noop = () => {};
  const drawnTexts = [], drawnFills = [];
  const makeCtx = () => new Proxy({
    fillStyle: "#000000",
    strokeStyle: "#000000",
    font: "10px sans-serif",
    measureText(s) {
      const px = parseFloat(this.font) || 2;
      return {width: String(s).length * px * 0.55, alphabeticBaseline: 0, fontBoundingBoxAscent: px * 0.8, fontBoundingBoxDescent: px * 0.2, actualBoundingBoxAscent: px * 0.7};
    },
    getImageData: () => ({data: new Uint8ClampedArray([30, 30, 30, 255])}),
    fill() { drawnFills.push(this.fillStyle); },
    fillText(t) { drawnTexts.push(String(t)); }
  }, {get: (t, k) => (k in t ? t[k] : noop)});

  const origCreate = dom.document.createElement;
  dom.document.createElement = tag => {
    const el = origCreate(tag);
    el.isConnected = true;
    el.width = 300;
    el.height = 180;
    Object.defineProperty(el, "parentNode", {get() { return this.parentElement; }, configurable: true});
    Object.defineProperty(el, "firstChild", {get() { return this.children[0] || null; }, configurable: true});
    Object.defineProperty(el, "firstElementChild", {get() { return this.children[0] || null; }, configurable: true});
    const origAdd = el.classList.add;
    el.classList.add = (...cs) => { for (const c of cs) for (const x of String(c).split(/\s+/)) if (x) origAdd(x); };
    const origRem = el.classList.remove;
    el.classList.remove = (...cs) => { for (const c of cs) for (const x of String(c).split(/\s+/)) if (x) origRem(x); };
    el.insertBefore = (n, ref) => { const i = el.children.indexOf(ref); if (i >= 0) { el.children.splice(i, 0, n); n.parentElement = el; } else el.append(n); return n; };
    el.after = n => { const p = el.parentElement; if (!p) return; const i = p.children.indexOf(el); p.children.splice(i + 1, 0, n); n.parentElement = p; };
    if (String(tag).toLowerCase() === "canvas") {
      const ctx = makeCtx();
      el.getContext = () => ctx;
      el.toDataURL = () => "data:image/png;base64,iVBORw0KGgo=";
    }
    return el;
  };
  const editorArea = dom.document.createElement("div");
  const prevGetById = dom.document.getElementById;
  dom.document.getElementById = id => id === "editor-area" ? editorArea : prevGetById(id);
  return {dom, drawnTexts, drawnFills};
}

require("../support/async-suite.cjs")(async () => {
  // 0b. WaffleSignals.model binds an unattached owned board in Waffle.projectOf.
  {
    const sigProj = A.project("SignalsModel");
    const sigBoard = A.sheet("pcb", "UnattachedBoard");
    sigProj.documents.push(sigBoard);
    assert.equal(Waffle.projectOf(sigBoard), null, "pushed board starts unattached");
    WaffleSignals.model(sigProj, sigBoard);
    assert.equal(Waffle.projectOf(sigBoard), sigProj, "WaffleSignals.model binds owned board in Waffle.projectOf");
  }
  // 1. WaffleImportReports.comparison() attaches project ownership in both Waffle.projectOf and WaffleSignals.projectOf.
  {
    const base = makePouredProject("Imported Board", "REV-1", 12, {sourceName: "Legacy.PcbDoc"});
    Waffle.attachProject(base);
    assert.equal(Waffle.projectOf(base.documents[0]), base);
    const liveProj = makePouredProject("Live Working", "REV-2", 20);
    const session = {};
    const restore = H.saveGlobals(["WaffleLazy", "WaffleNavHost"]);
    try {
      const host = {
        project: () => liveProj, fileSession: () => session, currentId: () => liveProj.documents[0].id,
        doc: () => liveProj.documents[0], on() {}, registerAction() {}, edit(fn) { fn(); }, info() {}, defs: () => new Map()
      };
      globalThis.WaffleNavHost = host;
      globalThis.WaffleLazy = {need: async names => Array.isArray(names) ? names.map(n => globalThis[n]) : globalThis[names]};
      WaffleImportReports.attach(host);
      WaffleImportReports.remember(session, {report: {}, provenance: {fields: []}}, [liveProj.documents[0].id], ["Legacy.PcbDoc"]);
      const separated = await WaffleImportReports.comparison(base);
      assert.notEqual(separated, base, "comparison() returns a separated clone when source provenance is present");
      const sepBoard = separated.documents[0];
      assert.equal(Waffle.projectOf(sepBoard), separated, "comparison() attaches separated project in Waffle.projectOf");
      assert.equal(WaffleSignals.projectOf(sepBoard), separated, "comparison() attaches separated project in WaffleSignals.projectOf");
      assert.equal(Waffle.projectOf(base.documents[0]), base, "comparison() leaves original project ownership intact");
      assert.equal(PP.displayState(sepBoard, new Map()), "source",
        "separated comparison board resolves its own project rules so pours stay current");
    } finally {
      restore();
    }
  }

  // Shared projects for canvas-render tests: P0 ("REV-A") vs P1 ("REV-B"), neither attached to
  // Waffle.projectOf, while WaffleNavHost points to an unrelated live project ("LIVE-ONLY").
  const P0 = makePouredProject("Before Design", "REV-A", 14);
  const P1 = makePouredProject("After Design", "REV-B", 22);
  const liveP = makePouredProject("Unrelated Live", "LIVE-ONLY", 10);
  liveP.rules = {...liveP.rules, list: liveP.rules.list.map(r => r.type === "clearance" ? {...r, gap: .9} : r)};
  const d0 = P0.documents[0], d1 = P1.documents[0];
  assert.equal(Waffle.projectOf(d0), null, "P0 doc is detached");
  assert.equal(Waffle.projectOf(d1), null, "P1 doc is detached");

  // Spy wrapper around real WaffleCanvas.create to record opts.project, real pourState, and real dynamic text.
  const origCreate = WaffleCanvas.create;
  const recorded = [];
  WaffleCanvas.create = canvas => {
    const view = origCreate(canvas);
    const origRender = view.render;
    const origFit = view.fit;
    return {
      ...view,
      fit(doc, defs, scope, measured, project) {
        const res = origFit(doc, defs, scope, measured, project);
        recorded.push({op: "fit", doc, project, camera: view.camera()});
        return res;
      },
      render(doc, defs, opts, measured) {
        const res = origRender(doc, defs, opts, measured);
        const state = doc.kind === "pcb" ? view.pourState(doc, defs, opts && "project" in opts ? opts.project : undefined) : null;
        const lbl = doc.items?.find(i => i.kind === "label");
        const shown = lbl && doc.kind === "pcb" ? T.shownText(lbl.text, opts?.project, doc) : null;
        const boardTextExplicit = doc.kind === "pcb" && lbl ? WaffleCanvas.boardText(lbl, doc, opts?.project).text : null;
        const boardTextGlobal = doc.kind === "pcb" && lbl ? WaffleCanvas.boardText(lbl, doc).text : null;
        recorded.push({op: "render", doc, project: opts?.project, hasProject: !!opts && "project" in opts, state, shown, boardTextExplicit, boardTextGlobal});
        return res;
      }
    };
  };

  const restoreGlobals = H.saveGlobals([
    "document", "WaffleNavHost", "WaffleNavCommon", "WaffleShortcut", "WaffleUI", "WaffleUIKit",
    "Option", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "CSS",
    "addEventListener", "removeEventListener", "WaffleButter"
  ]);

  try {
    const {dom, drawnTexts, drawnFills} = makeCanvasDOM();
    const fakeDoc = dom.document;
    globalThis.document = fakeDoc;
    globalThis.WaffleNavHost = {project: () => liveP, doc: () => liveP.documents[0], docById: () => null, currentId: () => liveP.documents[0].id, defs: () => new Map(), units: () => "mm", info() {}, on() {}, registerAction() {}};
    globalThis.WaffleNavCommon = {
      el: (tag, text, cls) => { const n = fakeDoc.createElement(tag); if (cls) n.classList.add(cls); if (text != null) n.textContent = text; return n; },
      elementIn: (d, tag, text, cls) => { const n = d.createElement(tag); if (cls) n.classList.add(cls); if (text != null) n.textContent = text; return n; },
      classedElement: (d, tag, cls, text) => { const n = d.createElement(tag); if (cls) n.classList.add(cls); if (text != null) n.textContent = text; return n; },
      shortcutTitle() {},
      shortcutParts: () => [],
      cameraFor: (box, w, h, cam) => cam || {cx: (box[0] + box[2]) / 2, cy: (box[1] + box[3]) / 2, scale: 5, referenceScale: 5, flipped: false},
      itemBox: (doc, defs, item) => [item.x - 1, item.y - 1, item.x + 1, item.y + 1]
    };
    globalThis.WaffleShortcut = {render: () => fakeDoc.createElement("kbd")};
    globalThis.WaffleUI = {searchField: n => n};
    globalThis.WaffleUIKit = {
      el: (tag, cls, text) => globalThis.WaffleNavCommon.classedElement(fakeDoc, tag, cls, text),
      menuButton: label => { const b = fakeDoc.createElement("button"); b.textContent = label; return b; },
      button: label => { const b = fakeDoc.createElement("button"); b.textContent = label; return b; },
      iconButton: () => fakeDoc.createElement("button"),
      closeButton: () => fakeDoc.createElement("button"),
      pager: () => { const n = fakeDoc.createElement("div"); n.set = () => {}; return n; },
      tabs: () => fakeDoc.createElement("div"),
      toolbar: () => fakeDoc.createElement("div"),
      list: () => fakeDoc.createElement("div"),
      empty: () => fakeDoc.createElement("div"),
      row: () => { const r = fakeDoc.createElement("div"); r.append(globalThis.WaffleNavCommon.classedElement(fakeDoc, "span", "ui-row-detail", "")); return r; },
      statusLine: () => { const s = fakeDoc.createElement("div"); s.append(globalThis.WaffleNavCommon.classedElement(fakeDoc, "span", "ui-status-text", "")); return s; },
      thumb: ({art}) => { const b = fakeDoc.createElement("button"); if (art) b.append(art); return b; },
      notice: () => fakeDoc.createElement("div"),
      field: () => fakeDoc.createElement("input"),
      segmented: () => fakeDoc.createElement("div"),
      redraw: (_el, fn) => fn()
    };
    require(P.appFile("docs-family.js"));
    globalThis.Option = dom.Option;
    globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 0);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.CSS = {escape: s => String(s)};
    globalThis.addEventListener = () => {};
    globalThis.removeEventListener = () => {};

    // 2. WaffleDiffView: renders both sides with each side's project; staying OPEN on a structurally
    //    shared liveDoc NEVER pollutes WaffleCanvas.boardText(lbl, liveDoc)!
    {
      const U = WaffleUndoStore, J = WaffleJournal;
      const paramProj = makePouredProject("Shared Live", "REV-1", 12);
      const liveDoc = paramProj.documents[0];
      const lbl = liveDoc.items.find(i => i.kind === "label");
      U.reset(paramProj);
      const m0 = U.mark(paramProj);
      paramProj.parameters = {...paramProj.parameters, Revision: "REV-2"};
      const hist = [], fut = [];
      U.checkpoint(hist, fut, m0, "Bump revision");
      J.record(paramProj);
      const snap = U.viewState(hist[0]).project();
      assert.equal(snap.documents[0], liveDoc, "parameter-only edit structurally shares liveDoc");

      const prevHost = globalThis.WaffleNavHost;
      globalThis.WaffleNavHost = {...prevHost, project: () => paramProj, doc: () => liveDoc, docById: id => id === liveDoc.id ? liveDoc : null, currentId: () => liveDoc.id};
      WaffleDiffView.attach(globalThis.WaffleNavHost);
      recorded.length = 0;
      const session = await WaffleDiffView.start({project: snap, label: "Before"}, {project: paramProj, label: "After"});
      try {
        assert.ok(session, "WaffleDiffView.start opened");
        const renders = recorded.filter(r => r.op === "render");
        const beforeRender = renders.find(r => r.project === snap);
        const afterRender = renders.find(r => r.project === paramProj);
        assert.ok(beforeRender && afterRender, "diff-view rendered both before (snap) and after (paramProj)");
        assert.equal(beforeRender.boardTextExplicit, "REV-1", "pane 0 renders historical REV-1");
        assert.equal(afterRender.boardTextExplicit, "REV-2", "pane 1 renders live REV-2");
        assert.equal(beforeRender.state, "source", "before pane pour stays current");
        assert.equal(afterRender.state, "source", "after pane pour stays current");
        // Critical invariant: WHILE WaffleDiffView is STILL OPEN on shared liveDoc, global boardText is NEVER polluted!
        assert.equal(WaffleCanvas.boardText(lbl, liveDoc).text, "REV-2",
          "WaffleCanvas.boardText(lbl, liveDoc) stays REV-2 even while diff-view stays open on snap");
      } finally {
        WaffleDiffView.close(true);
        globalThis.WaffleNavHost = prevHost;
      }
    }

    // 2b. WaffleDiffView with detached P0 vs P1 (neither attached to Waffle.projectOf, unrelated liveP active).
    {
      WaffleDiffView.attach(globalThis.WaffleNavHost);
      recorded.length = 0;
      const session = await WaffleDiffView.start({project: P0, label: "Before"}, {project: P1, label: "After"});
      try {
        assert.ok(session, "WaffleDiffView.start opened for detached pair");
        const renders = recorded.filter(r => r.op === "render");
        const before = renders.find(r => r.doc === d0), after = renders.find(r => r.doc === d1);
        assert.ok(before && after, "diff-view rendered both detached sides");
        assert.equal(before.project, P0); assert.equal(before.state, "source"); assert.equal(before.boardTextExplicit, "REV-A");
        assert.equal(after.project, P1); assert.equal(after.state, "source"); assert.equal(after.boardTextExplicit, "REV-B");
      } finally {
        WaffleDiffView.close(true);
      }
    }

    // 3. WaffleDiffExport (PDF build + HTML export): forwards side project for both overview and thumbnails.
    {
      const model = WaffleDiffModel.create(P0, P1, {from: "Before", to: "After"});
      await model.run();
      assert.ok(model.changes.length > 0, "diff model found the via move between P0 and P1");
      const fakeSession = {model, b: {project: P0}, a: {project: P1}};
      let savedPdf = null, savedHtml = "";
      const exportHost = {project: () => liveP, exportFile: async (name, bytes) => { if (name.endsWith(".pdf")) savedPdf = bytes; else savedHtml = String(bytes); return true; }};

      recorded.length = 0;
      const pdfName = await WaffleDiffExport.pdf(fakeSession, exportHost);
      const pdfRenders = recorded.filter(r => r.op === "render");
      assert.ok(pdfName && savedPdf?.length > 100, "diff-export built PDF bytes");
      assert.ok(pdfRenders.some(r => r.doc === d0 && r.project === P0 && r.state === "source" && r.boardTextExplicit === "REV-A"),
        "diff-export PDF rendered before side with P0");
      assert.ok(pdfRenders.some(r => r.doc === d1 && r.project === P1 && r.state === "source" && r.boardTextExplicit === "REV-B"),
        "diff-export PDF rendered after side with P1");

      recorded.length = 0;
      await WaffleDiffExport.html(fakeSession, exportHost);
      const htmlRenders = recorded.filter(r => r.op === "render");
      assert.ok(savedHtml.includes("<img"), "diff-export HTML embedded rendered thumbnails");
      assert.ok(htmlRenders.some(r => r.doc === d0 && r.project === P0 && r.state === "source" && r.boardTextExplicit === "REV-A"),
        "diff-export HTML thumbnail rendered before side with P0");
      assert.ok(htmlRenders.some(r => r.doc === d1 && r.project === P1 && r.state === "source" && r.boardTextExplicit === "REV-B"),
        "diff-export HTML thumbnail rendered after side with P1");
    }

    // 4. Schematic =Param dynamic text resolves against opts.project (NOT live SCH global context) in offscreen renders,
    //    WafflePrint.build(..., {date, parameters}) preserves print parameter overrides, and staticOptions preserves dark theme!
    {
      const liveSch = makeSchProject("LiveSch", "SCH-LIVE");
      const histSch = makeSchProject("HistSch", "SCH-HIST");
      const histDoc = histSch.documents[0];
      const histDefs = new Map(histSch.library.map(d => [d.id, d]));
      SCH.setProject(liveSch);
      try {
        assert.equal(SCH.displayText("=Revision", histDoc), "SCH-LIVE", "SCH global context is set to liveSch");
        assert.equal(SCH.displayText("=Revision", histDoc, null), "*", "explicit null project does NOT fall back to SCH global context");
        drawnTexts.length = 0;
        WaffleHistoryArtwork.render(histDoc, histDefs, {w: 240, h: 160, project: histSch});
        assert.ok(drawnTexts.includes("Rev SCH-HIST"), "schematic label =Revision resolves against opts.project (SCH-HIST), not liveSch");
        assert.ok(drawnTexts.includes("SCH-HIST"), "schematic part value/param =Revision resolves against opts.project (SCH-HIST)");
        assert.ok(drawnTexts.includes("Frame SCH-HIST"), "schematic textframe =Revision resolves against opts.project (SCH-HIST)");
        assert.ok(!drawnTexts.some(t => t.includes("SCH-LIVE")), "offscreen schematic render never leaks live SCH.setProject context");
        assert.equal(SCH.displayText("=Revision", histDoc), "SCH-LIVE", "SCH global context remains untouched after offscreen render");

        // 4b. WafflePrint.build(..., {date, parameters}) resolves =Date and =CustomParam in schematic text!
        const printProj = makeSchProject("PrintSch", "REV-ORIG");
        const pSheet = printProj.documents[0];
        pSheet.items.push(
          {id: "plbl-date", kind: "label", text: "Date =Date", x: 10, y: 30, size: 2.5},
          {id: "plbl-custom", kind: "label", text: "Tag =CustomParam", x: 10, y: 40, size: 2.5},
          {id: "ppart-custom", kind: "part", def: "def-r", ref: "R2", value: "=CustomParam", x: 30, y: 40, angle: 0,
            parameters: {Issued: "=Date"}, paramShow: {Issued: true}},
          {id: "pframe-custom", kind: "textframe", x: 50, y: 30, w: 40, h: 12, text: "Box =CustomParam"}
        );
        const built = WafflePrint.build(printProj, {documents: [pSheet.id], date: new Date("2026-04-15T12:00:00Z"), parameters: {CustomParam: "OVR-99"}});
        const pdfTexts = built.pages.flatMap(pg => pg.list.filter(op => op.k === "t").map(op => op.u ?? op.s ?? ""));
        assert.ok(pdfTexts.some(t => t.includes("Date 2026-04-15")), "WafflePrint.build resolves =Date override in schematic label");
        assert.ok(pdfTexts.some(t => t.includes("Tag OVR-99")), "WafflePrint.build resolves =CustomParam override in schematic label");
        assert.ok(pdfTexts.some(t => t === "OVR-99"), "WafflePrint.build resolves =CustomParam override in part value");
        assert.ok(pdfTexts.some(t => t === "2026-04-15"), "WafflePrint.build resolves =Date override in part parameter");
        assert.ok(pdfTexts.some(t => t.includes("Box OVR-99")), "WafflePrint.build resolves =CustomParam override in textframe");

        // 4c. staticOptions sets static: true (NOT print: true), preserving dark schematic theme styling!
        const sOpts = WaffleCanvas.staticOptions(histDoc, histSch);
        assert.equal(sOpts.static, true, "staticOptions sets static: true");
        assert.equal(sOpts.print, undefined, "staticOptions does not force print: true");
        const darkProj = makeSchProject("DarkSch", "DARK-1");
        const darkSheet = darkProj.documents[0];
        darkSheet.items.push({id: "dframe", kind: "textframe", role: "frame", x: 10, y: 50, w: 40, h: 20, text: "Dark Block"});
        const prevPaper = SCH.paper;
        SCH.setTheme?.({paper: "#1e2228"});
        try {
          drawnFills.length = 0;
          WaffleHistoryArtwork.render(darkSheet, new Map(darkProj.library.map(d => [d.id, d])), {w: 240, h: 160, project: darkProj});
          assert.ok(drawnFills.includes("rgba(148,163,184,0.08)"),
            "offscreen history-artwork thumbnail preserves dark schematic frame styling instead of white-paper print");
          assert.ok(!drawnFills.includes("rgba(71,85,105,0.045)"),
            "offscreen thumbnail does not leak light/white-paper frame fill under dark theme");
        } finally {
          SCH.setTheme?.({paper: prevPaper});
        }
      } finally {
        SCH.setProject(null);
      }
    }

    // 5. Historical panel document fit() + render() in WaffleHistoryArtwork and WaffleDiffView!
    {
      const makePanelProj = (name, rev, trackY) => {
        const p = makePouredProject(name, rev, 14);
        const b = p.documents[0];
        b.items.push({id: "trk1", kind: "track", layer: "Top", width: .4, net: "SIG", points: [[3, trackY], [27, trackY]]});
        const panel = WafflePanel.create(p, {board: b.id, rows: 1, cols: 2, spacing: 2,
          rails: {top: false, bottom: false, left: false, right: false},
          fiducials: {enabled: false}, tooling: {enabled: false}, text: {enabled: false}});
        panel.id = "panel-1";
        p.documents.push(panel);
        return {p, b, panel};
      };
      const pan0 = makePanelProj("PanelBefore", "PAN-1", 8);
      const pan1 = makePanelProj("PanelAfter", "PAN-2", 14);
      const expectedLayout = WafflePanel.layout(pan0.p, pan0.panel, new Map());

      // 5a. WaffleHistoryArtwork.render on historical detached panel fits & renders with explicit project!
      recorded.length = 0;
      const art = WaffleHistoryArtwork.render(pan0.panel, new Map(), {w: 160, h: 100, project: pan0.p});
      assert.ok(art, "history-artwork renders historical panel document");
      const fitCall = recorded.find(r => r.op === "fit" && r.doc === pan0.panel);
      const renderCall = recorded.find(r => r.op === "render" && r.doc === pan0.panel);
      assert.ok(fitCall && renderCall, "history-artwork called fit() and render() on panel");
      assert.equal(fitCall.project, pan0.p, "history-artwork passes project to view.fit() for panel");
      assert.ok(Math.abs(fitCall.camera.cx - expectedLayout.W / 2) < 1e-6, "history-artwork fit() centers on panel bounds");
      assert.equal(renderCall.project, pan0.p, "history-artwork passes project to view.render() for panel");

      // 5b. WaffleDiffView on historical detached panel pair fits & renders both panes with each side's project!
      WaffleDiffView.attach(globalThis.WaffleNavHost);
      recorded.length = 0;
      const session = await WaffleDiffView.start({project: pan0.p, label: "Before"}, {project: pan1.p, label: "After"}, {doc: "panel-1"});
      try {
        assert.ok(session, "WaffleDiffView opened on panel document");
        const panelFits = recorded.filter(r => r.op === "fit" && r.doc?.id === "panel-1");
        const panelRenders = recorded.filter(r => r.op === "render" && r.doc?.id === "panel-1");
        assert.ok(panelFits.some(r => r.project === pan1.p || r.project === pan0.p), "diff-view fitDoc passes side project for panel");
        assert.ok(panelRenders.some(r => r.project === pan0.p), "diff-view rendered before panel with pan0.p");
        assert.ok(panelRenders.some(r => r.project === pan1.p), "diff-view rendered after panel with pan1.p");
      } finally {
        WaffleDiffView.close(true);
      }
    }

    // 6. Real WaffleViewsPanel consumer (and WaffleDocsFamily.drawRegion) forwards project to WaffleHistoryArtwork!
    {
      require(P.appFile("views-panel.js"));
      const slideProj = makePouredProject("Slide Project", "SLIDE-R1", 15);
      const slideDoc = slideProj.documents[0];
      slideProj.savedViews = [{id: "sv-1", name: "Main", documentId: slideDoc.id, camera: {center: [15, 10], scale: 5}, viewport: {pixelWidth: 300, pixelHeight: 180}}];
      slideProj.slides = [{id: "sl-1", name: "Overview", documentId: slideDoc.id, aspect: "16:9", source: {kind: "savedView", savedViewId: "sv-1"}}];
      const prevHost = globalThis.WaffleNavHost;
      globalThis.WaffleNavHost = {
        ...prevHost,
        project: () => slideProj,
        doc: () => slideDoc,
        docById: id => id === slideDoc.id ? slideDoc : null,
        defs: () => new Map(),
        documentRefs: () => [slideDoc]
      };
      globalThis.WaffleButter = {
        state: f => ({enabled: f === "slides"}),
        run: async id => id === "butter.slides.list"
          ? {result: {deck: {id: "d1"}, slides: [{id: "sl-1", name: "Overview", documentId: slideDoc.id, status: "ready", source: {kind: "savedView", savedViewId: "sv-1"}}], total: 1}}
          : {result: {views: [], total: 0}}
      };
      try {
        recorded.length = 0;
        await WaffleViewsPanel.open("slides");
        await waitFor(() => recorded.some(r => r.op === "render" && r.doc === slideDoc), "WaffleViewsPanel slide thumbnail render");
        const slideRender = recorded.find(r => r.op === "render" && r.doc === slideDoc);
        assert.equal(slideRender.project, slideProj, "WaffleViewsPanel forwards slideProj through WaffleDocsFamily.drawRegion");
        assert.equal(slideRender.state, "source", "WaffleViewsPanel thumbnail pour stays current/filled");
        assert.equal(slideRender.boardTextExplicit, "SLIDE-R1", "WaffleViewsPanel thumbnail dynamic text resolves to SLIDE-R1");
      } finally {
        WaffleViewsPanel.close();
        globalThis.WaffleNavHost = prevHost;
      }
    }

    // 7. WaffleVisualHistory: preview display and row before/after mini-thumbnails forward historical snapshot project.
    {
      const U = WaffleUndoStore, J = WaffleJournal;
      const histProj = makePouredProject("Session Board", "REV-1", 12);
      const histDoc = histProj.documents[0];
      U.reset(histProj);
      const m0 = U.mark(histProj);
      histProj.parameters.Revision = "REV-2";
      histDoc.items.find(i => i.id === "v2").x = 24;
      PP.apply(histDoc, new Map(), {project: histProj});
      const history = [], future = [];
      U.checkpoint(history, future, m0, "Move via");
      J.record(histProj);
      const m1 = U.mark(histProj);
      const extraBoard = makePouredProject("Extra Board", "REV-2", 18).documents[0];
      extraBoard.id = "board-2";
      histProj.documents.push(extraBoard);
      PP.apply(extraBoard, new Map(), {project: histProj});
      U.checkpoint(history, future, m1, "Add board");
      J.record(histProj);
      const liveMark = U.live(2);

      const vhHost = {
        project: () => histProj,
        doc: () => histDoc,
        docById: id => histProj.documents.find(d => d.id === id) || null,
        currentId: () => histDoc.id,
        defs: () => new Map(),
        fileSession: () => "sess-1",
        info() {}
      };
      const panel = fakeDoc.createElement("div"), list = fakeDoc.createElement("div");
      panel.append(list);
      const state = {list: [{label: "Open"}, {label: "Move via"}, {label: "Add board"}], at: 2};
      const marks = [history[0], history[1], liveMark];
      const step1Changes = U.changes(marks[0], marks[1]);
      const step2Changes = U.changes(marks[1], marks[2]);
      const vh = WaffleVisualHistory.mount(vhHost, {list}, {
        tree: (_s, i) => marks[i],
        stepLabel: (_s, i) => i === 0 ? {label: "Open", docs: [histDoc], changes: []}
          : i === 1 ? {label: "Move via", docs: [histDoc], changes: step1Changes, rows: step1Changes}
          : {label: "Add board", docs: [extraBoard], changes: step2Changes, rows: step2Changes},
        preview() {}
      });
      try {
        recorded.length = 0;
        vh.show(true);
        vh.update(state);
        await waitFor(() =>
          recorded.some(r => r.op === "render" && r.project?.parameters?.Revision === "REV-1") &&
          recorded.some(r => r.op === "render" && r.project?.parameters?.Revision === "REV-2" && r.doc?.id === "board-1") &&
          recorded.some(r => r.op === "render" && r.doc?.id === "board-2"),
        "visual-history pair() thumbnails");
        const step2Doc = recorded.find(r => r.op === "render" && r.doc?.id === "board-2");
        assert.equal(step2Doc.project?.parameters?.Revision, "REV-2", "visual-history whole-doc thumbnail passes snapshot project");
        assert.equal(step2Doc.state, "source", "visual-history whole-doc pour stays current/filled");

        recorded.length = 0;
        vh.selectBranch(marks[0], "Initial state");
        await waitFor(() => recorded.some(r => r.op === "render"), "visual-history preview render");
        const preview = recorded.find(r => r.op === "render");
        assert.equal(preview.project?.parameters?.Revision, "REV-1", "visual-history preview passes historical project");
        assert.equal(preview.state, "source", "visual-history preview pour stays current/filled");
        assert.equal(preview.boardTextExplicit, "REV-1", "visual-history preview dynamic text resolves to REV-1");
      } finally {
        vh.close();
      }
    }

    // 8. WaffleThemePicker.renderThumb passes its sample design project (not undefined or liveP) to both fit() and render().
    {
      for (const mod of ["theme", "theme-library", "theme-picker"]) require(P.appFile(mod + ".js"));
      recorded.length = 0;
      const preset = WaffleThemes.list()[0].id;
      WaffleThemePicker.renderThumb(preset, "pcb");
      WaffleThemePicker.renderThumb(preset, "sch");
      const fits = recorded.filter(r => r.op === "fit");
      const renders = recorded.filter(r => r.op === "render");
      assert.equal(fits.length, 2, "theme-picker fit() called for pcb and sch");
      assert.equal(renders.length, 2, "theme-picker render() called for pcb and sch");
      for (const r of [...fits, ...renders]) {
        assert.ok(r.project && r.project !== liveP && r.project.documents.includes(r.doc),
          "theme-picker passes sample design project to both fit() and render()");
      }
    }

    console.log("diff-canvas-project: ok");
  } finally {
    WaffleCanvas.create = origCreate;
    restoreGlobals();
  }
});
