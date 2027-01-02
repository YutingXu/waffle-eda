"use strict";
// The licensed board exercises binary compound streams, native storage and real
// source meshes. The asymmetric two-body component covers holes and both sides.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const module of ["model", "board-shape", "source-file", "altium-ids", "altium-rules", "pcb-import", "pcb-patch", "source-copy", "sexpr", "import-formats", "io",
  "step-import", "step-export", "part-models", "part-files", "undo-store", "view3d", "altium-library-export", "altium-export", "jobs", "import-worker-client", "translator-jobs", "step-jobs", "edit-selection", "paste-plan", "board-edit", "blocks", "selection-clipboard", "panel", "translator-table", "translator-registry", "drop-receiver", "drop-data", "proposal"]) require(require("../support/app-source-paths.cjs").appFile(module + ".js"));

const {reopenAltium} = require("../support/altium-folder.cjs");
require("../support/3d-geometry.cjs");
const A = Waffle, S = WaffleSTEP, I = WaffleSTEPImport, J = WaffleSTEPJobs, V = Waffle3D, U = WaffleUndoStore, Jn = WaffleJournal;
const background = require("../support/inline-worker.cjs")();
const dir = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
const name = "PiDP11IOExpander.PcbDoc", original = new Uint8Array(fs.readFileSync(path.join(dir, name)));
const enc = new TextEncoder(), fmt = WaffleImportFormats;
const projectFor = parsed => ({...A.project("Bodies"), documents: parsed.documents, library: parsed.library});
const records = doc => doc.items.flatMap(i => i.bodies3d || []).concat(doc.bodies3d || []);
const near = (a, b, tolerance = .00002) => assert.ok(Math.abs(a - b) <= tolerance, a + " versus " + b);
const file = (f, counter) => ({name: f.name, size: f.bytes.length, async arrayBuffer() { counter.n++; return f.bytes; }});

// Public PiDP Rev A (BSD-2-Clause), saved as ASCII by Altium Designer 26.12.2.9.
// Normalize numerical formatting and record order. This independent checksum covers
// every owner/model identity, transform, height, colour and native contour vertex.
function nativeBodySignature(content) {
  const rows = content.split(/\r\n|\r|\n/).filter(s => /(?:^|\|)RECORD=ComponentBody\|/.test(s))
    .map(s => Object.fromEntries(s.split("|").filter(v => v.includes("=")).map(v => v.split("="))))
    .sort((a, b) => Number(a.COMPONENT) - Number(b.COMPONENT));
  const measured = rows.map(p => {
    const ticks = key => Math.round(Number(p[key].replace(/mil$/, "")) * 10000);
    const angles = ["MODEL.2D.ROTATION", "MODEL.3D.ROTX", "MODEL.3D.ROTY", "MODEL.3D.ROTZ"].map(key => +p[key]);
    const vertices = Array.from({length: +p.MAINCONTOURVERTEXCOUNT}, (_, i) => [
      +p["KIND" + i], ticks("VX" + i), ticks("VY" + i), ticks("CX" + i), ticks("CY" + i),
      +p["SA" + i], +p["EA" + i], ticks("R" + i)]);
    return [+p.COMPONENT, p.MODELID, p["MODEL.NAME"], +p["MODEL.CHECKSUM"], +p["MODEL.MODELTYPE"], p.LAYER, p.IDENTIFIER,
      +p.BODYPROJECTION, +p.BODYCOLOR3D, +p.BODYOPACITY3D, ticks("STANDOFFHEIGHT"), ticks("OVERALLHEIGHT"),
      ticks("MODEL.2D.X"), ticks("MODEL.2D.Y"), ticks("MODEL.3D.DZ"), ...angles, p.ISSHAPEBASED,
      +p.MAINCONTOURVERTEXCOUNT, +p.HOLECOUNT, ...vertices];
  });
  return WaffleSourceFile.sha256(enc.encode(JSON.stringify(measured)));
}

async function checkBodyWorker() {
  const text = fs.readFileSync(path.join(__dirname,"../fixtures/mcad/tray.step"),"utf8");
  const asset = n => ({stepText:text + "\n/* " + n + " */"}), sent = () => background.started.flatMap(w => w.asked.filter(m => m.work === "step.read").map(m => m.job.length));
  const inputs = Array.from({length:10}, (_, i) => asset(i)), results = [];
  await J.readAssets(inputs, {}, (input, result) => {assert.equal(input, inputs[results.length]); results.push(result);});
  assert.deepEqual(sent().slice(-2), [8,2], "small bodies go to the worker together");
  const expected = I.tessellate(text), asked = sent().length;
  for (const result of results) assert.deepEqual(result.parts, expected.parts);
  await J.readAssets(inputs, {}, (input, result) => assert.equal(result, I.cachedAsset(input)));
  assert.equal(sent().length, asked, "reopening the identical assets needs no worker");
  const abort = new AbortController(), cancelled = [asset("first"),asset("second")], received = [];
  await assert.rejects(() => J.readAssets(cancelled, {signal:abort.signal}, input => {received.push(input);abort.abort();}), /cancelled/);
  assert.deepEqual(received, [cancelled[0]]);
  assert.equal(I.cachedAsset(cancelled[1]), null);
  assert.ok(background.started.at(-1).stopped, "the unfinished request ends its worker");
}

