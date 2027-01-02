"use strict";
// Drop receiver, bounded PDF bytes, one-shot consent, stale-target/cancellation, and editor drop handlers.
const assert = require("node:assert/strict"), {loadApp, encode, withGlobals} = require("../support/project-test.cjs"); loadApp("translator-table", "translator-registry", "drop-receiver");
const D = WaffleDrop, content = encode("%PDF-1.7\nexample"); const source = (bytes = content) => ({files: [{name: "About PCB.pdf", mime: "application/pdf", size: bytes.length, bytes}]});
const sheet = {kind: "sheet", id: "selected-sheet", point: [12, -2]}, code = expected => err => err?.code === expected;
async function main() {
  const pdf = source().files[0], bom = Uint8Array.from([239, 187, 191, ...content]);
  assert.deepEqual([D.fileMetadata(pdf).kind, (await D.readBytes(pdf)).bytes, (await D.readBytes(source(bom).files[0])).bytes], ["pdf", content, bom]);
  await assert.rejects(D.readBytes({...pdf, bytes: new Uint8Array(content.length)}), code("invalid_payload"));
  await assert.rejects(D.readBytes({...pdf, size: content.length + 1}), code("invalid_payload"));
  for (const [fn, c] of [[() => D.fileMetadata({...pdf, name: "../report.pdf"}), "invalid_name"], [() => D.fileMetadata({...pdf, mime: "image/svg+xml"}), "invalid_payload"],
    [() => D.fileMetadata({...pdf, size: 129 * 1024 ** 2}), "resource_limit"], [() => D.describe({kind: "pdf", id: "no-file"}, sheet), "ungranted_source"],
    [() => D.describe(source(), {kind: "board"}), "unsupported_target"], [() => D.describe(source(), {...sheet, point: [Infinity, 25]}), "invalid_target"],
    [() => D.describe({files: Array(33).fill(pdf)}, sheet), "resource_limit"], [() => D.fileMetadata({name: "deck.pptx", size: 64}), "unsupported_type"]]) assert.throws(fn, code(c), c);
  assert.deepEqual([D.describe({kind: "bom-row", id: "row-5"}, {kind: "board"}).route, D.describe({kind: "net", id: "net-7"}, {kind: "rule"}).route], ["place-library", "scope-rule"]);
  for (const name of ["board.kicad_dru", "board.sch", "board.brd", "board.epro", "board.esch", "board.epcb", "board.eprj", "board.epro2", "board.esch2",
    "board.epcb2", "board.eprj3", "board.eprj2", "board.dsn", "Variants.lst", "board.json", "outline.dxf", "board.emn", "board.idf", "board.emp", "board.idx", "board.xml", "board.net",
    "board.frp", "board.stackup", "board.rul", "parts.dblib", "parts.svndblib", "parts.xlsx", "parts.tsv"])
    assert.deepEqual([D.fileMetadata({name, size: 64}).kind, D.describe({files: [{name, size: 64}]}, {kind: "workspace"}).route], ["design", "open-design"], name);
  for (const name of ["parts.lbr", "parts.intlib", "parts.schlib", "parts.pcblib", "parts.kicad_sym", "parts.kicad_mod", "parts.olb", "parts.wlib", "parts.atrlib"])
    assert.deepEqual([D.fileMetadata({name, size: 64}).kind, D.describe({files: [{name, size: 64}]}, {kind: "sheet", point: [0, 0]}).route], ["library", "place-library"], name);
  for (const [f, re] of [["deck.pptx", /exports PowerPoint \(\.pptx\).*cannot open \.pptx/i], ["top.gbr", /Gerber Viewer/i], ["installer.dmg", /cannot open \.dmg/i]])
    assert.match(D.unsupportedReason(f), re);
  let streamed = 0, stopped = 0;
  const stream = chunks => ({getReader() { let i = 0; return {async read() { streamed++; return i < chunks.length ? {done: false, value: chunks[i++]} : {done: true}; },
    async cancel() { stopped++; }, releaseLock() {}}; }});
  const {bytes: _b, ...metadata} = pdf;
  assert.deepEqual([(await D.readBytes({...metadata, stream: () => stream([content.subarray(0, 8), content.subarray(8)])})).bytes, streamed, stopped], [content, 3, 0]);
  await assert.rejects(D.readBytes({...metadata, stream: () => stream([new Uint8Array(content.length + 1)])}), code("invalid_payload")); assert.equal(stopped, 1);
  let enabled = false, reads = 0, edited = 0, released = 0; const scope = {}, replacement = {}; let active = scope;
  const receiver = D.createReceiver({enabled: () => enabled, current: t => t === active, handlers: {
    "insert-pdf": ({inputs, target, signal}) => {
      assert.ok(!signal.aborted); assert.deepEqual([inputs[0].bytes, target], [content, sheet]); return {apply: () => (edited++, {inserted: true}), release: () => { released++; }};
    }
  }});
  assert.throws(() => receiver.capture(source(), sheet, scope), code("butter_disabled")); enabled = true;
  const choose = () => receiver.capture({files: [{...metadata, stream() { reads++; return stream([content]); }}]}, sheet, scope), blocked = choose();
  await assert.rejects(receiver.apply(blocked), code("consent_required")); assert.equal(reads, 0);
  await assert.rejects(receiver.apply(blocked, () => false), code("consent_required")); assert.deepEqual([reads, receiver.inspect(blocked).state], [0, "cancelled"]);
  const kept = choose(), pub = receiver.inspect(kept); assert.ok(!JSON.stringify(pub).includes("%PDF") && pub.files[0].name === "About PCB.pdf"); pub.target.point[0] = 90;
  assert.deepEqual([await receiver.apply(kept, () => true), receiver.inspect(kept).state, edited, released], [{inserted: true}, "complete", 1, 1]);
  await assert.rejects(receiver.apply(kept, () => true), code("ungranted_source"));
  await assert.rejects(receiver.apply(choose(), () => (active = replacement, true)), code("stale_target")); assert.equal(reads, 1); active = scope; const cancelled = choose(); let allow;
  const pending = receiver.apply(cancelled, () => new Promise(r => { allow = r; }));
  assert.equal(receiver.cancel(cancelled), true); allow(true); await assert.rejects(pending, code("cancelled")); assert.deepEqual([edited, released], [1, 1]);
  let allowCommit, grant, enter; const entered = new Promise(r => { enter = r; });
  const deferred = D.createReceiver({enabled: () => true, current: t => t === active, handlers: {
    "insert-pdf": ({inputs}) => ({apply: async ({commit}) => { grant = inputs[0]; await new Promise(r => { allowCommit = r; enter(); }); commit(); edited++; }})
  }});
  const preparing = deferred.capture({files: [pdf]}, sheet, scope), started = deferred.apply(preparing, () => true); await Promise.race([entered, started]);
  assert.equal(deferred.inspect(preparing).state, "preparing"); assert.throws(() => D.consumeMedia(grant, {...pdf}), code("ungranted_source"));
  assert.deepEqual(D.consumeMedia(grant, pdf), content); assert.throws(() => D.consumeMedia(grant, pdf), code("ungranted_source"));
  assert.equal(deferred.cancel(preparing), true); allowCommit(); await assert.rejects(started, code("cancelled")); assert.equal(edited, 1);

  // Editor drop handlers across lazy loads & superseding transfers
  loadApp("project-session"); const original = {id: "p", doc: {id: "d", items: [{id: "part"}]}}, canvas = {}, calls = []; let project = original, revision = 0, change = false;
  const host = {project: () => project, doc: () => project.doc, canvas: () => canvas, revision: () => revision, on() {},
    selectDocument() { if (change) revision++; }, select() { calls.push("select"); }, zoomTo() {}, defs: () => new Map()};
  await withGlobals({
    WaffleNavHost: host, document: {addEventListener() {}, removeEventListener() {}, querySelector: () => null, getElementById: () => null},
    WafflePrefs: {get: () => true, on() {}}, Waffle: {bounds() {}, itemPoints() {}}, WaffleButter: {run: () => ({result: {status: "found", target: {documentId: "d", objectId: "part"}}})},
    WaffleLazy: {register() {}, async need(name) {
      if (name === "WaffleDropUI") return {install() {}}; if (name === "WaffleUIKit") return {};
      if (name === "WaffleDatasheets") return {referenceBytes({beforeCommit}) { beforeCommit(); revision++; return {id: "pdf"}; }}; if (change) project = structuredClone(original);
      return {apply() { calls.push("move"); }, show() { calls.push("show"); }};
    }}
  }, async () => {
    loadApp("drop-ui", "drop-editor");
    const drop = async (kind, target) => {
      let token; WaffleDropEditor.offer({isTrusted: true, type: "dragstart", target: document, dataTransfer: {setData(_, id) { token = id; }}}, {kind, id: "part"});
      await WaffleDropEditor.reference({isTrusted: true, token}, host, {kind: target});
    };
    for (change of [true, false]) {
      await drop("tab", "window"); await drop("navigator-result", "board"); await WaffleDropEditor.handle({isTrusted: true, files: source().files, target: {closest: () => true}}, host);
      assert.deepEqual(calls, change ? [] : ["move", "select", "show"]);
    }
    const timers = new Set(), paused = [];
    await withGlobals({setInterval: fn => (timers.add(fn), fn), clearInterval: fn => timers.delete(fn)}, async () => {
      WaffleLazy.need = () => new Promise(r => paused.push(() => r({apply() {}}))); const first = drop("tab", "window"); await new Promise(setImmediate);
      const second = drop("tab", "window"); await new Promise(setImmediate); assert.equal(timers.size, 1); const [newTimer] = timers;
      paused[0](); await first; assert.deepEqual([...timers], [newTimer]); paused[1](); await second; assert.equal(timers.size, 0);
    });
    WaffleLazy.need = async () => ({}); const c = new AbortController(), consent = WaffleDropUI.consent({}, c.signal); c.abort(); assert.equal(await consent, false);
  });
  console.log("PASS drop-receiver");
}
require("../support/async-suite.cjs")(main);
