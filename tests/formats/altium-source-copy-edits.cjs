"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");
for (const mod of [
  "model", "parts", "board-shape", "source-file", "altium-rules",
  "sch-import", "pcb-pours", "pcb-import", "pcb-edit", "stackup", "board-edit",
  "sch-patch", "pcb-patch", "altium-library-export", "source-copy", "io", "sch-objects", "wire-edit", "pcb-appearance", "stroke-font", "pcb-text", "hierarchy"
]) require(appFile(mod));

const clone = structuredClone;
const close = (a, b, tol = 2e-5) => Math.abs(a - b) <= tol;
// Altium keeps a body's turn on the board in its model's ROTZ, so only the two together are its pose on the part.
const bodyPose = b => WaffleAltiumRecords.bodyRotZ(b.type === "extruded", b.side, b.angle, b.rotation[2]);
const closeAng = (a, b, tol = 1e-4) => Math.abs(((a - b) % 360 + 540) % 360 - 180) <= tol;

// The values of each released stamp that the model of 0.8.10 takes. It opens a file with another
// value, but every function that checks the whole model refuses the design. A new reading needs a new field, which it ignores.
const RELEASED = {sourceArcVersion: [1], sourceLockVersion: [1], sourceUnionVersion: [1], sourceFlexVersion: [1], sourceLayerVersion: [1], sourceMeanderVersion: [1], sourceRecordVersion: [1, 2], sourceSheetVersion: [1]};
function released(documents) {
  for (const d of documents) for (const [stamp, values] of Object.entries(RELEASED)) assert.ok(d[stamp] === undefined || values.includes(d[stamp]), d.name + ": " + stamp + " " + d[stamp] + " is refused by 0.8.10");
}
for (const [stamp, values] of Object.entries(RELEASED)) for (const value of [1, 2, 3]) {
  const p = Waffle.project("Stamps", []); p.documents = [Object.assign(Waffle.sheet(stamp === "sourceSheetVersion" ? "schematic" : "pcb", "Stamps"), {[stamp]: value})];
  (values.includes(value) ? assert.doesNotThrow : assert.throws)(() => Waffle.validate(p), undefined, stamp + " " + value);
}

function readPcb(name, bytes) {
  const parsed = WaffleAltiumIO.read(name, bytes);
  released(parsed.documents);
  const project = Waffle.project(name, parsed.library);
  project.documents = parsed.documents;
  return project;
}
function readSch(name, bytes) {
  const parsed = WaffleAltiumIO.read(name, bytes);
  released(parsed.documents);
  const project = Waffle.project(name, parsed.library);
  project.documents = parsed.documents;
  return project;
}
function streamCount(bytes, section) {
  const hdr = WaffleAltiumIO.streams(bytes).get(section + "/header");
  assert.ok(hdr && hdr.length === 4, "missing header for " + section);
  return new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength).getUint32(0, true);
}

// The older shape bytes of a pad (top, middle, bottom), in which Altium writes a rounded rectangle as round.
const olderShapes = (bytes, n) => {
  const data = WaffleAltiumIO.streams(bytes).get("pads6/data"), view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const at = [];
  for (let pos = 0; pos < data.length;) { pos++; for (let b = 0; b < 6; b++) { if (b === 4) at.push(pos + 4); pos += 4 + view.getUint32(pos, true); } }
  return [...data.subarray(at.at(n) + 49, at.at(n) + 52)];
};

const pidpPcbPath = path.join(__dirname, "../fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc");
const pidpSchPath = path.join(__dirname, "../fixtures/altium/pidp11-io-expander/PiDP11IOExpander.SchDoc");
const pairsPcbPath = path.join(__dirname, "../fixtures/altium/pairs-xsignals/PairsXSignals.PcbDoc");

const pidpPcbBytes = fs.readFileSync(pidpPcbPath);
const pidpSchBytes = fs.readFileSync(pidpSchPath);
const pairsPcbBytes = fs.readFileSync(pairsPcbPath);

// ============================================================================
// 1. PCB: Arbitrary-angle part rotations (30°, 45°, 135°, 217.5°) + synthetic full-primitive coverage
// ============================================================================
{
  const base = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  for (const deg of [30, 45, 135, 217.5]) {
    const prj = clone(base), doc = prj.documents[0];
    const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
    const c2 = doc.items.find(i => i.kind === "part" && i.ref === "C2");
    const u1OrigAngle = u1.angle || 0, c2OrigAngle = c2.angle || 0;
    u1.angle = (u1OrigAngle + deg) % 360;
    u1.x += 0.5; u1.y -= 0.25;
    c2.angle = (c2OrigAngle + deg) % 360;
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    const re = readPcb(out.name, out.bytes);
    const rU1 = re.documents[0].items.find(i => i.sourceRecord === u1.sourceRecord);
    const rC2 = re.documents[0].items.find(i => i.sourceRecord === c2.sourceRecord);
    assert.ok(closeAng(rU1.angle, u1.angle), "U1 angle " + deg);
    assert.ok(close(rU1.x, u1.x, 1e-5) && close(rU1.y, u1.y, 1e-5), "U1 xy " + deg);
    assert.ok(closeAng(rC2.angle, c2.angle), "C2 angle " + deg);
    // Verify pads and 3D bodies kept local footprint geometry accurately.
    const u1DefOrig = base.library.find(d => d.id === base.documents[0].items.find(i => i.ref === "U1").def);
    const u1DefAfter = re.library.find(d => d.id === rU1.def);
    assert.equal(u1DefAfter.footprint.pads.length, u1DefOrig.footprint.pads.length);
    for (let k = 0; k < u1DefOrig.footprint.pads.length; k++) {
      const a = u1DefOrig.footprint.pads[k], b = u1DefAfter.footprint.pads[k];
      assert.ok(close(a.x, b.x, 1e-5) && close(a.y, b.y, 1e-5), "U1 pad " + k + " local xy at " + deg);
      assert.ok(closeAng(a.angle || 0, b.angle || 0, 1e-4), "U1 pad " + k + " angle at " + deg);
    }
    assert.equal(rU1.bodies3d.length, u1.bodies3d.length);
    for (let k = 0; k < u1.bodies3d.length; k++) {
      assert.ok(close(rU1.bodies3d[k].at[0], u1.bodies3d[k].at[0], 1e-5));
      assert.ok(close(rU1.bodies3d[k].at[1], u1.bodies3d[k].at[1], 1e-5));
      assert.ok(closeAng(bodyPose(rU1.bodies3d[k]), bodyPose(u1.bodies3d[k]), 2e-3));
    }
    // Follow-up no-op save on rotated board produces byte-identical output.
    const noop = WaffleSourceCopy.prepare(re.documents[0], re.library, out.bytes, {project: re});
    assert.deepEqual(Buffer.from(noop.bytes), Buffer.from(out.bytes));
  }
  // A board an earlier Waffle wrote has a part's turn in MODEL.2D.ROTATION. It opens as before, an unedited copy is
  // byte-identical, and the next turn leaves the whole of it in the model's own ROTZ.
  {
    const text = Buffer.from(pidpPcbBytes).toString("latin1"), earlier = Buffer.from(text.replaceAll("MODEL.2D.ROTATION=0.000", "MODEL.2D.ROTATION=33.30"), "latin1");
    const prj = readPcb("Earlier.PcbDoc", earlier), doc = prj.documents[0], u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
    const plain = base.documents[0].items.find(i => i.ref === "U1");
    assert.ok(closeAng(bodyPose(u1.bodies3d[0]), bodyPose(plain.bodies3d[0]) + 33.3));
    assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(doc, prj.library, earlier, {project: prj}).bytes), earlier);
    u1.angle = (u1.angle || 0) - 20;
    const out = WaffleSourceCopy.prepare(doc, prj.library, earlier, {project: prj}), rU1 = readPcb(out.name, out.bytes).documents[0].items.find(i => i.sourceRecord === u1.sourceRecord);
    assert.ok(closeAng(bodyPose(rU1.bodies3d[0]), bodyPose(u1.bodies3d[0]), 2e-3));
    const rows = Buffer.from(WaffleAltiumIO.streams(out.bytes).get("componentbodies6/data")).toString("latin1").match(/MODEL\.2D\.ROTATION=[^|]*/g);
    assert.equal(rows.filter(r => r.endsWith("=0.00")).length, 1, "only the turned part's body changed");
  }
  console.log("PASS PCB arbitrary-angle rotations (30°, 45°, 135°, 217.5°) on PiDP11IOExpander.PcbDoc");
}

// ============================================================================
// 2. PCB: Edited pads (standalone + component-owned, all fields & padDetails)
// ============================================================================
{
  // 2A: Standalone pad edits (synthetic CFB with standalone pad, covering all pad fields)
  const R = WaffleAltiumRecords;
  const count = n => R.u32Bytes(n);
  const propRec = s => R.textBlock("|" + s);
  const mkPad = (num, owner, xMm, yMm, wMm, hMm, drillMm) => {
    const geom = new Uint8Array(120), dv = new DataView(geom.buffer);
    geom[0] = drillMm > 0 ? 74 : 1;
    geom[1] = 4; // unlocked
    dv.setUint16(3, 0, true); // net 0
    dv.setUint16(5, 0xffff, true);
    dv.setUint16(7, owner, true);
    dv.setUint16(9, 0xffff, true);
    dv.setUint16(11, 0xffff, true);
    dv.setInt32(13, R.ticks(xMm), true);
    dv.setInt32(17, R.ticks(-yMm), true);
    dv.setInt32(21, R.ticks(wMm), true); dv.setInt32(25, R.ticks(hMm), true);
    dv.setInt32(29, R.ticks(wMm), true); dv.setInt32(33, R.ticks(hMm), true);
    dv.setInt32(37, R.ticks(wMm), true); dv.setInt32(41, R.ticks(hMm), true);
    dv.setInt32(45, R.ticks(drillMm), true);
    geom[49] = 2; geom[50] = 2; geom[51] = 2; // rect
    geom[60] = 1; // plated
    dv.setUint32(114, R.v7LayerId(geom[0]), true);
    const nul = R.shortStringBytes(""), sig = R.shortStringBytes("|&|0");
    return R.concatBytes([
      new Uint8Array([2]),
      R.binaryFrame(R.shortStringBytes(num)),
      R.binaryFrame(nul), R.binaryFrame(sig), R.binaryFrame(nul),
      R.binaryFrame(geom), R.binaryFrame(new Uint8Array(0))
    ]);
  };
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/Board6/Header", count(1));
  CFB.utils.cfb_add(cfb, "/Board6/Data", propRec("VX0=0mil|VY0=0mil|VX1=1000mil|VY1=0mil|VX2=1000mil|VY2=1000mil|VX3=0mil|VY3=1000mil"));
  CFB.utils.cfb_add(cfb, "/Nets6/Header", count(2));
  CFB.utils.cfb_add(cfb, "/Nets6/Data", R.concatBytes([propRec("NAME=SIG_A|UNIQUEID=AAAAAAAA"), propRec("NAME=GND|UNIQUEID=BBBBBBBB")]));
  CFB.utils.cfb_add(cfb, "/Components6/Header", count(0));
  CFB.utils.cfb_add(cfb, "/Components6/Data", new Uint8Array(0));
  CFB.utils.cfb_add(cfb, "/Pads6/Header", count(2));
  CFB.utils.cfb_add(cfb, "/Pads6/Data", R.concatBytes([
    mkPad("1", 0xffff, 5, -5, 1.2, 0.8, 0),
    mkPad("2", 0xffff, 10, -5, 2.0, 2.0, 0.8)
  ]));
  const padBoardBytes = Buffer.from(CFB.write(cfb, {type: "buffer"}));

  const prj = readPcb("StandalonePads.PcbDoc", padBoardBytes);
  const doc = prj.documents[0];
  const p0 = doc.items.find(i => i.sourceRecord === "pads6/data#0");
  const p1 = doc.items.find(i => i.sourceRecord === "pads6/data#1");
  // Edit p0: move, resize, roundrect + ratio, rotate 37.5°, Bottom layer, paste+mask expansion, tent, rename, assign brand-new net
  Object.assign(p0, {
    x: 6.25, y: -7.5, w: 1.6, h: 1.1, shape: "roundrect", roundrectRadiusRatio: 0.3,
    angle: 37.5, layer: "Bottom", number: "P101", net: "BRAND_NEW_NET",
    maskExpansion: 0.12, pasteExpansion: -0.05, tent: {top: false, bottom: true}
  });
  // Edit p1: slotted hole, slotAngle 35°, non-plated, TMB padStack with Bottom roundrect, clear net
  Object.assign(p1, {
    x: 12.0, y: -6.0, drill: 0.9, slotLength: 2.2, slotAngle: 35, plated: false,
    net: "", stackMode: "tmb",
    padStack: {
      Top: {w: 2.4, h: 1.8, shape: "oval"},
      Mid: {w: 2.0, h: 1.6, shape: "circle"},
      Bottom: {w: 2.6, h: 2.0, shape: "roundrect", roundrectRadiusRatio: 0.25}
    },
    w: 2.4, h: 1.8, shape: "oval", maskExpansion: 0.08
  });

  const out = WaffleSourceCopy.prepare(doc, prj.library, padBoardBytes, {project: prj});
  assert.equal(streamCount(out.bytes, "nets6"), 3, "new net appended to Nets6");
  const re = readPcb(out.name, out.bytes);
  const rp0 = re.documents[0].items.find(i => i.sourceRecord === "pads6/data#0");
  const rp1 = re.documents[0].items.find(i => i.sourceRecord === "pads6/data#1");
  assert.equal(rp0.number, "P101");
  assert.equal(rp0.layer, "Bottom");
  assert.equal(rp0.shape, "roundrect");
  assert.deepEqual(olderShapes(out.bytes, 0), [1, 1, 1]);
  assert.deepEqual(olderShapes(out.bytes, 1), [1, 1, 1], "a rounded bottom land of a pad stack");
  assert.ok(close(rp0.roundrectRadiusRatio, 0.3, 0.005));
  assert.ok(close(rp0.x, 6.25) && close(rp0.y, -7.5) && close(rp0.w, 1.6) && close(rp0.h, 1.1));
  assert.ok(closeAng(rp0.angle, 37.5));
  assert.equal(rp0.net, "BRAND_NEW_NET");
  assert.ok(close(rp0.maskExpansion, 0.12) && close(rp0.pasteExpansion, -0.05));
  assert.deepEqual(rp0.tent, {top: false, bottom: true});

  assert.ok(close(rp1.drill, 0.9) && close(rp1.slotLength, 2.2) && closeAng(rp1.slotAngle, 35));
  assert.equal(rp1.plated, false);
  assert.equal(rp1.net, "");
  assert.equal(rp1.stackMode, "tmb");
  assert.equal(rp1.padStack.Top.shape, "round");
  assert.equal(rp1.padStack.Bottom.shape, "roundrect");
  assert.ok(close(rp1.padStack.Bottom.w, 2.6) && close(rp1.padStack.Bottom.roundrectRadiusRatio, 0.25, 0.005));
  assert.ok(close(rp1.maskExpansion, 0.08));

  // Second edit on reopened board: convert p0 from SMD roundrect -> TH circle, and clear p1's slot back to round hole
  const prj2 = clone(re), d2 = prj2.documents[0];
  const p0b = d2.items.find(i => i.sourceRecord === "pads6/data#0");
  const p1b = d2.items.find(i => i.sourceRecord === "pads6/data#1");
  Object.assign(p0b, {shape: "circle", drill: 0.6, layer: "Multi", pasteExpansion: undefined});
  delete p0b.roundrectRadiusRatio; delete p0b.pasteExpansion;
  delete p1b.slotLength; delete p1b.slotAngle; p1b.plated = true; p1b.stackMode = "simple"; delete p1b.padStack; p1b.shape = "rect";
  const out2 = WaffleSourceCopy.prepare(d2, prj2.library, out.bytes, {project: prj2});
  const re2 = readPcb(out2.name, out2.bytes);
  const rp0b = re2.documents[0].items.find(i => i.sourceRecord === "pads6/data#0");
  const rp1b = re2.documents[0].items.find(i => i.sourceRecord === "pads6/data#1");
  assert.equal(rp0b.shape, "round"); assert.equal(rp0b.layer, "Multi"); assert.ok(close(rp0b.drill, 0.6));
  assert.equal(rp0b.pasteExpansion, undefined);
  assert.equal(rp1b.slotLength, undefined); assert.equal(rp1b.plated, undefined); assert.equal(rp1b.shape, "rect"); assert.equal(rp1b.stackMode, undefined);

  // 2B: Component-owned / footprint-edited pads on real PiDP11IOExpander.PcbDoc
  const realPrj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const rDoc = realPrj.documents[0];
  const u1 = rDoc.items.find(i => i.kind === "part" && i.ref === "U1");
  const u1Def = realPrj.library.find(d => d.id === u1.def);
  const j4 = rDoc.items.find(i => i.kind === "part" && i.ref === "J4");
  const j4Def = realPrj.library.find(d => d.id === j4.def);

  // Edit U1 pad 0 (SMD): resize, roundrect, shift local position, mask/paste overrides, rename pad, new net
  const u1p0 = u1Def.footprint.pads[0];
  const oldNum = u1p0.number;
  u1p0.w += 0.15; u1p0.h += 0.1; u1p0.shape = "roundrect"; u1p0.roundrectRadiusRatio = 0.25;
  u1p0.x += 0.05; u1p0.maskExpansion = 0.075; u1p0.pasteExpansion = -0.025;
  u1p0.number = "A1"; u1p0.net = "CUSTOM_U1_NET";
  delete u1.pinNets[oldNum]; u1.pinNets["A1"] = "CUSTOM_U1_NET";

  // Edit J4 pad 0 (TMB TH): slot, non-plated, Bottom padStack change, mask override
  const j4p0 = j4Def.footprint.pads[0];
  j4p0.drill = 1.0; j4p0.slotLength = 1.8; j4p0.slotAngle = 90; j4p0.plated = false;
  j4p0.padStack.Bottom.w = 2.1; j4p0.padStack.Bottom.h = 1.9; j4p0.padStack.Bottom.shape = "rect";
  j4p0.maskExpansion = 0.1;

  // Also rotate U1 by 45° in the SAME save as editing U1's pad!
  u1.angle = ((u1.angle || 0) + 45) % 360;

  const realOut = WaffleSourceCopy.prepare(rDoc, realPrj.library, pidpPcbBytes, {project: realPrj});
  const realRe = readPcb(realOut.name, realOut.bytes);
  const reU1 = realRe.documents[0].items.find(i => i.sourceRecord === u1.sourceRecord);
  const reU1Pad0 = realRe.library.find(d => d.id === reU1.def).footprint.pads[0];
  const reJ4 = realRe.documents[0].items.find(i => i.sourceRecord === j4.sourceRecord);
  const reJ4Pad0 = realRe.library.find(d => d.id === reJ4.def).footprint.pads[0];

  assert.ok(closeAng(reU1.angle, u1.angle));
  assert.equal(reU1Pad0.number, "A1");
  assert.equal(reU1Pad0.net, "CUSTOM_U1_NET");
  assert.equal(reU1.pinNets["A1"], "CUSTOM_U1_NET");
  assert.equal(reU1Pad0.shape, "roundrect");
  assert.ok(close(reU1Pad0.w, u1p0.w) && close(reU1Pad0.h, u1p0.h));
  assert.ok(close(reU1Pad0.x, u1p0.x, 1e-5) && close(reU1Pad0.y, u1p0.y, 1e-5));
  assert.ok(close(reU1Pad0.maskExpansion, 0.075) && close(reU1Pad0.pasteExpansion, -0.025));

  assert.ok(close(reJ4Pad0.drill, 1.0) && close(reJ4Pad0.slotLength, 1.8) && closeAng(reJ4Pad0.slotAngle, 90));
  assert.equal(reJ4Pad0.plated, false);
  assert.equal(reJ4Pad0.padStack.Bottom.shape, "rect");
  assert.ok(close(reJ4Pad0.padStack.Bottom.w, 2.1) && close(reJ4Pad0.padStack.Bottom.h, 1.9));
  assert.ok(close(reJ4Pad0.maskExpansion, 0.1));
  // 2C: The copy has the lands of a pad stack as the project has them, in a part of the source and in a new one. A size or shape
  // of the pad itself, which the file cannot hold, is named. What cannot be written is refused, whatever the pad's own size is.
  const without = lands => { // The board with no land on the first of a stacked pad's layers.
    const file = WaffleSourceFile.open(pidpPcbBytes), pads = file.read("Pads6/Data").slice(), view = new DataView(pads.buffer);
    for (let pos = 0; pos < pads.length;) {
      pos++;
      for (let block = 0; block < 6; block++) {
        const at = pos + 4, size = view.getUint32(pos, true);
        if (block === 4 && pads[at + 62] === 1) pads.fill(0, at + 21, at + 21 + 8 * lands);
        pos = at + size;
      }
    }
    return Buffer.from(file.write(new Map([["Pads6/Data", pads]])));
  };
  const bottomOnly = without(2), noLand = without(3);
  const widths = pad => [pad.w, ...["Top", "Mid", "Bottom"].map(k => pad.padStack[k].w)].map(w => +w.toFixed(3));
  const j4Pad = (project, ref = "J4") => project.library.find(d => d.id === project.documents[0].items.find(i => i.ref === ref).def).footprint.pads[0];
  for (const [bytes, edit, wanted, named = false, shape = "round"] of [
    [pidpPcbBytes, pad => { pad.padStack.Top.w = 3; }, [3, 3, 1.66, 1.66]],
    [pidpPcbBytes, pad => { pad.w = 3; }, [1.66, 1.66, 1.66, 1.66], true],
    [pidpPcbBytes, pad => { pad.shape = "rect"; }, [1.66, 1.66, 1.66, 1.66], true],
    [pidpPcbBytes, pad => { pad.w = 3; pad.padStack.Bottom.w = 2; }, [1.66, 1.66, 1.66, 2], true],
    [pidpPcbBytes, pad => { pad.w = pad.padStack.Top.w = 3; }, [3, 3, 1.66, 1.66]],
    [pidpPcbBytes, pad => { pad.shape = "circle"; pad.padStack.Bottom.x = pad.x + .2; }, null],
    [pidpPcbBytes, pad => { pad.shape = "circle"; pad.padStack.Bottom.angle = 45; }, null],
    [bottomOnly, pad => { pad.padStack.Bottom.w = 3; }, [3, 0, 0, 3]],
    [bottomOnly, pad => { Object.assign(pad.padStack.Bottom, {shape: "roundrect", roundrectRadiusRatio: .25}); }, [1.66, 0, 0, 1.66], false, "roundrect"],
    [bottomOnly, pad => { pad.w = 3; }, [1.66, 0, 0, 1.66], true],
    [bottomOnly, pad => { pad.w = pad.h = 3; }, [1.66, 0, 0, 1.66], true],
    [bottomOnly, pad => { pad.w = 1.66; }, [1.66, 0, 0, 1.66]],
    [bottomOnly, pad => { pad.w = 1.66; pad.padStack.Bottom.x = pad.x + .2; }, null],
    [noLand, pad => { pad.w = 3; }, [1.1, 0, 0, 0], true],
    [noLand, pad => { pad.w = pad.h = 3; }, [1.1, 0, 0, 0], true],
    [noLand, pad => { pad.shape = "rect"; }, [1.1, 0, 0, 0], true],
    [noLand, pad => { pad.w = pad.h = pad.drill = 1.2; }, [1.2, 0, 0, 0]]]) {
    const project = readPcb("PiDP11IOExpander.PcbDoc", bytes), {items} = project.documents[0];
    edit(j4Pad(project));
    const {sourceRecord, altiumSourceId, altiumSourcePath, ...twin} = clone(items.find(i => i.ref === "J4"));
    items.push({...twin, id: "twin", ref: "J99", x: twin.x + 20});
    const write = () => WaffleSourceCopy.prepare(project.documents[0], project.library, bytes, {project});
    if (!wanted) { assert.throws(write, /Component J4 .*No file was written/, String(edit)); continue; }
    const copy = write(), again = readPcb(copy.name, copy.bytes);
    for (const ref of ["J4", "J99"]) {
      const written = j4Pad(again, ref);
      assert.deepEqual([widths(written), written.padStack.Bottom.shape], [wanted, shape], ref + String(edit));
    }
    assert.equal(copy.diagnostics.some(d => /size or shape set for the pad itself: Component J4 .* pad 1\.$/.test(d)), named, String(edit));
  }
  console.log("PASS PCB standalone & component-owned pad edits (all fields + padDetails + combined 45° rotation)");
}

