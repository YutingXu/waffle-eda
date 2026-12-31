"use strict";
const fs = require("node:fs"), {assert, deq, load} = require("../support/format2-test.cjs"); load("notebook-image-format");
const dims = bytes => WaffleNotebookImageFormat.info(bytes).extent;
const u16 = n => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n); return b; };
const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]); };
const ispe = (w, h) => box("ispe", u32(0), u32(w), u32(h));
function file({wide = false, id = 7, rotate = 0, idx = 2, crop = false} = {}) {
  const ident = wide ? u32 : u16, pin = wide ? u16 : n => Buffer.from([n]);
  const prop = [ispe(512, 512), ispe(4032, 3024), box("irot", Buffer.from([rotate]))], assoc = [idx];
  if (crop) { prop.push(box("clap", ...[3800, 1, 2800, 1, 0, 1, 0, 1].map(u32))); assoc.push(4); } assoc.push(3);
  const ipma = box("ipma", u32(wide ? 0x01000001 : 0), u32(2), ident(1), Buffer.from([1]), pin(1), ident(id), Buffer.from([assoc.length]), ...assoc.map(pin));
  return Buffer.concat([box("ftyp", Buffer.from("heic"), u32(0)), box("meta", u32(0), box("pitm", u32(wide ? 0x01000000 : 0), ident(id)), box("iprp", box("ipco", ...prop), ipma))]);
}
deq([dims(file()), dims(file({rotate: 1})), dims(file({wide: true, id: 70001, rotate: 3, crop: true}))], [[4032, 3024], [3024, 4032], [2800, 3800]]);
assert.throws(() => dims(file({idx: 17})), /HEIF/); assert.throws(() => dims(file().subarray(0, -5)), /HEIF/);
if (process.argv[2]) { deq(dims(fs.readFileSync(process.argv[2])), [4032, 3024]); console.log("Verified the 4032 × 3024 primary photo in a real encoded HEIC."); }
console.log("HEIF primary associations, tile dimensions, clean aperture and rotated extent passed.");
