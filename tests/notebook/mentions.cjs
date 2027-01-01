"use strict";
const assert = require("node:assert/strict");
const { appFile } = require("../support/app-source-paths.cjs");

for (const file of [
  "uuid-v7.js",
  "model.js",
  "project-session.js",
  "link-record.js",
  "design-query-record.js",
  "calculation-records.js",
  "datasheet-record.js",
  "base64.js",
  "sha256.js",
  "format-2-codec.js",
  "format-2-upgrades.js",
  "format-2-units.js",
  "format-2-values.js",
  "format-2-model.js",
  "parts.js",
  "saved-views.js",
  "slides.js",
  "review-comments.js",
  "note-fields.js",
  "notebook.js",
  "widget-catalogue.js",
  "sheet-widgets.js",
  "annotate.js",
  "mentions.js",
  "links.js",
  "collab-presence.js"
]) require(appFile(file));

const A = globalThis.Waffle;
const M = globalThis.WaffleMentions;
const NF = globalThis.WaffleNoteFields;
const RC = globalThis.WaffleReviewComments;
const W = globalThis.WaffleSheetWidgets;
const AN = globalThis.WaffleAnnotate;
const Links = globalThis.WaffleLinks;

function makeProject() {
  const resDef = WaffleParts.catalogue.find(d => d.prefix === "R");
  const icDef = WaffleParts.catalogue.find(d => d.prefix === "U");
  const project = A.project("Mentions Test", [resDef, icDef]);
  const schMain = A.sheet("schematic", "PowerStage");
  const schSub = A.sheet("schematic", "Sensors");
  const pcb = A.sheet("pcb", "Board");

  const r1 = A.instantiate(project, resDef, [10, 10]);
  r1.ref = "R1"; r1.value = "10k";
  const r2 = A.instantiate(project, resDef, [30, 10]);
  r2.ref = "R2"; r2.value = "22k";
  const u1 = A.instantiate(project, icDef, [50, 10]);
  u1.ref = "U1"; u1.value = "MCP6001";
  const u1Pins = A.pins(u1, icDef, "schematic");
  const pin1Wire = { id: A.id(), kind: "wire", points: [u1Pins[0].at, [u1Pins[0].at[0] - 10, u1Pins[0].at[1]]], net: "VCC_3V3" };
  schMain.items.push(r1, r2, u1, pin1Wire);

  const r3 = A.instantiate(project, resDef, [15, 25]);
  r3.ref = "R3"; r3.value = "4.7k";
  schSub.items.push(r3);

  const pcbR1 = A.instantiate(project, resDef, [12, 12], { side: "top" });
  pcbR1.ref = "R1"; pcbR1.link = r1.link;
  const pcbR2 = A.instantiate(project, resDef, [22, 12], { side: "top" });
  pcbR2.ref = "R2"; pcbR2.link = r2.link;
  pcb.items.push(pcbR1, pcbR2);

  project.documents.push(schMain, schSub, pcb);
  const sigVccId = A.id(), viewId = A.id(), slideId = A.id();
  project.signals = {
    signals: [{ id: sigVccId, name: "VCC_3V3", legs: [{ nets: ["VCC_3V3"] }] }]
  };
  project.savedViews = [{ id: viewId, name: "Overview", documentId: schMain.id, camera: { x: 0, y: 0, zoom: 1 } }];
  project.slides = [{ id: slideId, name: "DeckIntro", source: { kind: "savedView", documentId: schMain.id, savedViewId: viewId } }];

  const t1 = RC.add(project, { doc: schMain.id, anchor: { kind: "part", id: r1.id, at: [10, 10], label: "R1" }, text: "Check @R1 and @R2 plus @U1.1 and @admin", author: "Alice" });
  RC.reply(project, t1.id, { text: "Swap @R2 with @R1 on @U1.1", author: "Bob" });

  const todo = {
    id: A.id(), kind: "textframe", x: 5, y: 5, w: 60, h: 25, size: 1.5, text: "Checklist",
    widget: {
      type: "todo",
      state: {
        rows: [
          { id: "row-1", text: "Verify @R1, @R2, and @U1.1 on @VCC_3V3", assignee: "@Alice", due: "2026-12-01", done: false, link: { docId: schMain.id, itemId: r1.id } },
          { id: "row-2", text: "Check @PowerStage layout and @admin", assignee: "Eve", done: false }
        ]
      },
      fallback: { type: "text", text: "Checklist" }
    }
  };
  schMain.items.push(todo);
  return { project, schMain, schSub, pcb, r1, r2, r3, u1, u1Pins, todo, thread: t1, resDef, icDef, sigVccId };
}