// ============================================================================
// 3. PCB: Added parts (brand-new library footprint with all primitive types + new net, AND PairsXSignals with PrimitiveGuids)
// ============================================================================
{
  const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const doc = prj.documents[0];
  const beforeComps = streamCount(pidpPcbBytes, "components6");
  const beforeNets = streamCount(pidpPcbBytes, "nets6");
  const beforePads = streamCount(pidpPcbBytes, "pads6");
  const beforeTexts = streamCount(pidpPcbBytes, "texts6");
  const beforeWs = streamCount(pidpPcbBytes, "widestrings6");

  // Fresh custom library definition with SMD + TH slotted + roundrect pads, polyline, arc, circle, fill, region, text, extruded 3D body
  const newDef = {
    id: Waffle.id(),
    name: "W5_TEST_PKG",
    category: "PCB footprints",
    prefix: "J",
    value: "W5_CONN",
    parameters: {MPN: "W5-1234", Manufacturer: "WaffleTest"},
    footprint: {
      name: "W5_TEST_PKG",
      pads: [
        {kind: "pad", number: "1", x: -2.0, y: 0, w: 1.4, h: 0.9, shape: "roundrect", roundrectRadiusRatio: 0.25, angle: 0, layer: "Top", maskExpansion: 0.05},
        {kind: "pad", number: "2", x: 2.0, y: 0, w: 1.8, h: 1.8, shape: "round", drill: 0.8, slotLength: 1.4, slotAngle: 0, angle: 0, layer: "Multi", plated: true}
      ],
      shapes: [
        {kind: "path", points: [[-3, -1.5], [3, -1.5], [3, 1.5], [-3, 1.5]], closed: true, fill: false, width: 0.15, layer: "Silk", style: "silk"},
        {kind: "circle", x: -2.5, y: -1.0, r: 0.25, width: 0.12, layer: "Silk", style: "silk"},
        {kind: "path", points: [[0, -0.5], [0.8, -0.5], [0.8, 0.5], [0, 0.5]], closed: true, fill: true, fillRect: true, width: 0.05, layer: "Top", style: "body"},
        {kind: "path", points: [[-1.0, 0.8], [0, 1.3], [1.0, 0.8]], closed: true, fill: true, width: 0, layer: "Silk", style: "silk", maskExpansion: 0.07},
        {kind: "text", x: 0, y: 2.2, text: "PIN1", size: 0.8, width: 0.12, angle: 0, layer: "Silk", style: "silk"}
      ]
    }
  };
  prj.library.push(newDef);
  const newPart = {
    id: Waffle.id(),
    kind: "part",
    def: newDef.id,
    ref: "J99",
    value: "W5_CONN",
    x: 40, y: -20, angle: 30, layer: "Top",
    pinNets: {"1": "W5_NEW_NET_1", "2": "GND"},
    bodies3d: [{
      type: "extruded", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
      rings: [[[-3, -1.5], [3, -1.5], [3, 1.5], [-3, 1.5]]],
      identifier: "W5_BODY", modelId: WaffleAltiumRecords.guid("w5-body"),
      at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 2.5, color: 0x336699, opacity: 1
    }]
  };
  doc.items.push(newPart);

  const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
  assert.equal(streamCount(out.bytes, "components6"), beforeComps + 1);
  assert.equal(streamCount(out.bytes, "nets6"), beforeNets + 1);
  assert.equal(streamCount(out.bytes, "pads6"), beforePads + 2);
  assert.equal(streamCount(out.bytes, "texts6"), beforeTexts + 3); // designator + comment + "PIN1"
  assert.equal(streamCount(out.bytes, "widestrings6"), beforeWs + 3);

  const re = readPcb(out.name, out.bytes);
  const rJ99 = re.documents[0].items.find(i => i.kind === "part" && i.ref === "J99");
  assert.ok(rJ99);
  assert.ok(close(rJ99.x, 40, 1e-5) && close(rJ99.y, -20, 1e-5) && closeAng(rJ99.angle, 30));
  assert.deepEqual(rJ99.pinNets, {"1": "W5_NEW_NET_1", "2": "GND"});
  const rDef = re.library.find(d => d.id === rJ99.def);
  assert.equal(rDef.footprint.pads.length, 2);
  assert.equal(rDef.footprint.pads[0].shape, "roundrect");
  assert.deepEqual(olderShapes(out.bytes, -2), [1, 1, 1]);
  assert.match(Buffer.from(WaffleAltiumIO.streams(out.bytes).get("regions6/data")).toString("latin1"), /\|SOLDERMASKEXPANSIONMODE=Manual\|SOLDERMASKEXPANSION_MANUAL=2\.7559mil/);
  assert.ok(close(rDef.footprint.pads[1].slotLength, 1.4));
  assert.equal(rJ99.bodies3d.length, 1);
  assert.ok(close(rJ99.bodies3d[0].maxZ, 2.5));
  assert.deepEqual(rDef.parameters, {MPN: "W5-1234", Manufacturer: "WaffleTest"});

  // Adding a part on PairsXSignals.PcbDoc (which has PrimitiveGuids & UniqueIDPrimitiveInformation)
  const px = readPcb("PairsXSignals.PcbDoc", pairsPcbBytes);
  const pxDoc = px.documents[0], pxOrig = pxDoc.items.find(i => i.kind === "part");
  const pxCopy = {...clone(pxOrig), id: Waffle.id(), ref: "C99", x: pxOrig.x + 5, y: pxOrig.y - 3};
  delete pxCopy.sourceRecord;
  pxDoc.items.push(pxCopy);
  const pxOut = WaffleSourceCopy.prepare(pxDoc, px.library, pairsPcbBytes, {project: px});
  const pxRe = readPcb(pxOut.name, pxOut.bytes);
  assert.equal(pxRe.documents[0].items.filter(i => i.kind === "part").length, pxDoc.items.filter(i => i.kind === "part").length);
  assert.ok(pxRe.documents[0].items.find(i => i.kind === "part" && i.ref === "C99"));
  console.log("PASS PCB added parts (fresh multi-primitive footprint + new net + 3D body + PairsXSignals)");
}

// ============================================================================
// 4. PCB: Deleted parts (Classes6 member cleanup + Dimensions6 safe renumber/refuse)
// ============================================================================
{
  const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const doc = prj.documents[0];
  const delRefs = ["U1", "C2"];
  for (const r of delRefs) {
    const idx = doc.items.findIndex(i => i.kind === "part" && i.ref === r);
    assert.ok(idx >= 0);
    doc.items.splice(idx, 1);
  }
  const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
  const re = readPcb(out.name, out.bytes);
  for (const r of delRefs) {
    assert.equal(re.documents[0].items.find(i => i.kind === "part" && i.ref === r), undefined);
    // Verify Classes6 KIND=1 component classes no longer list deleted refs!
    for (const members of Object.values(re.documents[0].componentClasses || {})) {
      assert.ok(!members.includes(r), "deleted ref " + r + " cleaned from Classes6");
    }
  }
  // No-op save on reopened board after deletion is byte-identical.
  const noop = WaffleSourceCopy.prepare(re.documents[0], re.library, out.bytes, {project: re});
  assert.deepEqual(Buffer.from(noop.bytes), Buffer.from(out.bytes));

  // Dimensions6: unrelated dimension survives deletion and renumbers its primitive reference; referencing deleted part refuses.
  const R = WaffleAltiumRecords;
  const makeDim = text => {
    const b = Buffer.from(text + "\0", "latin1"), h = Buffer.alloc(6);
    h.writeUInt16LE(1, 0); h.writeUInt32LE(b.length, 2);
    return Buffer.concat([h, b]);
  };
  const cf = WaffleSourceFile.open(pidpPcbBytes);
  // Find a standalone track index that shifts when U1 is deleted.
  const origPcb = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const trks = origPcb.documents[0].items.filter(i => i.kind === "track" && i.sourceRecord?.startsWith("tracks6/data#"));
  const lastTrkIdx = Math.max(...trks.map(t => Number(t.sourceRecord.split("#")[1])));
  const dimBytes = cf.write(new Map([
    ["dimensions6/data", makeDim("|DIMENSIONKIND=1|REFERENCES_COUNT=1|REFERENCE0OBJECTID=4|REFERENCE0PRIM=" + lastTrkIdx + "|")],
    ["dimensions6/header", R.u32Bytes(1)]
  ]));
  const dPrj = readPcb("PiDP11IOExpander.PcbDoc", dimBytes), dDoc = dPrj.documents[0];
  const u1Idx = dDoc.items.findIndex(i => i.kind === "part" && i.ref === "U1");
  dDoc.items.splice(u1Idx, 1);
  const dimOut = WaffleSourceCopy.prepare(dDoc, dPrj.library, dimBytes, {project: dPrj});
  const outDimStr = Buffer.from(WaffleAltiumIO.streams(dimOut.bytes).get("dimensions6/data")).toString("latin1");
  assert.match(outDimStr, /REFERENCE0PRIM=\d+/);
  // Dimension referencing deleted component itself MUST refuse safely.
  const u1CompIdx = Number(origPcb.documents[0].items.find(i => i.kind === "part" && i.ref === "U1").sourceRecord.split("#")[1]);
  const badDimBytes = cf.write(new Map([
    ["dimensions6/data", makeDim("|COMPONENT=" + u1CompIdx + "|DIMENSIONKIND=1|REFERENCES_COUNT=0|")],
    ["dimensions6/header", R.u32Bytes(1)]
  ]));
  const bdPrj = readPcb("PiDP11IOExpander.PcbDoc", badDimBytes), bdDoc = bdPrj.documents[0];
  bdDoc.items.splice(bdDoc.items.findIndex(i => i.kind === "part" && i.ref === "U1"), 1);
  assert.throws(() => WaffleSourceCopy.prepare(bdDoc, bdPrj.library, badDimBytes, {project: bdPrj}), /dimension references a deleted footprint/);
  console.log("PASS PCB deleted parts (multi-delete, Classes6 cleanup, Dimensions6 safe renumber & refusal)");
}

// ============================================================================
// 5. PCB: Multi-edit combined sequence (add + delete + 45° rotate + edit pad + edit track) + second round save
// ============================================================================
{
  const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const doc = prj.documents[0];
  // 1) Delete C2
  const c2 = doc.items.find(i => i.kind === "part" && i.ref === "C2");
  doc.items.splice(doc.items.indexOf(c2), 1);
  // 2) Rotate U1 by 45° and move it
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  u1.angle = ((u1.angle || 0) + 45) % 360; u1.x += 1.0;
  // 3) Edit J4 pad 0 (drill + slot + padStack.Bottom)
  const j4 = doc.items.find(i => i.kind === "part" && i.ref === "J4");
  const j4p0 = prj.library.find(d => d.id === j4.def).footprint.pads[0];
  j4p0.drill = 1.05; j4p0.slotLength = 1.75; j4p0.slotAngle = 45;
  j4p0.padStack.Bottom.w = 2.0; j4p0.padStack.Bottom.shape = "roundrect"; j4p0.padStack.Bottom.roundrectRadiusRatio = 0.2;
  // 4) Edit standalone track width
  const trk = doc.items.find(i => i.kind === "track" && !i.sourcePour && !i.locked && i.sourceRecord?.startsWith("tracks6/data#"));
  trk.width += 0.0508;
  // 5) Add a new footprint (duplicated from U1's original def with new ref U50 & new net)
  const origU1Def = clone(prj.library.find(d => d.id === u1.def));
  origU1Def.id = Waffle.id();
  prj.library.push(origU1Def);
  const u50 = {
    id: Waffle.id(), kind: "part", def: origU1Def.id, ref: "U50", value: "MCP23017-NEW",
    x: 55, y: -35, angle: 135, layer: "Top", pinNets: {"1": "MULTI_SEQ_NET"}
  };
  doc.items.push(u50);

  const out1 = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
  const re1 = readPcb(out1.name, out1.bytes);
  const d1 = re1.documents[0];
  assert.equal(d1.items.find(i => i.kind === "part" && i.ref === "C2"), undefined);
  const rU1 = d1.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(closeAng(rU1.angle, u1.angle) && close(rU1.x, u1.x, 1e-5));
  const rJ4 = d1.items.find(i => i.kind === "part" && i.ref === "J4");
  const rJ4p0 = re1.library.find(d => d.id === rJ4.def).footprint.pads[0];
  assert.ok(close(rJ4p0.slotLength, 1.75) && closeAng(rJ4p0.slotAngle, 45) && rJ4p0.padStack.Bottom.shape === "roundrect");
  const rU50 = d1.items.find(i => i.kind === "part" && i.ref === "U50");
  assert.ok(rU50 && close(rU50.x, 55, 1e-5) && closeAng(rU50.angle, 135) && rU50.pinNets["1"] === "MULTI_SEQ_NET");

  // Second save on reopened board: move & rotate the newly added U50 by another 30°, and delete it or keep it!
  rU50.x += 2.5; rU50.angle = (rU50.angle + 30) % 360;
  const out2 = WaffleSourceCopy.prepare(d1, re1.library, out1.bytes, {project: re1});
  const re2 = readPcb(out2.name, out2.bytes);
  const rU50b = re2.documents[0].items.find(i => i.kind === "part" && i.ref === "U50");
  assert.ok(close(rU50b.x, 57.5, 1e-5) && closeAng(rU50b.angle, 165));
  console.log("PASS PCB combined multi-edit sequence + second round-trip save");
}

