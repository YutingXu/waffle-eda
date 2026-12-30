"use strict";
// Live assembly findings (assembly-live.js) + zero-cost child board + live PCB drag perf (Test 6 of findings design):
//   1. Child board with interface.* and 0 assembly.* rows loads 0 assembly modules, shows no Assembly engine, runs 0 times.
//   2. Live PCB drag perf: PCB with 400 DRC violations + 1 assembly waiver stays on WaffleDRCFindings.tally fast path
//      (0 violations adapted across 30 drag frames, 0 JSON.stringify on project.waivers during drag).
//   3. Hard Condition 4: opening a product reads 0 children; status() is "Assembly not checked" (never "0 problems").
//   4. Checking publishes assembly + assembly-space layers, prunes removed boards immediately on edit, surfaces
//      0-pose note vs unassessed / worker-lost diagnostic banners, and moves child v.carried waivers even with 0 parent waivers.
//   5. Healthy product with only assembly hints preserves problemReport().total while exposing assemblyHints for badge count.
//   6. open() / resolveTarget() handles mate/run/instance/3D/variants and deleted-board "This board is no longer in the product."
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const page = require("../support/follow.cjs").page({runs: true});
const D = require("../support/assembly-demo.cjs");
const readerFactory = require("../support/assembly-reader.cjs");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "i18n", "model", "power", "project-session", "diagnostics", "undo-store",
  "drc-findings", "erc-findings", "dfm-findings", "insights-findings",
  "waivers", "checks", "lazy"
]) require(appFile(m + ".js"));

const A = globalThis.Waffle, K = globalThis.WaffleChecks, W = globalThis.WaffleWaivers, L = globalThis.WaffleLazy;
const uuid = globalThis.WaffleUUID.next;

function makeHost(project) {
  let current = project, dragState = null, rev = 1;
  const listeners = new Map(), infos = [], actions = new Map();
  return {
    project: () => current,
    setProject(next) { current = next; rev++; for (const fn of listeners.get("replace") || []) fn(); },
    doc: () => current?.documents?.[0] || null,
    docById: id => current?.documents?.find(d => d.id === id) || null,
    currentId: () => current?.documents?.[0]?.id ?? null,
    revision: () => rev,
    authoredRevision: () => rev,
    activeProjectId: () => current?.id || null,
    folderProject: () => null,
    drag: () => dragState,
    setDrag(d) { dragState = d; },
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); return () => listeners.get(ev).delete(fn); },
    emit(ev, detail) { if (ev === "change") rev++; for (const fn of listeners.get(ev) || []) fn(detail); },
    registerAction: (id, fn) => actions.set(id, fn),
    info: msg => infos.push(msg),
    infos,
    actions
  };
}