// A damaged body costs that body, and the notes name it. The board and its other bodies stay.
function checkDamagedBodies() {
  const ring = points => points.map(([x, y], k) => "|VX" + k + "=" + x + "mm|VY" + k + "=" + y + "mm").join("");
  const square = [[2, 2], [6, 2], [6, 5], [2, 5]], body = (id, points, extra = "") => "RECORD=ComponentBody|LAYER=MECHANICAL1|IDENTIFIER=" + id +
    "|MODEL.MODELTYPE=0|MODEL.EXTRUDED.MINZ=0mm|MODEL.EXTRUDED.MAXZ=2mm" + extra + ring(points);
  const read = (...rows) => WaffleAltiumIO.read("p.PcbDoc", enc.encode(["RECORD=Board" + ring([[0, 0], [20, 0], [20, 20], [0, 20]]), ...rows].join("\r\n")));
  const whole = read(body("One", square)).documents[0];
  for (const [bad, note] of [[body("Dot", [[3, 3]]), /3D body contour could not be read/], [body("Turned", square, "|MODEL.2D.ROTATION=none"), /3D body could not be imported/]]) {
    const r = read(bad, body("One", square)), d = r.documents[0];
    assert.deepEqual(d.outline, whole.outline);
    // The body is named by its place among the records, which is one later here.
    assert.deepEqual({...records(d).at(-1), sourceRecord: null, modelId: null}, {...records(whole)[0], sourceRecord: null, modelId: null});
    assert.equal(r.notes.filter(n => note.test(n)).length, 1, r.notes.join("\n"));
  }
}

// An upright cylinder is drawn between its heights, as Altium's STEP export has it. One that lies down is named.
function checkCylinders() {
  const ring = Array.from({length: 48}, (_, k) => [5 + 2 * Math.cos(k * Math.PI / 24), 6 + 2 * Math.sin(k * Math.PI / 24)]);
  const row = (id, extra) => "RECORD=ComponentBody|LAYER=MECHANICAL1|IDENTIFIER=" + id + "|MODEL.MODELTYPE=2|MODEL.CYLINDER.RADIUS=2mm|MODEL.CYLINDER.HEIGHT=3mm|STANDOFFHEIGHT=1mm|OVERALLHEIGHT=4mm" + extra +
    ring.map(([x, y], k) => "|VX" + k + "=" + x + "mm|VY" + k + "=" + y + "mm").join("");
  const read = WaffleAltiumIO.read("p.PcbDoc", enc.encode(["RECORD=Board|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm", row("Post", ""), row("Roll", "|MODEL.3D.ROTX=90")].join("\r\n")));
  const drawn = S.model(projectFor(read), read.documents[0], {deterministic: true}).parts.filter(p => p.body);
  assert.deepEqual(drawn.map(p => [p.body.z0, p.body.z1].map(z => +z.toFixed(3))), [[1, 4]]);
  assert.equal(read.notes.filter(n => /^1 body record uses an unsupported 3D model type/.test(n)).length, 1, read.notes.join("\n"));
}

// Newer files end a flat body with its authored contour. It is the same body, drawn once.
function checkAuthoredContour() {
  const tick = mm => Math.round(mm / .00000254), points = [[2, 2], [6, 2], [6, 5], [2, 5]];
  const props = Buffer.from("|V7_LAYER=MECHANICAL1|IDENTIFIER=One|MODEL.MODELTYPE=0|MODEL.EXTRUDED.MINZ=0mm|MODEL.EXTRUDED.MAXZ=2mm\0", "latin1");
  const flat = Buffer.alloc(4 + 16 * points.length), shape = Buffer.alloc(4 + 37 * (points.length + 1));
  flat.writeUInt32LE(points.length); shape.writeUInt32LE(points.length);
  points.forEach(([x, y], i) => { flat.writeDoubleLE(tick(x), 4 + 16 * i); flat.writeDoubleLE(tick(y), 12 + 16 * i); });
  [...points, points[0]].forEach(([x, y], i) => { shape.writeInt32LE(tick(x), 5 + 37 * i); shape.writeInt32LE(tick(y), 9 + 37 * i); });
  const record = (...edges) => {
    const head = Buffer.alloc(27), data = Buffer.concat([props, ...edges]);
    head[0] = 12; head.writeUInt32LE(22 + data.length, 1); head[5] = 57; head.writeUInt16LE(65535, 12); head.writeUInt32LE(props.length, 23);
    return Buffer.concat([head, data]);
  };
  const board = Buffer.from("|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm\0", "latin1"), size = Buffer.alloc(4);
  size.writeUInt32LE(board.length);
  const read = row => WafflePCB.read("p.PcbDoc", new Map([["board6/data", Buffer.concat([size, board])], ["componentbodies6/data", row],
    ["shapebasedcomponentbodies6/data", record(shape)]]), null);
  const before = read(record(flat)), after = read(record(flat, shape));
  assert.equal(records(before.documents[0]).length, 1);
  assert.deepEqual(records(after.documents[0]), records(before.documents[0]));
  assert.deepEqual(after.notes, before.notes);
}

