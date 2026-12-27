"use strict";
// WaffleFixedJournal(members): the journal of a host that edits nothing in place (a worker's mirror of a design, an export, a
// headless command). It answers what `members` answers and has nothing else, so a reader can see what it may ask. It stands
// as WaffleJournal there, unless the journals of open projects do (journal.js; one process may hold both). Such a host
// loads this file and not journal.js, which makes the journal that stands before a project is open with it.
globalThis.WaffleFixedJournal = (() => {
  // What a journal answers. (A name that is not here cannot be given, and journal.js does not load with one that is not.)
  const NAMES = new Set(["stats", "touch", "record", "recordLater", "settleLater", "sync", "wrote", "dragging", "unrecorded", "duringEdit",
    "root", "outer", "find", "hash", "boardHash", "elementText", "isCleanFolder", "reconciledVersion", "recordedVersion", "settledVersion",
    "changed", "recordedChanges", "recordedSides", "recordedItems", "documentItems", "placedItems", "declaredItems", "itemEdits",
    "onlyRecordedItemUpdates", "orderedItemChanges", "placeOf", "partsOf", "trackOverview", "lockedChanges", "peerPatch", "tableCellEdit", "tableItemSnapshot",
    "documentVersions", "projectDocumentVersions", "documentKeyVersions", "verifiedDocumentVersion", "verifiedDocumentVersions", "sheetEntry",
    "hierarchyVersion", "definitionVersion", "definitionsChanged", "familyVersion", "libraryVersion", "libraryChanges",
    "documentIndex", "itemPositions"]);   // (these two: where a mirror has a document and its objects)
  return members => {
    for (const k of Object.keys(members)) if (!NAMES.has(k)) throw Error("A journal has no " + k);
    const journal = Object.freeze({...members});
    if (!globalThis.WaffleJournal?.use) globalThis.WaffleJournal = journal;
    return journal;
  };
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleFixedJournal;
