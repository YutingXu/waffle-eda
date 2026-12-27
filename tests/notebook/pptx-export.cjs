"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const {appFile} = require("../support/app-source-paths.cjs");

const EXT_DIR = path.resolve(__dirname, "../../extensions/pptx");

// zlib.crc32 where Node has it (an independent check), else the table CRC-32 (JavaScriptCore shim).
const CRC_TABLE = Array.from({length: 256}, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = typeof zlib.crc32 === "function" ? data => zlib.crc32(data)
  : data => { let c = 0xffffffff; for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

// A strict well-formedness check for the XML the builder writes (no DTD, comments or CDATA):
// one root, balanced tags, quoted and unique attributes, known entities, XML 1.0 characters.
const NAME = /^[A-Za-z_][\w.:-]*$/;
function assertWellFormed(part, xml) {
  const fail = why => assert.fail(part + " is not well-formed XML: " + why);
  for (const ch of xml) {
    const c = ch.codePointAt(0);
    if (!(c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff)))
      fail("character U+" + c.toString(16).toUpperCase().padStart(4, "0") + " is not allowed");
  }
  let body = xml;
  const decl = /^<\?xml version="1\.0" encoding="UTF-8" standalone="yes"\?>\n?/.exec(body);
  if (!decl) fail("missing XML declaration");
  body = body.slice(decl[0].length);
  const text = t => {
    if (t.includes("<") || t.includes(">")) fail("stray angle bracket in " + JSON.stringify(t.slice(0, 40)));
    for (const m of t.matchAll(/&([^;]*);?/g)) if (!/^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);$/.test(m[0])) fail("bad entity " + m[0]);
  };
  const stack = [];
  let roots = 0, pos = 0;
  const tag = /<(\/?)([^\s/>]+)((?:\s+[^\s=]+="[^"]*")*)\s*(\/?)>/y;
  while (pos < body.length) {
    const lt = body.indexOf("<", pos);
    const chunk = body.slice(pos, lt < 0 ? body.length : lt);
    if (chunk.trim() && !stack.length) fail("text outside the root element");
    text(chunk);
    if (lt < 0) break;
    tag.lastIndex = lt;
    const m = tag.exec(body);
    if (!m) fail("malformed tag at " + JSON.stringify(body.slice(lt, lt + 60)));
    const [whole, close, name, attrs, selfClose] = m;
    if (!NAME.test(name)) fail("bad element name " + name);
    if (close) {
      if (attrs || selfClose) fail("attributes on end tag " + name);
      if (stack.pop() !== name) fail("mismatched end tag " + name);
    } else {
      if (!stack.length && roots++) fail("more than one root element");
      const seen = new Set();
      for (const a of attrs.matchAll(/([^\s=]+)="([^"]*)"/g)) {
        if (!NAME.test(a[1])) fail("bad attribute name " + a[1]);
        if (seen.has(a[1])) fail("duplicate attribute " + a[1] + " on " + name);
        seen.add(a[1]);
        text(a[2]);
      }
      if (!selfClose) stack.push(name);
    }
    pos = lt + whole.length;
  }
  if (stack.length) fail("unclosed " + stack.join(" > "));
  if (roots !== 1) fail("no root element");
}

