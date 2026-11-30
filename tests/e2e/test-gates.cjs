"use strict";
// Focused self-test for the PR B E2E gating checks:
//   1. outputs.ipc2581 (AtriumIPC2581.build + check)
//   2. outputs.gerber-x2 (GerberCheck.check(..., {x2: true}))
//   3. bomCheck (row/total quantities, DNI rows, and MPNs)
//   4. tests/e2e/run.py worse() and summarise() regression bounds on known-failures.json
const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
require(path.join(ROOT, "tests/e2e/modules.cjs")).load(ROOT);
const P = require("./pipeline.cjs");

// 1. outputs.ipc2581
{
  const model = AtriumParts.example();
  const board = P.boardOf(model);
  const ok = P.ipc2581Check(model, board);
  assert.equal(ok.ok, true);
  assert.equal(ok.result.id, "outputs.ipc2581");
  assert.equal(ok.result.gating, true);
  assert.equal(ok.result.pass, true);
  assert.ok(ok.result.metric.bytes > 0);
  assert.equal(ok.result.metric.errors, 0);

  const empty = P.ipc2581Check(model, board, {}, {build: () => ({content: ""}), check: AtriumIPC2581.check});
  assert.equal(empty.ok, false);
  assert.equal(empty.result.pass, false);
  assert.equal(empty.result.gating, true);

  const corrupt = P.ipc2581Check(model, board, {}, {
    build: () => ({content: "<IPC-2581 revision=\"B\" xmlns=\"http://webstds.ipc.org/2581\"><Bogus/></IPC-2581>"}),
    check: AtriumIPC2581.check,
  });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.result.pass, false);
  assert.ok(corrupt.result.metric.errors > 0);
}

// 2. outputs.gerber-x2
{
  const model = AtriumParts.example();
  const board = P.boardOf(model);
  const fab = AtriumFabOutputs.build(model, board.id, {date: new Date("2025-01-01T12:00:00Z"), origin: "auto"});
  const ok = P.gerberX2Check(fab);
  assert.equal(ok.id, "outputs.gerber-x2");
  assert.equal(ok.gating, true);
  assert.equal(ok.pass, true);
  assert.ok(ok.metric.files > 0);
  assert.equal(ok.metric.errors, 0);

  // Stripping TF.* file attributes must fail {x2: true}.
  const stripped = {
    files: fab.files.map((f, i) => i === 0 && f.kind === "gerber"
      ? {...f, content: f.content.replace(/^%TF\.[^\n]*\n/gm, "")}
      : f),
  };
  const missingX2 = P.gerberX2Check(stripped);
  assert.equal(missingX2.pass, false);
  assert.ok(missingX2.metric.errors > 0);
  assert.ok(missingX2.detail.some(d => /missing TF\.FileFunction/.test(d)));

  // Bad TO.P attribute without pin must fail.
  const badTop = {
    files: fab.files.map(f => f.kind === "gerber" && /\.GTL$/i.test(f.name)
      ? {...f, content: f.content.replace("M02*", "%TO.P,J2,*%\nM02*")}
      : f),
  };
  const badTopRes = P.gerberX2Check(badTop);
  assert.equal(badTopRes.pass, false);
  assert.ok(badTopRes.detail.some(d => /TO\.P/.test(d)));

  assert.equal(P.gerberX2Check({files: []}).pass, false);
}

// 3. bomCheck (quantities, DNI, and MPN)
{
  const gen = {
    bom: {
      columns: [{key: "designator"}, {key: "quantity"}, {key: "mpn"}],
      rows: [["R1, R2", 2, "RC0402-10K"], ["C1", 1, "CC0402-100N"]],
    },
  };

  const pass = P.bomCheck(gen, [
    ["Designator", "Quantity", "Manufacturer Part Number", "DNP"],
    ["R1, R2", "2", "RC0402-10K", ""],
    ["C1", "1", "CC0402-100N", "No"],
    ["R99", "1", "DNI-PART", "Yes"],
  ]);
  assert.equal(pass.pass, true);
  assert.equal(pass.metric.reference, 3);
  assert.equal(pass.metric.generated, 3);
  assert.equal(pass.metric.referenceQty, 3);
  assert.equal(pass.metric.generatedQty, 3);
  assert.equal(pass.metric.qtyMismatch, 0);
  assert.equal(pass.metric.mpnMismatch, 0);

  // Row says Qty=3 for 2 refs.
  const badRowQty = P.bomCheck(gen, [
    ["Designator", "Quantity", "MPN"],
    ["R1, R2", "3", "RC0402-10K"],
    ["C1", "1", "CC0402-100N"],
  ]);
  assert.equal(badRowQty.pass, false);
  assert.ok(badRowQty.metric.qtyMismatch > 0);
  assert.equal(badRowQty.metric.referenceQty, 4);

  // Row says Qty=2 for 1 ref (wrong qty vs generated BOM).
  const badRefQty = P.bomCheck(gen, [
    ["Designator", "Quantity"],
    ["R1", "2"],
    ["R2", "1"],
    ["C1", "1"],
  ]);
  assert.equal(badRefQty.pass, false);
  assert.ok(badRefQty.metric.qtyMismatch > 0);

  // MPN mismatch.
  const badMpn = P.bomCheck(gen, [
    ["Designator", "Quantity", "Manufacturer Part Number"],
    ["R1, R2", "2", "WRONG-MPN"],
    ["C1", "1", "CC0402-100N"],
  ]);
  assert.equal(badMpn.pass, false);
  assert.equal(badMpn.metric.mpnMismatch, 2);
  assert.equal(badMpn.metric.wrong, 2);

  // Negative / non-numeric shipped Qty must fail rather than falling back to refs.length.
  const negQty = P.bomCheck(gen, [
    ["Designator", "Quantity"],
    ["R1", "-1"],
    ["R2", "1"],
    ["C1", "1"],
  ]);
  assert.equal(negQty.pass, false);
  assert.ok(negQty.metric.qtyMismatch > 0);

  // Missing generated mpn or quantity columns must fail rather than silently skipping checks.
  const genNoMpn = {
    bom: {
      columns: [{key: "designator"}, {key: "quantity"}],
      rows: [["R1, R2", 2], ["C1", 1]],
    },
  };
  const missingMpnCol = P.bomCheck(genNoMpn, [
    ["Designator", "Quantity", "Manufacturer Part Number"],
    ["R1, R2", "2", "RC0402-10K"],
    ["C1", "1", "CC0402-100N"],
  ]);
  assert.equal(missingMpnCol.pass, false);
  assert.ok(missingMpnCol.metric.mpnMismatch > 0);

  const genNoQty = {
    bom: {
      columns: [{key: "designator"}, {key: "mpn"}],
      rows: [["R1, R2", "RC0402-10K"], ["C1", "CC0402-100N"]],
    },
  };
  const missingQtyCol = P.bomCheck(genNoQty, [
    ["Designator", "Quantity"],
    ["R1, R2", "2"],
    ["C1", "1"],
  ]);
  assert.equal(missingQtyCol.pass, false);
  assert.ok(missingQtyCol.metric.qtyMismatch > 0);
}