// ============================================================================
// 6. Schematic: Rotate & mirror, Delete, Add, and Combined multi-edit on real PiDP11IOExpander.SchDoc
// ============================================================================
{
  const base = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);

  // 6A: Rotate & mirror existing components (90°, 180°, 270°, mirror=true, combined rotate+mirror)
  for (const {dAngle, flipMirror} of [
    {dAngle: 90, flipMirror: false},
    {dAngle: 180, flipMirror: false},
    {dAngle: 270, flipMirror: false},
    {dAngle: 0, flipMirror: true},
    {dAngle: 90, flipMirror: true},
    {dAngle: 270, flipMirror: true}
  ]) {
    const prj = clone(base), doc = prj.documents[0];
    const part = doc.items.find(i => i.kind === "part" && i.ref === "C2");
    const origAngle = part.angle || 0, origMirror = !!part.mirror;
    const def = prj.library.find(d => d.id === part.def);
    part.angle = (origAngle + dAngle) % 360;
    if (flipMirror) part.mirror = !origMirror;
    else if (!part.mirror) delete part.mirror;
    const expectedPins = Waffle.pins(part, def, "schematic").map(p => [p.number, p.at[0], p.at[1]]);

    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    const rPart = re.documents[0].items.find(i => i.schSource?.record === part.schSource.record);
    assert.ok(closeAng(rPart.angle || 0, part.angle));
    assert.equal(!!rPart.mirror, !!part.mirror);
    const rDef = re.library.find(d => d.id === rPart.def);
    const actualPins = Waffle.pins(rPart, rDef, "schematic").map(p => [p.number, p.at[0], p.at[1]]);
    assert.equal(actualPins.length, expectedPins.length);
    for (let k = 0; k < expectedPins.length; k++) {
      assert.equal(actualPins[k][0], expectedPins[k][0]);
      assert.ok(close(actualPins[k][1], expectedPins[k][1], 1e-5) && close(actualPins[k][2], expectedPins[k][2], 1e-5));
    }
    // Follow-up no-op save is byte-identical.
    const noop = WaffleSourceCopy.prepare(re.documents[0], re.library, out.bytes, {project: re});
    assert.deepEqual(Buffer.from(noop.bytes), Buffer.from(out.bytes));
  }
  console.log("PASS SchDoc rotate (90/180/270) & mirror & combined transforms on PiDP11IOExpander.SchDoc");

  // 6B: Delete schematic components (single + multiple) with OWNERINDEX remapping & Weight update
  {
    const prj = clone(base), doc = prj.documents[0];
    const beforeCount = doc.items.filter(i => i.kind === "part").length;
    const targets = ["C2", "R1"].filter(ref => doc.items.some(i => i.kind === "part" && i.ref === ref));
    assert.ok(targets.length >= 2);
    for (const ref of targets) {
      const idx = doc.items.findIndex(i => i.kind === "part" && i.ref === ref);
      doc.items.splice(idx, 1);
    }
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    assert.equal(re.documents[0].items.filter(i => i.kind === "part").length, beforeCount - targets.length);
    for (const ref of targets) assert.equal(re.documents[0].items.find(i => i.kind === "part" && i.ref === ref), undefined);
    // Verify FileHeader Weight matches exact record count!
    const fh = WaffleAltiumIO.streams(out.bytes).get("fileheader");
    let frames = 0, pos = 0, weight = null;
    while (pos < fh.length) {
      const f = WaffleAltiumRecords.frame(fh, pos, 4, ["a", "b"]); pos = f.end;
      if (frames === 0) weight = Number(WaffleAltiumRecords.propertyRecord(f.payload, true, true).WEIGHT);
      frames++;
    }
    assert.equal(weight, frames - 1, "FileHeader WEIGHT matches exact record count after deletion");
    const noop = WaffleSourceCopy.prepare(re.documents[0], re.library, out.bytes, {project: re});
    assert.deepEqual(Buffer.from(noop.bytes), Buffer.from(out.bytes));
    console.log("PASS SchDoc component deletion & OWNERINDEX remapping & WEIGHT update");
  }

  // 6C: Add new schematic components (fresh library resistor + duplicated part, rotated & mirrored, Unicode value)
  {
    const prj = clone(base), doc = prj.documents[0];
    const beforeParts = doc.items.filter(i => i.kind === "part").length;
    const resDef = clone(WaffleParts.catalogue.find(d => d.prefix === "R"));
    resDef.id = Waffle.id();
    resDef.footprintName = "R_0603";
    resDef.parameters = {MPN: "RC0603FR-074K7L"};
    prj.library.push(resDef);
    const addedRes = {
      id: Waffle.id(), kind: "part", def: resDef.id,
      ref: "R901", value: "4.7 kΩ", x: 120, y: -80, angle: 90, mirror: true, pinNets: {}
    };
    const c2Orig = doc.items.find(i => i.kind === "part" && i.ref === "C2");
    const addedCap = {...clone(c2Orig), id: Waffle.id(), ref: "C901", value: "100 nF", x: 140, y: -80, angle: 180};
    delete addedCap.schSource; delete addedCap.altiumSourceId;
    doc.items.push(addedRes, addedCap);

    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    assert.equal(re.documents[0].items.filter(i => i.kind === "part").length, beforeParts + 2);
    const rRes = re.documents[0].items.find(i => i.kind === "part" && i.ref === "R901");
    const rCap = re.documents[0].items.find(i => i.kind === "part" && i.ref === "C901");
    assert.ok(rRes && rRes.value === "4.7 kΩ" && closeAng(rRes.angle, 90) && rRes.mirror === true);
    assert.equal(re.library.find(d => d.id === rRes.def).footprintName, "R_0603");
    assert.ok(rCap && rCap.value === "100 nF" && closeAng(rCap.angle, 180));
    const noop = WaffleSourceCopy.prepare(re.documents[0], re.library, out.bytes, {project: re});
    assert.deepEqual(Buffer.from(noop.bytes), Buffer.from(out.bytes));
    console.log("PASS SchDoc added components (fresh library + duplicated + Unicode + rotate/mirror)");
  }

  // 6D: Combined SchDoc multi-edit sequence (delete + rotate/mirror + rename + add in one save)
  {
    const prj = clone(base), doc = prj.documents[0];
    const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
    doc.items.splice(doc.items.indexOf(r1), 1);
    const c2 = doc.items.find(i => i.kind === "part" && i.ref === "C2");
    c2.angle = ((c2.angle || 0) + 90) % 360; c2.mirror = !c2.mirror; c2.ref = "C202"; c2.value = "2.2 µF";
    const capDef = clone(WaffleParts.catalogue.find(d => d.prefix === "C"));
    capDef.id = Waffle.id();
    capDef.footprintName = "C_0402";
    prj.library.push(capDef);
    doc.items.push({id: Waffle.id(), kind: "part", def: capDef.id, ref: "C999", value: "10 µF", x: 150, y: -90, angle: 270, pinNets: {}});

    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    const rd = re.documents[0];
    assert.equal(rd.items.find(i => i.kind === "part" && i.ref === "R1"), undefined);
    const rC202 = rd.items.find(i => i.kind === "part" && i.ref === "C202");
    assert.ok(rC202 && rC202.value === "2.2 µF" && closeAng(rC202.angle, c2.angle) && !!rC202.mirror === !!c2.mirror);
    const rC999 = rd.items.find(i => i.kind === "part" && i.ref === "C999");
    assert.ok(rC999 && rC999.value === "10 µF" && closeAng(rC999.angle, 270));
    const noop = WaffleSourceCopy.prepare(rd, re.library, out.bytes, {project: re});
    assert.deepEqual(Buffer.from(noop.bytes), Buffer.from(out.bytes));
    console.log("PASS SchDoc combined multi-edit sequence (delete + rotate/mirror + rename + add)");
  }

  // 6E: A T drawn in Waffle gets an automatic junction (auto, #382); the copy writes it as an Altium junction.
  {
    const prj = clone(base), doc = prj.documents[0], defs = new Map(prj.library.map(d => [d.id, d]));
    const H = {id: Waffle.id(), kind: "wire", points: [[20, -20], [30, -20]]}, T = {id: Waffle.id(), kind: "wire", points: [[25, -20], [25, -15]]};
    doc.items.push(H, T);
    const [dot] = WaffleWireEdit.finish(doc, defs, [H, T]).filter(i => i.kind === "junction");
    assert.ok(dot?.auto, "the T gets an automatic junction");
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const rJ = readSch(out.name, out.bytes).documents[0].items.filter(i => i.kind === "junction" && close(i.x, 25) && close(i.y, -20));
    assert.equal(rJ.length, 1, "the copy has the junction");
    dot.auto = "yes";
    assert.throws(() => WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj}), /cannot be written/, "auto is true or absent");
    console.log("PASS SchDoc appended automatic junction");
  }
}

// ============================================================================
// 7. PCB: Pin-net-only edit (part.pinNets updated without mutating def.footprint.pads)
// ============================================================================
{
  const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const doc = prj.documents[0];
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  u1.pinNets = {...u1.pinNets, "1": "PINNET_ONLY_NEW"};
  const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
  const re = readPcb(out.name, out.bytes);
  const rU1 = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U1");
  assert.equal(rU1.pinNets["1"], "PINNET_ONLY_NEW");
  console.log("PASS PCB pin-net-only edit (part.pinNets without footprint pad mutation)");
}

// ============================================================================
// 8. PCB: Arbitrary-angle rotation (37.5° -> 0°) covering ALL owned primitive kinds
// ============================================================================
{
  const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
  const doc = prj.documents[0];
  const richDef = {
    id: Waffle.id(), name: "W5_ALL_PRIMS", category: "PCB footprints", prefix: "M", value: "ALLPRIMS",
    footprint: {
      name: "W5_ALL_PRIMS",
      pads: [
        {kind: "pad", number: "1", x: -2.0, y: 0, w: 1.5, h: 1.0, shape: "roundrect", roundrectRadiusRatio: 0.25, angle: 15, layer: "Top"},
        {kind: "pad", number: "2", x: 2.0, y: 0, w: 2.0, h: 1.6, shape: "round", drill: 0.8, slotLength: 1.4, slotAngle: 20, angle: 0, layer: "Multi", plated: true}
      ],
      shapes: [
        {kind: "path", points: [[-3, -2], [3, -2], [3, 2], [-3, 2]], closed: true, fill: false, width: 0.15, layer: "Silk", style: "silk"},
        {kind: "path", points: [[1, 0], [Math.SQRT1_2, -Math.SQRT1_2], [0, -1]], arc: {kind: "arc", c: [0, 0], r: 1, start: 0, end: 90, ccw: true}, closed: false, fill: false, width: 0.15, layer: "Silk", style: "silk"},
        {kind: "path", points: [[-0.6, -0.4], [0.6, -0.4], [0.6, 0.4], [-0.6, 0.4]], closed: true, fill: true, fillRect: true, width: 0.05, layer: "Top", style: "body"},
        (() => {
          const contour = [
            {kind: "line", a: [-1.5, 0.6], b: [1.5, 0.6]},
            {kind: "arc", c: [1.5, 1.2], r: 0.6, start: 90, end: 270, ccw: false},
            {kind: "line", a: [1.5, 1.8], b: [-1.5, 1.8]},
            {kind: "line", a: [-1.5, 1.8], b: [-1.5, 0.6]}
          ];
          const cutouts = [[
            {kind: "line", a: [-0.4, 0.9], b: [0.4, 0.9]},
            {kind: "line", a: [0.4, 0.9], b: [0.4, 1.5]},
            {kind: "line", a: [0.4, 1.5], b: [-0.4, 1.5]},
            {kind: "line", a: [-0.4, 1.5], b: [-0.4, 0.9]}
          ]];
          return {kind: "path", points: WaffleBoardShape.flattenContour(contour), closed: true, fill: true, width: 0, layer: "Top", style: "body",
            regionShape: {version: 1, contour, cutouts}};
        })(),
        {kind: "text", x: 0, y: -2.6, text: "RICH", size: 0.9, width: 0.12, angle: 0, layer: "Silk", style: "silk"}
      ]
    }
  };
  prj.library.push(richDef);
  doc.items.push({
    id: Waffle.id(), kind: "part", def: richDef.id, ref: "M1", value: "ALLPRIMS",
    x: 45, y: -25, angle: 0, layer: "Top", pinNets: {"1": "GND"},
    bodies3d: [{
      type: "extruded", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
      rings: [[[-3, -2], [3, -2], [3, 2], [-3, 2]]],
      identifier: "RICH_BODY", modelId: WaffleAltiumRecords.guid("rich-body"),
      at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 3.0, color: 0x445566, opacity: 1
    }]
  });
  const baseOut = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
  const step1Prj = readPcb(baseOut.name, baseOut.bytes);
  // A line of a library footprint can have a mask opening of its own. Neither writer has a place for it, and both say so.
  {
    const said = list => list.includes(WaffleAltiumRecords.OPENING_NOTE), line = {kind: "path", points: [[-1, 1.5], [1, 1.5]], width: 0.2, layer: "Top", style: "body"};
    assert.ok(!said(baseOut.diagnostics));
    const opened = clone(prj), def = opened.library.find(d => d.id === richDef.id);
    def.footprint.shapes.push({...line, maskExpansion: 0.1});
    assert.ok(said(WaffleSourceCopy.prepare(opened.documents[0], opened.library, pidpPcbBytes, {project: opened}).diagnostics));
    assert.ok(said(WaffleAltiumLibraryExport.exportPcbLib([def]).diagnostics));
  }
  const m1 = step1Prj.documents[0].items.find(i => i.kind === "part" && i.ref === "M1");
  m1.angle = 37.5; m1.x += 1.25; m1.y -= 0.75;
  const rotOut = WaffleSourceCopy.prepare(step1Prj.documents[0], step1Prj.library, baseOut.bytes, {project: step1Prj});
  const step2Prj = readPcb(rotOut.name, rotOut.bytes);
  const m1Rot = step2Prj.documents[0].items.find(i => i.kind === "part" && i.ref === "M1");
  assert.ok(closeAng(m1Rot.angle, 37.5) && close(m1Rot.x, 46.25, 1e-5) && close(m1Rot.y, -25.75, 1e-5));
  const m1Def = step2Prj.library.find(d => d.id === m1Rot.def);
  assert.equal(m1Def.footprint.pads.length, 2);
  assert.ok(m1Def.footprint.shapes.some(s => s.fill && s.points?.length === 5), "fill preserved");
  assert.ok(m1Def.footprint.shapes.some(s => s.arc?.kind === "arc"), "arc preserved");
  assert.ok(m1Def.footprint.shapes.some(s => s.regionShape?.cutouts?.length === 1), "region with arc edge + hole preserved");
  assert.ok(m1Def.footprint.shapes.some(s => s.kind === "text" && s.text === "RICH"), "text preserved");
  assert.equal(m1Rot.bodies3d.length, 1);

  // Rotate M1 back to 0°!
  m1Rot.angle = 0;
  const backOut = WaffleSourceCopy.prepare(step2Prj.documents[0], step2Prj.library, rotOut.bytes, {project: step2Prj});
  const step3Prj = readPcb(backOut.name, backOut.bytes);
  const m1Back = step3Prj.documents[0].items.find(i => i.kind === "part" && i.ref === "M1");
  assert.ok(closeAng(m1Back.angle, 0));
  console.log("PASS PCB arbitrary-angle rotation (37.5° -> 0°) with all primitive kinds (pad/track/arc/fill/text/region+arc+hole/3D body)");
}

