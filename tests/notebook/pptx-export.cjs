"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const {appFile} = require("../support/app-source-paths.cjs");

const EXT_DIR = path.resolve(__dirname, "../../extensions/pptx");

function parseZip(bytes) {
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteOffset, 0);
  assert.equal(bytes.byteLength, bytes.buffer.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50, "ZIP must start with local file header PK\\x03\\x04");
  // Locate EOCD near tail
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, "EOCD record must exist");
  const entryCount = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  assert.equal(centralOffset + centralSize, eocd, "central directory must end at EOCD");

  const entries = new Map();
  let pos = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(view.getUint32(pos, true), 0x02014b50, "central file header");
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = Buffer.from(bytes.subarray(pos + 46, pos + 46 + nameLen)).toString("utf8");
    assert.equal(flags & 0x0800, 0x0800, "UTF-8 flag set on " + name);
    assert.equal(method, 0, "store-only compression on " + name);
    assert.equal(compSize, uncompSize, "stored size matches uncompressed on " + name);

    assert.equal(view.getUint32(localOffset, true), 0x04034b50, "local header signature");
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = bytes.slice(dataStart, dataStart + uncompSize);
    assert.equal(zlib.crc32(data), crc, "CRC-32 matches zlib.crc32 for " + name);
    entries.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(pos, centralOffset + centralSize);
  return entries;
}

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
]);

