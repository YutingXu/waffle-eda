"use strict";
// Focused self-test for the PR B E2E gating checks:
//   1. outputs.ipc2581 (WaffleIPC2581.build + check)
//   2. outputs.gerber-x2 (GerberCheck.check(..., {x2: true}))
//   3. bomCheck (row/total quantities, DNI rows, and MPNs)
//   4. tests/e2e/run.py worse() and summarise() regression bounds on known-failures.json, stale
//      entries (reported, failing only with --strict), tighten-only --update-limits (tighten_limits) and the mutation coverage guard
//   5. census.cjs --tier full on a cached corpus SchDoc
//   6. the foreign round trip (foreign.*) and its export mutations on a synthetic KiCad project
//   7. one published Gerber set per project (publishedSet)
// Run by node tests/run.cjs and by scripts/ci-local.sh equiv.
const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
require(path.join(ROOT, "tests/e2e/modules.cjs")).load(ROOT);
const P = require("./pipeline.cjs");

// 1. outputs.ipc2581
{
  const model = WaffleParts.example();
  const board = P.boardOf(model);
  const ok = P.ipc2581Check(model, board);
  assert.equal(ok.ok, true);
  assert.equal(ok.result.id, "outputs.ipc2581");
  assert.equal(ok.result.gating, true);
  assert.equal(ok.result.pass, true);
  assert.ok(ok.result.metric.bytes > 0);
  assert.equal(ok.result.metric.errors, 0);

  const empty = P.ipc2581Check(model, board, {}, {build: () => ({content: ""}), check: WaffleIPC2581.check});
  assert.equal(empty.ok, false);
  assert.equal(empty.result.pass, false);
  assert.equal(empty.result.gating, true);

  const corrupt = P.ipc2581Check(model, board, {}, {
    build: () => ({content: "<IPC-2581 revision=\"B\" xmlns=\"http://webstds.ipc.org/2581\"><Bogus/></IPC-2581>"}),
    check: WaffleIPC2581.check,
  });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.result.pass, false);
  assert.ok(corrupt.result.metric.errors > 0);
}

// 2. outputs.gerber-x2
{
  const model = WaffleParts.example();
  const board = P.boardOf(model);
  const fab = WaffleFabOutputs.build(model, board.id, {date: new Date("2025-01-01T12:00:00Z"), origin: "auto"});
  const ok = P.gerberX2Check(fab);
  assert.equal(ok.id, "outputs.gerber-x2");
  assert.equal(ok.gating, true);
  assert.equal(ok.pass, true);
  assert.ok(ok.metric.files > 0);
  assert.equal(ok.metric.errors, 0);
  assert.deepEqual(ok.metric.errorKinds, []);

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
  assert.ok(missingX2.metric.errorKinds.includes("missing TF.FileFunction"));

  // Bad TO.P attribute without pin must fail.
  const badTop = {
    files: fab.files.map(f => f.kind === "gerber" && /\.GTL$/i.test(f.name)
      ? {...f, content: f.content.replace("M02*", "%TO.P,J2,*%\nM02*")}
      : f),
  };
  const badTopRes = P.gerberX2Check(badTop);
  assert.equal(badTopRes.pass, false);
  assert.ok(badTopRes.detail.some(d => /TO\.P/.test(d)));
  assert.deepEqual(badTopRes.metric.errorKinds, ["TO.P without a designator and pin"]);

  assert.equal(P.gerberX2Check({files: []}).pass, false);
}