// ============================================================================
// 9. Reviewer regression tests (Findings 1 through 8)
// ============================================================================
{
  const R = WaffleAltiumRecords;
  const count4 = n => R.u32Bytes(n);
  const propRec = s => R.textBlock(s);
  const mmTicks = v => Math.round(v / R.TICK);
  const assertNoDuplicateCfbStorages = bytes => {
    const cfb = CFB.read(bytes, {type: "array"});
    const seen = new Map();
    for (let i = 0; i < cfb.FullPaths.length; i++) {
      if (cfb.FileIndex[i]?.type === 0) continue; // unused OLE directory sector padding slot
      const fp = cfb.FullPaths[i], low = fp.toLowerCase();
      assert.ok(!seen.has(low), "Duplicate case-colliding CFB path: " + fp + " vs " + seen.get(low));
      seen.set(low, fp);
    }
    return cfb;
  };

  // --- Finding 1A: Existing Models/ storage gets canonical /Models/<N> with no duplicate models/ sibling ---
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const beforeModels = streamCount(pidpPcbBytes, "models");
    const stepText = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
    const modelId = R.guid("w5-finding1-step");
    const zlibBytes = globalThis.WaffleAltiumLibraryExport?.zlibCompress?.(new TextEncoder().encode(stepText))
      || require("node:zlib").deflateSync(Buffer.from(stepText));
    const zlibB64 = Buffer.from(zlibBytes).toString("base64");
    const def = {
      id: Waffle.id(), name: "W5_STEP_PKG", category: "PCB footprints", prefix: "U", value: "STEP_TEST",
      footprint: {
        name: "W5_STEP_PKG",
        pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", angle: 0, layer: "Top"}],
        shapes: [],
        bodyModels: [{id: modelId, file: "w5-test.step", zlib: zlibB64, checksum: 12345}]
      }
    };
    prj.library.push(def);
    doc.items.push({
      id: Waffle.id(), kind: "part", def: def.id, ref: "U88", value: "STEP_TEST",
      x: 50, y: -30, angle: 0, layer: "Top", pinNets: {},
      bodies3d: [{
        type: "step", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
        rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]],
        identifier: "STEP_BODY", modelId,
        at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 2.0, color: 0, opacity: 1
      }]
    });
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    const cfb = assertNoDuplicateCfbStorages(out.bytes);
    assert.ok(cfb.FullPaths.includes("Root Entry/Models/" + beforeModels), "STEP stream added under existing Root Entry/Models/");
    assert.equal(streamCount(out.bytes, "models"), beforeModels + 1);
  }

  // --- Finding 1B: Minimal board with NO Arcs6/Texts6/WideStrings6/Models creates canonical PascalCase streams + Headers and reopens modern arcs ---
  {
    const cfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(cfb, "/Board6/Header", count4(1));
    CFB.utils.cfb_add(cfb, "/Board6/Data", propRec("VX0=0mil|VY0=0mil|VX1=2000mil|VY1=0mil|VX2=2000mil|VY2=2000mil|VX3=0mil|VY3=2000mil"));
    CFB.utils.cfb_add(cfb, "/Nets6/Header", count4(1));
    CFB.utils.cfb_add(cfb, "/Nets6/Data", propRec("NAME=GND|UNIQUEID=AAAAAAAA"));
    CFB.utils.cfb_add(cfb, "/Components6/Header", count4(0));
    CFB.utils.cfb_add(cfb, "/Components6/Data", new Uint8Array(0));
    CFB.utils.cfb_add(cfb, "/Pads6/Header", count4(0));
    CFB.utils.cfb_add(cfb, "/Pads6/Data", new Uint8Array(0));
    const minBytes = Buffer.from(CFB.write(cfb, {type: "buffer"}));

    const prj = readPcb("MinimalNoArcs.PcbDoc", minBytes);
    const doc = prj.documents[0];
    const def = {
      id: Waffle.id(), name: "MIN_ARC_FP", category: "PCB footprints", prefix: "D", value: "ARC",
      footprint: {
        name: "MIN_ARC_FP",
        pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", angle: 0, layer: "Top"}],
        shapes: [
          {kind: "path", points: [[1, 0], [Math.SQRT1_2, -Math.SQRT1_2], [0, -1]], arc: {kind: "arc", c: [0, 0], r: 1, start: 0, end: 90, ccw: true}, closed: false, fill: false, width: 0.15, layer: "Silk", style: "silk"},
          {kind: "text", x: 0, y: 2, text: "LBL", size: 1.0, width: 0.15, angle: 0, layer: "Silk", style: "silk"}
        ]
      }
    };
    prj.library.push(def);
    doc.items.push({id: Waffle.id(), kind: "part", def: def.id, ref: "D1", value: "ARC", x: 10, y: -10, angle: 0, layer: "Top", pinNets: {"1": "GND"}});
    const out = WaffleSourceCopy.prepare(doc, prj.library, minBytes, {project: prj});
    const outCfb = assertNoDuplicateCfbStorages(out.bytes);
    for (const p of ["Root Entry/Arcs6/Data", "Root Entry/Arcs6/Header", "Root Entry/Texts6/Data", "Root Entry/Texts6/Header", "Root Entry/WideStrings6/Data", "Root Entry/WideStrings6/Header"]) {
      assert.ok(outCfb.FullPaths.includes(p), "Expected canonical CFB entry " + p);
    }
    assert.equal(streamCount(out.bytes, "arcs6"), 1);
    assert.equal(streamCount(out.bytes, "texts6"), 3);
    assert.equal(streamCount(out.bytes, "widestrings6"), 3);
    console.log("PASS Finding 1: canonical CFB storage resolution, new section Headers & modern-arc reopen");
  }

  // --- Finding 2: deleteFootprints preserves COMPONENT=-1 / 65535 in Polygons6 & EmbeddedBoards6 and refuses deleted/unknown owners ---
  {
    const mkBoardWithPoly = (polyCompVal, embCompVal) => {
      const cfb = CFB.utils.cfb_new();
      CFB.utils.cfb_add(cfb, "/Board6/Header", count4(1));
      CFB.utils.cfb_add(cfb, "/Board6/Data", propRec("VX0=0mil|VY0=0mil|VX1=2000mil|VY1=0mil|VX2=2000mil|VY2=2000mil|VX3=0mil|VY3=2000mil"));
      CFB.utils.cfb_add(cfb, "/Nets6/Header", count4(1));
      CFB.utils.cfb_add(cfb, "/Nets6/Data", propRec("NAME=GND|UNIQUEID=AAAAAAAA"));
      CFB.utils.cfb_add(cfb, "/Components6/Header", count4(2));
      CFB.utils.cfb_add(cfb, "/Components6/Data", R.concatBytes([
        propRec("LAYER=TOP|X=200mil|Y=200mil|ROTATION= 0.00000000000000E+0000|PATTERN=P1|SOURCEDESIGNATOR=U1|COMMENT=A|UNIQUEID=U1AAAAAA"),
        propRec("LAYER=TOP|X=600mil|Y=200mil|ROTATION= 0.00000000000000E+0000|PATTERN=P2|SOURCEDESIGNATOR=U2|COMMENT=B|UNIQUEID=U2BBBBBB")
      ]));
      CFB.utils.cfb_add(cfb, "/Polygons6/Header", count4(1));
      CFB.utils.cfb_add(cfb, "/Polygons6/Data", propRec("LAYER=TOP|NET=0|COMPONENT=" + polyCompVal + "|SA0=0|SA1=0|SA2=0|SA3=0|VX0=100mil|VY0=100mil|VX1=300mil|VY1=100mil|VX2=300mil|VY2=300mil|VX3=100mil|VY3=300mil|KIND=0|UNIQUEID=POLYAAAA"));
      if (embCompVal !== undefined) {
        CFB.utils.cfb_add(cfb, "/EmbeddedBoards6/Header", count4(1));
        CFB.utils.cfb_add(cfb, "/EmbeddedBoards6/Data", propRec("COMPONENT=" + embCompVal + "|UNIQUEID=EMBDAAAA"));
      }
      return Buffer.from(CFB.write(cfb, {type: "buffer"}));
    };
    const safeBytes = mkBoardWithPoly("-1", "-1");
    const sStreams = WaffleAltiumIO.streams(safeBytes);
    const planOk = WafflePCBPatch.plan(sStreams, [], {removals: [{kind: "part", ref: "U1", sourceRecord: "components6/data#0"}]});
    const outPoly = planOk.replacements.get("polygons6/data") || sStreams.get("polygons6/data");
    const outEmb = planOk.replacements.get("embeddedboards6/data") || sStreams.get("embeddedboards6/data");
    assert.ok(Buffer.from(outPoly).toString("latin1").includes("COMPONENT=-1"), "Polygons6 COMPONENT=-1 untouched");
    assert.ok(!Buffer.from(outPoly).toString("latin1").includes("undefined"), "no COMPONENT=undefined corruption");
    assert.ok(Buffer.from(outEmb).toString("latin1").includes("COMPONENT=-1"), "EmbeddedBoards6 COMPONENT=-1 untouched");

    const ownedByDeleted = mkBoardWithPoly("0");
    assert.throws(() => WafflePCBPatch.plan(WaffleAltiumIO.streams(ownedByDeleted), [], {removals: [{kind: "part", ref: "U1", sourceRecord: "components6/data#0"}]}), /deleted footprint owns an unsupported polygons6/i);
    const unknownOwner = mkBoardWithPoly("99");
    assert.throws(() => WafflePCBPatch.plan(WaffleAltiumIO.streams(unknownOwner), [], {removals: [{kind: "part", ref: "U1", sourceRecord: "components6/data#0"}]}), /unknown component owner/i);
    console.log("PASS Finding 2: Polygons6 & EmbeddedBoards6 COMPONENT=-1 guard and refusal on deleted/unknown owner");
  }

  // --- Finding 3: patchPadFrame refuses full per-layer pad stack (geom[62]>1) & short geom bounds for plated/stackMode ---
  {
    const mkPadStream = (geomLen, stackModeByte) => {
      const geom = new Uint8Array(geomLen), dv = new DataView(geom.buffer);
      geom[0] = 74; geom[1] = 4;
      dv.setUint16(3, 0xffff, true); dv.setUint16(5, 0xffff, true); dv.setUint16(7, 0xffff, true);
      dv.setUint16(9, 0xffff, true); dv.setUint16(11, 0xffff, true);
      dv.setInt32(13, mmTicks(5), true); dv.setInt32(17, mmTicks(5), true);
      const sz = mmTicks(1.5);
      dv.setInt32(21, sz, true); dv.setInt32(25, sz, true); dv.setInt32(29, sz, true); dv.setInt32(33, sz, true); dv.setInt32(37, sz, true); dv.setInt32(41, sz, true);
      dv.setInt32(45, mmTicks(0.8), true);
      geom[49] = 1; geom[50] = 1; geom[51] = 1;
      if (geomLen > 60) geom[60] = 1;
      if (geomLen > 62) geom[62] = stackModeByte;
      const nul = R.shortStringBytes(""), sig = R.shortStringBytes("|&|0");
      return R.concatBytes([
        new Uint8Array([2]), R.binaryFrame(R.shortStringBytes("1")),
        R.binaryFrame(nul), R.binaryFrame(sig), R.binaryFrame(nul),
        R.binaryFrame(geom), R.binaryFrame(new Uint8Array(0))
      ]);
    };
    const mkPadStreams = (geomLen, stackModeByte) => new Map([
      ["nets6/data", new Uint8Array(0)], ["nets6/header", count4(0)],
      ["pads6/data", mkPadStream(geomLen, stackModeByte)], ["pads6/header", count4(1)]
    ]);
    const basePad = {kind: "pad", sourceRecord: "pads6/data#0", number: "1", x: 5, y: -5, w: 1.5, h: 1.5, shape: "round", drill: 0.8, angle: 0, layer: "Multi", plated: true, net: ""};
    assert.throws(() => WafflePCBPatch.plan(mkPadStreams(120, 2), [{before: basePad, after: {...basePad, w: 2.0}}]), /full per-layer pad stack/i);
    assert.throws(() => WafflePCBPatch.plan(mkPadStreams(60, 0), [{before: basePad, after: {...basePad, plated: false}}]), /too short for the plated flag/i);
    assert.throws(() => WafflePCBPatch.plan(mkPadStreams(60, 0), [{before: basePad, after: {...basePad, stackMode: "tmb", padStack: {Top: {w: 1.5, h: 1.5, shape: "round"}, Mid: {w: 1.5, h: 1.5, shape: "round"}, Bottom: {w: 1.5, h: 1.5, shape: "round"}}}}]), /too short for pad stack mode/i);
    console.log("PASS Finding 3: patchPadFrame refuses full per-layer pad stacks & short-geom plated/stackMode edits");
  }

  // --- Finding 4: PrimitiveParameters drops/remaps non-component groups (Pad#, Track#, etc.) and refuses unknown ID ---
  {
    const mkPadOwned = (owner, x) => {
      const geom = new Uint8Array(120), dv = new DataView(geom.buffer);
      geom[0] = 1; geom[1] = 4;
      dv.setUint16(3, 0xffff, true); dv.setUint16(5, 0xffff, true); dv.setUint16(7, owner, true);
      dv.setUint16(9, 0xffff, true); dv.setUint16(11, 0xffff, true);
      dv.setInt32(13, mmTicks(x), true); dv.setInt32(17, 0, true);
      dv.setInt32(21, mmTicks(1), true); dv.setInt32(25, mmTicks(1), true);
      geom[49] = 2; geom[50] = 2; geom[51] = 2; geom[60] = 1;
      const nul = R.shortStringBytes(""), sig = R.shortStringBytes("|&|0");
      return R.concatBytes([new Uint8Array([2]), R.binaryFrame(R.shortStringBytes("1")), R.binaryFrame(nul), R.binaryFrame(sig), R.binaryFrame(nul), R.binaryFrame(geom), R.binaryFrame(new Uint8Array(0))]);
    };
    const mkTrackOwned = (owner, x) => {
      const geom = new Uint8Array(49), dv = new DataView(geom.buffer);
      geom[0] = 33; geom[1] = 4;
      dv.setUint16(3, 0xffff, true); dv.setUint16(5, 0xffff, true); dv.setUint16(7, owner, true);
      dv.setUint16(9, 0xffff, true); dv.setUint16(11, 0xffff, true);
      dv.setInt32(13, mmTicks(x), true); dv.setInt32(21, mmTicks(x + 1), true);
      dv.setInt32(29, mmTicks(0.15), true);
      return R.concatBytes([new Uint8Array([4]), R.binaryFrame(geom)]);
    };
    const mkPPStreams = ppRecords => new Map([
      ["board6/header", count4(1)], ["board6/data", propRec("VX0=0mil|VY0=0mil|VX1=1000mil|VY1=0mil|VX2=1000mil|VY2=1000mil|VX3=0mil|VY3=1000mil")],
      ["components6/header", count4(2)],
      ["components6/data", R.concatBytes([
        propRec("LAYER=TOP|X=100mil|Y=100mil|ROTATION= 0.00000000000000E+0000|PATTERN=P|SOURCEDESIGNATOR=U1|COMMENT=A|UNIQUEID=U1AAAAAA"),
        propRec("LAYER=TOP|X=500mil|Y=100mil|ROTATION= 0.00000000000000E+0000|PATTERN=P|SOURCEDESIGNATOR=U2|COMMENT=B|UNIQUEID=U2BBBBBB")
      ])],
      ["pads6/header", count4(2)], ["pads6/data", R.concatBytes([mkPadOwned(0, 2), mkPadOwned(1, 10)])],
      ["tracks6/header", count4(2)], ["tracks6/data", R.concatBytes([mkTrackOwned(0, 2), mkTrackOwned(1, 10)])],
      ["primitiveparameters/header", count4(ppRecords.length / 2)],
      ["primitiveparameters/data", R.concatBytes(ppRecords.map(propRec))]
    ]);
    const ppGood = mkPPStreams([
      "PRIMITIVEID=Component|ID=Component#0|COUNT=1", "NAME=K|VALUE=V0",
      "PRIMITIVEID=Component|ID=Component#1|COUNT=1", "NAME=K|VALUE=V1",
      "PRIMITIVEID=Pad|ID=Pad#0|COUNT=1", "NAME=P|VALUE=P0",
      "PRIMITIVEID=Pad|ID=Pad#1|COUNT=1", "NAME=P|VALUE=P1",
      "PRIMITIVEID=Track|ID=Track#0|COUNT=1", "NAME=T|VALUE=T0",
      "PRIMITIVEID=Track|ID=Track#1|COUNT=1", "NAME=T|VALUE=T1"
    ]);
    const ppRes = WafflePCBPatch.plan(ppGood, [], {removals: [{kind: "part", ref: "U1", sourceRecord: "components6/data#0"}]});
    const ppOutText = Buffer.from(ppRes.replacements.get("primitiveparameters/data")).toString("latin1");
    assert.ok(ppOutText.includes("ID=Component#0") && ppOutText.includes("VALUE=V1") && !ppOutText.includes("VALUE=V0"));
    assert.ok(ppOutText.includes("ID=Pad#0") && ppOutText.includes("VALUE=P1") && !ppOutText.includes("VALUE=P0"));
    assert.ok(ppOutText.includes("ID=Track#0") && ppOutText.includes("VALUE=T1") && !ppOutText.includes("VALUE=T0"));
    assert.equal(new DataView(ppRes.replacements.get("primitiveparameters/header").buffer).getUint32(0, true), 3);

    const ppBad = mkPPStreams(["PRIMITIVEID=Custom|ID=WeirdPrim#0|COUNT=1", "NAME=X|VALUE=Y"]);
    assert.throws(() => WafflePCBPatch.plan(ppBad, [], {removals: [{kind: "part", ref: "U1", sourceRecord: "components6/data#0"}]}), /unsupported primitive group/i);
    console.log("PASS Finding 4: PrimitiveParameters drops/remaps Pad#/Track# groups and refuses unrecognized IDs");
  }

  // --- Finding 5: Bottom-side added part with asymmetric library fp.bodies3d (X-flip, not Y-flip) ---
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const asymRings = [[[-1.0, -0.5], [2.0, -0.5], [2.0, 1.0], [-1.0, 0.2]]];
    const botDef = {
      id: Waffle.id(), name: "W5_BOT_BODY", category: "PCB footprints", prefix: "Q", value: "BOT_Q",
      footprint: {
        name: "W5_BOT_BODY",
        pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", angle: 0, layer: "Bottom"}],
        shapes: [],
        bodies3d: [{
          type: "step", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
          rings: asymRings, identifier: "ASYM_LIB_BODY", modelId: R.guid("w5-bot-asym"),
          at: [1.2, -0.5], angle: 25, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1.8, color: 0x224466, opacity: 1
        }]
      }
    };
    prj.library.push(botDef);
    doc.items.push({
      id: Waffle.id(), kind: "part", def: botDef.id, ref: "Q77", value: "BOT_Q",
      x: 42, y: -22, angle: 30, layer: "Bottom", pinNets: {}
    });
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    const re = readPcb(out.name, out.bytes);
    const rQ = re.documents[0].items.find(i => i.kind === "part" && i.ref === "Q77");
    assert.ok(rQ && rQ.bodies3d?.length === 1);
    const rb = rQ.bodies3d[0];
    assert.equal(rb.side, "Bottom");
    assert.equal(rb.ownerSide, "Bottom");
    assert.ok(close(rb.at[0], -1.2, 1e-4) && close(rb.at[1], -0.5, 1e-4), "X-reflected at (not Y-reflected)");
    assert.ok(closeAng(-bodyPose(rb), 155, 0.01), "angle reflected to 180 - 25 = 155°, seen from above");
    assert.ok(close(rb.rings[0][1][0], -2.0, 1e-4) && close(rb.rings[0][1][1], -0.5, 1e-4), "rings X-reflected");
    console.log("PASS Finding 5: Bottom-side added part with library fp.bodies3d reflects X cleanly");
  }

  // --- Finding 6: SchDoc deleteParts + appendWiring in the SAME save preserves style template lookup ---
  {
    const prj = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);
    const doc = prj.documents[0];
    // Delete a component whose record precedes surviving wires/junctions, AND append a wire + junction with explicit schPaint
    const firstPart = doc.items.find(i => i.kind === "part" && i.schSource?.role === "part");
    const sampleWire = doc.items.find(i => i.kind === "wire" && i.schSource && i.schSource.record > firstPart.schSource.record);
    const sampleJunc = doc.items.find(i => i.kind === "junction" && i.schSource && i.schSource.record > firstPart.schSource.record);
    assert.ok(firstPart && sampleWire && sampleJunc, "fixture has wires/junctions after first component");
    doc.items.splice(doc.items.indexOf(firstPart), 1);
    doc.items.push(
      {id: Waffle.id(), kind: "wire", points: [[20, -20], [30, -20]], ...(sampleWire.schPaint ? {schPaint: clone(sampleWire.schPaint)} : {})},
      {id: Waffle.id(), kind: "junction", x: 25, y: -20, ...(sampleJunc.schPaint ? {schPaint: clone(sampleJunc.schPaint)} : {})}
    );
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    assert.equal(re.documents[0].items.find(i => i.kind === "part" && i.ref === firstPart.ref), undefined);
    assert.ok(re.documents[0].items.some(i => i.kind === "junction" && close(i.x, 25, 1e-3) && close(i.y, -20, 1e-3)));
    console.log("PASS Finding 6: SchDoc deleteParts + appendWiring in the same save remaps style templates");
  }

  // --- Finding 7: SchDoc SecondaryRadius_Frac-only ellipse, component-owned RECORD=17/25, and hidden-pin lead guard ---
  {
    // 7A: transformOwned with SecondaryRadius_Frac-only RECORD=8 and component-owned RECORD=17 & RECORD=25
    const packSch = recs => R.concatBytes(recs.map(s => R.textBlock(s)));
    const fileHdr = packSch([
      "HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0|WEIGHT=6|MINORVERSION=2|UNIQUEID=HDRAAAAA",
      "RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Times New Roman",
      "RECORD=1|LIBREFERENCE=T|LOCATION.X=100|LOCATION.Y=100|CURRENTPARTID=1|PARTCOUNT=2|DISPLAYMODE=0|ORIENTATION=0|UNIQUEID=COMPAAAA",
      "RECORD=34|OWNERINDEX=1|OWNERPARTID=1|NAME=Designator|TEXT=U1|LOCATION.X=100|LOCATION.Y=120",
      "RECORD=8|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=110|LOCATION.Y=100|RADIUS=5|SECONDARYRADIUS_FRAC=50000|ISSOLID=T",
      "RECORD=17|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=105|ORIENTATION=0|JUSTIFICATION=0|TEXT=PWR",
      "RECORD=25|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=95|ORIENTATION=0|JUSTIFICATION=0|TEXT=NET"
    ]);
    const beforePart = {kind: "part", ref: "U1", x: 100 * 0.254, y: -100 * 0.254, angle: 0, mirror: false, schSource: {record: 1, role: "part"}};
    const afterPart = {...beforePart, angle: 90, mirror: true};
    const plan = WaffleSchPatch.plan(new Map([["fileheader", fileHdr]]), [{before: beforePart, after: afterPart}], {});
    const patchedText = Buffer.from(plan.replacements.get("fileheader")).toString("latin1");
    assert.ok(/RECORD=8\|[^\0]*RADIUS_FRAC=50000/i.test(patchedText) && /RECORD=8\|[^\0]*SECONDARYRADIUS=5/i.test(patchedText), "SecondaryRadius_Frac swapped with Radius on 90° turn");
    assert.ok(/RECORD=17\|[^\0]*ORIENTATION=3[^\0]*JUSTIFICATION=2/i.test(patchedText), "component-owned RECORD=17 updated Orientation & Justification");
    assert.ok(/RECORD=25\|[^\0]*ORIENTATION=3[^\0]*JUSTIFICATION=2/i.test(patchedText), "component-owned RECORD=25 updated Orientation & Justification");

    // 7B: appendParts does not consume a visible body line segment as a hidden pin's lead
    const prj = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);
    const doc = prj.documents[0];
    const hidDef = {
      id: Waffle.id(), name: "W5_HIDDEN_PIN_SYM", category: "Test", prefix: "U", value: "HID",
      footprintName: "SOIC-8",
      symbol: {
        pins: [
          {number: "1", name: "IN", x: -5.08, y: 0, electrical: "input"},
          {number: "2", name: "VCC", x: 0, y: -2.54, electrical: "power", hidden: true}
        ],
        shapes: [
          {kind: "path", points: [[-5.08, 0], [-2.54, 0]], closed: false, fill: false},
          {kind: "path", points: [[0, -2.54], [2.54, -2.54]], closed: false, fill: false},
          {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true, fill: true}
        ]
      }
    };
    prj.library.push(hidDef);
    doc.items.push({id: Waffle.id(), kind: "part", def: hidDef.id, ref: "U905", value: "HID", x: 130, y: -70, angle: 0, pinNets: {}});
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const outText = Buffer.from(WaffleAltiumIO.streams(out.bytes).get("fileheader")).toString("latin1");
    assert.ok(/RECORD=2\|[^\0]*PINLENGTH=0[^\0]*NAME=VCC/i.test(outText), "hidden pin keeps PinLength=0 instead of consuming body segment");
    console.log("PASS Finding 7: SecondaryRadius_Frac swap, component-owned RECORD=17/25, and hidden-pin lead guard");
  }

  // --- Finding 8: Multi-part SchDoc added symbol (gate 2 + electrical), bodyModels tampering refusal, TMB Top.w=0 ---
  {
    // 8A: Multi-part added schematic component (2 gates, placed as gate 2)
    const prj = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);
    const doc = prj.documents[0];
    const mpDef = {
      id: Waffle.id(), name: "W5_DUAL_GATE", category: "Logic", prefix: "U", value: "74HC00",
      footprintName: "SOIC-14",
      symbol: {
        parts: 2,
        pins: [
          {number: "1", name: "1A", x: -5.08, y: -2.54, part: 1, electrical: "input"},
          {number: "3", name: "1Y", x: 5.08, y: 0, part: 1, electrical: "output"},
          {number: "4", name: "2A", x: -5.08, y: -2.54, part: 2, electrical: "input"},
          {number: "6", name: "2Y", x: 5.08, y: 0, part: 2, electrical: "output"}
        ],
        shapes: [
          {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true, fill: true, part: 1},
          {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true, fill: true, part: 2}
        ]
      }
    };
    prj.library.push(mpDef);
    doc.items.push({id: Waffle.id(), kind: "part", def: mpDef.id, ref: "U908", value: "74HC00", part: 2, x: 160, y: -70, angle: 0, pinNets: {}});
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    const rGate = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U908");
    assert.ok(rGate && rGate.schPaint?.designatorUnit === 2, "multi-part gate 2 preserved as designatorUnit=2");
    const rGatePins = Waffle.gate(re.library.find(d => d.id === rGate.def).symbol, rGate).pins;
    assert.deepEqual(rGatePins.map(p => [p.number, R.pinElectricalCode(p.electrical)]), [["4", 0], ["6", 2]]);

    // 8B: verifyDocument still rejects tampering with a pre-existing bodyModels descriptor even when adding a part
    const pcbPrj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const pcbDoc = pcbPrj.documents[0];
    assert.ok(pcbDoc.bodyModels?.length > 0);
    pcbDoc.bodyModels[0].file = "TAMPERED.STEP";
    const dummyDef = {
      id: Waffle.id(), name: "W5_DUMMY", category: "PCB footprints", prefix: "TP", value: "TP",
      footprint: {name: "W5_DUMMY", pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", angle: 0, layer: "Top"}], shapes: []}
    };
    pcbPrj.library.push(dummyDef);
    pcbDoc.items.push({id: Waffle.id(), kind: "part", def: dummyDef.id, ref: "TP99", value: "TP", x: 5, y: -5, angle: 0, layer: "Top", pinNets: {}});
    assert.throws(() => WaffleSourceCopy.prepare(pcbDoc, pcbPrj.library, pidpPcbBytes, {project: pcbPrj}), /bodyModels field changed/i);

    // 8C: TMB pad with Top.w = 0 and Bottom.w > 0 edits cleanly through sourcePadProjection
    const tmbCfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(tmbCfb, "/Board6/Header", count4(1));
    CFB.utils.cfb_add(tmbCfb, "/Board6/Data", propRec("VX0=0mil|VY0=0mil|VX1=1000mil|VY1=0mil|VX2=1000mil|VY2=1000mil|VX3=0mil|VY3=1000mil"));
    CFB.utils.cfb_add(tmbCfb, "/Nets6/Header", count4(0));
    CFB.utils.cfb_add(tmbCfb, "/Nets6/Data", new Uint8Array(0));
    CFB.utils.cfb_add(tmbCfb, "/Components6/Header", count4(0));
    CFB.utils.cfb_add(tmbCfb, "/Components6/Data", new Uint8Array(0));
    const g = new Uint8Array(120), dv = new DataView(g.buffer);
    g[0] = 74; g[1] = 4; dv.setUint16(3, 0xffff, true); dv.setUint16(5, 0xffff, true); dv.setUint16(7, 0xffff, true); dv.setUint16(9, 0xffff, true); dv.setUint16(11, 0xffff, true);
    dv.setInt32(13, mmTicks(5), true); dv.setInt32(17, mmTicks(5), true);
    dv.setInt32(21, 0, true); dv.setInt32(25, 0, true); // Top = 0
    dv.setInt32(29, 0, true); dv.setInt32(33, 0, true); // Mid = 0
    dv.setInt32(37, mmTicks(1.8), true); dv.setInt32(41, mmTicks(1.8), true); // Bottom = 1.8
    dv.setInt32(45, mmTicks(0.8), true);
    g[49] = 1; g[50] = 1; g[51] = 1; g[60] = 1; g[62] = 1;
    const nul = R.shortStringBytes(""), sig = R.shortStringBytes("|&|0");
    CFB.utils.cfb_add(tmbCfb, "/Pads6/Header", count4(1));
    CFB.utils.cfb_add(tmbCfb, "/Pads6/Data", R.concatBytes([new Uint8Array([2]), R.binaryFrame(R.shortStringBytes("1")), R.binaryFrame(nul), R.binaryFrame(sig), R.binaryFrame(nul), R.binaryFrame(g), R.binaryFrame(new Uint8Array(0))]));
    const tmbBytes = Buffer.from(CFB.write(tmbCfb, {type: "buffer"}));
    const tmbPrj = readPcb("TmbZeroTop.PcbDoc", tmbBytes);
    const tmbPad = tmbPrj.documents[0].items.find(i => i.kind === "pad");
    assert.equal(tmbPad.padStack.Top.w, 0);
    tmbPad.padStack.Bottom.w = 2.2; tmbPad.padStack.Bottom.h = 2.2; tmbPad.w = 2.2; tmbPad.h = 2.2;
    const tmbOut = WaffleSourceCopy.prepare(tmbPrj.documents[0], tmbPrj.library, tmbBytes, {project: tmbPrj});
    const tmbRe = readPcb(tmbOut.name, tmbOut.bytes);
    const rTmbPad = tmbRe.documents[0].items.find(i => i.kind === "pad");
    assert.equal(rTmbPad.padStack.Top.w, 0);
    assert.ok(close(rTmbPad.padStack.Bottom.w, 2.2));
    console.log("PASS Finding 8: multi-part added SchDoc gate, bodyModels tamper guard, and Top.w=0 TMB pad");
  }
}

