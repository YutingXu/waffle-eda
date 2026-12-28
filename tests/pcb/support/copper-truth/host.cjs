"use strict";
// Drives a board through the ways in that people and agents use: the project file, the undo store,
// the MCP operations (mcp/headless.js) and scripts. Nothing here judges a result.
const path = require("node:path"), root = path.resolve(__dirname, "../../../..");
const {appFile} = require("../../../support/app-source-paths.cjs");

// The undo store goes in first: mcp/headless.js brings a journal of its own when none is loaded.
for (const name of ["model", "edit-summary", "undo-store"]) require(appFile(name + ".js"));
require("../../../e2e/modules.cjs").load(root);
// What the edit commands, scripts and the checks beside DRC load on top (mcp/board_runner.py names the same files).
for (const name of ["component-match", "eco", "pcb-edit", "sch-author", "paste-plan", "edit-selection", "channels", "router", "teardrops",
  "pour-manager", "auto-wire", "sch-harness", "sch-place", "proposal", "commit", "headless-keeper", "atrium-api", "scripting", "dfm", "waivers", "diff", "drc-fixes",
  "thermal", "legacy-command-contract", "commands-headless"]) require(appFile(name + ".js"));
require(path.join(root, "mcp/svg-canvas.js"));
const Native = require("../../../support/native-cad.cjs");
const G = globalThis, A = G.Waffle, U = G.WaffleUndoStore, J = G.WaffleJournal;

const boardOf = p => p.documents.find(d => d.kind === "pcb");
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

// Keeps the stored copper a test accepts. A board that keeps none has no stamp either.
function keepCopper(doc, test) {
  if (!doc.pcbDrawing?.pours) return;
  doc.pcbDrawing.pours = doc.pcbDrawing.pours.filter(test);
  if (!doc.pcbDrawing.pours.length) { delete doc.pcbDrawing.pours; delete doc.sourcePourSignature; }
}
// Stored copper a test accepts becomes copper without a pour, as an import that keeps no polygon leaves it.
function orphan(doc, test, net = null) {
  doc.pcbDrawing.pours = doc.pcbDrawing.pours.map(r => { if (!test(r)) return r; const {polygon, links, ...o} = r; return {...o, net: net ?? o.net}; });
}

// The project as its files say it, read again. rewrite(record) may change a stored record on the way, as another
// program that writes the format could.
function reopen(project, rewrite = null) { return Native.nativeRoundTrip(project, undefined, undefined, rewrite); }

// MCP operations on a private copy of the project, as mcp/automation.py runs them: [{result, body}, ...] and the project after.
function session(project, operations) {
  const call = (op, args, body) => {
    const text = G.WaffleHeadless(JSON.stringify({op, args}), body), cut = text.indexOf("\n");
    return cut < 0 ? {result: JSON.parse(text)} : {result: JSON.parse(text.slice(0, cut)), body: text.slice(cut + 1)};
  };
  call("load", {digest: "x"}, JSON.stringify(project));
  try {
    const answers = operations.map(([op, args = {}]) => call(op, args)), after = call("export", {});
    return {answers, project: after.result.working ? attach(JSON.parse(after.body)) : project};
  } finally { call("release", {}); }
}
function mcp(project, op, args) { const s = session(project, [[op, args]]); return {...s.answers[0], project: s.project}; }
const attach = p => { G.WaffleSignals?.attach(p); return p; };

async function script(project, code, args) {
  let text = G.WaffleHeadlessScript(JSON.stringify({code, args, timeoutMs: 10000}), JSON.stringify(project));
  for (let n = 0; /^\{"pending":/.test(text) && n < 1000; n++) {
    await new Promise(resolve => setImmediate(resolve));
    text = G.WaffleHeadlessScriptTake(JSON.parse(text).pending);
  }
  const cut = text.indexOf("\n"), head = JSON.parse(cut < 0 ? text : text.slice(0, cut));
  if (head.error) throw Error("script: " + head.error);
  return cut < 0 ? project : attach(JSON.parse(text.slice(cut + 1)));
}

// The editor's own history of one project: edit(), undo() and redo() as the editor's commands call them.
function editor(project) {
  const past = [], future = [];
  U.reset(); J.touch(project); J.sync(project);
  return {
    edit(change) { const mark = U.mark(project), touched = change(); J.touch(project, touched || undefined); U.checkpoint(past, future, mark); },
    undo() { U.jump(past, future, U.mark(project), -1); },
    redo() { U.jump(past, future, U.mark(project), 1); },
  };
}

module.exports = {root, boardOf, defsOf, keepCopper, orphan, reopen, session, mcp, script, editor};
