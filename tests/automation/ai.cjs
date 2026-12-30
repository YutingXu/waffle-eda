"use strict";
// Exercise the same proposal file emitted by the MCP subprocess and reviewed by Waffle.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
require("../../app/kernel/model/model.js");
for (const name of ["source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "import-sidecars",
  "format-2-closure", "project-archive", "browser-project", "folder-project-engine", "folder-project"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
require("../../app/packages/library/parts.js");
require("../../app/kernel/transactions/proposal.js");
for (const name of ["pcb-appearance", "stackup", "sch-objects", "wire-edit", "auto-wire", "edit-selection", "sch-place", "pcb-edit"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
require("../../app/kernel/transactions/commit.js");require("../../app/kernel/transactions/headless-keeper.js");require("../../app/kernel/runtime/atrium-api.js");
require("../support/api-calls.cjs");
require("../../app/packages/ai-assistant/ai.js");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-ai-"));
let session;
async function run() {
  const name = "Board.waffle", source = path.join(directory, name);
  fs.cpSync(path.join(__dirname, "../../mcp/examples/sensor-interface"), directory, {recursive: true});
  const read = file => new Uint8Array(fs.readFileSync(path.join(directory, file)));
  const manifest = WaffleFormat2Model.parse(read(name), {kind: "project"});
  const receipt = await WaffleFormat2Closure.verify(manifest, read);
  const files = new Map([name, ...receipt.members.map(m => m.path)].map(file => [file, read(file)]));
  const assertSavedBytes = () => {
    for (const [file, bytes] of files) assert.deepEqual(read(file), bytes, file);
  };
  const folder = WaffleBrowserProject.create(name, files);
  session = await WaffleFolderProject.open(folder, {host: folder.host, workerFactory() {
    const engine = WaffleFolderProjectEngine.create();
    return {run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}};
  }});
  let project = await session.requireClosure({purpose: "proposal", assets: false});
  const undo = [];
  const schematic = project.documents.find(d => d.kind === "schematic");
  const resistor = schematic.items.find(i => i.id === "s-R1");
  const originalValue = resistor.value;
  const changes = [
    {component_id: resistor.id, field: "value", value: "47 kΩ"},
    {component_id: resistor.id, field: "y", value: resistor.y + schematic.grid}
  ];
  const requests = [
    {id: 1, method: "initialize", params: {protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {name: "Waffle UI test", version: "1"}}},
    {method: "notifications/initialized"},
    {id: 2, method: "tools/call", params: {name: "propose_component_edits", arguments: {changes}}}
  ];
  // The same native read host used by MCP tests runs both real server connections.
  const runner = [
    "from native_sample import ensure_native_host, ROOT",
    "import subprocess, sys",
    "from pathlib import Path",
    "ensure_native_host()",
    "messages = sys.stdin.buffer.read()",
    "for access in (['--read-only'], []):",
    "    server = [sys.executable, str(ROOT / 'mcp/server.py'), '--project', sys.argv[1], *access]",
    "    reply = subprocess.run(server, input=messages, stdout=subprocess.PIPE, check=True)",
    "    sys.stdout.buffer.write(reply.stdout)",
    "    if access and list(Path(sys.argv[1]).parent.glob('*.waffle-ai')):",
    "        raise AssertionError('The read-only connection created a proposal file.')"
  ].join("\n");
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-c", runner, source], {
    cwd: path.join(__dirname, "../support"), encoding: "utf8", timeout: 60000,
    input: requests.map(r => JSON.stringify({jsonrpc: "2.0", ...r})).join("\n") + "\n"
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const [denied, reply] = result.stdout.trim().split("\n").map(line => JSON.parse(line)).filter(r => r.id === 2);
  assert.equal(denied.result.isError, true);
  assert.equal(denied.result.structuredContent.error.code, "read_only");
  assert.equal(reply.result.isError, false, JSON.stringify(reply.result));
  const proposalPath = JSON.parse(reply.result.content[0].text).proposal_file;
  assert.equal(path.extname(proposalPath), ".waffle-ai");
  const proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
  assert.equal(proposal.source_sha256, receipt.sha256);
  assert.deepEqual(proposal.format2_base, {
    project_id: manifest.header.id, manifest_sha256: WaffleFormat2.sha256(WaffleFormat2.serialize(manifest)),
    members: receipt.members.map(({path, sha256}) => [path, sha256])
  });
  assert.deepEqual(fs.readdirSync(directory).filter(file => file.endsWith(".waffle-ai")), [path.basename(proposalPath)]);
  assertSavedBytes();

  const context = () => ({
    project, currentProject: () => project, folderProject: session, defs: new Map(project.library.map(d => [d.id, d])),
    edit(fn) {undo.push(structuredClone(project)); fn();}
  });
  await WaffleAI.prepareFolderProposal(context(), proposal);
  await assert.rejects(WaffleAI.prepareFolderProposal(context(), {...proposal, source_sha256: "0".repeat(64)}), /saved project changed/);
  const otherFolder = {...proposal.format2_base, project_id: "another-folder"};
  await assert.rejects(WaffleAI.prepareFolderProposal(context(), {...proposal, format2_base: otherFolder}), /saved project folder/);
  await assert.rejects(WaffleAI.prepareFolderProposal(context(), {...proposal, format2_base: undefined}), /saved project folder/);
  const currentResistor = () => project.documents[0].items.find(i => i.id === resistor.id);
  assert.equal(WaffleAI.inspect(proposal, project).length, 2);
  // Unrelated edits survive targeted optimistic concurrency checks.
  project.documents[0].name = "Updated sheet name";
  const before = structuredClone(project);
  WaffleAI.apply(context(), proposal);
  assert.equal(undo.length, 1, "all selected edits make one undo transaction");
  assert.equal(currentResistor().value, "47 kΩ");
  assert.equal(currentResistor().y, changes[1].value);
  assert.deepEqual(project.documents[1], before.documents[1], "physical changes require a separate ECO review");
  assertSavedBytes();
  // The assistant's host plan and a third-party transaction produce the same sheet,
  // connected wires, unchanged board and single checkpoint as the MCP file just applied.
  const ops=[{op:"update",id:resistor.id,set:{value:changes[0].value}},{op:"transform",id:resistor.id,set:{y:changes[1].value}}];
  const results=[],alike=p=>JSON.parse(JSON.stringify(p),(_,v)=>typeof v==="number"?+v.toFixed(6):v?.auto?{...v,id:"new"}:v);
  for(const queued of [false,true]){
    const host=WaffleAPI.headless(structuredClone(before),{extension:{id:queued?"assistant":"extension",permissions:{"read:project":true,"propose:edits":true}},
      approve:view=>{results.push(structuredClone(view.proposal.ops));return view.rows.map(r=>r.index);}});
    if(queued){const d=host.api.proposals.draft("transaction",{ops});assert.equal(host.steps.length,0);host.api.proposals.review(d.handle);}
    else host.api.transaction("Change component",tx=>{tx.update(resistor.id,ops[0].set);tx.transform(resistor.id,ops[1].set);});
    assert.deepEqual(alike(host.project),alike(project));assert.equal(host.steps.length,1);
  }
  assert.deepEqual(alike(results[0]),alike(results[1]),"extension and assistant present the same guarded operations");
  const afterApply = structuredClone(project);
  assert.throws(() => WaffleAI.apply(context(), proposal), /changed|stale|fresh/i);
  assert.deepEqual(project, afterApply);
  project = undo.pop();
  assert.deepEqual(project, before);
  const bad = (overrides) => ({...proposal, changes: [{...proposal.changes[0], ...overrides}]});
  for (const p of [bad({id: "unknown"}), bad({field: "unexpected"}), bad({before: "stale"}), bad({after: 99}),
    {...proposal, changes: [proposal.changes[0], proposal.changes[0]]}, {...proposal, project: "A different design"}]) {
    assert.throws(() => WaffleAI.apply(context(), p));
    assert.deepEqual(project, before, "rejection must leave the whole project alone");
    assert.equal(undo.length, 0);
  }
  // A stale second edit rejects the entire proposal, including an otherwise valid first change.
  const v2 = WaffleProposal.build(before, afterApply, {allowV1: false}).proposal;
  const valueIndex = v2.ops.findIndex(op => op.id === resistor.id && op.path?.[0] === "value");
  assert.notEqual(valueIndex, -1);
  assert.equal(WaffleAI.inspect(v2, project).length, v2.ops.length);
  currentResistor().y += 1;
  const liveY = currentResistor().y;
  assert.throws(() => WaffleAI.inspect(v2, project), /changed since/);
  assert.throws(() => WaffleAI.apply(context(), proposal));
  assert.throws(() => WaffleAI.apply(context(), v2), /changed since/);
  assert.equal(currentResistor().value, originalValue, "the preceding edit is still unapplied");
  assert.equal(undo.length, 0);
  const selectedV1 = {...proposal, changes: proposal.changes.filter(row => row.field === "value")};
  assert.equal(WaffleAI.apply(context(), selectedV1), 1);
  const appliedV1 = structuredClone(project);
  project = undo.pop();
  // S4-6: v2 proposals with geometric moves/wires must refuse partial apply so connected wires are never stranded.
  assert.equal(WaffleProposal.isWholeOnly(v2), true, "geometric move + wire v2 proposal is whole-only");
  assert.throws(() => WaffleAI.apply(context(), v2, [valueIndex]), /one change|connected wires/i, "partial apply of geometric v2 proposal is refused");
  assert.equal(currentResistor().value, originalValue);
  assert.equal(undo.length, 0);
  // Non-geometric multi-op v2 proposals allow selecting a subset of ops and honor rolled-back checkpoints.
  const otherPart = project.documents[0].items.find(i => i.kind === "part" && i.id !== resistor.id);
  const nonGeoAfter = structuredClone(project);
  nonGeoAfter.documents[0].items.find(i => i.id === resistor.id).value = "47 kΩ";
  nonGeoAfter.documents[0].items.find(i => i.id === otherPart.id).value = "100 kΩ";
  const nonGeoV2 = WaffleProposal.build(project, nonGeoAfter, {allowV1: false}).proposal;
  assert.equal(WaffleProposal.isWholeOnly(nonGeoV2), false, "non-geometric multi-op value proposal allows partial selection");
  const nonGeoIdx = nonGeoV2.ops.findIndex(op => op.id === resistor.id && op.path?.[0] === "value");
  const rolledBack = {...context(), currentProject: () => project, edit(fn) {
    const before = structuredClone(project);
    fn();
    project = before;
    return true;
  }};
  assert.equal(WaffleAI.apply(rolledBack, nonGeoV2, [nonGeoIdx]), 0, "a restored checkpoint is not an applied edit");
  assert.equal(currentResistor().value, originalValue);
  assert.equal(WaffleAI.apply(context(), nonGeoV2, [nonGeoIdx]), 1);
  assert.deepEqual(project, appliedV1);
  assert.equal(undo.length, 1);
  project = undo.pop();
  assert.equal(currentResistor().value, originalValue);
  assert.equal(currentResistor().y, liveY);
  // S4-6: bindEditorProposal accepts target:"document" ops on the bound documentId and rejects other documents.
  const docTargetProp = {
    format: "atrium-ai", version: 2, project: project.name,
    ops: [{op: "set", target: "document", id: schematic.id, path: ["name"], before: project.documents[0].name, after: "Renamed sheet"}]
  };
  WaffleAI.bindEditorProposal(docTargetProp, {host: {revision: () => 7, edit: () => true}, project, revision: 7, documentId: schematic.id, folder: null, current: () => true, savedDigest: null});
  assert.equal(docTargetProp.editor_source.documentId, schematic.id, "bindEditorProposal binds target:document ops on documentId");
  const wrongDocProp = {
    format: "atrium-ai", version: 2, project: project.name,
    ops: [{op: "set", target: "document", id: project.documents[1].id, path: ["name"], before: project.documents[1].name, after: "Other"}]
  };
  assert.throws(() => WaffleAI.bindEditorProposal(wrongDocProp, {host: {revision: () => 7, edit: () => true}, project, revision: 7, documentId: schematic.id, folder: null, current: () => true, savedDigest: null}), err => err.code === "stale_source", "bindEditorProposal rejects target:document op for another document");

  // S4-6: WaffleAI.open review dialog disables per-op checkboxes for whole-only v2 proposals and enables them for non-geometric v2 proposals.
  {
    const saved = {K: globalThis.WaffleUIKit, NC: globalThis.WaffleNavCommon, S: globalThis.WaffleShell, I18n: globalThis.WaffleI18n};
    const mkEl = (tag, text = "") => {
      const el = {
        tag, textContent: text || "", children: [], attrs: {}, options: [], disabled: false, checked: false, value: "",
        append(...a) { this.children.push(...a); },
        replaceChildren(...a) { this.children = [...a]; },
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener() {},
        add(opt) { this.options.push(opt); },
        focus() {},
        querySelector(sel) {
          if (sel === ".ui-status-text") return el;
          if (sel === "input:not(:disabled)") return el.children.flatMap(c => c.children || []).find(c => c.tag === "input" && !c.disabled) || null;
          if (sel === ".ui-split-foot-end button") return {focus() {}};
          return null;
        }
      };
      return el;
    };
    const origOption = globalThis.Option;
    globalThis.Option = function (text, value) { return {text, value}; };
    globalThis.WaffleNavCommon = {el: (tag, text) => mkEl(tag, text)};
    globalThis.WaffleUIKit = {
      button: (text, opts) => Object.assign(mkEl("button", text), {run: opts?.run}),
      select: () => mkEl("select"),
      field: () => mkEl("input"),
      codeBlock: t => mkEl("pre", t),
      statusLine: t => mkEl("div", t),
      section: () => mkEl("section"),
      propRow: () => mkEl("div"),
      notice: () => mkEl("div")
    };
    globalThis.WaffleI18n = {plural: (n, w) => n + " " + w + (n === 1 ? "" : "s")};
    let lastDlgCfg = null;
    globalThis.WaffleShell = {
      dialog(cfg) {
        lastDlgCfg = cfg;
        return {
          open: true,
          update(next) { lastDlgCfg = {...lastDlgCfg, ...next}; },
          querySelector: () => ({focus() {}})
        };
      }
    };
    try {
      const reviewFor = async prop => {
        WaffleAI.open({project, currentProject: () => project, defs: new Map(project.library.map(d => [d.id, d])), edit() {}, info() {}, pickFile: async () => ({text: async () => JSON.stringify(prop)})});
        const reviewAction = lastDlgCfg.actions.find(a => /Review proposal/i.test(a.label));
        await reviewAction.run();
        const list = lastDlgCfg.body.find(b => b.tag === "div" && b.children.some(c => c.tag === "label"));
        return list.children.map(l => l.children.find(c => c.tag === "input"));
      };
      // Build a fresh geometric v2 proposal matching current project state so inspect() succeeds.
      const moveAfter = structuredClone(project);
      moveAfter.documents[0].items.find(i => i.id === resistor.id).y += schematic.grid;
      moveAfter.documents[0].items.find(i => i.id === resistor.id).value = "47 kΩ";
      const moveV2 = WaffleProposal.build(project, moveAfter, {allowV1: false}).proposal;
      const wholeBoxes = await reviewFor(moveV2);
      assert.ok(wholeBoxes.length >= 2 && wholeBoxes.every(cb => cb.disabled && cb.checked), "whole-only v2 proposal disables and checks all per-op checkboxes in WaffleAI.open");
      const nonGeoBoxes = await reviewFor(nonGeoV2);
      assert.ok(nonGeoBoxes.length >= 2 && nonGeoBoxes.every(cb => !cb.disabled && cb.checked), "non-geometric multi-op v2 proposal leaves per-op checkboxes enabled in WaffleAI.open");
    } finally {
      globalThis.Option = origOption;
      globalThis.WaffleUIKit = saved.K;
      globalThis.WaffleNavCommon = saved.NC;
      globalThis.WaffleShell = saved.S;
      globalThis.WaffleI18n = saved.I18n;
    }
  }
  assertSavedBytes();
  console.log("PASS MCP-produced proposals: precise field receipts, stale rejection, reviewed geometry, one-step undo, project binding, and unchanged saved bytes");
}
require("../support/async-suite.cjs")(async () => {
  try {await run();}
  finally {
    try {await session?.close();}
    finally {fs.rmSync(directory, {recursive: true, force: true});}
  }
});