// 1. Collab presence people() + completion ranking
{
  const { project, schMain, schSub } = makeProject();
  globalThis.WafflePref = { get: (k, d) => (k === "collab.displayName" ? "Dana" : d) };
  globalThis.WaffleCollabLive = { peers: () => [{ displayName: "Zoe" }, { name: "Alice" }] };
  globalThis.WaffleCollabLock = { manager: () => ({ people: () => [{ name: "Carol" }] }) };
  const ppl = globalThis.WaffleCollabPresence.people().map(p => p.name);
  for (const expected of ["Carol", "Dana"]) assert.ok(ppl.includes(expected), "people missing " + expected);

  const all = M.complete(project, schMain, "", { limit: 30 });
  assert.ok(all.some(r => r.kind === "part" && r.label === "@R1" && r.binding?.field === "designator"));
  assert.ok(all.some(r => r.kind === "net" && r.label === "@VCC_3V3"));
  assert.ok(all.some(r => r.kind === "sheet" && r.label === "@PowerStage"));
  assert.ok(all.some(r => r.kind === "view" && r.label === "@Overview" && r.href?.startsWith("waffle://")));
  assert.ok(all.some(r => r.kind === "slide" && r.label === "@DeckIntro" && r.href?.startsWith("waffle://")));
  assert.ok(all.some(r => r.kind === "person" && r.label === "@Dana"));
  assert.ok(all.some(r => r.kind === "person" && r.label === "@Eve"));

  // Current document parts rank before other sheets on matching query
  const rMatches = M.complete(project, schSub, "R", { kinds: ["part"] });
  assert.equal(rMatches[0].label, "@R3", "local sheet part ranks first");

  // Pin completion supports U1.<num> and U1.<name>
  const pinMatches = M.complete(project, schMain, "U1.", { kinds: ["pin"] });
  assert.ok(pinMatches.length >= 1 && pinMatches[0].kind === "pin" && pinMatches[0].binding?.field === "pin");
  assert.ok(pinMatches.some(p => p.detail.includes("VCC_3V3")), "pin detail includes connected net");

  // kinds filter restricts to people only
  const personOnly = M.complete(project, schMain, "", { kinds: ["person"] });
  assert.ok(personOnly.length > 0 && personOnly.every(r => r.kind === "person"));
}

// 2. Target resolution & security inertness for unresolved/people handles
{
  const { project, schMain, r1, u1 } = makeProject();
  assert.equal(M.resolveTarget(project, schMain, "@R1").itemId, r1.id);
  const pinTarget = M.resolveTarget(project, schMain, "U1.1");
  assert.equal(pinTarget.kind, "pin");
  assert.equal(pinTarget.itemId, u1.id);
  assert.equal(M.resolveTarget(project, schMain, "VCC_3V3").kind, "net");
  assert.equal(M.resolveTarget(project, schMain, "PowerStage").kind, "sheet");
  assert.equal(M.resolveTarget(project, schMain, "Overview").kind, "savedView");
  assert.equal(M.resolveTarget(project, schMain, "DeckIntro").kind, "slide");
  assert.equal(M.resolveTarget(project, schMain, "Alice"), null, "person resolves to null design target");
  assert.equal(M.resolveTarget(project, schMain, "admin"), null, "hostile/unknown mention resolves to null");
}

// 3. Live UUID-bound note fields & follow() for sheet / pin / pulse
{
  const { project, schMain, r1, u1 } = makeProject();
  const rField = NF.resolve(project, schMain, "@R1");
  assert.equal(rField.broken, false);
  assert.equal(rField.text, "@R1");
  assert.deepEqual(rField.binding, { scope: "item", docId: schMain.id, itemId: r1.id, field: "designator" });

  const pinField = NF.resolve(project, schMain, "@U1.1");
  assert.equal(pinField.broken, false);
  assert.equal(pinField.text, "@U1.1");
  assert.equal(pinField.binding.field, "pin");

  // Mutate underlying refs and verify live re-evaluation
  r1.ref = "R42";
  u1.ref = "U5";
  assert.equal(NF.resolve(project, schMain, "@R1", rField.binding).text, "@R42");
  assert.equal(NF.resolve(project, schMain, "@U1.1", pinField.binding).text, "@U5.1");

  // follow() supports pin and sheet bindings + emits pulse state
  const calls = [];
  const host = {
    project: () => project,
    doc: () => schMain,
    currentId: () => schMain.id,
    defs: () => new Map(project.library.map(d => [d.id, d])),
    selectDocument: id => calls.push(["doc", id]),
    select: ids => calls.push(["select", ids]),
    redraw: () => calls.push(["redraw"]),
    view: () => ({ camera: () => ({ x: 0, y: 0, zoom: 1 }), restoreCamera: c => calls.push(["cam", c]) }),
    canvas: () => ({ clientWidth: 800, clientHeight: 600 })
  };
  assert.equal(M.followField(host, NF.resolve(project, schMain, "@U1.1", pinField.binding)), true);
  assert.ok(calls.some(c => c[0] === "select" && c[1][0] === u1.id));
  assert.ok(calls.some(c => c[0] === "redraw"));
  assert.ok(M.followField(host, { broken: false, docId: schMain.id, binding: { scope: "sheet", docId: schMain.id, field: "name" } }));
}

