"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "geometry.js", "layers.js", "model.js", "hierarchy.js", "signals.js",
  "copper.js", "board-edit.js", "sha256.js", "source-file.js", "format-2-codec.js", "format-2-units.js", "format-2-values.js", "format-2-model.js",
  "rooms.js", "query-fields.js", "design-query-record.js", "design-query-parser.js",
  "design-query-context.js", "design-query.js", "diff.js", "diff-model.js", "format-2-git.js",
  "generic-definitions.js", "generic-parts.js", "review-comments.js",
]) require(appFile(m));

const A = globalThis.Waffle;

// 1. design-query-context.js: relation() & pathGroups() oracle parity + scaling across
//    legacy netClasses arrays, diffPairs, diffPairClasses, rooms (name vs id tie-break), xsignalclass, and signals.
{
  const D = globalThis.WaffleDesignQueryContext;
  const R = 300, P = 300, N = 1500;
  const rooms = [];
  for (let i = 0; i < R; i++) {
    rooms.push({id: "rm_" + i, name: "ROOM_" + i, points: [[i * 20, 0], [i * 20 + 10, 0], [i * 20 + 10, 10], [i * 20, 10]]});
  }
  // Tie-break check: room at index 10 has id === "SHARED", room at index 20 has name === "SHARED".
  // Naive rooms.find(r => r.name === "SHARED" || r.id === "SHARED") must pick index 10.
  rooms[10].id = "SHARED";
  rooms[20].name = "SHARED";

  const diffPairs = [];
  const netClassArr = [];
  const dpClassArr = [];
  const xSignals = [];
  const xsClassMembers = [];
  for (let i = 0; i < P; i++) {
    const pos = "DP_" + i + "_P", neg = "DP_" + i + "_N", pname = "PAIR_" + i;
    diffPairs.push({name: pname, positive: pos, negative: neg});
    netClassArr.push(pos, neg);
    dpClassArr.push(pname);
    xSignals.push({name: "XS_" + i, nets: [pos, neg], class: "XS_ALL"});
    xsClassMembers.push("XS_" + i);
  }
  const board = {
    id: "b1", kind: "pcb", name: "Board", items: [], rooms,
    rules: {netClasses: {PWR: netClassArr}, diffPairs, diffPairClasses: {HS: dpClassArr}},
    lengthTuning: {xSignals, xSignalClasses: {XS_ALL: xsClassMembers}},
  };
  const project = {format: "atrium", version: 1, name: "q", library: [], documents: [board]};
  const savedSignals = globalThis.WaffleSignals;
  let ctx;
  try {
    // Exercise legacy board.rules + board.lengthTuning path (without WaffleSignals store).
    globalThis.WaffleSignals = undefined;
    ctx = D.context(project, board);

    // Parity assertions (including room name-vs-id first-index tie-breaker and id-less rooms on <=8 & >8 paths).
    assert.equal(ctx.relation({at: [205, 5]}, "room", {name: "SHARED", id: "SHARED"}), true, "room lookup matches earlier id hit over later name hit");
    assert.equal(ctx.relation({at: [405, 5]}, "room", {name: "SHARED", id: "SHARED"}), false, "later room not chosen when earlier id matched");
    for (const count of [4, 12]) {
      const idless = [null, ...Array.from({length: count}, (_, i) => ({name: "R_" + i, points: [[i * 20, 0], [i * 20 + 10, 0], [i * 20 + 10, 10], [i * 20, 10]]}))];
      const bIdless = {id: "bl_" + count, kind: "pcb", name: "BL", items: [], rooms: idless};
      const ctxIdless = D.context({format: "atrium", version: 1, name: "ql", library: [], documents: [bIdless]}, bIdless);
      assert.equal(ctxIdless.relation({at: [5, 5]}, "room", {name: "NOPE"}), false, "nonexistent room must not match id-less room (count=" + count + ")");
      assert.equal(ctxIdless.relation({at: [5, 5]}, "room", {name: "R_0"}), true, "existing id-less room matches by name (count=" + count + ")");
    }
    assert.equal(ctx.relation({net: "DP_299_N"}, "netclass", {name: "PWR"}), true);
    assert.equal(ctx.relation({net: "OTHER"}, "netclass", {name: "PWR"}), false);
    assert.equal(ctx.relation({net: "DP_299_N"}, "diffpair", {name: "PAIR_299"}), true);
    assert.equal(ctx.relation({net: "DP_299_N"}, "diffpairclass", {name: "HS"}), true);
    assert.equal(ctx.relation({net: "OTHER"}, "diffpairclass", {name: "HS"}), false);
    assert.equal(ctx.relation({net: "DP_299_P"}, "xsignalclass", {name: "XS_ALL"}), true);
    assert.equal(ctx.relation({net: "OTHER"}, "xsignalclass", {name: "XS_ALL"}), false);
    assert.equal(ctx.relation({net: "DP_299_P"}, "tag", {name: "PWR"}), true);
    assert.equal(ctx.relation({net: "DP_299_P"}, "tag", {name: "HS"}), true);
    assert.equal(ctx.relation({net: "DP_299_P"}, "tag", {name: "XS_ALL"}), true);

    // Scaling check: N evaluations across all indexed relations stay fast.
    const t0 = Date.now();
    let hits = 0;
    for (let i = 0; i < N; i++) {
      const net = "DP_" + (i % P) + "_N";
      if (ctx.relation({net}, "netclass", {name: "PWR"})) hits++;
      if (ctx.relation({net}, "diffpairclass", {name: "HS"})) hits++;
      if (ctx.relation({net}, "xsignalclass", {name: "XS_ALL"})) hits++;
      if (ctx.relation({at: [(i % R) * 20 + 5, 5]}, "room", {name: rooms[i % R].name})) hits++;
    }
    const ms = Date.now() - t0;
    assert.equal(hits, N * 4);
    assert.ok(ms < 1000, "design-query-context relations scaled linearly (" + ms + " ms)");
  } finally {
    globalThis.WaffleSignals = savedSignals;
  }
  // Also exercise WaffleSignals-backed `signal` memoization.
  const sigProj = {format: "atrium", version: 1, name: "qs", library: [], documents: [{id: "b2", kind: "pcb", name: "B2", items: []}]};
  savedSignals.applyClasses(sigProj, sigProj.documents[0], {diffPairs: [{name: "USB_DP", positive: "USB_P", negative: "USB_N"}]});
  const sigCtx = D.context(sigProj, sigProj.documents[0]);
  assert.equal(sigCtx.relation({net: "USB_P"}, "signal", {name: "USB_DP"}), true);
  assert.equal(sigCtx.relation({net: "USB_N"}, "signal", {name: "USB_DP"}), true);
  assert.equal(sigCtx.relation({net: "GND"}, "signal", {name: "USB_DP"}), false);
}

