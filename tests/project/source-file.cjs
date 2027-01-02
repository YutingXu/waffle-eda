"use strict";
// CFB byte-exact edits, directory metadata preservation, mini/FAT/DIFAT growth, v4 sectors, short tails, and SHA-256.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js"), {loadApp, checkThrows} = require("../support/project-test.cjs"); loadApp("source-file");
const {open, sha256} = WaffleSourceFile, FREE = 0xffffffff, END = 0xfffffffe; const bytes = (n, seed) => Uint8Array.from({length: n}, (_, i) => (i * 17 + seed) % 251);
function sourceFixture() {
  const c = CFB.utils.cfb_new();
  for (const [p, n] of [["FileHeader", 4250], ["Folder/Properties", 85], ["Folder/Unknown", 2359], ["Other", 9073], ["Empty", 0]]) CFB.utils.cfb_add(c, p, bytes(n, n));
  return Buffer.from(CFB.write(c, {type: "buffer"}));
}
function allStreams(input) {
  const c = CFB.read(Buffer.from(input), {type: "buffer"}), root = c.FullPaths[0], out = new Map();
  for (let i = 0; i < c.FileIndex.length; i++) if (c.FileIndex[i].type === 2) out.set(c.FullPaths[i].slice(root.length), Buffer.from(c.FileIndex[i].content || [])); return out;
}
function checkChange(source, replacements) {
  const initial = Buffer.from(source), oldContents = allStreams(initial), output = Buffer.from(open(source).write(replacements));
  assert.deepEqual(source, initial); const expected = new Map(oldContents);
  for (const [p, val] of replacements) expected.set([...expected.keys()].find(k => k.toLowerCase() === p.toLowerCase()), Buffer.from(val));
  const parsed = allStreams(output), checked = open(output); assert.deepEqual([...parsed.keys()].sort(), [...expected.keys()].sort());
  for (const [p, data] of expected) assert.ok(parsed.get(p).equals(data) && Buffer.from(checked.read(p)).equals(data), p); return output;
}
function buildV4(sectors, fat, streamName, streamLen, fillHeader) {
  const size = 4096, b = Buffer.alloc((1 + sectors) * size), at = id => (id + 1) * size; Buffer.from("d0cf11e0a1b11ae1", "hex").copy(b);
  for (const [off, v] of [[24, 0x3e], [26, 4], [28, 0xfffe], [30, 12], [32, 6]]) b.writeUInt16LE(v, off);
  for (const [off, v] of [[40, 1], [44, 1], [48, 1], [56, 4096], [60, END], [68, END]]) b.writeUInt32LE(v, off);
  b.fill(255, 76, 512); b.writeUInt32LE(0, 76); if (fillHeader) { b.fill(0x61, 512, size); b.fill(255, at(0), at(1)); }
  fat.forEach((n, i) => b.writeUInt32LE(n, at(0) + 4 * i));
  const dir = (name, type, id, child, start, len) => {
    const off = at(1) + 128 * id, str = Buffer.from(name + "\0", "utf16le"); str.copy(b, off); b.writeUInt16LE(str.length, off + 64); b[off + 66] = type; b[off + 67] = 1;
    for (const [j, n] of [[68, FREE], [72, FREE], [76, child], [116, start], [120, len]]) b.writeUInt32LE(n, off + j);
  };
  dir("Root Entry", 5, 0, 1, END, 0); if (fillHeader) b.fill(0x9b, at(1) + 80, at(1) + 96); dir(streamName, 2, 1, FREE, 2, streamLen); return {b, at, size};
}
function verifyDirectory(before, after, mutable) {
  const blocks = b => {
    const size = 2 ** b.readUInt16LE(30), words = size / 4, at = id => (id + 1) * size, out = [];
    for (let id = b.readUInt32LE(48); id !== END; id = b.readUInt32LE(at(b.readUInt32LE(76 + Math.floor(id / words) * 4)) + (id % words) * 4)) out.push(b.subarray(at(id), at(id) + size));
    return Buffer.concat(out);
  };
  const orig = blocks(before), patched = blocks(after); assert.equal(orig.length, patched.length);
  for (let i = 0; i < orig.length; i += 128) {
    const len = orig.readUInt16LE(i + 64), name = len ? orig.toString("utf16le", i, i + len - 2) : "";
    assert.deepEqual(orig.subarray(i, i + (mutable.includes(name) ? 116 : 128)), patched.subarray(i, i + (mutable.includes(name) ? 116 : 128)), name);
  }
}

