"use strict";
// Round 2 regression, oracle parity, and scaling proofs for Track T20_notebook_tables_tools:
// - signals-panel.js chokeSuggestions: O(S * P) -> O(P + S)
// - mentions.js complete & createResolver: O(P_pins * N_sheet) -> O(N + P_pins), O(M * N) -> O(N + M)
// - links.js mentionTargetIds (fromProject / backlinkPage): O(M * N) -> O(N + M)
// - sheet-widgets.js todoRows & budget: O(M * N) / O(N * L) -> O(N + M) / O(N + L)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const f of [
  "uuid-v7.js", "model.js", "parts.js", "sch-objects.js", "hierarchy.js", "net-intent.js",
  "altium-rules.js", "query.js", "signals.js", "rules.js", "signals-panel.js",
  "link-record.js", "design-query-record.js", "calculation-records.js", "datasheet-record.js",
  "project-session.js", "widget-catalogue.js", "sheet-widgets.js", "mentions.js", "links.js"
]) require(appFile(f));

const A = globalThis.Waffle;
const S = globalThis.WaffleSignals;
const SP = globalThis.WaffleSignalsPanel;
const M = globalThis.WaffleMentions;
const L = globalThis.WaffleLinks;
const W = globalThis.WaffleSheetWidgets;

// 1. signals-panel.js chokeSuggestions: oracle parity & O(P + S) scaling
{
  const part = (id, ref, pinNets, extra = {}) => ({id, kind: "part", ref, def: "d", value: "", x: 0, y: 0, pinNets, ...extra});
  function naiveChokes(project, model) {
    const N = globalThis.WaffleNetIntent, out = [], store = project.signals, declined = store?.declined || {};
    const CHOKE = /^(L|FL|T|CMC|TR)\d/i;
    for (const sig of model.signals) {
      if (sig.kind !== "diff") continue;
      const P = new Set(sig.legs.find(l => l.polarity === 1)?.nets || []);
      const Q = new Set(sig.legs.find(l => l.polarity === -1)?.nets || []);
      for (const p of model.index.parts.values()) {
        if (!CHOKE.test(String(p.ref || "")) || store?.series?.[p.id] !== undefined || p.parameters?.SeriesPins != null) continue;
        const pins = Object.entries(p.pinNets || {}).filter(([, n]) => n);
        if (pins.length !== 4) continue;
        const onP = pins.filter(([, n]) => P.has(n)), onN = pins.filter(([, n]) => Q.has(n)), rest = pins.filter(([, n]) => !P.has(n) && !Q.has(n));
        if (onP.length !== 1 || onN.length !== 1 || rest.length !== 2 || rest[0][1] === rest[1][1]) continue;
        const pr = N.pairs(rest.map(([, n]) => n))[0];
        if (!pr) continue;
        const toP = rest.find(([, n]) => n === pr.positive), toN = rest.find(([, n]) => n === pr.negative);
        if (!toP || !toN) continue;
        const pinMap = [[onP[0][0], toP[0]], [onN[0][0], toN[0]]];
        const key = "series:" + S.hash([p.id, ...pinMap.flat()]).slice(3);
        if (declined[key]) continue;
        out.push({key, kind: "series", name: p.ref, part: p.id, ref: p.ref, signal: sig.name, pins: pinMap});
      }
    }
    const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"});
    return out.sort((a, b) => natural(a.name, b.name));
  }

  function makeBoard(numDiffs, numParts) {
    const items = [];
    const signals = [];
    for (let i = 0; i < numDiffs; i++) {
      const pNet = "D" + i + "_P", nNet = "D" + i + "_N";
      const pOut = "D" + i + "_OUT_P", nOut = "D" + i + "_OUT_N";
      signals.push({id: "sig-" + i, name: "PAIR_" + i, kind: "diff", legs: [{polarity: 1, nets: [pNet]}, {polarity: -1, nets: [nNet]}], origin: "user"});
      items.push(part("u-" + i, "U" + (i + 1), {1: pNet, 2: nNet, 3: pOut, 4: nOut}));
      if (i % 5 === 0) items.push(part("fl-" + i + "-a", "FL" + (i + 1), {1: pNet, 2: nNet, 3: pOut, 4: nOut}));
      if (i % 15 === 0) items.push(part("l-" + i + "-b", "L" + (i + 1), {1: pNet, 2: nNet, 3: "D" + i + "_ALT_P", 4: "D" + i + "_ALT_N"}));
      if (i % 10 === 0) items.push(part("cmc-skip-" + i, "CMC" + (i + 1), {1: pNet, 2: nNet, 3: pOut, 4: nOut}, {parameters: {SeriesPins: "1-3"}}));
    }
    for (let j = 0; j < numParts; j++) {
      items.push(part("r-" + j, "R" + (j + 1), {1: "NET_" + j, 2: "GND"}));
    }
    const board = {id: "b-scale", kind: "pcb", name: "Board", grid: 1, outline: [], notes: [], items};
    const proj = S.attach({format: "atrium", version: 1, name: "ChokeScale", library: [], documents: [board], signals: {version: 1, signals, tags: [], nets: {}, declined: {}, series: {}}});
    return {proj, board};
  }

  // Oracle parity (including multiple matching chokes per signal in exact part order & SeriesPins skip).
  const {proj: smallP, board: smallB} = makeBoard(20, 40);
  const smallM = S.model(smallP, smallB);
  const actualSeries = SP.suggestions(smallP, smallB, smallM).filter(s => s.kind === "series")
    .map(({key, kind, name, part: pid, ref, signal, pins}) => ({key, kind, name, part: pid, ref, signal, pins}));
  assert.deepEqual(actualSeries, naiveChokes(smallP, smallM), "chokeSuggestions matches naive oracle exactly");
  assert.ok(actualSeries.length >= 4, "multiple choke suggestions exercised");

  // Deterministic scaling proof: iterating M.index.parts.values() happens once (not once per diff signal).
  const {proj: bigP, board: bigB} = makeBoard(80, 400);
  const bigM = S.model(bigP, bigB);
  const expectedBigCount = naiveChokes(bigP, bigM).length;
  const origValues = bigM.index.parts.values.bind(bigM.index.parts);
  let partVisits = 0;
  bigM.index.parts.values = function* () {
    for (const v of origValues()) { partVisits++; yield v; }
  };
  const out = SP.suggestions(bigP, bigB, bigM).filter(r => r.kind === "series");
  assert.equal(out.length, expectedBigCount, "expected choke suggestions on 80-diff board");
  // Old O(S * P) visited 80 * 510 = 40,800 parts; indexed O(P + S) visits each part once.
  assert.equal(partVisits, bigM.index.parts.size, "partVisits=" + partVisits + " must equal P=" + bigM.index.parts.size);
}

