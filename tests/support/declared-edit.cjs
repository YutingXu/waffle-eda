"use strict";
// declared(project, run, {hint, label}) for the Node and JavaScriptCore suites: runs one edit the way the
// editor records it and checks its declaration (app/kernel/transactions/undo-store.js must be loaded).
//   run(touched) changes the project and adds what it changed to `touched` (the undo journal's hints;
//   `hint` gives the ones known beforehand).
// The edit is one undo step recorded from that list with the journal's strict verification on: the full
// comparison after the declared record must find nothing more. Undo and redo then restore the bytes.
// Returns what run returned. The store is reset before and after, so each call stands alone.
const assert = require("node:assert/strict");
function declared(project, run, {hint = [], label = "edit"} = {}) {
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, keep = globalThis.ATRIUM_UNDO_VERIFY, history = [], future = [], json = () => JSON.stringify(project);
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  try {
    U.reset(); U.mark(project, {}); U.prime();
    const before = json(), state = U.mark(project, {}), touched = [...hint];
    const out = run(touched);
    assert.ok(touched.length, label + ": says what it changed");
    U.checkpoint(history, future, state, label); J.record(project, touched);
    const after = json(), stats = J.stats();
    assert.notEqual(after, before, label + ": changed the project");
    assert.ok(stats.scoped >= 1 && stats.full === 0 && stats.missed === 0, label + ": was recorded from its declaration");
    assert.ok(U.jump(history, future, U.mark(project, {}), -1), label + ": undo"); assert.equal(json(), before, label + ": undo restores the project");
    assert.ok(U.jump(history, future, U.mark(project, {}), 1), label + ": redo"); assert.equal(json(), after, label + ": redo restores the edit");
    return out;
  } finally { globalThis.ATRIUM_UNDO_VERIFY = keep; U.reset(); }
}
module.exports = {declared};
