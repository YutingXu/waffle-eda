"use strict";
const {ok, eq, deq, throws, json, load} = require("../support/history-test.cjs");
load("theme", "command-broker", "uuid-v7", "model", "proposal", "undo-store", "sch-objects", "history-panel",
  "history-edits", "visual-history", "nav-common", "history-session", "selection-clipboard", "paste-plan", "edit-selection", "clip-history", "butter-visualHistory");
const descriptor = require("../../app/shell/commands-keymap/descriptors/visual-history.json"), p = Waffle.project("Session test"), doc = p.documents[0], id = Waffle.id();
doc.items.push({kind: "label", id, x: 0, y: 0, text: "Filter reference", size: 2.5});
const input = json(p), scope = {}, byId = new Map(descriptor.commands.map(c => [c.id, c]));
const call = (name, args = {}, mode) => WaffleButter.invoke(descriptor.feature, byId.get(name), args, {source: "mcp", scope, project: p, mode, allowWrite: true}, r => r.result);
const write = (n, a) => call(n, a, "write"), read = (n, a) => call(n, a, "read"), add = (label, ops) => write("record-edit", {label, ops});
const edit = (path, before, after, label) => add(label, [{op: "set", target: "item", document: doc.id, id, path: [path], before, after}]);
const peek = step => read("session-preview", {documentId: doc.id, ...step && {step}}), coords = step => peek(step).document.items.map(i => [i.x, i.y]);
deq(call("session-open"), {requiresWrite: true}); throws(() => read("session-list"), /Open an MCP history session/); write("session-open");
deq([edit("x", 0, 1, "Move 1").applied, edit("x", 1, 2, "Move 2").applied], [1, 1]); throws(() => edit("x", 1, 10, "Reject stale edit"), /has changed/);
eq(peek().document.items[0].x, 2); write("undo"); eq(peek().document.items[0].x, 1); write("redo"); eq(peek().document.items[0].x, 2); write("undo");
deq(call("record-edit", {label: "Plan", ops: [{target: "item", op: "set"}]}), {requiresWrite: true}); edit("y", 0, 3, "Move 3");
const timeline = read("session-list", {limit: 2}), alternate = timeline.branches[0].tip, preview = peek(alternate);
deq([timeline.total, timeline.nextOffset, timeline.branches.length, preview.document.items.map(i => [i.x, i.y]), coords(), read("session-compare", {step: alternate}).total],
  [3, 2, 1, [[2, 0]], [[1, 3]], 2]);
const scene = read("session-thumbnail", {step: alternate, documentId: doc.id}).scene; ok(scene.bounds.every(Number.isFinite) && scene.before[0].x === 1 && scene.after[0].x === 2);
deq([write("session-fork", {receipt: preview.receipt}), peek().document.items[0].x, read("session-list").branches.length], [{applied: 2, preserved: 0, fork: true}, 2, 2]);
write("undo"); deq(coords(), [[1, 3]]); const restore = peek(timeline.items[0].id); deq([write("session-restore", {receipt: restore.receipt}).applied, coords()], [2, [[0, 0]]]);
throws(() => write("session-restore", {receipt: restore.receipt}), /fresh history preview/); write("undo"); deq(coords(), [[1, 3]]);
const copied = write("clipboard-copy", {documentId: doc.id, itemIds: [id]}), text = write("clipboard-text", {text: "V = I × R", kind: "schematic", math: true});
deq([read("clipboard-preview", {entry: copied.id}).items[0].text, read("clipboard-list", {query: "fiLter ref"}).items[0].id, read("clipboard-list", {query: "math"}).items[0].id],
  ["Filter reference", copied.id, text.id]);
write("clipboard-pin", {entry: copied.id, on: true}); write("clipboard-rename", {entry: copied.id, name: "Snippét"});
deq([read("clipboard-list", {pinned: true, query: "snippE\u0301t"}).items[0].id,
  write("clipboard-paste", {entry: text.id, documentId: doc.id, x: 10, y: 20}).ids.length, peek().document.items.find(i => i.math).x], [copied.id, 1, 10]);
