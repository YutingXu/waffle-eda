"use strict";
// Design queries on the page, where the board is the editor's own: a drag moves the objects themselves, and Escape puts
// them back without a word to the journal. What a "near" query read while an object was held does not outlive the next
// edit: it then answers as a page that has only ever seen the board as it is.
// Node: node tests/query/query-page-previews.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const mod of ["uuid-v7", "model", "parts", "pcb-text", "altium-rules", "component-classes", "stackup", "board-shape", "net-intent", "signals",
  "rules", "project-rules", "dfa", "length-tuning", "sch-objects", "hierarchy", "multichannel", "design-query", "undo-store", "butter-query-service",
  "viastack"]) require(appFile(mod + ".js"));
const {WaffleQueryService: Q, WaffleUndoStore: U, WaffleJournal: J} = globalThis, copy = value => JSON.parse(JSON.stringify(value));

const pads = (pitch, layer = "Top") => [1, 2, 3, 4].map(n => ({id: "p" + n, number: String(n), x: (n - 2.5) * pitch, y: n % 2 ? 1 : -1, w: .5, h: .6, shape: "rect", layer}));
const definition = (id, pitch, layer, courtyard) => ({id, name: id, symbol: {pins: []}, footprint: {name: id, pads: pads(pitch, layer), ...(courtyard && {courtyard})}});
function design(rows = 60) {
  const items = Array.from({length: rows}, (_, i) => {
    const at = {id: "i" + i, x: i % 10 * 3, y: Math.floor(i / 10) * 3}, net = "N" + i % 5, {id, x, y} = at;
    if (i % 5 === 0) return {...at, kind: "part", ref: "U" + i, value: "", def: i % 2 ? "a" : "b", angle: 0, layer: "Top", pinNets: {1: net}};
    if (i % 5 === 1) return {...at, kind: "via", diameter: .5, drill: .2, layer: "Multi", net, stackMode: "full", padStack: {Top: {diameter: .5}, "Inner 1": {diameter: 2.4}, Bottom: {diameter: .5}}};
    if (i % 5 === 2) return {...at, kind: "pad", number: "1", w: 1, h: 1, shape: "rect", layer: "Top", net};
    if (i % 5 === 3) return {id, kind: "polygon", layer: "Bottom", net, width: .1, points: [[x, y], [x + 1.5, y], [x + 1.5, y + 1], [x, y + 1]]};
    return {id, kind: "track", layer: "Top", width: .2, net, points: [[x, y], [x + 1.5, y], [x + 1.8, y + .5]]};
  });
  return {id: "p", name: "P", library: [definition("a", 1, "Top", [-2.5, -2, 2.5, 2]), definition("b", 1.2), definition("c", .7, "Inner 3")],
    documents: [{id: "b", kind: "pcb", name: "B", outline: [[-5, -5], [60, -5], [60, 60], [-5, 60]], pcbDrawing: {pours: []}, items}]};
}
let revision = 0;
function open(project) { U.reset(project); U.mark(project); revision++; return project.documents[0]; }
function edit(project, doc, items, change, hint = {doc, items}) {
  const before = U.mark(project);
  change();
  U.checkpoint([], [], before); J.record(project, hint);
  revision++;
}
async function ask(project, query, more) {
  const {snapshotId, visited, cursor, ...said} = await Q.search(query, {project, documentId: "b", enabled: true, store: J, revision, limit: 200,
    budget: {remaining: 1e9, deadline: Infinity}, yieldTask: () => Promise.resolve(), ...more});
  return said;
}
const afresh = (project, query) => ask(copy(project), query, {store: {}});
const shift = (item, dx, dy) => { if (item.points) item.points = item.points.map(([x, y]) => [x + dx, y + dy]); else { item.x += dx; item.y += dy; } };

// What changes a board's objects before the journal hears of it. (A drag of a part's text moves nothing a distance is
// measured to. A route, a pasted copy, a handle of a drawing, a meander and the check ahead of a drop are plans beside
// the board, and every other edit starts and ends, or is refused, within one task: no query can run in between.)
const previews = {
  "a drag": held => shift(held, -14, 0),
  "a drag that turns what it holds": held => { held.angle = 90; shift(held, -14, 0); },
  "a drag that flips what it holds": held => { held.layer = "Bottom"; held.mirror = true; held.def = "a"; shift(held, -14, 0); },
};
const ways = {
  "Escape": (state, project, hint) => U.rollback(state, hint),
  "a refused drop": state => U.reject(state),
  "a drop where it began": (state, project, hint) => assert.ok(U.unchanged(state, project, hint)),
};
const about = ["object", "part", "pad", "via"].flatMap(kind => [kind + " near U20 within 1 mm", kind + " where not near U20 within 4 mm"]);

async function putBack() {
  for (const [name, preview] of Object.entries(previews)) for (const [way, back] of Object.entries(ways)) {
    const project = design(), doc = open(project), held = doc.items.find(item => item.id === "i25"), last = doc.items.at(-1);
    const was = copy(held), during = [];
    const state = U.mark(project);
    preview(held);
    for (const query of about) during.push(await ask(project, query));
    for (const key of Object.keys(held)) delete held[key];
    Object.assign(held, was);
    back(state, project, {doc, items: [held]});
    edit(project, doc, [last], () => shift(last, .1, 0));
    const after = [];
    for (const query of about) { after.push(await ask(project, query)); assert.deepEqual(after.at(-1), await afresh(project, query), name + ", " + way + ": " + query); }
    assert.notDeepEqual(during, after, name + " is seen while it lasts");
  }
  // What an edit does not declare the journal does not know, nor does anything that says whether a drag is on.
  const project = design(), doc = open(project), [quiet, said] = [doc.items[25], doc.items.at(-1)], [query] = about;
  await ask(project, query);
  const verify = globalThis.ATRIUM_UNDO_VERIFY;
  globalThis.ATRIUM_UNDO_VERIFY = false; // It leaves a change unnamed on purpose, which a strict run (scripts/test-undo-verified.py) throws.
  edit(project, doc, [said], () => { shift(quiet, -14, 0); shift(said, .1, 0); });
  assert.deepEqual(await ask(project, query), await afresh(project, query), "an object changed without being declared");
  U.reset(); globalThis.ATRIUM_UNDO_VERIFY = verify;
}

