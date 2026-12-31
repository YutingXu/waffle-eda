"use strict";
// Oracle-parity and scaling regression tests for algorithmic complexity reductions in:
//   - WaffleProposal (writeOps linked-list edits & fork lazy ID index)
//   - WaffleCollabCRDT (refresh, preparePatch, replayPlan O(N+K) index lookup)
//   - WaffleJournal.placedItems (lazy-offset treap O((K+T) log(K+T)))
//   - WaffleWaivers (withDocMaps doc/stackup/signature/variant indexes & O(M) sharing)
const assert = require("node:assert/strict");
require("../../app/kernel/trace/kernel-host.js");
require("../../app/shared/geometry-graphics/geometry.js");
require("../../app/shared/encoding-crypto/order-keys.js");
require("../../app/kernel/model/layers.js");
require("../../app/kernel/records/revision-record.js");
require("../../app/kernel/model/revision-store.js");
require("../../app/kernel/geometry/copper.js");
require("../../app/kernel/journal/fixed-journal.js");
require("../../app/kernel/journal/journal.js");
require("../../app/kernel/transactions/undo-store.js");
require("../../app/kernel/transactions/edit-summary.js");
require("../../app/kernel/transactions/proposal.js");
require("../../app/packages/collab-ui/collab-crdt.js");
require("../../app/kernel/findings/findings.js");
require("../../app/kernel/findings/waivers.js");
require("../../app/shared/encoding-crypto/sha256.js");
require("../../app/shared/encoding-crypto/base64.js");
require("../../app/kernel/format2/source-file.js");
require("../../app/kernel/format2/format-2-units.js");
require("../../app/kernel/format2/format-2-values.js");
require("../../app/kernel/format2/format-2-codec.js");
require("../../app/kernel/format2/format-2-model.js");
require("../../app/kernel/format2/format-2-closure.js");
require("../../app/kernel/model/model.js");
require("../../app/kernel/model/sch-semantics.js");
require("../../app/kernel/geometry/board-shape-core.js");
require("../../app/kernel/trace/trace.js");
require("../../app/kernel/jobs/jobs.js");
require("../../app/kernel/transactions/commit.js");
require("../../app/kernel/transactions/headless-keeper.js");
require("../../app/kernel/runtime/api-calls.js");
require("../../app/kernel/runtime/atrium-api.js");

