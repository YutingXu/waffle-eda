"use strict";
// Editor revision review UI with LinkeDOM and simulated local IO from integration.cjs.
const {File} = require("node:buffer"), path = require("node:path"), {Worker} = require("node:worker_threads");
const {assert, ok, eq, neq, deq, match, doesNotMatch, appFile} = require("../support/history-test.cjs");
const {setup} = require("../integration/integration.cjs");
async function check(workers) {
  const {window, document, ruleFiles, folders, writes} = await setup(), pool = globalThis.WaffleWorkerPool;
  globalThis.WaffleWorkerPool = {...pool, script(name) {
    const local = String(name).split("/").pop(); if (local !== "diff-worker.js") return pool.script(name);
    const th = new Worker(require.resolve("../workers/import-worker.cjs"),
      {workerData: {folder: path.dirname(appFile(local)), source: "importScripts(" + JSON.stringify(local) + ")"}});
    const w = {postMessage: (...a) => th.postMessage(...a), terminate: () => th.terminate()};
    th.on("message", data => w.onmessage?.({data})); th.on("error", err => w.onerror?.(err)); workers.push(w); return w;
  }};
  const manifest = "Sensor.waffle", C = WaffleFormat2, M = WaffleFormat2Model;
  const nativeFiles = p => {
    const s = M.fromEditor(p, {manifestPath: manifest});
    return new Map([...s.files.map(r => [r.path, C.serialize(r.file)]), ...[...s.assets, ...s.models].map(r => [r.path, r.bytes])]);
  };
  const node = (sel, sc = document) => { const n = sc.querySelector(sel); ok(n, sel); return n; };
  const dialog = () => node('dialog[open][aria-label="Change table"]'), status = () => dialog().querySelector('[role="status"]')?.textContent || "";
  const button = (name, sc = dialog()) => { const n = [...sc.querySelectorAll("button")].find(b => b.textContent.trim() === name); ok(n, name); return n; };
  const list = () => node('[role="listbox"][aria-label="Changed objects"]', dialog()), details = () => node('[aria-label="Change details"]', dialog());
  const options = () => Array.from(dialog().querySelector('[role="listbox"][aria-label="Changed objects"]')?.querySelectorAll('[role="option"]') || []);
  const selected = () => node('[role="option"][aria-selected="true"]', list()), tick = () => new Promise(r => setTimeout(r, 6));
  const until = async (fn, lbl) => { for (const end = Date.now() + 4000; !fn(); await tick()) if (Date.now() > end) assert.fail(lbl + "; " + status()); };
  const openTable = async () => { node('[data-action="compare"]').click(); await until(() => document.querySelector('dialog[open][aria-label="Change table"]'), "open"); };
  const event = (el, name, props = {}) => { const e = new window.Event(name, {bubbles: true, cancelable: true}); Object.assign(e, props); el.dispatchEvent(e); };
  const control = (lbl, val, name = "change") => { const inp = node('[aria-label="' + lbl + '"]', dialog()); inp.value = val; event(inp, name); };
  const search = async (term, fn, lbl) => { control("Find revision changes", term, "input"); await until(fn, lbl); };
  const rowValues = lbl => {
    const tr = [...details().querySelectorAll("tr")].find(n => n.firstElementChild?.textContent.trim() === lbl); ok(tr, lbl); return [...tr.children].map(c => c.textContent.trim());
  };
  const clickAndWait = async (name, fn) => { button(name).click(); await until(() => !/^(Reading|Comparing) /.test(status()) && fn(), name); };
  const choose = async (project, name) => {
    const files = nativeFiles(project), read = p => files.get(p); files.set(WaffleImportSidecars.IGNORE, new TextEncoder().encode(WaffleImportSidecars.ignoreText));
    const closure = await WaffleProjectArchive.verifyClosure({manifestPath: manifest, read});
    ruleFiles.push(new File([(await WaffleProjectArchive.archive({...closure, manifestPath: manifest, read})).bytes], name));
  };
  const ownerIDs = p => [p.documents, p.library].map(l => l.map(o => o.id));
  const authored = ownerIDs(WaffleNavHost.project()), live = await folders.save(), baseline = structuredClone(live);
  deq(ownerIDs(live), authored); deq(ownerIDs(await WaffleNavHost.requireProjectClosure({purpose: "comparison"})), authored);
  const [sheet, board] = baseline.documents, currentBoard = live.documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.ref === "R1");
  part.value = "18 kΩ"; part.x += 2.1; sheet.items.find(i => i.ref === "C1").value = "5.1 nF"; baseline.library.find(i => i.id === part.def).prefix = "OLD_PREFIX";
  baseline.rules = {format: "atrium-rules", version: 3, units: "mm", list: WaffleRules.migrate(WaffleRules.defaults()).list.map(r => ({...r, id: Waffle.id()}))};
  const tmpl = board.items.find(i => i.kind === "via"); for (let i = 0; i < 85; i++) board.items.push({...tmpl, id: "deleted-via-" + i, net: "REMOVED_RAIL_" + i});
  const earlier = structuredClone(baseline); earlier.documents[1].items.find(i => i.ref === "R1").value = "82 kΩ";
  const headId = "123456789abcdef0123456789abcdef012345678", oldId = "abcdef9876543210abcdef9876543210abcdef98", host = globalThis.WaffleHost, committed = new Map();
  for (const [rev, proj] of [[headId, baseline], [oldId, earlier]]) {
    const files = {}, objects = {};
    for (const [n, bytes] of nativeFiles(proj)) { files[n] = C.sha256(bytes); objects[files[n]] = Buffer.from(bytes).toString("base64"); }
    committed.set(rev, {side: {revision: rev, blob: rev, manifest, files}, objects});
  }
  const ruleLineage = rev => {
    const {side, objects} = committed.get(rev), rows = Buffer.from(objects[side.files[manifest]], "base64").toString("utf8").trimEnd().split("\n").map(JSON.parse);
    return [rows[0].id, rows.filter(r => r.kind === "rule")];
  };
  deq(ruleLineage(headId), ruleLineage(oldId)); let gitCalls = 0;
  const commits = [{revision: headId, parents: [oldId], subject: "Tuned divider", date: "2026-11-18"}, {revision: oldId, parents: [], subject: "Initial divider", date: "2026-11-17"}];
  host.folderGitGrant = "review-folder";
  host.gitQuery = async (op, args) => {
    eq(host.folderGitGrant, "review-folder"); if (op === "refs") return {head: headId, refs: []}; if (op === "log") return {commits};
    eq(op, "folderRevisions"); gitCalls++; const vers = args.revisions.map(r => committed.get(r));
    return {revisions: vers.map(v => v.side), objects: Object.assign({}, ...vers.map(v => v.objects))};
  };
  await openTable(); eq(gitCalls, 0); await clickAndWait("Compare with HEAD", () => options().length === 40);
  deq([gitCalls, options().length, selected().id, [...details().querySelectorAll("thead th")].map(n => n.textContent).join("|")],
    [1, 40, list().getAttribute("aria-activedescendant"), "Field|Before|After"]);
  ok(list().querySelector('[role="group"][aria-label="' + sheet.name + '"]'));
  const first = selected().id; options()[1].click(); eq(selected(), options()[1]); options()[0].click();
  event(list(), "keydown", {key: "ArrowDown"}); neq(selected().id, first); event(list(), "keydown", {key: "Home"}); eq(selected().id, first);
  event(list(), "keydown", {key: "End"}); eq(selected(), options().at(-1)); await clickAndWait("Next", () => /41[–-]80/.test(status()));
  await clickAndWait("Next", () => /81[–-]/.test(status())); ok(options().length > 0 && options().length < 40 && button("Next").disabled);
  control("Revision area", "Library"); await until(() => options().length === 1, "lib");
  ok(list().querySelector('[role="group"][aria-label="Library"]')); deq(rowValues("Designator prefix"), ["Designator prefix", "OLD_PREFIX", "R"]);
  control("Revision area", "doc:" + sheet.id); await until(() => options().length === 1 && selected().textContent.includes("C1"), "sheet");
  control("Revision area", ""); control("Change type", "Removed"); await until(() => /1[–-]40/.test(status()), "removed");
  await search("REMOVED_RAIL_79", () => options().length === 1 && selected().textContent.includes("REMOVED_RAIL_79"), "del");
  ok([...details().querySelectorAll("button")].every(b => !/^Locate/.test(b.textContent) || b.disabled || b.hidden));
  control("Change type", "Changed"); await until(() => /No matching/i.test(status()) || /No matching/i.test(dialog().textContent), "empty");
  control("Revision area", "PCB"); await search("18 kΩ", () => options().length === 1 && selected().textContent.includes("R1"), "field");
  deq(rowValues("Value"), ["Value", "18 kΩ", "10 kΩ"]);
  ok(node('svg[role="img"]', details()).getAttribute("aria-label").includes("Before and after") && list().querySelector('[role="group"][aria-label="' + board.name + '"]'));
  await clickAndWait("Choose project ZIP…", () => options().length === 1);
  ok([...dialog().querySelectorAll(".ui-split-foot-start button")].some(b => b.textContent === "Choose project ZIP…"));
  for (const [label, name, head] of [["Export Markdown", "design-changes.md", /^# /], ["Export HTML", "design-changes.html", /^<!doctype html>/i], ["Export JSON", "design-changes.json", /^\{/]]) {
    const before = writes.length; button(label).click(); await until(() => writes.length > before, label); eq(writes.at(-1).name, name); match(String(writes.at(-1).text), head);
  }
  assert.doesNotThrow(() => JSON.parse(writes.at(-1).text)); deq(rowValues("Value"), ["Value", "18 kΩ", "10 kΩ"]);
  const recreated = WaffleParts.example(); recreated.id = live.id; await choose(recreated, "Recreated sensor.zip");
  await clickAndWait("Choose project ZIP…", () => status().includes("Recreated sensor.zip") && status().includes("No differences"));
  const editedPadProject = structuredClone(recreated), editedPad = editedPadProject.library.find(d => d.id === part.def).footprint.pads[0], beforePadW = editedPad.w;
  editedPad.w = Waffle.projectNumber(editedPad.w + .1); await choose(editedPadProject, "Wider pad.zip");
  await clickAndWait("Choose project ZIP…", () => status().includes("Wider pad.zip") && options().length === 1);
  const padWidthRow = [...details().querySelectorAll("tr")].find(r => /Footprint.*Pad 1.*Width/.test(r.firstElementChild?.textContent));
  ok(padWidthRow); deq([...padWidthRow.children].slice(1).map(c => c.textContent.trim()), [editedPad.w + " mm", beforePadW + " mm"]); doesNotMatch(details().textContent, /Native Id/);
  const unrelated = Waffle.project("Fabrication drawing"); unrelated.documents = [WaffleDrawing.create(unrelated)];
  await choose(unrelated, "unrelated.zip"); await clickAndWait("Choose project ZIP…", () => /share no document IDs/.test(status()));
  eq(dialog().querySelectorAll('[role="option"]').length, 0);
  await choose(baseline, "Review baseline.zip"); await clickAndWait("Choose project ZIP…", () => status().includes("Review baseline.zip"));
  deq([options().length, node('[aria-label="Find revision changes"]', dialog()).value], [40, ""]);
  await search("18 kΩ", () => options().length === 1 && selected().textContent.includes("R1"), "locate");
  button("Locate", details()).click(); deq([document.querySelector("dialog[open]"), node("#doc-name").textContent, node('[aria-label="Designator"]').value], [null, currentBoard.name, "R1"]);
  await openTable(); button("Git history…").click(); await until(() => document.querySelectorAll(".gp-dialog .gp-row").length === 2, "picker");
  const picker = node(".gp-dialog"), vers = picker.querySelectorAll(".gp-row"); ok(node('[data-slot="after"]', picker).textContent.includes("Working design"));
  vers[1].click(); vers[0].click(); button("Compare", picker).click(); await until(() => options().length === 1, "two rev");
  deq(rowValues("Value"), ["Value", "82 kΩ", "18 kΩ"]); ok([...details().querySelectorAll("button")].every(b => !/^Locate/.test(b.textContent) || b.hidden || b.disabled));
  await choose(live, "Current.zip"); await clickAndWait("Choose project ZIP…", () => /No differences/i.test(dialog().textContent));
  const originalQuery = host.gitQuery, holdHead = () => {
    const src = WaffleProjectHistoryData.source(WaffleGit); src.refresh({commits: true}); src.close(); let release;
    host.gitQuery = async (op, args) => {
      const v = await originalQuery(op, args);
      if (op === "folderRevisions" && args.revisions.includes(headId)) { deq(args.revisions, [headId]); await new Promise((res, rej) => { release = e => e ? rej(e) : res(); }); }
      return v;
    };
    return {pending: () => !!release, release: e => release?.(e)};
  };
  let focused, failed, late; const proto = window.HTMLElement.prototype, focusing = proto.focus; proto.focus = function (...a) { focused = this; return focusing?.apply(this, a); };
  try {
    const head = button("Compare with HEAD"), ready = dialog();
    failed = holdHead(); head.click(); await until(failed.pending, "pending"); deq([status(), head.disabled], ["Reading Git HEAD…", true]);
    failed.release(Error("The saved revision read was interrupted.")); await until(() => status() === "The saved revision read was interrupted." && !head.disabled, "failed");
    eq(dialog(), ready); deq([head.hidden, options().length], [false, 0]);
    host.gitQuery = originalQuery; await clickAndWait("Compare with HEAD", () => options().length === 40); match(status(), /^HEAD .*Working design/);
    late = holdHead(); button("Compare with HEAD").click(); await until(late.pending, "before close"); eq(status(), "Reading Git HEAD…");
    button("Close").click(); host.folderGitGrant = null; await openTable(); ok(button("Compare with HEAD").hidden);
    await choose(earlier, "Earlier.zip"); await clickAndWait("Choose project ZIP…", () => status().includes("Earlier.zip"));
    const activeList = list(), activeRow = selected(), prior = status(); activeRow.click(); eq(focused, activeList); late.release();
    for (let i = 0; i < 20; i++) await tick();
    eq(selected(), activeRow); eq(focused, activeList); deq([status(), document.querySelectorAll('dialog[open][aria-label="Change table"]').length], [prior, 1]);
    button("Close").click(); deq(await folders.save(), live);
  } finally { failed?.release(); late?.release(); host.gitQuery = originalQuery; proto.focus = focusing; }
  console.log("PASS editor revision review");
}
async function run() { const workers = []; try { await check(workers); } finally { await Promise.all(workers.map(w => w.terminate())); } }
if (require.main === module) require("../support/async-suite.cjs")(run);
module.exports = {run};