// 2b. pnp magnitude and the mutation gate (issue 220): the wrong-count stays 1 while one part's
// offset grows from 4 mm to 40 mm, so only maxOffsetMm shows it; a new error kind is worse too.
{
  const table = parts => "Designator,Center-X(mm),Center-Y(mm),Rotation,Layer\n" + parts.map(p => p.join(",")).join("\n") + "\n";
  const ref = [["R1", 0, 0, 0, "TopLayer"], ["R2", 10, 0, 90, "TopLayer"], ["R3", 0, 10, 0, "TopLayer"], ["U1", 10, 10, 0, "TopLayer"]];
  const pnp = (dx, rot = 0) => P.pnpCheck({fab: {files: [{kind: "pnp", content: table(ref.map(p => p[0] === "U1" ? [p[0], p[1] + dx, p[2], rot, p[4]] : p))}]}}, table(ref));
  const near = pnp(4), far = pnp(40), turned = pnp(0, 45);
  assert.equal(near.metric.wrong, 1); assert.equal(far.metric.wrong, 1);
  assert.equal(near.metric.maxOffsetMm, 4); assert.equal(far.metric.maxOffsetMm, 40);
  assert.equal(turned.metric.maxRotDeg, 45); assert.equal(turned.metric.maxOffsetMm, 0);
  const report = result => ({results: [{...result, gating: true}]});
  assert.deepEqual(P.newlyRed(report(near), report(far)), ["pnp"]);
  assert.deepEqual(P.newlyRed(report(far), report(near)), []);
  const x2 = kinds => report({id: "outputs.gerber-x2", pass: false, metric: {files: 1, errors: 1, errorKinds: kinds}});
  assert.deepEqual(P.newlyRed(x2(["bad AD"]), x2(["bad MO"])), ["outputs.gerber-x2"]);
  assert.deepEqual(P.newlyRed(x2(["bad AD", "bad MO"]), x2(["bad MO"])), []);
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

  // Header spellings from other tools and templates: each alias is read, so a wrong value fails.
  for (const qtyHeader of ["Qty.", "QTY", "Quantity", "quantity ", "Qnty", "Count"]) {
    const r = P.bomCheck(gen, [["Designator", qtyHeader], ["R1, R2", "3"], ["C1", "1"]]);
    assert.equal(r.pass, false, qtyHeader);
    assert.ok(r.metric.qtyMismatch > 0, qtyHeader);
    assert.equal(r.metric.note, undefined, qtyHeader);
  }
  for (const mpnHeader of ["MPN", "mpn", "Manufacturer Part Number 1", "Manufacturer_Part_Number", "MANUFACTURER PART NUMBER",
    "Manufacturer Part No.", "Mfr. Part #", "Mfr Part Number", "MFG Part No", "Manufacturer PN"]) {
    const r = P.bomCheck(gen, [["Designator", mpnHeader], ["R1, R2", "WRONG"], ["C1", "CC0402-100N"]]);
    assert.equal(r.pass, false, mpnHeader);
    assert.equal(r.metric.mpnMismatch, 2, mpnHeader);
  }
  assert.equal(P.bomHeader("Manufacturer_Part_Number  2"), "manufacturer part number");
  // "Part Number" alone may be a supplier code; it is not read as the MPN.
  assert.equal(P.bomCheck(gen, [["Designator", "Part Number"], ["R1, R2", "WRONG"], ["C1", "X"]]).metric.mpnMismatch, 0);
  // Neither a quantity nor an MPN column: only designators compare, and the result says so.
  const refsOnly = P.bomCheck(gen, [["Designator", "Comment"], ["R1, R2", "10k"], ["C1", "100n"]]);
  assert.equal(refsOnly.pass, true);
  assert.match(refsOnly.metric.note, /no quantity or MPN column/);
  assert.ok(refsOnly.detail.some(d => /no quantity or MPN column.*"Comment"/.test(d)));
}

