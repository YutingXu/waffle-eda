"use strict";

const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "undo-store", "pcb-appearance", "stackup", "board-shape", "pcb-pours", "rules"])
  require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");

const U = WaffleUndoStore, G = WaffleResolvedGeometry;
const project = Waffle.project("Owner order", []), board = project.documents.find(d => d.kind === "pcb");
const track = (id, y) => ({id, kind:"track", net:"SIGNAL", width:.2, layer:"Top", points:[[2,y], [6,y]]});
const boardKey = {kind:"board", documentId:board.id, instancePath:[]};
const key = id => ({...boardKey, kind:"item", id});
const read = () => G.read({kind:"editor", project, root:board});
const ink = view => [...view.features()];
const order = view => ink(view).map(f => f.key.owner.id ?? f.key.owner.kind);
const snapshotsAgree = view => {
  const snapshot = G.read({kind:"snapshot", project, root:board, revision:view.revision});
  assert.deepEqual(ink(view), ink(snapshot));
  assert.deepEqual([...view.bores()], [...snapshot.bores()]);
};
const history = [], future = [], cursor = () => U.mark(project, {current:board.id});
function edit(change, items = []) {
  const before = cursor();
  change();
  U.checkpoint(history, future, before);
  U.record(project, {doc:board, items});
  return read();
}
function step(direction) {
  U.jump(history, future, cursor(), direction);
  U.touch(project, null, true);
  return read();
}

board.outline = [[0,0], [12,0], [12,12], [0,12]];
const left = track("first", 2), right = track("second", 3), tail = track("tail", 6), middle = track("middle", 4);
board.items.push(left, right);
U.reset(); U.touch(project); U.sync(project);
try {
  const initial = read(), revision = initial.revision, first = initial.owner(key(left.id)), profile = initial.owner(boardKey);
  assert.deepEqual(order(initial), ["first", "second", "board"]);
  const appended = edit(() => board.items.push(tail));
  assert.deepEqual(order(appended), ["first", "second", "tail", "board"]);
  assert.deepEqual(appended.changes(revision).owners, [key(tail.id)]);
  assert.equal(appended.owner(key(left.id)), first);
  assert.equal(appended.owner(boardKey), profile);
  assert.equal(appended.owner({...key(left.id), instancePath:["0,0"]}), undefined);
  assert.throws(() => initial.owner(boardKey), {code:"STALE_GEOMETRY"});
  snapshotsAgree(appended);

  const inserted = edit(() => board.items.splice(1, 0, middle));
  assert.deepEqual(order(inserted), ["first", "middle", "second", "tail", "board"]);
  assert.equal(inserted.owner(key(left.id)), first);
  snapshotsAgree(inserted);
  const undone = step(-1);
  assert.deepEqual(order(undone), ["first", "second", "tail", "board"]);
  assert.equal(undone.owner(key(middle.id)), undefined);
  const redone = step(1);
  assert.deepEqual(order(redone), ["first", "middle", "second", "tail", "board"]);
  assert.equal(redone.owner(key(left.id)), first);
  snapshotsAgree(redone);

  // Preview overlays find the replaced and unchanged owners without decoding serialized owner keys.
  const parse = JSON.parse;
  let parsed = 0, preview;
  const previewTrack = track("preview", 8);
  // Serialized owner keys are arrays; rowFor still clones each new authored item (an object).
  JSON.parse = (text, ...rest) => { if (typeof text === "string" && text.startsWith("[")) parsed++; return parse(text, ...rest); };
  try {
    preview = G.preview(redone, [
      {kind:"item", owner:key(middle.id), value:null},
      {kind:"item", owner:key(previewTrack.id), value:previewTrack}
    ]);
    assert.equal(preview.owner(key(left.id)), first);
    assert.equal(preview.owner(key(middle.id)), undefined);
  } finally { JSON.parse = parse; }
  assert.equal(parsed, 0, "preview lookups decode no owner keys");
  assert.deepEqual(preview.changes(redone.revision).owners.map(owner => owner.id), [middle.id, previewTrack.id]);
  assert.deepEqual(order(preview), ["first", "second", "tail", "board", "preview"]);
  assert.equal(preview.owner(key(previewTrack.id)).features[0].key.owner.id, previewTrack.id);
  assert.deepEqual(order(redone), ["first", "middle", "second", "tail", "board"]);

  const revised = edit(() => { right.width = .45; }, [right]);
  assert.throws(() => preview.owner(boardKey), {code:"STALE_GEOMETRY"});
  assert.equal(revised.owner(key(right.id)).features[0].ink.width, .45);
  assert.equal(revised.owner(key(left.id)), first);
  snapshotsAgree(revised);
  console.log("PASS authored geometry order, identity and preview overlays through append, insertion and history");
} finally {
  U.reset();
}