// Altium keeps a model's turn on the board in the model's own ROTZ: MODEL.2D.ROTATION is 0 in all 4,836 bodies
// counted in real files, and KiCad turns a model twice when the second field holds it. A file Waffle wrote
// earlier has the turn there and must still place the model the same way.
function checkBodyTurn() {
  const step = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/tray.step"), "utf8");
  // The three axes of the placed model, and where it stands from its part.
  const pose = (project, doc) => {
    const {matrix: a, model: {placement: {matrix: b}}} = S.model(project, doc, {deterministic: true, generated: false, deferBodyModels: true}).parts.find(p => p.source === "model");
    const m = b.map((_, k) => [0, 1, 2, 3].reduce((sum, n) => sum + a[n * 4 + k % 4] * b[(k >> 2) * 4 + n], 0)), part = doc.items.find(i => i.kind === "part");
    return [...m.slice(0, 12), m[12] - part.x, m[13] + part.y];
  };
  const reads = file => {
    const back = WaffleAltiumIO.read(file.name, file.bytes);
    for (const holder of [back.documents?.[0], ...back.library.map(d => d.footprint)]) for (const a of holder?.bodyModels || []) a.stepText = step;
    return back;
  };
  for (const side of ["Top", "Bottom"]) for (const [angle, turn] of [[0, 0], [90, 0], [33.3, 0], [33.3, 47], [0, 200]]) {
    const def = {id: "d", name: "PKG", prefix: "U", footprint: {name: "PKG", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: side}], shapes: [],
      bodyModels: [{id: "{11111111-1111-1111-1111-111111111111}", file: "tray.step", stepText: step}],
      bodies3d: [{type: "step", layer: "Mechanical 13", side, ownerSide: side, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]], identifier: "M",
        modelId: "{11111111-1111-1111-1111-111111111111}", at: [.5, .25], angle: turn, rotation: [10, 20, 30], dz: .1, minZ: 0, maxZ: 1}]}};
    const project = A.project("Turn"), doc = project.documents.find(d => d.kind === "pcb");
    doc.outline = [[0, 0], [40, 0], [40, 40], [0, 40]]; project.library = [def];
    doc.items = [{id: "p", kind: "part", def: "d", ref: "U1", value: "", x: 20, y: 15, angle, layer: side, pinNets: {}}];
    const same = (got, what) => pose(project, doc).forEach((v, k) => assert.ok(Math.abs(got[k] - v) <= 2e-5, [side, angle, turn, what, k, got[k], v].join(" ")));
    const out = WaffleAltiumExport.exportBoard(project, doc), back = reads(out);
    assert.match(out.content, /\|MODEL\.2D\.ROTATION=0\|/);
    same(pose(projectFor(back), back.documents[0]), "ASCII board");
    // The same body as an earlier Waffle wrote it.
    const n = +((turn - angle + 720) % 360).toFixed(4);
    const older = out.content.replace(/\|MODEL\.2D\.ROTATION=0\|/, "|MODEL.2D.ROTATION=" + n + "|").replace(/\|MODEL\.3D\.ROTZ=[^|]*/, "|MODEL.3D.ROTZ=30");
    const before = reads({name: out.name, bytes: enc.encode(older)});
    same(pose(projectFor(before), before.documents[0]), "earlier ASCII board");
    // A footprint library, placed the same way. (A library footprint is drawn for the top.)
    const lib = globalThis.WaffleAltiumLibraryExport.exportPcbLib([def], {name: "Turn"}), read = reads(lib);
    assert.match(Buffer.from([...WaffleAltiumIO.streams(lib.bytes)].find(([k]) => /^pkg\/data$/i.test(k))[1]).toString("latin1"), /\|MODEL\.2D\.ROTATION=0\|/);
    if (side === "Top") same(pose({...project, library: [{...read.library[0], id: "d"}]}, doc), "library");
  }
}

// The STEP models of placed bodies go with the parts: to another board, another project, a block and a panel.
function carriedModels(project, doc) {
  const E = WaffleEditSelection, defsOf = p => new Map(p.library.map(d => [d.id, d])), P = WafflePanel;
  const part = doc.items.find(i => i.bodies3d?.some(b => b.type === "step")), modelsOf = (p, d) => S.model(p, d, {}).parts.filter(q => q.source === "model");
  const wanted = modelsOf(project, doc).filter(q => q.id === part.id).length;
  assert.ok(wanted);
  const clip = E.capture(doc, defsOf(project), new Set([part.id]), false, project.blobs, project);
  const wire = WaffleSelectionClipboard.decode(WaffleSelectionClipboard.encode(clip, "t").data);
  const other = A.project("Other", []), board = other.documents.find(d => d.kind === "pcb") || (other.documents.push(A.sheet("pcb", "B")), other.documents.at(-1));
  board.outline = [[0, 0], [90, 0], [90, 90], [0, 90], [0, 0]];
  // Another model with the same id is there already, as another board has it.
  const [first] = clip.bodyModels, cube = S.export(other, board, {components: false});
  board.bodyModels = [{id: first.id, file: "cube.step", stepText: cube}];
  board.items.push({...A.clone(part), id: "there", bodies3d: A.clone(part.bodies3d).filter(b => b.type === "step").map(b => ({...b, modelId: first.id})), def: "here"});
  other.library.push({...A.clone(defsOf(project).get(part.def)), id: "here"});
  for (const [n, given] of [clip, clip, wire].entries()) {
    const ids = E.prepare(other, board, given, defsOf(other)).commit([20 * n, 40]), got = modelsOf(other, board);
    assert.equal(got.filter(q => ids.includes(q.id)).length, wanted, "pasted into another project");
    assert.ok(got.filter(q => ids.includes(q.id)).every(q => q.model.text !== cube), "with their own model");
    assert.ok(got.filter(q => q.id === "there").every(q => q.model.text === cube), "and the part that was there keeps its own");
  }
  assert.equal(board.bodyModels.length, 1 + clip.bodyModels.length, "each model once");
  const block = WaffleBlocks.capture(doc, defsOf(project), [-1e4, -1e4], [1e4, 1e4], "All"), empty = A.project("Block", []), at = empty.documents.find(d => d.kind === "pcb") || (empty.documents.push(A.sheet("pcb", "B")), empty.documents.at(-1));
  const plan = WaffleBlocks.prepare(empty, block, [0, 0]);
  empty.library.push(...plan.library); WaffleBodyModels.add(at, plan.items, plan.models); at.items.push(...plan.items); at.outline = doc.outline;
  assert.equal(modelsOf(empty, at).length, modelsOf(project, doc).length, "a block brings the models of its parts");
  // A panel of two boards that name different models with one id, turned over and rotated: each body where its board has it.
  const own = A.clone(project), left = own.documents.find(d => d.id === doc.id);
  left.bodies3d = A.clone(part.bodies3d);
  const right = {...A.clone(board), id: "right", stackup: left.stackup};
  own.documents.push(right); own.library.push(...other.library);
  const panel = P.create(own, {board: left.id, rows: 2, cols: 2, name: "P"}); own.documents.push(panel);
  panel.panel = P.normalize({...panel.panel, cells: {"0,1": {mirror: true}, "1,0": {rotation: 90}, "1,1": {board: right.id, rotation: 180}}});
  const flat = P.stepInput(own, panel, {}), whole = S.model(flat.project, flat.doc, {}), layout = P.layout(own, panel);
  const singles = new Map([left, right].map(d => [d.id, S.model(own, d, {})]));
  // Some points of a body, on the board or the panel.
  const mul = (M, [x, y, z]) => [0, 1, 2].map(k => M[k] * x + M[k + 4] * y + M[k + 8] * z + M[k + 12]);
  const points = q => (q.body ? q.body.loops[0].flatMap(s => s.a ? [[...s.a, q.body.z0], [...s.a, q.body.z1]] : []) : [[0, 0, 0], [3, 0, 0], [0, 2, 0], [0, 0, 1]].map(v => mul(q.model.placement.matrix, v))).map(v => mul(q.matrix, v));
  const free = whole.parts.filter(q => q.id === flat.doc.id), expected = [], close = (a, b) => a.length === b.length && a.every(v => b.some(w => Math.hypot(v[0] - w[0], v[1] - w[1], v[2] - w[2]) < 1e-3));
  for (const inst of layout.instances) for (const q of singles.get(inst.board.id).parts.filter(q => q.model || q.id === inst.board.id)) {
    const t = singles.get(inst.board.id).board.thickness, moved = points(q).map(([x, y, z]) => { const [X, Y] = inst.transform.at([x, -y]); return [X, -Y, inst.mirror ? t - z : z]; });
    expected.push([q, moved, inst]);
  }
  assert.equal(expected.length, whole.parts.filter(q => q.model).length + free.filter(q => !q.model).length);
  for (const [q, moved] of expected) assert.ok(whole.parts.some(o => !!o.model === !!q.model && (!q.model || o.model.text === q.model.text) && close(points(o), moved)),
    q.ref + " " + q.source + " stands where its board has it");
}