// 4. run.py worse() and summarise() enforcement against known-failures.json
{
  const known = JSON.parse(fs.readFileSync(path.join(__dirname, "known-failures.json"), "utf8")).failures;
  assert.ok(known.length >= 15);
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
# (its own entries, so the cases hold whatever the list says today)
known = [{"project": "cm4-5-shim", "check": "drill", "bug": "T4", "limit": {"extra": 4}},
         {"project": "cm4-5-shim", "check": "plot.G1", "bug": "T5", "limit": {"xorMm2": 52.442, "missingMm2": 0.003, "addedMm2": 52.439}}]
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

# STALE: a listed check that now passes, or measures below its limit, is reported; only --strict
# fails the run for it
import contextlib, copy, io
def said(*args):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        status = run.summarise(*args)
    return status, out.getvalue()
fixed_rep = {"id": "cm4-5-shim", "seconds": 0.1, "results": [
    {"id": "drill", "pass": True, "gating": True, "metric": {"referenceHits": 222, "missing": 0, "extra": 0, "wrongSize": 0}, "detail": []}
]}
status, text = said(fixed_rep, known, proj)
assert status == 0 and "stale known failure: now passes, remove the entry" in text, text
assert said(fixed_rep, known, proj, True)[0] == 1
# ... but not for a wildcard entry, which other projects may still need
assert run.summarise(fixed_rep, [{"project": "*", "check": "drill", "bug": "b", "limit": {"extra": 4}}], proj, True) == 0
better_rep = {"id": "cm4-5-shim", "seconds": 0.1, "results": [
    {"id": "drill", "pass": False, "gating": True, "metric": {"referenceHits": 222, "missing": 0, "extra": 3, "wrongSize": 0}, "detail": []}
]}
status, text = said(better_rep, known, proj)
assert status == 0 and "stale limit: extra 4 -> 3" in text, text
assert said(better_rep, known, proj, True)[0] == 1
assert said(ok_rep, known, proj, True)[0] == 0
# A file of a per-file limit that is now byte-identical leaves the metric's map: better, not missing.
file_known = [{"project": "p", "check": "foreign.fixed-point", "bug": "b", "limit": {"changed": 2, "changedLines": {"a.PrjPcb": 24, "a.PcbDoc": 23}}}]
one_file = {"id": "p", "seconds": 0, "results": [{"id": "foreign.fixed-point", "pass": False, "gating": True,
    "metric": {"files": 3, "byteIdentical": 2, "changed": 1, "changedLines": {"a.PrjPcb": 2}}, "detail": []}]}
assert run.worse(one_file["results"][0]["metric"], file_known[0]["limit"]) == []
status, text = said(one_file, file_known, {"id": "p"})
assert status == 0 and "missing/null" not in text and "stale limit: changed 2 -> 1; changedLines.a.PrjPcb 24 -> 2; changedLines.a.PcbDoc 23 -> 0" in text, text
assert said(one_file, file_known, {"id": "p"}, True)[0] == 1
lim = copy.deepcopy(file_known)
assert run.tighten_limits(one_file, lim, "p")[1] == [] and lim[0]["limit"] == {"changed": 1, "changedLines": {"a.PrjPcb": 2}}, lim

# --update-limits only tightens (tighten_limits), per metric and nested, never raising a bound
import copy
def rep(check, metric, ok=False):
    return {"id": "p", "seconds": 0, "results": [{"id": check, "pass": ok, "gating": True, "metric": metric, "detail": []}]}
entries = [
    {"project": "p", "check": "drill", "bug": "b", "limit": {"missing": 0, "extra": 4, "wrongSize": 0}},
    {"project": "p", "check": "plot.GTL", "bug": "b", "limit": {"xorMm2": 2.5, "missingMm2": 1.4, "addedMm2": 1.1}},
    {"project": "p", "check": "nested", "bug": "b", "limit": {"xorMm2": {"GTL": 1.5, "GBL": 1.0}, "xorMm2.GTO": 2.0}},
    {"project": "p", "check": "new", "bug": "b"},
    {"project": "*", "check": "wild", "bug": "b", "limit": {"errors": 9}},
]
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("drill", {"missing": 0, "extra": 2, "wrongSize": 0}), k, "p")
assert k[0]["limit"] == {"missing": 0, "extra": 2, "wrongSize": 0} and f == [] and t == ["drill: extra 4 -> 2"], (t, f)
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("drill", {"missing": 1, "extra": 2, "wrongSize": 0}), k, "p")
assert k[0]["limit"] == {"missing": 0, "extra": 2, "wrongSize": 0}, k[0]  # extra tightens, missing is not raised
assert f == ["drill: missing 1 > 0"] and t == ["drill: extra 4 -> 2"], (t, f)
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("plot.GTL", {"xorMm2": 2.53, "missingMm2": 1.20004, "addedMm2": 1.33}), k, "p")
assert k[1]["limit"] == {"xorMm2": 2.5, "missingMm2": 1.2, "addedMm2": 1.1}, k[1]  # 2.53 is within the 0.05 slack: unchanged
assert f == ["plot.GTL: addedMm2 1.33 > 1.1"] and t == ["plot.GTL: missingMm2 1.4 -> 1.2"], (t, f)
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("nested", {"xorMm2": {"GTL": 1.0, "GBL": 1.2, "GTO": 0.5}}), k, "p")
assert k[2]["limit"] == {"xorMm2": {"GTL": 1.0, "GBL": 1.0}, "xorMm2.GTO": 0.5}, k[2]
assert f == ["nested: xorMm2.GBL 1.2 > 1.0"], f
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("plot.GTL", {"xorMm2": None, "missingMm2": None, "addedMm2": None, "reason": "layer absent"}), k, "p")
assert k[1] == entries[1] and len(f) == 3 and t == [], (t, f)
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("new", {"errors": 3}), k, "p")
assert k[3]["limit"] == {"errors": 3} and f == [], (t, f)
# Magnitude and kind bounds (issue 220): a count cannot hide a part that moved further or a
# defect swapped for another. maxOffsetMm/maxRotDeg are plain numbers (no slack); errorKinds may
# only shrink. --update-limits records them with a first limit and tightens them after.
pnp = {"wrong": 10, "maxOffsetMm": 0.632, "maxRotDeg": 0, "missing": 0, "extra": 0}
assert run.extract_limit({**pnp, "reference": 10, "frameOffsetMm": [0.1, 0]}) == pnp
assert run.worse(pnp, pnp) == []
assert run.worse({**pnp, "maxOffsetMm": 40.0}, pnp) == ["maxOffsetMm 40.0 > 0.632"]  # same count, the part moved further
assert run.worse({**pnp, "maxRotDeg": 90}, pnp) == ["maxRotDeg 90 > 0"]
assert run.worse(pnp, {"wrong": 10, "missing": 0, "extra": 0}) == ["maxOffsetMm 0.632 > 0"]  # an unrecorded bound is 0
for e in known:
    if e["check"] == "pnp":
        assert "maxOffsetMm" in e["limit"] and "maxRotDeg" in e["limit"], e