// ============================================================================
// 10. Round-2 Reviewer B regression tests (Findings B1, B2, B4, B7a, B7b)
// ============================================================================
{
  const R = WaffleAltiumRecords;

  // --- B1: Multi-footprint binary PCB add (item.footprintName selecting alternate from def.footprints & footprints-only def) ---
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const altBody = {
      type: "extruded", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
      rings: [[[-1.5, -1.0], [1.5, -1.0], [1.5, 1.0], [-1.5, 1.0]]],
      identifier: "ALT_FP_BODY", modelId: R.guid("b1-alt-fp-body"),
      at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1.5, color: 0x336699, opacity: 1
    };
    const multiDef = {
      id: Waffle.id(), name: "B1_MULTI_PKG", category: "PCB footprints", prefix: "U", value: "MULTI",
      footprint: {
        name: "PKG_PRIMARY",
        pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", angle: 0, layer: "Top"}],
        shapes: []
      },
      footprints: [
        {
          name: "PKG_PRIMARY",
          pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", angle: 0, layer: "Top"}],
          shapes: []
        },
        {
          name: "PKG_ALT_WIDE",
          pads: [
            {kind: "pad", number: "1", x: -2.0, y: 0, w: 1.4, h: 0.9, shape: "roundrect", roundrectRadiusRatio: 0.2, angle: 0, layer: "Top"},
            {kind: "pad", number: "2", x: 2.0, y: 0, w: 1.4, h: 0.9, shape: "roundrect", roundrectRadiusRatio: 0.2, angle: 0, layer: "Top"}
          ],
          shapes: [{kind: "path", points: [[-3, -1.5], [3, -1.5], [3, 1.5], [-3, 1.5], [-3, -1.5]], width: 0.15, layer: "Silk", style: "silk"}],
          bodies3d: [altBody]
        }
      ]
    };
    const fpsOnlyDef = {
      id: Waffle.id(), name: "B1_FPS_ONLY", category: "PCB footprints", prefix: "R", value: "10k",
      footprints: [{
        name: "R0805_ONLY",
        pads: [{kind: "pad", number: "1", x: -1, y: 0, w: 1.0, h: 1.2, shape: "rect", angle: 0, layer: "Top"}],
        shapes: []
      }]
    };
    prj.library.push(multiDef, fpsOnlyDef);
    doc.items.push(
      {id: Waffle.id(), kind: "part", def: multiDef.id, footprintName: "PKG_ALT_WIDE", ref: "U911", value: "MULTI", x: 35, y: -25, angle: 90, layer: "Top", pinNets: {"1": "GND"}},
      {id: Waffle.id(), kind: "part", def: fpsOnlyDef.id, ref: "R911", value: "10k", x: 55, y: -25, angle: 0, layer: "Top", pinNets: {}}
    );
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    const re = readPcb(out.name, out.bytes);
    const rU = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U911");
    const rUDef = re.library.find(d => d.id === rU.def);
    assert.equal(rUDef.footprint.name, "PKG_ALT_WIDE", "added multi-footprint PCB part resolves alternate pattern name");
    assert.equal(rUDef.footprint.pads.length, 2, "alternate footprint pads emitted");
    assert.equal(rU.bodies3d?.length, 1, "alternate footprint bodies3d emitted and verified");
    const rR = re.documents[0].items.find(i => i.kind === "part" && i.ref === "R911");
    assert.equal(re.library.find(d => d.id === rR.def).footprint.name, "R0805_ONLY", "footprints-only def resolves cleanly");
    console.log("PASS B1: multi-footprint binary PCB add (item.footprintName + bodies3d + footprints-only def)");
  }

  // --- B2: SchDoc appendParts SwapIdPart, encodeParamText, spiceModel/ibisModel, footprintModels/item.footprintName, displayModes ---
  {
    const prj = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);
    const doc = prj.documents[0];
    const multiText = ".SUBCKT AMP IN+ IN- OUT\nR1 IN+ IN- 10k | comment\n.ENDS";
    const richDef = {
      id: Waffle.id(), name: "B2_RICH_SYM", category: "Test", prefix: "U", value: "RICH_IC",
      footprintName: "FP_DEFAULT",
      footprints: [{name: "FP_DEFAULT"}, {name: "FP_ALT_QFN", pinMap: {"1": ["A1"]}}],
      footprintModels: [{name: "FP_MODEL_BGA", description: "BGA option", pinMap: {"1": ["B2"]}}],
      spiceModel: {name: "AMP_SIM", kind: "subckt", subckt: "AMP", file: "amp.cir", modelText: multiText, pinMap: {"1": ["1"]}},
      ibisModel: {file: "amp.ibs", component: "AMP_COMP", model: "AMP_IO", text: "line1\nline2|pipe"},
      models: [{type: "PCB3D", name: "CUSTOM_M", parameters: {Script: "a|b\nc"}}],
      symbol: {
        alternate: true,
        displayModes: ["Normal", "De Morgan", "IEC"],
        pins: [
          {number: "1", name: "IN_A", x: -5.08, y: 0, electrical: "input", swapGroup: "1", partSwapGroup: "G1", partSwapSeq: "2"},
          {number: "2", name: "OUT_A", x: 5.08, y: 0, electrical: "output", displayMode: 2, partSwapGroup: "G2", partSwapSeq: "1"},
          {number: "2", name: "OUT_N", x: 5.08, y: 2.54, electrical: "output", displayMode: 0}
        ],
        shapes: [
          {kind: "path", points: [[-5.08, 0], [-2.54, 0]], closed: false, fill: false},
          {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true, fill: true, displayMode: 0},
          {kind: "path", points: [[-2.54, -2.54], [2.54, 0], [-2.54, 2.54]], closed: true, fill: true, displayMode: 2}
        ]
      }
    };
    prj.library.push(richDef);
    doc.items.push(
      {id: Waffle.id(), kind: "part", def: richDef.id, ref: "U921", value: "RICH_IC", footprintName: "FP_MODEL_BGA", displayMode: 2, x: 140, y: -60, angle: 0, pinNets: {}},
      {id: Waffle.id(), kind: "part", def: richDef.id, ref: "U922", value: "RICH_IC", footprintName: "FP_ALT_QFN", displayMode: 1, x: 170, y: -60, angle: 0, pinNets: {}}
    );
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    const rU1 = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U921");
    const rD1 = re.library.find(d => d.id === rU1.def);
    assert.equal(rU1.displayMode, 2, "displayMode=2 survives SchDoc appendParts");
    assert.equal(rD1.symbol.displayModes?.length, 3, "DisplayModeCount=3 preserved on reopened symbol");
    assert.equal(rD1.footprintName, "FP_MODEL_BGA", "item.footprintName overrides def.footprintName as current PCBLIB");
    assert.ok(rD1.footprintModels?.some(f => f.name === "FP_DEFAULT") && rD1.footprintModels?.some(f => f.name === "FP_ALT_QFN"), "alternate PCBLIB entries preserved");
    const rPin1 = Waffle.gate(rD1.symbol, rU1).pins.find(p => p.number === "1");
    assert.equal(rPin1.swapGroup, "1", "SwapIdPin preserved");
    assert.equal(rPin1.partSwapGroup, "G1", "SwapIdPart group preserved");
    assert.equal(rPin1.partSwapSeq, "2", "SwapIdPart sequence preserved");
    const simM = rD1.models?.find(m => m.type === "SIM");
    const siM = rD1.models?.find(m => m.type === "SI");
    const customM = rD1.models?.find(m => m.type === "PCB3D");
    assert.equal(simM?.parameters?.modelText, multiText, "def.spiceModel multiline+pipe parameter round-trips via encodeParamText");
    assert.equal(siM?.parameters?.text, "line1\nline2|pipe", "def.ibisModel multiline+pipe parameter round-trips via encodeParamText");
    assert.equal(customM?.parameters?.Script, "a|b\nc", "def.models multiline+pipe parameter round-trips via encodeParamText");
    const rU2 = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U922");
    assert.equal(Waffle.partDisplayMode(rU2), 1, "displayMode=1 normalizes cleanly through verification");
    assert.equal(re.library.find(d => d.id === rU2.def).footprintName, "FP_ALT_QFN");
    console.log("PASS B2: SchDoc appendParts SwapIdPart, encodeParamText, spice/ibis models, multi-footprint & displayModes");
  }

  // --- B4: Un-mirroring an existing mirrored SchDoc component with explicit item.mirror = false ---
  {
    const prj = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);
    const doc = prj.documents[0];
    const mirroredPart = doc.items.find(i => i.kind === "part" && i.mirror === true);
    const unmirroredPart = doc.items.find(i => i.kind === "part" && !i.mirror);
    assert.ok(mirroredPart && unmirroredPart, "fixture has both mirrored and unmirrored parts");
    mirroredPart.mirror = false;
    unmirroredPart.mirror = false; // explicit false on already-unmirrored part must not fail either
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpSchBytes, {project: prj});
    const re = readSch(out.name, out.bytes);
    const rMir = re.documents[0].items.find(i => i.kind === "part" && i.ref === mirroredPart.ref);
    assert.ok(rMir && !rMir.mirror, "un-mirrored component with item.mirror=false passes source copy and reopens un-mirrored");
    console.log("PASS B4: un-mirroring mirrored SchDoc component via explicit item.mirror=false");
  }

  // --- B7a: Waffle-only def.state metadata does not block binary source copy ---
  {
    const pcbPrj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const pcbDoc = pcbPrj.documents[0];
    const pPart = pcbDoc.items.find(i => i.kind === "part");
    const pDef = pcbPrj.library.find(d => d.id === pPart.def);
    pDef.state = "approved";
    pPart.x += 0.5;
    const pcbOut = WaffleSourceCopy.prepare(pcbDoc, pcbPrj.library, pidpPcbBytes, {project: pcbPrj});
    assert.ok(pcbOut.bytes.length > 0, "PCB binary source copy allows def.state lifecycle metadata");

    const schPrj = readSch("PiDP11IOExpander.SchDoc", pidpSchBytes);
    const schDoc = schPrj.documents[0];
    const sPart = schDoc.items.find(i => i.kind === "part");
    const sDef = schPrj.library.find(d => d.id === sPart.def);
    sDef.state = "draft";
    sPart.x += 2.54;
    const schOut = WaffleSourceCopy.prepare(schDoc, schPrj.library, pidpSchBytes, {project: schPrj});
    assert.ok(schOut.bytes.length > 0, "SchDoc binary source copy allows def.state lifecycle metadata");
    console.log("PASS B7a: def.state lifecycle metadata does not block PCB or SchDoc binary source copy");
  }

  // --- B7b: W3 custom polygon pads (SMD + TH + rotated) in pcb-patch.js addFootprints round-trip cleanly ---
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const lPoly = [[-1.0, -0.5], [1.0, -0.5], [1.0, 0.0], [0.0, 0.0], [0.0, 1.0], [-1.0, 1.0]];
    const thPoly = [[-0.8, -0.8], [0.8, -0.8], [1.2, 0.0], [0.8, 0.8], [-0.8, 0.8]];
    const customDef = {
      id: Waffle.id(), name: "B7B_CUSTOM_PAD_FP", category: "PCB footprints", prefix: "J", value: "CPAD",
      footprint: {
        name: "B7B_CUSTOM_PAD_FP",
        pads: [
          {kind: "pad", number: "1", x: 0, y: 0, w: 2.0, h: 1.5, shape: "custom", poly: lPoly, angle: 0, layer: "Top", maskExpansion: 0.05},
          {kind: "pad", number: "2", x: 3.0, y: 0, w: 2.0, h: 1.6, drill: 0.8, shape: "custom", poly: thPoly, angle: 0, layer: "Multi"}
        ],
        shapes: []
      }
    };
    prj.library.push(customDef);
    doc.items.push({
      id: Waffle.id(), kind: "part", def: customDef.id, ref: "J977", value: "CPAD",
      x: 45, y: -35, angle: 90, layer: "Top", pinNets: {"1": "GND"}
    });
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    const re = readPcb(out.name, out.bytes);
    const rJ = re.documents[0].items.find(i => i.kind === "part" && i.ref === "J977");
    const rFp = re.library.find(d => d.id === rJ.def).footprint;
    assert.equal(rFp.pads.length, 2, "both custom polygon pads round-trip");
    assert.equal(rFp.shapes.length, 0, "custom pad companion regions merge into pads without leaking into shapes");
    assert.equal(rFp.pads[0].shape, "custom", "SMD custom pad retains shape='custom'");
    assert.equal(rFp.pads[0].poly.length, lPoly.length, "SMD custom pad retains exact vertex count");
    assert.ok(close(rFp.pads[0].w, 2.0, 1e-3) && close(rFp.pads[0].h, 1.5, 1e-3), "SMD custom pad preserves w/h");
    assert.equal(rFp.pads[1].shape, "custom", "TH custom pad retains shape='custom'");
    assert.ok(close(rFp.pads[1].drill, 0.8, 1e-3), "TH custom pad preserves drill");
    console.log("PASS B7b: W3 custom polygon pads (SMD + TH, rotated) round-trip cleanly through binary PcbDoc addFootprints");
  }
}