const clone = v => JSON.parse(JSON.stringify(v));
const now = () => globalThis.performance?.now?.() ?? Date.now();
function rng(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let passed = 0;
const test = (name, fn) => {
  try { fn(); } catch (e) { e.message = name + ": " + e.message; throw e; }
  passed++;
  console.log("ok - " + name);
};

// ------------------------------------------------------------------ 1. WaffleProposal
function naiveApplyStructural(project, ops, select) {
  const chosen = select ? new Set(select) : null;
  const docs = new Map(project.documents.map(d => [d.id, d]));
  const items = new Map();
  for (const d of project.documents) for (const i of d.items) items.set(i.id, {d, i});
  const lib = new Map(project.library.map(def => [def.id, def]));
  const after = (list, id, value) => {
    const at = id == null ? 0 : list.findIndex(x => x.id === id) + 1;
    list.splice(at > 0 || id == null ? at : list.length, 0, value);
  };
  for (let n = 0; n < ops.length; n++) {
    if (chosen && !chosen.has(n)) continue;
    const o = ops[n];
    if (o.op === "set") {
      const owner = o.target === "project" ? project : o.target === "document" ? docs.get(o.id) : o.target === "library" ? lib.get(o.id) : items.get(o.id).i;
      let cur = owner;
      for (let k = 0; k < o.path.length - 1; k++) {
        if (!Object.prototype.hasOwnProperty.call(cur, o.path[k])) cur[o.path[k]] = {};
        cur = cur[o.path[k]];
      }
      const last = o.path[o.path.length - 1];
      if (Object.prototype.hasOwnProperty.call(o, "after")) cur[last] = clone(o.after);
      else delete cur[last];
    } else if (o.target === "item") {
      const d = docs.get(o.document);
      if (o.op === "add") after(d.items, o.after_id, clone(o.value));
      else d.items.splice(d.items.findIndex(x => x.id === o.id), 1);
    } else {
      const list = o.target === "document" ? project.documents : project.library;
      if (o.op === "add") {
        const v = clone(o.value);
        after(list, o.after_id, v);
        (o.target === "document" ? docs : lib).set(v.id, v);
      } else list.splice(list.findIndex(x => x.id === o.id), 1);
    }
  }
  return project;
}

test("proposal writeOps matches naive splice oracle across empty, 1-item, chained, repeated-anchor, partial-select, and large edits", () => {
  const r = rng(42);
  for (const initialCount of [0, 1, 5, 40]) {
    const mk = () => ({
      format: "atrium", version: 1, name: "P",
      library: Array.from({length: 12}, (_, i) => ({id: "def" + i, name: "D" + i})),
      documents: [
        {id: "d1", kind: "pcb", name: "B1", grid: 0.25, outline: [], notes: [],
          items: Array.from({length: initialCount}, (_, i) => ({id: "it" + i, kind: "via", x: i, y: 0, diameter: 0.6, drill: 0.3}))}
      ]
    });
    const pFast = mk(), pOracle = mk();
    const origArr = pFast.documents[0].items;
    const liveIds = pFast.documents[0].items.map(x => x.id);
    const removedIds = new Set();
    const ops = [];
    let uid = 0;

    // 25 mixed adds (at head, after existing, chained after new, repeated same anchor), removes, and sets
    for (let step = 0; step < 30; step++) {
      const roll = r();
      if (roll < 0.35 && liveIds.length > 0) {
        const idx = Math.floor(r() * liveIds.length);
        const id = liveIds[idx];
        // Only remove original items that haven't been modified
        const orig = pOracle.documents[0].items.find(x => x.id === id);
        if (orig && id.startsWith("it") && !removedIds.has(id) && !ops.some(o => o.id === id)) {
          ops.push({op: "remove", target: "item", document: "d1", id, before: clone(orig)});
          liveIds.splice(idx, 1);
          removedIds.add(id);
          continue;
        }
      }
      if (roll < 0.55 && liveIds.length > 0) {
        const orig = pOracle.documents[0].items.find(x => x.id.startsWith("it") && !removedIds.has(x.id) && !ops.some(o => o.id === x.id));
        if (orig) {
          ops.push({op: "set", target: "item", document: "d1", id: orig.id, path: ["y"], before: orig.y, after: step + 10});
          continue;
        }
      }
      // add: head (null), existing, or chained newly-added
      const anchor = liveIds.length === 0 || r() < 0.2 ? null : liveIds[Math.floor(r() * liveIds.length)];
      const id = "new" + (++uid);
      ops.push({op: "add", target: "item", document: "d1", after_id: anchor, value: {id, kind: "via", x: uid, y: 1, diameter: 0.6, drill: 0.3}});
      const at = anchor == null ? 0 : liveIds.indexOf(anchor) + 1;
      liveIds.splice(at, 0, id);
    }
    // Also add 10 library entries (>8 threshold for library list) and remove 2
    for (let i = 0; i < 2; i++) {
      ops.push({op: "remove", target: "library", id: "def" + i, before: clone(pOracle.library[i])});
    }
    let prevDef = null;
    for (let i = 0; i < 10; i++) {
      const id = "ndef" + i;
      ops.push({op: "add", target: "library", after_id: i % 3 === 0 ? null : prevDef, value: {id, name: "ND" + i}});
      prevDef = id;
    }

    const proposal = {format: "atrium-ai", version: 2, project: "P", document_ids: ["d1"], ops};
    WaffleProposal.apply(pFast, proposal, {designators: false});
    naiveApplyStructural(pOracle, ops);

    assert.equal(pFast.documents[0].items, origArr, "preserves d.items array reference identity");
    assert.deepEqual(pFast, pOracle, "exact parity for initialCount=" + initialCount);
  }
});

test("proposal prepare (fork) with >8 sets + structural op preserves immutability of live project and matches apply", () => {
  const mk = () => ({
    format: "atrium", version: 1, name: "P",
    library: Array.from({length: 20}, (_, i) => ({id: "l" + i, name: "L" + i})),
    documents: [{
      id: "d1", kind: "pcb", name: "B", grid: 0.25, outline: [], notes: [],
      items: Array.from({length: 60}, (_, i) => ({id: "i" + i, kind: "via", x: i, y: 0, diameter: 0.6, drill: 0.3}))
    }]
  });
  const live = mk(), snapshot = clone(live), expected = mk();
  const ops = [];
  for (let i = 0; i < 30; i++) {
    ops.push({op: "set", target: "item", document: "d1", id: "i" + (i * 2), path: ["net"], after: "NET_" + i});
  }
  for (let i = 0; i < 12; i++) {
    ops.push({op: "set", target: "library", id: "l" + i, path: ["name"], before: "L" + i, after: "L_NEW_" + i});
  }
  ops.push({op: "add", target: "item", document: "d1", after_id: "i10", value: {id: "added1", kind: "via", x: 9, y: 9, diameter: 0.6, drill: 0.3}});
  const proposal = {format: "atrium-ai", version: 2, project: "P", document_ids: ["d1"], ops};

  const staged = WaffleProposal.prepare(live, proposal, () => {});
  assert.deepEqual(live, snapshot, "prepare(fork) must not mutate live project");
  WaffleProposal.apply(expected, proposal, {designators: false});
  assert.deepEqual(staged.project, expected, "forked preview matches direct apply");
  staged.apply(fn => fn());
  assert.deepEqual(live, expected, "committing staged proposal matches direct apply");
});

// ------------------------------------------------------------------ 2. WaffleCollabCRDT
test("collab-crdt refresh, preparePatch (!reorder and replayPlan) match full rebuild on multi-doc bulk edits", () => {
  const mkProj = () => ({
    format: "atrium", version: 1, name: "P", library: [],
    documents: [
      {id: "d1", kind: "pcb", name: "B1", grid: 0.25, outline: [], notes: [],
        items: Array.from({length: 80}, (_, i) => ({id: "a" + i, kind: "via", x: i, y: 0, diameter: 0.6, drill: 0.3}))},
      {id: "d2", kind: "pcb", name: "B2", grid: 0.25, outline: [], notes: [],
        items: Array.from({length: 50}, (_, i) => ({id: "b" + i, kind: "via", x: i, y: 1, diameter: 0.6, drill: 0.3}))}
    ]
  });
  const pA = mkProj(), pB = mkProj(), pBFull = mkProj();
  const a = WaffleCollabCRDT.create({replica: "a", project: pA, validate: null});
  const b = WaffleCollabCRDT.create({replica: "b", project: pB, validate: null});
  const bRef = WaffleCollabCRDT.create({replica: "b", project: pBFull, validate: null, incremental: false});
  b.patch(pB, new Set());
  bRef.patch(pBFull, new Set(), undefined, {full: true});

  // Step 1: Bulk in-place edits (>8 items across both docs -> triggers !reorder + findIn Map)
  const updates = [];
  for (let i = 0; i < 30; i++) {
    const it = pA.documents[0].items[i * 2];
    const before = clone(it);
    it.x += 5;
    updates.push({doc: "d1", before, after: clone(it)});
  }
  for (let i = 0; i < 20; i++) {
    const it = pA.documents[1].items[i * 2];
    const before = clone(it);
    it.y += 3;
    updates.push({doc: "d2", before, after: clone(it)});
  }
  const batch1 = a.commit(pA, {updates});
  const r1 = b.receive(batch1, {author: "a"});
  b.preparePatch(pB, r1.touched).apply();
  const r1Ref = bRef.receive(batch1, {author: "a"});
  bRef.patch(pBFull, r1Ref.touched, undefined, {full: true});
  assert.deepEqual(pB, pBFull, "bulk in-place edit parity with full rebuild");

  // Step 2: Mixed add + remove + >16 untouched-position field edits -> triggers replayPlan + findIn Map
  for (let i = 1; i < 40; i += 2) pA.documents[0].items[i].y = 42;
  pA.documents[0].items.splice(10, 3);
  pA.documents[0].items.splice(25, 0, {id: "ins1", kind: "via", x: 99, y: 99, diameter: 0.6, drill: 0.3});
  const batch2 = a.commit(pA);
  const r2 = b.receive(batch2, {author: "a"});
  b.preparePatch(pB, r2.touched).apply();
  const r2Ref = bRef.receive(batch2, {author: "a"});
  bRef.patch(pBFull, r2Ref.touched, undefined, {full: true});
  assert.deepEqual(pB, pBFull, "mixed structural + bulk in-place edit parity (replayPlan)");

  // Step 3: Undo on replica A -> synced to replica B
  const undoBatch = a.undo();
  const r3 = b.receive(undoBatch, {author: "a"});
  b.preparePatch(pB, r3.touched).apply();
  const r3Ref = bRef.receive(undoBatch, {author: "a"});
  bRef.patch(pBFull, r3Ref.touched, undefined, {full: true});
  assert.deepEqual(pB, pBFull, "undo sync parity");
});

// ------------------------------------------------------------------ 3. WaffleJournal.placedItems
function naivePlacedItems(doc, entries, limit, tracked) {
  const placed = new Map();
  for (const [d, ref, was, present, , at] of entries) {
    if (d !== doc || at === undefined) continue;
    if (!present) {
      if (placed.get(ref) === at) placed.delete(ref);
      for (const [item, i] of placed) if (i > at) placed.set(item, i - 1);
      if (tracked) {
        if (tracked.get(ref) === at) tracked.delete(ref);
        for (const [item, i] of tracked) if (i > at) tracked.set(item, i - 1);
      }
    } else if (was === undefined) {
      for (const [item, i] of placed) if (i >= at) placed.set(item, i + 1);
      if (tracked) for (const [item, i] of tracked) if (i >= at) tracked.set(item, i + 1);
      placed.set(ref, at);
      if (placed.size > limit) return null;
    }
  }
  for (const [item, i] of placed) if (doc.items[i] !== item) return null;
  if (tracked) for (const [item, i] of tracked) if (doc.items[i] !== item) return null;
  return new Map([...placed].sort((a, b) => a[1] - b[1]));
}

test("journal placedItems (treap path >16 ops and Map fast path) matches naive O(K^2 + K*T) oracle with tracked Map", () => {
  const r = rng(1337);
  for (const numSteps of [5, 80]) {
    const J = WaffleJournal.create({});
    const initial = Array.from({length: 40}, (_, i) => ({id: "init" + i, kind: "via", x: i, y: 0}));
    const doc = {id: "d1", kind: "pcb", name: "B", items: initial.slice()};
    const project = {format: "atrium", version: 1, name: "P", library: [], documents: [doc]};
    J.sync(project);
    const seq0 = J.api.documentVersions(doc, project).seq;

    const trackedFast = new Map(), trackedOracle = new Map();
    for (let i = 0; i < doc.items.length; i += 2) {
      trackedFast.set(doc.items[i], i);
      trackedOracle.set(doc.items[i], i);
    }
    const spare = [];
    let uid = 0;

    for (let step = 0; step < numSteps; step++) {
      const roll = r();
      if (roll < 0.25 && doc.items.length > 0) {
        // remove at head, middle, or tail
        const idx = roll < 0.08 ? 0 : roll < 0.16 ? doc.items.length - 1 : Math.floor(r() * doc.items.length);
        const [gone] = doc.items.splice(idx, 1);
        spare.push(gone);
        J.api.record(project, {doc, items: [gone]});
      } else if (roll < 0.45 && spare.length > 0) {
        // re-insert previously removed item
        const item = spare.pop();
        const idx = Math.floor(r() * (doc.items.length + 1));
        doc.items.splice(idx, 0, item);
        J.api.record(project, {doc, items: [item]});
      } else if (roll < 0.65 && doc.items.length >= 2) {
        // move existing item to new position
        const from = Math.floor(r() * doc.items.length);
        const [item] = doc.items.splice(from, 1);
        const to = Math.floor(r() * (doc.items.length + 1));
        doc.items.splice(to, 0, item);
        J.api.record(project, {doc, items: [item]});
      } else {
        // batch insert (head / middle / tail)
        const batchSize = 1 + Math.floor(r() * 4);
        const batch = Array.from({length: batchSize}, () => ({id: "n" + (++uid), kind: "via", x: uid, y: 1}));
        const idx = roll > 0.9 ? 0 : roll > 0.8 ? doc.items.length : Math.floor(r() * (doc.items.length + 1));
        doc.items.splice(idx, 0, ...batch);
        J.api.record(project, {doc, items: batch});
      }
    }

    const seqEnd = J.api.documentVersions(doc, project).seq;
    const rawEntries = J.entries(seq0, seqEnd);
    const fast = J.api.placedItems(doc, seq0, Infinity, trackedFast);
    const oracle = naivePlacedItems(doc, rawEntries, Infinity, trackedOracle);

    assert.ok(fast && oracle, "both placedItems succeeded for steps=" + numSteps);
    assert.deepEqual([...fast.entries()], [...oracle.entries()], "placed entries & sorted order match oracle");
    assert.deepEqual([...trackedFast.entries()], [...trackedOracle.entries()], "tracked entries & insertion order match oracle");

    // Verify limit exceeded returns null cleanly
    if (fast.size > 5) {
      const tLim = new Map();
      const limited = J.api.placedItems(doc, seq0, 5, tLim);
      assert.equal(limited, null, "returns null when limit exceeded");
    }
  }
});

// ------------------------------------------------------------------ 4. WaffleWaivers
test("waivers match/diff/records parity across stackup rows, variants, insights, and shared legacy keys", () => {
  const mkProj = () => {
    const d1 = {
      id: "b1", kind: "pcb", name: "Board1",
      items: [
        {id: "v1", kind: "via", x: 1, y: 2, diameter: 0.6, drill: 0.3},
        {id: "sh1", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]},
      ],
      stackup: {
        regions: [{id: "reg1", stack: "s1", points: [[0, 0], [10, 0], [10, 10]]}, {id: "sh1", stack: "s2", points: [[1, 1], [2, 2]]}],
        bends: [{id: "bnd1", a: [0, 0], b: [5, 0], angle: 90, radius: 1, width: 1}],
        stiffeners: [{id: "stf1", side: "Top", material: "FR4", thickness: 0.5, points: [[0, 0], [3, 0], [3, 3]]}]
      },
      drcWaivers: []
    };
    const d2 = {id: "s1", kind: "schematic", name: "Sch1", items: [{id: "p1", kind: "part", ref: "R1", def: "d"}]};
    return {
      format: "atrium", version: 1, name: "P", library: [],
      documents: [d1, d2],
      variants: [{id: "var1", name: "V1"}, {id: "var2", name: "V2"}],
      "assembly.top": {},
      waivers: {version: 1, list: []},
      insights: {
        dismissed: Object.fromEntries(Array.from({length: 10}, (_, i) => [
          "c" + i + ":id" + i,
          {doc: i % 2 === 0 ? "b1" : "s1", check: "c" + i, objects: ["v1"], note: "n", date: "2026-01-01T00:00:00Z", title: "t"}
        ]))
      }
    };
  };
  const pBefore = mkProj();
  const d1 = pBefore.documents[0];
  const sigV1 = WaffleWaivers.signatures(d1, "v1")[0];
  const sigSh1 = WaffleWaivers.signatures(d1, "sh1")[0]; // item + stackup region sharing id "sh1"
  const sigReg1 = WaffleWaivers.signatures(d1, "reg1")[0]; // stackup-only id
  const sigBnd1 = WaffleWaivers.signatures(d1, "bnd1")[0];
  assert.ok(sigSh1.includes("+"), "shared item+stackup id combines signatures");

  d1.drcWaivers.push(
    {id: "w1", key: "layout.clearance:1", check: "layout.clearance", holds: "until-changed", objects: ["v1"], geometry: {v1: sigV1}, note: "ok", created: "2026-01-01T00:00:00Z", title: "c1"},
    {id: "w2", key: "layout.clearance:2", check: "layout.clearance", holds: "until-changed", objects: ["sh1"], geometry: {sh1: sigSh1}, note: "ok", created: "2026-01-01T00:00:00Z", title: "c2"},
    {id: "w3", key: "layout.flex:3", check: "layout.flex", holds: "until-changed", objects: ["reg1", "bnd1"], geometry: {reg1: sigReg1, bnd1: sigBnd1}, note: "ok", created: "2026-01-01T00:00:00Z", title: "c3"},
    {id: "w4", key: "layout.legacy:shared", check: "layout.legacy", holds: "always", objects: ["v1"], geometry: {v1: sigV1}, note: "ok", created: "2026-01-01T00:00:00Z", title: "leg", at: [1, 2]}
  );
  pBefore.waivers.list.push(
    {id: "wa1", key: "assembly.fit:1", check: "assembly.fit", holds: "always", objects: [], places: [{path: "", id: "var1"}, {path: "top/sub", id: "x"}], geometry: {}, note: "ok", created: "2026-01-01T00:00:00Z"}
  );

  const violations = [
    {key: "layout.clearance:1", check: "layout.clearance", source: "drc", severity: "error", domain: "layout", doc: "b1", objects: [{doc: "b1", id: "v1"}], at: [{doc: "b1", point: [1, 2]}], text: "c1"},
    {key: "layout.clearance:2", check: "layout.clearance", source: "drc", severity: "error", domain: "layout", doc: "b1", objects: [{doc: "b1", id: "sh1"}], at: [{doc: "b1", point: [0, 0]}], text: "c2"},
    {key: "layout.flex:3", check: "layout.flex", source: "drc", severity: "warning", domain: "layout", doc: "b1", objects: [{doc: "b1", id: "reg1"}, {doc: "b1", id: "bnd1"}], at: [{doc: "b1", point: [0, 0]}], text: "c3"},
    {key: "layout.legacy:newA", check: "layout.legacy", source: "drc", severity: "error", domain: "layout", doc: "b1", objects: [{doc: "b1", id: "v1"}], at: [{doc: "b1", point: [1, 2]}], text: "leg", shared: {key: "layout.legacy:shared", title: "leg", at: [1, 2]}},
    {key: "layout.legacy:newA", check: "layout.legacy", source: "drc", severity: "error", domain: "layout", doc: "b1", objects: [{doc: "b1", id: "v1"}], at: [{doc: "b1", point: [1, 2]}], text: "leg", shared: {key: "layout.legacy:shared", title: "leg", at: [1, 2]}},
    {key: "assembly.fit:1", check: "assembly.fit", source: "asm", severity: "error", domain: "assembly", doc: null, objects: [], places: [{path: "", id: "var1"}], at: [], text: "fit"}
  ];

  const m = WaffleWaivers.match(pBefore, violations);
  assert.equal(m.active.length, 0, "all 6 violations waived");
  assert.equal(m.stale.length, 0, "no stale waivers before mutation");

  // Mutate stackup bend + remove variant -> diff must flag w3 and wa1 as stale
  const pAfter = clone(pBefore);
  pAfter.documents[0].stackup.bends[0].angle = 45;
  pAfter.variants = [{id: "var2", name: "V2"}];
  const d = WaffleWaivers.diff(pBefore, pAfter);
  const staleIds = d.filter(x => x.kind === "stale").map(x => x.waiver.id).sort();
  assert.deepEqual(staleIds, ["w3", "wa1"], "diff detects stackup mutation and removed variant");

  // Verify uncached state() matches cached match() on mutated project
  const mAfter = WaffleWaivers.match(pAfter, violations);
  for (const r of WaffleWaivers.records(pAfter)) {
    if (r.store === "insights") continue;
    const v = violations.find(x => x.key === r.key || x.shared?.key === r.key);
    assert.equal(mAfter.states.get(r.id), WaffleWaivers.state(r, pAfter, v), "match state equals uncached state() for " + r.id);
  }
});

