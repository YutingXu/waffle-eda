"use strict";
// Apricot's project boundary accepts native 2.0 records; other stores are in compat-stores.cjs.
const {assert, errCode, fileText} = require("../support/format2-test.cjs");
const {nativeRecords, nativeCAD} = require("../support/native-cad.cjs");
const M = WaffleFormat2Model, F = WaffleFormat2;

const {manifest} = nativeRecords("design-diff");
assert.equal(manifest.header.formatVersion, "2.0");
assert.equal(M.manifest(manifest).releases.length, 12);
assert.equal(nativeCAD("design-diff").documents.length, 2);
const future = o => F.canonical({kind: "project", id: "p", name: "Future project", ...o}) + "\n";
assert.throws(() => M.parse(future({formatVersion: "3.0"})), errCode("unsupported-version"));
const newer = M.parse(future({formatVersion: "3.0", compatibleWith: "2.0"}));
assert.equal(newer.readOnly, true);
assert.throws(() => F.edit(newer, {put: [{kind: "projectSetting", id: "change", key: "title", value: "Edited"}]}), errCode("read-only-format"));
const reqBytes = future({formatVersion: "2.1", requires: ["future-control"]}), req = M.parse(reqBytes);
assert.equal(req.readOnly, true);
assert.match(F.unsupportedMessage(req), /future-control.*native format 2\.1/);
assert.equal(fileText(req), reqBytes);
assert.throws(() => F.edit(req, {put: []}), errCode("read-only-format"));
console.log("Native 2.0 and frozen revisions open, unsupported formats preserve source bytes");
