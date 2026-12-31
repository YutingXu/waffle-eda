"use strict";
// Regression tests for forwarding each side/snapshot's own project into WaffleCanvas.render
// (diff-view.js, diff-export.js, history-artwork.js, docs-family.js, visual-history.js)
// and attaching WaffleSignals in WaffleImportReports.comparison (import-reports.js).
// Run: node tests/history/diff-canvas-project.cjs
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");

for (const m of [
  "uuid-v7", "model", "net-ties", "parts", "spatial", "board-shape", "stackup",
  "pcb-pours", "pcb-text", "pcb-appearance", "sch-appearance", "sch-objects", "hierarchy",
  "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals", "design-query-record",
  "rules", "project-rules", "viastack", "polygon-pour", "canvas", "path-record", "pdf", "print", "source-file",
  "translator-provenance", "import-reports", "undo-store", "history-edits", "diff", "diff-model",
  "diff-export", "history-artwork", "docs-family", "visual-history", "diff-props", "diff-view"
]) require(P.appFile(m + ".js"));

if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const A = Waffle, R = WaffleRules, PP = WafflePolygonPour, T = WafflePCBText;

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

// Minimal headless DOM + 2D canvas context so diff-view.js, diff-export.js HTML thumbnails,
// history-artwork.js, docs-family.js, and visual-history.js run in both Node and JSC.
function makeFakeDom() {
  const noop = () => {};
  const makeCtx = () => new Proxy({
    fillStyle: "#000000",
    strokeStyle: "#000000",
    font: "10px sans-serif",
    measureText: s => ({width: String(s).length * 6}),
    getImageData: () => ({data: new Uint8ClampedArray([30, 30, 30, 255])})
  }, {get: (t, k) => (k in t ? t[k] : noop)});

  const makeEl = tag => {
    const classes = new Set(), attrs = new Map(), listeners = new Map(), children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      localName: String(tag).toLowerCase(),
      nodeType: 1,
      children,
      parentNode: null,
      parentElement: null,
      isConnected: true,
      hidden: false,
      disabled: false,
      tabIndex: 0,
      textContent: "",
      value: "",
      checked: false,
      width: 300,
      height: 180,
      clientWidth: 300,
      clientHeight: 180,
      scrollTop: 0,
      dataset: {},
      style: {
        cssText: "",
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; }
      },
      classList: {
        add(...cs) { for (const c of cs) for (const x of String(c).split(/\s+/)) if (x) classes.add(x); },
        remove(...cs) { for (const c of cs) classes.delete(c); },
        toggle(c, on) { const next = on === undefined ? !classes.has(c) : !!on; if (next) classes.add(c); else classes.delete(c); return next; },
        contains(c) { return classes.has(c); }
      },
      get firstChild() { return children[0] || null; },
      get lastChild() { return children[children.length - 1] || null; },
      get firstElementChild() { return children[0] || null; },
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); for (const x of String(v || "").split(/\s+/)) if (x) classes.add(x); },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === "class") this.className = v; if (k === "id") this.id = String(v); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...nodes) {
        for (const n of nodes) {
          if (!n || typeof n === "string") continue;
          n.parentNode = n.parentElement = el;
          children.push(n);
        }
      },
      prepend(...nodes) {
        for (const n of nodes.reverse()) {
          if (!n || typeof n === "string") continue;
          n.parentNode = n.parentElement = el;
          children.unshift(n);
        }
      },
      insertBefore(n, ref) {
        if (!n) return n;
        n.parentNode = n.parentElement = el;
        const i = children.indexOf(ref);
        if (i < 0) children.push(n); else children.splice(i, 0, n);
        return n;
      },
      before(n) { if (el.parentNode) el.parentNode.insertBefore(n, el); },
      after(n) {
        if (!el.parentNode) return;
        const siblings = el.parentNode.children, i = siblings.indexOf(el);
        n.parentNode = n.parentElement = el.parentNode;
        siblings.splice(i + 1, 0, n);
      },
      replaceChildren(...nodes) { children.length = 0; el.append(...nodes); },
      remove() {
        if (!el.parentNode) return;
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
        el.parentNode = el.parentElement = null;
      },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      removeEventListener(type, fn) { const l = listeners.get(type); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } },
      matches(sel) { return String(sel).split(",").some(s => s.trim().startsWith(".") && classes.has(s.trim().slice(1))); },
      closest() { return null; },
      focus() {},
      blur() {},
      select() {},
      add(opt) { el.append(opt); },
      get options() { return children; },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : null;
        for (const c of children) {
          if (cls && c.classList?.contains(cls)) return c;
          const hit = c.querySelector?.(sel);
          if (hit) return hit;
        }
        return null;
      },
      querySelectorAll() { return []; },
      getBoundingClientRect: () => ({left: 0, top: 0, width: 320, height: 200, right: 320, bottom: 200}),
      getContext: () => makeCtx(),
      toDataURL: () => "data:image/png;base64,AA=="
    };
    return el;
  };
  const body = makeEl("body"), documentElement = makeEl("html");
  return {
    body,
    documentElement,
    hidden: false,
    activeElement: body,
    createElement: makeEl,
    createElementNS: (_ns, tag) => makeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop
  };
}

