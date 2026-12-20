"use strict";
// A save of frozen revisions as the folder engine plans it, for tests/formats/revision-pack-journal.py: a saved project
// whose Rev A lives in one chunk pack that is mostly chunks no revision reads (as another build might leave it); Rev B
// is released, so the save writes a new pack, drops the old one from Rev A's setting (its file stays) and rewrites the
// manifest. Prints {before, after, request} (paths to base64 bytes, the host's commit request). Every manifest, before
// and after, names only packs that are present beside it.
for (const name of ["model", "source-file", "sexpr", "zip", "format-2-models", "zipjs-deflate", "translator-provenance", "format-2-codec", "format-2-upgrades", "format-2-units",
  "format-2-values", "format-2-model", "revisions", "folder-project-engine"]) require(require("./app-source-paths.cjs").appFile(name + ".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, RV = WaffleRevisions, E = WaffleFolderProjectEngine;
const b64 = bytes => Buffer.from(bytes).toString("base64");

(async () => {
  const p = Waffle.project("Sensor", []);
  p.id = "p1";
  const pcb = p.documents.find(d => d.kind === "pcb");
  for (let i = 0; i < 400; i++) pcb.items.push({id: "t" + i, kind: "track", points: [[i, 0], [i + 1, 1]], width: 0.15, layer: "Top", net: "N1"});
  RV.start(p, {letter: "A", date: "2026-12-01"});
  RV.freeze(p, {date: "2026-12-01", time: 1});
  const saved = M.fromEditor(p, {manifestPath: "Sensor.waffle"});
  const before = {};
  for (const {path, file} of saved.files) before[path] = F.serialize(file);
  for (const {path, bytes} of saved.assets) before[path] = bytes;
  // Rev A's pack, rewritten with as many chunks again that no revision reads.
  const [written] = M.manifest(saved.manifest).revisionPacks, live = M.revisionPackChunks(before[M.assetPath(written)], written);
  delete before[M.assetPath(written)];
  const dead = Object.fromEntries(Array.from({length: 200}, (_, i) => "r" + JSON.stringify(["unread " + i + " ".repeat(400)])).map(t => [RV.chunkHash(t), t]));
  const lines = Object.entries({...live, ...dead}).sort(([a], [b]) => a < b ? -1 : 1).map(([h, t]) => h + " " + t + "\n").join("");
  const packBytes = WaffleFormat2Models.encode(Buffer.from(lines));
  const packA = {byteLength: packBytes.length, mediaType: written.mediaType, sha256: F.sha256(packBytes)};
  before[M.assetPath(packA)] = packBytes;
  const root = M.parse(before["Sensor.waffle"]), row = [...root.records()].find(r => r.key === "boardRevision." + p.revisions[0].id);
  before["Sensor.waffle"] = F.serialize(F.edit(root, {put: [{...row, value: {...row.value, packs: [packA]}}]}));
  const hashesA = Object.keys({...live, ...dead});

  // Rev B, every track changed, released.
  RV.newFrom(p, null, {date: "2026-12-02"});
  for (const track of pcb.items) track.width = 0.25;
  RV.freeze(p, {date: "2026-12-02", time: 2});
  Object.assign(p.revisionStore, dead);
  const plan = RV.packPlan(p, [{ref: packA, hashes: hashesA}]);
  if (plan.drop.length !== 1 || !plan.chunks.length) throw Error("The case needs a dropped pack and a new one.");

  const engine = E.create(), manifestBytes = before["Sensor.waffle"];
  await engine.run({op: "manifest", record: {path: "Sensor.waffle", sha256: F.sha256(manifestBytes), bytes: manifestBytes}});
  const {documents, library, blobs, revisionStore, ...settings} = p; void documents; void library; void blobs; void revisionStore;
  const planned = await engine.run({op: "plan", changes: [], attachments: [], manifest: settings, revisions: plan});

  const after = {...before};
  for (const entry of planned.plan) {
    if (entry.remove) delete after[entry.path];
    else if (entry.data !== undefined) after[entry.path] = Buffer.from(entry.data, "base64");
    else if (entry.splice) {
      const old = Buffer.from(after[entry.path]), parts = [];
      let offset = 0;
      for (const edit of entry.splice.edits) { parts.push(old.subarray(offset, edit.offset), Buffer.from(edit.insert)); offset = edit.offset + edit.remove; }
      parts.push(old.subarray(offset));
      after[entry.path] = Buffer.concat(parts);
    } else throw Error("Unexpected plan entry " + entry.path);
  }
  const order = planned.plan.map(entry => entry.remove ? "remove " + entry.path : entry.path);
  if (order.length !== 2 || order[1] !== "Sensor.waffle" || !order[0].startsWith("assets/") || !after[M.assetPath(packA)] ||
      M.manifest(M.parse(after["Sensor.waffle"])).revisionPacks.some(ref => ref.sha256 === packA.sha256))
    throw Error("Unexpected plan: " + order.join(", "));
  // Each manifest lists only packs that are present beside it, and the saved revision reads back from them.
  for (const files of [before, after]) {
    const read = M.manifest(M.parse(files["Sensor.waffle"]));
    let store = {};
    for (const ref of read.revisionPacks) {
      if (!files[M.assetPath(ref)]) throw Error("A manifest lists a missing pack.");
      store = {...store, ...M.revisionPackChunks(files[M.assetPath(ref)], ref)};
    }
    for (const r of read.project.revisions) RV.designOf({...read.project, revisionStore: store}, r.id);
  }
  const encode = files => Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, b64(bytes)]));
  const request = {projectId: "p1", manifest: "Sensor.waffle",
    plan: planned.plan.map(entry => entry.remove ? {path: entry.path, expected: entry.expected, remove: true} :
      {...entry, expected: before[entry.path] ? F.sha256(before[entry.path]) : null})};
  process.stdout.write(JSON.stringify({before: encode(before), after: encode(after), order, request}));
})().catch(error => { console.error(error); process.exit(1); });