x2 = {"files": 8, "errors": 2, "errorKinds": ["bad AD", "bad MO"]}
assert run.extract_limit(x2) == {"errors": 2, "errorKinds": ["bad AD", "bad MO"]}
assert run.worse({"files": 8, "errors": 2, "errorKinds": ["bad MO", "bad AD"]}, run.extract_limit(x2)) == []
assert run.worse({"files": 8, "errors": 2, "errorKinds": ["bad AD", "bad FS"]}, run.extract_limit(x2)) == ["errorKinds new ['bad FS']"]  # swapped at the same count
assert run.worse({"files": 8, "errors": 1, "errorKinds": ["bad MO"]}, run.extract_limit(x2)) == []
assert run.worse({"files": 8, "errors": 1, "errorKinds": ["bad MO"]}, {"errors": 2}) == ["errorKinds new ['bad MO']"]  # an unrecorded list is empty
assert "errorKinds missing/null (limit ['bad MO'])" in run.worse({"error": "crash"}, {"errors": 2, "errorKinds": ["bad MO"]})
k = copy.deepcopy(entries)
k[0]["limit"] = {"wrong": 10, "maxOffsetMm": 4.1, "maxRotDeg": 0}
t, f = run.tighten_limits(rep("drill", {"wrong": 10, "maxOffsetMm": 0.632, "maxRotDeg": 0}), k, "p")
assert k[0]["limit"] == {"wrong": 10, "maxOffsetMm": 0.632, "maxRotDeg": 0} and t == ["drill: maxOffsetMm 4.1 -> 0.632"] and f == [], (t, f)
t, f = run.tighten_limits(rep("drill", {"wrong": 10, "maxOffsetMm": 40.0, "maxRotDeg": 0}), k, "p")
assert k[0]["limit"]["maxOffsetMm"] == 0.632 and f == ["drill: maxOffsetMm 40.0 > 0.632"], (t, f)
k[0]["limit"] = {"errors": 2, "errorKinds": ["bad AD", "bad MO"]}
t, f = run.tighten_limits(rep("drill", {"errors": 2, "errorKinds": ["bad MO", "bad FS"]}), k, "p")
assert k[0]["limit"] == {"errors": 2, "errorKinds": ["bad MO"]}, k[0]  # drops the kind that went, never adds the new one
assert t == ["drill: errorKinds ['bad AD', 'bad MO'] -> ['bad MO']"] and f == ["drill: errorKinds new ['bad FS']"], (t, f)
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("drill", {"missing": 0, "extra": 4, "wrongSize": 0, "maxOffsetMm": 0.632, "errorKinds": ["bad MO"]}), k, "p")
assert k[0] == entries[0] and t == [] and f == ["drill: maxOffsetMm 0.632 > 0 (not in the limit: add it by hand to accept)",
                                                "drill: errorKinds new ['bad MO'] (not in the limit: add it by hand to accept)"], (t, f)