// ============================================================================
// Schematic sheets with harnesses, long wires and ports, and sheets imported before doc.sourceSheetVersion
// ============================================================================
{
  for (const mod of ["altium-ids", "sch-harness", "hierarchy", "import-link"]) require(appFile(mod));
  const R = WaffleAltiumRecords, line = o => Object.entries(o).map(([k, v]) => k + "=" + v).join("|");
  const HEADER = {HEADER: "Protel for Windows - Schematic Capture Binary File Version 5.0"};
  const file = (main, more) => {
    const cfb = CFB.utils.cfb_new(), put = (name, list) => CFB.utils.cfb_add(cfb, "/" + name, Buffer.from(R.concatBytes([HEADER, ...list].map(o => R.textBlock(line(o))))));
    put("FileHeader", [{RECORD: 31, FONTIDCOUNT: 1, SIZE1: 10, FONTNAME1: "Arial"}, ...main]);
    if (more) put("Additional", more);
    return new Uint8Array(CFB.write(cfb, {type: "buffer"}));
  };
  const records = (bytes, stream = "fileheader") => Buffer.from(WaffleAltiumIO.streams(bytes).get(stream)).toString("latin1").split("\0").map(t => Object.fromEntries(t.split("|").filter(f => f.includes("=")).map(f => { const n = f.indexOf("="); return [f.slice(0, n).toUpperCase(), f.slice(n + 1)]; })));
  const older = (name, bytes) => {
    const r = WaffleSCH.read(name, WaffleAltiumIO.streams(bytes), null, {legacySheet: true}), p = Waffle.project(name, r.library);
    p.documents = r.documents; p.documents[0].sourceSha256 = WaffleSourceFile.sha256(bytes); return p;
  };
  const copy = (p, bytes) => WaffleSourceCopy.prepare(p.documents[0], p.library, bytes, {project: p});
  const at = (x, y) => ({"LOCATION.X": x, "LOCATION.Y": y});
  const label = (text, x, y) => ({RECORD: 25, TEXT: text, ...at(x, y)});
  const wire = (...pts) => ({RECORD: 27, LOCATIONCOUNT: pts.length, ...Object.fromEntries(pts.flatMap(([x, y], k) => [["X" + (k + 1), x], ["Y" + (k + 1), y]]))});

  // An older import opens and copies as it was read: no harness, the entry where it was, a long wire in two.
  const track = Array.from({length: 60}, (_, k) => [100 + 10 * k, 100 + (k & 1) * 10]);
  const long = [{...wire(...track.slice(0, 50)), EXTRALOCATIONCOUNT: 10, ...Object.fromEntries(track.slice(50).flatMap(([x, y], k) => [["EX" + (k + 51), x], ["EY" + (k + 51), y]])), UNIQUEID: "LONGWIRE"},
    {...wire(...track.slice(49)), IGNOREONLOAD: "T", UNIQUEID: "LONGWIRE"}];
  const bytes = file([label("N", 10, 10), {RECORD: 15, ...at(300, 600), XSIZE: 100, YSIZE: 100}, {RECORD: 16, OWNERINDEX: 2, SIDE: 0, DISTANCEFROMTOP: 2, DISTANCEFROMTOP_FRAC1: 500000, NAME: "E"}, ...long],
    [{RECORD: 215, ...at(100, 600), XSIZE: 60, YSIZE: 60, PRIMARYCONNECTIONPOSITION: 30}, {RECORD: 218, LOCATIONCOUNT: 2, X1: 40, Y1: 570, X2: 100, Y2: 570}]);
  const old = older("Old.SchDoc", bytes), now = readSch("Old.SchDoc", bytes);
  assert.deepEqual([old, now].map(p => [p.documents[0].items.length, p.documents[0].sourceSheetVersion]), [[4, undefined], [5, 1]]);
  for (const p of [old, now]) {
    p.documents[0].items.find(i => i.kind === "netlabel").text = "M";
    const out = records(copy(p, bytes).bytes);
    assert.ok(out.some(r => r.RECORD === "25" && r.TEXT === "M"));
    assert.equal(out.find(r => r.RECORD === "16").DISTANCEFROMTOP_FRAC1, "500000");
  }
  assert.deepEqual(Buffer.from(WaffleAltiumIO.streams(copy(now, bytes).bytes).get("additional")), Buffer.from(WaffleAltiumIO.streams(bytes).get("additional")), "the harness stream is kept as it is");
  const harness = clone(now); harness.documents[0].items.find(i => i.kind === "harnessconnector").x += 2.54;
  assert.throws(() => copy(harness, bytes), /Signal harnesses and blankets cannot be changed/);

  // Imports before doc.sourceDetailVersion read no alternate functions of a pin, its name's own place also where no flag switches it on, and what
  // a record leaves out as the importer's own colour or a passive pin, not as 0.
  {
    const bytes = file([label("N", 10, 10), {RECORD: 1, LIBREFERENCE: "U", CURRENTPARTID: 1, PARTCOUNT: 2, ...at(300, 300)},
      {RECORD: 2, OWNERINDEX: 2, OWNERPARTID: 1, DESIGNATOR: 1, NAME: "A", PINCONGLOMERATE: 24, PINLENGTH: 20, ...at(320, 300), NAME_CUSTOMPOSITION_MARGIN: 3, PINDEFINEDFUNCTIONSCOUNT: 2, PINDEFINEDFUNCTION1: "A", PINDEFINEDFUNCTION2: "B"},
      {RECORD: 13, OWNERINDEX: 2, OWNERPARTID: 1, ...at(300, 300), "CORNER.X": 320, "CORNER.Y": 300, LINEWIDTH: 1}, {RECORD: 28, ...at(400, 400), "CORNER.X": 450, "CORNER.Y": 420, TEXT: "T", ISSOLID: "T", AREACOLOR: 255, ALIGNMENT: 1}]);
    const r = WaffleSCH.read("Pins.SchDoc", WaffleAltiumIO.streams(bytes), null, {detail: false}), first = Waffle.project("Pins", r.library);
    first.documents = r.documents; first.documents[0].sourceSha256 = WaffleSourceFile.sha256(bytes); first.documents[0].sourceSheetVersion = 1;
    const second = readSch("Pins.SchDoc", bytes), pinOf = p => [p.documents[0].sourceDetailVersion, p.library[0].symbol.pins[0].alternates, p.library[0].schDrawing.pins[0].nameMargin,
      p.library[0].symbol.pins[0].electrical, p.library[0].symbol.shapes.at(-1).schPaint.ink, p.documents[0].items.find(i => i.kind === "netlabel").schPaint.ink, p.documents[0].items.find(i => i.kind === "textframe").fill,
      p.documents[0].items.find(i => i.kind === "textframe").schPaint?.textInk, p.documents[0].schDrawing.paper];
    assert.deepEqual([first, second].map(pinOf), [[undefined, undefined, -.762, 4, "#800000", "#000080", undefined, undefined, "#fffff8"], [1, ["B"], undefined, 0, "#000000", "#000000", "#ff0000", "#000000", "#fffff8"]], "what a record leaves out is 0, but a sheet without a colour is not black");
    assert.equal(Waffle.validate(clone(second)).documents[0].sourceDetailVersion, 1);
    for (const p of [first, second]) {
      p.documents[0].items.find(i => i.kind === "netlabel").text = "M";
      const out = records(copy(p, bytes).bytes), pin = out.find(x => x.RECORD === "2");
      assert.ok(out.some(x => x.TEXT === "M"));
      assert.ok(!out.some(x => x.COLOR), "and no record got a colour");
      assert.deepEqual([pin.PINDEFINEDFUNCTION2, pin.NAME_CUSTOMPOSITION_MARGIN], ["B", "3"], "the pin's record is as it was");
      p.library[0].symbol.pins[0].alternates = ["C"];
      assert.throws(() => copy(p, bytes), /library definition for Component .* differs from the source/, "changed functions are refused, not left out");
    }
  }
  // imports.json holds what Waffle 0.8.10 read from the files beside it, which have a record for each reading that changed
  // after it. Each is read again as it was, copies and takes an edit. A reading that changes without a stamp of its own fails here.
  {
    const dir = path.join(__dirname, "../fixtures/altium/reads-0.8.10"), close = (a, b) => Math.abs(a - b) < 1e-5;
    for (const [name, {documents, library}] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, "imports.json"), "utf8")))) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(dir, name))), p = Object.assign(Waffle.project(name, library), {documents}), items = documents[0].items;
      const plain = doc => JSON.parse(JSON.stringify([doc.items, doc.stackup, doc.netColors, doc.schDrawing])), again = (/Pcb/.test(name) ? WafflePCB : WaffleSCH).read(path.basename(name), WaffleAltiumIO.streams(bytes), null, {detail: false});
      released(documents); Waffle.validate(clone(p));
      assert.deepEqual(plain(again.documents[0]), plain(documents[0]), name + " is read as it was");
      assert.deepEqual(Buffer.from(copy(p, bytes).bytes), Buffer.from(bytes), name + " copies as it was read");
      assert.deepEqual([documents, WaffleAltiumIO.read(name, bytes).documents].map(([d]) => d.sourceDetailVersion), [undefined, 1]);
      const label = items.find(i => i.kind === "netlabel"), track = items.find(i => i.kind === "track" && !i.sourcePour);
      if (label) label.text = "EDITED"; else track.width = .3;
      const edited = WaffleAltiumIO.read(name, copy(p, bytes).bytes).documents[0].items;
      assert.ok(edited.some(i => label ? i.text === "EDITED" : i.sourceRecord === track.sourceRecord && close(i.width, .3)), name + " takes an edit");
    }
  }
  // What the import takes from a library's own streams, and what it only reports of a pin and a line, changes the reading of
  // no sheet: a sheet read by any earlier version reads the same.
  {
    const bytes = file([{...label("N", 10, 10), COLOR: 8388608}, {RECORD: 1, LIBREFERENCE: "U", CURRENTPARTID: 1, PARTCOUNT: 2, ...at(300, 300)},
      {RECORD: 2, OWNERINDEX: 2, OWNERPARTID: 1, DESIGNATOR: 1, NAME: "A", ELECTRICAL: 4, PINCONGLOMERATE: 24, PINLENGTH: 20, PINLENGTH_FRAC: 30000, ...at(320, 300), "LOCATION.X_FRAC": 50000, PINNAME_POSITIONCONGLOMERATE: 18, NAME_CUSTOMFONTID: 1},
      {RECORD: 41, OWNERINDEX: 3, NAME: "Delay", TEXT: "5"}, {RECORD: 13, OWNERINDEX: 2, OWNERPARTID: 1, ...at(300, 300), "CORNER.X": 310, "CORNER.Y": 310, LINESTYLE: 1, COLOR: 128}]);
    const reads = [{legacySheet: true}, {detail: false}, {}].map(o => WaffleSCH.read("Same.SchDoc", WaffleAltiumIO.streams(bytes), null, o));
    const [first, second, third] = reads.map(r => { const {id, ...def} = r.library[0]; return def; });
    assert.deepEqual(first, third); assert.deepEqual(second, third);
    assert.ok(close(third.symbol.pins[0].x, 40.8 * .254) && third.parameters.Delay === undefined);
    assert.deepEqual(reads.map(r => r.documents[0].sourceSheetVersion), [undefined, 1, 1]);
    for (const r of reads) {
      const p = Waffle.project("Same", r.library); p.documents = r.documents; p.documents[0].sourceSha256 = WaffleSourceFile.sha256(bytes);
      p.documents[0].items.find(i => i.kind === "netlabel").text = "M";
      const out = records(copy(p, bytes).bytes);
      assert.deepEqual([out.find(x => x.RECORD === "2").PINLENGTH_FRAC, out.find(x => x.RECORD === "41").TEXT, out.find(x => x.RECORD === "25").TEXT], ["30000", "5", "M"]);
    }
  }

  // Both records of a long wire follow an edit.
  const check = p => {
    const [a, b] = records(copy(p, bytes).bytes).filter(r => r.RECORD === "27");
    assert.deepEqual([a.Y50, a.EY51, a.EY60, b.Y1, b.Y2, b.Y11], ["210", "200", "210", "210", "200", "210"]);
    assert.deepEqual([a.LOCATIONCOUNT, a.EXTRALOCATIONCOUNT, b.LOCATIONCOUNT], ["50", "10", "11"]);
  };
  for (const [p, n] of [[now, 1], [old, 2]]) {
    const wires = p.documents[0].items.filter(i => i.kind === "wire"); assert.equal(wires.length, n);
    for (const i of wires) i.points = i.points.map(([x, y]) => [x, y - 25.4]);
    check(p);
  }
  old.documents[0].items.find(i => i.kind === "wire").points[0][1] -= 2.54;
  old.documents[0].items.filter(i => i.kind === "wire")[1].points[0][1] -= 2.54;
  assert.throws(() => copy(old, bytes), /in two parts/);

  // The reader puts a port on the end that a wire is on, and joins its ends when both are. The copy is judged by
  // the nets: a wire may leave an end, but not come to one that Waffle does not join.
  const ported = file([wire([100, 100], [200, 100]), {RECORD: 18, STYLE: 3, ...at(200, 100), WIDTH: 50, HEIGHT: 10, NAME: "P"}, wire([250, 100], [300, 100])]);
  const moveWire = (bytes, record, dx, dy) => {
    const p = readSch("Port.SchDoc", bytes), i = p.documents[0].items.find(i => i.kind === "wire" && i.schSource.role === "wire" && i.schSource.record === record);
    i.points = i.points.map(([x, y]) => [x + dx * .254, y - dy * .254]); return p;
  };
  assert.ok(readSch("Port.SchDoc", ported).documents[0].items.some(i => i.schSource.role === "portBridge"));
  const left = readSch("Port.SchDoc", copy(moveWire(ported, 1, 0, 50), ported).bytes).documents[0].items;
  assert.ok(close(left.find(i => i.kind === "netlabel").x, 250 * .254) && !left.some(i => i.schSource.role === "portBridge"));
  const apart = file([wire([100, 100], [200, 100]), {RECORD: 18, STYLE: 3, ...at(200, 100), WIDTH: 50, HEIGHT: 10, NAME: "P"}, wire([260, 100], [300, 100])]);
  assert.throws(() => copy(moveWire(apart, 3, -10, 0), apart), /change the nets/);
  // The port's own net counts, and every name of a net: a sheet that is not open can meet either.
  const P = {RECORD: 18, STYLE: 3, ...at(200, 100), WIDTH: 50, HEIGHT: 10, NAME: "P"};
  const free = file([label("Y", 280, 100), P, wire([260, 100], [300, 100])]), swapped = file([wire([100, 100], [200, 100]), label("X", 150, 100), P, wire([260, 100], [300, 100]), label("Y", 280, 100)]);
  const shift = (p, record, dx, dy) => { const i = p.documents[0].items.find(i => i.schSource.record === record); if (i.points) i.points = i.points.map(([x, y]) => [x + dx * .254, y - dy * .254]); else { i.x += dx * .254; i.y -= dy * .254; } };
  const both = (bytes, ...moves) => { const p = readSch("Port.SchDoc", bytes); for (const m of moves) shift(p, ...m); return p; };
  assert.throws(() => copy(both(free, [3, -10, 0], [1, -10, 0]), free), /change the nets/);
  assert.throws(() => copy(both(swapped, [1, 0, 50], [2, 0, 50], [4, -10, 0], [5, -10, 0]), swapped), /change the nets/);

  // One spelling in Waffle, the file's own in the copy.
  const cased = file([label("NRST", 10, 10), label("nRST", 20, 20), label("CLK", 30, 30)]), project = readSch("Case.SchDoc", cased);
  assert.match(WaffleImportLink.reconcile(project, project.documents).notes.join(" "), /NRST, nRST → NRST/);
  const names = p => p.documents[0].items.map(i => i.text);
  assert.deepEqual(names(project), ["NRST", "NRST", "CLK"]);
  Waffle.validate(project);
  project.documents[0].items[2].text = "CLOCK";
  assert.deepEqual(names(readSch("Copy.SchDoc", copy(project, cased).bytes)), ["NRST", "nRST", "CLOCK"]);
  project.documents[0].items[1].text = "RESET";
  assert.deepEqual(names(readSch("Copy.SchDoc", copy(project, cased).bytes)), ["NRST", "RESET", "CLOCK"]);
  // Nets are compared with the names as the project spells them.
  const freed = file([label("NRST", 10, 10), label("nRST", 150, 250), wire([100, 100], [200, 100]), P, wire([250, 100], [300, 100]), wire([100, 250], [200, 250])]), respelled = readSch("Free.SchDoc", freed);
  WaffleImportLink.reconcile(respelled, respelled.documents);
  shift(respelled, 3, 0, 50);
  assert.deepEqual(names(readSch("Copy.SchDoc", copy(respelled, freed).bytes)).filter(Boolean), ["NRST", "nRST", "P"]);

  // Altium joins names that differ only in letter case: an edit that makes two nets such a pair is refused, on one
  // sheet and across sheets that share their nets, and a pair that the original has is named.
  const pair = (a, b) => file([label(a, 150, 100), wire([100, 100], [200, 100]), label(b, 150, 250), wire([100, 250], [200, 250])]);
  const relabel = (p, from, to) => { p.documents[0].items.find(i => i.text === from).text = to; return p; };
  const clocks = pair("RST", "CLK"), clock = relabel(readSch("Case.SchDoc", clocks), "CLK", "rst");
  assert.throws(() => copy(clock, clocks), /RST and rst/);
  assert.deepEqual(names(readSch("Copy.SchDoc", copy(relabel(readSch("Case.SchDoc", clocks), "CLK", "RST"), clocks).bytes)).filter(Boolean), ["RST", "RST"]);
  const resets = pair("RST", "rst"), reset = readSch("Case.SchDoc", resets);
  assert.deepEqual(copy(reset, resets).diagnostics, []);
  shift(reset, 1, 10, 0);
  assert.match(copy(reset, resets).diagnostics.join(" "), /in the original as in the copy: RST and rst\./);
  const far = relabel(readSch("Case.SchDoc", clocks), "CLK", "en");
  far.documents.push(...readSch("Other.SchDoc", file([label("EN", 150, 100), wire([100, 100], [200, 100])])).documents);
  assert.throws(() => copy(far, clocks), /EN and en/);
  far.rules = {version: 4, list: [{id: "scope", type: "ercNetScope", scope: {languageVersion: 1, source: "object"}, netScope: "hierarchical"}]}; assert.equal(copy(far, clocks).diagnostics.join(" ").includes("EN and en"), false);

  // A hidden pin that took another spelling, and a symbol linked to its child sheet, are no edits.
  for (const child of ["Child", "Child.SchDoc"]) {
    const parent = file([label("Vcc", 10, 10), {RECORD: 1, LIBREFERENCE: "U", ...at(100, 700), CURRENTPARTID: 1, PARTCOUNT: 2},
      {RECORD: 2, OWNERINDEX: 2, OWNERPARTID: 1, DESIGNATOR: "1", NAME: "VCC", ...at(100, 700), PINLENGTH: 0, ELECTRICAL: 7, PINCONGLOMERATE: 4}, {RECORD: 34, OWNERINDEX: 2, NAME: "Designator", TEXT: "U1", ...at(100, 700)},
      {RECORD: 15, ...at(300, 600), XSIZE: 100, YSIZE: 100, UNIQUEID: "SYMBOL01"}, {RECORD: 33, OWNERINDEX: 5, TEXT: child}]);
    const p = readSch("Parent.SchDoc", parent), other = readSch("Child.SchDoc", file([label("N", 10, 10)]));
    p.documents.push(...other.documents, {...Waffle.sheet("pcb", "B"), sourceName: "B.PcbDoc", items: [{id: "t", kind: "track", net: "Vcc", layer: "Top", width: .2, points: [[0, 0], [1, 0]]}]});
    WaffleImportLink.reconcile(p, p.documents);
    const symbol = p.documents[0].items.find(i => i.kind === "sheetsymbol");
    assert.equal(symbol.sheet, p.documents[1].id);
    assert.equal(p.library.find(d => d.symbol).symbol.pins[0].connectTo, "Vcc");
    assert.deepEqual(Buffer.from(copy(p, parent).bytes), Buffer.from(parent), child);
    // A project of an earlier Waffle has no id of the symbol.
    const {altiumSourcePath} = symbol; assert.ok(altiumSourcePath);
    delete symbol.altiumSourcePath;
    assert.deepEqual(Buffer.from(copy(p, parent).bytes), Buffer.from(parent), child);
    p.documents[0].items.find(i => i.kind === "netlabel").text = "NEW"; assert.ok(names(readSch("Copy.SchDoc", copy(p, parent).bytes)).includes("NEW"));
    symbol.sheet = "another"; assert.throws(() => copy(p, parent), /Sheet symbol/);
  }
  console.log("PASS Altium sheets with harnesses, long wires, ports and mixed letter case copy, and older imports are read as they were");
}