write("undo"); eq(peek().document.total, 1); write("clipboard-clear");
deq([read("clipboard-list").items.map(e => e.id), write("clipboard-remove", {entry: copied.id}), read("clipboard-list").total], [[copied.id], {removed: true}, 0]);
write("session-close"); throws(() => read("session-list"), /Open an MCP history session/); eq(json(p), input); write("session-open");
const divider = {id: "shared-resistor", name: "Resistor", symbol: {shapes: [], pins: []}};
const resistor = (rid, ref) => ({id: rid, kind: "part", ref, def: divider.id, x: 5, y: 0, value: "10k"});
add("Add R1", [{op: "add", target: "library", value: divider}, {op: "add", target: "item", document: doc.id, value: resistor("r1", "R1"), after_id: id}]);
const beforeRes = peek(read("session-list").items[0].id); add("Add R2", [{op: "add", target: "item", document: doc.id, value: resistor("r2", "R2"), after_id: "r1"}]);
deq([write("session-restore", {receipt: beforeRes.receipt}), peek().document.items.map(i => i.id), edit("x", 0, 2, "Checked").applied],
  [{applied: 1, preserved: 1, fork: false}, [id, "r2"], 1]);
write("undo", {steps: 2}); deq(peek().document.items.map(i => i.id), [id, "r1", "r2"]); write("session-close");
write("session-open"); const marker = {id: "marker-b", kind: "label", text: "B", x: 0, y: 0}; add("Add B", [{op: "add", target: "item", document: doc.id, value: marker, after_id: id}]);
const moveB = (b, a) => add("Move B", [{op: "set", target: "item", document: doc.id, id: marker.id, path: ["y"], before: b, after: a}]);
moveB(0, 5); edit("x", 0, 15, "Move A"); write("undo"); edit("x", 0, 8, "Branch");
const older = read("session-list").branches.at(-1).tip; write("undo", {steps: 2}); deq(coords(older), [[15, 0], [0, 5]]);
moveB(0, 100); edit("x", 0, 25, "Reuse"); const recovered = peek(older);
deq([recovered.document.items.map(i => [i.x, i.y]), write("session-restore", {receipt: recovered.receipt}), coords()],
  [[[15, 0], [0, 5]], {applied: 2, preserved: 0, fork: false}, [[15, 0], [0, 5]]]);
