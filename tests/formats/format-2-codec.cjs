"use strict";
const {assert, eq, deq, match, throwsAll, load, utf8, str, fileText, physText, applySplices, readFixture} = require("../support/format2-test.cjs");
load("source-file", "format-2-codec", "format-2-units");
const F = WaffleFormat2, U = WaffleFormat2Units, golden = name => readFixture("format-2/golden", name), pwr = golden("Power.wsch");
const manifest = F.parse(golden("Sensor Board.waffle")), sheet = F.parse(pwr, {kind: "schematic", id: "s1", knownKinds: ["netlabel"]});
const member = {path: "Power.wsch", sha256: F.sha256(F.serialize(sheet))}, add = {...member, path: "日本語/Étage.wsch"};
deq([manifest.byteLength, sheet.byteLength, member.sha256, F.manifestMembers(manifest), F.projectDigest(manifest, [member]),
  F.projectDigest(manifest, [add, member]), F.pathKey("Straße.wsch"),
  F.canonical({z: "e\u0301", kind: "test", formatVersion: "2.0", id: "id", "\u{10000}": "/", "\ue000": "\n\t\u2028\u2029", "2": true, "10": false})],
[160, 121, "97ff75921360fc03cc25687c26d8635d8ab222241d0fa2cfe1af94e8f2300e7c", [{path: "Power.wsch", id: "s1", kind: "schematic", name: "Power"}],
  "0b1e6a5e9b241a9ffb2f1fd92fbafb656d1cd6f3f64e908c7c591d55c8135f64", F.projectDigest(manifest, [member, add]), F.pathKey("STRASSE.wsch"),
  '{"kind":"test","formatVersion":"2.0","id":"id","10":false,"2":true,"z":"é","":"\\u000a\\u0009\\u2028\\u2029","𐀀":"/"}']);
throwsAll([[() => F.projectDigest(manifest, []), /Missing project member/], [() => F.projectDigest(manifest, [member, {...member, path: "POWER.wsch"}]), /Duplicate/],
  [() => F.projectDigest(manifest, [member, {...member, path: ".waffle/local/hash"}]), /outside/], [() => F.portablePath("E\u0301tage.wsch"), /portable/],
  ...["a/../b", "a//b", "/a", "a\\b", "NUL.txt", "a/.Git/config", "a/b."].map(b => [() => F.portablePath(b), undefined]), [() => F.parse(Uint8Array.of(0xff, 10)), /UTF-8/]]);
for (const sfx of ["wsch", "WPCB", "wDrAw", "WPANEL", "wlib"]) {
  eq(F.portablePath("Docs/Owned." + sfx), "Docs/Owned." + sfx);
  assert.throws(() => F.portablePath("Docs/Owned." + sfx + "/Nested/Power.wsch"), /used as a directory/);
}
for (const bad of ["\ufeff" + pwr, pwr.slice(0, -1), pwr + "\n", pwr + '{"kind":"netlabel","id":"n1"}\n', pwr.replace('"id":"n1"', '"id":"n1","id":"n1"'),
  pwr.replace('"text":"SENSE"', '"text":"\\ud800"'), pwr.replace("1270000", "1.27"), pwr.replace("1270000", "1e3"), pwr.replace("1270000", "9007199254740992"),
  pwr.replace("1270000", "-0"), pwr.replace("SENSE", "\\u0053ENSE"), pwr.replace('"at":[', '"at": [')]) assert.throws(() => F.parse(bad), /native|Unicode|format|JSON/i);

const nested = F.edit(sheet, {put: [{...sheet.get("n1"), values: JSON.parse('{"10":true,"2":false,"__proto__":{"safe":null},"id":"z","kind":"owner"}')}]});
const pNested = F.parse(fileText(nested)), escaped = F.edit(sheet, {put: [{...sheet.get("n1"), text: '𐀀 é / "\\ \n\u2028', values: {"𐀀": true, "": false}}]});
const withDepth = d => pwr.replace('"text":"SENSE"', '"text":"SENSE","value":' + "[".repeat(d) + "0" + "]".repeat(d));
deq([fileText(pNested), Object.isFrozen(pNested.get("n1").values.__proto__), fileText(F.parse(utf8(fileText(escaped)))), fileText(F.parse(withDepth(511)))],
  [fileText(nested), true, fileText(escaped), withDepth(511)]);