// A drag starts while the index is being built, at any point of it, and is put back.
async function startedDuringBuild() {
  const {performance} = globalThis, query = 'via near "v700" within 4 mm';
  let builds = 0;
  for (let at = 1, turns = 1; at <= turns; at += 3) {
    const project = design(0), doc = project.documents[0];
    doc.items = Array.from({length: 1500}, (_, i) => ({id: "v" + i, kind: "via", x: i % 50 * 3, y: Math.floor(i / 50) * 3, diameter: .5, drill: .2, layer: "Multi", net: "N" + i % 4}));
    open(project);
    const held = doc.items[1450], was = copy(held);
    let state, clock = 0;
    turns = 0;
    // Each reading of the clock takes 5 ms: the build gives way at every chance it has.
    globalThis.performance = {now: () => clock += 5};
    try {
      await ask(project, query, {yieldTask: async () => {
        if (++turns !== at) return;
        state = U.mark(project); held.x = doc.items[700].x + 1; held.y = doc.items[700].y + 1;
      }});
    } finally { globalThis.performance = performance; }
    if (!state) break;
    builds++;
    Object.assign(held, was);
    U.unchanged(state, project, {doc, items: [held]});
    for (const item of doc.items.slice(0, 3)) edit(project, doc, [item], () => shift(item, .1, 0));
    assert.deepEqual(await ask(project, query), await afresh(project, query), "a drag that began at yield " + at);
  }
  assert.ok(builds > 5, "the build gives way often enough: " + builds);
}

// Runs of edits, undo and drags put back, each state asked several questions.
async function anyOrder() {
  let asked = 0, found = 0, drags = 0;
  for (let seed = 1; seed <= 6; seed++) {
    let state = seed * 7919;
    const random = n => (state = state * 48271 % 2147483647) % n, pick = list => list[random(list.length)];
    const project = design(), doc = open(project), history = [], future = [];
    let added = 0;
    const some = () => [...new Set(Array.from({length: 1 + random(4)}, () => pick(doc.items)))];
    const step = () => (random(9) - 4) / 2;
    const each = fn => () => { const items = some(); items.forEach(fn); return {doc, items}; };
    const kinds = [each(item => shift(item, step(), step())), each(item => { item.layer = pick(["Top", "Bottom", "Inner 1", "Inner 2"]); }),
      each(item => { if (item.kind === "part") item.def = pick(["a", "b", "c"]); }), each(item => { item.angle = (item.angle || 0) + 90; }),
      each(item => { if (item.kind === "via") item.toLayer = pick(["Bottom", "Inner 1", "Inner 3"]); }),
      () => { const items = [pick(doc.items)]; doc.items.splice(doc.items.indexOf(items[0]), 1); return {doc, items}; },
      () => { const items = [{...copy(pick(doc.items)), id: "new" + ++added}]; shift(items[0], step(), step()); doc.items.push(...items); return {doc, items}; },
      () => { const def = pick(project.library); def.footprint.courtyard = [-1 - random(4), -2, 1 + random(4), 2]; return {library: [def]}; },
      () => { if (doc.stackup) delete doc.stackup; else doc.stackup = copy(WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"])); return {doc, fields: ["stackup"]}; }];
    for (let turn = 0; turn < 40; turn++) {
      if (turn && random(8) === 0 && history.length) U.jump(history, future, U.mark(project), -1);
      else if (turn) { const before = U.mark(project), hint = pick(kinds)(); U.checkpoint(history, future, before); J.record(project, hint); }
      revision++;
      const part = pick(doc.items.filter(item => item.kind === "part"))?.ref;
      const question = () => pick(["object", "via", "pad", "part", "polygon", "track"]) + pick([" near ", " where not near ", " near origin of "]) + part + " within " + pick([.3, 1, 3]) + " mm";
      if (!part) break;
      if (random(3) === 0) {
        const items = some(), was = copy(items), before = U.mark(project), hint = {doc, items};
        for (const item of items) shift(item, step() * 6, step() * 6);
        for (let k = 0; k < 3; k++) await ask(project, question());
        items.forEach((item, k) => Object.assign(item, was[k]));
        if (random(2)) U.rollback(before, hint); else U.unchanged(before, project, hint);
        drags++; revision++;
      }
      for (let k = 0; k < 3; k++) {
        const query = question(), own = await afresh(project, query);
        assert.deepEqual(await ask(project, query), own, "seed " + seed + ", turn " + turn + ": " + query);
        asked++; if (own.count) found++;
      }
    }
  }
  assert.ok(found > asked / 4 && drags > 30, asked + " asked, " + found + " with rows, " + drags + " drags");
  return asked;
}

require("../support/async-suite.cjs")(async () => {
  await putBack();
  await startedDuringBuild();
  const asked = await anyOrder();
  U.reset();
  console.log("PASS " + Object.keys(previews).length + " previews put back three ways, a drag begun during the index build, and " + asked + " answers across edits and drags");
});
