"use strict";

const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "undo-store", "pcb-appearance", "stackup", "board-shape", "pcb-pours", "rules"])
  require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");

const U = WaffleUndoStore, J = WaffleJournal, G = WaffleResolvedGeometry;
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
function edit(change, items = [], fields) {
  const before = cursor();
  change();
  U.checkpoint(history, future, before);
  // As the editor declares it: an edit that names no item changed the board's settings.
  J.record(project, {doc:board, items, fields: fields ?? (items.length ? undefined : true)});
  return read();
}
function step(direction) {
  U.jump(history, future, cursor(), direction);
  J.touch(project, null, true);
  return read();
}

board.outline = [[0,0], [12,0], [12,12], [0,12]];
const left = track("first", 2), right = track("second", 3), tail = track("tail", 6), middle = track("middle", 4);
board.items.push(left, right);
U.reset(); J.touch(project); J.sync(project);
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

  // A tuning commit reshapes its track and stores a meander record. The first one also creates
  // the board's length-tuning store. Neither is a board-wide change: the other owners keep
  // their resolved geometry, through Undo and Redo as well.
  const versions = () => J.documentVersions(board, project, true), second = revised.owner(key(right.id));
  const meander = (id, trackId) => ({id, kind:"single", net:"SIGNAL", layer:"Top", source:{trackId}});
  const straight = left.points, tunedPoints = [[2,2], [3,2], [3,2.6], [4,2.6], [4,2], [6,2]];
  let since = revised.revision, at = versions();
  const tuned = edit(() => {
    left.points = tunedPoints;
    board.lengthTuning = {version:1, groups:[], targets:{}, meanders:[meander("m1", left.id)]};
  }, [left]);
  assert.deepEqual(tuned.changes(since).owners, [key(left.id)], "the first meander changes its track alone");
  assert.equal(tuned.owner(key(right.id)), second);
  assert.equal(versions().outer - at.outer, versions().meanders - at.meanders, "creating the store counts as meander records");
  assert.ok(versions().outer > at.outer, "outer still counts meander records for its other readers");
  snapshotsAgree(tuned);
  since = tuned.revision; at = versions();
  const retuned = edit(() => {
    tail.points = [[2,6], [3,6], [3,6.6], [4,6.6], [4,6], [6,6]];
    board.lengthTuning.meanders = [...board.lengthTuning.meanders, meander("m2", tail.id)];
  }, [tail], ["lengthTuning"]);
  assert.deepEqual(retuned.changes(since).owners, [key(tail.id)], "a later meander changes its track alone");
  assert.equal(retuned.owner(key(right.id)), second);
  assert.equal(versions().outer - at.outer, versions().meanders - at.meanders);
  since = retuned.revision;
  const untuned = step(-2);
  assert.deepEqual(left.points, straight);
  assert.equal(board.lengthTuning, undefined);
  assert.deepEqual(untuned.changes(since).owners.map(owner => owner.id).sort(), [left.id, tail.id].sort(), "Undo restores the two tracks alone");
  assert.equal(untuned.owner(key(right.id)), second);
  since = untuned.revision;
  const again = step(2);
  assert.deepEqual(left.points, tunedPoints);
  assert.deepEqual(board.lengthTuning.meanders.map(m => m.id), ["m1", "m2"]);
  assert.equal(again.owner(key(right.id)), second);
  snapshotsAgree(again);
  // Targets and groups feed length rules. They stay ordinary board changes.
  at = versions();
  edit(() => { board.lengthTuning.targets = {"group:Bus": 12}; }, [], ["lengthTuning"]);
  assert.ok(versions().outer > at.outer);
  assert.equal(versions().meanders, at.meanders, "a target is not a meander record");
  at = versions();
  edit(() => { board.lengthTuning = {version:1, groups:[{name:"Bus", members:["SIGNAL"]}], targets:{}}; });
  assert.equal(versions().meanders, at.meanders, "replacing a store that holds groups is not a meander record");
  // Adding or removing meanders on a store that already holds groups counts as meander records alone.
  at = versions();
  edit(() => { board.lengthTuning.meanders = [meander("m3", left.id)]; });
  assert.equal(versions().outer - at.outer, versions().meanders - at.meanders, "adding meanders to a populated store counts as meander records");
  at = versions();
  edit(() => { delete board.lengthTuning.meanders; });
  assert.equal(versions().outer - at.outer, versions().meanders - at.meanders, "deleting meanders counts as meander records");
  // A meander-only edit (e.g. keepCopper) on a board with pours whose copper has not yet been read
  // must keep that lazy copper current rather than marking it superseded.
  edit(() => {
    board.items.push(WafflePolygonPour.make([[1,1], [11,1], [11,11], [1,11]], {id:"gnd", net:"GND", layer:"Bottom", removeDeadCopper:false}));
    WafflePolygonPour.apply(board, new Map(), {project});
    board.lengthTuning.meanders = [meander("m4", left.id)];
  });
  const afterUnlink = edit(() => { delete board.lengthTuning.meanders; });
  assert.ok(afterUnlink.owner(boardKey).features.some(f => f.key.role === "pour"),
    "a meander-only edit keeps unread pour copper current");
  snapshotsAgree(afterUnlink);
  // The imported-copper flag is read with the board's copper. Setting or clearing it (the first
  // Repour All of an imported board clears it) changes the board owner alone: every other owner
  // keeps its resolved geometry. outer still counts the record for its other readers.
  const kept = afterUnlink.owner(key(right.id));
  for (const [label, change] of [["setting", () => { board.pcbDrawing.sourceFill = true; }], ["clearing", () => { delete board.pcbDrawing.sourceFill; }]]) {
    since = read().revision; at = versions();
    const flagged = edit(change), delta = flagged.changes(since);
    assert.equal(versions().sourceFill - at.sourceFill, 1, label + " the imported-copper flag is counted apart");
    assert.equal(versions().outer - at.outer, 1, "outer still counts the record");
    assert.equal(versions().pours, at.pours);
    assert.equal(delta.kind, "incremental");
    assert.deepEqual(delta.owners, [boardKey], label + " the imported-copper flag changes the board owner alone");
    assert.equal(flagged.owner(key(right.id)), kept);
    snapshotsAgree(flagged);
  }
  assert.ok(read().owner(boardKey).features.some(f => f.key.role === "pour"), "the copper is current again once the flag is cleared");
  // Another pcbDrawing field stays an ordinary board change.
  since = read().revision; at = versions();
  const annotated = edit(() => { board.pcbDrawing.annotations = {note: 1}; });
  assert.equal(versions().sourceFill, at.sourceFill);
  assert.ok(annotated.changes(since).owners.length > 1, "an ordinary board field still changes every owner");
  // The board's copy of a poured region shares the region's compact copper. Resolving the board
  // again compares and copies the region without joining its copper into base64 text (tens of
  // megabytes on a large board, on every edit).
  {
    const P = WafflePCBPours, region = board.pcbDrawing.pours[0], own = Object.getOwnPropertyDescriptor(region, "data");
    assert.ok(P.copperOf(region) && own.get, "the pour engine holds this region's copper as runs");
    const text = region.data;
    let reads = 0;
    Object.defineProperty(region, "data", {...own, get() { reads++; return own.get.call(this); }});
    const poured = view => view.owner(boardKey).features.some(f => f.key.role === "pour");
    assert.ok(poured(edit(() => { board.pcbDrawing.annotations = {note: 2}; })));
    const again = edit(() => { board.pcbDrawing.annotations = {note: 3}; });
    assert.ok(poured(again));
    assert.equal(reads, 0, "a new revision of the board does not read a region's copper as text");
    Object.defineProperty(region, "data", own);
    assert.equal(region.data, text);
    // The copper drawn from the shared copy is the copper a snapshot decodes from the text.
    snapshotsAgree(again);
  }
  console.log("PASS authored geometry order, identity and preview overlays through append, insertion, tuning and history");
} finally {
  U.reset();
}
