"use strict";

// api.slides.list and api.slides.render, the calls the PowerPoint export (extensions/pptx) is built on:
// their success paths on the Slide study fixture, the options render accepts, and links that are
// either valid waffle:// record links or absent. The print renderer is stubbed (it needs a canvas).
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
for (const mod of ["uuid-v7", "model", "source-file", "format-2-codec", "format-2-units", "format-2-values",
  "design-query-record", "format-2-model", "link-record", "sch-objects", "saved-views", "slides", "proposal", "commit", "headless-keeper", "atrium-api"])
  require(appFile(mod + ".js"));
const {WaffleFormat2Model: M, WaffleAPI} = globalThis;

const fixture = path.join(__dirname, "../fixtures/butter-acceptance/slides");
const manifest = M.parse(fs.readFileSync(path.join(fixture, "Slide study.waffle")));
const {project, members} = M.manifest(manifest);
for (const member of members) project.documents.push(M.document(M.parse(fs.readFileSync(path.join(fixture, member.path))), {name: member.name}));
const frameSlide = project.slides.find(s => s.source.kind === "frame");

let seen = null;
globalThis.WafflePrint = {
  async renderPresentationSlide(p, job, options) {
    seen = {job, options};
    const backing = new Uint8Array([0, 0, 0x89, 0x50, 0x4e, 0x47, 0, 0]);
    // An aliased view, as a renderer might return: the API hands back a compact copy.
    return {width: 1280, height: 720, png: backing.subarray(2, 6), warnings: ["renderer note"], recordLinks: [{href: "waffle://x/y", box: [0, 0, 1, 1]}], tables: []};
  }
};

require("../support/async-suite.cjs")(async () => {
  const host = WaffleAPI.headless(project, {extension: {id: "test.slides", permissions: {"read:project": true}}});
  const {api} = host;

  // slides.list: every slide in order with metadata, full notes and a record link.
  const listed = await api.slides.list();
  assert.equal(listed.projectName, "Slide study");
  assert.deepEqual(listed.slides.map(s => s.id), project.slides.map(s => s.id));
  const first = listed.slides[0];
  assert.equal(first.notes, project.slides[0].notes);
  assert.equal(first.status, "ready");
  assert.equal(first.documentKind, "schematic");
  for (const s of listed.slides) {
    assert.equal(s.uri, "waffle://" + project.id + "/" + s.id);
    assert.ok(globalThis.WaffleLinkRecord.parse(s.uri), "a link the editor can open");
  }
  const picked = await api.slides.list({ids: [project.slides[2].id, project.slides[0].id, "missing"]});
  assert.deepEqual(picked.slides.map(s => s.id), [project.slides[2].id, project.slides[0].id]);
  await assert.rejects(api.slides.list({ids: "x"}), /ids must be an array/);

  // slides.render: allowed options reach the renderer, nothing else; the PNG is a compact copy.
  const r = await api.slides.render(frameSlide.id, {width: 1280, height: 720, color: "grey", includeTitle: true, includeTables: false, recordLinks: true, extra: undefined});
  assert.deepEqual(seen.options, {width: 1280, height: 720, color: "grey", includeTitle: true, includeTables: false, recordLinks: true});
  assert.equal(seen.job.uri, "waffle://" + project.id + "/" + frameSlide.id);
  assert.equal(seen.job.title, frameSlide.name);
  assert.equal(r.width, 1280);
  assert.ok(r.png instanceof Uint8Array);
  assert.equal(r.png.byteOffset, 0);
  assert.equal(r.png.byteLength, r.png.buffer.byteLength);
  assert.deepEqual([...r.png], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(r.warnings, ["renderer note"]);
  assert.deepEqual(r.recordLinks, [{href: "waffle://x/y", box: [0, 0, 1, 1]}]);
  await api.slides.render(frameSlide.id);
  assert.deepEqual(seen.options, {includeTitle: false}, "includeTitle defaults to false");

  // Options outside the allow-list, or of the wrong type or range, are refused before rendering.
  seen = null;
  for (const [options, message] of [
    [{margin: 4}, /unknown option margin/],
    [{presentation: []}, /unknown option presentation/],
    [{paper: "A4"}, /unknown option paper/],
    [{width: "1920"}, /width must be a number of pixels from 64 to 3840/],
    [{width: 10}, /width must be/],
    [{height: 1e6}, /height must be/],
    [{width: NaN}, /width must be/],
    [{color: "red"}, /color must be "color", "grey" or "mono"/],
    [{includeTitle: "yes"}, /includeTitle must be true or false/],
    [{includeTables: 1}, /includeTables must be true or false/],
    [{recordLinks: null}, /recordLinks must be true or false/],
    [[], /expects an options object/]
  ]) await assert.rejects(api.slides.render(frameSlide.id, options), message, JSON.stringify(options));
  assert.equal(seen, null, "no refused call reached the renderer");
  await assert.rejects(api.slides.render("nope"), /Slide nope was not found/);

  // A project id that cannot form a record link: no link at all, never a hand-built dead one.
  host.project.id = "not a record id";
  const unlinked = await api.slides.list();
  assert.ok(unlinked.slides.every(s => s.uri === null));
  await api.slides.render(frameSlide.id);
  assert.equal(seen.job.uri, null);

  // Without read:project neither call runs.
  const denied = WaffleAPI.headless(project, {extension: {id: "no.read", permissions: {}}});
  assert.throws(() => denied.api.slides.list(), /read:project/);
  assert.throws(() => denied.api.slides.render(frameSlide.id), /read:project/);

  console.log("PASS pptx-slides-api: slides.list order, notes and links; slides.render options allow-list, compact PNG, no dead links");
});
