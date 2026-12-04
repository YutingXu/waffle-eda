"use strict";
// Apricot's project boundary accepts native 2.0 records. Independent preferences,
// extensions, proposals and other versioned stores are covered by compat-stores.cjs.
const assert = require("node:assert/strict");
const {nativeRecords, nativeCAD} = require("../support/native-cad.cjs");
const M = WaffleFormat2Model, F = WaffleFormat2;
const error = code => value => value?.code === code;

const {manifest} = nativeRecords("design-diff");
assert.equal(manifest.header.formatVersion,"2.0");
assert.equal(M.manifest(manifest).releases.length,12);
assert.equal(nativeCAD("design-diff").documents.length,2);
const future = options => F.canonical({kind:"project",id:"p",name:"Future project",...options})+"\n";
assert.throws(() => M.parse(future({formatVersion:"3.0"})),error("unsupported-version"));
const newer = M.parse(future({formatVersion:"3.0",compatibleWith:"2.0"}));
assert.equal(newer.readOnly,true);
assert.throws(() => F.edit(newer,{put:[{kind:"projectSetting",id:"change",key:"title",value:"Edited"}]}),error("read-only-format"));
const requiredBytes = future({formatVersion:"2.1",requires:["future-control"]});
const required = M.parse(requiredBytes);
assert.equal(required.readOnly, true);
assert.match(F.unsupportedMessage(required), /future-control.*native format 2\.1/);
assert.equal(new TextDecoder().decode(F.serialize(required)), requiredBytes);
assert.throws(() => F.edit(required, {put:[]}), error("read-only-format"));
console.log("Native 2.0 and frozen revisions open, unsupported formats preserve source bytes");
