"use strict";
const crypto = require("node:crypto"), {eq, deq, load} = require("../support/format2-test.cjs");
load("packages/notebook-authoring/notebook-fonts/faces", "pdf-fonts", "notebook-fonts");
const F = WaffleNotebookFonts;
require("../support/async-suite.cjs")(async () => {
  const bytes = Buffer.from(WaffleNotebookFontData.serif.bytes, "base64");
  const assetRef = {sha256: crypto.createHash("sha256").update(bytes).digest("hex"), mediaType: "font/ttf", byteLength: bytes.length};
  const font = {source: "asset", assetRef, license: "OFL-1.1"}; let req = 0, otherRead = 0, sheetReads = 0;
  const read = async args => { req++; deq(args, {ownerId: "note", assetRef, purpose: "font"}); return {assetRef, bytes}; };
  deq([await F.loadAsset("note", {...font, license: "unspecified"}, read), await F.loadAsset("note", {...font, assetRef: {...assetRef, mediaType: "text/plain"}}, read), req,
    await F.loadAsset("note", font, async () => ({assetRef: {...assetRef, mediaType: "image/png"}, bytes})), await F.loadAsset("note", font, async () => bytes.subarray(1)),
    await F.loadAsset("note", font, async () => new Uint8Array(bytes.length)), await F.loadAsset("note", font, read), req],
  [false, false, 0, false, false, false, true, 1]);
  const face = F.face(font), one = {id: "first", richText: {font}}, two = {id: "second", richText: {font}}, project = {documents: [{id: "A", items: [one]}, {id: "B", items: [two]}]};
  const scoped = async ({ownerId}) => { sheetReads++; eq(ownerId, "first"); return {assetRef, bytes}; };
  deq([face.parsed.unitsPerEm, F.measure(face, "R1"), await F.loadAsset("note", font, read), req, await F.loadAsset("other", font, async () => (otherRead++, null)), otherRead,
    F.prepareAssets(project, []), F.fontFor(one)], [WaffleNotebookFontData.serif.units, F.measure(F.face("serif"), "R1"), true, 1, false, 1, null, "sans"]);
  await F.prepareAssets(project, ["A"], scoped); eq(F.fontFor(one), font);
  await F.prepareAssets(project, ["A"], scoped); deq([sheetReads, F.fontFor(two)], [1, "sans"]);
  console.log("PASS licensed font demand, owner-bound requests, digest, media/length checks, exact metrics, and cache reuse");
});