// 2. diff-model.js: filter(), groups(list, "document"), docCounts() parity with naive oracle + scaling.
{
  const DM = globalThis.WaffleDiffModel;
  const D = 80, C = 4000;
  const docs = [];
  for (let i = 0; i < D; i++) docs.push({id: "d" + i, name: "Sheet " + i, kind: "schematic", side: i % 10 === 0 ? "added" : "both"});
  const P0 = {format: "atrium", version: 1, name: "a", library: [], documents: docs.filter(d => d.side === "both").map(d => ({id: d.id, name: d.name, kind: d.kind, items: []}))};
  const P1 = {format: "atrium", version: 1, name: "b", library: [], documents: docs.map(d => ({id: d.id, name: d.name, kind: d.kind, items: []}))};
  const m = DM.create(P0, P1, {from: "a", to: "b"});
  m.docs = docs;
  const sevs = ["electrical", "layout", "cosmetic"];
  const kinds = ["part", "wire", "netlabel"];
  const changes = [];
  for (let i = 0; i < C; i++) {
    const d = docs[i % D];
    changes.push({
      id: "c" + i, key: "k" + i, doc: d.id, docName: d.name, docKind: d.kind,
      status: "modified", severity: sevs[i % 3], objectKind: kinds[i % 3],
      name: "Item " + i, sentence: "Changed " + i, nets: [], layer: "",
    });
  }
  m.add(changes);

  const t0 = Date.now();
  const filtered = m.filter({hideCosmetic: false});
  const grouped = m.groups(filtered, "document");
  const counts = m.docCounts();
  const ms = Date.now() - t0;

  // Naive oracle comparison.
  const naiveFiltered = changes.filter(c => {
    const d = docs.find(x => x.id === c.doc);
    return !d || d.side === "both";
  });
  assert.equal(filtered.length, naiveFiltered.length, "m.filter matches naive docOf oracle");
  assert.equal(grouped.length, docs.filter(d => d.side === "both").length, "byDocument groups match active docs");
  assert.deepEqual(grouped.map(g => g.doc), docs.filter(d => d.side === "both").map(d => d.id), "byDocument preserves m.docs order");
  assert.equal(counts.get("d1").total, C / D, "docCounts matches per-doc total");
  assert.ok(ms < 1000, "diff-model filter/byDocument/docCounts stayed linear (" + ms + " ms)");
}