k = copy.deepcopy(entries)
t, f = run.tighten_limits(rep("new", {"errors": 1, "errorKinds": ["bad MO"]}), k, "p")
assert k[3]["limit"] == {"errors": 1, "errorKinds": ["bad MO"]} and f == [], (t, f)
clean, moved = rep("pnp", pnp), rep("pnp", {**pnp, "maxOffsetMm": 40.0})
assert run.newly_red(clean, moved) == ["pnp"] and run.newly_red(moved, clean) == []
assert run.newly_red(rep("x2", x2), rep("x2", {**x2, "errorKinds": ["bad FS"]})) == ["x2"]
assert run.newly_red(rep("x2", x2), rep("x2", {**x2, "errorKinds": ["bad MO"]})) == []
# Map metrics (foreign.reimport-model per class, foreign.fixed-point per file): any entry may grow,
# and an entry the limit does not name is bounded at 0.
by_class = {"changed": {"copper": 1, "text": 0}, "maxDeviation": {"copper": 0.0002}}
assert run.newly_red(rep("m", by_class), rep("m", {**by_class, "changed": {"copper": 1, "text": 2}})) == ["m"]
assert run.newly_red(rep("m", by_class), rep("m", {**by_class, "maxDeviation": {"copper": 0.3}})) == ["m"]
assert run.newly_red(rep("m", by_class), rep("m", {**by_class, "changed": {"copper": 0, "text": 0}})) == []
assert run.extract_limit(by_class) == by_class
assert run.worse({"changed": {"copper": 1, "text": 1}}, {"changed": {"copper": 1}}) == ["changed.text 1 > 0"]
assert run.worse({"changedLines": {"a.PcbDoc": 24}}, {"changedLines": {"a.PcbDoc": 23}}) == ["changedLines.a.PcbDoc 24 > 23"]
k = copy.deepcopy(entries)
assert run.tighten_limits(rep("wild", {"errors": 1}), k, "p") == ([], []) and k == entries  # wildcard entries are left alone
assert run.tighten_limits(rep("drill", {"missing": 0, "extra": 0, "wrongSize": 0}, ok=True), k, "p") == ([], []) and k == entries

