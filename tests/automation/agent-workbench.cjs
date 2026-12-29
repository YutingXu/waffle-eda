"use strict";
// Headless unit & adversarial regression tests for Agent Workbench Phase 1:
//   - WaffleAgentBridge: JSON-RPC 2.0 dispatch + notifications, live read tools + canvas_highlight,
//     Read trust refusal, released/read-only revision lock refusal, locked item refusal,
//     WaffleProposal.inspect parity, repeated-field coalescing, cross-project staged-op isolation,
//     deep-clone non-mutation under placeAll, strict field/kind/range & multi-unit validation,
//     and stale-source guards across awaits.
//   - @mention context extraction & completion beyond 32-item UI cap (@part, @net, @sheet, @finding).
//   - WaffleAgentOverlay: prototype pollution block, Waffle.itemPoints/bounds integration,
//     polygon contour + upright screen-space tags, per-op filtering, NaN/malformed save/restore balance,
//     and multi-switch whenLeft + capture guard auto-clearing.
//   - WaffleDock built-in Agent layout + untouched Default layout + torn-off window preservation.
//   - WaffleToolSurface contract verification on WaffleAskUI (returns {content, footer}, setFooterHidden, isOpen).
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh agent-workbench).
const assert = require("node:assert/strict");
require("../../app/kernel/records/revision-record.js");
require("../../app/kernel/runtime/project-session.js");
require("../../app/kernel/transactions/proposal.js");
require("../../app/packages/ai-assistant/agent-mcp-bridge.js");
require("../../app/packages/ai-assistant/agent-overlay.js");
require("../../app/shell/workbench/dock.js");

const Bridge = globalThis.WaffleAgentBridge;
const Overlay = globalThis.WaffleAgentOverlay;
const Dock = globalThis.WaffleDock;
const Proposal = globalThis.WaffleProposal;

function makeProject(overrides = {}) {
  return {
    id: "proj-agent-1",
    name: "Sensor board",
    library: [],
    documents: [
      {
        id: "doc-pcb-1",
        name: "Sensor.wpcb",
        kind: "pcb",
        items: [
          {id: "p1", kind: "part", ref: "U3", value: "STM32G4", x: 40, y: 20, angle: 0},
          {id: "p2", kind: "part", ref: "R1", value: "10k", x: 10, y: 12, angle: 0},
          {id: "p3", kind: "part", ref: "L1", value: "4.7uH", x: 55, y: 12, angle: 0, locked: true},
          {id: "t1", kind: "track", net: "USB_DP", layer: "Top", width: 0.15, points: [[10, 12], [25, 12]]},
          {id: "t2", kind: "track", net: "USB_DM", layer: "Top", width: 0.15, points: [[10, 14], [25, 14]]},
          {id: "v1", kind: "via", net: "GND", x: 30, y: 18, diameter: 0.6},
          {id: "poly1", kind: "polygon", net: "GND", layer: "Top", points: [[0, 0], [10, 0], [10, 10], [0, 10]]}
        ]
      },
      {
        id: "doc-sch-1",
        name: "Power.wsch",
        kind: "schematic",
        items: [
          {id: "s1", kind: "part", ref: "C14", value: "100nF", x: 50, y: 30, angle: 0},
          {id: "u1a", kind: "part", ref: "U1", value: "LM358", unit: 1, x: 10, y: 10, angle: 0},
          {id: "u1b", kind: "part", ref: "U1", value: "LM358", unit: 2, x: 30, y: 10, angle: 0}
        ]
      }
    ],
    ...overrides
  };
}