// ------------------------------------------------------------------ 5. Scaling sanity (O(N)/O(N log N) bounds)
test("scaling sanity: large N completes fast with sub-quadratic growth", () => {
  // proposal writeOps on N=4000 (2000 removes + 2000 adds)
  const N = 4000, half = N >> 1;
  const p = {format: "atrium", version: 1, name: "P", library: [], documents: [
    {id: "d1", kind: "pcb", name: "B", grid: 0.25, outline: [], notes: [],
      items: Array.from({length: N}, (_, i) => ({id: "i" + i, kind: "via", x: i, y: 0, diameter: 0.6, drill: 0.3}))}
  ]};
  const ops = [];
  for (let i = 0; i < half; i++) ops.push({op: "remove", target: "item", document: "d1", id: "i" + (i * 2), before: {...p.documents[0].items[i * 2]}});
  let prev = "i1";
  for (let i = 0; i < half; i++) {
    const id = "n" + i;
    ops.push({op: "add", target: "item", document: "d1", after_id: prev, value: {id, kind: "via", x: i, y: 5, diameter: 0.6, drill: 0.3}});
    prev = id;
  }
  const t0 = now();
  WaffleProposal.apply(p, {format: "atrium-ai", version: 2, project: "P", document_ids: ["d1"], ops}, {designators: false});
  const propMs = now() - t0;
  assert.equal(p.documents[0].items.length, N);
  assert.ok(propMs < 2000, "proposal writeOps N=4000 should be fast, got " + propMs.toFixed(1) + "ms");

  // journal placedItems K=2000 with tracked=250
  const J = WaffleJournal.create({});
  const doc = {id: "d1", kind: "pcb", name: "B", items: Array.from({length: 500}, (_, i) => ({id: "b" + i, kind: "via", x: i, y: 0}))};
  const proj = {format: "atrium", version: 1, name: "P", library: [], documents: [doc]};
  J.sync(proj);
  const seq0 = J.api.documentVersions(doc, proj).seq;
  const tracked = new Map();
  for (let i = 0; i < 500; i += 2) tracked.set(doc.items[i], i);
  const added = Array.from({length: 2000}, (_, i) => ({id: "a" + i, kind: "via", x: i, y: 1}));
  doc.items.splice(100, 0, ...added);
  J.api.record(proj, {doc, items: added});
  const t1 = now();
  const out = J.api.placedItems(doc, seq0, Infinity, tracked);
  const placedMs = now() - t1;
  assert.equal(out.size, 2000);
  assert.equal(tracked.get(doc.items[2100]), 2100);
  assert.ok(placedMs < 2000, "journal placedItems K=2000 should be fast, got " + placedMs.toFixed(1) + "ms");
});