// Every .xml and .rels part of a package, checked here and (where Python runs) by Python's parser.
const xmlParts = [];
function checkParts(label, entries) {
  let n = 0;
  for (const [name, data] of entries) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const xml = Buffer.from(data).toString("utf8");
    assertWellFormed(label + ":" + name, xml);
    xmlParts.push([label + ":" + name, xml]);
    n++;
  }
  assert.ok(n > 0, label + " has XML parts");
}
function pythonParsesParts() {
  let spawnSync;
  try { ({spawnSync} = require("node:child_process")); } catch { return "skipped"; }
  const script = "import sys, json, xml.dom.minidom as m\nbad = []\nfor name, text in json.load(sys.stdin):\n    try: m.parseString(text.encode('utf-8'))\n    except Exception as e: bad.append(name + ': ' + str(e))\nprint(json.dumps(bad))";
  let r;
  try { r = spawnSync("python3", ["-I", "-c", script], {input: JSON.stringify(xmlParts), encoding: "utf8", maxBuffer: 64 << 20}); } catch { return "skipped"; }
  if (r.error || r.status == null) return "skipped";
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [], "Python's XML parser accepts every part");
  return "checked";
}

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
    assert.equal(crc32(data), crc, "CRC-32 matches for " + name);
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
    const context = vm.createContext({Uint8Array, Uint32Array, DataView, ArrayBuffer, TextEncoder, Map, Set, Date, Math, Number, String, Array, Object, Error, JSON});
    const fn = vm.runInContext(wrapped, context);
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

  // The notes master has its own theme part (theme2), declared in [Content_Types].xml.
  assert.ok(entries.has("ppt/theme/theme2.xml"));
  assert.match(text("ppt/notesMasters/_rels/notesMaster1.xml.rels"), /Target="\.\.\/theme\/theme2\.xml"/);
  assert.match(text("ppt/slideMasters/_rels/slideMaster1.xml.rels"), /Target="\.\.\/theme\/theme1\.xml"/);
  assert.match(text("[Content_Types].xml"), /<Override PartName="\/ppt\/theme\/theme2\.xml" ContentType="application\/vnd\.openxmlformats-officedocument\.theme\+xml"\/>/);
  checkParts("mixed deck", entries);
}

// 3b. Characters XML 1.0 forbids never reach a part: C0 controls and U+FFFE/U+FFFF are dropped,
// a lone surrogate becomes U+FFFD, and a real surrogate pair (an emoji) is kept.
{
  assert.equal(ooxml.escXml("a\uFFFEb\uFFFFc\u0001d"), "abcd");
  assert.equal(ooxml.escXml("x\uD800y\uDC00z"), "x\uFFFDy\uFFFDz");
  assert.equal(ooxml.escXml("\uD83D\uDE00 & <ok>"), "\uD83D\uDE00 &amp; &lt;ok&gt;");
  assert.equal(ooxml.escXml("end\uD83D"), "end\uFFFD");
  const hostile = "Amp\uFFFE\uFFFF\uD800 \uD83D\uDE00 <&>\u0007";
  const entries = parseZip(ooxml.build({
    title: hostile + " \u2014 Slides",
    slides: [{title: hostile, aspect: "16:9", width: 1920, height: 1080, png: PNG_1X1, notes: hostile, uri: "waffle://p/\uFFFF"}],
    tables: [{title: hostile, headerRows: 1, rows: [["A\uFFFE", "B"], ["\uDFFF", "\uD83D\uDE00"]]}]
  }));
  const core = Buffer.from(entries.get("docProps/core.xml")).toString("utf8");
  assert.match(core, /<dc:title>Amp\uFFFD \uD83D\uDE00 &lt;&amp;&gt; \u2014 Slides<\/dc:title>/);
  checkParts("hostile text", entries);
}