require("../support/async-suite.cjs")(async () => {
  // 1. WaffleImportReports.comparison(model) attaches WaffleSignals to the cloned project
  //    and leaves the original untouched.
  {
    const orig = makePouredProject("Imported Rev 1", "REV-ORIG", 15, {sourceName: "Legacy.PcbDoc"});
    WaffleSignals.attach(orig);
    assert.equal(WaffleSignals.projectOf(orig.documents[0]), orig);
    const live = makePouredProject("Live Working", "REV-LIVE", 20);
    const session = {};
    const host = {
      project: () => live, fileSession: () => session, currentId: () => live.documents[0].id,
      doc: () => live.documents[0], on() {}, registerAction() {}, edit(fn) { fn(); }, info() {}, defs: () => new Map()
    };
    WaffleImportReports.attach(host);
    WaffleImportReports.remember(session, {report: {}, provenance: {fields: []}}, [live.documents[0].id], ["Legacy.PcbDoc"]);
    const prevLazy = globalThis.WaffleLazy;
    globalThis.WaffleLazy = {
      need: names => Promise.resolve(Array.isArray(names) ? names.map(n => globalThis[n]) : globalThis[names])
    };
    try {
      const copy = await WaffleImportReports.comparison(orig);
      assert.notEqual(copy, orig, "comparison() clones legacy revisions");
      assert.notEqual(copy.documents[0], orig.documents[0], "comparison() clones documents");
      assert.equal(WaffleSignals.projectOf(copy.documents[0]), copy, "comparison() attaches WaffleSignals to the cloned copy");
      assert.equal(WaffleSignals.projectOf(orig.documents[0]), orig, "comparison() leaves the original model's WaffleSignals ownership intact");
      assert.equal(PP.displayState(copy.documents[0], new Map()), "source", "detached pour check on comparison() copy stays current via attached WaffleSignals");
    } finally {
      globalThis.WaffleLazy = prevLazy;
    }
  }

  // Shared projects for canvas-render tests: P0 ("REV-A") vs P1 ("REV-B"), neither attached to
  // WaffleSignals, while WaffleNavHost points to an unrelated live project ("LIVE-ONLY").
  const P0 = makePouredProject("Before Design", "REV-A", 14);
  const P1 = makePouredProject("After Design", "REV-B", 22);
  const liveP = makePouredProject("Unrelated Live", "LIVE-ONLY", 10);
  // Make liveP's rules incompatible with P0/P1 pours so falling back to liveP would break pours too.
  liveP.rules = {...liveP.rules, list: liveP.rules.list.map(r => r.type === "clearance" ? {...r, gap: .9} : r)};
  const d0 = P0.documents[0], d1 = P1.documents[0];
  assert.equal(WaffleSignals.projectOf(d0), null, "P0 doc is detached from WaffleSignals");
  assert.equal(WaffleSignals.projectOf(d1), null, "P1 doc is detached from WaffleSignals");

  // Spy wrapper around real WaffleCanvas.create to record opts.project, real pourState, and real dynamic text.
  const origCreate = WaffleCanvas.create;
  const recorded = [];
  WaffleCanvas.create = canvas => {
    const view = origCreate(canvas);
    const origRender = view.render;
    return {
      ...view,
      render(doc, defs, opts, measured) {
        const res = origRender(doc, defs, opts, measured);
        const state = doc.kind === "pcb" ? view.pourState(doc, defs, opts && "project" in opts ? opts.project : undefined) : null;
        const lbl = doc.items?.find(i => i.kind === "label");
        const shown = lbl ? T.shownText(lbl.text, opts?.project, doc) : null;
        const boardTextShown = doc.kind === "pcb" && lbl ? WaffleCanvas.boardText(lbl, doc).text : null;
        recorded.push({doc, project: opts?.project, hasProject: !!opts && "project" in opts, state, shown, boardTextShown});
        return res;
      }
    };
  };

  const prevDoc = globalThis.document;
  const prevNavHost = globalThis.WaffleNavHost;
  const prevNavCommon = globalThis.WaffleNavCommon;
  const prevShortcut = globalThis.WaffleShortcut;
  const prevUI = globalThis.WaffleUI;
  const prevUIKit = globalThis.WaffleUIKit;
  const prevOption = globalThis.Option;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevResizeObserver = globalThis.ResizeObserver;
  const prevCSS = globalThis.CSS;
  const prevAddEvt = globalThis.addEventListener;
  const prevRemEvt = globalThis.removeEventListener;

  try {
    const fakeDoc = makeFakeDom();
    globalThis.document = fakeDoc;
    globalThis.WaffleNavHost = {project: () => liveP, doc: () => liveP.documents[0], docById: () => null, currentId: () => liveP.documents[0].id, units: () => "mm", info() {}, on() {}, registerAction() {}};
    globalThis.WaffleNavCommon = {
      el: (tag, text, cls) => { const n = fakeDoc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
      elementIn: (d, tag, text, cls) => { const n = d.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
      classedElement: (d, tag, cls, text) => { const n = d.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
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
      closeButton: () => fakeDoc.createElement("button"),
      pager: () => { const n = fakeDoc.createElement("div"); n.set = () => {}; return n; },
      row: () => { const r = fakeDoc.createElement("div"); r.append(globalThis.WaffleNavCommon.classedElement(fakeDoc, "span", "ui-row-detail", "")); return r; },
      statusLine: () => fakeDoc.createElement("div")
    };
    globalThis.Option = function Option(text, value) { const o = fakeDoc.createElement("option"); o.textContent = text; o.value = value; return o; };
    globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 0);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.CSS = {escape: s => String(s)};
    globalThis.addEventListener = () => {};
    globalThis.removeEventListener = () => {};

    // 2. WaffleDiffExport: PDF overview + PDF pairs + HTML pairs pass each side's project.
    const m = WaffleDiffModel.create(P0, P1, {from: "Rev A", to: "Rev B"});
    await m.run({});
    assert.ok(m.changes.length > 0, "diff finds changes between P0 and P1");

    const exportHost = {project: () => liveP, exportFile: () => true};

    recorded.length = 0;
    await WaffleDiffExport.pdf({model: m, b: {project: P0}, a: {project: P1}}, exportHost);
    const pdfBefore = recorded.filter(r => r.doc === d0);
    const pdfAfter = recorded.filter(r => r.doc === d1);
    assert.ok(pdfBefore.length >= 1, "PDF export rendered before board");
    assert.ok(pdfAfter.length >= 1, "PDF export rendered after board");
    for (const r of pdfBefore) {
      assert.equal(r.project, P0, "PDF before render passes P0 as opts.project");
      assert.equal(r.state, "source", "PDF before pour stays current/filled");
      assert.equal(r.shown, "REV-A", "PDF before dynamic text resolves against P0");
      assert.equal(r.boardTextShown, "REV-A", "PDF before WaffleCanvas.boardText resolves against P0");
    }
    for (const r of pdfAfter) {
      assert.equal(r.project, P1, "PDF after render passes P1 as opts.project");
      assert.equal(r.state, "source", "PDF after pour stays current/filled");
      assert.equal(r.shown, "REV-B", "PDF after dynamic text resolves against P1");
      assert.equal(r.boardTextShown, "REV-B", "PDF after WaffleCanvas.boardText resolves against P1");
    }

    // Deleted-board (sides.after == null) PDF overview + schematic sheet diff export check.
    {
      const Pdel0 = makePouredProject("Deleted Board Before", "REV-DEL-0", 14);
      const sch0 = A.sheet("schematic", "Power Sheet");
      sch0.id = "sch-1";
      sch0.items.push({id: "w1", kind: "wire", points: [[0, 0], [10, 0]]});
      Pdel0.documents.push(sch0);
      const Pdel1 = A.project("Deleted Board After");
      Pdel1.library = [];
      Pdel1.parameters = {Revision: "REV-DEL-1"};
      const sch1 = A.sheet("schematic", "Power Sheet");
      sch1.id = "sch-1";
      sch1.items.push({id: "w1", kind: "wire", points: [[0, 0], [20, 0]]});
      Pdel1.documents = [sch1];
      const mDel = WaffleDiffModel.create(Pdel0, Pdel1, {from: "With board", to: "Board deleted"});
      await mDel.run({});
      recorded.length = 0;
      await WaffleDiffExport.pdf({model: mDel, b: {project: Pdel0}, a: {project: Pdel1}}, exportHost);
      const deletedBoardRenders = recorded.filter(r => r.doc === Pdel0.documents[0]);
      const schBeforeRenders = recorded.filter(r => r.doc === sch0);
      const schAfterRenders = recorded.filter(r => r.doc === sch1);
      assert.ok(deletedBoardRenders.length >= 1, "PDF export rendered deleted-board overview from before side");
      for (const r of deletedBoardRenders) {
        assert.equal(r.project, Pdel0, "deleted-board overview passes before project Pdel0");
        assert.equal(r.state, "source", "deleted-board overview pour stays current/filled");
        assert.equal(r.boardTextShown, "REV-DEL-0", "deleted-board overview dynamic text resolves against Pdel0");
      }
      assert.ok(schBeforeRenders.length >= 1 && schAfterRenders.length >= 1, "PDF export rendered schematic before and after");
      for (const r of schBeforeRenders) assert.equal(r.project, Pdel0, "schematic before render passes Pdel0");
      for (const r of schAfterRenders) assert.equal(r.project, Pdel1, "schematic after render passes Pdel1");
    }

    // Also when called with {model: m} only (without S.b/S.a), diff-export falls back to m.P0/m.P1.
    recorded.length = 0;
    await WaffleDiffExport.pdf({model: m}, exportHost);
    assert.ok(recorded.some(r => r.doc === d0 && r.project === P0 && r.state === "source"), "PDF export without S.b uses m.P0");
    assert.ok(recorded.some(r => r.doc === d1 && r.project === P1 && r.state === "source"), "PDF export without S.a uses m.P1");

    // HTML export thumbnails.
    recorded.length = 0;
    await WaffleDiffExport.html({model: m, b: {project: P0}, a: {project: P1}}, exportHost);
    const htmlBefore = recorded.filter(r => r.doc === d0);
    const htmlAfter = recorded.filter(r => r.doc === d1);
    assert.ok(htmlBefore.length >= 1 && htmlAfter.length >= 1, "HTML export rendered both before and after thumbnails");
    for (const r of htmlBefore) {
      assert.equal(r.project, P0, "HTML before thumbnail passes P0 as opts.project");
      assert.equal(r.state, "source", "HTML before pour stays current/filled");
      assert.equal(r.shown, "REV-A", "HTML before dynamic text resolves against P0");
    }
    for (const r of htmlAfter) {
      assert.equal(r.project, P1, "HTML after thumbnail passes P1 as opts.project");
      assert.equal(r.state, "source", "HTML after pour stays current/filled");
      assert.equal(r.shown, "REV-B", "HTML after dynamic text resolves against P1");
    }

    // 3. WaffleDiffView: renders before pane with S.b.project and after pane with S.a.project.
    recorded.length = 0;
    WaffleDiffView.attach(globalThis.WaffleNavHost);
    try {
      await WaffleDiffView.start({project: P0, label: "Rev A"}, {project: P1, label: "Rev B"}, {doc: d0.id});
      const dvBefore = recorded.filter(r => r.doc === d0);
      const dvAfter = recorded.filter(r => r.doc === d1);
      assert.ok(dvBefore.length >= 1 && dvAfter.length >= 1, "diff-view rendered both before and after panes");
      for (const r of dvBefore) {
        assert.equal(r.project, P0, "diff-view before pane passes S.b.project");
        assert.equal(r.state, "source", "diff-view before pour stays current/filled");
        assert.equal(r.shown, "REV-A", "diff-view before dynamic text resolves against P0");
      }
      for (const r of dvAfter) {
        assert.equal(r.project, P1, "diff-view after pane passes S.a.project");
        assert.equal(r.state, "source", "diff-view after pour stays current/filled");
        assert.equal(r.shown, "REV-B", "diff-view after dynamic text resolves against P1");
      }
    } finally {
      WaffleDiffView.close(true);
    }

    // 4. WaffleHistoryArtwork.render (project, project: undefined, project: null) + WaffleDocsFamily.drawRegion.
    recorded.length = 0;
    WaffleHistoryArtwork.render(d0, new Map(), {w: 120, h: 80, project: P0});
    assert.equal(recorded.length, 1, "history-artwork rendered once");
    assert.equal(recorded[0].project, P0, "history-artwork forwards project in opts.project");
    assert.equal(recorded[0].state, "source", "history-artwork pour stays current/filled");
    assert.equal(recorded[0].shown, "REV-A", "history-artwork dynamic text resolves against passed project");
    assert.equal(recorded[0].boardTextShown, "REV-A", "history-artwork WaffleCanvas.boardText resolves against P0");

    recorded.length = 0;
    WaffleHistoryArtwork.render(d0, new Map(), {w: 120, h: 80, project: undefined});
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].hasProject, false, "history-artwork omits project key when project is undefined");

    recorded.length = 0;
    WaffleHistoryArtwork.render(d0, new Map(), {w: 120, h: 80, project: null});
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].hasProject, true, "history-artwork preserves explicit null project");
    assert.equal(recorded[0].project, null, "history-artwork passes null project through");

    // Structurally shared live doc after parameter-only edit: rendering an older snapshot
    // must not leave textProjects/textRevisions polluted or flip WaffleCanvas.boardText on liveDoc.
    {
      const U = WaffleUndoStore, J = WaffleJournal;
      const paramProj = makePouredProject("Param Live", "REV-1", 12);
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
      assert.equal(snap.parameters.Revision, "REV-1");

      const savedHost = globalThis.WaffleNavHost;
      globalThis.WaffleNavHost = {...savedHost, project: () => paramProj, doc: () => liveDoc};
      try {
        assert.equal(WaffleCanvas.boardText(lbl, liveDoc).text, "REV-2", "before preview, live boardText is REV-2");
        recorded.length = 0;
        WaffleHistoryArtwork.render(snap.documents[0], new Map(), {w: 120, h: 80, project: snap});
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0].boardTextShown, "REV-1", "during historical preview, boardText resolves to REV-1");
        assert.equal(WaffleCanvas.boardText(lbl, liveDoc).text, "REV-2", "after history-artwork render, liveDoc boardText stays REV-2 (no textProjects pollution)");

        // If drawImage throws inside history-artwork, finally { view.invalidate(); } still cleans up textProjects.
        const origCreateEl = fakeDoc.createElement;
        fakeDoc.createElement = tag => {
          const el = origCreateEl(tag);
          if (tag === "canvas") el.getContext = () => ({drawImage() { throw Error("boom"); }});
          return el;
        };
        try {
          assert.throws(() => WaffleHistoryArtwork.render(snap.documents[0], new Map(), {w: 120, h: 80, project: snap}), /boom/);
          assert.equal(WaffleCanvas.boardText(lbl, liveDoc).text, "REV-2", "after throwing history-artwork render, liveDoc boardText stays REV-2");
        } finally {
          fakeDoc.createElement = origCreateEl;
        }

        // dispose() also clears textProjects/textRevisions for the disposed view.
        const disposedView = origCreate(fakeDoc.createElement("canvas"));
        disposedView.render(liveDoc, new Map(), {project: snap, grid: false});
        assert.equal(WaffleCanvas.boardText(lbl, liveDoc).text, "REV-1", "while explicit-project view is live, boardText sees its explicit project");
        disposedView.dispose();
        assert.equal(WaffleCanvas.boardText(lbl, liveDoc).text, "REV-2", "dispose() clears textProjects/textRevisions for the disposed view");
      } finally {
        globalThis.WaffleNavHost = savedHost;
      }
    }

    recorded.length = 0;
    const target = fakeDoc.createElement("canvas");
    target.parentElement = fakeDoc.createElement("div");
    assert.equal(WaffleDocsFamily.drawRegion(target, d1, new Map(), null, P1), true);
    assert.equal(recorded.length, 1, "docs-family drawRegion rendered once");
    assert.equal(recorded[0].project, P1, "docs-family drawRegion forwards project to history-artwork");
    assert.equal(recorded[0].state, "source", "docs-family drawRegion pour stays current/filled");
    assert.equal(recorded[0].shown, "REV-B", "docs-family drawRegion dynamic text resolves against passed project");

    // 5. WaffleVisualHistory: preview display and row before/after mini-thumbnails forward historical snapshot project.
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
      U.checkpoint(history, future, m0, "Move via and bump revision");
      J.record(histProj);
      const m1 = U.mark(histProj);
      const extraBoard = makePouredProject("Extra Board", "REV-2", 16).documents[0];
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
        // Poll until step 1 (item pair) and step 2 (whole-doc added) rows render via watch.add.
        await waitFor(() =>
          recorded.some(r => r.project?.parameters?.Revision === "REV-1") &&
          recorded.some(r => r.project?.parameters?.Revision === "REV-2" && r.doc?.id === "board-1") &&
          recorded.some(r => r.doc?.id === "board-2"),
        "visual-history pair() thumbnails");
        const step1Before = recorded.find(r => r.project?.parameters?.Revision === "REV-1");
        const step1After = recorded.find(r => r.project?.parameters?.Revision === "REV-2" && r.doc?.id === "board-1");
        const step2Doc = recorded.find(r => r.doc?.id === "board-2");
        assert.ok(step1Before && step1After, "visual-history pair() rendered before (REV-1) and after (REV-2) mini-thumbnails");
        assert.ok(step2Doc, "visual-history pair() rendered whole added board thumbnail");
        assert.equal(step2Doc.project?.parameters?.Revision, "REV-2", "visual-history whole-doc thumbnail passes snapshot project");
        assert.equal(step2Doc.state, "source", "visual-history whole-doc pour stays current/filled");

        // Selecting step 0 renders full document preview with the historical snapshot project (REV-1) and filled pours.
        recorded.length = 0;
        vh.selectBranch(marks[0], "Initial state");
        await waitFor(() => recorded.length >= 1, "visual-history preview render");
        assert.equal(recorded.length, 1, "visual-history preview rendered historical snapshot");
        assert.equal(recorded[0].project?.parameters?.Revision, "REV-1", "visual-history preview passes historical project");
        assert.equal(recorded[0].state, "source", "visual-history preview pour stays current/filled");
        assert.equal(recorded[0].shown, "REV-1", "visual-history preview dynamic text resolves against historical project");
        assert.equal(recorded[0].boardTextShown, "REV-1", "visual-history preview WaffleCanvas.boardText resolves to REV-1");
      } finally {
        vh.close();
      }
    }

    // 6. WaffleThemePicker.renderThumb passes its sample design project (not undefined or liveP).
    {
      for (const mod of ["theme", "theme-library", "theme-picker"]) require(P.appFile(mod + ".js"));
      recorded.length = 0;
      const preset = WaffleThemes.list()[0].id;
      WaffleThemePicker.renderThumb(preset, "pcb");
      WaffleThemePicker.renderThumb(preset, "sch");
      assert.equal(recorded.length, 2, "theme-picker rendered both sample pcb and sch thumbnails");
      for (const r of recorded) {
        assert.ok(r.project && r.project !== liveP && r.project.documents.includes(r.doc),
          "theme-picker passes the sample design's own project in opts.project");
      }
    }

    console.log("diff-canvas-project: ok");
  } finally {
    WaffleCanvas.create = origCreate;
    globalThis.document = prevDoc;
    globalThis.WaffleNavHost = prevNavHost;
    globalThis.WaffleNavCommon = prevNavCommon;
    globalThis.WaffleShortcut = prevShortcut;
    globalThis.WaffleUI = prevUI;
    globalThis.WaffleUIKit = prevUIKit;
    globalThis.Option = prevOption;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    globalThis.ResizeObserver = prevResizeObserver;
    globalThis.CSS = prevCSS;
    globalThis.addEventListener = prevAddEvt;
    globalThis.removeEventListener = prevRemEvt;
  }
});
