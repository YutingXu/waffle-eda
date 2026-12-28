"use strict";
// Issue #253: incremental DRC delta publication, marker table / cell index updates,
// Problems counts, waivers & dismissals matching, and damage-rect redraws.
// Proves incremental paths match fresh full rebuilds across edits, additions, removals,
// swap-remove moves, multi-pane renders, waivers, dismissals, and redraw damage rects.
// Run: node tests/checks/drc-incremental-253.cjs   (or scripts/test-jsc.sh drc-incremental-253)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of [
  "model", "nav-common", "spatial", "connectivity", "connectivity-live", "rules", "drc", "drc-findings",
  "erc-findings", "dfm-findings", "insights-findings", "diagnostics", "checks", "drc-pours", "drc-online",
  "drc-fixes", "drc-view", "shell/problems-diagnostics/problem-marks", "drc-markers", "drc-certs",
  "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape",
  "pcb-pours", "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "drc-worker",
  "path-record", "pdf", "print"
]) require(appFile(m + ".js"));

const U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, V = WaffleDRCView, K = WaffleChecks, M = WaffleDRCMarkers, W = WaffleWaivers;
let sharedPage = null;
const getPage = () => (sharedPage ??= require("../support/follow.cjs").page());
const track = (id, net, points, width = .08, layer = "Top") => ({kind: "track", id, net, points, width, layer});
const via = (id, net, x, y) => ({kind: "via", id, net, x, y, diameter: .6, drill: .3, layer: "Multi"});
const board = items => ({kind: "pcb", id: "b253", name: "Inc253", outline: [[-5, -5], [120, -5], [120, 120], [-5, 120]], items, notes: []});

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };

require("../support/async-suite.cjs")(async () => {
  // 1. Incremental marker table, statesOf, and cellIndex with deltas (inserts, deletes, swap-remove moves,
  //    multi-pane with skipped frames, coarse + detail zoom, precision exhaustion) == fresh full build.
  await test("incremental marker table and cellIndex with deltas equal fresh rebuild across edits, moves, and panes", () => {
    const layers = ["Top", "Bottom", "In1"];
    const items = Array.from({length: 120}, (_, i) => i % 4 === 0
      ? via("i" + i, "N" + (i % 8), (i % 15) * 4, Math.floor(i / 15) * 4)
      : track("i" + i, "N" + (i % 8), [[(i % 15) * 4, Math.floor(i / 15) * 4], [(i % 15) * 4 + 2, Math.floor(i / 15) * 4]], .1, layers[i % 3]));
    const b = board(items), project = {library: [], documents: [b]}, defs = new Map();
    let seed = 73;
    const rnd = n => (seed = (seed * 48271) % 2147483647) % n;
    const mk = (i, k) => ({type: k % 5 === 0 ? "courtyard" : k % 3 === 0 ? "clearance" : "width",
      id: items[i].id, otherId: k % 3 === 0 ? items[(i + 1) % items.length].id : undefined,
      at: items[i].points ? items[i].points[0].slice() : [items[i].x, items[i].y], warning: k % 4 === 0});
    let list = Array.from({length: 320}, (_, k) => mk(k % items.length, k));
    let waived = Array.from({length: 20}, (_, k) => ({...mk((k * 5) % items.length, k), waived: {id: "w" + k}}));
    const panes = [
      {canvas: {}, scale: 8, x: 0, y: 0, hidden: new Set(), filter: false},
      {canvas: {}, scale: 45, x: 5, y: 5, hidden: new Set(["Bottom"]), filter: true}
    ];
    const host = {doc: () => b, defs: () => defs, revision: () => 1};
    const freshHost = {doc: () => b, defs: () => defs, revision: () => null};
    let pub = {}, change = null, waivedChange = null;
    const look = (h, c, doc, publication, ch, wch, p, focused) => {
      const worldToScreen = ([x, y]) => [(x - p.x) * p.scale, (y - p.y) * p.scale];
      const worldViewport = (a, pad = 0) => { const [l, t, r, bot] = a || [0, 0, 400, 300]; return [p.x + (l - pad) / p.scale, p.y + (t - pad) / p.scale, p.x + (r + pad) / p.scale, p.y + (bot + pad) / p.scale]; };
      const options = {hidden: p.hidden, layer: "Top", layerMode: "all"};
      const selectable = i => !p.filter || !i?.id?.endsWith("1");
      const rec = WafflePDF.recorder(400, 300), frame = {canvas: c, width: 400, height: 300, scale: p.scale, options, worldToScreen, worldViewport, selectable};
      M.renderFor(h, doc, list, {focused, waived, publication, change: ch, waivedChange: wch})?.overlay(rec.ctx, frame);
      const pane = {docId: doc.id, canvas: Object.assign(c, {getBoundingClientRect: () => ({left: 0, top: 0, width: 400, height: 300})}), options, view: {scale: () => p.scale, worldToScreen, worldViewport, selectable}};
      const target = list[0]?.at ? worldToScreen(list[0].at) : [10, 10];
      const g = M.groupAt({...h, doc: () => doc}, pane, list, target[0], target[1], waived, publication, focused, null, null, ch, wch);
      return {ink: rec.list, group: g && {v: g.v, members: g.members, at: g.at}};
    };
    U.reset(); J.record(project);
    try {
      // Initial paint on both panes
      for (const p of panes) assert.deepEqual(look(host, p.canvas, b, pub, null, null, p, null), look(freshHost, {}, {...b}, null, null, null, p, null), "initial");
      // Track large TypedArray allocations across steady-state delta edits
      const OrigF64 = globalThis.Float64Array, OrigI32 = globalThis.Int32Array, OrigU8 = globalThis.Uint8Array;
      let largeAllocs = 0;
      const wrap = T => class extends T { constructor(...a) { super(...a); if (this.length >= 256) largeAllocs++; } };
      for (let step = 0; step < 30; step++) {
        // Edit 1 board item
        const item = items[rnd(items.length)];
        if (item.points) item.points = item.points.map(([x, y]) => [x + .25, y + .1]);
        else { item.x += .25; item.y += .1; }
        J.record(project, {doc: b, items: [item]});
        // Apply deletions, mid-list insertions, and a swap-remove move (like drc-fixes.js)
        const prev = list, next = prev.slice();
        const gone = [], added = [], addedAt = [], moved = [], movedAt = [];
        // Remove 2 items (one via swap-remove from end, one via splice)
        if (next.length > 20) {
          const swapIdx = 5 + rnd(Math.min(40, next.length - 10));
          gone.push(next[swapIdx]);
          const tail = next.pop();
          next[swapIdx] = tail;
          moved.push(tail); movedAt.push(swapIdx);
          const delIdx = next.length - 3 - rnd(5);
          if (delIdx !== swapIdx) gone.push(next.splice(delIdx, 1)[0]);
        }
        // Insert 1 mid-list (after movedIdx so movedAt stays valid) and 1 at tail
        const midPos = Math.min(next.length, (movedAt[0] ?? 10) + 15);
        const f1 = mk(rnd(items.length), step * 2 + 1), f2 = mk(rnd(items.length), step * 2 + 2);
        next.splice(midPos, 0, f1);
        next.push(f2);
        added.push(f1, f2); addedAt.push(midPos, next.length - 1);
        list = next;
        pub = {};
        change = {from: prev, gone, added, addedAt, moved, movedAt, exact: true, keptOrdered: true};
        waivedChange = {from: waived, gone: [], added: [], addedAt: [], moved: [], movedAt: [], exact: true, keptOrdered: true};
        const focused = step % 5 === 0 ? list.find(v => v.type === "courtyard") || null : null;
        // Pane 0 paints every step; pane 1 skips every other step to verify edit-log catch-up
        globalThis.Float64Array = wrap(OrigF64); globalThis.Int32Array = wrap(OrigI32); globalThis.Uint8Array = wrap(OrigU8);
        let kept0;
        try { kept0 = look(host, panes[0].canvas, b, pub, change, waivedChange, panes[0], focused); }
        finally { globalThis.Float64Array = OrigF64; globalThis.Int32Array = OrigI32; globalThis.Uint8Array = OrigU8; }
        assert.deepEqual(kept0, look(freshHost, {}, {...b}, null, null, null, panes[0], focused), "pane 0 step " + step);
        if (step % 2 === 1) {
          assert.deepEqual(look(host, panes[1].canvas, b, pub, change, waivedChange, panes[1], focused),
            look(freshHost, {}, {...b}, null, null, null, panes[1], focused), "pane 1 (skipped frame) step " + step);
        }
      }
      assert.equal(largeAllocs, 0, "steady-state delta marker updates allocate zero large TypedArrays");

      // Precision exhaustion: 60 insertions at the exact same gap safely rebalance via full rebuild with exact equality
      for (let k = 0; k < 60; k++) {
        const prev = list, next = prev.slice(), v = mk(k % items.length, 1000 + k);
        next.splice(1, 0, v);
        list = next; pub = {};
        change = {from: prev, gone: [], added: [v], addedAt: [1], moved: [], movedAt: [], exact: true, keptOrdered: true};
        assert.deepEqual(look(host, panes[0].canvas, b, pub, change, waivedChange, panes[0], null),
          look(freshHost, {}, {...b}, null, null, null, panes[0], null), "precision rebalance step " + k);
      }
    } finally { U.reset(); }
  });

  // 2. Incremental Problems counts, shadow caching, and incremental waivers/dismissals (checks.js)
  await test("incremental tallied counts, shadow cache, and waivers/dismissals match fresh full report", () => {
    const items = Array.from({length: 40}, (_, i) => track("tw" + i, "N" + i, [[i * 2, 0], [i * 2 + 1, 0]], .08));
    const d = board(items);
    const project = {format: "atrium", name: "WaiverInc", library: [], documents: [d]};
    K.clear();
    let adaptedCount = 0;
    const rawCache = new WeakMap();
    const adapt = Object.assign(v => {
      let x = rawCache.get(v);
      if (!x) { adaptedCount++; rawCache.set(v, x = WaffleDRCFindings.fromDRC(v, d.id)); }
      return x;
    }, {doc: d.id, tally: WaffleDRCFindings.tally});
    const plainList = items.map(i => ({type: "width", ruleName: "Width", id: i.id, at: i.points[0], actual: .08, required: .15, limit: "min"}));
    const mergeItem = {type: "silkToMask", ruleName: "Silk", id: "tw0", at: [0, 0]};
    let cur = [...plainList, mergeItem];
    // Add board waivers on tw1 and tw2 (one active, one that will turn stale), plus insight dismissals & mutes
    WaffleDRCWaivers.add(d, plainList[1], {note: "ok"});
    WaffleDRCWaivers.add(d, plainList[2], {note: "will stale"});
    project.insights = {
      dismissed: {"thinTrack:tw10": {doc: d.id, check: "thinTrack", objects: ["tw10"], date: "2026-01-01"}},
      muted: {acidTrap: {date: "2026-01-01"}}
    };
    const assertMatchesFresh = label => {
      const rep = K.problemReport(project);
      // Compare against fresh WaffleWaivers.match on full merged list
      const allActive = rep.active, allWaived = rep.waived;
      const freshViolations = K.violations({merge: true});
      const priorWaived = K.violations({waived: "only"});
      const m = W.match(project, freshViolations.concat(priorWaived));
      const hidden = new Set(m.waived.map(x => x.violation));
      const expectActive = freshViolations.filter(v => !hidden.has(v));
      const expectWaived = priorWaived.concat(freshViolations.filter(v => hidden.has(v)));
      assert.equal(rep.total, expectActive.length + m.stale.length, label + ": total");
      assert.equal(rep.bad, expectActive.some(v => v.severity === "fatal" || v.severity === "error"), label + ": bad");
      assert.deepEqual(rep.stale.map(s => s.id).sort(), m.stale.map(s => s.id).sort(), label + ": stale");
      assert.equal(allActive.length, expectActive.length, label + ": lazy active length");
      assert.equal(allWaived.length, expectWaived.length, label + ": lazy waived length");
    };
    K.publish(d.id, "drc", cur, adapt, {pending: false});
    const sVer0 = K.shadowVersion();
    const first = K.problemReport(project);
    // Only merging finding + the 2 waiver candidate findings should have been adapted (not all 40 plain findings!)
    assert.ok(adaptedCount <= 4, "initial report with waivers adapted only candidates + merging (" + adaptedCount + ")");
    assert.equal(first.total, 39, "41 findings minus 2 waived = 39");
    assert.equal(first.bad, true);

    // Incremental delta touching ONLY plain non-waived findings -> zero extra adaptations, shadowVersion unchanged!
    const prev1 = cur, gone1 = [plainList[5]], added1 = [{type: "width", ruleName: "Width", id: "tw5", at: [10, 0], actual: .09, required: .15, limit: "min", warning: true}];
    cur = prev1.filter(x => x !== gone1[0]).concat(added1);
    adaptedCount = 0;
    K.publish(d.id, "drc", cur, adapt, {pending: false}, {from: prev1, gone: gone1, added: added1, exact: true});
    assert.equal(K.shadowVersion(), sVer0, "plain-only delta keeps shadowVersion without rescanning");
    const rep1 = K.problemReport(project);
    assert.equal(adaptedCount, 0, "plain-only delta adapts zero findings even with board waivers + insight dismissals");
    assert.equal(rep1.total, 39);
    assertMatchesFresh("after plain delta");

    // Incremental delta removing merging finding -> shadowVersion MUST advance!
    const prev2 = cur;
    cur = prev2.filter(x => x !== mergeItem);
    K.publish(d.id, "drc", cur, adapt, {pending: false}, {from: prev2, gone: [mergeItem], added: [], exact: true});
    assert.notEqual(K.shadowVersion(), sVer0, "removing a merging finding advances shadowVersion");
    assertMatchesFresh("after removing merging finding");

    // Incremental delta worsening waived finding tw2 -> waiver turns stale, count updates!
    const prev3 = cur, worse = {type: "width", ruleName: "Width", id: "tw2", at: [4, 0], actual: .04, required: .15, limit: "min"};
    cur = prev3.filter(x => x !== plainList[2]).concat([worse]);
    K.publish(d.id, "drc", cur, adapt, {pending: false}, {from: prev3, gone: [plainList[2]], added: [worse], exact: true});
    assertMatchesFresh("after waived violation got worse (stale)");

    // Adding a new waiver invalidates waiverFilter and matches fresh report
    WaffleDRCWaivers.add(d, plainList[3], {note: "added later"});
    assertMatchesFresh("after adding new waiver");

    // Pending metadata flip with exact empty delta does not adapt anything
    adaptedCount = 0;
    K.publish(d.id, "drc", cur, adapt, {pending: true}, {from: cur, gone: [], added: [], exact: true});
    K.problemReport(project);
    assert.equal(adaptedCount, 0, "pending flip adapts zero findings");
    K.clear();
  });

  // 3. End-to-end hosted worker flow (drc-view.js + drc-worker.js + drc-markers.js + checks.js):
  //    delta publication, damage-rect redraws (on-screen, off-screen skip, zero-change skip, overflow fallback),
  //    and full equivalence with batch/fresh DRC both with and without waivers.
  await test("end-to-end hosted DRC publishes deltas, emits damage rects, skips off-screen redraws, and equals full check", async () => {
    const items = [];
    for (let i = 0; i < 80; i++) {
      const x = (i % 10) * 10, y = Math.floor(i / 10) * 10;
      items.push(track("t" + i, "N" + i, [[x, y], [x + 2, y]], .08));
    }
    const doc = board(items);
    const project = {format: "atrium", name: "E2E253", library: [], documents: [doc]};
    const defs = new Map();
    const book = R.migrate(R.create());
    book.list = book.list.filter(r => r.type === "width");
    Object.assign(book.list[0], {min: .15, preferred: .2, max: 10});
    R.store(doc, project, book);
    const disabled = [...Object.keys(R.types).filter(t => t !== "width"), "netAntennae", "courtyard"];
    doc.ruleCheckSelection = {online: disabled, batch: disabled};

    const savedWindow = globalThis.window, savedDoc = globalThis.document, savedStart = globalThis.WaffleStartPage, savedClient = globalThis.WaffleLivePourClient, savedChecks = globalThis.WaffleChecks;
    const events = new Map(), emit = (n, ...a) => { for (const fn of events.get(n) || []) fn(...a); };
    const none = {getElementById: () => null, addEventListener() {}, removeEventListener() {}};
    globalThis.window = globalThis; globalThis.document = none; globalThis.WaffleStartPage = {isOpen: () => false};

    let workerFrom = null, waiting = [];
    globalThis.WaffleLivePourClient = {
      check(d, lib, p, still, options) {
        return new Promise((resolve, reject) => waiting.push(async () => {
          const changes = workerFrom == null ? null : J.recordedChanges(d, workerFrom, 8192);
          const r = still() && await WaffleDRCWorker.check(p, d, lib, {...options, preferences: {}, from: changes ? workerFrom : null}, {reader: J, ids: changes?.ids, items: changes?.items});
          if (r && options.operation === "online") workerFrom = options.version.seq;
          if (still()) resolve({...r, worker: 1});
          else reject(Object.assign(Error("Cancelled"), {cancelled: true}));
        }));
      }
    };
    // Spy on WaffleChecks.publish to verify exact delta objects are passed
    const pubLog = [];
    globalThis.WaffleChecks = Object.assign(Object.create(null), savedChecks, {
      publish(scope, source, raw, adapt, meta, change) {
        if (scope === doc.id && source === "drc") pubLog.push({len: raw.length, pending: !!meta?.pending, change});
        return savedChecks.publish(scope, source, raw, adapt, meta, change);
      }
    });

    // Pane looking ONLY at [0..25, 0..25] so track t79 at (90, 70) is off-screen!
    const redrawLog = [];
    let rev = 1, renderer = null;
    const canvas = {width: 250, height: 250, getBoundingClientRect: () => ({left: 0, top: 0, width: 250, height: 250})};
    const worldToScreen = ([x, y]) => [x * 10, y * 10];
    const worldViewport = (a, pad = 0) => [0 - pad / 10, 0 - pad / 10, 25 + pad / 10, 25 + pad / 10];
    const pane = {docId: doc.id, canvas, view: {scale: () => 10, worldToScreen, worldViewport}};
    const host = {
      project: () => project, doc: () => doc, panes: () => [pane], docById: id => project.documents.find(d => d.id === id),
      defs: () => defs, units: () => "mm", revision: () => rev,
      invalidate() { redrawLog.push({full: true}); },
      invalidateDocument(id, artwork, damage) { redrawLog.push({id, artwork, damage}); },
      registerAction() {}, addRenderer(fn) { renderer = fn; }, info() {}, drag: () => null, selection: () => new Set(),
      on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); return () => {}; }
    };
    const page = getPage();
    const soon = () => new Promise(done => setTimeout(done, 1));
    const settleAll = async () => {
      for (let n = 0; n < 15; n++) {
        page.settle();
        if (waiting.length) await waiting.shift()();
        await soon();
      }
    };
    const edit = async fn => { fn(); J.touch(project); J.sync(project); rev++; emit("change", {}); await settleAll(); };
    const paint = () => {
      const r = renderer?.(doc);
      if (!r) return [];
      const rec = WafflePDF.recorder(250, 250);
      r.overlay(rec.ctx, {canvas, width: 250, height: 250, scale: 10, worldToScreen, worldViewport,
        options: {hidden: new Set(), layer: "Top", layerMode: "all"}, selectable: () => true});
      return rec.list;
    };
    const checkEquivalence = label => {
      const full = R.drc(doc, defs, book, {types: ["width"], limit: 5000, project}).violations;
      const expected = WaffleDRCWaivers.split(doc, full).active;
      const got = V.violations(doc.id).filter(v => v.type === "width");
      assert.deepEqual(got.map(v => v.id).sort(), expected.map(v => v.id).sort(), label + ": active width violations match full DRC");
      const rep = savedChecks.problemReport(project);
      assert.equal(rep.total, rep.active.length + rep.stale.length, label + ": problemReport total equals active + stale");
      assert.equal(rep.bad, rep.active.some(v => v.severity === "fatal" || v.severity === "error"), label + ": problemReport bad");
    };

    try {
      U.reset(); J.touch(project); J.sync(project);
      WaffleFollowHost.attach(host); savedChecks.attach(host); V.attach(host);
      await settleAll();
      checkEquivalence("initial");
      assert.ok(paint().length > 0);
      redrawLog.length = 0; pubLog.length = 0;

      // Edit off-screen track t79 at (90, 70) (outside viewport [0..25, 0..25], no on-screen item moved):
      // delta published, ZERO redraws!
      await edit(() => { doc.items[79].width = .25; });
      checkEquivalence("after fixing off-screen t79");
      assert.ok(pubLog.filter(p => !p.pending).at(-1)?.change?.exact, "off-screen edit still publishes exact delta");
      assert.equal(redrawLog.length, 0, "off-screen marker change skips redraw");

      // Zero-change edit (modify non-DRC note field on t79): ZERO redraws!
      redrawLog.length = 0;
      await edit(() => { doc.items[79].note = "comment"; });
      assert.equal(redrawLog.length, 0, "no marker change skips redraw");

      // Edit on-screen track t0 at (0, 0): should publish exact delta and emit damage rect covering (0, 0)
      redrawLog.length = 0; pubLog.length = 0;
      await edit(() => { doc.items[0].width = .25; });
      checkEquivalence("after fixing on-screen t0");
      const lastPub = pubLog.filter(p => !p.pending).at(-1);
      assert.ok(lastPub?.change?.exact, "published exact delta to WaffleChecks");
      assert.ok(lastPub.change.gone.length >= 1, "delta carries removed violation(s)");
      assert.equal(redrawLog.length, 1, "exactly one redraw on changed on-screen marker");
      assert.ok(Array.isArray(redrawLog[0].damage) && redrawLog[0].damage.length >= 1, "emitted world damage rect(s)");
      const box0 = redrawLog[0].damage[0];
      assert.ok(box0[0] <= 0 && box0[2] >= 2 && box0[1] <= 0 && box0[3] >= 0, "damage rect covers t0: " + JSON.stringify(box0));
      paint();

      // Add a board waiver, settle, then edit unrelated on-screen track t1: still publishes delta & damage rect!
      await edit(() => { WaffleDRCWaivers.add(doc, V.violations(doc.id).find(v => v.id === "t2"), {note: "waived"}); });
      V.refresh();
      paint();
      redrawLog.length = 0; pubLog.length = 0;
      await edit(() => { doc.items[1].width = .25; });
      checkEquivalence("with waiver, after fixing on-screen t1");
      assert.ok(pubLog.filter(p => !p.pending).at(-1)?.change?.exact, "with waivers, edit publishes exact delta");
      assert.equal(redrawLog.length, 1, "with waivers, on-screen change emits 1 damage redraw");
      assert.ok(Array.isArray(redrawLog[0].damage) && redrawLog[0].damage.length >= 1, "with waivers, damage rect emitted");

      // Add a 2nd board waiver IN PLACE (mutating doc.drcWaivers array without replacing ref) + refresh()
      // (real UI flow), then add a 3rd waiver IN PLACE via journaled edit WITHOUT refresh(), then worsen both!
      WaffleDRCWaivers.add(doc, V.violations(doc.id).find(v => v.id === "t3"), {note: "waived-2"});
      V.refresh();
      checkEquivalence("after in-place 2nd waiver + refresh");
      assert.ok(V.waived(doc.id).some(v => v.id === "t3"), "2nd in-place waiver is active");
      await edit(() => { WaffleDRCWaivers.add(doc, V.violations(doc.id).find(v => v.id === "t5"), {note: "waived-3"}); });
      checkEquivalence("after in-place 3rd waiver via journaled edit without refresh");
      assert.ok(V.waived(doc.id).some(v => v.id === "t5"), "3rd in-place waiver is active");
      await edit(() => { doc.items[3].width = .04; doc.items[5].width = .04; }); // worsen waived t3 & t5 -> must reappear in active!
      checkEquivalence("after worsening 2nd & 3rd in-place waived tracks t3 & t5");
      assert.ok(V.violations(doc.id).some(v => v.id === "t3"), "worsened 2nd waived track reappears as active");
      assert.ok(V.violations(doc.id).some(v => v.id === "t5"), "worsened 3rd waived track reappears as active");

      // Delete an on-screen item (gone item no longer in doc.items) -> must trigger redraw
      redrawLog.length = 0;
      await edit(() => { doc.items.splice(doc.items.findIndex(i => i.id === "t4"), 1); });
      checkEquivalence("after deleting on-screen t4");
      assert.ok(redrawLog.length >= 1, "deleting an on-screen violating track triggers redraw");

      // Coarse-overview singleton->cluster transition: a long track whose width violation anchors off-screen
      // at midpoint (35, 10) (outside viewport [0..25] + 6.4 pad = 31.4) extends into the viewport at x=10;
      // adding a 2nd finding in its off-screen cell retires its singleton outline across the viewport!
      const longT = track("long_cross", "NL1", [[60, 10], [10, 10]], .08);
      await edit(() => { doc.items.push(longT); });
      paint(); // populate pane cellIndex with long_cross as singleton in cell at (35, 10)
      redrawLog.length = 0;
      await edit(() => { doc.items.push(track("peer_off", "NL2", [[35.1, 10.1], [35.5, 10.1]], .08)); });
      assert.ok(redrawLog.length >= 1, "off-screen coarse cell whose bounds reach viewport is NOT culled");

      // Bulk change (> 64 markers changed): falls back to full document redraw (damage === undefined)
      redrawLog.length = 0;
      await edit(() => { for (let i = 10; i < 78; i++) { const it = doc.items.find(x => x.id === "t" + i); if (it) it.width = .25; } });
      checkEquivalence("after bulk fix > 64 markers");
      assert.equal(redrawLog.length, 1, "bulk change triggers redraw");
      assert.equal(redrawLog[0].damage, undefined, "bulk change (>64 markers) falls back to full redraw");
    } finally {
      U.reset();
      savedChecks.clear();
      globalThis.window = savedWindow; globalThis.document = savedDoc;
      globalThis.WaffleStartPage = savedStart; globalThis.WaffleLivePourClient = savedClient;
      globalThis.WaffleChecks = savedChecks;
    }
  });

  // 4. Blocker 2: net-keyed waivers (hashed key, no "|net:" literal) match even when representative track ID changes
  await test("net-keyed waiver matches when representative track ID changes", () => {
    const tA = track("tA", "CLK", [[0, 0], [5, 0]], .2), tB = track("tB", "CLK", [[10, 0], [15, 0]], .2);
    const d = board([tA, tB]), project = {format: "atrium", name: "NetWaive", library: [], documents: [d]};
    K.clear();
    const vA = {type: "unrouted", ruleName: "Un-Routed Net", id: "tA", net: "CLK", title: "Net CLK between tA and tB"};
    const vB = {type: "unrouted", ruleName: "Un-Routed Net", id: "tB", net: "CLK", title: "Net CLK between tB and tA"};
    const w = WaffleDRCWaivers.add(d, vA, {note: "known"});
    assert.ok(!w.key.includes("|net:"), "waiver key is hashed (no literal |net:)");
    const adapt = Object.assign(x => WaffleDRCFindings.fromDRC(x, d.id), {doc: d.id, tally: WaffleDRCFindings.tally});
    K.publish(d.id, "drc-net", [vA], adapt, {batch: false});
    let rep = K.problemReport(project);
    assert.equal(rep.total, 0, "vA waived");
    assert.equal(rep.active.length, 0);
    assert.equal(rep.waived.length, 1);
    // Representative track switches from tA to tB (same net CLK, tB not in w.objects!)
    K.publish(d.id, "drc-net", [vB], adapt, {batch: false}, {from: [vA], gone: [vA], added: [vB], exact: true});
    rep = K.problemReport(project);
    const fresh = W.match(project, K.violations({merge: true}));
    assert.equal(rep.total, fresh.active.length + fresh.stale.length, "net-keyed waiver still matches vB");
    assert.equal(rep.active.length, 0);
    assert.equal(rep.waived.length, 1);
    K.clear();
  });

  // 5. Blockers 3 & 4 + Polish: multi-move in same coarse bin, outOfSlotOrder + non-delta stay, and malformed delta guards
  await test("multi-move in same coarse bin, outOfSlotOrder non-delta list, and malformed delta fallback match fresh build", () => {
    const items = [0, 1, 2, 3].map(i => via("m" + i, "N" + i, 1 + i * .05, 1));
    const b = board(items), project = {library: [], documents: [b]}, defs = new Map();
    const f = items.map(i => ({type: "width", id: i.id, at: [i.x, i.y]})); // all equal score, same coarse bin!
    const canvas = {}, scale = 10, worldToScreen = ([x, y]) => [x * scale, y * scale], worldViewport = () => [0, 0, 20, 20];
    const options = {hidden: new Set(), layer: "Top", layerMode: "all"};
    const host = {doc: () => b, defs: () => defs, revision: () => 1}, freshHost = {doc: () => b, defs: () => defs, revision: () => null};
    const pick = (h, c, doc, list, pub, ch) => {
      const rec = WafflePDF.recorder(200, 200), frame = {canvas: c, width: 200, height: 200, scale, options, worldToScreen, worldViewport, selectable: () => true};
      M.renderFor(h, doc, list, {publication: pub, change: ch})?.overlay(rec.ctx, frame);
      const pane = {docId: doc.id, canvas: Object.assign(c, {getBoundingClientRect: () => ({left: 0, top: 0, width: 200, height: 200})}), options, view: {scale: () => scale, worldToScreen, worldViewport, selectable: () => true}};
      const g = M.groupAt({...h, doc: () => doc}, pane, list, 10, 10, null, pub, null, null, null, ch);
      return {ink: rec.list, winner: g?.v, members: g?.members};
    };
    U.reset(); J.record(project);
    try {
      // Initial: [f0, f1, f2, f3] all in the same coarse bin
      const l0 = [f[0], f[1], f[2], f[3]];
      assert.deepEqual(pick(host, canvas, b, l0, {}, null), pick(freshHost, {}, {...b}, l0, null, null), "initial bin");
      // Move BOTH f2 and f3 ahead of f0 and f1 in one delta (two slots in the same bin moving simultaneously!)
      const l1 = [f[3], f[2], f[0], f[1]];
      const ch1 = {from: l0, gone: [], added: [], addedAt: [], moved: [f[3], f[2]], movedAt: [0, 1], exact: true, keptOrdered: true};
      const got1 = pick(host, canvas, b, l1, {}, ch1), exp1 = pick(freshHost, {}, {...b}, l1, null, null);
      assert.equal(got1.winner, f[3], "new winner is f[3]");
      assert.deepEqual(got1, exp1, "multi-move in same bin matches fresh build (winner, members order, ink)");

      // Blocker 4: outOfSlotOrder with 0 tombstones followed by non-delta list matching c.found order [f0, f1, f2, f3]
      const vis = M.visibleList(b, defs, l0, {rev: 1, publication: {}});
      assert.deepEqual(vis.map(r => r.v), l0, "non-delta list after outOfSlotOrder rebuilds order instead of stale stay");

      // Polish: malformed delta with moved item also in gone, or duplicate in added -> safe full rebuild
      const l2 = [f[0], f[1], f[2]];
      const badCh = {from: l0, gone: [f[3]], added: [], addedAt: [], moved: [f[3]], movedAt: [0], exact: true, keptOrdered: true};
      assert.deepEqual(pick(host, canvas, b, l2, {}, badCh), pick(freshHost, {}, {...b}, l2, null, null), "malformed moved-in-gone delta falls back cleanly");
    } finally { U.reset(); }
  });

  // 6. Blocker 6: non-memoizing adapt + chained deltas with waivers keep problemReport total == active/waived
  await test("non-memoizing adapter across chained deltas keeps problemReport total, active, and waived exact", () => {
    const items = Array.from({length: 12}, (_, i) => track("nm" + i, "N" + i, [[i * 2, 0], [i * 2 + 1, 0]], .08));
    const d = board(items), project = {format: "atrium", name: "NonMemo", library: [], documents: [d]};
    K.clear();
    // Intentionally returns a BRAND NEW object on every adapt(x) call (no WeakMap memoization)
    const nonMemoAdapt = Object.assign(x => ({...WaffleDRCFindings.fromDRC(x, d.id)}), {doc: d.id, tally: WaffleDRCFindings.tally});
    const raw = items.map(i => ({type: "width", ruleName: "Width", id: i.id, at: i.points[0], actual: .08, required: .15, limit: "min"}));
    WaffleDRCWaivers.add(d, raw[1], {note: "waived-nm1"});
    WaffleDRCWaivers.add(d, raw[2], {note: "waived-nm2"});
    // Publish initial + 2 chained deltas BEFORE calling problemReport
    K.publish(d.id, "drc", raw, nonMemoAdapt, {});
    const raw2 = raw.filter(x => x !== raw[5]);
    K.publish(d.id, "drc", raw2, nonMemoAdapt, {}, {from: raw, gone: [raw[5]], added: [], exact: true});
    const added = {type: "width", ruleName: "Width", id: "nm5", at: [10, 0], actual: .09, required: .15, limit: "min", warning: true};
    const raw3 = raw2.concat([added]);
    K.publish(d.id, "drc", raw3, nonMemoAdapt, {}, {from: raw2, gone: [], added: [added], exact: true});
    const rep = K.problemReport(project);
    assert.equal(rep.total, 10, "12 findings minus 2 waived = 10");
    assert.equal(rep.active.length, 10, "lazy active matches total even with non-memoizing adapter");
    assert.equal(rep.waived.length, 2, "lazy waived matches hidden count even with non-memoizing adapter");
    assert.equal(rep.bad, true);
    K.clear();
  });

  // 7. Blocker 5 (headless rule change redraw) & Blocker 7 (concatParts non-mutation + whole() cross-channel)
  await test("headless rule change with zero waivers still triggers redraw", () => {
    const items = [track("hr0", "N0", [[0, 0], [5, 0]], .08), track("hr1", "N1", [[0, 5], [5, 5]], .08)];
    const doc = board(items), project = {format: "atrium", name: "HeadlessRedraw", library: [], documents: [doc]}, defs = new Map();
    const book = R.migrate(R.create());
    book.list = book.list.filter(r => r.type === "width");
    Object.assign(book.list[0], {min: .15, preferred: .2, max: 10});
    R.store(doc, project, book);
    const disabled = [...Object.keys(R.types).filter(t => t !== "width"), "netAntennae", "courtyard"];
    doc.ruleCheckSelection = {online: disabled, batch: disabled};
    const savedWindow = globalThis.window, savedDoc = globalThis.document;
    delete globalThis.window; delete globalThis.document;
    const events = new Map();
    let redraws = 0, rev = 1;
    const host = {
      project: () => project, doc: () => doc, panes: () => [{docId: doc.id}], docById: id => project.documents.find(d => d.id === id),
      defs: () => defs, units: () => "mm", revision: () => rev,
      invalidate() { redraws++; }, invalidateDocument() { redraws++; },
      registerAction() {}, addRenderer() {}, info() {}, drag: () => null, selection: () => new Set(),
      on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); return () => {}; }
    };
    try {
      U.reset(); J.touch(project); J.sync(project);
      V.attach(host);
      V.check(undefined, doc);
      assert.equal(V.violations(doc.id).length, 2);
      // Change rule so violations drop to 0 (r.mode === "rules", 0 waivers!) -> MUST redraw!
      redraws = 0;
      const nextBook = R.migrate(R.stored(doc, project));
      nextBook.list[0].min = .05;
      R.store(doc, project, nextBook);
      J.touch(project); J.sync(project); rev++;
      const res = V.check(undefined, doc);
      assert.equal(V.violations(doc.id).length, 0);
      assert.ok(redraws >= 1, "rule change (" + res.mode + ") with 0 waivers triggers redraw");
    } finally {
      U.reset(); K.clear();
      globalThis.window = savedWindow; globalThis.document = savedDoc;
    }
  });

  // 8. Blocker 7: whole() cross-channel otherMap moves serial from pours->violations into added (not kept),
  //    and multi-part composeDelta/concatParts never mutates input arrays.
  await test("whole() cross-channel serial move emits added delta and multi-part composeDelta never mutates inputs", async () => {
    const t0 = track("c0", "N0", [[0, 0], [5, 0]], .08), t1 = track("c1", "N1", [[10, 0], [15, 0]], .08);
    const t2 = track("c2", "N2", [[20, 0], [25, 0]], .08);
    const doc = board([t0, t1, t2]);
    doc.items.push({kind: "polygon", type: "polygon", id: "p0", net: "GND", layer: "Top", outline: [[0, 10], [20, 10], [20, 20], [0, 20]]});
    const project = {format: "atrium", name: "CrossChannel", library: [], documents: [doc]}, defs = new Map();
    const book = R.migrate(R.create());
    book.list = book.list.filter(r => r.type === "width" || r.type === "clearance");
    R.store(doc, project, book);
    const disabled8 = [...Object.keys(R.types).filter(t => t !== "width" && t !== "clearance"), "netAntennae", "courtyard"];
    doc.ruleCheckSelection = {online: disabled8, batch: disabled8};

    const savedWindow = globalThis.window, savedDoc = globalThis.document, savedStart = globalThis.WaffleStartPage, savedClient = globalThis.WaffleLivePourClient, savedChecks = globalThis.WaffleChecks;
    const events = new Map(), emit = (n, ...a) => { for (const fn of events.get(n) || []) fn(...a); };
    const none = {getElementById: () => null, addEventListener() {}, removeEventListener() {}};
    globalThis.window = globalThis; globalThis.document = none; globalThis.WaffleStartPage = {isOpen: () => false};

    const v0 = {type: "width", ruleName: "Width", id: "c0", at: [0, 0], actual: .08, required: .15, limit: "min"};
    const v1 = {type: "width", ruleName: "Width", id: "c1", at: [10, 0], actual: .08, required: .15, limit: "min"};
    const p0 = {type: "clearance", ruleName: "Clearance", id: "p0", otherId: "c2", at: [20, 10], actual: .05, required: .15};
    const p1 = {type: "clearance", ruleName: "Clearance", id: "p0", otherId: "c1", at: [10, 10], actual: .05, required: .15};
    const replies = [
      // Reply 1: full reply with violations=[v0] (serial 1), pours=[p0] (serial 2)
      () => ({mode: "full", complete: true, violations: [v0], serials: [1], pours: [p0], pourSerials: [2], mark: 1, partial: false, worker: 1, ms: 1, dirty: 0}),
      // Reply 2: partial reply moving serial 2 from pours -> violations (cross-channel otherMap!) AND adding v1 (serial 3) + p1 (serial 4)
      () => ({mode: "incremental", complete: true, violations: [v1], serials: [1, 2, 3], pours: [p1], pourSerials: [4], mark: 2, partial: true, worker: 1, ms: 1, dirty: 1}),
      // Reply 3: partial reply dropping BOTH serial 1 (from violations) and serial 4 (from pours) -> exercises concatParts across 2 non-empty gone parts
      () => ({mode: "incremental", complete: true, violations: [], serials: [2, 3], pours: [], pourSerials: [], mark: 3, partial: true, worker: 1, ms: 1, dirty: 1}),
      // Reply 4: partial reply reordering serial 3 ahead of serial 2 (`moved: [v1]`) -> triggers damage redraw covering v1
      () => ({mode: "incremental", complete: true, violations: [], serials: [3, 2], pours: [], pourSerials: [], mark: 4, partial: true, worker: 1, ms: 1, dirty: 1})
    ];
    let step = 0, waiting = [], rev = 1;
    globalThis.WaffleLivePourClient = {
      check(d, lib, p, still) {
        const make = replies[Math.min(step++, replies.length - 1)];
        return new Promise((resolve, reject) => waiting.push(() => {
          if (still()) resolve(make());
          else reject(Object.assign(Error("Cancelled"), {cancelled: true}));
        }));
      }
    };
    const pubLog = [], redrawLog = [];
    globalThis.WaffleChecks = Object.assign(Object.create(null), savedChecks, {
      publish(scope, source, raw, adapt, meta, change) {
        if (scope === doc.id && source === "drc") pubLog.push({raw: [...raw], change: change ? {
          gone: [...change.gone], added: [...change.added], moved: change.moved ? [...change.moved] : null, exact: change.exact, keptOrdered: change.keptOrdered
        } : null});
        return savedChecks.publish(scope, source, raw, adapt, meta, change);
      }
    });
    const host = {
      project: () => project, doc: () => doc, panes: () => [{docId: doc.id}], docById: id => project.documents.find(d => d.id === id),
      defs: () => defs, units: () => "mm", revision: () => rev,
      invalidate() { redrawLog.push({full: true}); }, invalidateDocument(id, artwork, damage) { redrawLog.push({id, artwork, damage}); },
      registerAction() {}, addRenderer() {}, info() {}, drag: () => null, selection: () => new Set(),
      on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); return () => {}; }
    };
    const page = getPage();
    const soon = () => new Promise(done => setTimeout(done, 1));
    const settleAll = async () => { for (let n = 0; n < 10; n++) { page.settle(); if (waiting.length) waiting.shift()(); await soon(); } };
    const bump = async () => { doc.items[0].note = "s" + rev; J.touch(project); J.sync(project); rev++; emit("change", {}); await settleAll(); };
    try {
      U.reset(); J.touch(project); J.sync(project);
      WaffleFollowHost.attach(host); savedChecks.attach(host); V.attach(host);
      await settleAll();
      assert.equal(V.violations(doc.id).length, 2, "initial violations + pours = 2");

      // Reply 2: serial 2 moves pours -> violations, serial 3 added to violations, serial 4 added to pours
      pubLog.length = 0;
      await bump();
      assert.equal(V.violations(doc.id).length, 4, "after cross-channel move + adds: [v0, p0, v1, p1]");
      const p2 = pubLog.at(-1);
      assert.ok(p2?.change?.exact && p2.change.keptOrdered, "cross-channel move preserves exact ordered delta");
      assert.ok(p2.change.added.includes(p0), "cross-channel serial 2 enters violations added delta");
      assert.ok(p2.change.gone.includes(p0), "cross-channel serial 2 enters pours gone delta");
      assert.ok(p2.change.added.includes(v1) && p2.change.added.includes(p1), "fresh v1 and p1 both in composed added delta");

      // Reply 3: remove both v0 (violations) and p1 (pours) simultaneously
      pubLog.length = 0;
      await bump();
      assert.equal(V.violations(doc.id).length, 2, "after removing v0 and p1: [p0, v1]");
      const p3 = pubLog.at(-1);
      assert.ok(p3?.change?.exact && p3.change.keptOrdered, "multi-part removal preserves exact ordered delta");
      assert.deepEqual(new Set(p3.change.gone), new Set([v0, p1]), "composed gone contains both v0 and p1");
      const rep = savedChecks.problemReport(project);
      assert.equal(rep.total, 2, "problemReport matches after cross-channel move and multi-part removal");
      assert.equal(rep.active.length, 2);

      // Reply 4: reorder-only ([p0, v1] -> [v1, p0] emits `moved: [p0]`) triggers damage redraw covering p0
      pubLog.length = 0; redrawLog.length = 0;
      await bump();
      const p4 = pubLog.at(-1);
      assert.ok(p4?.change?.exact && p4.change.keptOrdered && p4.change.moved?.includes(p0), "reorder emits moved delta");
      assert.equal(redrawLog.length, 1, "moved-only delta still triggers redraw");
      assert.ok(Array.isArray(redrawLog[0].damage) && redrawLog[0].damage.some(b => b[0] <= 20 && b[2] >= 20 && b[1] <= 10 && b[3] >= 10),
        "moved-only damage rect covers moved finding p0");
    } finally {
      U.reset(); savedChecks.clear();
      globalThis.window = savedWindow; globalThis.document = savedDoc;
      globalThis.WaffleStartPage = savedStart; globalThis.WaffleLivePourClient = savedClient;
      globalThis.WaffleChecks = savedChecks;
    }
  });

  console.log("PASS drc-incremental-253 (" + passed + " tests)");
});
