"use strict";
// Source history grants (native/bridge.js) and WaffleSourceHistory file ownership across dialog handoff.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), {eq, deq, rejects, load} = require("../support/history-test.cjs"); load("source-history");
async function checkNativeSourceGrant() {
  const calls = [], window = {webkit: {messageHandlers: {atriumHost: {postMessage: text => calls.push(JSON.parse(text))}}}}; window.top = window;
  class File { constructor(_parts, name) { this.name = name; } }
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../native/bridge.js"), "utf8"), vm.createContext({window, File, Uint8Array, atob: () => ""}));
  const host = window.WaffleHost, reply = (result, packet = calls.at(-1)) => window.__waffleReceive(packet.id, result);
  const revision = "1".repeat(40), sourceOnly = [["sourceLog", {limit: 2}], ["sourceRevision", {revision}]], denied = /Open an Altium or KiCad design/;
  const native = host.open(); reply([{name: "board.waffle", folderProject: {grant: "folder-grant", manifest: "board.waffle", name: "Board"}}]);
  const [{folderProject}] = await native; eq(host.folderGitGrant, null);
  const adopt = host.folderAdopt({grant: folderProject.grant}); eq(calls.at(-1).action, "folderAdopt"); reply(true); await adopt; eq(host.folderGitGrant, "folder-grant");
  const status = host.gitQuery("status"); eq(calls.at(-1).token, "folder-grant"); reply({head: revision}); eq((await status).head, revision);
  const initial = calls.length;
  for (const [op, args] of sourceOnly) { await rejects(host.gitQuery(op, args), /does not run/); await rejects(host.historyQuery(op, args), denied); }
  eq(calls.length, initial);
  const several = host.pickFile([".emn", ".emp"], {multiple: true}); deq([calls.at(-1).multiple, calls.at(-1).extensions], [true, [".emn", ".emp"]]);
  reply([{name: "b.emn", data: ""}, {name: "b.emp", data: ""}]); deq((await several).map(f => f.name), ["b.emn", "b.emp"]);
  const pick = host.pickFile([".schdoc"]); eq("multiple" in calls.at(-1), false); reply([{name: "Sheet.SchDoc", data: "", sourceToken: "altium-copy"}]);
  host.acceptHistorySource([await pick]); deq([host.historyPath, host.folderGitGrant], [null, null]);
  const afterPick = calls.length; await rejects(host.historyQuery("sourceLog", {limit: 2}), denied); eq(calls.length, afterPick);
  const opened = host.open(); reply([{name: "board.kicad_pcb", data: "", historyToken: "source-grant"}]);
  const [source] = await opened, beforeAccept = calls.length; await rejects(host.historyQuery("sourceLog", {limit: 2}), denied); eq(calls.length, beforeAccept);
  host.acceptHistorySource([source]); deq([calls.at(-1), host.historyPath, host.folderGitGrant], [{action: "acceptHistorySource", token: "source-grant"}, "board.kicad_pcb", null]);
  const accepted = calls.length;
  for (const op of ["fileLog", "read", "folderRevisions", "mergeDriverPlan", "installMergeDriver"]) {
    await rejects(host.historyQuery(op, {}), denied); await rejects(host.gitQuery(op, {}), /Save or open a Waffle project/);
  }
  eq(host.canConvertSibling(source), false); await rejects(host.exportBinaryCopy("copy.SchDoc", new Uint8Array(), source), /Select the original Altium document/); eq(calls.length, accepted);
  for (const [op, args] of [...sourceOnly, ["projectLog", {limit: 2}], ["projectBlobs", {revisions: [revision]}]]) {
    const res = host.historyQuery(op, args), pkt = calls.at(-1); deq([pkt.action, pkt.token, pkt.op, pkt.args], ["gitQuery", "source-grant", op, args]);
    reply({ok: true}); eq((await res).ok, true);
  }
  const pending = host.historyQuery("sourceRevision", {revision}), prev = calls.at(-1), next = host.open();
  reply([{name: "board.kicad_pcb", data: "", historyToken: "next-source"}]); host.acceptHistorySource(await next); reply({ok: true}, prev);
  await rejects(pending, /active project changed/); host.clearProjectPath(); const cleared = calls.length; await rejects(host.historyQuery("sourceLog", {}), denied); eq(calls.length, cleared);
}
require("../support/async-suite.cjs")(async () => {
  await checkNativeSourceGrant();
  globalThis.WaffleHost = {historyPath: "review.PrjPcb", projectGeneration: 1}; const snapshot = {project: {documents: []}, blob: "abc", unavailableLibraries: 2}; let signal;
  globalThis.WaffleGit = {specLabel: () => "Test revision"};
  globalThis.WaffleProjectHistoryData = {source: () => ({async project(_r, owner) { signal = owner; return snapshot; }, close() {}})};
  const source = WaffleSourceHistory.open(), side = await source.side({type: "commit", rev: "old"});
  eq(side.project, snapshot.project); deq([side.unavailableLibraries, side.blob, source.bound()], [2, "abc", true]);
  source.close(); deq([signal.aborted, source.bound()], [true, true]); WaffleHost.projectGeneration++; eq(source.bound(), false);
  console.log("PASS native source grants and file ownership");
});