// 2. mentions.js complete() & createResolver(), links.js mentionTargetIds, and sheet-widgets.js todoRows & budget
{
  const resDef = WaffleParts.catalogue.find(d => d.prefix === "R");
  const icDef = WaffleParts.catalogue.find(d => d.prefix === "U");
  const bigLib = [resDef, icDef];
  for (let i = 0; i < 80; i++) {
    bigLib.push({id: "lib-" + i, name: "Part_" + i, prefix: "U", parameters: i % 10 === 0 ? {"Power Rail": "3V3", "Supply Current": "10mA"} : {}, symbol: {shapes: [], pins: [{number: "1", name: "IN", x: 0, y: 0}]}});
  }
  const project = A.project("MentionScale", bigLib);
  const sch = project.documents[0], pcb = project.documents[1];
  sch.name = "PowerSheet";
  for (let i = 1; i <= 120; i++) {
    const def = i <= 80 ? bigLib[i + 1] : icDef;
    const it = {...A.instantiate(project, def, [i * 10, 0]), ref: (i <= 60 ? "R" : "U") + i, value: "Val" + i};
    sch.items.push(it);
  }
  const sigId = A.id(), viewId = A.id(), slideId = A.id();
  project.signals = {signals: [{id: sigId, name: "VCC_MAIN", legs: [{nets: ["VCC_MAIN"]}]}]};
  project.savedViews = [{id: viewId, name: "TopView", documentId: sch.id, camera: {center: [0, 0], scale: 1, referenceScale: 1, flipped: false, rotationRadians: 0}, viewport: {pixelWidth: 100, pixelHeight: 100}, selection: []}];
  project.slides = [{id: slideId, name: "IntroSlide", aspect: "16:9", notes: "", source: {kind: "savedView", savedViewId: viewId}}];

  // Parity: createResolver vs resolveTarget on every target kind (pin number, pin name, part, net, sheet, view, slide, miss).
  const resolver = M.createResolver(project, sch, null);
  for (const tok of ["R1", "U65", "U65.1", "U65.IN", "VCC_MAIN", "PowerSheet", "TopView", "IntroSlide", "MissingToken", "U65.999"]) {
    assert.deepEqual(resolver(tok), M.resolveTarget(project, sch, tok, null), "createResolver parity for " + tok);
  }

  // Scaling proof for mentions.complete(): sheetNets called at most once per sheet (not once per pin).
  const origSheetNets = A.sheetNets;
  let sheetNetCalls = 0;
  A.sheetNets = (p, d, defs) => { sheetNetCalls++; return {nets: [{name: "VCC_MAIN"}], byPin: new Map()}; };
  try {
    const res = M.complete(project, sch, "U65", {limit: 15, host: null});
    assert.ok(res.some(r => r.label === "@U65"));
    assert.ok(res.some(r => r.label === "@U65.1"));
  } finally { A.sheetNets = origSheetNets; }
  assert.ok(sheetNetCalls <= 1, "complete() called sheetNets " + sheetNetCalls + " times (old called once per pin)");

  // Scaling + parity proof for links.fromProject / backlinkPage with 100 todo @mentions (both with and without WaffleMentions).
  const todoRows = Array.from({length: 50}, (_, k) => ({
    id: "tr-" + k,
    text: "Check @R" + ((k % 60) + 1) + " and @U" + (61 + (k % 50)) + " on @VCC_MAIN and @PowerSheet",
    done: false
  }));
  const todoItem = {
    id: A.id(), kind: "textframe", x: 0, y: 20, w: 60, h: 40, text: "Checklist",
    widget: {type: "todo", state: {rows: todoRows}, fallback: {type: "text", text: "Checklist"}}
  };
  sch.items.push(todoItem);

  const r1Item = sch.items.find(i => i.ref === "R1");
  const idx = L.fromProject(project);
  const r1Target = {projectId: project.id, objectId: r1Item.id};
  const vccTarget = {projectId: project.id, objectId: sigId};
  const sheetTarget = {projectId: project.id, objectId: sch.id};
  assert.equal(idx.backlinks(r1Target).length, 1, "todo @R1 backlink indexed");
  assert.equal(idx.backlinks(vccTarget).length, 1, "todo @VCC_MAIN backlink indexed");
  assert.ok(idx.backlinks(sheetTarget).some(e => e.field === "mention" && e.source.objectId === todoItem.id), "todo @PowerSheet mention backlink indexed");
  assert.deepEqual(L.backlinkPage(project, r1Target), idx.backlinkPage(r1Target), "backlinkPage parity with fromProject");

  // Freshness after mutation: renaming R1 -> R999 updates fresh fromProject/backlinkPage with zero stale cache.
  r1Item.ref = "R999";
  assert.equal(L.backlinkPage(project, r1Target).total, 0, "no stale mention cache after rename");
  r1Item.ref = "R1";

  // Scaling proof: backlinkPage / fromProject scans doc.items O(1) times instead of O(M) times across 200 mentions.
  let itemReads = 0;
  const origItems = sch.items;
  Object.defineProperty(sch, "items", {
    configurable: true,
    get() { itemReads++; return origItems; }
  });
  try {
    const idx2 = L.fromProject(project);
    assert.equal(idx2.backlinks(r1Target).length, 1);
  } finally {
    Object.defineProperty(sch, "items", {configurable: true, writable: true, value: origItems});
  }
  // Old code read sch.items ~200+ times (once per mention); indexed resolver reads it <= 6 times.
  assert.ok(itemReads <= 10, "links.fromProject read sch.items " + itemReads + " times for 200 todo mentions (old was >= 200)");

  // Fallback path (without WaffleMentions loaded): parity & scaling.
  const savedMentions = globalThis.WaffleMentions;
  globalThis.WaffleMentions = undefined;
  let fallbackItemReads = 0;
  Object.defineProperty(sch, "items", {
    configurable: true,
    get() { fallbackItemReads++; return origItems; }
  });
  try {
    const idxNoM = L.fromProject(project);
    assert.equal(idxNoM.backlinks(r1Target).length, 1, "fallback links index resolves @R1");
    assert.equal(idxNoM.backlinks(vccTarget).length, 1, "fallback links index resolves @VCC_MAIN");
    assert.ok(idxNoM.backlinks(sheetTarget).some(e => e.field === "mention" && e.source.objectId === todoItem.id), "fallback links index resolves @PowerSheet");
  } finally {
    globalThis.WaffleMentions = savedMentions;
    Object.defineProperty(sch, "items", {configurable: true, writable: true, value: origItems});
  }
  assert.ok(fallbackItemReads <= 10, "fallback links.fromProject read sch.items " + fallbackItemReads + " times (old was >= 200)");

  // sheet-widgets.js todoRows scaling: rendering a 50-row todo widget with 200 mentions scans sch.items O(1) times.
  let widgetItemReads = 0;
  Object.defineProperty(sch, "items", {
    configurable: true,
    get() { widgetItemReads++; return origItems; }
  });
  try {
    const v = W.view(project, sch, todoItem, {});
    assert.equal(v.rows.length, 50);
    assert.ok(v.rows[0].cells[0].spans.some(sp => sp.target?.ref === "R1"), "todo widget resolves @R1 span");
  } finally {
    Object.defineProperty(sch, "items", {configurable: true, writable: true, value: origItems});
  }
  assert.ok(widgetItemReads <= 10, "todo widget view read sch.items " + widgetItemReads + " times for 200 mentions (old was >= 200)");

  // sheet-widgets.js budget scaling: without ctx.defs, project.library is indexed once (O(N + L), not O(N * L)).
  const budgetItem = {
    id: A.id(), kind: "textframe", x: 0, y: 70, w: 60, h: 30, text: "Power budget",
    widget: {type: "power-budget", state: {sources: []}, fallback: {type: "text", text: "Power budget"}}
  };
  let libElementReads = 0;
  const origLib = project.library;
  project.library = new Proxy(origLib, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) libElementReads++;
      return Reflect.get(target, prop, receiver);
    }
  });
  try {
    const bv = W.view(project, sch, budgetItem, {});
    assert.ok(bv.rows.some(r => r.cells[0]?.text === "3V3"), "budget summarizes 3V3 rail");
  } finally {
    project.library = origLib;
  }
  // Old code did project.library.find() for each of 120 parts (~5,000+ reads); Map reads library once (<= origLib.length).
  assert.ok(libElementReads <= origLib.length, "budget library reads=" + libElementReads + " must be <= L=" + origLib.length);
}

console.log("PASS algo-T20_notebook_tables_tools: Round 2 signals-panel, mentions, links, and sheet-widgets parity & scaling");