require("../support/async-suite.cjs")(async () => {
  // ---- 1. JSON-RPC 2.0 dispatch, notifications, read-only refusal, & WaffleProposal.inspect parity
  {
    const project = makeProject();
    let mode = "read", rev = 3;
    const events = [];
    const host = {
      project: () => project,
      doc: () => project.documents[0],
      revision: () => rev,
      selection: () => ["p1"],
      defs: () => new Map()
    };
    const session = Bridge.createSession(host, {
      trustMode: () => mode,
      onEvent: ev => events.push(ev),
      findings: () => [{key: "clr-1", severity: "error", title: "Clearance", text: "0.12 mm < 0.15 mm", documentId: "doc-pcb-1"}]
    });

    const init = await session.handleRequest({jsonrpc: "2.0", id: 1, method: "initialize"});
    assert.equal(init.result.protocolVersion, Bridge.PROTOCOL_VERSION);

    // JSON-RPC notification (no id) returns null
    const notif = await session.handleRequest({jsonrpc: "2.0", method: "notifications/initialized"});
    assert.equal(notif, null, "JSON-RPC notifications without id must return null");

    const bad = await session.handleRequest({jsonrpc: "1.0", id: 2, method: "ping"});
    assert.equal(bad.error.code, -32600);

    const readTools = await session.handleRequest({jsonrpc: "2.0", id: 3, method: "tools/list"});
    assert.equal(readTools.result.tools.some(t => t.name === "propose_edit"), false, "Read mode hides write tools");

    const refused = await session.handleRequest({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "U3", field: "value", value: "STM32G474"}}
    });
    assert.equal(refused.error.data.code, "read_only");
    assert.equal(session.stagedCount(), 0);

    // Read tools emit canvas_highlight events
    const inspected = await session.handleRequest({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: {name: "inspect_component", arguments: {component_id: "U3"}}
    });
    assert.equal(inspected.result.structuredContent.ref, "U3");
    assert.deepEqual(events[0], {
      type: "canvas_highlight", docId: "doc-pcb-1", itemIds: ["p1"], label: "Agent · inspecting U3"
    });

    // Review mode: multi-edit turn + repeated-field coalescing + real WaffleProposal.inspect validation
    mode = "review";
    await session.handleRequest({
      jsonrpc: "2.0", id: 10, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "U3", field: "x", value: 41}}
    });
    await session.handleRequest({
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "U3", field: "x", value: 42.5}}
    });
    await session.handleRequest({
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "U3", field: "y", value: 19}}
    });
    await session.handleRequest({
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: {name: "propose_edit", arguments: {item_id: "t1", field: "width", value: 0.19}}
    });
    assert.equal(session.stagedCount(), 3, "repeated edits on U3.x coalesce to 1 op");
    const proposal = session.finalizeProposal({tool: "agent.turn", summary: "Adjust U3 and USB_DP"});
    assert.equal(proposal.project, "Sensor board", "proposal.project matches project.name");
    assert.equal(proposal.ops[0].before, 40, "coalesced op preserves original before value");
    assert.equal(proposal.ops[0].after, 42.5, "coalesced op holds latest after value");
    const inspectedRows = Proposal.inspect(proposal, project);
    assert.equal(inspectedRows.length, 3, "real WaffleProposal.inspect accepts finalized proposal");

    // Editing a field back to its original value removes the no-op from stagedOps
    await session.handleRequest({
      jsonrpc: "2.0", id: 14, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "R1", field: "value", value: "22k"}}
    });
    assert.equal(session.stagedCount(), 1);
    await session.handleRequest({
      jsonrpc: "2.0", id: 15, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "R1", field: "value", value: "10k"}}
    });
    assert.equal(session.stagedCount(), 1, "propose_edit against unchanged base value is a no-op");
    session.clearStaged();
  }

  // ---- 2. Released revision lock, imported readOnly, locked item, & strict input validation
  {
    const releasedProj = makeProject({revision: {id: "rev-a", letter: "A", status: "released"}});
    const relSession = Bridge.createSession({
      project: () => releasedProj, doc: () => releasedProj.documents[0], revision: () => 1, defs: () => new Map()
    }, {trustMode: () => "review"});
    const relErr = await relSession.handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "U3", field: "value", value: "X"}}
    });
    assert.equal(relErr.error.data.code, "read_only_revision", "released revision blocks edits");
    assert.match(relErr.error.message, /Rev A is released/);

    const roProj = makeProject({atriumCompat: {readOnly: true}});
    const roSession = Bridge.createSession({
      project: () => roProj, doc: () => roProj.documents[0], revision: () => 1, defs: () => new Map()
    }, {trustMode: () => "review"});
    const roErr = await roSession.handleRequest({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "U3", field: "value", value: "X"}}
    });
    assert.equal(roErr.error.data.code, "read_only_revision", "imported readOnly design blocks edits");

    const project = makeProject();
    const session = Bridge.createSession({
      project: () => project, doc: () => project.documents[0], revision: () => 1, defs: () => new Map()
    }, {trustMode: () => "review"});

    // Locked item refused explicitly naming object
    const lockedErr = await session.handleRequest({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "L1", field: "x", value: 60}}
    });
    assert.equal(lockedErr.error.data.code, "locked_object");
    assert.match(lockedErr.error.message, /L1/);

    // Invalid arguments: empty component_id, negative width, field/kind mismatch, empty ref, NaN/huge coord
    for (const badArgs of [
      {component_id: "   ", field: "value", value: "1k"},
      {item_id: "t1", field: "width", value: -0.2},
      {item_id: "t1", field: "width", value: 0},
      {item_id: "t1", field: "ref", value: "T1"},
      {component_id: "U3", field: "ref", value: "   "},
      {component_id: "U3", field: "x", value: 1e9}
    ]) {
      const r = await session.handleRequest({jsonrpc: "2.0", id: 4, method: "tools/call", params: {name: "propose_edit", arguments: badArgs}});
      assert.equal(r.error.data.code, "invalid_arguments", "rejects invalid args: " + JSON.stringify(badArgs));
    }

    // Multi-unit schematic part sharing ref U1 requires item_id disambiguation
    const amb = await session.handleRequest({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: {name: "propose_edit", arguments: {document_id: "doc-sch-1", component_id: "U1", field: "value", value: "OPA2134"}}
    });
    assert.equal(amb.error.data.code, "ambiguous_target");
    assert.match(amb.error.message, /u1a/);
  }

  // ---- 3. Cross-project isolation, stale await guard, & deep-clone non-mutation under placeAll
  {
    let activeProject = makeProject(), rev = 5;
    const host = {
      project: () => activeProject,
      doc: () => activeProject.documents[0],
      revision: () => rev,
      defs: () => new Map()
    };
    const session = Bridge.createSession(host, {trustMode: () => "review"});
    await session.handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "R1", field: "value", value: "20k"}}
    });
    assert.equal(session.stagedCount(), 1);
    // Switch project (or advance revision): staged ops from prior project/revision are discarded automatically
    activeProject = makeProject({id: "proj-agent-2", name: "Other board"});
    assert.equal(session.stagedCount(), 0, "staged ops clear on project switch");
    assert.equal(session.finalizeProposal(), null);

    // Deep-clone non-mutation when WafflePCBEdit.placeAll mutates nested points
    const prevPCBEdit = globalThis.WafflePCBEdit;
    try {
      const proj = makeProject();
      const origPt0 = proj.documents[0].items[3].points[0][0];
      globalThis.WafflePCBEdit = {
        placeAll(docCopy, _p, poses) {
          for (const [id, pose] of poses) {
            const p = docCopy.items.find(i => i.id === id);
            if (p && pose.x != null) p.x = pose.x;
          }
          docCopy.items[3].points[0][0] = 999; // mutate nested array inside copy
        }
      };
      const s2 = Bridge.createSession({project: () => proj, doc: () => proj.documents[0], revision: () => 1, defs: () => new Map()}, {trustMode: () => "review"});
      await s2.handleRequest({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: {name: "propose_edit", arguments: {component_id: "U3", field: "x", value: 45}}
      });
      assert.equal(proj.documents[0].items[3].points[0][0], origPt0, "deep clone protects live doc nested arrays");
    } finally {
      globalThis.WafflePCBEdit = prevPCBEdit;
    }

    // Stale guard across await
    let current = true;
    const guarded = Bridge.createSession(host, {
      trustMode: () => "review",
      isCurrent: () => current,
      beforeTool: async () => { current = false; }
    });
    const staleRes = await guarded.handleRequest({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: {name: "propose_edit", arguments: {component_id: "R1", field: "value", value: "22k"}}
    });
    assert.equal(staleRes.error.code, -32001);
    assert.equal(staleRes.error.data.code, "stale_source");
    assert.equal(guarded.stagedCount(), 0);
  }

  // ---- 4. @mention context extraction beyond 32-item autocomplete cap
  {
    const project = makeProject();
    for (let i = 1; i <= 40; i++) {
      project.documents[0].items.push({id: "bulk-" + i, kind: "part", ref: "U" + (100 + i), value: "IC", x: i, y: 0});
    }
    const findings = [{key: "usb-clr-1", severity: "error", title: "Clearance USB_DP", text: "0.12 mm < 0.15 mm", documentId: "doc-pcb-1"}];
    const limited = Bridge.mentionCandidates("", {project, doc: project.documents[0], findings});
    assert.equal(limited.length, 32, "autocomplete caps UI dropdown at 32 items");

    const extracted = Bridge.extractMentions(
      "Check @U140 on @USB_DP and @Power.wsch regarding @finding:usb-clr-1 plus @unknownX.",
      {project, doc: project.documents[0], findings}
    );
    assert.deepEqual(extracted.map(m => [m.kind, m.resolved]), [
      ["part", true], ["net", true], ["sheet", true], ["finding", true], ["unresolved", false]
    ], "extractMentions resolves part #40, net, sheet, and finding beyond the 32-item UI cap");
  }

  // ---- 5. Overlay: prototype pollution block, Waffle.itemPoints/bounds, polygons, screen-space tags, NaN safety
  {
    const project = makeProject();
    const doc = project.documents[0];
    const defs = new Map();

    // Prototype pollution probe
    const evilProposal = {
      format: "atrium-ai", version: 2,
      ops: [
        {op: "set", target: "item", document: "doc-pcb-1", id: "p1", path: ["__proto__", "polluted"], after: "yes"},
        {op: "set", target: "item", document: "doc-pcb-1", id: "p1", path: ["constructor", "prototype", "polluted2"], after: "yes"}
      ]
    };
    Overlay.projectProposalGhosts(project, doc, defs, evilProposal, null, "mm");
    assert.equal(({}).polluted, undefined, "__proto__ blocked in setPath");
    assert.equal(({}).polluted2, undefined, "constructor.prototype blocked in setPath");

    // Waffle.itemPoints + Waffle.bounds headless path
    const prevWaffle = globalThis.Waffle;
    try {
      globalThis.Waffle = {
        itemPoints: (item) => item.id === "p1" ? [[38, 18], [42, 22]] : [],
        bounds: (pts) => pts.length ? [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))] : null
      };
      assert.deepEqual(Overlay.resolveTargetBounds(doc, defs, {itemIds: ["p1"]}), [38, 18, 42, 22]);
    } finally {
      globalThis.Waffle = prevWaffle;
    }

    // Polygon, move vector, and NaN/null save/restore balance + screen-space upright tag
    let saves = 0, restores = 0, setTransforms = 0, closedPaths = 0;
    const fakeCtx = {
      save() { saves++; },
      restore() { restores++; },
      setTransform() { setTransforms++; },
      translate() {}, rotate() {}, scale() {},
      setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {},
      closePath() { closedPaths++; },
      stroke() {}, fill() {}, strokeRect() {}, fillRect() {}, arc() {},
      measureText: s => ({width: s.length * 6}),
      fillText() {}, rect() {}
    };
    const badDoc = {
      id: "doc-pcb-1", kind: "pcb",
      items: [
        ...doc.items,
        {id: "bad-track", kind: "track", points: [[NaN, 1], null, [2, Infinity]]},
        {id: "bad-via", kind: "via", x: NaN, y: 5, diameter: -1}
      ]
    };
    const proposal = {
      format: "atrium-ai", version: 2,
      ops: [
        {op: "set", target: "item", document: "doc-pcb-1", id: "p1", path: ["x"], before: 40, after: 42.5},
        {op: "set", target: "item", document: "doc-pcb-1", id: "p1", path: ["y"], before: 20, after: 19},
        {op: "set", target: "item", document: "doc-pcb-1", id: "poly1", path: ["net"], before: "GND", after: "AGND"},
        {op: "set", target: "item", document: "doc-pcb-1", id: "bad-track", path: ["width"], before: 0.1, after: NaN},
        {op: "add", target: "item", document: "doc-pcb-1", value: {id: "bad-add", kind: "via", x: NaN, y: NaN}}
      ]
    };
    let redraws = 0;
    const mockHost = {
      project: () => project, doc: () => badDoc, defs: () => defs, units: () => "mm",
      redraw: () => { redraws++; }, addRenderer: () => () => {}, on: () => () => {}
    };
    Overlay.attach(mockHost);
    Overlay.setInspectionHalo({docId: "doc-pcb-1", itemIds: ["p1"], label: "Agent · inspecting U3"});
    Overlay.setProposalPreview(proposal, null);
    // Invalid scales skip cleanly without unbalancing save/restore
    Overlay.paint(fakeCtx, {scale: 0}, badDoc);
    Overlay.paint(fakeCtx, {scale: NaN}, badDoc);
    Overlay.paint(fakeCtx, {scale: 10, dpr: 2, worldToScreen: p => [p[0] * 10, p[1] * 10]}, badDoc);
    assert.equal(saves, restores, "ctx.save() and ctx.restore() stay balanced even with NaN/null items");
    assert.ok(setTransforms >= 2, "drawTag resets transform to upright screen space");
    assert.ok(closedPaths >= 2, "polygon contour closes path");

    // Per-op filtering drops move vector live
    const filtered = Overlay.projectProposalGhosts(project, doc, defs, proposal, [2], "mm");
    assert.equal(filtered.activeCount, 1);
    assert.equal(filtered.vectors.length, 0);
    Overlay.detach();

    // whenLeft re-arming across a 2nd project switch (no one-shot leak)
    const prevDoc = globalThis.document;
    const prevNavCommon = globalThis.WaffleNavCommon;
    try {
      globalThis.document = {};
      globalThis.WaffleNavCommon = {itemBox: () => null, ready: () => {}};
      let projNow = makeProject({id: "pA"}), epoch = 1;
      const replaceListeners = new Set();
      const switchHost = {
        project: () => projNow,
        activeProjectId: () => projNow.id,
        session: id => id === projNow.id ? {id: projNow.id, project: projNow, projectEpoch: epoch} : null,
        doc: () => projNow.documents[0],
        currentId: () => projNow.documents[0].id,
        revision: () => 1,
        defs: () => new Map(),
        redraw() {},
        addRenderer: () => () => {},
        on(ev, fn) {
          if (ev === "replace") { replaceListeners.add(fn); return () => replaceListeners.delete(fn); }
          return () => {};
        }
      };
      const fireReplace = next => { projNow = next; epoch++; for (const fn of [...replaceListeners]) fn(); };
      Overlay.attach(switchHost);
      Overlay.setInspectionHalo({docId: "doc-pcb-1", itemIds: ["p1"], label: "First"});
      assert.equal(Overlay.state().halo.label, "First");
      fireReplace(makeProject({id: "pB"}));
      assert.equal(Overlay.state().halo, null, "1st project switch clears halo");
      Overlay.setInspectionHalo({docId: "doc-pcb-1", itemIds: ["p1"], label: "Second"});
      assert.equal(Overlay.state().halo.label, "Second");
      fireReplace(makeProject({id: "pC"}));
      assert.equal(Overlay.state().halo, null, "2nd project switch clears re-armed halo (no one-shot leak)");
      Overlay.detach();
    } finally {
      if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
      if (prevNavCommon === undefined) delete globalThis.WaffleNavCommon; else globalThis.WaffleNavCommon = prevNavCommon;
    }
  }

  // ---- 6. Dock Agent built-in layout vs untouched Default layout
  {
    const def = Dock.builtin("default");
    assert.deepEqual(def.open, [], "Default layout keeps Agent closed at cold start");
    assert.equal(Dock.locate(def, "agent"), null);

    const agentLayout = Dock.builtin("agent");
    assert.equal(agentLayout.name, "Agent");
    assert.equal(Dock.locate(agentLayout, "agent").where, "left");
    assert.equal(agentLayout.sizes.left, 420);
    assert.equal(agentLayout.hide.right, true);
    assert.deepEqual(agentLayout.open, ["agent"]);
  }

  // ---- 7. WaffleToolSurface contract check on ai-ui.js (static contract probe for build return & API calls)
  {
    const fs = require("node:fs"), path = require("node:path");
    const uiSrc = fs.readFileSync(path.join(__dirname, "../../app/packages/ai-assistant/ai-ui.js"), "utf8");
    assert.match(uiSrc, /return\s+\{content,\s*footer:\s*composerWrap\}/, "buildSurface returns {content, footer}");
    assert.match(uiSrc, /setFooterHidden\(/, "uses ctx.setFooterHidden");
    assert.doesNotMatch(uiSrc, /setFooterVisible/, "no dead setFooterVisible calls");
    assert.match(uiSrc, /handle\.isOpen\(\)/, "uses handle.isOpen()");
    assert.doesNotMatch(uiSrc, /handle\.closed/, "no dead handle.closed reads");
  }

  console.log("agent-workbench ok");
});