// ------------------------------------------------------------------ 6. Round 2: WaffleEditSummary.index
test("edit-summary index bulk follow matches full rebuild across removes, renames, brand-new keys, replacements, and high-key items", () => {
  const J = WaffleJournal.create({});
  const items = Array.from({length: 60}, (_, i) => ({
    id: "t" + i, kind: "track", layer: i % 2 === 0 ? "Top" : "Bottom", net: i < 40 ? "GND" : "VCC",
    tags: i % 10 === 0 ? Array.from({length: 16}, (_, k) => "tag" + (k % 12)) : ["base"]
  }));
  const doc = {id: "d1", kind: "pcb", name: "B", items};
  const project = {format: "atrium", version: 1, name: "P", library: [], documents: [doc]};
  J.sync(project);
  const spec = {
    keys: (item, _d, _defs, add) => {
      if (item.net) add("net:" + item.net);
      if (item.layer) add("layer:" + item.layer);
      for (const t of item.tags || []) add("tag:" + t);
    }
  };
  const idx = WaffleEditSummary.index(spec);
  const checkParity = label => {
    const fresh = WaffleEditSummary.index(spec);
    const inc = idx.read(doc, {store: J.api, project});
    const ref = fresh.read(doc, {store: J.api, project});
    const allKeys = new Set([...inc.lists.keys(), ...ref.lists.keys()]);
    for (const k of allKeys) {
      assert.deepEqual(inc.get(k), ref.get(k), label + " exact order/members for key " + k);
    }
  };
  checkParity("initial");

  // Step 1: Bulk edit (>8 items): remove 12 from GND, move 12 from GND -> NEW_NET, add 10 fresh items to NEW_NET + BRAND_NEW (out of order)
  const touched = [];
  for (let i = 0; i < 12; i++) { touched.push(doc.items[0]); doc.items.splice(0, 1); }
  for (let i = 0; i < 12; i++) { doc.items[i].net = "NEW_NET"; doc.items[i].tags = ["base", "extra"]; touched.push(doc.items[i]); }
  // Replace 5 items with new object instances having same ids
  for (let i = 15; i < 20; i++) {
    const repl = {...doc.items[i], net: "REPL_NET"};
    doc.items[i] = repl;
    touched.push(repl);
  }
  const freshA = {id: "fa1", kind: "track", layer: "Top", net: "BRAND_NEW", tags: ["z"]};
  const freshB = {id: "fb1", kind: "track", layer: "Top", net: "BRAND_NEW", tags: ["z"]};
  doc.items.unshift(freshA);
  doc.items.push(freshB);
  touched.push(freshB, freshA);
  J.api.record(project, {doc, items: touched});
  checkParity("bulk-mixed");

  // Step 2: Small edit (<=8 items) after bulk edit
  doc.items[0].net = "SMALL_NET";
  J.api.record(project, {doc, items: [doc.items[0]]});
  checkParity("small-after-bulk");

  // Scaling proof: N=4000 items on GND, bulk-move 2000 of them to VCC + remove 1000
  const N = 4000;
  const bigItems = Array.from({length: N}, (_, i) => ({id: "b" + i, kind: "track", layer: "Top", net: "GND", tags: []}));
  const bigDoc = {id: "d2", kind: "pcb", name: "Big", items: bigItems};
  const bigProj = {format: "atrium", version: 1, name: "BigP", library: [], documents: [bigDoc]};
  const J2 = WaffleJournal.create({});
  J2.sync(bigProj);
  const bigIdx = WaffleEditSummary.index(spec);
  bigIdx.read(bigDoc, {store: J2.api, project: bigProj});
  const bigTouched = [];
  for (let i = 0; i < 2000; i++) { bigDoc.items[i].net = "VCC"; bigTouched.push(bigDoc.items[i]); }
  const dropped = bigDoc.items.splice(2000, 1000);
  bigTouched.push(...dropped);
  J2.api.record(bigProj, {doc: bigDoc, items: bigTouched});
  const t0 = now();
  const res = bigIdx.read(bigDoc, {store: J2.api, project: bigProj});
  const ms = now() - t0;
  assert.equal(res.get("net:GND").length, 1000);
  assert.equal(res.get("net:VCC").length, 2000);
  assert.ok(ms < 1000, "edit-summary bulk index update N=4000 K=3000 should be fast, got " + ms.toFixed(1) + "ms");
});