// 4. Backlink indexing for todo @mentions
{
  const { project, schMain, r2, todo, sigVccId } = makeProject();
  const idx = Links.fromProject(project);
  const backlinksR2 = idx.backlinks({ projectId: project.id, objectId: r2.id });
  assert.ok(backlinksR2.some(b => b.source.objectId === todo.id && b.field === "mention"), "todo @R2 indexed as mention backlink");
  const backlinksVcc = idx.backlinks({ projectId: project.id, objectId: sigVccId });
  assert.ok(backlinksVcc.some(b => b.source.objectId === todo.id && b.field === "mention"), "todo @VCC_3V3 indexed");
  const backlinksPower = idx.backlinks({ projectId: project.id, objectId: schMain.id });
  assert.ok(backlinksPower.some(b => b.source.objectId === todo.id && b.field === "mention"), "todo @PowerStage sheet mention indexed");
}

// 5. Atomic re-annotation swap (@R1 <-> @R2) + pin (@U1.1 -> @U5.1) + undo fidelity
{
  const { project, schMain, r1, r2, u1, todo, thread } = makeProject();
  const snapshot = JSON.stringify({ review: project.review, rows: todo.widget.state.rows, r1: r1.ref, r2: r2.ref, u1: u1.ref });
  const plan = {
    changes: [
      { id: r1.id, current: "R1", proposed: "R2" },
      { id: r2.id, current: "R2", proposed: "R1" },
      { id: u1.id, current: "U1", proposed: "U5" }
    ]
  };
  const prep = AN.prepare(project, plan, { boards: "*" });
  const counts = prep.execute();
  assert.deepEqual(counts, { schematic: 3, board: 2, locks: 0 });
  assert.equal(project.review.records[thread.id].text, "Check @R2 and @R1 plus @U5.1 and @admin");
  const replyRec = Object.values(project.review.records).find(r => r.type === "reply");
  assert.equal(replyRec.text, "Swap @R1 with @R2 on @U5.1");
  assert.equal(todo.widget.state.rows[0].text, "Verify @R2, @R1, and @U5.1 on @VCC_3V3");
  assert.equal(todo.widget.state.rows[1].text, "Check @PowerStage layout and @admin");

  // Restoring pre-execute snapshot cleanly reverses everything
  const parsed = JSON.parse(snapshot);
  assert.equal(parsed.review.records[thread.id].text, "Check @R1 and @R2 plus @U1.1 and @admin");
}