// 3c. Table pagination clips merges to each page instead of dropping them.
{
  const deck = ooxml.EMU_16_9;
  const covered = (pages, col) => {
    // Absolute body rows a page's vertical merges in `col` cover, mapped back through the page rows.
    const rows = [];
    let base = 1; // header row 0 repeats on every page
    for (const page of pages) {
      for (const m of page.merges) if (m.c === col && m.r >= 1) for (let k = 0; k < m.rows; k++) rows.push(base + m.r - 1 + k);
      base += page.rows.length - 1;
    }
    return rows;
  };
  const body = n => Array.from({length: n}, (_, i) => ["S" + i, "v" + i]);

  // A merge that starts where a page starts and is taller than a page.
  const tall = ooxml.paginateTable({title: "Tall", headerRows: 1, rows: [["Group", "Value"], ...body(40)],
    merges: [{r: 1, c: 0, rows: 30, columns: 1}]}, deck);
  assert.ok(tall.length >= 3);
  const maxRows = tall[0].rows.length;
  assert.deepEqual(covered(tall, 0), Array.from({length: 30}, (_, i) => i + 1), "the tall merge survives, split per page");
  for (const page of tall) {
    assert.ok(page.rows.length <= maxRows);
    assert.equal(page.rows[0][0], "Group", "header repeated");
    for (const m of page.merges) assert.ok(m.r + m.rows <= page.rows.length, "merge clipped to its page");
  }
  assert.equal(tall[1].rows[1][0], "S0", "a merge continued on the next page shows its text again");

  // A merge that starts mid-page and fits on one page moves the break before it (kept whole).
  const cap = maxRows - 1;
  const mid = ooxml.paginateTable({title: "Mid", headerRows: 1, rows: [["G", "V"], ...body(40)],
    merges: [{r: cap - 2, c: 1, rows: 5, columns: 1}]}, deck);
  const whole = mid.flatMap(p => p.merges.filter(m => m.c === 1));
  assert.equal(whole.length, 1);
  assert.equal(whole[0].rows, 5, "a short merge is not split");

  // Merges crossing several page boundaries, also with two columns and no header.
  const wide = ooxml.paginateTable({title: "Wide", headerRows: 0, rows: body(50),
    merges: [{r: 3, c: 0, rows: 45, columns: 2}, {r: 99, c: 0, rows: 2, columns: 1}, {r: 1, c: 0, rows: 0, columns: 1}]}, deck);
  let total = 0;
  for (const page of wide) for (const m of page.merges) { assert.equal(m.columns, 2); assert.ok(m.r + m.rows <= page.rows.length); total += m.rows; }
  assert.equal(total, 45, "every row of the wide merge stays merged; out-of-range merges are dropped");

  // The paginated slides are valid tables: the anchor carries rowSpan, covered cells vMerge.
  const entries = parseZip(ooxml.build({slides: [], tables: [{title: "Tall", headerRows: 1, rows: [["Group", "Value"], ...body(40)], merges: [{r: 1, c: 0, rows: 30, columns: 1}]}]}));
  const slide2 = Buffer.from(entries.get("ppt/slides/slide2.xml")).toString("utf8");
  assert.match(slide2, /<a:tc rowSpan="\d+">/);
  assert.match(slide2, /vMerge="1"/);
  checkParts("tall table", entries);
}

// 3d. A slide that could not be rendered keeps its place, title, link and notes, with a note
// in place of its artwork; later slides still number their images from 1.
{
  const entries = parseZip(ooxml.build({
    slides: [
      {title: "Broken <one>", aspect: "16:9", error: "The source of slide \u201cBroken\u201d is unavailable (missing-frame).", notes: "Say sorry", uri: "waffle://p/s1"},
      {title: "Fine", aspect: "16:9", width: 1920, height: 1080, png: PNG_1X1, recordLinks: [{href: "waffle://p/r1", box: [0, 0, 1, 1]}]}
    ]
  }));
  const s1 = Buffer.from(entries.get("ppt/slides/slide1.xml")).toString("utf8");
  const r1 = Buffer.from(entries.get("ppt/slides/_rels/slide1.xml.rels")).toString("utf8");
  assert.match(s1, /This slide could not be exported\./);
  assert.match(s1, /missing-frame/);
  assert.doesNotMatch(s1, /<p:pic>/);
  assert.doesNotMatch(r1, /relationships\/image/);
  assert.ok(entries.has("ppt/notesSlides/notesSlide1.xml"));
  assert.ok(entries.has("ppt/media/image1.png"));
  assert.equal(entries.has("ppt/media/image2.png"), false);
  assert.match(Buffer.from(entries.get("ppt/slides/_rels/slide2.xml.rels")).toString("utf8"), /media\/image1\.png/);
  checkParts("gap deck", entries);
  assert.throws(() => ooxml.build({slides: [{title: "No image", aspect: "16:9"}]}), /PNG/);
}

