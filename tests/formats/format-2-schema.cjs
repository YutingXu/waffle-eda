"use strict";
const {assert, eq, deq, ok: assertOk, loadFormat2, readFixture, jsonLines, loadSchema} = require("../support/format2-test.cjs");
const {F, M, I} = loadFormat2("import-sidecars"), {schema, checkSchema, nativeRowSchema, ok, bad} = loadSchema();
const bytes = (dir, file) => readFixture("format-2", dir, file);

let files = 0, count = 0, opaque = 0;
{
  const pending = JSON.parse(readFixture("format-2/projects.json")).map(({directory, manifest}) => ({directory, member: manifest})), seen = new Set();
  while (pending.length) {
    const {directory, member, archived, sidecar} = pending.pop(), key = directory + "/" + member; if (seen.has(key)) continue; seen.add(key);
    const text = bytes(directory, member), rows = jsonLines(text), header = rows[0];
    const file = sidecar ? (I.parse(text), {header, isOpaque: () => false}) : M.parse(text, {opaque: true});
    rows.forEach((row, i) => {
      const profile = nativeRowSchema(schema, file, row, i === 0); if (profile.$ref.endsWith("/opaqueRecord")) opaque++;
      deq(checkSchema(row, profile), [], key + ":" + (i + 1)); count++;
    });
    if (!sidecar) for (const ref of M.dependencies(file, {archived}))
      if (ref.kind !== "model" && ref.kind !== "asset") pending.push({directory, member: ref.path, archived: ref.kind === "archived", sidecar: ref.kind === "import-index"});
  }
  files = seen.size; assertOk(files >= 30 && count >= 150 && opaque > 0, [files, count, opaque].join("/"));
}
{
  const id = "019ab000-0000-7000-8abc-000000000001"; ok(id, "uuidV7");
  for (const inv of [id.toUpperCase(), id.replace("-7000-", "-4000-"), id.replace("-8abc-", "-cabc-")]) bad(inv, "uuidV7");
  for (const kind of [...Object.keys(F.documentSuffix), "library"]) {
    const legacy = {kind, formatVersion: F.FORMAT, id: "old-id", ...(kind === "library" ? {name: "Probe"} : {})}, produced = F.create({...legacy, id}).header;
    ok(legacy, "header"); bad(legacy, "amendedOwnerHeader"); ok(produced, "amendedOwnerHeader");
    deq([produced.requires, M.parse(F.canonical(legacy) + "\n").header.requires], [[], undefined]);
  }
  const track = jsonLines(bytes("workshop", "Board.wpcb")).find(r => r.kind === "track"), pin = {kind: "pin", id: "p", value: {number: "1", x: 0, y: 10000}};
  for (const [r, t] of [[track, "pcbRecord"], [pin, "libraryRecord"], [{...track, arc: {kind: "arc", c: [0, 0], r: 1000, start: 0, sweep: -90e9}}, "pcbRecord"],
    [{kind: "pad", id: "p", value: {x: 0, y: 0, w: 1, h: 1}}, "libraryRecord"], [{kind: "shape", id: "s", side: "symbol", value: {kind: "circle", x: 0, y: 0, r: 1}}, "libraryRecord"],
    [{kind: "signal", id: "bus", value: {id: "bus", kind: "bus", name: "DATA", members: []}}, "projectRecord"],
    [{kind: "tag", id: "tag", value: {name: "Clock", color: "#000a5f"}}, "projectRecord"]]) ok(r, t);
  for (const [r, t] of [[pin, "pcbRecord"], [{...pin, value: {...pin.value, x: 0.01}}, "libraryRecord"], [{...track, points: [[1, 2, 3], [2, 3]]}, "pcbRecord"],
    [{...track, points: [[1, 2], [Number.MAX_SAFE_INTEGER + 1, 3]]}, "pcbRecord"], [{...track, arc: {kind: "arc", c: [0, 0], r: 1000, start: 0, sweep: 0}}, "pcbRecord"],
    [{kind: "pad", id: "p", at: [1, 2], w: 1, h: 1}, "libraryRecord"], [{kind: "layer", id: "L", value: {name: "Top", type: "Signal", thickness: "35um"}}, "pcbRecord"],
    [{kind: "shape", id: "s", value: {kind: "circle", x: 0, y: 0, r: 1}}, "libraryRecord"], [{kind: "document", id: "s", docKind: "pcb", name: "Power", path: "Power.wsch"}, "projectRecord"],
    [{kind: "document", id: "s", docKind: "pcb", name: "Power", path: "../Power.wpcb"}, "projectRecord"],
    [{kind: "rule", id: "r", value: {type: "clearance", scope: {languageVersion: 1, source: "object"}}}, "projectRecord"]]) bad(r, t);

  const [header, ...rows] = jsonLines(bytes("butter-project-metadata", "Project Metadata.waffle"));
  const meta = new Map(rows.filter(r => F.isOptionalManifestKind(r.kind)).map(r => [r.kind, r])); eq(meta.size, 7);
  ok(header, "butterOptionalProjectHeader"); bad({...header, formatVersion: "2.0"}, "butterOptionalProjectHeader"); bad({...header, requires: ["notebook.table.v1"]}, "butterOptionalProjectHeader");
  for (const [kind, mut] of [["savedQuery", v => { delete v.scope.documentId; v.scope.instanceId = "orphan"; }], ["savedView", v => { v.camera.scale = "1.5"; }],
    ["savedView", v => { v.camera.scale = {$number: "-1"}; }], ["savedView", v => { v.selection.push(v.selection[0]); }], ["slide", v => { delete v.source.frameId; }],
    ["link", v => { v.target.fragment = "datasheet:page=0"; }], ["linkAnchor", v => { v.kind = "net"; }],
    ["datasheetRef", v => { v.sourceURL = "https://user@docs.example.invalid/data.pdf"; }], ["datasheetAnnotation", v => { v.points = [[10, 20], [30, 40]]; }]]) {
    const row = structuredClone(meta.get(kind)); mut(row.value); bad(row, "projectRecord", kind);
    assert.throws(() => M.manifest(F.create(header, rows.map(p => p.id === row.id ? row : p), M.readOptions("project", header.id))), /invalid/i, kind);
  }
  for (const row of meta.values()) { ok(row, "projectRecord"); bad(row, "schematicRecord"); }
  const table = jsonLines(bytes("butter-table-query", "Parts.wsch")).find(r => r.kind === "tableCell"), {content, ...emptyCell} = table; void content;
  ok(table, "schematicRecord"); bad(table, "pcbRecord"); bad(emptyCell, "schematicRecord");

  const hdr = {kind: "schematic", formatVersion: F.FORMAT, id: "sheet", requires: []}, lbl = {kind: "netlabel", id: "a", at: [1, 2], text: "GND", "x-extension": {width: 2.5}};
  const opq = {kind: "extensionTrace", id: "b", order: {ownedBy: "extension"}, formatVersion: "extension-1"};
  const file = M.parse(F.canonical(hdr) + "\n" + JSON.stringify(lbl) + "\n" + JSON.stringify(opq) + "\n");
  deq([file.readOnly, file.isOpaque(opq.id), file.isOpaque(lbl.id), checkSchema(lbl, nativeRowSchema(schema, file, lbl, false)),
    checkSchema(opq, nativeRowSchema(schema, file, opq, false))], [false, true, false, [], []]);
  bad(opq, "schematicRecord"); bad({kind: "netlabel", id: "bad", at: [1.5, 2], text: "GND"}, "schematicRecord");
  assert.throws(() => M.parse(F.canonical(hdr) + '\n{"kind":"extensionTrace","id":"b","id":"c"}\n'), /duplicate/i);
  const req = {...hdr, requires: ["example-unavailable"], readerRequires: {"example-unavailable": "2.1"}}; ok(req, "header");
  eq(M.parse(F.canonical(req) + "\n").readOnly, true); assert.throws(() => F.create(req, [], M.readOptions("schematic", req.id)), /example-unavailable/);
  for (const bh of [{...req, readerRequires: {"example-unavailable": "2.01"}}, {...hdr, requires: ["x", "x"]},
    {...hdr, requires: [17]}, {...hdr, requires: ["continuation-parts-v1"]}]) bad(bh, "header");
  assert.throws(() => M.parse(F.canonical({...hdr, requires: ["continuation-parts-v1"]}) + "\n"), /continuation-parts-v1/);

  const doc = {kind: "schematic", id: "s1", name: "S", grid: 1.27, outline: [], notes: [], items: [
    {id: "h1", kind: "harnessconnector", x: 10, y: 5, w: 12.7, h: 7.62, harnessType: "USB", side: "right", offset: 2.54,
      entries: [{id: "e1", name: "DP", side: "left", offset: 2.54}, {id: "e2", name: "DN", side: "left", offset: 5.08, harnessType: "PAIR"}]},
    {id: "h2", kind: "signalharness", points: [[0, 0], [10, 0], [10, 5]], width: .5},
    {id: "d1", kind: "directive", x: 3, y: 4, angle: 90, directiveKind: "parameterSet", text: "Rule", net: "N1", netClass: "Fast",
      diffPair: "USB", signal: "S", color: "#ff0000", polarity: 1, tags: ["a"], rules: [{type: "width", min: .2}], params: {Width: "0.2mm"}},
    {id: "c1", kind: "compilemask", x: 1, y: 2, w: 20.32, h: 15.24, enabled: false, text: "Mask"},
    {id: "b1", kind: "blanket", x: 1, y: 2, w: 20.32, h: 15.24, text: "Blanket", netClass: "Fast", diffPair: "USB", signal: "S"},
    {id: "b2", kind: "blanket", x: 0, y: 0, points: [[0, 0], [5, 0], [5, 5]]}]};
  const created = M.createDocument(doc), cRows = [created.header, ...created.records()], kinds = new Set(cRows.map(r => r.kind));
  for (const item of doc.items) assertOk(kinds.has(item.kind), item.kind);
  cRows.forEach((row, i) => deq(checkSchema(row, nativeRowSchema(schema, created, row, i === 0)), [], row.kind));
  bad({kind: "harnessconnector", id: "x", at: [0, 0], w: 1, h: 1, harnessType: "H"}, "schematicRecord");
}
console.log("format-2-schema:", files, "native files,", count, "rows,", opaque, "opaque rows, and writer/negative compatibility vectors passed");