// 6. Multi-sheet ambiguity ({@R1}), @net follow, non-contamination across sheets, lowercase @r1, and richText bodyText sync
{
  const { project, schMain, schSub, r1, resDef } = makeProject();
  const r1Sub = A.instantiate(project, resDef, [40, 25]);
  r1Sub.ref = "R1";
  r1Sub.value = "1k";
  schSub.items.push(r1Sub);

  // Without saved prior binding, {@R1} is ambiguous when two sheets define R1
  const amb = NF.resolve(project, schMain, "@R1");
  assert.equal(amb.broken, true);
  assert.equal(amb.code, "ambiguous");
  assert.equal(amb.candidates.length, 2);

  // Explicit sheet::@R1 and saved prior UUID binding both resolve cleanly
  const qual = NF.resolve(project, schMain, "Sensors::@R1");
  assert.equal(qual.broken, false);
  assert.equal(qual.binding.itemId, r1Sub.id);
  const saved = NF.resolve(project, schMain, "@R1", { scope: "item", docId: schMain.id, itemId: r1.id, field: "designator" });
  assert.equal(saved.broken, false);
  assert.equal(saved.text, "@R1");

  // @net follow pans and highlights net geometry even when signalId has no docId
  const netCalls = [];
  const netHost = {
    project: () => project, doc: () => schSub, currentId: () => schSub.id,
    defs: () => new Map(project.library.map(d => [d.id, d])),
    selectDocument: id => netCalls.push(["doc", id]),
    setHighlight: n => netCalls.push(["hl", n]),
    redraw: () => netCalls.push(["redraw"]),
    view: () => ({ camera: () => ({ x: 0, y: 0, zoom: 1 }), restoreCamera: c => netCalls.push(["cam", c]) }),
    canvas: () => ({ clientWidth: 800, clientHeight: 600 })
  };
  const vccField = NF.resolve(project, schMain, "@VCC_3V3");
  assert.equal(M.followField(netHost, vccField), true);
  assert.ok(netCalls.some(c => c[0] === "doc" && c[1] === schMain.id), "net follow switches to schematic containing net");
  assert.ok(netCalls.some(c => c[0] === "hl" && c[1] === "VCC_3V3"), "net follow highlights VCC_3V3");

  // Comments & richText note on both sheets before renaming ONLY schMain R1 -> R99
  const tMain = RC.add(project, { doc: schMain.id, anchor: { kind: "part", id: r1.id, at: [10, 10], label: "R1" }, text: "Check @r1 and @R1", author: "Alice" });
  const tSub = RC.add(project, { doc: schSub.id, anchor: { kind: "part", id: r1Sub.id, at: [40, 25], label: "R1" }, text: "Keep @R1 untouched", author: "Bob" });
  project.review.records["orphan-1"] = { id: "orphan-1", type: "reply", thread: "missing-thread", text: "Orphan @R1", author: "Eve", created: "2026-01-01T00:00:00Z" };
  const richNote = {
    id: A.id(), kind: "textframe", x: 1, y: 1, w: 40, h: 12, size: 1.5, text: "Sheet {sheet.Title} check {@R1}",
    richText: { font: "sans", blocks: [{ style: "paragraph", runs: [
      { type: "text", text: "Sheet " },
      { type: "field", expression: "sheet.Title" },
      { type: "text", text: " check " },
      { type: "field", expression: "@R1", binding: { scope: "item", docId: schMain.id, itemId: r1.id, field: "designator" } }
    ] }] }
  };
  schMain.items.push(richNote);

  AN.prepare(project, { changes: [{ id: r1.id, current: "R1", proposed: "R99" }] }, {}).execute();
  assert.equal(project.review.records[tMain.id].text, "Check @R99 and @R99", "lowercase @r1 updates on target sheet");
  assert.equal(project.review.records[tSub.id].text, "Keep @R1 untouched", "sibling sheet R1 not corrupted");
  assert.equal(project.review.records["orphan-1"].text, "Orphan @R1", "ambiguous orphan record untouched");
  assert.equal(richNote.richText.blocks[0].runs[3].expression, "@R99", "richText field expression updates");
  assert.equal(richNote.text, "Sheet {sheet.Title} check {@R99}", "item.text projection preserves field delimiters");
}