throwsAll([...[['"10":true,"2":false', '"2":false,"10":true'], ['"safe":null', '"safe":null,"safe":null']].map(([a, b]) => [() => F.parse(fileText(nested).replace(a, b)), /Noncanonical/]),
  ...[["\\u2028", "\u2028"], ["\\u000a", "\\n"], ['"":false,"𐀀":true', '"𐀀":true,"":false']].map(([a, b]) => [() => F.parse(fileText(escaped).replace(a, b)), /Noncanonical/]),
  [() => F.parse(withDepth(512)), /nested too deeply/]]);

const crlfBytes = utf8(pwr.replace(/\n/g, "\r\n")), crlf = F.parse(crlfBytes), move = {put: [{...sheet.get("n1"), at: [1397000, 2540000]}]};
deq([crlf.transport, fileText(crlf), F.applyDelta(crlf, move).splices, F.applyDelta(crlf, {}).file === crlf, physText(crlf), F.applyDelta(sheet, move).changedRows,
  F.applyDelta(sheet, move).splices.length, Object.hasOwn(F.edit(sheet, move).header, "requires")], ["crlf", fileText(sheet), null, true, str(crlfBytes), 1, 1, false]);
assert.notEqual(F.sha256(crlfBytes), member.sha256);
for (const kind of [...Object.keys(F.documentSuffix), "library"]) {
  const wire = fileText(F.create({kind, formatVersion: F.FORMAT, id: "owner"}, [{kind: "probe", id: "z"}, {kind: "probe", id: "a"}]));
  deq([JSON.parse(wire.split("\n")[0]), Array.from(F.parse(wire).records(), r => r.id)], [{kind, formatVersion: F.FORMAT, id: "owner", requires: []}, ["a", "z"]]);
  assert.throws(() => F.parse(wire.replace('{"kind":"probe","id":"a"}\n{"kind":"probe","id":"z"}', '{"kind":"probe","id":"z"}\n{"kind":"probe","id":"a"}')), /unique and sorted/);
}
const contour = [{kind: "arc", c: [1270000, 2540000], r: 635000, start: 82500000000, sweep: -45000000000}];
deq(F.parse(fileText(F.create({kind: "pcb", formatVersion: F.FORMAT, id: "board"}, [{kind: "documentSetting", id: "geometry", key: "profile", value: contour}]))).get("geometry").value, contour);

const pcb = F.create({kind: "pcb", formatVersion: "2.0", id: "pcb"}, [{kind: "part", id: "p2", at: [1e6, 4.2e6], ref: "A"}, {kind: "part", id: "ξ", at: [2e6, 6.5e6], ref: "B"}]);
let saved = pcb;
for (const n of [1, 2]) {
  const next = F.applyDelta(saved, {put: [{...saved.get("p2"), at: [1e6 + n * 127000, 4.2e6]}]});
  deq([next.changedRows, next.headerChanged, next.splices.length, applySplices(F.serialize(saved), next.splices),
    Array.from(F.lines(saved)).filter((l, i) => l !== Array.from(F.lines(next.file))[i]).length], [1, false, 1, fileText(next.file), 1]);
  eq(saved.get("ξ"), next.file.get("ξ")); saved = next.file;
}
const added = F.applyDelta(saved, {put: [{kind: "track", id: "tr", points: [[0, 0], [1000, 5]]}]});
deq([added.splices[0].remove, applySplices(F.serialize(saved), added.splices), pcb.get("p2").at[0]], [0, fileText(added.file), 1e6]);
assert.notEqual(F.projectDigest(manifest, [{...member, sha256: F.sha256(F.serialize(F.edit(sheet, move)))}]), F.projectDigest(manifest, [member]));

const wHdr = '{"kind":"pcb","formatVersion":"2.0","id":"board","requires":[]}\r\n';
const wIn = wHdr + '{"kind":"track","id":"a","width":100000}\n{ "kind":"futureTrack", "id":"b", "payload":2e1 }\r\n'
  + '{"kind":"track","id":"\ue000","width":225000}\r\n{"kind":"futureTrack","id":"\u{10000}","payload":"\\u0041"}\n';