// 3e. The command: a failed slide leaves a gap (reported), like the PDF export; every slide
// failing fails the export; the running size stops rendering past the export limit.
const commandTests = (async () => {
  const fakeApi = (slides, render, saved = {}) => {
    const commands = new Map();
    const calls = {render: [], export: null};
    const api = {
      commands: {register: (id, fn) => commands.set(id, fn)},
      ui: {setStatus: async () => {}, clearStatus: async () => {}, showMessage: async () => {}},
      slides: {
        list: async () => ({projectId: "p", projectName: "Deck", slides}),
        render: async (id, o) => { calls.render.push([id, o]); return render(id, o); }
      },
      bom: async () => null,
      transfer: v => v,
      files: {export: async (name, bytes) => { calls.export = {name, bytes}; Object.assign(saved, {name, bytes}); return true; }}
    };
    mainMod.activate(api);
    return {run: args => commands.get("pptx.exportSlides")(args), calls};
  };
  const slides = ["s1", "s2", "s3"].map((id, i) => ({id, name: "Slide " + (i + 1), aspect: "16:9", notes: "", uri: "waffle://p/" + id}));
  const ok = () => ({width: 1920, height: 1080, png: PNG_1X1, warnings: [], recordLinks: [], tables: []});

  const gap = fakeApi(slides, id => { if (id === "s2") throw Error("frame removed"); return ok(); });
  const r = await gap.run({});
  assert.equal(r.exported, true);
  assert.equal(r.count, 3);
  assert.equal(r.failed, 1);
  // The command runs in its own realm: copy its arrays and objects before deep comparisons.
  assert.deepEqual([...r.warnings], ["Slide 2: not exported (frame removed)"]);
  assert.deepEqual(gap.calls.render.map(c => c[0]), ["s1", "s2", "s3"], "rendering continues after a failed slide");
  assert.deepEqual({...gap.calls.render[0][1]}, {includeTitle: false, includeTables: false}, "unset options are not sent");
  const deck = parseZip(gap.calls.export.bytes);
  assert.match(Buffer.from(deck.get("ppt/slides/slide2.xml")).toString("utf8"), /could not be exported[\s\S]*frame removed/);
  checkParts("command deck", deck);

  const none = fakeApi(slides, () => { throw Error("no renderer"); });
  await assert.rejects(none.run({}), /No slide could be exported\. no renderer/);
  assert.equal(none.calls.export, null);

  const huge = new Uint8Array(70e6);
  const big = fakeApi(slides, () => ({...ok(), png: huge}));
  await assert.rejects(big.run({}), /larger than 128 MB/);
  assert.equal(big.calls.render.length, 2, "rendering stops once the running total passes the limit");
  assert.equal(big.calls.export, null, "nothing is exported");
})();

// 4. Dedicated 4:3 deck picks 4:3 presentation dimensions.
{
  const bytes43 = ooxml.build({
    slides: [{title: "S1", aspect: "4:3", width: 1920, height: 1440, png: PNG_1X1}]
  });
  const entries43 = parseZip(bytes43);
  const pres43 = Buffer.from(entries43.get("ppt/presentation.xml")).toString("utf8");
  assert.match(pres43, /<p:sldSz cx="9144000" cy="6858000" type="screen4x3"\/>/);
}