// 1. Sandbox compliance check: execute extensions/pptx/*.js in a realm with self/globalThis/window/document/fetch shadowed to undefined.
function runInWorkerSandbox(file) {
  const cache = new Map();
  const load = name => {
    const clean = name.replace(/^\.\//, "");
    if (cache.has(clean)) return cache.get(clean).exports;
    const mod = {exports: {}};
    cache.set(clean, mod);
    const src = fs.readFileSync(path.join(EXT_DIR, clean), "utf8");
    const wrapped = `(function(exports, module, require, self, globalThis, window, document, fetch) { "use strict";\n${src}\n})`;
    const fn = vm.runInNewContext(wrapped, {Uint8Array, Uint32Array, DataView, ArrayBuffer, TextEncoder, Map, Set, Date, Math, Number, String, Array, Object, Error, JSON});
    fn(mod.exports, mod, spec => load(spec), undefined, undefined, undefined, undefined, undefined);
    return mod.exports;
  };
  return load(file);
}

const zipMod = runInWorkerSandbox("zip.js");
const ooxml = runInWorkerSandbox("ooxml.js");
const mainMod = runInWorkerSandbox("main.js");
assert.equal(typeof mainMod.activate, "function");

// Also verify source code (excluding comments) does not reference forbidden globals.
for (const file of ["zip.js", "ooxml.js", "main.js"]) {
  const src = fs.readFileSync(path.join(EXT_DIR, file), "utf8").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(src, /\b(self|globalThis|window|document|fetch)\b/, `${file} must not reference worker-forbidden globals`);
}

// 2. ZIP writer test (UTF-8 filenames, CRC-32, subview slicing).
{
  const backing = new Uint8Array([9, 9, ...PNG_1X1, 9]);
  const sub = backing.subarray(2, 2 + PNG_1X1.length);
  const archive = zipMod.create([
    {name: "folder/αβγ.txt", data: "Hello €"},
    {name: "img.png", data: sub}
  ], {date: new Date(2026, 4, 1, 10, 30, 0)});
  const parsed = parseZip(archive);
  assert.equal(Buffer.from(parsed.get("folder/αβγ.txt")).toString("utf8"), "Hello €");
  assert.deepEqual(parsed.get("img.png"), PNG_1X1);
}

// 3. OOXML mixed 16:9 + 4:3 deck, speaker notes escaping, waffle:// link & recordLinks, and editable table slides.
{
  const bytes = ooxml.build({
    title: "Amp & Filter <Rev 1>",
    creator: "Waffle",
    date: new Date("2026-05-01T12:00:00Z"),
    slides: [
      {
        title: "Top Sheet <1>",
        aspect: "16:9",
        width: 1920,
        height: 1080,
        png: PNG_1X1,
        notes: "Line 1 & <check>\n\nLine 3 \"quoted\" 'ok'\u0000\u0007",
        uri: "waffle://proj-1/slide-1",
        recordLinks: [{href: "waffle://proj-1/part-r1", box: [0.25, 0.25, 0.5, 0.5]}]
      },
      {
        title: "Sensor 4:3",
        aspect: "4:3",
        width: 1920,
        height: 1440,
        png: PNG_1X1,
        notes: ""
      }
    ],
    tables: [
      {
        title: "Bill of Materials",
        headerRows: 1,
        rows: [
          ["Ref", "Value", "Qty"],
          ...Array.from({length: 25}, (_, i) => [`R${i + 1}`, `${(i + 1) * 10}k`, "1"])
        ],
        merges: [{r: 1, c: 1, rows: 1, columns: 2}]
      }
    ]
  });

  const entries = parseZip(bytes);
  const text = name => Buffer.from(entries.get(name)).toString("utf8");

  assert.ok(entries.has("[Content_Types].xml"));
  assert.ok(entries.has("_rels/.rels"));
  assert.ok(entries.has("ppt/presentation.xml"));
  assert.ok(entries.has("ppt/_rels/presentation.xml.rels"));
  assert.ok(entries.has("ppt/slideMasters/slideMaster1.xml"));
  assert.ok(entries.has("ppt/slideLayouts/slideLayout1.xml"));
  assert.ok(entries.has("ppt/theme/theme1.xml"));
  assert.ok(entries.has("ppt/notesMasters/notesMaster1.xml"));
  assert.deepEqual(entries.get("ppt/media/image1.png"), PNG_1X1);
  assert.deepEqual(entries.get("ppt/media/image2.png"), PNG_1X1);

  const pres = text("ppt/presentation.xml");
  assert.match(pres, /<p:sldSz cx="12192000" cy="6858000" type="screen16x9"\/>/);
  // 2 image slides + paginated 26-row table (splits into 2 slides) = 4 slides total
  assert.ok(entries.has("ppt/slides/slide1.xml"));
  assert.ok(entries.has("ppt/slides/slide2.xml"));
  assert.ok(entries.has("ppt/slides/slide3.xml"));
  assert.ok(entries.has("ppt/slides/slide4.xml"));

  const slide1 = text("ppt/slides/slide1.xml");
  const slide1Rels = text("ppt/slides/_rels/slide1.xml.rels");
  assert.match(slide1, /Top Sheet &lt;1&gt;/);
  assert.match(slide1, /<a:hlinkClick r:id="rId4"/);
  assert.match(slide1, /<a:hlinkClick r:id="rId5"/);
  assert.match(slide1Rels, /Target="waffle:\/\/proj-1\/slide-1" TargetMode="External"/);
  assert.match(slide1Rels, /Target="waffle:\/\/proj-1\/part-r1" TargetMode="External"/);

  // Slide 2 is 4:3 inside 16:9 deck -> check proportional letterboxing width < availW
  const slide2 = text("ppt/slides/slide2.xml");
  const m = slide2.match(/<p:pic>[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/);
  assert.ok(m, "slide2 picture transform present");
  const [, px, , pw, ph] = m.map(Number);
  assert.ok(Math.abs(pw / ph - 4 / 3) < 0.01, `4:3 slide preserved aspect (${pw}/${ph})`);
  assert.ok(px > 365760, "4:3 slide horizontally letterboxed inside 16:9 deck");

  // Notes slide 1 exists with XML escaping & control chars stripped; slide 2 has no notes.
  assert.ok(entries.has("ppt/notesSlides/notesSlide1.xml"));
  assert.equal(entries.has("ppt/notesSlides/notesSlide2.xml"), false);
  const notes1 = text("ppt/notesSlides/notesSlide1.xml");
  assert.match(notes1, /Line 1 &amp; &lt;check&gt;/);
  assert.match(notes1, /<a:endParaRPr lang="en-US" sz="1200"\/>/);
  assert.match(notes1, /Line 3 &quot;quoted&quot; &apos;ok&apos;/);
  assert.doesNotMatch(notes1, /[\u0000-\u0008]/);

  // Table slides paginated & contain editable <a:tbl> with header & merge attributes.
  const tbl1 = text("ppt/slides/slide3.xml");
  const tbl2 = text("ppt/slides/slide4.xml");
  assert.match(tbl1, /<a:tbl>/);
  assert.match(tbl1, /Bill of Materials \(1\/2\)/);
  assert.match(tbl1, /gridSpan="2"/);
  assert.match(tbl1, /hMerge="1"/);
  assert.match(tbl2, /Bill of Materials \(2\/2\)/);
  assert.match(tbl2, /<a:t xml:space="preserve">Ref<\/a:t>/, "header row repeated on continuation slide");
}

// 4. Dedicated 4:3 deck picks 4:3 presentation dimensions.
{
  const bytes43 = ooxml.build({
    slides: [{title: "S1", aspect: "4:3", width: 1920, height: 1440, png: PNG_1X1}]
  });
  const entries43 = parseZip(bytes43);
  const pres43 = Buffer.from(entries43.get("ppt/presentation.xml")).toString("utf8");
  assert.match(pres43, /<p:sldSz cx="9144000" cy="6858000" type="screen4x3"\/>/);
}

// 5. TypedArray / ArrayBuffer memory safety via AtriumAPI.cleanBinaryPayload (loaded via appFile).
{
  require(appFile("model.js"));
  require(appFile("atrium-api.js"));
  const {cleanBinaryPayload} = globalThis.AtriumAPI;

  const sab = new SharedArrayBuffer(8);
  assert.throws(() => cleanBinaryPayload(sab, "test"), /SharedArrayBuffer/);
  assert.throws(() => cleanBinaryPayload(new Uint8Array(sab), "test"), /SharedArrayBuffer/);

  const resizable = new ArrayBuffer(8, {maxByteLength: 32});
  assert.throws(() => cleanBinaryPayload(resizable, "test"), /resizable/i);
  assert.throws(() => cleanBinaryPayload(new Uint8Array(resizable), "test"), /resizable/i);

  const ab = new ArrayBuffer(8);
  ab.transfer();
  assert.throws(() => cleanBinaryPayload(ab, "test"), /detached/i);

  const raw = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const sub = raw.subarray(1, 4);
  const clean = cleanBinaryPayload(sub, "test");
  assert.equal(clean.byteOffset, 0);
  assert.equal(clean.byteLength, clean.buffer.byteLength);
  assert.deepEqual([...clean], [2, 3, 4]);
  assert.notEqual(clean.buffer, raw.buffer);
}

// 6. Permission gating & MAX_EXPORT_BYTES boundary (16 MB normal vs 128 MB files.export).
(async () => {
  require(appFile("parts.js"));
  require(appFile("spatial.js"));
  require(appFile("altium-rules.js"));
  require(appFile("rules.js"));
  require(appFile("connectivity.js"));
  require(appFile("zip.js"));
  require(appFile("keymap.js"));
  require(appFile("proposal.js"));
  require(appFile("diff-props.js"));
  require(appFile("extension-host-worker.js"));
  require(appFile("extensions.js"));
  const {realmWorker} = require("../extensions/extension-realm.js");

  const project = globalThis.AtriumParts.example();
  const denied = globalThis.AtriumAPI.headless(globalThis.Atrium.clone(project), {
    extension: {id: "no.perms", permissions: {}}
  });
  assert.throws(() => denied.api.slides.list(), /read:project/);
  assert.throws(() => denied.api.slides.render("s1"), /read:project/);
  assert.throws(() => denied.api.files.export("out.pptx", new Uint8Array(4)), /outputs:write/);

  let exportedSize = 0;
  const X = globalThis.AtriumExtensions;
  X.attach({
    project: () => project,
    documentId: () => project.documents[0].id,
    revision: () => 1,
    selection: () => [],
    select() {},
    edit(fn) { fn(); },
    info() {},
    exportFile(name, data) { exportedSize = data.byteLength; return true; }
  }, {
    createWorker: realmWorker,
    consent: r => Object.fromEntries(r.permissions.map(p => [p, true]))
  });
  try {
    await X.install({
      "waffle-extension.json": JSON.stringify({
        id: "test.export-limit", name: "Export Limit", version: "1.0.0", apiVersion: 1, main: "main.js",
        permissions: ["outputs:write", "ui:command"], activationEvents: ["onCommand:test.big"]
      }),
      "main.js": `exports.activate = api => {
        api.commands.register("test.big", async () => {
          const big = new Uint8Array(17 * 1024 * 1024);
          await api.files.export("big.pptx", api.transfer(big));
          let rejected = false;
          try { await api.storage.set("k", "x".repeat(17 * 1024 * 1024)); } catch (e) { rejected = /too large/i.test(e.message); }
          return {rejected};
        });
      };`
    });
    const res = await X.execute("test.big");
    assert.equal(exportedSize, 17 * 1024 * 1024, "files.export allows >16 MB up to 128 MB");
    assert.equal(res.rejected, true, "normal RPCs remain capped at 16 MB");
  } finally {
    await X.uninstall("test.export-limit").catch(() => {});
    X.shutdown();
  }

  console.log("PASS pptx-export: sandboxed zip/ooxml/main, CRC-32, notes escaping, links, 4:3 letterboxing, table pagination, memory safety, limits");
})().catch(err => { console.error(err); process.exitCode = 1; });