// ============================================================================
// Added footprints keep their copper and lettering, and what an edit does not touch does not refuse it
// ============================================================================
{
  const R = WaffleAltiumRecords, pidp = WaffleSourceFile.open(pidpPcbBytes), stream = name => Buffer.from(WaffleAltiumIO.streams(pidpPcbBytes).get(name));
  const altered = rows => pidp.write(new Map(Object.entries(rows)));
  const framed = text => R.binaryFrame(Buffer.from(text, "latin1"), 0);
  // Top, a plane, Mid 1 and Bottom.
  const fourLayers = data => framed(data.subarray(4).toString("latin1").replace(/\|LAYER1NEXT=\d+/, "|LAYER1NEXT=39").replace(/\|LAYER39NEXT=\d+/, "|LAYER39NEXT=2").replace(/\|LAYER2NEXT=\d+/, "|LAYER2NEXT=32"));
  const place = (bytes, footprint, part = {}) => {
    const prj = readPcb("Added.PcbDoc", bytes), doc = prj.documents[0], id = Waffle.id();
    prj.library.push({id, name: footprint.name, category: "PCB footprints", prefix: "U", value: "", footprint});
    doc.items.push({id: Waffle.id(), kind: "part", def: id, ref: "U901", value: "", x: 40, y: -30, angle: 0, layer: "Top", ...part});
    const out = WaffleSourceCopy.prepare(doc, prj.library, bytes, {project: prj}), re = readPcb(out.name, out.bytes);
    return {out, fp: re.library.find(d => d.id === re.documents[0].items.find(i => i.ref === "U901").def).footprint};
  };
  const pad = {kind: "pad", number: "1", x: 0, y: 0, w: 2, h: 1, shape: "rect", angle: 0, layer: "Top"}, r3 = v => +v.toFixed(3);
  const {out, fp} = place(pidpPcbBytes, {name: "KEPT", pads: [
    {kind: "via", x: 4, y: 0, diameter: .6, drill: .3, layer: "Multi", fromLayer: "Top", toLayer: "Bottom"},
    {...pad, shape: "roundrect", roundrectRadiusRatio: .123}, {...pad, number: "2", y: 3, drill: .5, layer: "Multi", pasteExpansion: -.1}
  ], shapes: [
    {kind: "path", layer: "Silk", width: 0, points: [[0, 0], [2, 0]]},
    {kind: "path", layer: "Silk", width: .3, points: [[1, 1], [1, 1]]},
    {kind: "path", layer: "MECHANICAL20", width: .1, points: [[0, 0], [2, 0]]},
    {kind: "path", layer: "Top", width: .4, fill: true, closed: true, strokeOutline: true, points: [[10, 0], [14, 0], [12, 3]]},
    {kind: "circle", layer: "Silk", x: 20, y: 0, r: 1, width: .2, fill: true},
    {kind: "text", layer: "Bottom silk", text: "AB", x: 0, y: 0, size: 1, width: .1},
    {kind: "text", layer: "Silk", text: "ABCD", x: 5, y: 5, size: 1, width: .1, align: "right"}
  ]});
  assert.deepEqual(fp.pads.map(p => [p.kind, p.number]), [["pad", "1"], ["pad", "2"], ["via", ""]]);
  assert.equal(fp.pads[0].roundrectRadiusRatio, .125);
  assert.ok(out.diagnostics.includes("Rounded pad corners are written as a whole percent, as Altium keeps them."));
  const lines = fp.shapes.filter(s => s.kind === "path" && !s.fill);
  assert.deepEqual(lines.map(s => [s.layer, r3(s.width)]).sort(), [["MECHANICAL20", .1], ["Silk", 0], ["Silk", .3], ["Top", .4], ["Top", .4], ["Top", .4]]);
  const fills = fp.shapes.filter(s => s.fill).map(s => Waffle.bounds(s.points).map(r3));
  assert.deepEqual(fills.sort((a, b) => a[0] - b[0]), [[10, 0, 14, 3], [18.9, -1.1, 21.1, 1.1]]);
  assert.deepEqual(fp.shapes.filter(s => s.kind === "text").map(s => [s.text, r3(s.x), s.justify, !!s.mirrored]), [["AB", 0, undefined, true], ["ABCD", 5, "bottom-right", false]]);
  assert.throws(() => place(pidpPcbBytes, {name: "V", pads: [{kind: "via", x: 0, y: 0, diameter: .6, drill: .3, stackMode: "tmb", padStack: {}}], shapes: []}), /Make it a plain via/);

  // A drilled custom pad has its copper on every signal layer, by the source's own layer names.
  const custom = place(altered({"board6/data": fourLayers(stream("board6/data"))}), {name: "THC", shapes: [], pads: [{...pad, shape: "custom", poly: [[-1, -1], [1, -1], [0, 1]], w: 2, h: 2, drill: .5, layer: "Multi"}]});
  const regions = Buffer.from(WaffleAltiumIO.streams(custom.out.bytes).get("regions6/data")).toString("latin1");
  assert.deepEqual([...regions.matchAll(/V7_LAYER=(\w+)[^\0]*?WAFFLE\.CUSTOMPAD=/g)].map(m => m[1]), ["TOP", "MID1", "BOTTOM"]);
  assert.equal(custom.fp.pads[0].poly.length, 3);

  // The links from vias to their templates follow the vias.
  const vias = streamCount(pidpPcbBytes, "vias6"), link = i => framed("|PRIMITIVEINDEX=" + i + "|PRIMITIVEOBJECTID=Via|TEMPLATELINK.TEMPLATEID={" + i + "}\0");
  const linked = altered({"padvialibrarylinks/data": R.concatBytes(Array.from({length: vias}, (_, i) => link(i))), "padvialibrarylinks/header": R.u32Bytes(vias)});
  const edit = (bytes, change) => {
    const prj = readPcb("Edited.PcbDoc", bytes), doc = prj.documents[0];
    change(doc, prj);
    const copy = WaffleSourceCopy.prepare(doc, prj.library, bytes, {project: prj});
    return {copy, streams: WaffleAltiumIO.streams(copy.bytes), doc: readPcb(copy.name, copy.bytes).documents[0]};
  };
  const cut = edit(linked, doc => doc.items.splice(doc.items.findIndex(i => i.sourceRecord === "vias6/data#3"), 1));
  assert.equal(streamCount(cut.copy.bytes, "padvialibrarylinks"), vias - 1);
  const rows = [...Buffer.from(cut.streams.get("padvialibrarylinks/data")).toString("latin1").matchAll(/PRIMITIVEINDEX=(\d+)[^\0]*TEMPLATEID=\{(\d+)\}/g)].map(m => [+m[1], +m[2]]);
  assert.deepEqual(rows, Array.from({length: vias - 1}, (_, i) => [i, i < 3 ? i : i + 1]));

  // Newer files repeat a 3D body's outline as edges after its points. Moving the part moves both.
  const twice = data => {
    const out = [];
    for (let at = 0; at < data.length;) {
      const size = data.readUInt32LE(at + 1), body = data.subarray(at + 5, at + 5 + size), points = 22 + body.readUInt32LE(18), n = body.readUInt32LE(points);
      const edges = Buffer.alloc(4 + 37 * (n + 1));
      edges.writeUInt32LE(n);
      for (let k = 0; k <= n; k++) for (const axis of [0, 1]) edges.writeInt32LE(Math.round(body.readDoubleLE(points + 4 + 16 * (k % n) + 8 * axis)), 5 + 37 * k + 4 * axis);
      out.push(R.typedRecord(12, R.concatBytes([body, edges])));
      at += 5 + size;
    }
    return R.concatBytes(out);
  };
  const moved = edit(altered({"componentbodies6/data": twice(stream("componentbodies6/data"))}), doc => { doc.items.find(i => i.ref === "U1").x += 2.54; });
  const edgeOff = data => { let worst = 0; for (let at = 0; at < data.length;) { const size = data.readUInt32LE(at + 1), b = data.subarray(at + 5, at + 5 + size), p = 22 + b.readUInt32LE(18), n = b.readUInt32LE(p), e = p + 4 + 16 * n + 4;
    for (let k = 0; k < n; k++) worst = Math.max(worst, Math.abs(b.readDoubleLE(p + 4 + 16 * k) - b.readInt32LE(e + 37 * k + 1))); at += 5 + size; } return worst; };
  assert.ok(edgeOff(Buffer.from(moved.streams.get("componentbodies6/data"))) <= 1);

  // A dimension on a track refuses the removal of a track, which would move its index, and no other edit.
  const dimension = "|DIMENSIONKIND=1|REFERENCES_COUNT=1|REFERENCE0OBJECTID=4|REFERENCE0PRIM=2|\0";
  const measured = altered({"dimensions6/data": R.concatBytes([Buffer.from([1, 0]), framed(dimension)]), "dimensions6/header": R.u32Bytes(1)});
  const more = edit(measured, doc => { const {sourceRecord, ...via} = doc.items.find(i => i.kind === "via"); doc.items.push({...via, id: Waffle.id(), x: via.x + 1}); });
  assert.equal(streamCount(more.copy.bytes, "vias6"), vias + 1);
  assert.equal(streamCount(edit(measured, doc => doc.items.splice(doc.items.findIndex(i => i.kind === "via"), 1)).copy.bytes, "vias6"), vias - 1);
  assert.throws(() => edit(measured, doc => doc.items.splice(doc.items.findIndex(i => i.kind === "track"), 1)), /Undo the removal, or remove the object in Altium/);

  // A part with a cutout in its footprint turns over: the reader gives the mirrored outline the other way round.
  const hole = place(pidpPcbBytes, {name: "CUT", pads: [pad], shapes: [{kind: "path", layer: "Top", cutout: true, closed: true, width: 0, points: [[5, 0], [7, 0], [7, 1]]}]});
  const over = edit(hole.out.bytes, (doc, prj) => WaffleBoardEdit.flip(doc, prj, [doc.items.find(i => i.ref === "U901").id], {}));
  assert.equal(over.doc.items.find(i => i.ref === "U901").layer, "Bottom");

  // Every bottom footprint of an Altium file is turned over top to bottom, and ROTATION counts from there. A part turned
  // over here, or from a drawing turned over left to right, gets that number, and its pads stand where the board has them.
  const pins = (doc, library, ref) => { const i = doc.items.find(i => i.kind === "part" && i.ref === ref); return library.find(d => d.id === i.def).footprint.pads.map(p => [p.number, ...Waffle.world([p.x, p.y], i).map(r3)]); };
  const lettered = {name: "SIDES", pads: [pad, {...pad, number: "2", x: 3, y: 1}, {...pad, number: "3", x: 3, y: 2.5}],
    shapes: [{kind: "text", layer: "Mechanical 15", text: "M", x: 1, y: 2, size: 1, width: .1, angle: 30}, {kind: "text", layer: "Silk", text: "S", x: 1, y: 3, size: 1, width: .1}]};
  for (const angle of [0, 330, 217.5]) {
    let bytes = place(pidpPcbBytes, lettered, {angle}).out.bytes;
    for (const [side, want] of [["Bottom", 180 + angle], ["Top", -angle], ["Bottom", 180 + angle]]) {
      let there;
      const turned = edit(bytes, (doc, prj) => { WaffleBoardEdit.flip(doc, prj, [doc.items.find(i => i.ref === "U901").id], {}); there = pins(doc, prj.library, "U901"); });
      const again = readPcb("Edited.PcbDoc", turned.copy.bytes), part = again.documents[0].items.find(i => i.ref === "U901");
      assert.equal(part.layer, side);
      assert.deepEqual(pins(again.documents[0], again.library, "U901"), there, angle + " " + side);
      const off = ((-part.angle - want) % 360 + 540) % 360 - 180;
      assert.ok(Math.abs(off) < 1e-6, angle + " " + side + ": ROTATION is " + off + " off");
      bytes = turned.copy.bytes;
    }
  }
  const prj = readPcb("Added.PcbDoc", pidpPcbBytes), board = prj.documents[0];
  prj.library.push({id: "below", name: "SIDES", category: "PCB footprints", prefix: "U", value: "", footprint: Waffle.pcbMirror.footprint(lettered, 0), turnedOver: true});
  board.items.push({id: Waffle.id(), kind: "part", def: "below", ref: "U902", value: "", x: 40, y: -30, angle: 30, layer: "Bottom"});
  const below = readPcb("Edited.PcbDoc", WaffleSourceCopy.prepare(board, prj.library, pidpPcbBytes, {project: prj}).bytes);
  assert.deepEqual(pins(below.documents[0], below.library, "U902"), pins(board, prj.library, "U902"));
  assert.ok(Math.abs(((below.documents[0].items.find(i => i.ref === "U902").angle - 30) % 360 + 360) % 360 - 180) < 1e-6);
  console.log("PASS added footprints keep copper and lettering; via links and 3D body outlines follow an edit");

  // Text beyond ASCII. Altium ends such a component's record with the character codes of each of those fields and
  // UNICODE=EXISTS, beside a plain field with question marks.
  const codes = text => Array.from({length: text.length}, (_, k) => text.charCodeAt(k)).join(",");
  const components = bytes => { const data = Buffer.from(WaffleAltiumIO.streams(bytes).get("components6/data")), rows = [];
    for (let at = 0; at < data.length;) { const size = data.readUInt32LE(at); rows.push(data.subarray(at + 4, at + 4 + size).toString("latin1").replace(/\0$/, "")); at += 4 + size; } return rows; };
  const twins = "|UNICODE__FOOTPRINTDESCRIPTION=" + codes("贴片 ±5%") + "|UNICODE__PATTERN=" + codes("基板_Ω") + "|UNICODE=EXISTS";
  const parts = components(pidpPcbBytes), u1 = parts.findIndex(r => /\|SOURCEDESIGNATOR=U1(?:\||$)/.test(r)), plain = parts[u1].match(/\|PATTERN=([^|]*)/)[1];
  parts[u1] = parts[u1].replace("|PATTERN=" + plain, "|PATTERN=??_?") + twins;
  const wide = altered({"components6/data": R.concatBytes(parts.map(r => framed(r + "\0")))});
  const nameOf = (project, ref) => project.library.find(d => d.id === project.documents[0].items.find(i => i.ref === ref).def).footprint.name;
  const streams = bytes => new Map([...WaffleAltiumIO.streams(bytes)]);
  // A project imported before these fields were read has the plain name and no stamp, and stays as it is.
  const earlier = bytes => { const read = WafflePCB.read("Edited.PcbDoc", streams(bytes), null, {fullRecords: false}), project = Waffle.project("Edited", read.library); project.documents = read.documents; project.documents[0].sourceSha256 = WaffleSourceFile.sha256(bytes); return project; };
  for (const [open, name, stamp] of [[bytes => readPcb("Edited.PcbDoc", bytes), "基板_Ω", WafflePCB.recordVersion], [earlier, "??_?", undefined]]) {
    const project = open(wide), board = project.documents[0];
    assert.deepEqual([nameOf(project, "U1"), board.sourceRecordVersion], [name, stamp]);
    assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(board, project.library, wide, {project}).bytes), Buffer.from(wide), "an unedited copy is the source");
    board.items.find(i => i.ref === "U1").x += 2.54;
    const copy = WaffleSourceCopy.prepare(board, project.library, wide, {project});
    assert.ok(components(copy.bytes)[u1].endsWith(twins), "an edited part keeps its exact texts");
    assert.equal(nameOf(readPcb(copy.name, copy.bytes), "U1"), "基板_Ω");
  }
  assert.equal(readPcb("Plain.PcbDoc", pidpPcbBytes).documents[0].sourceRecordVersion, undefined, "a board without such text has no stamp");

  // The kind of a component (Altium's Type), of which a file states the later ones in fields of their own. A project from before it
  // was read copies as it did, and one that takes a kind away is not told that it is in the copy.
  {
    const kinds = {U1: ["|COMPONENTKIND=0|COMPONENTKINDVERSION2=5", "standardNoBom"], J1: ["|COMPONENTKIND=4", "netTieNoBom"], J2: ["|COMPONENTKIND=0", undefined]};
    const rows = components(pidpPcbBytes).map(r => r + (kinds[r.match(/\|SOURCEDESIGNATOR=([^|]*)/)[1]]?.[0] || ""));
    const bytes = altered({"components6/data": R.concatBytes(rows.map(r => framed(r + "\0")))}), project = readPcb("Edited.PcbDoc", bytes), board = project.documents[0];
    const kindOf = (doc, ref) => doc.items.find(i => i.ref === ref).componentKind, copied = () => Buffer.from(WaffleSourceCopy.prepare(board, project.library, bytes, {project}).bytes);
    assert.deepEqual(Object.keys(kinds).map(ref => kindOf(board, ref)), Object.values(kinds).map(k => k[1]));
    assert.deepEqual(copied(), Buffer.from(bytes));
    WafflePCBEdit.applyField(board, project, [board.items.find(i => i.ref === "U1").id], "componentKind", "standard", null, {includeLocked: true});
    assert.throws(copied, /componentKind|component type/i);
    for (const i of board.items) delete i.componentKind;
    assert.deepEqual(copied(), Buffer.from(bytes));
    for (const [kind, fields] of [["standardNoBom", "|COMPONENTKIND=0|COMPONENTKINDVERSION2=5|"], ["netTie", "|COMPONENTKIND=3|"], ["jumper", "|COMPONENTKIND=0|COMPONENTKINDVERSION3=6|"]]) {
      const {out} = place(pidpPcbBytes, {name: "F", pads: [pad], shapes: []}, {componentKind: kind});
      assert.ok(components(out.bytes).at(-1).includes(fields)); assert.equal(kindOf(readPcb("Added.PcbDoc", out.bytes).documents[0], "U901"), kind);
    }
  }

  // An added part is written the same way. Its name survives this import, an edited copy of that and the next import.
  const added = place(pidpPcbBytes, {name: "电容_Ω", pads: [pad], shapes: [{kind: "text", layer: "Silk", text: "Ω测", x: 0, y: 2, size: 1, width: .1}]}, {value: "贴片"});
  const last = components(added.out.bytes).at(-1);
  assert.match(last, /\|PATTERN=U\+7535U\+5BB9_U\+03A9\|FOOTPRINTDESCRIPTION=\?\?_\?\|.*\|SOURCECOMMENT=\?\?\|/);
  assert.ok(last.endsWith("|UNICODE__FOOTPRINTDESCRIPTION=" + codes("电容_Ω") + "|UNICODE__SOURCECOMMENT=" + codes("贴片") + "|UNICODE=EXISTS"), last);
  assert.equal(added.fp.name, "电容_Ω");
  const again = edit(added.out.bytes, doc => { doc.items.find(i => i.ref === "U901").x += 1; });
  assert.equal(nameOf(readPcb(again.copy.name, again.copy.bytes), "U901"), "电容_Ω");
  assert.ok(components(again.copy.bytes).at(-1).endsWith("|UNICODE=EXISTS"));
  console.log("PASS component texts beyond ASCII survive import, an edited copy and import again");

  // What a part was given and the copy does not hold is refused, also by an import that reads no exact texts itself.
  for (const value of ["測\0試", "a\0b"]) assert.throws(() => place(pidpPcbBytes, {name: "F", pads: [pad], shapes: []}, {value}), /did not reproduce/);
  assert.throws(() => place(pidpPcbBytes, {name: "Ω|1", pads: [pad], shapes: []}), /did not reproduce the texts of/);
  const noted = readPcb("Added.PcbDoc", pidpPcbBytes);
  noted.library.push({id: "tab", name: "TAB", prefix: "U", value: "", parameters: {Note: "one\ttwo"}, footprint: {name: "TAB", pads: [pad], shapes: []}});
  noted.documents[0].items.push({id: "u9", kind: "part", def: "tab", ref: "U901", value: "v", x: 40, y: -30, angle: 0, layer: "Top"});
  assert.ok(WaffleSourceCopy.prepare(noted.documents[0], noted.library, pidpPcbBytes, {project: noted}).diagnostics.some(n => /tabs and other control characters .* are written as spaces/.test(n)));

  // Net names beyond Windows-1252 read the same in their plain field: they stay two nets, by the exact names beside it.
  const records = (bytes, name) => { const data = Buffer.from(WaffleAltiumIO.streams(bytes).get(name)), rows = []; for (let at = 0; at < data.length;) { const size = data.readUInt32LE(at); rows.push(data.subarray(at + 4, at + 4 + size).toString("latin1").replace(/\0$/, "")); at += 4 + size; } return rows; };
  const nets = records(pidpPcbBytes, "nets6/data"), named = nets.map(r => r.match(/\|NAME=([^|]*)/)[1]), rename = change => altered({"nets6/data": R.concatBytes(nets.map((r, k) => framed(change(r, k) + "\0")))});
  const twoNets = rename((r, k) => k > 1 ? r : r.replace(/\|NAME=[^|]*/, "|NAME=??") + "|UNICODE__NAME=" + codes(["电源", "接地"][k]) + "|UNICODE=EXISTS");
  const uses = (doc, net) => doc.items.reduce((n, i) => n + (i.net === net) + Object.values(i.pinNets || {}).filter(v => v === net).length, 0), source = readPcb("Plain.PcbDoc", pidpPcbBytes).documents[0];
  const own = edit(twoNets, () => {});
  assert.deepEqual(Buffer.from(own.copy.bytes), Buffer.from(twoNets));
  assert.deepEqual(["电源", "接地"].map(n => uses(own.doc, n)), named.slice(0, 2).map(n => uses(source, n)));
  assert.equal(own.doc.sourceRecordVersion, WafflePCB.recordVersion);
  const track = doc => doc.items.find(i => i.kind === "track" && !i.arc && i.net !== "电源");
  // A net whose copper Altium draws in the net's colour keeps it. An import from before has no colour, and its copy is not refused for it.
  {
    const bytes = rename((r, k) => k > 1 ? r : r.replace(/\|COLOR=\d+/, ["", "|COLOR=65280"][k]).replace(/\|OVERRIDECOLORFORDRAW=\w+/, "|OVERRIDECOLORFORDRAW=" + ["TRUE", "FALSE"][k]));
    const black = {[named[0]]: "#000000"}, now = readPcb("Colours.PcbDoc", bytes), r = WafflePCB.read("Colours.PcbDoc", WaffleAltiumIO.streams(bytes), null, {detail: false}), old = Object.assign(Waffle.project("Colours", r.library), {documents: [{...r.documents[0], sourceSha256: now.documents[0].sourceSha256}]});
    assert.deepEqual([now.documents[0].netColors, now.documents[0].sourceDetailVersion, source.netColors, old.documents[0].netColors, old.documents[0].sourceDetailVersion], [black, 1, undefined, undefined, undefined]);
    for (const p of [Waffle.validate(now), Waffle.validate(old)]) assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(p.documents[0], p.library, bytes, {project: p}).bytes), Buffer.from(bytes));
    now.documents[0].netColors = {[named[0]]: "#00ff00"};
    assert.throws(() => WaffleSourceCopy.prepare(now.documents[0], now.library, bytes, {project: now}), /netColors field changed/);
  }
  const joined = edit(twoNets, doc => { track(doc).net = "电源"; });
  assert.equal(uses(joined.doc, "电源"), uses(own.doc, "电源") + 1);
  const old = earlier(twoNets);
  assert.equal(old.documents[0].sourceRecordVersion, undefined);
  assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(old.documents[0], old.library, twoNets, {project: old}).bytes), Buffer.from(twoNets), "an earlier project copies as before");
  // Two records of one name are two nets as well.
  const twins2 = readPcb("Twins.PcbDoc", rename((r, k) => k === 1 ? r.replace(/\|NAME=[^|]*/, "|NAME=" + named[0]) : r));
  assert.deepEqual([named[0], named[0] + " (2)"].map(n => uses(twins2.documents[0], n)), named.slice(0, 2).map(n => uses(source, n)));
  assert.ok(twins2.documents[0].notes.some(n => /numbered to keep them apart/.test(n)));
  // The number goes past the name that a further net really has, wherever that net stands: classes and rules mean that one.
  for (const [names, want] of [[["DUP", "DUP", "DUP (2)"], ["DUP", "DUP (3)", "DUP (2)"]], [["DUP (2)", "DUP", "DUP"], ["DUP (2)", "DUP", "DUP (3)"]]]) {
    const three = edit(rename((r, k) => k > 2 ? r : r.replace(/\|NAME=[^|]*/, "|NAME=" + names[k])), () => {});
    assert.deepEqual(want.map(n => uses(three.doc, n)), named.slice(0, 3).map(n => uses(source, n)), "a net keeps the name it has in the file");
    const text = "|RECORD=Board|VERSION=5.00\r\n" + names.map((n, k) => "|RECORD=Net|ID=" + k + "|NAME=" + n).join("\r\n") + "\r\n" +
      names.map((n, k) => "|RECORD=Track|LAYER=TOP|NET=" + k + "|X1=0mil|Y1=" + k * 100 + "mil|X2=" + (k + 1) * 100 + "mil|Y2=" + k * 100 + "mil|WIDTH=10mil").join("\r\n") + "\r\n";
    assert.deepEqual(readPcb("Text.PcbDoc", new TextEncoder().encode(text)).documents[0].items.filter(i => i.kind === "track").map(i => i.net), want);
  }
  // A net the copy adds is written as Altium writes one.
  const wired = place(pidpPcbBytes, {name: "F", pads: [pad, {...pad, number: "2", x: 3}], shapes: []}, {pinNets: {1: "新网", 2: "两网"}});
  assert.ok(records(wired.out.bytes, "nets6/data").at(-1).endsWith("|UNICODE__NAME=" + codes("两网") + "|UNICODE=EXISTS"));
  assert.deepEqual({...readPcb(wired.out.name, wired.out.bytes).documents[0].items.find(i => i.ref === "U901").pinNets}, {1: "新网", 2: "两网"});
  console.log("PASS net names beyond Windows-1252 stay apart, and an added part's texts are read back exactly");
}

