"use strict";
const {assert, eq, deq, ok, load, utf8, str, fileText, makeRec, applySplices, errCode, readFixture, openFolder} = require("../support/format2-test.cjs");
load("source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "folder-project-engine");
const M = WaffleFormat2Model, E = WaffleFolderProjectEngine, root = "Forward.waffle", sheet = "Sensor.wsch", library = "libraries/Probe.wlib";
const fixtures = new Map([root, sheet, library].map(f => [f, readFixture("format-2/forward-bytes", f)]));

require("../support/async-suite.cjs")(async () => {
  const storage = new Map(fixtures), engine = E.create(), {root: manifest, owners, refs} = await openFolder(root, p => storage.get(p), engine);
  deq([manifest.project.atriumCompat, (await engine.run({op: "plan", changes: [], attachments: [], manifest: manifest.project})).plan], [undefined, []]);
  for (const [name, src] of storage) eq(fileText(M.parse(utf8(src))), src, name);
  const before = owners.get(sheet), [sense] = before.items, lib = owners.get(library), opaqueId = JSON.parse(storage.get(sheet).split("\n")[3]).id;
  deq([before.items.length, M.parse(storage.get(sheet)).isOpaque(opaqueId), M.dependencies(M.parse(storage.get(sheet))), sense.text, sense.futureMeter.range, lib.symbol.pins[0].x],
    [1, true, [], "SENSE", undefined, 1]);
  assert.throws(() => M.parse(storage.get(sheet).replace("[1000000,2000000]", "[1e6,2000000]")), e => e?.code === "invalid-format" && /exact safe integer/.test(e.message));
  assert.throws(() => M.parse(storage.get(sheet).replace('"step":1.20', '"step":1.20,"\\u0073tep":1.20')), /duplicate key/);
  async function apply(changes, man) {
    const packet = await engine.run({op: "plan", changes, attachments: [], ...(man ? {manifest: man} : {})}), hashes = {};
    for (const t of packet.plan) {
      const old = makeRec(t.path, storage.get(t.path)); eq(t.expected, old.sha256); ok(t.splice);
      storage.set(t.path, applySplices(old.bytes, t.splice.edits)); hashes[t.path] = makeRec(t.path, storage.get(t.path)).sha256;
    }
    eq(await engine.run({op: "accepted", token: packet.token, hashes}), true); return packet;
  }
  const sheetChange = put => ({id: refs.get(sheet).id, kind: "schematic", put, remove: []});
  await assert.rejects(engine.run({op: "plan", changes: [sheetChange([{...sense, "x-sensor": {w: 5}}])], attachments: []}), /extension value requires/);
  await assert.rejects(engine.run({op: "plan", changes: [{...sheetChange([]), remove: [opaqueId]}], attachments: []}), errCode("read-only-format"));
  const change = await apply([sheetChange([{...sense, text: "CALIBRATED"}])]);
  deq([change.plan.map(t => t.path), change.metrics.rowsEncoded, change.metrics.unrelatedVisits, storage.get(sheet),
    (await openFolder(root, p => storage.get(p))).owners.get(sheet).items.map(i => i.text)],
  [[sheet], 1, 0, fixtures.get(sheet).replace('"text":"SENSE"', '"text":"CALIBRATED"'), ["CALIBRATED"]]);
  await apply([sheetChange([sense])]); eq(storage.get(sheet), fixtures.get(sheet));
  const settings = {...before, grid: 2.54, sheet: {...before.sheet, size: "A3"}}; delete settings.items;
  await apply([{...sheetChange([]), settings}]); eq(storage.get(sheet), fixtures.get(sheet).replace('"size":"A4"', '"size":"A3"').replace('"grid":1270000', '"grid":2540000'));
  const draft = structuredClone(lib); draft.symbol.pins[0].x = 2;
  await apply([{id: refs.get(library).id, kind: "library", owner: draft, put: [], remove: []}], {...manifest.project, parameters: {Sensor: "PT1000"}});
  deq([storage.get(library), storage.get(root)], [fixtures.get(library).replace('"x":1000000', '"x":2000000'), fixtures.get(root).replace('"Sensor":"PT100"', '"Sensor":"PT1000"')]);
  const copied = await engine.run({op: "copy", original: root, manifest: "Reopened.waffle", files: [...storage].map(([n, s]) => makeRec(n, s)), plan: []});
  for (const t of copied) eq(str(E.bytesOf(t)), storage.get(t.path === "Reopened.waffle" ? root : t.path));
  storage.set("Reopened.waffle", storage.get(root)); const re = await openFolder("Reopened.waffle", p => storage.get(p));
  deq([re.root.project.parameters, re.owners.get(library).symbol.pins[0].x], [{Sensor: "PT1000"}, 2]);
  console.log("format-2-forward-bytes: physical manifest, sheet and library preserve opaque UTF-8 on scoped edit, inverse and re-open");
});