# The zero-applied mutation guard: the whole corpus fails a mutation that applied nowhere; a subset
# (--tier fast, --only) only needs one mutation to have applied.
assert run.mutation_coverage({"a": 2, "b": 0}, subset=False) == 1
assert run.mutation_coverage({"a": 2, "b": 1}, subset=False) == 0
assert run.mutation_coverage({"a": 2, "b": 0}, subset=True) == 0
assert run.mutation_coverage({"a": 0, "b": 0}, subset=True) == 1
`;
  execFileSync(process.env.WAFFLE_PYTHON || "python3", ["-B", "-c", pyScript], {encoding: "utf8"});
}

// 5. census.cjs --tier full selects and runs cached corpus SchDocs
{
  const {cachedCorpusFixtures} = require("./census.cjs");
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-census-full-"));
  const jsonOut = path.join(tmpCache, "report.json");
  try {
    const schFixtures = cachedCorpusFixtures("altium-sch", {tier: "full", cacheDir: tmpCache});
    const pidp = schFixtures.find(f => f.id === "pidp11-io-expander");
    assert.ok(pidp && pidp.absFiles.length === 1 && /PiDP11IOExpander\.SchDoc$/i.test(pidp.absFiles[0]));
    fs.mkdirSync(path.dirname(pidp.absFiles[0]), {recursive: true});
    fs.copyFileSync(path.join(ROOT, "tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.SchDoc"), pidp.absFiles[0]);
    const stdout = execFileSync(process.execPath, [
      path.join(__dirname, "census.cjs"),
      "--tier", "full",
      "--cache", tmpCache,
      "--json", jsonOut,
      "--only", "altium-sch",
    ], {encoding: "utf8"});
    assert.match(stdout, /ok\s+altium-sch pidp11-io-expander\b/);
    assert.match(stdout, /SKIP\s+altium-sch snes-tap\b/);
    const reports = JSON.parse(fs.readFileSync(jsonOut, "utf8"));
    const ran = reports.find(r => r.format === "altium-sch" && r.id === "pidp11-io-expander");
    assert.ok(ran && ran.results.every(r => !r.gating || r.pass), "cached corpus pidp11-io-expander SchDoc passes full-tier census");
  } finally {
    fs.rmSync(tmpCache, {recursive: true, force: true});
  }
}

// 6. The foreign round trip (pipeline.cjs foreign.*) on a synthetic project: the built-in example
// written as KiCad is the source. Every check runs, and each export mutation turns its check red.
{
  const utf8 = text => new TextEncoder().encode(text);
  const example = WaffleParts.example();
  const same = P.foreignModelCheck(example, JSON.parse(JSON.stringify(example)));
  assert.equal(same.pass, true, same.detail.join("; "));
  assert.ok(Object.values(same.metric.compared).every(n => typeof n === "number") && same.metric.compared.copper > 0 && same.metric.compared.schematic > 0);
  // A drift below the model checks' tolerance is still a change, with its size.
  const drifted = JSON.parse(JSON.stringify(example)), track = P.boardOf(drifted).items.find(i => i.kind === "track");
  track.points[0] = [track.points[0][0] + 0.001, track.points[0][1]];
  const drift = P.foreignModelCheck(example, drifted);
  assert.equal(drift.pass, false);
  assert.equal(drift.metric.changed.copper, 1);
  assert.ok(Math.abs(drift.metric.maxDeviation.copper - 0.001) < 1e-9, JSON.stringify(drift.metric.maxDeviation));
  // Copper and pads the copper rows leave out are compared too: a pad on a silk layer (Altium
  // overlay pads) and a pour piece with its own net (an Altium polygon's track).
  const extra = JSON.parse(JSON.stringify(example)), net = P.boardOf(extra).items.find(i => i.kind === "track" && i.net).net;
  P.boardOf(extra).items.push({kind:"pad", id:"silk-pad", x:5, y:5, shape:"round", w:1, h:1, drill:0, layer:"Silk"},
    {kind:"track", id:"pour-piece", layer:"Top", points:[[1, 1], [2, 1]], width:0.2, net, sourcePour:"pour"});
  assert.equal(P.foreignModelCheck(extra, JSON.parse(JSON.stringify(extra))).pass, true);
  const moved = JSON.parse(JSON.stringify(extra));
  P.boardOf(moved).items.find(i => i.id === "silk-pad").x += 0.5;
  P.boardOf(moved).items.find(i => i.id === "pour-piece").net = "OTHER";
  const both = P.foreignModelCheck(extra, moved);
  assert.deepEqual([both.metric.changed.graphics, both.metric.changed.copper], [2, 1], both.detail.join("; "));
  // Two tracks within the matcher's tolerance of each other (a 1 um track beside a 2 um one) read back in
  // another order pair with their own copies, and a part's channel (a path of fresh ids) is an id.
  const close = JSON.parse(JSON.stringify(example)), part = P.boardOf(close).items.find(i => i.kind === "part");
  part.channel = "sheet-a/symbol-a";
  P.boardOf(close).items.push({kind:"track", id:"short-a", layer:"Top", points:[[139, 96.212132], [138.99881, 96.213321]], width:0.127, net},
    {kind:"track", id:"short-b", layer:"Top", points:[[138.999999, 96.212133], [139, 96.212132]], width:0.127, net});
  const reordered = JSON.parse(JSON.stringify(close)), items = P.boardOf(reordered).items;
  items.splice(items.findIndex(i => i.id === "short-a"), 2, ...items.filter(i => i.id.startsWith("short-")).reverse());
  items.find(i => i.id === part.id).channel = "sheet-b/symbol-b";
  const unchanged = P.foreignModelCheck(close, reordered);
  assert.equal(unchanged.pass, true, unchanged.detail.join("; "));
  const files = text => [{name:"a.txt", bytes:utf8(text)}];
  assert.deepEqual(P.compareFiles(files("x 1\ny 2\n"), files("x 1\ny 2\n")).metric, {files:1, byteIdentical:1, changed:0, changedLines:{}});
  assert.deepEqual(P.compareFiles(files("x 1\ny 2\n"), files("x 1\ny 3\n")).metric, {files:1, byteIdentical:0, changed:1, changedLines:{"a.txt":1}});

  const sources = WaffleTranslators.export("kicad", example, {scope:"project", usedFeatures:true}).files.map(f => ({name:f.name, bytes:f.bytes || utf8(f.text)}));
  const spec = extra => ({fixture:{id:"example", name:"Example", origin:"auto"}, sources, references:{}, translator:"kicad", render:false, roundTrip:false, ...extra});
  const clean = P.run(spec());
  const ids = clean.results.map(r => r.id);
  for (const id of ["foreign.export", "foreign.deterministic", "foreign.reimport-model", "foreign.fixed-point", "foreign.outputs-identical"]) assert.ok(ids.includes(id), id + " did not run");
  assert.ok(!ids.some(id => id.startsWith("stage.foreign")), "a foreign stage threw: " + JSON.stringify(clean.results.filter(r => r.id.startsWith("stage."))));
  assert.equal(clean.results.find(r => r.id === "foreign.deterministic").pass, true);
  assert.ok(clean.cpuMs["foreign-export"] >= 0 && clean.peakRssMb["foreign-outputs"] > 0, "stage CPU time and peak resident size are recorded");
  const expected = {"export-drop-track":"foreign.reimport-model", "export-shift-pad":"foreign.reimport-model", "export-rename-net":"foreign.reimport-model",
    "export-swap-net":"foreign.reimport-model", "export-drop-board":"foreign.export", "reexport-drop-track":"foreign.fixed-point", "repeat-swap-net":"foreign.deterministic"};
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(P.EXPORT_MUTATIONS).sort());
  const listed = JSON.parse(fs.readFileSync(path.join(__dirname, "mutations.json"), "utf8")).mutations;
  for (const [name, id] of Object.entries(expected)) {
    let applied = false;
    const {target, edit} = P.EXPORT_MUTATIONS[name];
    const red = P.newlyRed(clean, P.run(spec({mutateExport:{target, edit:f => { applied = edit(f); }}})));
    assert.equal(applied, true, name + " did not apply to a KiCad export");
    assert.ok(red.includes(id), name + " left " + id + " green (red: " + red.join(", ") + ")");
    assert.ok(listed.includes(name), name + " is missing from mutations.json");
  }
  // The source mutations still find the code they revert: the full tier alone, with its downloaded boards, applies them all.
  for (const [name, {file, edits}] of Object.entries(P.SOURCE_MUTATIONS)) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    for (const [find] of edits) assert.ok(text.includes(find), name + " does not find its code in " + file + ": " + find);
    assert.ok(listed.includes(name), name + " is missing from mutations.json");
  }
  // A map metric (per class, per file) is worse when any of its entries is.
  const map = changed => ({results:[{id:"m", pass:false, gating:true, metric:{changed}}]});
  assert.deepEqual(P.newlyRed(map({copper:1, text:0}), map({copper:1, text:2})), ["m"]);
  assert.deepEqual(P.newlyRed(map({copper:2}), map({copper:1})), []);
  // Rows pair with their nearest match: three short segments 1 um apart, within tolerance of each other, all pair exactly.
  const seg = (x, y) => ({cat:"mechanical", v:[x, y, x, y + .0004, .0127], tol:[P.TOL.mm, P.TOL.mm, P.TOL.mm, P.TOL.mm, P.TOL.mm]});
  const near = [seg(1, 1), seg(1, 1.001), seg(1, 1.002)], paired = P.match(near, [near[1], near[0], near[2]].map(r => ({...r})));
  assert.deepEqual([paired.missing.length, paired.extra.length, paired.pairs.filter(([a, b]) => a.v.some((x, i) => x !== b.v[i])).length], [0, 0, 0]);
}

// 7. A project that ships several published Gerber sets compares the shallowest one (ties by path
// order) and names the rest in an info line instead of failing on duplicate layer keys.
{
  const f = (p, role) => ({name:p.split("/").pop(), path:"/c/p/" + p, role});
  const files = [f("b.brd", "source"), f("gerber/elecrow/b.GTL", "gerber:GTL"), f("gerber/elecrow/b.TXT", "drill"),
    f("gerber/b.GTL", "gerber:GTL"), f("gerber/b.TXT", "drill"), f("drill/b.drl", "drill"), f("fab/x/b.GTL", "gerber:GTL")];
  const {files:kept, result} = P.publishedSet(files);
  assert.deepEqual(kept.map(k => k.path.slice(5)), ["b.brd", "gerber/b.GTL", "gerber/b.TXT", "drill/b.drl"]);
  assert.deepEqual([result.id, result.pass, result.gating], ["references.sets", true, false]);
  assert.equal(result.metric.note, "compared the published set in gerber; ignored fab/x, gerber/elecrow");
  const tie = P.publishedSet([f("z/b.GTL", "gerber:GTL"), f("a/b.GTL", "gerber:GTL")]);
  assert.deepEqual(tie.files.map(k => k.path.slice(5)), ["a/b.GTL"]);
  assert.equal(P.publishedSet(files.slice(0, 3)).result, null);
}

console.log("test-gates: ok");
