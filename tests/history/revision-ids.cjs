"use strict";
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), {createHash} = require("node:crypto");
const {ok, deq, throws, appFile} = require("../support/history-test.cjs"), worker = appFile("diff-worker.js"); globalThis.self = globalThis;
globalThis.importScripts = (...names) => { for (const name of names) { const f = path.resolve(path.dirname(worker), name); vm.runInThisContext(fs.readFileSync(f, "utf8"), {filename: f}); } };
importScripts("diff-worker.js");
const board = x => {
  const text = '(kicad_pcb (version 20240108) (generator pcbnew) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) ' +
    '(net 1 "TEST") (segment (start ' + x + ' 0) (end 8 8) (width 0.25) (layer "F.Cu") (net 1)))';
  return {blob: createHash("sha256").update(text).digest("hex"), files: [{name: "Board.kicad_pcb", data: Buffer.from(text).toString("base64")}]};
};
const read = snap => { let res; self.postMessage = v => { if (v.error) throw Error(v.error); res = v.result; }; self.onmessage({data: {history: true, project: snap}}); return res; };
const first = read(board(0)), second = read(board(1)); read(board(2)); const again = read(board(0));
ok(first !== again && first.documents[0].items.length === 1 && first.documents[0].items[0].id !== second.documents[0].items[0].id); deq(first, again);
throws(() => Waffle.withRevisionIds(board(0).blob, () => { throw Error("read failed"); }), /read failed/); ok(!Waffle.id().startsWith("history-")); console.log("PASS revision ids");
