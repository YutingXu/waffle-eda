"use strict";
const path = require("node:path"), {deflateSync} = require("node:zlib"), {assert, eq, deq, ok, appFileFrom, load, utf8, approx} = require("../support/format2-test.cjs");
const app = path.resolve(__dirname, "../../app"); require(path.join(app, "translator-worker-modules"));
for (const family of ["import-formats", "kicad-schematic", "altium-export", "altium-io", "source-copy", "frame-conversion"])
  for (const file of WaffleTranslatorWorkerModules[family])
    if (file === "shared/encoding-crypto/vendor/cfb.min.js") globalThis.CFB = require(appFileFrom(app, file)); else require(appFileFrom(app, file));
load("sch-objects", "kicad-schematic", "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translator-exports", "translators");
const chunk = (tag, payload) => { const b = Buffer.alloc(12 + payload.length); b.writeUInt32BE(payload.length); b.write(tag, 4); payload.copy(b, 8);
  b.writeUInt32BE(WaffleZip.crc32(b.subarray(4, b.length - 4)), b.length - 4); return b; };
const png = (ppm = 0) => { const hdr = Buffer.alloc(13), dens = Buffer.alloc(9); hdr.writeUInt32BE(2, 0); hdr.writeUInt32BE(1, 4); hdr[8] = 8; hdr[9] = 2;
  dens.writeUInt32BE(ppm); dens.writeUInt32BE(ppm, 4); dens[8] = 1;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", hdr),
    ...(ppm ? [chunk("pHYs", dens)] : []), chunk("IDAT", deflateSync(Buffer.from([0, 222, 56, 56, 6, 123, 119]))), chunk("IEND", Buffer.alloc(0))]); };
const P = Waffle.project("Public image fixture"), D = P.documents[0]; D.id = "sheet"; D.name = "Bench"; P.documents = [D];
const base = png(), asset = {sha256: WaffleSourceFile.sha256(base), mediaType: "image/png", byteLength: base.length};
const picture = {id: "photo", kind: "image", x: 10, y: 14, w: 40, h: 20, asset, name: "Fixture.png", extent: [2, 1], caption: "Bench image", alt: "Synthetic palette"};
const mark = {id: "mark", kind: "imageMarkup", imageId: "photo", shape: "box", at: [1e5, 1e5], to: [9e5, 9e5], width: 8000, colour: "#de3838"}; D.items = [picture, mark];
const image = bytes => ({type: "image", data: bytes.toString("base64"), width: 2, height: 1, box: [10, 14, 50, 34], alt: picture.alt, documentId: D.id, itemId: picture.id});
const child = {type: "child", documentId: D.id, itemId: mark.id, owner: picture.id, represented: true, reason: "Part of the static image."};
const projection = [image(base), child], asInput = f => ({name: f.name, bytes: f.bytes || utf8(f.text)});
const imported = files => WaffleTranslators.import(files.map(asInput)).model.documents[0].items;
for (const input of [base, png(3780)]) {
  const out = WaffleTranslators.export("kicad", P, {documentId: D.id, notebookProjection: [image(input), child]}); eq(out.files.length, 1);
  const [re] = imported(out.files); deq([re.kind, re.extent, Buffer.from(re.src.split(",")[1], "base64")], ["image", [2, 1], input]); approx(re.w, 40, 1e-3); approx(re.h, 20, 1e-3);
}
const proj = WaffleTranslators.export("altium", P, {scope: "project", notebookProjection: projection});
const sheet = proj.files.find(f => f.name.endsWith(".SchDoc")), comp = proj.files.find(f => f.name.endsWith(".png")), man = proj.files.find(f => f.name.endsWith(".PrjPcb"));
const retained = imported([man, sheet, comp]), [i] = retained, [ox, oy] = WaffleAltiumExport.exportSchematic(P, D).offset, [absent] = imported([man, sheet]);
const [label] = imported(WaffleTranslators.export("altium", P, {documentId: D.id, notebookProjection: projection}).files);
deq([comp.name, Buffer.from(comp.bytes), Buffer.from(sheet.bytes).toString("latin1").includes("|RECORD=30|"), Buffer.from(man.bytes).toString("latin1").includes(comp.name),
  retained.length, i.kind, i.extent, Buffer.from(i.src.split(",")[1], "base64"), absent.kind, absent.text, label.kind, label.text],
["notebook-" + asset.sha256 + ".png", base, true, true, 1, "image", [2, 1], base, "textframe", "Schematic image unavailable", "label", picture.alt]);
for (const [a, b] of [[i.x, 10 + ox], [i.y, 14 - oy], [i.w, 40], [i.h, 20], ...["x", "y", "w", "h"].map(f => [absent[f], i[f]])]) approx(a, b, 1e-3);
assert.throws(() => imported([sheet, {name: comp.name, bytes: png(3780)}]), /does not match/); assert.throws(() => imported([comp]), /Unrecognised input/);
const missing = {type: "text", text: "Source unavailable", reason: "Missing image pixels.", box: [10, 14, 50, 34], documentId: D.id, itemId: picture.id};
const wide = Waffle.clone(P), wideSheet = wide.documents[0], S = WaffleSchObjects; wideSheet.sheet = {infinite: true, titleBlock: "none"};
wideSheet.items.push(S.make("frame", [0, 0], {w: 100, h: 100, text: "Photographs"}), S.make("frame", [12000, 0], {w: 100, h: 100, text: "Other end"}),
  {id: "far-text", kind: "textframe", x: 12010, y: 10, w: 30, h: 8, text: "End of sheet"});
for (const fmt of ["altium", "kicad"]) {
  const file = WaffleTranslators.export(fmt, P, {documentId: D.id, notebookProjection: [missing, {...child, represented: false}]}), trace = JSON.stringify(file.report);
  ok(imported(file.files).some(k => k.text === missing.text) && trace.includes("sheet/photo") && trace.includes("sheet/mark"));
  const out = WaffleTranslators.export(fmt, wide, {documentId: D.id, pageMode: "frames", notebookProjection: projection});
  const photo = WaffleTranslators.import(out.files.map(asInput)).model.documents.find(d => d.name === "Photographs")?.items.find(x => x.kind === "image");
  ok(photo, fmt); deq([Buffer.from(photo.src.split(",")[1], "base64"), wideSheet.items.filter(x => x.kind === "imageMarkup").length], [base, 1]);
}
console.log("PASS native foreign translator round trips, retained PNG bytes, physical size at two densities, per-object reports and text fallbacks");