// 3. format-2-git.js: mergeWaiversSetting O(W) parity (identical dedupe, conflict detection, scaling).
{
  const F = globalThis.WaffleFormat2, FG = globalThis.WaffleFormat2Git;
  const makeManifest = waivers => {
    const rows = [
      {kind: "project", id: "proj1", formatVersion: F.FORMAT, name: "P"},
      {kind: "projectSetting", id: "set-w", key: "waivers", value: {version: 1, list: waivers}},
    ];
    return rows.map(r => F.canonical(r) + "\n").join("");
  };
  const W = 400;
  const baseW = [], oursW = [], theirsW = [];
  for (let i = 0; i < W; i++) {
    oursW.push({id: "ow_" + String(i).padStart(4, "0"), key: "k_" + i, check: "drc", title: "T", note: "same"});
    theirsW.push({id: "tw_" + String(i).padStart(4, "0"), key: "k_" + i, check: "drc", title: "T", note: "same"});
  }
  const t0 = Date.now();
  const res = FG.mergeRecords(makeManifest(baseW), makeManifest(oursW), makeManifest(theirsW), "project");
  const ms = Date.now() - t0;
  assert.equal(res.conflicts.length, 0, "identical target+payload waivers merge cleanly");
  const parsed = globalThis.WaffleFormat2Model.parse(res.text, {kind: "project"});
  const setting = parsed.get("set-w");
  assert.equal(setting.value.list.length, W, "duplicate target waivers deduplicated to smaller ID");
  assert.ok(setting.value.list.every(w => w.id.startsWith("ow_")), "tie-breaker keeps lexicographically smaller ID");
  assert.ok(ms < 1000, "mergeWaiversSetting stayed linear (" + ms + " ms)");

  // Conflicting payload on same target must report conflict.
  theirsW[10].note = "different";
  const conflictRes = FG.mergeRecords(makeManifest(baseW), makeManifest(oursW), makeManifest(theirsW), "project");
  assert.ok(conflictRes.conflicts.length > 0, "conflicting waiver payload on same target triggers conflict");
}