write("undo"); deq(coords(), [[25, 0], [0, 100]]); write("session-close"); eq(json(p), input);
require("../support/async-suite.cjs")(async () => {
  load("clipboard-media"); const project = Waffle.project("Clipboard targets"), active = project.documents[0], target = Waffle.sheet("schematic", "Another sheet");
  project.documents.push(target); const ref = {mediaType: "image/png", byteLength: 3, sha256: "a".repeat(64)}, bytes = new Uint8Array([2, 3, 5]);
  const image = {id: "test-image", name: "Image.png", kind: "image", asset: ref, x: 0, y: 0, w: 3, h: 2}; active.items.push(image);
  const transfers = [], staged = [], released = [], scopes = []; let readOnly = false, locked = false, lateLock = false;
  const session = {grant: "folder-grant", canEdit: did => did !== target.id || !readOnly,
    readAsset: async ({ownerId}) => { eq(ownerId, active.id); return {bytes}; }, stageAttachment: asset => staged.push(asset), releaseAsset: async asset => released.push(asset)};
  globalThis.WaffleHost = {notebookTransfer: async opts => {
    transfers.push(opts); deq([opts.grant, opts.ownerId], [session.grant, target.id]); return {assetRef: ref, assetToken: "verified-" + transfers.length, ownerId: opts.ownerId};
  }};
  globalThis.File ||= class File { constructor(_parts, _name, {type}) { this.type = type; } };
  globalThis.WaffleLabs = {butterEnabled: f => f === "visualHistory"}; globalThis.WaffleLazy = {need: async () => WaffleClipboardMedia, forContent: () => null};
  globalThis.WaffleCollabLock = {guard: did => did === target.id && locked};
  globalThis.WaffleNavHost = {project: () => project, undoSteps: () => ({history: [], future: []}), folderProject: () => session,
    doc: () => active, docById: k => project.documents.find(d => d.id === k), defs: () => new Map(),
    edit(fn, _l, _t, sc) { scopes.push(sc); if (sc?.documents.some(did => did === target.id && lateLock)) return false; fn(); return true; }};
  const edCall = (cid, args) => WaffleButter.invoke(descriptor.feature, byId.get(cid), args, {source: "editor", scope: project, project, mode: "write", allowWrite: true}, r => r.result);
  const c2 = await edCall("clipboard-copy", {documentId: active.id, itemIds: [image.id]}), paste = () => edCall("clipboard-paste", {entry: c2.id, documentId: target.id, x: 10, y: 20});
  readOnly = true; deq([await paste(), transfers.length], [{ids: []}, 0]); readOnly = false; locked = true; deq([await paste(), transfers.length], [{ids: []}, 0]);
  locked = false; lateLock = true; deq([await paste(), released.length, staged.length, target.items.length], [{ids: []}, 1, 0, 0]); lateLock = false; const res = await paste();
  deq([res.ids.length, transfers.length, staged.length, scopes.map(sc => sc.documents), active.items.length, target.items[0].x, target.items[0].y],
    [1, 2, 1, [[target.id], [target.id]], 1, 10, 20]);
  WaffleClipHistory.clear(true);

  // P0-25: foreign-Git git-preview / git-compare with omitted signal must not throw TypeError.
  const prevDoc = globalThis.document, prevURL = globalThis.URL, prevPool = globalThis.WaffleWorkerPool, prevHost = globalThis.WaffleHost, prevLazy = globalThis.WaffleLazy, prevSummary = globalThis.WaffleHistorySummary;
  try {
    globalThis.document = {currentScript: null, baseURI: "file:///app/", querySelector: () => null};
    if (typeof globalThis.URL !== "function") globalThis.URL = class URL { constructor(p, b) { this.href = String(b || "") + String(p); } };
    globalThis.WaffleHistorySummary = {unchanged: () => ({}), empty: () => ({documents: [], library: []}), key: (...a) => a.join(":")};
    load("project-history-data");
    const rev = "a".repeat(40), blob = "b".repeat(40);
    const snap = Waffle.project("Foreign snap");
    globalThis.WaffleWorkerPool = {
      script: () => {
        const w = {onmessage: null, onerror: null, terminate() {}, postMessage() { queueMicrotask(() => w.onmessage?.({data: {result: snap}})); }};
        return w;
      }
    };
    globalThis.WaffleHost = {
      historyPath: "/foreign/repo", projectGeneration: 1,
      async historyQuery(op) {
        if (op === "projectBlobs") return {blobs: {[rev]: blob}};
        if (op === "sourceRevision") return {blob, files: []};
        throw Error("Unexpected op: " + op);
      }
    };
    globalThis.WaffleLazy = {need: async () => undefined, forContent: () => null};
    const edRead = (cid, args) => WaffleButter.invoke(descriptor.feature, byId.get(cid), args, {source: "editor", scope: project, project, mode: "read", allowWrite: false}, r => r.result);
    const previewRes = await edRead("git-preview", {revision: rev});
    eq(previewRes.exists, true);
    const compareRes = await edRead("git-compare", {revision: rev});
    eq(compareRes.beforeExists, true);
  } finally {
    globalThis.document = prevDoc; globalThis.URL = prevURL; globalThis.WaffleWorkerPool = prevPool; globalThis.WaffleHost = prevHost;
    globalThis.WaffleLazy = prevLazy; globalThis.WaffleHistorySummary = prevSummary;
  }
  console.log("PASS butter visual history & cross-document clipboard");
});