const wFile = F.parse(utf8(wIn), {knownKinds: ["track"]}), wEdit = F.edit(wFile, {put: [{...wFile.get("\ue000"), width: 250000}]}), wEdIn = wIn.replace("225000", "250000");
deq([physText(wFile), fileText(wFile), physText(wEdit), fileText(wEdit), physText(F.parse(wHdr))], [wIn, wIn.replace(/\r\n/g, "\n"), wEdIn, wEdIn.replace(/\r\n/g, "\n"), wHdr]);
for (const inp of [wIn, wIn.replace(/\r\n/g, "\n"), wIn.replace(/\r?\n/g, "\r\n")]) {
  const rows = F.parse(utf8(inp), {knownKinds: ["track"]});
  for (const ch of [{put: [{...rows.get("\ue000"), width: 250000}]}, {remove: ["a"]}, {remove: ["\ue000"], put: [{kind: "track", id: "c", width: 5}, {...rows.get("a"), width: 7}]},
    {header: {...rows.header, name: "Renamed ξ"}, put: [{kind: "track", id: "\ue001", width: 5}]}, {}]) {
    const {file, physicalSplices} = F.applyDelta(rows, ch); eq(applySplices(utf8(inp), physicalSplices), physText(file));
  }
}

const future = F.parse(fileText(F.create({...sheet.header, formatVersion: "2.1"},
  [{...sheet.get("n1"), unknownValue: {z: [0, "preserved"]}}, {id: "new", kind: "future"}])), {knownKinds: ["netlabel"]});
const cMajor = F.parse(fileText(F.create({...sheet.header, formatVersion: "3.0", compatibleWith: "2.0"}, [sheet.get("n1")])));
const opqB = '{"kind":"waveform","formatVersion":"2.1","id":"w1"}\n{"kind":"futureNode","id":"n2","value":"retained"}\n', opq = F.parse(opqB, {kind: "waveform", id: "w1", opaque: true});
const fRef = {kind: "document", id: "w1", docKind: "waveform", name: "Trace", path: "Trace.wwave"};
const reqHdr = {...sheet.header, requires: ["sizing-v9", "new-pads"], readerRequires: {"sizing-v9": "2.8"}}, locked = F.parse(F.canonical(reqHdr) + "\n" + sheet.rawRecord("n1"));
deq([future.isOpaque("new"), cMajor.readOnly, opq.readOnly, fileText(opq), F.manifestMembers(F.create({...manifest.header, formatVersion: "2.1"}, [...manifest.records(), fRef]))[1],
  locked.readOnly, locked.unsupportedFeatures],
[true, true, true, opqB, {path: "Trace.wwave", id: "w1", kind: "opaque", fileKind: "waveform", name: "Trace"}, true,
  [{token: "sizing-v9", minimumReaderVersion: "2.8"}, {token: "new-pads", minimumReaderVersion: null}]]);
match(fileText(F.edit(future, {put: [{...future.get("n1"), text: "N"}]})), /{"kind":"future","id":"new"}\n/);
match(F.unsupportedMessage(locked), /sizing-v9\. A reader supporting native format 2\.8 is required.*new-pads\. The file declares native format 2\.0/);
const continued = F.canonical({...sheet.header, requires: ["continuation-parts-v1"]}) + "\n";
throwsAll([[() => F.edit(future, {remove: ["new"]}), /newer reader/], [() => F.edit(cMajor, move), /read-only/], [() => F.parse(opqB), /Unknown native file kind/],
  [() => F.edit(opq, {remove: ["n2"]}), /read-only/], [() => F.manifestMembers(F.edit(manifest, {put: [fRef]})), /Invalid manifest/],
  [() => F.edit(locked, move), /read-only/], [() => F.create(reqHdr), /Unsupported required feature sizing-v9/],
  [() => F.edit(sheet, {header: reqHdr}), /requires a newer reader/], [() => F.parse(F.canonical({...reqHdr, readerRequires: {unlisted: "2.9"}}) + "\n"), /required reader/],
  [() => F.parse(F.canonical({...reqHdr, readerRequires: {"sizing-v9": "27.4.1"}}) + "\n"), /formatVersion/],
  [() => F.parse(F.canonical({...reqHdr, requires: ["sizing-v9", "sizing-v9"]}) + "\n"), /required feature list/],
  [() => F.parse(Uint8Array.from([...utf8(continued), 255]), {features: ["continuation-parts-v1"]}), e => e.code === "unsupported-feature" && e.message.includes("continuation-parts-v1")]]);