// 4. generic-definitions.js (settle/leave) & generic-parts.js (prune): parity + scaling.
{
  const GD = globalThis.WaffleGenericDefinitions, GP = globalThis.WaffleGenericParts;
  const G = 400;
  const p = A.project("gen-scale");
  const sch = p.documents.find(d => d.kind === "schematic");
  const pcb = p.documents.find(d => d.kind === "pcb");
  sch.items = []; pcb.items = []; p.library = [];
  const baseDef = {id: "g0", name: "Gen 0", prefix: "R", symbol: {pins: [{number: "1", x: -5, y: 0}, {number: "2", x: 5, y: 0}], shapes: []}, footprint: {name: "0402", pads: [{number: "1", x: -0.5, y: 0, w: 0.5, h: 0.5}, {number: "2", x: 0.5, y: 0, w: 0.5, h: 0.5}], shapes: []}};
  const digest = GD.digestOf(baseDef);
  const allIds = [];
  for (let i = 0; i < G; i++) {
    const id = "gen-" + i;
    allIds.push(id);
    const def = {...JSON.parse(JSON.stringify(baseDef)), id, name: "Gen " + i, generic: {family: "resistor", digest}};
    if (i === 5) def.generic.digest = "customised-mismatch"; // customised: must stay
    p.library.push(def);
    if (i % 4 === 0) {
      // Mirrored counterpart for every 4th def
      p.library.push({...JSON.parse(JSON.stringify(baseDef)), id: id + "~bot", name: "Gen " + i + " (bot)", mirrorOf: id});
    }
    if (i < 10) sch.items.push({id: "s" + i, kind: "part", def: id, ref: "R" + i, x: i * 10, y: 0});
  }
  p.componentFamilies = [{id: "fam1", members: [{defId: "gen-20"}]}]; // family member: must stay
  const was = GD.before(p, null);
  // Remove all placed parts except gen-0..gen-4.
  sch.items = sch.items.filter(it => Number(it.id.slice(1)) < 5);
  const t0 = Date.now();
  const removed = GD.settle(p, null, sch, null, was);
  const ms1 = Date.now() - t0;
  // Of gen-5..gen-9 (which lost their parts): gen-5 is customised -> stays; gen-6,7,8,9 + gen-8~bot leave.
  const removedIds = removed.map(d => d.id).sort();
  assert.deepEqual(removedIds, ["gen-6", "gen-7", "gen-8", "gen-8~bot", "gen-9"], "settle/leave keeps customised and removes unused + mirrors");

  // Now test GP.prune with explicit `from` covering all remaining generic defs.
  const gone = [];
  const t1 = Date.now();
  const prunedCount = GP.prune(p, new Set(["gen-30"]), gone, allIds);
  const ms2 = Date.now() - t1;
  assert.equal(prunedCount, gone.length);
  const libIds = new Set(p.library.map(d => d.id));
  assert.ok(libIds.has("gen-0") && libIds.has("gen-4"), "used defs kept");
  assert.ok(libIds.has("gen-5"), "customised def kept");
  assert.ok(libIds.has("gen-20"), "componentFamily member kept");
  assert.ok(libIds.has("gen-30"), "explicit keep def kept");
  assert.ok(!libIds.has("gen-50"), "unused generic def pruned");
  // Verify gone preserves original library order (gen-10 before gen-11 ...).
  assert.ok(gone.findIndex(d => d.id === "gen-10") < gone.findIndex(d => d.id === "gen-50"), "prune preserves library order in gone");
  assert.ok(ms1 < 1000 && ms2 < 1000, "generic-definitions settle & generic-parts prune stayed linear (" + ms1 + "/" + ms2 + " ms)");
}

// 5. review-comments.js: pinsFor() & headless(list) indexed item lookup parity + scaling.
{
  const RC = globalThis.WaffleReviewComments;
  const N = 2000, T = 300;
  const p = A.project("rev-scale");
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.items = [];
  for (let i = 0; i < N; i++) pcb.items.push({id: "v" + i, kind: "via", x: i * 0.5, y: (i % 20) * 0.5, diameter: 0.6, drill: 0.3, net: "GND"});
  for (let i = 0; i < T; i++) {
    RC.add(p, {doc: pcb.id, anchor: {kind: "item", id: "v" + (i * 5), at: [0, 0]}, text: "Check via " + i, author: "Rev"});
  }
  RC.add(p, {doc: pcb.id, anchor: {kind: "group", ids: ["v1", "v1000", "v1999"], at: [0, 0]}, text: "Group check", author: "Rev"});
  const defs = new Map();
  const t0 = Date.now();
  const pins = RC.pinsFor(p, pcb, defs, {status: "open"});
  const listRes = RC.headless({op: "list", document_id: pcb.id, status: "open"}, {
    project: () => p, mutable: () => p, touched: () => {},
    page: items => ({items, total: items.length}),
  });
  const ms = Date.now() - t0;

  // Oracle parity against single-thread unindexed locate().
  assert.equal(pins.length, T + 1);
  assert.equal(listRes.open, T + 1);
  for (const idx of [0, 100, T - 1, T]) {
    const t = pins[idx].thread;
    const expected = RC.locate(pcb, defs, t, null);
    assert.deepEqual(pins[idx].at, expected.at, "pinsFor indexed locate matches unindexed oracle for thread " + idx);
    assert.deepEqual(pins[idx].box, expected.box);
  }
  assert.ok(ms < 1000, "review-comments pinsFor + headless(list) stayed linear (" + ms + " ms)");
}

console.log("PASS T18_history_query_library_r2: Round 2 bug regressions, oracle parity, and scaling proofs");