// 5. TypedArray / ArrayBuffer memory safety via WaffleAPI.cleanBinaryPayload (loaded via appFile).
{
  require(appFile("model.js"));
  require(appFile("commit.js"));require(appFile("headless-keeper.js"));
  require(appFile("atrium-api.js"));
  const {cleanBinaryPayload} = globalThis.WaffleAPI;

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
require("../support/async-suite.cjs")(async () => {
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
  require(appFile("project-session.js"));
  require(appFile("extensions.js"));
  const {realmWorker, realms} = require("../extensions/extension-realm.js");

  const project = globalThis.WaffleParts.example();
  const denied = globalThis.WaffleAPI.headless(globalThis.Waffle.clone(project), {
    extension: {id: "no.perms", permissions: {}}
  });
  assert.throws(() => denied.api.slides.list(), /read:project/);
  assert.throws(() => denied.api.slides.render("s1"), /read:project/);
  assert.throws(() => denied.api.files.export("out.pptx", new Uint8Array(4)), /outputs:write/);

  let exportedSize = 0;
  const X = globalThis.WaffleExtensions;
  X.attach({
    project: () => project,
    documentId: () => project.documents[0].id,
    revision: () => 1,
    selection: () => [],
    select() {},
    edit(fn) { fn(); },
    info() {},
    exportFile(name, data) { exportedSize = typeof data === "string" ? data.length : data.byteLength; return true; }
  }, {
    createWorker: realmWorker,
    consent: r => Object.fromEntries(r.permissions.map(p => [p, true]))
  });
  try {
    await X.install({
      "waffle-extension.json": JSON.stringify({
        id: "test.export-limit", name: "Export Limit", version: "1.0.0", apiVersion: 1, main: "main.js",
        permissions: ["outputs:write", "ui:command"], activationEvents: ["onCommand:test.big", "onCommand:test.transfer"]
      }),
      "main.js": `exports.activate = api => {
        api.commands.register("test.big", async () => {
          const big = new Uint8Array(17 * 1024 * 1024);
          await api.files.export("big.pptx", api.transfer(big));
          let rejected = false;
          try { await api.storage.set("k", "x".repeat(17 * 1024 * 1024)); } catch (e) { rejected = /too large/i.test(e.message); }
          return {rejected};
        });
        api.commands.register("test.transfer", () => {
          const msg = f => { try { f(); return "no error"; } catch (e) { return e.message; } };
          const whole = new ArrayBuffer(8), view = new Uint8Array(8);
          const backing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), aliased = backing.subarray(2, 6);
          const copy = api.transfer(aliased);
          const gone = new ArrayBuffer(8); gone.transfer();
          return {
            wholeSame: api.transfer(whole) === whole, viewSame: api.transfer(view) === view,
            aliasedSame: copy === aliased, aliasedOffset: copy.byteOffset, aliasedLength: copy.byteLength,
            aliasedBuffer: copy.buffer.byteLength, aliasedBytes: Array.from(copy).join(","), sourceIntact: backing.byteLength === 8,
            shared: typeof SharedArrayBuffer === "function" ? msg(() => api.transfer(new SharedArrayBuffer(8))) : "skip",
            sharedView: typeof SharedArrayBuffer === "function" ? msg(() => api.transfer(new Uint8Array(new SharedArrayBuffer(8)))) : "skip",
            resizable: msg(() => api.transfer(new Uint8Array(new ArrayBuffer(8, {maxByteLength: 16})))),
            detached: msg(() => api.transfer(gone))
          };
        });
      };`
    });
    await X.install({
      "waffle-extension.json": JSON.stringify({
        id: "test.no-export", name: "No Export", version: "1.0.0", apiVersion: 1, main: "main.js",
        permissions: ["ui:command"], activationEvents: ["onCommand:test.noexport"]
      }),
      "main.js": `exports.activate = api => { api.commands.register("test.noexport", () => true); };`
    });
    const res = await X.execute("test.big");
    assert.equal(exportedSize, 17 * 1024 * 1024, "files.export allows >16 MB up to 128 MB");
    assert.equal(res.rejected, true, "normal RPCs remain capped at 16 MB");

    // The worker's api.transfer: whole buffers move as they are, an aliased view comes back as a
    // compact copy, and shared, resizable and detached buffers are refused.
    const t = await X.execute("test.transfer");
    assert.deepEqual({...t}, {
      wholeSame: true, viewSame: true,
      aliasedSame: false, aliasedOffset: 0, aliasedLength: 4, aliasedBuffer: 4, aliasedBytes: "3,4,5,6", sourceIntact: true,
      shared: typeof SharedArrayBuffer === "function" ? "Cannot transfer a SharedArrayBuffer." : "skip",
      sharedView: typeof SharedArrayBuffer === "function" ? "Cannot transfer a SharedArrayBuffer." : "skip",
      resizable: "Cannot transfer a resizable ArrayBuffer.", detached: "Cannot transfer a detached ArrayBuffer."
    });

    // Calls straight into the host, as a worker would post them, with values a structured clone
    // can carry (the test realm itself only passes JSON): the real sizeOf and permission order.
    let rid = 90000;
    const hostCall = async (method, args) => {
      const worker = realms.filter(r => !r.terminated && r.config && !r.config.ai).at(-1);
      const id = ++rid;
      worker.onmessage({data: {batch: [{t: "call", rid: id, method, args}]}});
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 0));
        const reply = worker.sent.flatMap(m => m.batch || []).find(m => m.t === "reply" && m.rid === id);
        if (reply) return reply;
      }
      assert.fail("no reply to " + method);
    };
    exportedSize = 0;
    if (typeof SharedArrayBuffer === "function") {
      const sab = await hostCall("files.export", ["x.bin", new SharedArrayBuffer(8)]);
      assert.equal(sab.ok, false); assert.match(sab.error.message, /SharedArrayBuffer is not allowed/);
      const sabView = await hostCall("files.export", ["x.bin", new Uint8Array(new SharedArrayBuffer(8))]);
      assert.match(sabView.error.message, /SharedArrayBuffer is not allowed/);
      const nested = await hostCall("storage.set", ["k", {data: new SharedArrayBuffer(8)}]);
      assert.match(nested.error.message, /SharedArrayBuffer is not allowed/);
    }
    const resizable = await hostCall("files.export", ["x.bin", new Uint8Array(new ArrayBuffer(8, {maxByteLength: 16}))]);
    assert.match(resizable.error.message, /Resizable ArrayBuffer is not allowed/);
    const gone = new ArrayBuffer(8); gone.transfer();
    const detached = await hostCall("files.export", ["x.bin", gone]);
    assert.match(detached.error.message, /Detached ArrayBuffer is not allowed/);
    const overBytes = await hostCall("files.export", ["x.bin", new Uint8Array(128e6 + 1)]);
    assert.equal(overBytes.ok, false);
    assert.match(overBytes.error.message, /exported file is too large \(128000001 bytes; the limit is 128 MB\)/);
    const overText = await hostCall("files.export", ["x.txt", "x".repeat(16e6 + 1)]);
    assert.match(overText.error.message, /API call is too large/, "text exports keep the 16 MB message limit");
    const overName = await hostCall("files.export", ["n".repeat(16e6 + 1), new Uint8Array(4)]);
    assert.match(overName.error.message, /API call is too large/, "the rest of an export call keeps the 16 MB limit");
    assert.equal(exportedSize, 0, "nothing over a limit reaches exportFile");
    const atText = await hostCall("files.export", ["x.txt", "y".repeat(1000)]);
    assert.equal(atText.ok, true); assert.equal(exportedSize, 1000);
    const bigView = await hostCall("files.export", ["x.bin", new Uint8Array(40e6)]);
    assert.equal(bigView.ok, true); assert.equal(exportedSize, 40e6, "bytes above 16 MB export");

    // Without outputs:write the permission error comes first, before any size work.
    await X.execute("test.noexport");
    const denied = await hostCall("files.export", ["x.bin", new Uint8Array(128e6 + 1)]);
    assert.match(denied.error.message, /needs the outputs:write permission for files\.export/);
    const deniedText = await hostCall("files.export", ["x.txt", "x".repeat(16e6 + 1)]);
    assert.match(deniedText.error.message, /outputs:write/);

    // Replies move only buffers that nothing else shares: a whole ArrayBuffer or a view over a
    // whole buffer, directly or as slides.render's png; never aliased, shared or resizable ones.
    const RT = X._replyTransfers, whole = new ArrayBuffer(4), full = new Uint8Array(8);
    assert.deepEqual(RT(whole), [whole]);
    assert.deepEqual(RT(full), [full.buffer]);
    assert.deepEqual(RT({width: 1, png: full}), [full.buffer]);
    assert.equal(RT(full.subarray(1, 3)), null);
    assert.equal(RT({png: full.subarray(1)}), null);
    assert.equal(RT(new ArrayBuffer(4, {maxByteLength: 8})), null);
    if (typeof SharedArrayBuffer === "function") assert.equal(RT(new Uint8Array(new SharedArrayBuffer(4))), null);
    assert.equal(RT({value: 1}), null);
    assert.equal(RT("text"), null);
  } finally {
    await X.uninstall("test.export-limit").catch(() => {});
    await X.uninstall("test.no-export").catch(() => {});
    X.shutdown();
  }

  await commandTests;
  const python = pythonParsesParts();
  console.log("PASS pptx-export: sandboxed zip/ooxml/main, CRC-32, XML well-formedness (" + xmlParts.length + " parts; Python " + python +
    "), notes escaping, links, 4:3 letterboxing, table pagination and merges, failed-slide gaps, memory safety, transfer, export limits");
});