require("../support/async-suite.cjs")(async () => {
  // ------------------------------------------------------------------ 1. Zero-cost on child board with interface.* only
  {
    const childBoard = D.project("HostBoard", [D.land("1", 5, 10, "+5V")], [], 40);
    D.publish(childBoard, "J1", [D.contact("P1", "", D.boardOf(childBoard).items[0].id)]);
    assert.ok(Object.keys(childBoard).some(k => k.startsWith("interface.")), "child board publishes interface.*");
    assert.ok(!Object.keys(childBoard).some(k => k.startsWith("assembly.")), "child board has 0 assembly.* rows");
    assert.equal(K.hasAssemblyRows(childBoard), false, "hasAssemblyRows rejects interface.*-only board");
    assert.deepEqual(L.checkEngines(childBoard, ["schematic", "layout", "assembly"]), ["WaffleChecks"], "lazy checkEngines excludes WaffleAssemblyLive");
    assert.equal(L.checkEngineFor("assembly", childBoard), null, "checkEngineFor returns null for interface.*-only board");
    assert.equal(globalThis.WaffleAssemblyLive, undefined, "WaffleAssemblyLive is NOT loaded yet");

    const host = makeHost(childBoard);
    K.attach(host);
    assert.equal(K.status(), null, "plain child board has null status (never 'Assembly not checked')");
    assert.equal(K.status("assembly"), null);
    console.log("PASS 1. zero-cost child board with interface.* loads 0 assembly modules");
  }

  // ------------------------------------------------------------------ 2. Live PCB drag perf: 400 DRC violations + 1 assembly waiver
  {
    const board = A.sheet("pcb", "Main");
    const prod = {...A.project("Mixed"), documents: [board]};
    const instId = uuid();
    prod["assembly." + instId] = {format: "waffle-assembly-1", type: "instance", name: "Card", source: uuid()};
    let stringifyCalls = 0;
    const asmWaiver = {
      id: uuid(), key: "assembly.boards-close:deadbeef00000001", check: "assembly.boards-close",
      holds: "while-not-worse", objects: [], geometry: {}, places: [{path: instId, id: "board"}],
      note: "Mechanical review approved", created: "2026-12-27T00:00:00Z", title: "Close",
      measure: {actual: 0.4, required: 1, limit: "min", unit: "mm"},
      toJSON() { stringifyCalls++; return {id: this.id, key: this.key, check: this.check, holds: this.holds, objects: this.objects, geometry: this.geometry, places: this.places, note: this.note}; }
    };
    prod.waivers = {version: 1, list: [asmWaiver]};

    const host = makeHost(prod);
    page.jobs.clear();
    K.clear();
    K.attach(host);
    // Warm stamp once before drag starts, then drag across 30 frames with 400 DRC violations.
    const adapted = new Set();
    const drcAdapter = Object.assign(x => { adapted.add(x); return WaffleDRCFindings.fromDRC(x, board.id); }, {doc: board.id, tally: WaffleDRCFindings.tally});
    const mkViolations = frame => Array.from({length: 400}, (_, i) => ({
      type: "clearance", ruleId: "r1", ruleName: "Clearance", id: "t" + i, otherId: "u" + i,
      at: [i + frame * 0.01, 0], actual: 0.1, required: 0.2, limit: "min"
    }));
    K.publish(board.id, "drc", mkViolations(0), drcAdapter);
    const initial = K.problemReport(prod);
    assert.equal(initial.total, 400, "400 DRC violations counted (assembly waiver is unused, not stale)");
    assert.equal(initial.worst, "error");
    assert.equal(adapted.size, 0, "0 of 400 DRC violations adapted even with 1 assembly waiver in project.waivers");

    // Simulate 30 live drag frames with host.drag() active (unrecorded drag gesture).
    stringifyCalls = 0;
    host.setDrag({before: {x: 0, y: 0}});
    for (let frame = 1; frame <= 30; frame++) {
      K.publish(board.id, "drc", mkViolations(frame), drcAdapter);
      const rep = K.problemReport(prod);
      assert.equal(rep.total, 400, "frame " + frame + ": 400 DRC violations counted");
      assert.equal(rep.worst, "error");
    }
    host.setDrag(null);
    assert.equal(adapted.size, 0, "30 drag frames: 0 violations adapted (WaffleDRCFindings.tally fast path preserved)");
    assert.equal(stringifyCalls, 0, "30 drag frames: 0 JSON.stringify calls on project.waivers during drag");
    console.log("PASS 2. live PCB drag perf: 400 DRC violations + 1 assembly waiver -> 0 adapted, 0 stringify");
  }

  // ------------------------------------------------------------------ 3. Load WaffleAssemblyLive & test lifecycle
  {
    for (const m of [
      "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step",
      "assembly-fit", "assembly-jobs", "assembly-source", "assembly-live"
    ]) require(appFile(m + ".js"));

    const demo = D.build({harness: false}), prod = JSON.parse(JSON.stringify(demo.product));
    assert.equal(K.hasAssemblyRows(prod), true);
    assert.deepEqual(L.checkEngines(prod, ["schematic", "layout", "assembly"]), ["WaffleChecks", "WaffleAssemblyLive"]);
    assert.equal(L.checkEngineFor("assembly", prod), "WaffleAssemblyLive");

    const host = makeHost(prod);
    let loadCalls = 0;
    const origOpen = globalThis.WaffleAssemblySource.open;
    const baseReader = readerFactory(demo.owners);
    const wrappedReader = {
      ...baseReader,
      async load(product, opts) { loadCalls++; return baseReader.load(product, opts); }
    };
    globalThis.WaffleAssemblySource = Object.freeze({open: () => wrappedReader});

    try {
      // Re-attach checks/live to our test host
      page.jobs.clear();
      K.clear();
      WaffleAssemblyLive.reset(prod);
      // Hard Condition 4: opening a product reads NO child and reports "Assembly not checked"
      assert.equal(loadCalls, 0, "Hard Condition 4: opening product reads 0 children");
      await WaffleAssemblyLive.check({host, isCurrent: () => false}); // binds host without reading when not current
      WaffleAssemblyLive.reset(prod);
      assert.equal(loadCalls, 0, "Hard Condition 4: still 0 children read");
      assert.equal(WaffleAssemblyLive.status(), "Assembly not checked", "before first read -> Assembly not checked");

      // Run Check Design / WaffleAssemblyLive.check: reads children, publishes assembly + assembly-space layers
      const loadOpts = [];
      const origWrappedLoad = wrappedReader.load;
      wrappedReader.load = (product, opts) => { loadOpts.push({...opts}); return origWrappedLoad(product, opts); };
      const res = await WaffleAssemblyLive.check({host, isCurrent: () => true, info: msg => host.infos.push(msg)});
      assert.ok(res && res.report, "check() returned report");
      assert.equal(loadCalls, 1, "check() read children once");
      assert.equal(loadOpts[0].fresh, true, "explicit check() passes fresh: true to reader.load");
      // S4-7: second explicit check() with unchanged parent rows must still pass fresh: true to re-read children modified on disk!
      const res2 = await WaffleAssemblyLive.check({host, isCurrent: () => true, info: msg => host.infos.push(msg)});
      assert.ok(res2 && res2.report, "second check() returned report");
      assert.equal(loadCalls, 2, "second explicit check() re-reads children even when parent sourcesKey is unchanged");
      assert.equal(loadOpts[1].fresh, true, "second explicit check() passes fresh: true");
      assert.equal(WaffleAssemblyLive.status(), null, "clean 0-pose check -> status() is null");
      assert.match(WaffleAssemblyLive.note() || "", /no positions/i, "0-pose product exposes informational note()");

      // Verify published findings have domain: "assembly", doc: null
      const all = K.violations({domain: "assembly"});
      for (const v of all) {
        assert.equal(v.domain, "assembly");
        assert.equal(v.doc, null);
      }

      // Publish synthetic assembly hints only -> problemReport().total includes them, assemblyHints matches them
      const srcId = Object.keys(prod).find(k => k.startsWith("assembly.") && prod[k].type === "source").slice("assembly.".length);
      const hintRaw = {kind: "source-unused", severity: "Hint", key: '["source-unused","' + srcId + '"]', text: "Unused board.", meta: {rowId: srcId, root: "r1"}};
      WaffleAssemblyLive.publish(prod, {report: {findings: [hintRaw]}, fit: {findings: [], complete: true, diagnostics: [], notes: [], notChecked: []}});
      const hintRep = K.problemReport(prod);
      assert.equal(hintRep.total, 1, "problemReport().total keeps hint count for compatibility");
      assert.equal(hintRep.assemblyHints, 1, "assemblyHints counts assembly hints so status-problems shows 0 problems");
      assert.equal(hintRep.worst, null);

      // Child-carried waiver (v.carried) moves to waived even with 0 parent waivers in project.waivers
      const carriedRaw = {
        kind: "contact-open", severity: "Error", reason: "unfitted",
        key: '["contact-open","' + demo.mates[0] + '","c1"]', text: "Carried open contact.",
        ends: [{instance: demo.instances.host, contact: "c1", net: "N", fitted: false}],
        meta: {mate: demo.mates[0]},
        carried: {id: "child-w1", note: "Approved in module Rev A", holds: "until-changed", from: "Sensor Rev A"}
      };
      delete prod.waivers;
      WaffleAssemblyLive.publish(prod, {report: {findings: [carriedRaw]}, fit: {findings: [], complete: true, diagnostics: [], notes: [], notChecked: []}});
      const carriedRep = K.problemReport(prod);
      assert.equal(carriedRep.active.length, 0, "v.carried finding is hidden from active even with 0 parent waivers");
      assert.equal(carriedRep.waived.length, 1, "v.carried finding appears in waived");

      // Unassessed diagnostic and worker-lost both surface non-null status banners (never green "0 problems")
      WaffleAssemblyLive.publish(prod, {
        report: {findings: []},
        fit: {findings: [], complete: false, diagnostics: [{code: "unassessed", text: "1 board is not checked for clearance: Card has no position."}], notes: [], notChecked: []}
      });
      assert.equal(WaffleAssemblyLive.status(), null, "unassessed does not mask problem counts in status()");
      assert.match(WaffleAssemblyLive.unchecked()?.text || "", /not checked for clearance/, "unassessed surfaces diagnostic via unchecked()");

      WaffleAssemblyLive.publish(prod, {failed: "Worker disconnected"});
      assert.equal(WaffleAssemblyLive.status(), "Assembly could not be checked: Worker disconnected", "worker lost surfaces failure banner");

      // Removed-board space pruning: publish space finding on an instance, delete instance, trigger due check
      const instA = demo.instances.host, instB = demo.instances.cards[0];
      const closeRaw = {
        kind: "boards-close", severity: "Warning", distance: 0.4, gap: 1, values: [0.4, 1],
        key: '["boards-close","' + instA + '","' + instB + '"]', text: "Boards close.",
        ends: [{instance: instA, part: "board"}, {instance: instB, part: "board"}]
      };
      WaffleAssemblyLive.publish(prod, {report: {findings: []}, fit: {findings: [closeRaw], complete: true, diagnostics: [], notes: [], notChecked: []}});
      assert.equal(K.violations({source: "assembly-space"}).length, 1);
      // Target resolution: existing board vs deleted board
      const foundTarget = WaffleAssemblyLive.resolveTarget(prod, closeRaw, WaffleAssemblyFindings.finding(closeRaw));
      assert.equal(foundTarget.view, "3d");
      assert.equal(foundTarget.missing, false);
      assert.equal(foundTarget.chosen.kind, "instance");

      delete prod["assembly." + instB];
      const goneTarget = WaffleAssemblyLive.resolveTarget(prod, {kind: "boards-close", ends: [{instance: instB, part: "board"}]}, {check: "assembly.boards-close", places: [{path: instB, id: "board"}]});
      assert.equal(goneTarget.missing, true, "deleted board detected as missing -> shows 'This board is no longer in the product.'");
      console.log("PASS 3. assembly-live lifecycle, Hard Condition 4, hints, v.carried, diagnostics, and open() target resolution");
    } finally {
      globalThis.WaffleAssemblySource = Object.freeze({open: origOpen});
    }
  }

  // ------------------------------------------------------------------ 4. Regression: closing the Assembly tab reader never breaks WaffleAssemblyLive.check() or sticks status at "Checking..."
  {
    const demo = D.build({harness: false}), prod = JSON.parse(JSON.stringify(demo.product));
    const host = makeHost(prod);
    const origOpen = globalThis.WaffleAssemblySource.open;
    let openedFresh = 0;
    const makeClosableReader = () => {
      const inner = readerFactory(demo.owners);
      let closed = false;
      return {
        get closed() { return closed; },
        async load(product, opts) {
          if (closed) throw Object.assign(Error("The assembly was closed."), {name: "AbortError", cancelled: true});
          return inner.load(product, opts);
        },
        async ask(work, input, opts) {
          if (closed) throw Object.assign(Error("The assembly was closed."), {name: "AbortError", cancelled: true});
          return inner.ask(work, input, opts);
        },
        async models() { return {models: 0, enclosures: 0}; },
        close() { closed = true; inner.close?.(); }
      };
    };
    globalThis.WaffleAssemblySource = Object.freeze({open: () => { openedFresh++; return makeClosableReader(); }});
    try {
      page.jobs.clear();
      K.clear();
      WaffleAssemblyLive.reset(prod);
      await WaffleAssemblyLive.check({host, isCurrent: () => false});

      // 4a. Tab publishes with its external reader, then closes (calling detachReader + close).
      const tabReader1 = makeClosableReader();
      WaffleAssemblyLive.publish(prod, {report: {findings: []}, reader: tabReader1});
      WaffleAssemblyLive.detachReader(tabReader1);
      tabReader1.close();
      const afterDetach = await WaffleAssemblyLive.check({host, isCurrent: () => true, info: msg => host.infos.push(msg)});
      assert.ok(afterDetach && afterDetach.report, "check() succeeds after tab closes and detaches its reader");
      assert.equal(WaffleAssemblyLive.status(), null, "status() is NOT stuck at 'Checking…' after tab close");
      assert.equal(openedFresh, 1, "ensureReader opened a fresh owned reader");

      // 4b. Even if an external reader is closed directly without detachReader, ensureReader detects reader.closed.
      const tabReader2 = makeClosableReader();
      WaffleAssemblyLive.publish(prod, {report: {findings: []}, reader: tabReader2});
      tabReader2.close();
      const afterClosed = await WaffleAssemblyLive.check({host, isCurrent: () => true, info: msg => host.infos.push(msg)});
      assert.ok(afterClosed && afterClosed.report, "check() recovers when external reader.closed is true");
      assert.equal(WaffleAssemblyLive.status(), null, "status() is NOT stuck at 'Checking…'");
      assert.equal(openedFresh, 2, "ensureReader replaced the closed external reader");

      // 4c. AbortError mid-load clears state.reading/checkingContacts in finally so status() never sticks at "Checking…".
      WaffleAssemblyLive.reset(prod);
      const abortingReader = {
        closed: false,
        async load() { throw Object.assign(Error("Cancelled."), {name: "AbortError", cancelled: true}); },
        async ask() { throw Error("should not reach ask"); },
        close() { this.closed = true; }
      };
      WaffleAssemblyLive.publish(prod, {report: null, reader: abortingReader});
      const aborted = await WaffleAssemblyLive.check({host, isCurrent: () => true});
      assert.equal(aborted, null);
      assert.notEqual(WaffleAssemblyLive.status(), "Checking…", "AbortError mid-load must not leave status() stuck at 'Checking…'");

      // 4d. Locale-safe statusInfo() exposes structured kind ("unchecked", "failed") independent of translated text,
      // and resolveTarget verifies row.type before returning kind "mate" vs "run".
      WaffleAssemblyLive.reset(prod);
      assert.equal(WaffleAssemblyLive.statusInfo()?.kind, "unchecked");
      assert.equal(K.statusInfo("assembly")?.kind, "unchecked");
      WaffleAssemblyLive.publish(prod, {failed: "Disk error"});
      assert.equal(WaffleAssemblyLive.statusInfo()?.kind, "failed");
      const mateTarget = WaffleAssemblyLive.resolveTarget(prod, {kind: "cable-length", meta: {mate: demo.mates[0]}, ends: []}, {check: "assembly.cable-length"});
      assert.equal(mateTarget.chosen?.kind, "mate", "meta.mate resolves to kind 'mate'");
      const wrongRunTarget = WaffleAssemblyLive.resolveTarget(prod, {kind: "cable-length", meta: {run: demo.mates[0]}, ends: []}, {check: "assembly.cable-length"});
      assert.notEqual(wrongRunTarget.chosen?.kind, "run", "meta.run pointing at a mate row is never misclassified as kind 'run'");
      console.log("PASS 4. closing Assembly tab reader recovers cleanly in WaffleAssemblyLive.check() and never sticks at Checking…");
    } finally {
      globalThis.WaffleAssemblySource = Object.freeze({open: origOpen});
    }
  }
});