// ============================================================================
// Binary source-copy: added footprintModel: true parts (non-colliding, colliding + dedup, and removal with colliding ID)
// ============================================================================
{
  for (const mod of ["zip", "sexpr", "altium-library-export"]) require(appFile(mod));
  const fpStepText = "ISO-10303-21;\nHEADER;\n/* fp-native-added */\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
  const fpRef = {mediaType: "model/step", sha256: "c".repeat(64), byteLength: fpStepText.length};
  const mkFpDef = (id, name, modelId, extraAsset = null) => ({
    id, name, category: "PCB footprints", prefix: "U", value: "FP_ADDED",
    footprint: {
      name,
      pads: [{kind: "pad", number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", angle: 0, layer: "Top"}],
      shapes: [],
      bodies3d: [{
        type: "step", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
        rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]],
        identifier: "FP_ADDED_BODY", modelId,
        at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 2.0, color: 0, opacity: 1
      }],
      bodyModels: [{id: modelId, file: "fp-native-added.step", model: fpRef, stepText: fpStepText, ...(extraAsset || {})}]
    }
  });
  const mkBody = (modelId, dz, footprintModel) => ({
    type: "step", layer: "Mechanical 13", side: "Top", ownerSide: "Top",
    rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]],
    identifier: "FP_ADDED_BODY", modelId, ...(footprintModel ? {footprintModel: true} : {}),
    at: [0, 0], angle: 0, rotation: [0, 0, 0], dz, minZ: dz, maxZ: dz + 2.0, color: 0, opacity: 1
  });

  // (1) Non-colliding modelId with footprintModel: true (as produced by standoff edit) passes equalBodies and embeds fp-native-added.step.
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const beforeModels = streamCount(pidpPcbBytes, "models");
    const nonCollidingId = "{11111111-2222-3333-4444-555555555555}";
    const def = mkFpDef(Waffle.id(), "FP_NONCOLLIDE", nonCollidingId);
    prj.library.push(def);
    doc.items.push({
      id: Waffle.id(), kind: "part", def: def.id, ref: "U998", value: "FP_ADDED",
      x: 5, y: 5, angle: 0, layer: "Top", pinNets: {},
      bodies3d: [mkBody(nonCollidingId, 0.75, true)]
    });
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    assert.equal(streamCount(out.bytes, "models"), beforeModels + 1, "non-colliding footprintModel embedded");
    const re = readPcb(out.name, out.bytes);
    const rU = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U998");
    assert.equal(rU.bodies3d.length, 1);
    assert.equal(rU.bodies3d[0].modelId, nonCollidingId);
    assert.ok(close(rU.bodies3d[0].dz, 0.75, 1e-4));
    const rAsset = re.documents[0].bodyModels.find(m => m.id === nonCollidingId);
    assert.equal(rAsset?.file, "fp-native-added.step");
    assert.equal(WaffleZip.stepText(rAsset), fpStepText);
  }

  // (2) Colliding modelId (matches existing board model in models/data) with footprintModel: true:
  //     mints a fresh non-colliding modelId, deduplicates across two added parts sharing the same fp asset,
  //     embeds fp-native-added.step, and preserves the existing board model untouched.
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const beforeModels = streamCount(pidpPcbBytes, "models");
    const existing = doc.bodyModels.find(m => m.zlib && m.file);
    assert.ok(existing, "fixture has an existing embedded STEP model");
    const def = mkFpDef(Waffle.id(), "FP_COLLIDE", existing.id);
    prj.library.push(def);
    doc.items.push(
      {
        id: Waffle.id(), kind: "part", def: def.id, ref: "U999A", value: "FP_ADDED",
        x: 5, y: 5, angle: 0, layer: "Top", pinNets: {},
        bodies3d: [mkBody(existing.id, 0.5, true)]
      },
      {
        id: Waffle.id(), kind: "part", def: def.id, ref: "U999B", value: "FP_ADDED",
        x: 15, y: 5, angle: 0, layer: "Top", pinNets: {},
        bodies3d: [mkBody(existing.id, 1.0, true)]
      }
    );
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    assert.equal(streamCount(out.bytes, "models"), beforeModels + 1, "two colliding footprintModel parts deduplicate to one new model stream");
    const re = readPcb(out.name, out.bytes);
    const rA = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U999A");
    const rB = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U999B");
    assert.notEqual(rA.bodies3d[0].modelId, existing.id, "colliding footprintModel received fresh non-colliding modelId");
    assert.equal(rB.bodies3d[0].modelId, rA.bodies3d[0].modelId, "shared footprint asset deduplicated to one modelId");
    const rOrig = re.documents[0].bodyModels.find(m => m.id === existing.id);
    assert.equal(rOrig?.file, existing.file, "existing board model preserved untouched");
    assert.equal(rOrig?.zlib, existing.zlib, "existing board model payload preserved untouched");
    const rNew = re.documents[0].bodyModels.find(m => m.id === rA.bodies3d[0].modelId);
    assert.equal(rNew?.file, "fp-native-added.step");
    assert.equal(WaffleZip.stepText(rNew), fpStepText);
  }

  // (3) Inherited fp.bodies3d (no standoff edit) with colliding modelId also mints fresh modelId and embeds fp payload.
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const beforeModels = streamCount(pidpPcbBytes, "models");
    const existing = doc.bodyModels.find(m => m.zlib && m.file);
    const def = mkFpDef(Waffle.id(), "FP_COLLIDE_INHERIT", existing.id);
    prj.library.push(def);
    doc.items.push({
      id: Waffle.id(), kind: "part", def: def.id, ref: "U999C", value: "FP_ADDED",
      x: 25, y: 5, angle: 0, layer: "Top", pinNets: {}
    });
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    assert.equal(streamCount(out.bytes, "models"), beforeModels + 1);
    const re = readPcb(out.name, out.bytes);
    const rC = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U999C");
    assert.notEqual(rC.bodies3d[0].modelId, existing.id);
    const rNew = re.documents[0].bodyModels.find(m => m.id === rC.bodies3d[0].modelId);
    assert.equal(rNew?.file, "fp-native-added.step");
    assert.equal(WaffleZip.stepText(rNew), fpStepText);
  }

  // (4) Removing the sole board owner of a colliding doc.bodyModels entry while adding a footprintModel: true part
  //     with that same modelId passes withoutRemoved() cleanly.
  {
    const prj = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes);
    const doc = prj.documents[0];
    const modelUseCount = new Map();
    for (const it of doc.items) for (const b of it.bodies3d || []) if (b.type === "step" && b.modelId) modelUseCount.set(b.modelId, (modelUseCount.get(b.modelId) || 0) + 1);
    const victim = doc.items.find(it => it.kind === "part" && it.bodies3d?.some(b => b.type === "step" && modelUseCount.get(b.modelId) === 1));
    assert.ok(victim, "fixture has a part uniquely owning a STEP model");
    const victimModelId = victim.bodies3d.find(b => b.type === "step" && modelUseCount.get(b.modelId) === 1).modelId;
    doc.items = doc.items.filter(it => it.id !== victim.id);
    const def = mkFpDef(Waffle.id(), "FP_COLLIDE_REM", victimModelId);
    prj.library.push(def);
    doc.items.push({
      id: Waffle.id(), kind: "part", def: def.id, ref: "U999D", value: "FP_ADDED",
      x: 5, y: 5, angle: 0, layer: "Top", pinNets: {},
      bodies3d: [mkBody(victimModelId, 0.25, true)]
    });
    const out = WaffleSourceCopy.prepare(doc, prj.library, pidpPcbBytes, {project: prj});
    const re = readPcb(out.name, out.bytes);
    const rD = re.documents[0].items.find(i => i.kind === "part" && i.ref === "U999D");
    assert.ok(rD && rD.bodies3d.length === 1);
    assert.notEqual(rD.bodies3d[0].modelId, victimModelId);
    assert.equal(re.documents[0].bodyModels.find(m => m.id === victimModelId), undefined, "removed part's old model dropped");
    const rNew = re.documents[0].bodyModels.find(m => m.id === rD.bodies3d[0].modelId);
    assert.equal(rNew?.file, "fp-native-added.step");
    assert.equal(WaffleZip.stepText(rNew), fpStepText);
  }
  console.log("PASS binary source-copy handles added footprintModel: true parts (non-colliding, colliding+dedup, inherited, and removal)");
}

// The file keeps its own schematic links, so a part that the project links to another schematic part is named.
{
  require(appFile("altium-ids")); // The ids that name the schematic parts.
  const project = readPcb("PiDP11IOExpander.PcbDoc", pidpPcbBytes), [board] = project.documents, part = board.items.find(i => i.altiumSourceId);
  const says = () => WaffleSourceCopy.prepare(board, project.library, pidpPcbBytes, {project}).diagnostics.join(" ");
  project.documents.push({...Waffle.sheet("schematic", "S"), items: [part.link, "au-9"].map(link => ({id: link, kind: "part", def: part.def, ref: "U", altiumSourceId: link, link, x: 0, y: 0, angle: 0}))});
  assert.doesNotMatch(says(), /other schematic parts/);
  part.link = "au-9";
  assert.ok(says().includes("links these parts to other schematic parts: " + part.ref + "."));
}

console.log("ALL W5 ALTIUM BINARY SOURCE-COPY EDIT TESTS PASSED.");