// A STEP file attached to a part is what every output shows, whatever bodies the import gave the part or its footprint.
function attachedModel(given) {
  const routes = {}, saved = globalThis.WaffleButter;
  globalThis.WaffleButter = {...saved, register: (name, handlers) => { routes[name] = handlers; }};
  try { require(require("../support/app-source-paths.cjs").appFile("design-drop-service.js")); } finally { globalThis.WaffleButter = saved; }
  for (const comment of ["plate", "plaqu\u00e9"]) {
    const project = structuredClone(given), doc = project.documents[0], part = doc.items.find(i => i.bodies3d), def = project.library.find(d => d.id === part.def);
    const plate = {...A.sheet("pcb", "B"), outline: [[0, 0], [2, 0], [2, 2], [0, 2]]}, text = S.export({name: "Plate", documents: [plate], library: []}, plate, {components: false}).replace("DATA;", "DATA; /* " + comment + " */"), users = doc.items.filter(i => i.def === def.id);
    users.push({...A.clone(part), id: "own", x: 5, model3d: {file: "own.step", stepText: "ISO-10303-21;"}}); doc.items.push(users.at(-1));
    def.footprint.bodies3d = A.clone(part.bodies3d);
    const {ops} = routes.drop["attach-model"]({documentId: doc.id, partId: part.id}, {project, services: {native: {file: {name: "plate.step", data: btoa(text)}}}});
    WaffleProposal.apply(project, WaffleProposal.guarded(project, "butter.drop.attach-model", ops));
    A.validate(project);
    const shown = S.model(project, doc, {}).parts.filter(p => users.some(u => u.id === p.id));
    const read = text.replace("\u00e9", "\ufffd");
    assert.deepEqual(shown.map(p => p.model?.text === read), users.map(() => true));
    // A file that is not UTF-8 is held as its bytes. It is measured, and sent to MCAD, like any other, before the project is saved too.
    const defs = new Map(project.library.map(d => [d.id, d])), top = WafflePartBody.heights(project, doc, defs)(part);
    assert.equal(top.reason, null); assert.ok(Math.abs(top.height - S.reading(text).bbox[5]) < 1e-6, "the plate's own height");
    for (const own of [{offset: [0, 0, 1], rotation: [0, 0, 0]}, {zlib: "x", file: "o.step"}]) assert.equal(!!A.pcbMirror.modelHolder({model3d: own}, def.model3d || def.footprint.model3d).zlib, comment.includes("\u00e9") || !!own.zlib);
  }
}