// 4. run.py worse() and summarise() enforcement against known-failures.json
{
  const known = JSON.parse(fs.readFileSync(path.join(__dirname, "known-failures.json"), "utf8")).failures;
  assert.ok(known.length >= 16);
  for (const entry of known) {
    assert.ok(entry.limit && typeof entry.limit === "object", `${entry.project} ${entry.check} missing limit`);
  }

  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "tests/e2e"))})
import run

known = json.loads(open(${JSON.stringify(path.join(__dirname, "known-failures.json"))}).read())["failures"]

# Within tolerance (exact limit and within +0.05 Mm2 slack)
assert run.worse({"xorMm2": 52.442, "missingMm2": 0.003, "addedMm2": 52.439}, {"xorMm2": 52.442, "missingMm2": 0.003, "addedMm2": 52.439}) == []
assert run.worse({"xorMm2": 52.480, "missingMm2": 0.003, "addedMm2": 52.439}, {"xorMm2": 52.442, "missingMm2": 0.003, "addedMm2": 52.439}) == []

# Exceeds Mm2 slack (> +0.05)
assert run.worse({"xorMm2": 52.50, "missingMm2": 0.003, "addedMm2": 52.439}, {"xorMm2": 52.442, "missingMm2": 0.003, "addedMm2": 52.439})

# Exceeds integer counts
assert run.worse({"missing": 0, "extra": 5, "wrongSize": 0}, {"missing": 0, "extra": 4, "wrongSize": 0})
assert run.worse({"files": 8, "errors": 2}, {"errors": 1})

# Nested dict limit, empty limit with nested dict metric, dotted 0.05 slack, and unexpected error/reason
assert run.worse({"xorMm2": {"GTL": 2.0}}, {"xorMm2": {"GTL": 1.5}})
assert run.worse({"xorMm2": {"GTL": 2.0}}, {})
assert run.worse({"xorMm2": {"GTL": 1.04}}, {"xorMm2.GTL": 1.0}) == []
assert run.worse({"xorMm2": {"GTL": 1.07}}, {"xorMm2.GTL": 1.0})
assert run.worse({"error": "crash"}, {"errors": 1})
assert run.worse({"xorMm2": None, "missingMm2": None, "addedMm2": None, "reason": "layer absent from export"}, {"xorMm2": 52.442, "missingMm2": 0.003, "addedMm2": 52.439})

# summarise() turns known -> FAIL (exit status 1) on regression or missing layer, 0 within limit
proj = {"id": "cm4-5-shim"}
ok_rep = {"id": "cm4-5-shim", "seconds": 0.1, "results": [
    {"id": "drill", "pass": False, "gating": True, "metric": {"referenceHits": 222, "missing": 0, "extra": 4, "wrongSize": 0}, "detail": []}
]}
bad_rep = {"id": "cm4-5-shim", "seconds": 0.1, "results": [
    {"id": "drill", "pass": False, "gating": True, "metric": {"referenceHits": 222, "missing": 0, "extra": 5, "wrongSize": 0}, "detail": []}
]}
absent_rep = {"id": "cm4-5-shim", "seconds": 0.1, "results": [
    {"id": "plot.G1", "pass": False, "gating": True, "metric": {"xorMm2": None, "missingMm2": None, "addedMm2": None, "reason": "layer absent from export"}, "detail": []}
]}
assert run.summarise(ok_rep, known, proj) == 0
assert run.summarise(bad_rep, known, proj) == 1
assert run.summarise(absent_rep, known, proj) == 1
`;
  execFileSync("python3", ["-B", "-c", pyScript], {encoding: "utf8"});
}

console.log("test-gates: ok");