// SHA-256
for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 2001, 65536]) {
  const b = bytes(len + 6, 101).subarray(3, len + 3);
  assert.deepEqual([sha256(b), sha256(new Int8Array(b.buffer, b.byteOffset, b.byteLength))], [crypto.createHash("sha256").update(b).digest("hex"), sha256(b)]);
}
assert.equal(sha256(new Uint8Array([97, 98, 99]).buffer), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
checkThrows([[() => sha256(new DataView(new ArrayBuffer(3))), /Expected binary file contents/], [() => sha256("abc"), /Expected binary file contents/]]);

// Stream edits, migration, errors, v4 sectors, DIFAT & FREE terminators
const source = sourceFixture(), pristine = open(source), data = pristine.read("FileHeader");
assert.ok(pristine.has("folder/pROPERTIES")); assert.deepEqual(Buffer.from(pristine.write(new Map())), source);
data[4] ^= 255; data[4100] ^= 255; const onlyTwo = checkChange(source, new Map([["fileHEADER", data]]));
let diffBytes = 0; for (let i = 0; i < source.length; i++) if (source[i] !== onlyTwo[i]) diffBytes++;
assert.deepEqual([onlyTwo.length, diffBytes], [source.length, 2]); verifyDirectory(source, onlyTwo, []);
const grown = checkChange(source, new Map([["FileHeader", bytes(9211, 1)], ["Folder/Properties", bytes(3840, 2)], ["Empty", bytes(3900, 3)]]));
verifyDirectory(source, grown, ["FileHeader", "Properties", "Empty", "Root Entry"]);
const switched = checkChange(grown, new Map([["FileHeader", bytes(100, 4)], ["Folder/Properties", bytes(4096, 5)], ["Folder/Unknown", new Uint8Array()]]));
verifyDirectory(grown, switched, ["FileHeader", "Properties", "Unknown", "Root Entry"]);
checkChange(switched, new Map([["Folder/Properties", bytes(4095, 7)], ["Empty", new Uint8Array()]])); const bad = Buffer.from(source); bad.writeUInt32LE(bad.readUInt32LE(76), 48);
checkThrows([[() => pristine.write(new Map([["absent", data]])), /missing/i], [() => pristine.write(new Map([["Empty", data], ["empty", data]])), /duplicate/i],
  [() => open(source.subarray(0, -2)), /truncated/i], [() => open(bad), /sector/i]]);
const {b: v4, at: v4at} = buildV4(3, [0xfffffffd, END, END], "FileHeader", 4096, true); v4.fill(7, v4at(2));
const v4doc = open(v4); assert.deepEqual(Buffer.from(v4doc.write(new Map())), v4); const v4mini = Buffer.from(v4doc.write(new Map([["FileHeader", bytes(144, 12)]])));
assert.deepEqual([open(v4mini).read("FileHeader"), v4.subarray(512, 4096)], [bytes(144, 12), v4mini.subarray(512, 4096)]); verifyDirectory(v4, v4mini, ["Root Entry", "FileHeader"]);
assert.deepEqual(open(Buffer.from(open(v4mini).write(new Map([["FileHeader", bytes(10000, 19)]])))).read("FileHeader"), bytes(10000, 19));
const big = checkChange(source, new Map([["FileHeader", new Uint8Array(8_000_000)]])); assert.ok(big.readUInt32LE(72) > 0);
const freeDifat = Buffer.from(big), difCount = freeDifat.readUInt32LE(72), secSize = 2 ** freeDifat.readUInt16LE(30);
let difId = freeDifat.readUInt32LE(68); for (let i = 1; i < difCount; i++) difId = freeDifat.readUInt32LE((difId + 1) * secSize + secSize - 4);
freeDifat.writeUInt32LE(FREE, (difId + 1) * secSize + secSize - 4); const extraDif = Buffer.from(freeDifat); extraDif.writeUInt32LE(difCount + 1, 72);
const trailing = Buffer.from(freeDifat), words = secSize / 4, usedInLast = trailing.readUInt32LE(44) - 109 - (difCount - 1) * (words - 1);
if (usedInLast + 1 < words - 1) trailing.writeUInt32LE(1, (difId + 1) * secSize + (usedInLast + 1) * 4);
const inlineFree = Buffer.from(source); inlineFree.writeUInt32LE(1, 72); inlineFree.writeUInt32LE(FREE, 68);
const incomplete = Buffer.from(big); incomplete.writeUInt32LE(FREE, (incomplete.readUInt32LE(68) + 1) * secSize);
assert.deepEqual([Buffer.from(open(freeDifat).write(new Map())), Buffer.from(open(extraDif).write(new Map())),
  Buffer.from(open(trailing).read("Empty")), Buffer.from(open(inlineFree).write(new Map()))], [freeDifat, extraDif, Buffer.alloc(0), inlineFree]);
assert.throws(() => open(incomplete), /incomplete FAT/i); assert.ok(checkChange(freeDifat, new Map([["Other", new Uint8Array(8_000_000)]])).readUInt32LE(72) > 1);

// Short-padded final stream sector & optional --fixtures
{
  const len = 4200, {b: full, at, size} = buildV4(4, [0xfffffffd, END, 3, END], "TailData", len, false), payload = bytes(len, 41);
  Buffer.from(payload.subarray(0, size)).copy(full, at(2)); Buffer.from(payload.subarray(size)).copy(full, at(3));
  const shortTail = full.subarray(0, at(3) + (len - size)), opened = open(shortTail);
  assert.deepEqual([Buffer.from(opened.read("TailData")), Buffer.from(opened.write(new Map())),
    Buffer.from(open(Buffer.from(opened.write(new Map([["TailData", bytes(10000, 13)]])))).read("TailData"))], [Buffer.from(payload), shortTail, Buffer.from(bytes(10000, 13))]);
  assert.throws(() => open(shortTail.subarray(0, -1)), /truncated/i);
}
const flag = process.argv.indexOf("--fixtures");
if (flag >= 0) {
  const folder = process.argv[flag + 1]; let count = 0;
  for (const file of fs.readdirSync(folder).filter(s => /\.(schdoc|pcbdoc|pcblib|schlib)$/i.test(s))) {
    const orig = fs.readFileSync(path.join(folder, file)); if (orig[0] !== 0xd0) continue; const src = open(orig); assert.deepEqual(Buffer.from(src.write(new Map())), orig);
    checkChange(orig, new Map([[src.paths().find(x => src.read(x).length > 10), Buffer.concat([src.read(src.paths().find(x => src.read(x).length > 10)), Buffer.from("one longer property value")])]]));
    count++;
  }
  assert.ok(count);
}
// PR-A F1: CFB v3 32-bit sizes, empty mini-stream / zero DIFAT start, and directory nesting depth cap
{
  // v3 ignores nonzero upper 32 bits of stream size; v4 still rejects them.
  const v3High = Buffer.from(source);
  const v3Size = 2 ** v3High.readUInt16LE(30), v3Dir = (v3High.readUInt32LE(48) + 1) * v3Size;
  let patched = false;
  for (let i = 1; i < v3Size / 128; i++) {
    const off = v3Dir + i * 128;
    if (v3High[off + 66] === 2 && v3High.readUInt32LE(off + 120) > 0) { v3High.writeUInt32LE(0x12345678, off + 124); patched = true; break; }
  }
  assert.ok(patched, "found a v3 stream entry to patch high 32-bit size");
  assert.deepEqual(open(v3High).read("FileHeader"), open(source).read("FileHeader"), "v3 ignores upper 32 bits of stream size");
  const v4High = Buffer.from(v4);
  v4High.writeUInt32LE(1, v4at(1) + 128 + 124);
  assert.throws(() => open(v4High), /unsupported stream length/i, "v4 enforces full 64-bit stream size");

  // Empty mini-stream with first=0, miniFatCount=0 with first=0, and difCount=0 with difStart=0.
  const {b: zeroPtr, at: zAt} = buildV4(3, [0xfffffffd, END, END], "FileHeader", 4096, false);
  zeroPtr.fill(9, zAt(2));
  zeroPtr.writeUInt32LE(0, 60); zeroPtr.writeUInt32LE(0, 64); // miniFatStart=0, miniFatCount=0
  zeroPtr.writeUInt32LE(0, 68); zeroPtr.writeUInt32LE(0, 72); // difStart=0, difCount=0
  zeroPtr.writeUInt32LE(0, zAt(1) + 116); zeroPtr.writeUInt32LE(0, zAt(1) + 120); // root first=0, size=0
  assert.deepEqual(open(zeroPtr).read("FileHeader"), new Uint8Array(4096).fill(9), "accepts 0 start sector when mini-stream / DIFAT is empty");

  // Directory nesting deeper than 64 storages is rejected cleanly.
  const depth = 66, dirSectors = Math.ceil((depth + 2) / 32), totalSectors = 1 + dirSectors;
  const fat = [0xfffffffd];
  for (let i = 0; i < dirSectors; i++) fat.push(i + 1 < dirSectors ? i + 2 : END);
  const size = 4096, deep = Buffer.alloc((1 + totalSectors) * size), at = id => (id + 1) * size;
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(deep);
  for (const [off, v] of [[24, 0x3e], [26, 4], [28, 0xfffe], [30, 12], [32, 6]]) deep.writeUInt16LE(v, off);
  for (const [off, v] of [[40, dirSectors], [44, 1], [48, 1], [56, 4096], [60, END], [68, END]]) deep.writeUInt32LE(v, off);
  deep.fill(255, 76, 512); deep.writeUInt32LE(0, 76);
  fat.forEach((n, i) => deep.writeUInt32LE(n, at(0) + 4 * i));
  const putDir = (id, name, type, child) => {
    const off = at(1 + Math.floor(id / 32)) + (id % 32) * 128, str = Buffer.from(name + "\0", "utf16le");
    str.copy(deep, off); deep.writeUInt16LE(str.length, off + 64); deep[off + 66] = type; deep[off + 67] = 1;
    for (const [j, n] of [[68, FREE], [72, FREE], [76, child], [116, END], [120, 0]]) deep.writeUInt32LE(n, off + j);
  };
  putDir(0, "Root Entry", 5, 1);
  for (let i = 1; i <= depth; i++) putDir(i, "D" + i, 1, i + 1);
  putDir(depth + 1, "Leaf", 2, FREE);
  assert.throws(() => open(deep), /directory nesting too deep/i, "rejects directory nesting deeper than cap");
}
console.log("PASS source-file");