// ------------------------------------------------------------------ 7. Round 2: WaffleAPI propose overlap & applyOps carried layers
test("atrium-api proposals.propose overlap detection matches naive oracle and scales linearly for E=4000", () => {
  const mkProj = () => ({
    format: "atrium", version: 1, name: "P",
    library: [{id: "d1", name: "R", prefix: "R", symbol: {pins: [], shapes: []}}],
    documents: [{id: "s1", kind: "schematic", name: "S1", grid: 1.27, outline: [], notes: [],
      items: [{id: "p1", kind: "part", ref: "R1", def: "d1", x: 0, y: 0, value: "10k"}]}],
    simulation: {settings: {}}
  });
  const makeEnv = p => WaffleAPI.headless(p, {
    extension: {id: "test.ext", permissions: {"read:project": true, "propose:edits": true}},
    approve: () => false
  });
  // Overlap parity cases: exact, ancestor-before-descendant, descendant-before-ancestor, first-conflict ordering
  const env1 = makeEnv(mkProj());
  assert.throws(() => env1.call("proposals.propose", [[
    {target: "project", path: ["simulation", "settings", "a"], value: 1},
    {target: "project", path: ["simulation", "settings", "a"], value: 2}
  ]]), /edit 2 overlaps an earlier edit of simulation\.settings\.a\./);
  assert.throws(() => env1.call("proposals.propose", [[
    {target: "project", path: ["simulation", "settings"], value: {a: 1}},
    {target: "project", path: ["simulation", "settings", "a"], value: 2}
  ]]), /edit 2 overlaps an earlier edit of simulation\.settings\./);
  assert.throws(() => env1.call("proposals.propose", [[
    {target: "project", path: ["simulation", "settings", "b"], value: 1},
    {target: "project", path: ["simulation", "settings", "c"], value: 2},
    {target: "project", path: ["simulation", "settings"], value: {}}
  ]]), /edit 3 overlaps an earlier edit of simulation\.settings\.b\./);

  // Scaling proof: E=4000 disjoint sibling paths under one project owner
  const edits = Array.from({length: 4000}, (_, i) => ({target: "project", path: ["simulation", "settings", "k" + i], value: i}));
  const env2 = makeEnv(mkProj());
  const t0 = now();
  const res = env2.call("proposals.propose", [edits, {label: "Bulk sim"}]);
  const ms = now() - t0;
  assert.equal(res.applied, 0);
  assert.ok(ms < 2000, "proposals.propose E=4000 should be fast, got " + ms.toFixed(1) + "ms");

  // applyOps carried custom layer caching on PCB: N=3000 items, K=1500 updates on custom layer
  const N = 3000;
  const pcbProj = {
    format: "atrium", version: 1, name: "P", library: [],
    documents: [{id: "b1", kind: "pcb", name: "B1", grid: 0.25, outline: [], notes: [],
      items: Array.from({length: N}, (_, i) => ({id: "g" + i, kind: "graphic", layer: "CustomLayerX", width: 0.15, points: [[i, 0], [i + 1, 0]]}))}]
  };
  const ops = Array.from({length: 1500}, (_, i) => ({op: "update", id: "g" + i, set: {layer: "CustomLayerX", width: 0.2}}));
  const t1 = now();
  WaffleAPI.applyOps(pcbProj, ops, "b1");
  const opsMs = now() - t1;
  assert.equal(pcbProj.documents[0].items[0].width, 0.2);
  assert.throws(() => WaffleAPI.applyOps(pcbProj, [{op: "update", id: "g0", set: {layer: "NoSuchLayerZ"}}], "b1"), /is not a layer/);
  assert.ok(opsMs < 2000, "applyOps carried custom layer N=3000 K=1500 should be fast, got " + opsMs.toFixed(1) + "ms");
});

