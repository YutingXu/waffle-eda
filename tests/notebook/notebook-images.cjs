"use strict";
const {assert, deq, ok, load, utf8, approx} = require("../support/format2-test.cjs"); load("model", "parts", "sch-objects", "mcad-xml", "notebook-image-format", "notebook-images");
const I = WaffleNotebookImages, F = WaffleNotebookImageFormat, ref = {sha256: "a".repeat(64), mediaType: "image/png", byteLength: 10};
const row = {id: "photo", kind: "image", x: 13, y: -4, w: 33, h: 17, extent: [300, 210], name: "Board.png", asset: ref, crop: [1e5, 12e4, 7e5, 87e4], angle: 30};
const same = (a, b) => a.forEach((n, i) => approx(n, b[i])); ok(I.valid(row));
for (const angle of [0, 30, 90, 180, 270, 345]) {
  const i = {...row, angle}, m = I.matrix(i);
  for (const p of [[0, 0], [1e5, 12e4], [7e5, 87e4], [45e4, 888888]]) same(I.local(i, I.projectPoint(m, p)), p);
  ok(I.hit(i, I.projectPoint(m, [4e5, 45e4])) === 0 && I.hit(i, I.projectPoint(m, [99e4, 45e4])) > 4);
  for (const g of I.grips(i)) { const grip = I.resizeAt(i, g), op = I.grips(i).find(q => q.u === 1 - g.u && q.v === 1 - g.v).at;
    grip.move([g.at[0] + 3, g.at[1] + 2]); same(I.grips(i).find(q => q.u === 1 - g.u && q.v === 1 - g.v).at, op); grip.cancel(); same([i.x, i.y, i.w, i.h], [row.x, row.y, row.w, row.h]); }
}
const mark = {id: "mark", kind: "imageMarkup", imageId: row.id, shape: "box", at: [12e4, 2e5], to: [53e4, 81e4], colour: "#aa3344", width: 6000};
const {extent, ...unknownExtent} = row; void extent;
const pdf = {...ref, mediaType: "application/pdf"}, clip = {source: pdf, page: 2, name: "Datasheet.pdf", region: [1e5, 2e5, 4e5, 6e5]};
const model = WaffleParts.example(), sheet = model.documents.find(d => d.kind === "schematic"), defs = new Map(model.library.map(d => [d.id, d]));
const pins = () => JSON.stringify([...Waffle.connectivity(sheet, defs).byPin]), before = pins(); sheet.items.push(row, mark); Waffle.validate(model);
const ns = ' xmlns="http://www.w3.org/2000/svg" width="40" height="10"';
deq([I.validMark(mark), I.validMark({...mark, at: [-1, 0]}), I.valid(unknownExtent), I.valid({...row, clip}), I.valid({...row, clip: {...clip, page: 0}}),
  pins(), F.info(utf8('<svg' + ns + '><rect width="40" height="10" fill="#dd2244"/></svg>')).extent, I.foreignImage(row, {doc: sheet}).text],
[true, false, true, true, false, before, [40, 10], "Board.png"]);
for (const mut of [{name: "dir/file.png"}, {crop: [1e5, 1, 1e5, 2]}, {asset: {...ref, sha256: "a".repeat(60)}},
  {extent: [99999, 99999]}, {extent: null}, {extent: [0, 210]}, {extent: [NaN, 210]}]) ok(!I.valid({...unknownExtent, ...mut}));
for (const bad of ['<!DOCTYPE svg><svg' + ns + '/>', '<svg' + ns + '><image href="https://example.invalid/image"/></svg>',
  '<svg' + ns + '><script>1</script></svg>']) assert.throws(() => F.info(utf8(bad)));
assert.throws(() => F.checkedExtent(40000, 60000));
require("../support/async-suite.cjs")(async () => {
  const secondRef = {...ref, sha256: "b".repeat(64)}, requested = [], released = [], replacement = {readAsset() { throw Error("A different project received an asset read."); }};
  let current = {readAsset({assetRef}) { requested.push(assetRef.sha256); current = replacement; return Promise.resolve({assetRef, bytes: new Uint8Array(assetRef.byteLength)}); }};
  globalThis.WaffleNavHost = {folderProject: () => current};
  globalThis.WaffleNotebookMedia = {decode: async (_b, assetRef) => ({width: 1, height: 1, bitmap: {}, rgba: new Uint8Array(4), close: () => released.push(assetRef.sha256)})};
  const prepared = await I.prepareAssets({documents: [{id: "sheet", items: [row, {...row, id: "second", asset: secondRef}]}]});
  deq(requested, [ref.sha256, secondRef.sha256]); ok(prepared.get(secondRef.sha256).bitmap); prepared.release(); deq(released, requested);
  console.log("Notebook image geometry, markup, SVG subset, invariance and mid-export release passed.");
});