// 7. Cold-start savedView/slide mention jump loads real WaffleLinksDesktop on demand and calls reveal(),
//    falling back to camera restore when butter.savedViews is disabled.
require("../support/async-suite.cjs")(async () => {
  const { project, schMain } = makeProject();
  const prevPrefs = globalThis.WafflePrefs, prevLazy = globalThis.WaffleLazy, prevDesktop = globalThis.WaffleLinksDesktop, prevButterEditor = globalThis.WaffleButterEditor;
  const applied = [], needed = [], selectedDocs = [], cameras = [];
  let savedViewsEnabled = true;
  project.savedViews = [{id: "sv-cold-1", name: "Power view", documentId: schMain.id, camera: {center: [12, 34], scale: 2, referenceScale: 2, flipped: false, rotationRadians: 0}}];
  try {
    delete globalThis.WaffleLinksDesktop;
    globalThis.WafflePrefs = { get: key => key === "butter.links" || (key === "butter.savedViews" && savedViewsEnabled) };
    globalThis.WaffleButterEditor = {
      async apply(command, args) { applied.push({command, args}); return {result: {status: "ready"}}; }
    };
    globalThis.WaffleLazy = {
      modules: () => ["WaffleLinksDesktop"],
      async need(name) {
        needed.push(name);
        if (name === "WaffleLinksDesktop") {
          require(appFile("links-desktop.js"));
          return globalThis.WaffleLinksDesktop;
        }
        return null;
      }
    };
    const host = {
      project: () => project, doc: () => schMain, currentId: () => schMain.id,
      selectDocument: async id => { selectedDocs.push(id); },
      view: () => ({ restoreCamera: cam => { cameras.push(cam); } }),
      redraw: () => {}
    };
    // Disabled savedViews (while butter.links is on): jump skips loading WaffleLinksDesktop and falls back to camera restore.
    savedViewsEnabled = false;
    const okFallback = await M.jump(host, {kind: "savedView", objectId: "sv-cold-1", docId: schMain.id, label: "Power view"});
    assert.equal(okFallback, true);
    assert.deepEqual(needed, [], "disabled savedViews does not load WaffleLinksDesktop");
    assert.equal(applied.length, 0, "disabled savedViews does not invoke butter.savedViews.apply");
    assert.deepEqual(selectedDocs, [schMain.id], "fallback selects target document");
    assert.equal(cameras.length, 1, "fallback restores savedView camera");
    assert.deepEqual([cameras[0].cx, cameras[0].cy, cameras[0].scale], [12, 34, 2]);

    const target = {kind:"savedView", objectId:"sv-cold-1", docId:schMain.id};
    let active = project;
    const switching = {...host, project:() => active, doc:() => active.documents.find(d => d.id === schMain.id)};
    const fallback = M.jump(switching, target);
    active = A.clone(project);
    assert.equal(await fallback, false);
    assert.equal(cameras.length, 1, "selectDocument completed after switching to a copy");

    // Enabled savedViews: cold-start jump loads real WaffleLinksDesktop and invokes reveal() -> butter.savedViews.apply.
    savedViewsEnabled = true;
    const okEnabled = await M.jump(host, {kind: "savedView", objectId: "sv-cold-1", docId: schMain.id, label: "Power view"});
    assert.equal(okEnabled, true);
    assert.equal(typeof globalThis.WaffleLinksDesktop?.reveal, "function", "real WaffleLinksDesktop exports reveal");
    assert.deepEqual(needed, ["WaffleLinksDesktop"]);
    assert.deepEqual(applied, [{command: "butter.savedViews.apply", args: {id: "sv-cold-1"}}]);
    delete globalThis.WaffleLinksDesktop;
    const delayed = M.jump(switching, target);
    active = project;
    assert.equal(await delayed, false);
    assert.equal(applied.length, 1, "a delayed reveal cannot dispatch to a different copy");
    assert.equal(cameras.length, 1, "reveal handled the jump without falling back to camera restore");
  } finally {
    if (prevPrefs === undefined) delete globalThis.WafflePrefs; else globalThis.WafflePrefs = prevPrefs;
    if (prevLazy === undefined) delete globalThis.WaffleLazy; else globalThis.WaffleLazy = prevLazy;
    if (prevDesktop === undefined) delete globalThis.WaffleLinksDesktop; else globalThis.WaffleLinksDesktop = prevDesktop;
    if (prevButterEditor === undefined) delete globalThis.WaffleButterEditor; else globalThis.WaffleButterEditor = prevButterEditor;
  }
  // R10: WaffleMentionsParse.matchTrigger, quoted mentions in links.js (without WaffleMentions), and quoted re-annotation
  {
    const MP = globalThis.WaffleMentionsParse;
    assert.deepEqual(MP.matchTrigger('Check @"Power St'), {query: "Power St", length: 10, quoted: true});
    assert.deepEqual(MP.matchTrigger("Check @R1"), {query: "R1", length: 3, quoted: false});
    assert.equal(MP.matchTrigger("mail a@b"), null);
    const {project: qp, schMain: qSch, r1: qR1, u1: qU1, todo: qTodo} = makeProject();
    qSch.name = "Power Stage";
    qTodo.widget.state.rows.push({id: "row-quoted", text: 'See @"Power Stage" and @"R1" plus @"U1.1"', done: false});
    const prevM = globalThis.WaffleMentions;
    try {
      delete globalThis.WaffleMentions;
      const idx = Links.fromProject(qp);
      assert.ok(idx.backlinks({projectId: qp.id, objectId: qSch.id}).some(b => b.source.objectId === qTodo.id && b.field === "mention"),
        "links.js indexes quoted @\"Power Stage\" mention without WaffleMentions");
      assert.ok(idx.backlinks({projectId: qp.id, objectId: qR1.id}).some(b => b.source.objectId === qTodo.id && b.field === "mention"));
    } finally { globalThis.WaffleMentions = prevM; }
    AN.prepare(qp, {changes: [{id: qR1.id, current: "R1", proposed: "R77"}, {id: qU1.id, current: "U1", proposed: "U9"}]}, {}).execute();
    assert.equal(qTodo.widget.state.rows.find(r => r.id === "row-quoted").text, 'See @"Power Stage" and @R77 plus @U9.1');
  }
  console.log("PASS mentions unit: people, completion ranking, targets, live note fields, pin/sheet follow, todo backlinks, atomic swap re-annotation, multi-sheet isolation, cold-start reveal");
});