async function run() {
  checkDamagedBodies(); checkCylinders();
  checkBodyTurn();
  checkAuthoredContour();
  let inflations = 0;
  const origZip = globalThis.WaffleZip;
  globalThis.WaffleZip = Object.freeze({
    ...origZip,
    stepText(asset) { inflations++; return origZip.stepText(asset); },
    stepBytes(asset) { inflations++; return origZip.stepBytes(asset); }
  });
  try {
  const parsed = WaffleAltiumIO.read(name, original), project = projectFor(parsed), doc = parsed.documents[0];
  assert.equal(doc.bodyModelVersion, 1);
  assert.equal(records(doc).length, 23); assert.equal(doc.bodyModels.length, 8);
  assert.deepEqual(new Set(records(doc).map(b => b.modelId)), new Set(doc.bodyModels.map(a => a.id)));
  assert.ok(records(doc).every(b => b.type === "step" && b.rings[0].length >= 3 && b.shapeRecord));
  assert.ok(doc.bodyModels.every(a => a.zlib && !a.stepText));
  if (typeof DecompressionStream === "function" && typeof ReadableStream === "function") {
    // Model the native file-origin worker where Blob.stream() throws a NotReadableError.
    const stream = Blob.prototype.stream;
    try {
      Blob.prototype.stream = () => { throw Error("The I/O read operation failed."); };
      const a = doc.bodyModels[0];
      const text = await I.decodeAsset(a, 32 * 1048576);
      assert.equal(WaffleSourceFile.sha256(enc.encode(text)), "68d05d5fa0eb9b21b39e90eb3070db583843c3a91a639fb6e64454388c12769b");
      await assert.rejects(() => I.decodeAsset(a, 32768), /exceeds/);
    } finally { Blob.prototype.stream = stream; }
  }
  const stored = reopenAltium(project,{name,bytes:original},undefined,{loadModels:false});
  assert.equal(stored.modelReads,0,"opening the native owner reads no external STEP payload");
  const savedDoc=stored.project.documents[0];
  assert.deepEqual(savedDoc.bodyModels.map(m=>[m.id,m.file]),doc.bodyModels.map(m=>[m.id,m.file]));
  assert.ok(savedDoc.bodyModels.every(m=>m.model?.sha256 && !m.stepText && !m.zlib));
  // Parts that go from a saved project to another leave their files behind, and it is said; not in their own project, nor with the files loaded.
  {
    const from=stored.project,to=A.project("Other",[]),defs=p=>new Map(p.library.map(d=>[d.id,d])),part=savedDoc.items.find(i=>i.bodies3d?.some(b=>b.type==="step"));
    const clip=p=>{const d=p.documents.find(d=>d.id===savedDoc.id)||p.documents[0];return WaffleEditSelection.capture(d,defs(p),new Set([d.items.find(i=>i.sourceRecord===part.sourceRecord).id]),false,p.blobs,p);};
    const left=(p,c)=>WaffleEditSelection.prepare(p,p.documents.find(d=>d.kind==="pcb")||A.sheet("pcb","B"),c,defs(p)).left;
    assert.match(left(to,clip(from)),/^3D models left behind in the folder of the project the parts come from: \S+/i);
    assert.equal(left(from,clip(from)),""); assert.equal(left(to,clip(project)),"");
    assert.match(WaffleBlocks.prepare(to,WaffleBlocks.capture(savedDoc,defs(from),[-1e4,-1e4],[1e4,1e4],"All"),[0,0]).left,/ and \d+ more\.$/);
  }
  assert.deepEqual(records(savedDoc).map(b=>[b.sourceRecord,b.shapeRecord,b.modelId]),
    records(doc).map(b=>[b.sourceRecord,b.shapeRecord,b.modelId]));
  assert.deepEqual(WaffleSourceCopy.prepare(savedDoc,stored.project.library,original,{provenance:stored.retained}).bytes,original);
  assert.equal(inflations,0,"opening, saving and copying do not inflate STEP");
  // With the models loaded, one of them not UTF-8 text: that one is held packed, otherwise than Altium packs it.
  const loaded=change=>({...savedDoc,bodyModels:savedDoc.bodyModels.map((m,i)=>{const bytes=fmt.stepBytes(doc.bodyModels[i]);return i?{...m,stepText:fmt.stepText(doc.bodyModels[i])}:{...m,zlib:fmt.stepZlib(change?.(bytes)||bytes)};})});
  const copied=change=>WaffleSourceCopy.prepare(loaded(change),stored.project.library,original,{provenance:stored.retained}).bytes;
  assert.notEqual(loaded().bodyModels[0].zlib,doc.bodyModels[0].zlib);
  assert.deepEqual(copied(),original);
  assert.throws(()=>copied(b=>b.with(b.length-1,b.at(-1)^1)),/STEP bytes differ from the selected original/);
  inflations = 0; U.reset();
  const history = [], future = [], mark = () => U.mark(project, {current: doc.id});
  const before = mark(), cache = V.meshFor(project, doc, 0, false), track = doc.items.find(i => i.kind === "track");
  const assets = doc.bodyModels, initial = cache.meshed.parts[0].positions;
  assert.equal(cache.pendingBodies.size, 8); assert.equal(cache.bodyBytes, 0);
  assert.ok(cache.model.parts.filter(p => p.bodyRecord).every(p => assets.includes(p.model.asset) && !p.model.text && !p.model.data));
  assert.ok(!cache.meshed.parts.some(p => p.bodyRecord));
  track.width += .01; U.checkpoint(history, future, before, "Track width"); Jn.touch(project); Jn.sync();
  for (const direction of [0, -1, 1]) {
    if (direction) { U.jump(history, future, mark(), direction); Jn.touch(project); Jn.record(project, {doc, items: [track]}); }
    assert.equal(doc.bodyModels, assets);
    const next = V.meshFor(project, doc, direction + 3, false);
    assert.ok(next === cache, "the shared revision preserves the body cache on " + direction);
    assert.equal(cache.meshed.parts[0].positions, initial);
  }
  assert.equal(inflations, 0, "editing, undoing and redoing do not inflate STEP");
  // A supported binary track edit must leave every original model, flat body
  // and exact shape stream bit-for-bit intact, including the unused models.
  const copy = WaffleSourceCopy.prepare(doc, project.library, original);
  assert.equal(copy.records.length, 1);
  const sourceStreams = WaffleAltiumIO.streams(original), copyStreams = WaffleAltiumIO.streams(copy.bytes);
  for (const [k, v] of sourceStreams) if (/^(?:models|(?:shapebased)?componentbodies6)\//.test(k)) assert.deepEqual(copyStreams.get(k), v);
  const copyBoard = WaffleAltiumIO.read(name, copy.bytes).documents[0];
  near(copyBoard.items.find(i => i.sourceRecord === track.sourceRecord).width, track.width);
  assert.equal(records(copyBoard).length, 23); assert.equal(inflations, 0);
  const legacy = {...doc, bodyModels: assets.map(({checksum,...a}) => a)};
  assert.deepEqual(WaffleSourceCopy.prepare(legacy, project.library, original).bytes, copy.bytes, "earlier imports keep the source checksums");
  await V.loadBodyMeshes(cache, J);
  assert.equal(cache.pendingBodies.size, 0); assert.ok(cache.bodyBytes > 0);
  assert.equal(new Set(cache.meshed.parts.filter(p => p.bodyRecord).map(p => p.bodyRecord)).size, 23);
  const scene = V.buildScene(cache.meshed);
  assert.equal(scene.parts.length, 23); assert.ok(scene.parts.every(p => !p.boundsOnly));
  const repeats = new Map();
  for (const p of cache.model.parts) {
    const data = cache.meshed.parts.find(q => p.bodyRecord && q.bodyRecord === p.bodyRecord);
    if (!data) continue;
    if (repeats.has(p.bodyId)) assert.equal(data.positions, repeats.get(p.bodyId));
    repeats.set(p.bodyId, data.positions);
  }
  assert.equal(stored.modelReads,0,"editing and Undo do not acquire native model bytes");
  const reopened=stored.withModels();
  assert.equal(stored.modelReads,8);
  for (const [i,asset] of doc.bodyModels.entries()) {
    const recovered=reopened.documents[0].bodyModels[i];
    assert.equal(recovered.stepText,fmt.stepText(asset));
    assert.equal(WaffleSourceFile.sha256(enc.encode(recovered.stepText)),recovered.model.sha256);
  }
  const prior = inflations;
  for (const asset of reopened.documents[0].bodyModels) assert.equal(await J.loadAsset(asset), I.cachedAsset(asset));
  assert.equal(inflations, prior, "native reopen reuses geometry from identical source bytes");
  const opts = {deterministic: true, generated: false};
  const out = S.build(project, doc, opts), repeated = inflations;
  const nativeAssembly=S.build(reopened,reopened.documents[0],opts).data;
  const secondSave=reopenAltium(reopened,{name,bytes:original},stored.entry).project;
  assert.equal(S.build(secondSave,secondSave.documents[0],opts).data,nativeAssembly,
    "the complete deterministic STEP assembly is byte-identical across native saves");
  const beforeLines=out.data.split("\n"),nativeLines=nativeAssembly.split("\n");
  assert.equal(nativeLines.length,beforeLines.length);
  const decimals=/[-+]?(?:\d+\.\d*|\.\d+)(?:E[-+]?\d+)?/gi;
  for (const [i,line] of beforeLines.entries()) {
    const saved=nativeLines[i];
    if (line===saved) continue;
    assert.match(line,/^#\d+=(?:CARTESIAN_POINT|CIRCLE|CYLINDRICAL_SURFACE)\(/);
    assert.equal(line.replace(decimals,"<decimal>"),saved.replace(decimals,"<decimal>"),"entity IDs, topology and units stay exact");
    const current=saved.match(decimals).map(Number);
    for (const [n,number] of line.match(decimals).entries()) near(Number(number),current[n],.000001);
  }
  assert.ok(out.data.includes("(22.7750002,17.145,0.)") && nativeAssembly.includes("(22.775,17.145,0.)"));
  assert.equal(inflations, repeated, "a second export reuses parsed STEP B-reps");
  const reopenedSTEP = I.ensure(out.data);
  assert.ok(reopenedSTEP.stats.solids >= 24); assert.ok(reopenedSTEP.parts.some(p => p.indices.length > 0));
  const bundle = WaffleAltiumExport.exportProject(project), board = bundle.files.find(f => /\.PcbDoc$/i.test(f.name));
  assert.equal(nativeBodySignature(board.content), "46b68eb1044edbdc3eeaf2a5026a82b5017a2e8c922e18a0d258fa8ea94373c2");
  const bodyRows = board.content.split(/\r?\n/).filter(row => row.startsWith("|RECORD=ComponentBody|"));
  assert.equal(bodyRows.length, 23);
  assert(bodyRows.every(row => /\|MODEL\.EMBED=FALSE(?:\||$)/.test(row) && /\|MODEL\.MODELSOURCE=Undefined(?:\||$)/.test(row)),
    "Designer’s linked-model fields describe the external STEP members");
  assert.match(bundle.diagnostics.join("\n"), /plain extrusions/);
  assert.match(bundle.diagnostics.join("\n"), /Altium source copy/);
  const ascii = WaffleAltiumIO.read(board.name, board.bytes), sidecars = bundle.files.filter(f => /\.step$/i.test(f.name));
  assert.equal(sidecars.length, 8); assert.equal(records(ascii.documents[0]).length, 23);
  const indices = d => records(d).map(b => [b.sourceRecord, b.shapeRecord, b.modelId].join(" ")).sort();
  assert.deepEqual(indices(ascii.documents[0]), indices(doc));
  require("../support/import-worker.cjs")();
  const opened = {n: 0};
  await WaffleImport.attachBodyModels([ascii], [{name: board.name}], sidecars.map(f => file(f, opened)), {check() {}});
  assert.equal(opened.n, 8); assert.ok(ascii.documents[0].bodyModels.every(a => a.stepText));
  const refs = new Map(ascii.documents[0].bodyModels.map(a => [a.id, a]));
  for (const a of assets) assert.deepEqual(sidecars.find(f => f.name === refs.get(a.id).file).bytes, fmt.stepBytes(a));
  const back = S.model(projectFor(ascii), ascii.documents[0], opts);
  assert.equal(back.parts.filter(p => p.bodyRecord && p.model.data).length, 23);
  const pack = "RECORD=Board|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm";
  const component = "RECORD=Component|ID=0|LAYER=BOTTOM|PATTERN=Pocket|SOURCEDESIGNATOR=U1|X=10mm|Y=10mm|ROTATION=90";
  const outline = "|VX0=8mm|VY0=9mm|VX1=15mm|VY1=9mm|VX2=15mm|VY2=14mm|VX3=8mm|VY3=14mm";
  const hole = [[10,10],[12,10],[12,12],[10,12]].map(([x,y], k) => "|WAFFLE.HOLE1.VX" + k + "=" + x + "mm|WAFFLE.HOLE1.VY" + k + "=" + y + "mm").join("");
  const body = "RECORD=ComponentBody|COMPONENT=0|LAYER=MECHANICAL1|BODYPROJECTION=1";
  const source = [pack, component, body + "|IDENTIFIER=Pocket|MODELID=extr|MODEL.MODELTYPE=0|MODEL.EXTRUDED.MINZ=0.4mm|MODEL.EXTRUDED.MAXZ=2.4mm" + outline + hole,
    body + "|MODELID=external|MODEL.MODELTYPE=1|MODEL.FILENAME=models/tray.step|MODEL.2D.X=10mm|MODEL.2D.Y=10mm|MODEL.2D.ROTATION=90|MODEL.3D.ROTZ=90|MODEL.3D.DZ=0.8mm" + outline].join("\r\n");
  const ext = WaffleAltiumIO.read("p.PcbDoc", enc.encode(source)), ed = ext.documents[0], ep = projectFor(ext), owner = ed.items.find(i => i.kind === "part");
  const unresolved = S.model(ep, ed, opts);
  assert.equal(unresolved.parts.length, 1); assert.match(unresolved.notes.join(" "), /^U1: the 3D model models\/tray\.step is not in the project\. It is left out\.$/);
  const prism = unresolved.parts[0]; assert.equal(prism.side, "Bottom"); assert.equal(prism.body.loops.length, 2);
  near(prism.body.z0, -2.4); near(prism.body.z1, -.4);
  const solid = S.mesh(unresolved).parts.find(p => p.bodyRecord);
  const bounds = V.buildScene({parts: [solid]}).box;
  [8, 9, -2.4, 15, 14, -.4].forEach((n, k) => near(bounds[k], n));
  const justPocket = S.step({...unresolved, board: {...unresolved.board, bodies: []}}, opts);
  const pocket = I.tessellate(justPocket); assert.equal(pocket.stats.solids, 1);
  pocket.bbox.forEach((n,k) => near(n, bounds[k]));
  // The ray through the hole passes through; a ray through its rim hits the real cap.
  const pocketScene = V.buildScene({parts: [solid]});
  assert.equal(V.pick(pocketScene, [11,11,5], [0,0,-1]).point, null);
  assert.ok(V.pick(pocketScene, [9,10,5], [0,0,-1]).point);
  const tray = new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/mcad/tray.step")));
  let reads = 0;
  const choice = path => ({name: "tray.step", altiumPath: path, size: tray.length, async arrayBuffer() { reads++; return tray; }});
  const design = {name: "p.PcbDoc", altiumPath: "boards/p.PcbDoc"}, selected = choice("boards/models/tray.step");
  const paths = ["/models/tray.step", "../models/tray.step", "file:///models/tray.step", "C:\\models\\tray.step"];
  for (const unsafe of paths) {
    ed.bodyModels[0].file = unsafe;
    await WaffleImport.attachBodyModels([ext], [design], [selected], {check() {}}); assert.equal(reads, 0);
  }
  ed.bodyModels[0].file = "models/tray.step";
  await WaffleImport.attachBodyModels([ext], [design], [selected, choice("boards/MODELS/TRAY.STEP")], {check() {}});
  assert.equal(reads, 0, "ambiguous choices cannot silently supply a model");
  await WaffleImport.attachBodyModels([ext], [design], [choice("other/models/tray.step"), selected], {check() {}});
  assert.equal(reads, 1);
  const resolved = S.model(ep, ed, opts), modelBody = resolved.parts.find(p => p.source === "model");
  assert.equal(modelBody.side, "Bottom"); near(modelBody.model.placement.origin[2], .8);
  const combined = S.step({...resolved, board: {...resolved.board, bodies: []}}, opts);
  assert.equal((combined.match(new RegExp("'Waffle ID','" + owner.id + "'", "g")) || []).length, 1, "one STEP occurrence owns both bodies");
  const backMesh = I.ensure(combined); assert.ok(backMesh.stats.solids >= 2);
  const nativeMesh = V.buildScene({parts:S.mesh(resolved).parts.filter(p => p.bodyRecord)});
  backMesh.bbox.forEach((v,k) => near(v, nativeMesh.box[k], .001));
  const bodyAscii = WaffleAltiumExport.exportBoard(ep, ed);
  const again = WaffleAltiumIO.read(bodyAscii.name, bodyAscii.bytes);
  assert.match(bodyAscii.content, /\|HOLE0VERTEXCOUNT=4\|H0VX0=/);
  assert.match(bodyAscii.content, /\|IDENTIFIER=80,111,99,107,101,116\|/);
  assert.match(bodyAscii.content, /\|MODEL\.NAME=tray\.step\|/);
  assert.equal(again.documents[0].bodyModels[0].file, "models/tray.step");
  assert.match(bodyAscii.diagnostics.join("\n"), /no STEP companion/);
  assert.equal(records(again.documents[0])[0].rings.length, 2);
  const holeBefore = records(ed)[0].rings[1], holeAfter = records(again.documents[0])[0].rings[1];
  holeAfter.forEach((p,k) => p.forEach((v,j) => near(v,holeBefore[k][j],.000003)));
  ed.bodyModels.push({id: "another-source-guid", file: "models/tray.step"});
  owner.bodies3d.push({...owner.bodies3d[1], modelId: "another-source-guid", sourceRecord: "componentbodies6/data#9"});
  await WaffleImport.attachBodyModels([ext], [design], [selected], {check() {}});
  assert.deepEqual(ed.bodyModels[1], {id: "another-source-guid", file: "models/tray.step", assetId: "external"});
  const duplicates = S.model(ep, ed, opts).parts.filter(p => p.model);
  assert.equal(duplicates[0].model.asset, duplicates[1].model.asset);
  assert.equal(duplicates[0].model.data, duplicates[1].model.data);
  assert.equal((await J.build(ep, ed, opts)).data, S.build(ep, ed, opts).data);
  // A saved project holds references: the files are read for the export, and one that cannot be read is told.
  const saved = JSON.parse(JSON.stringify(ep)), files = new Map();
  for (const a of saved.documents[0].bodyModels) if (a.stepText) {
    a.model = {mediaType: "model/step", sha256: WaffleSourceFile.sha256(enc.encode(a.stepText)), byteLength: enc.encode(a.stepText).length};
    files.set(a.model.sha256, enc.encode(a.stepText)); delete a.stepText;
  }
  const readModel = async a => files.get(a.model.sha256) || assert.fail("no such file");
  assert.ok(files.size);
  assert.equal((await J.build(saved, saved.documents[0], {...opts, readModel})).data, S.build(ep, ed, opts).data);
  assert.match((await J.build(saved, saved.documents[0], {...opts, readModel: async () => { throw Error("The folder is gone."); }})).notes.join("\n"), /could not be read \(The folder is gone\)/);
  assert.equal(WaffleAltiumExport.exportProject(ep).files.filter(f => /\.step$/i.test(f.name)).length, 1);
  const collision = JSON.parse(JSON.stringify(ep)), collisionDoc = collision.documents[0];
  const other = {...collisionDoc.bodyModels[0], id: "different-payload", file: "another/TRAY.STEP"};
  other.stepText = other.stepText.replace("Tray.step", "New.step");
  collisionDoc.bodyModels.push(other);
  const bodyOwner = collisionDoc.items.find(i => i.bodies3d);
  bodyOwner.bodies3d.push({...bodyOwner.bodies3d[1], modelId: other.id});
  const collisionFiles = WaffleAltiumExport.exportProject(collision).files;
  const memberNames = collisionFiles.filter(f => /\.step$/i.test(f.name)).map(f => f.name.toLowerCase()).sort();
  assert.deepEqual(memberNames, ["tray-2.step", "tray.step"], "different source payloads retain distinct portable names");
  assert.match(collisionFiles.find(f => /\.PcbDoc$/i.test(f.name)).content, /MODEL\.NAME=TRAY-2\.STEP\|/);
  // A portable library keeps its authored local bodies; two placements use
  // the same source mesh. Footprint assets remain available after native reopen.
  const library = WaffleAltiumIO.read("pack.PcbLib", enc.encode(source));
  const libraryFile = {name: "pack.PcbLib", altiumPath: "libraries/pack.PcbLib"};
  const rootModel = choice("models/tray.step");
  await WaffleImport.attachBodyModels([library], [libraryFile], [rootModel, choice("libraries/models/tray.step")], {check() {}});
  assert.ok(!library.library[0].footprint.bodyModels[0].stepText, "two valid relative resolutions are ambiguous");
  await WaffleImport.attachBodyModels([library], [libraryFile], [rootModel], {check() {}});
  const fp = library.library[0].footprint;
  assert.equal(fp.bodies3d.length, 2); assert.ok(fp.bodyModels[0].stepText);
  const placed = A.sheet("pcb", "Placed"), lp = {...A.project("Placed"), documents: [placed], library: library.library};
  placed.outline = [[0, 0], [60, 0], [60, 50], [0, 50]];
  for (const [n, side] of ["Top", "Bottom"].entries()) {
    const part = A.instantiate(lp, library.library[0], [15 + n * 20, 12], n * 90);
    part.layer = side; placed.items.push(part);
  }
  const restored = reopenAltium(lp,{name:"pack.PcbLib",bytes:enc.encode(source)}).project;
  const fromLibrary = S.model(restored, restored.documents[0], {...opts, deferBodyModels: true});
  assert.equal(fromLibrary.parts.length, 4);
  const libModels = fromLibrary.parts.filter(p => p.model);
  assert.equal(libModels[0].model.asset, libModels[1].model.asset);
  assert.deepEqual(new Set(libModels.map(p => p.side)), new Set(["Top", "Bottom"]));
  const libCache = V.meshFor(restored, restored.documents[0], 0, false);
  assert.equal(libCache.pendingBodies.size, 1); await V.loadBodyMeshes(libCache, J);
  assert.equal(V.buildScene(libCache.meshed).parts.length, 4);
  const exportLibrary = WaffleAltiumExport.exportProject(restored);
  assert.equal(exportLibrary.files.filter(f => /\.step$/i.test(f.name)).length, 1);
  const boardFile = exportLibrary.files.find(f => /\.PcbDoc$/i.test(f.name));
  assert.equal(records(WaffleAltiumIO.read(boardFile.name, boardFile.bytes).documents[0]).length, 4);
  assert.equal((await J.build(restored, restored.documents[0], opts)).data, S.build(restored, restored.documents[0], opts).data);
  const broken = {...assets[0], zlib: assets[0].zlib.slice(0, -8) + "AAAAAAAA"};
  assert.throws(() => fmt.stepBytes(broken), /checksum|compressed/i);
  // A part's own model that cannot be read gives way to its generated body, with one note, however the file is made.
  for (const generated of [true, false]) {
    const p = structuredClone(ep), d = p.documents[0], bad = {file: "part.step", zlib: assets[0].zlib.slice(0, -8) + "AAAAAAAA", model: {sha256: "0".repeat(64), byteLength: 9}};
    p.library.push({id: "own", name: "own", prefix: "J", pins: [], footprint: {name: "F", height: 2, pads: [{number: "1", x: 0, y: 0, w: 4, h: 4, shape: "rect"}], shapes: [], model3d: bad}});
    d.items.push({id: "own1", kind: "part", def: "own", ref: "J901", x: 0, y: 0, angle: 0, layer: "Bottom"});
    const made = S.build(p, d, {...opts, generated}), later = await J.build(p, d, {...opts, generated});
    assert.equal(/PRODUCT\('J901'/.test(later.data), generated);
    assert.equal(later.data, made.data);
    // Why it cannot be read, in brackets, is in the words of whoever unpacked it: the worker's host, or the page.
    const notes = r => r.notes.filter(n => /3D model could/.test(n)).map(n => n.replace(/\(.*\)/, "(why)"));
    assert.deepEqual(notes(later), notes(made)); assert.equal(notes(later).length, 1);
    assert.match(notes(later)[0], generated ? /^J901: the 3D model could not be read \(.*\)\. A body drawn from the footprint stands in for it\.$/ : /^J901: the 3D model could not be read \(.*\)\. The part is left out\.$/);
  }
  carriedModels(project, doc);
  attachedModel(project);
  const cancelled = {aborted: true};
  await assert.rejects(() => J.loadAsset(assets[0], {signal: cancelled}), /cancelled/);
  await assert.rejects(() => J.build(project, doc, opts, cancelled), /cancelled/);
  await checkBodyWorker();
  console.log("PASS Altium 3D bodies: binary and ASCII, native reopen, lazy edit/Undo, supplied assets, bottom-side geometry, holes, STEP assembly.");
  } finally { globalThis.WaffleZip = origZip; }
}
require("../support/async-suite.cjs")(run);
