"use strict";
const {eq, deq, ok, loadFormat2, makeRec, readFixtureBytes} = require("../support/format2-test.cjs");
const {F, M, E, I, Z} = loadFormat2("revisions", "zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models", "format-2-closure",
  "folder-project-engine", "import-sidecars", "project-archive", "step-import");
const manifest = "Instrument.waffle", version = "6079a174015d0392a30cfb55e0dbb8d6f17e33eab740ba5850c5857998febf87";
const read = name => readFixtureBytes("format-2/instrument", name), utf8 = new TextDecoder("utf-8", {fatal: true});

require("../support/async-suite.cjs")(async () => {
  const root = M.parse(read(manifest)), engine = E.create(), project = await engine.run({op: "manifest", record: makeRec(manifest, read(manifest))});
  const byKind = k => project.members.find(r => r.kind === k), scoped = ref => engine.run({op: "owner", record: makeRec(ref.path, read(ref.path)), ref});
  const sheet = byKind("schematic"), board = byKind("pcb"), schematic = await scoped(sheet), pcb = await scoped(board);
  const image = schematic.owner.items.find(i => i.id === "inspection").asset, [orig, alias, missing] = pcb.owner.bodyModels;
  const raw = WaffleFormat2Models.decode(read(M.modelPath(orig.model)), orig.model), [{snapshot, value: release}] = M.manifest(root).releases;
  const frozen = M.snapshot(M.parse(read(M.assetPath(snapshot)))), archived = k => M.parse(read(frozen.members.find(m => m.fileKind === k).path)), frozenPcb = M.document(archived("pcb"));
  deq([project.entry, (await engine.run({op: "plan", changes: [], attachments: []})).plan, image.byteLength, F.sha256(read(M.assetPath(image))),
    alias.model, missing.file, Object.hasOwn(missing, "model"), Array.from(raw), release.letter, project.project.revision.letter,
    frozenPcb.items.find(i => i.kind === "part").value, pcb.owner.items.find(i => i.kind === "part").value, M.library(archived("library")).footprint.pads[0].w,
    (await scoped(byKind("library"))).owner.footprint.pads[0].w, frozenPcb.bodyModels, M.document(archived("schematic")).items.find(i => i.id === "inspection").asset],
  [sheet.id, [], 82, image.sha256, orig.model, "optional-cover.step", false, Array.from(readFixtureBytes("mcad", "tray.step")), "A", "B",
    "Meter", "Calibrated", 1, 1.25, pcb.owner.bodyModels, image]);
  ok(WaffleSTEPImport.tessellate(utf8.decode(raw)).parts.reduce((n, p) => n + p.indices.length, 0) > 0);

  const ref = byKind("import-index"), binding = I.parse(read(ref.path), ref), [proof] = I.exportProvenance(I.restore(binding)).precision.rows;
  const saved = M.parse(read(board.path)).get(proof.id), key = {owner: board.id, id: saved.id, recordKind: saved.kind, property: "/angle", unit: "nanodeg", value: saved.angle};
  deq([M.restoreResidual(key, proof), M.restoreResidual({...key, value: saved.angle + 1}, proof)], [{unit: "nanodeg", numerator: "60617283947", denominator: "5"}, null]);
  ok(utf8.decode(await I.verified(read(I.logical(binding.inputs[0].sha256)), binding.inputs[0])).includes("12.1234567894"));

  const closure = await Z.verifyClosure({manifestPath: manifest, read}), zip = Z.zipDirectory((await Z.archive({...closure, read})).bytes);
  const unpacked = await Z.extract(zip, (await zip.projects())[0], Z.verifyClosure), names = [manifest, I.IGNORE, ...closure.members.map(m => m.path)].sort();
  deq([closure.version, closure.members.length, unpacked.version, [...unpacked.files.keys()].sort()], [version, 12, version, names]);
  for (const name of names) eq(F.sha256(unpacked.files.get(name)), F.sha256(read(name)), name);
  console.log("format-2-mixed: 14 exact ZIP members, original image and STEP, two aliases, frozen A and verified source precision");
});