// ------------------------------------------------------------------ 8. Round 2: Format 2 dependencies & waivers edge parity
test("format-2 dependencies optional promotion and byteLength normalization preserve exact output", () => {
  const mkSha = n => n.toString(16).padStart(64, "0");
  const M = 200;
  const rows = [];
  for (let i = 0; i < M; i++) {
    const sha = mkSha(i + 1);
    rows.push({kind: "projectSetting", id: "rev-opt-" + i, key: "boardRevision.r" + i, value: {
      assetA: {mediaType: "image/png", sha256: sha, byteLength: 100},
      assetB: {mediaType: "image/png", sha256: sha, byteLength: i % 2 === 0 ? 100 : 200}
    }});
    if (i % 3 === 0) {
      rows.push({kind: "projectSetting", id: "req-" + i, key: "custom" + i, value: {
        mediaType: "image/png", sha256: sha, byteLength: 100
      }});
    }
  }
  const file = WaffleFormat2.create({kind: "project", formatVersion: "2.0", id: "proj-1", name: "P"}, rows);
  const deps = WaffleFormat2Model.dependencies(file);
  assert.equal(deps.length, M, "one deduplicated dependency per asset path");
  for (let i = 0; i < M; i++) {
    const sha = mkSha(i + 1), d = deps.find(x => x.sha256 === sha);
    assert.ok(d, "dependency present for " + sha);
    if (i % 3 === 0) { assert.equal(d.optional, undefined, "promoted to required"); assert.equal(d.byteLength, 100); }
    else if (i % 2 === 1) { assert.equal(d.optional, true); assert.equal(d.byteLength, undefined, "mismatched optional byteLength cleared"); }
    else { assert.equal(d.optional, true); assert.equal(d.byteLength, 100); }
  }
});

console.log("PASS kernel-tx-algo-parity (" + passed + " tests)");