const perm = {knownKinds: ["netlabel"], nativeField(_k, p) { return p[0] === "at" ? "integer" : undefined; }};
const ext = '"futureData" : { "z" : 1.20e2, "\\u0061": ["\\u0062", 1e400] }', lbl = '{"kind":"netlabel","id":"n1","at":[1270000,2540000],' + ext + ',"text":"SENSE"}\r\n';
const opt = '{ "id" : "zOpaque", "kind" : "futureRank", "order": null, "payload" : 99999999999999999999999 }\n';
const mixed = sheet.rawRecord(sheet.header.id).replace(/}\n$/, String.raw`,"x-header": {"\ud800":"\udfff","mass":1e400}}` + "\r\n") + lbl + opt;
const ret = F.parse(utf8(mixed), perm), toks = F.rowTokens(ret, "n1"), tok = toks.entries.find(e => e.key === "futureData");
const edRet = F.edit(ret, {put: [{...ret.get("n1"), text: "NEW", order: "K"}]});
deq([ret.retainsSyntax, ret.isOpaque("zOpaque"), ret.readOnly, ret.rawRecord("n1"), ret.rawRecord("zOpaque"), ret.projectRecord("n1").futureData,
  ret.get("n1").futureData.a[1], toks.text.slice(tok.begin, tok.end), physText(edRet), fileText(edRet),
  U.length("0.00000254"), U.length("0.0000005").value, U.length("-0.0000015").value, U.length("0.0000025").value, U.angle("-90").value,
  U.angle("-360", {signed: true}).value, U.decimal("+001.250e-2"), U.decimal("-0.000"), U.isDecimal("-0.01"), U.isDecimal("0.10")],
[true, true, false, lbl, opt, {z: 120}, Infinity, ext, mixed.replace('"text":"SENSE"', '"text":"NEW","order":"K"'), physText(edRet).replace(/\r\n/g, "\n"),
  {value: 3, residual: {numerator: "-23", denominator: "50"}}, 0, -2, 2, 270e9, -360e9, "0.0125", "0", true, false]);
throwsAll([[() => F.parse(pwr.replace('"kind"', '"\\u006bind"'), perm), /structural field/], [() => F.parse(pwr.replace('"schematic"', '"schem\\u0061tic"'), perm), /structural value/],
  [() => F.edit(ret, {remove: ["zOpaque"]}), /newer reader/], [() => F.parse(mixed.replace('"z" : 1.20e2', '"a" : 1.20e2'), perm), /duplicate key/],
  [() => F.parse(mixed.replace("1270000,2540000", "1270000.0,2540000"), perm), /exact safe integer/],
  [() => F.parse(mixed.replace("1270000,2540000", "1e400,2540000"), perm), /exact safe integer/], [() => U.length("9007199254.740992"), /interoperable/]]);

let file = pcb, expected = new Map(Array.from(pcb.records(), r => [r.id, r]));
for (let i = 0, seed = 17; i < 200; i++) {
  seed = (seed * 48271) % 2147483647; const id = "track-" + seed % 51, rec = {id, kind: "track", points: [[i, 1], [seed, 2]], net: "µ"};
  const ch = seed % 3 === 0 ? {remove: [id]} : {put: [rec]}; if (ch.remove) expected.delete(id); else expected.set(id, rec);
  const next = F.applyDelta(file, ch);
  deq([fileText(next.file), applySplices(F.serialize(file), next.splices)], [fileText(F.create(pcb.header, expected.values())), fileText(next.file)]); file = next.file;
}
console.log("format-2-codec: canonical, byte splices, version and exact unit vectors passed");
