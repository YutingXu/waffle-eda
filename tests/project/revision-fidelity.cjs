"use strict";
// A revision's snapshot is the design as a save would leave it (third review of #577), on every format-2 fixture:
//  - the snapshot's files are the saved files with the design's edits written as a save writes them (MCP's planner,
//    mcp/folder-save.js designFiles): nothing renumbered or rewritten that a save would not touch;
//  - Release, then Start from that revision, gives back the design exactly: every document, library, rule and setting
//    (rule IDs included), so a save after it leaves the folder's files byte-identical to a plain save;
//  - a design compares identical with its own revision, including forward-bytes (foreign numbers a full write refuses)
//    and future (a 2.2 project opened read-write).
// Run: node tests/project/revision-fidelity.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
for (const m of ["uuid-v7", "model", "source-file", "sexpr", "zip", "zipjs-deflate", "format-2-models", "translator-provenance", "format-2-codec", "format-2-upgrades",
  "format-2-units", "format-2-values", "format-2-model", "revisions", "proposal", "collab-crdt", "widget-fallback", "widget-catalogue", "sheet-widgets", "table-data",
  "table-format", "diff"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../../mcp/folder-save.js");
const F = WaffleFormat2, M = WaffleFormat2Model, RV = WaffleRevisions, P = WaffleProposal, Save = WaffleMCPFolderSave;
const ROOT = path.join(__dirname, "../fixtures/format-2");
const clone = v => JSON.parse(JSON.stringify(v));
const WINDOW = new Set(["revision", "revisions", "revisionStore", "revisionAssets", "revisionsUnavailable"]);
const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)).map(f => e.name + "/" + f) : [e.name]);

require("../support/async-suite.cjs")(async () => {
  const fixtures = JSON.parse(fs.readFileSync(path.join(ROOT, "projects.json"), "utf8"));
  const seen = [], opaqueSeen = [];
  for (const {directory, manifest} of fixtures) {
    const dir = path.join(ROOT, directory), files = new Map(walk(dir).map(f => [f, new Uint8Array(fs.readFileSync(path.join(dir, f)))]));
    const root = M.parse(files.get(manifest), {kind: "project"});
    if (root.readOnly) { seen.push(directory + " (read-only here: no release)"); continue; }
    const read = M.manifest(root), members = new Map();
    for (const ref of read.members) if (files.has(ref.path) && (F.documentSuffix[ref.kind] || ref.kind === "library" || ref.kind === "block"))
      members.set(ref.path, M.parse(files.get(ref.path), {kind: ref.kind, id: ref.id}));
    const opaque = new Map(read.members.filter(ref => ref.kind === "opaque" && files.has(ref.path)).map(ref => [ref.path, files.get(ref.path)]));
    const saved = {root, manifest: read, version: "fidelity", files: members, opaque};
    let before = M.projectOfFiles(files, manifest);
    if (read.releases.length) before.releaseDescriptors = M.releaseDescriptors(read.releases);
    before = clone(before); // (as a session holds it: plain JSON)
    // The chunks of a fixture's own revisions, as a folder session reads them.
    if (read.revisionPacks.length) {
      before.revisionStore = {};
      for (const ref of read.revisionPacks) Object.assign(before.revisionStore, M.revisionPackChunks(files.get(M.assetPath(ref)), ref));
    }
    RV.provideDesignFiles(p => Save.designFiles(saved, before, p, manifest));
    try {
      const p = clone(before);
      if (!RV.working(p) || RV.locked(p)) RV.newFrom(p, null, {letter: RV.nextLetter(p)});
      // The snapshot of the design as saved is the saved files (the manifest less its history rows and with the
      // revision record it is frozen as).
      const own = RV.snapshot(p, RV.frozenDesign(p, "2026-12-20"));
      for (const f of own.files) if (f.path !== manifest) assert.deepEqual(Buffer.from(f.bytes), Buffer.from(files.get(f.path)), directory + ": " + f.path + " is the saved file");
      // No part of the design is left out: every member, of a kind this build knows or not (opaque, carried as saved).
      const held = new Set(own.files.map(f => f.path));
      for (const ref of read.members) if (ref.kind !== "import-index" && files.has(ref.path)) assert.ok(held.has(ref.path), directory + ": the snapshot holds " + ref.path);
      if (opaque.size) opaqueSeen.push(directory + " (" + [...opaque.keys()].join(", ") + ")");
      const entry = RV.freeze(p, {date: "2026-12-20", time: 1});
      // It compares identical with the working design.
      const c = RV.compare(p, entry.id, "working");
      assert.ok(WaffleDiff.compare(c.before, c.after, {validate: false, geometry: false}).summary.identical, directory + ": a revision compares identical with its design");
      // Start from it: the design comes back exactly, so a save writes only the revision records.
      RV.newFrom(p, entry.id, {letter: RV.nextLetter(p)});
      const restored = clone(p);
      for (const k of WINDOW) { if (before[k] === undefined) delete restored[k]; else restored[k] = before[k]; }
      const ops = P.diff(before, restored);
      if (ops.length && process.env.FIDELITY_TRACE) console.log(directory, JSON.stringify(ops).slice(0, 600));
      assert.deepEqual(ops.map(o => o.target + " " + (o.path || []).join(".") + " " + (o.id || "")), [], directory + ": Start from gives the design back exactly");
      assert.deepEqual(Save.plan(saved, before, restored, manifest, ops), [], directory + ": and a save after it writes nothing else");
      // Several drafts: park the open draft (a new draft), then open it again: the design is back exactly.
      if (RV.switchTo) {
        const q = clone(before);
        if (!RV.working(q) || RV.locked(q)) RV.newFrom(q, null, {letter: RV.nextLetter(q)});
        const parked = RV.working(q).letter;
        RV.newFrom(q, null, {});
        RV.switchTo(q, parked);
        const back = clone(q);
        for (const k of WINDOW) { if (before[k] === undefined) delete back[k]; else back[k] = before[k]; }
        assert.deepEqual(P.diff(before, back).map(o => o.target + " " + (o.path || []).join(".") + " " + (o.id || "")), [], directory + ": a draft parked and opened again is the design exactly");
      }
      seen.push(directory);
    } finally { RV.provideDesignFiles(null); }
  }
  for (const name of ["forward-bytes", "future", "workshop", "notebook", "query-parameter"]) assert.ok(seen.includes(name), name + " is covered");
  assert.ok(opaqueSeen.some(x => x.startsWith("future")), "a fixture with an opaque member is covered: " + opaqueSeen.join("; "));
  console.log("revision-fidelity: ok (" + seen.join(", ") + ")");
}, {exit: true});
