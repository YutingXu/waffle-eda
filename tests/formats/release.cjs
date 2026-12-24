"use strict";
// Release (app/shell/project-io-staging/release.js): package names, pre-flight gates and overrides, versioned packages with
// release.json and RELEASE.md, vendor bundles, zip packages, per-variant releases, the input-hash
// cache, release records and compare, v1 job-set migration, the worker's module list and the
// Gerber thumbnail renderer (app/shell/project-io-staging/release-preview.js, DOM-free part).
require("../support/utc.cjs");   // package names carry the local date of a fixed instant
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup", "board-shape",
  "rigid-flex", "zip", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "variants", "bom", "step-export", "kicad-export", "sch-objects", "kicad-schematic", "ipc2581", "ipc356", "hierarchy", "panel", "waivers", "drc-waivers", "output-jobs",
  "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "release-worker-modules", "release", "release-preview", "translator-provenance", "import-sidecars"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const J = WaffleOutputJobs, R = WaffleRelease, date = new Date(Date.UTC(2026, 10, 19, 12, 0, 0));
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const project = () => WaffleParts.example();
const flawed = () => { const p = project(); p.library.find(d => d.footprint?.name === "SOT-23-5").footprint.shapes.find(s => s.kind === "circle").x = -0.44; return p; };
const output = (run, pattern) => run.files.find(f => pattern.test(f.name));
const sha = (run, pattern) => J.sha256(output(run,pattern).data);
function unzip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), end = bytes.length - 22, out = [];
  let cd = v.getUint32(end + 16, true);
  for (let i = 0; i < v.getUint16(end + 10, true); i++) {
    const size = v.getUint32(cd + 20, true), n = v.getUint16(cd + 28, true), local = v.getUint32(cd + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(cd + 46, cd + 46 + n)), start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    out.push({name, data: bytes.subarray(start, start + size)});
    cd += 46 + n + v.getUint16(cd + 30, true) + v.getUint16(cd + 32, true);
  }
  return out;
}

require("../support/async-suite.cjs")(async () => {
  // ---- Names, revisions, variants ------------------------------------------------
  {
    const p = project();
    assert.equal(R.packageName(p, J.resolve(p, "JLCPCB order"), {date}), "Sensor interface-1-2026-11-19", "no variant segment without variants");
    p.revision = "B";
    assert.equal(R.revisionOf(p, {}), "B", "project.revision is the revision hook");
    p.revision = {letter: "C"};
    assert.equal(R.packageName(p, {}, {date}), "Sensor interface-C-2026-11-19");
    assert.equal(R.packageName(p, {revision: "D"}, {date, variant: "Lite"}), "Sensor interface-D-Lite-2026-11-19");
    assert.deepEqual(R.targets(p, {}), [{ref: undefined, key: "", name: ""}]);
    assert.throws(() => R.targets(p, {}, ["Missing"]), /no assembly variant called Missing/);
    const missing = R.preflight(p, "JLCPCB order", {variants: ["Missing"]});
    assert.equal(missing.checks.find(c => c.id === "variants").status, "fail");
    assert.deepEqual(missing.targets, []);
    const lite = WaffleVariants.create(p, {name: "Lite"});
    assert.deepEqual(R.targets(p, {}).map(t => t.name), ["Base"], "the active variant: none, so the base design");
    WaffleVariants.setActive(p, lite.id);
    assert.deepEqual(R.targets(p, {}).map(t => t.name), ["Lite"]);
    assert.deepEqual(R.targets(p, {variants: "all"}).map(t => t.name), ["Base", "Lite"]);
    assert.deepEqual(R.targets(p, {}, ["lite", "base"]).map(t => t.ref), [lite.id, null]);
    assert.throws(() => R.targets(p, {}, ["Nope"]), /no assembly variant called Nope/);
  }

  // Job sets store names. An unrelated ID must never redirect the preview or the package.
  {
    const p = project(), lite = WaffleVariants.create(p, {name: "Lite"});
    const part = p.documents[0].items.find(i => i.ref === "U1");
    WaffleVariants.setParts(p, lite.id, [WaffleVariants.keyOf(part)], {fitted: false});
    p.variants.unshift({id: "Lite", name: "Full", parts: {}});
    p.activeVariant = "Lite";
    p.outputJobs = [{name: "Assembly", variants: ["Lite"], outputs: [{id: "parts", kind: "bom"}]}];
    Waffle.validate(p);
    const job = J.resolve(p, "Assembly");
    assert.equal(R.targets(p, {})[0].name, "Full");
    assert.equal(R.targets(p, job)[0].ref, lite.id);
    const preview = await R.generate(p, job, {date});
    const pkg = R.releaseSync(p, job, {date}).packages[0];
    assert.deepEqual(pkg.manifest.variant, {id: lite.id, name: "Lite"});
    assert.match(pkg.manifest.outputs[0].summary, /6 parts/);
    assert.doesNotMatch(text(output(preview, /\.csv$/).data), /\bU1\b/);
    p.variants = p.variants.filter(v => v.id !== lite.id);
    const resaved = J.save(p, job);
    assert.throws(() => R.targets(p, resaved), /no assembly variant called Lite/i);
    for (const remaining of [p.variants, []]) {
      p.variants = remaining;
      const overrides = [{check: "variants", reason: "Reviewed"}];
      const pre = R.preflight(p, {...job, gates: {variants: false}});
      assert.deepEqual(pre.targets, []);
      assert.equal(pre.ok, false);
      const blocked = R.blocking(pre.checks, overrides);
      assert.ok(blocked.some(c => c.id === "variants"));
      assert.match(R.blockingMessage(blocked), /no assembly variant called Lite/i);
      assert.throws(() => R.releaseSync(p, job, {date, overrides}), /no assembly variant called Lite/i);
    }
  }

  // A cold preview must never seed the cache with a base board under a variant key.
  {
    const p = project(), V = WaffleVariants, lite = V.create(p, {name:"Lite"});
    const part = p.documents[0].items.find(i => i.ref === "U1");
    V.setParts(p, lite.id, [V.keyOf(part)], {fitted:false});
    const set = {name:"Cold", variants:"base", outputs:["bom", "pnp"].map(kind => ({kind, options:{variant:lite.id}}))};
    const cache = R.createCache();
    try {
      delete globalThis.WaffleVariants;
      await assert.rejects(R.generate(p, set, {date, cache}), /load assembly variants/i);
      assert.throws(() => R.releaseSync(p, set, {date, force:true}), /load assembly variants/i);
      assert.equal(cache.size, 0);
    } finally { globalThis.WaffleVariants = V; }
    const run = await R.release(p, set, {date, cache});
    assert.ok(run.ok);
    for (const file of [/BOM.*\.csv$/, /Pick Place.*\.csv$/]) {
      assert.doesNotMatch(text(output(run, file).data), /\bU1\b/);
      assert.equal(sha(run, file), sha(R.releaseSync(p, set, {date}), file));
    }
  }

  // Identical projects and dates can still produce distinct release notes.
  {
    const p = project(), set = {name:"History", outputs:[{kind:"bom"}]};
    for (const notes of ["Prototype", "Assembly", "Prototype"])
      R.add(p, R.releaseSync(p, set, {date, notes}).record);
    assert.equal(R.list(p).length, 2);
  }

  // ---- Migration: v1 job sets keep working ----------------------------------------
  {
    const p = project();
    // A v1 set as an older Waffle saved it: a fork of the JLCPCB preset, and a plain zip job.
    const v1 = {name: "My JLC", version: 1, folder: "{project}-{rev}-JLCPCB-{date}", zip: false, fabProfile: "jlcpcb-2l", outputs: [
      {id: "drc", kind: "drc", enabled: true, options: {failOver: 0, format: "html"}},
      {id: "gerber", kind: "gerber", enabled: true, folder: "", options: {units: "mm", drillUnits: "mm", readme: false, pack: "{stem}-Gerber.zip"}},
      {id: "bom", kind: "bom", enabled: true, folder: "", options: {style: "jlc", format: "csv", source: "pcb", name: "BOM-{stem}.csv"}},
      {id: "pnp", kind: "pnp", enabled: true, folder: "", options: {style: "jlc", units: "mm", name: "CPL-{stem}.csv"}},
      {id: "readme", kind: "readme", enabled: true, options: {}}]};
    const zipped = {name: "Zipped", version: 1, folder: "{project}-{rev}", zip: true, outputs: [{kind: "gerber"}, {kind: "readme"}]};
    p.outputJobs = [JSON.parse(JSON.stringify(v1)), zipped];
    const m = J.migrate(v1);
    assert.equal(m.version, 2); assert.deepEqual(m.package, {mode: "vendor", vendor: "JLCPCB"}, "a JLCPCB-style v1 set reads as a JLCPCB bundle");
    assert.deepEqual(J.migrate(zipped).package, {mode: "zip"});
    assert.deepEqual(J.migrate({name: "F", outputs: []}).package, {mode: "folder"});
    assert.deepEqual(J.normalise(JSON.parse(JSON.stringify(m))), m, "migration is idempotent");
    // Same files, byte for byte, before and after migration.
    const a = J.run(p, v1, {date}), b = J.run(p, m, {date});
    assert.deepEqual(b.files.map(f => f.name), a.files.map(f => f.name));
    assert.deepEqual(b.files.map(f => J.sha256(f.data)), a.files.map(f => J.sha256(f.data)));
    assert.deepEqual(J.run(p, "Zipped", {date}).files.map(f => f.name), ["Sensor interface-1.zip"]);
    // The model accepts a project with v2 sets and release records.
    assert.ok(Waffle.validate(JSON.parse(JSON.stringify({...p, outputJobs: [m], releases: []}))));
  }

  // ---- Vendor packages fill in the board house's layout -----------------------------
  {
    const p = project();
    const set = {name: "Bare", folder: "out", package: {mode: "vendor", vendor: "PCBWay"}, outputs: [{kind: "gerber"}, {kind: "bom"}, {kind: "pnp"}]};
    const names = J.run(p, set, {date}).files.map(f => f.name);
    assert.deepEqual(names, ["out/Sensor-interface-Gerber.zip", "out/Sensor-interface-BOM.csv", "out/Sensor-interface-PickPlace.csv"], names.join());
    // An explicit option or folder wins over the vendor layout.
    const own = J.run(p, {...set, outputs: [{kind: "bom", folder: "B", options: {name: "parts.csv"}}]}, {date}).files.map(f => f.name);
    assert.deepEqual(own, ["out/B/parts.csv"]);
  }

  // ---- Pre-flight: gates, fix targets, overrides -----------------------------------
  {
    const p = flawed(), board = p.documents.find(d => d.kind === "pcb");
    const defs = new Map(p.library.map(d=>[d.id,d]));
    const initial = WaffleDRC.batch(board,defs);
    assert.equal(initial.total,1);
    const type = initial.violations[0].type;
    board.ruleCheckSelection = {batch:[type],online:[type]};
    assert.equal(WaffleDRC.batch(board,defs).total,0);
    const pf = R.preflight(p, "JLCPCB order", {});
    assert.deepEqual(pf.checks.map(c => c.id), ["drc", "erc", "bom", "variants", "placeholders", "git", "outputs"]);
    const st = Object.fromEntries(pf.checks.map(c => [c.id, c.status]));
    assert.equal(st.drc, "fail"); assert.equal(st.variants, "skip"); assert.equal(st.git, "skip");
    assert.ok(["warn", "fail"].includes(st.bom), "starter parts have no MPN or LCSC number: " + st.bom);
    const drc = pf.checks[0];
    assert.match(drc.summary, /^1 violation on Sensor board\.$/);
    assert.ok(drc.items[0].target.doc && drc.items[0].target.id, "a DRC problem says where it is");
    assert.equal(drc.fix.action, "drc");
    assert.equal(pf.ok, false);
    assert.deepEqual(R.blocking(pf.checks, []).map(c => c.id).filter(id => id === "drc"), ["drc"]);
    assert.deepEqual(R.blocking(pf.checks, [{check: "drc", reason: "  "}]).map(c => c.id).filter(id => id === "drc"), ["drc"], "an override needs a reason");
    assert.ok(!R.blocking(pf.checks, [{check: "drc", reason: "Fab accepts the pin-1 dot"}]).some(c => c.id === "drc"));
    // Unsaved and uncommitted changes.
    assert.equal(R.preflight(project(), "JLCPCB order", {unsaved: true}).checks.find(c => c.id === "git").status, "fail");
    assert.equal(R.preflight(project(), "JLCPCB order", {git: {available: true, commit: "a".repeat(40), dirty: true}}).checks.find(c => c.id === "git").status, "fail");
    const clean = R.preflight(project(), "JLCPCB order", {git: {available: true, commit: "b".repeat(40), branch: "main", dirty: false}}).checks.find(c => c.id === "git");
    assert.equal(clean.status, "pass"); assert.match(clean.summary, /bbbbbbbbbb on main/);
    // A job set can turn a gate off.
    assert.equal(R.preflight(flawed(), {name: "G", gates: {drc: false}, outputs: [{kind: "gerber"}]}).checks[0].status, "skip");
    // Duplicate designators fail the BOM gate.
    const dup = project(), parts = dup.documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part");
    parts[1].ref = parts[0].ref;
    assert.equal(R.preflight(dup, "Generic fab + assembly").checks.find(c => c.id === "bom").status, "fail");
  }

  // ---- Release gates and history follow the boards used for output ------------------
  {
    const p = project(), primary = p.documents.find(d => d.kind === "pcb"), other = Waffle.clone(primary);
    other.id = "second";
    other.name = "Second";
    for (const item of other.items) {
      item.id = Waffle.id();
      if (item.kind === "part") {
        item.ref = "SEC" + item.ref;
        if (item.link) item.link = "S" + item.link;
      }
    }
    const sheet = p.documents.find(d => d.kind === "schematic");
    p.documents = [primary, other];
    for (const board of p.documents) WaffleDRCWaivers.add(board, {type:"width", ruleName:"Width", id:board.items.find(i => i.kind === "track").id});
    other.parameters = {Revision:"B"};
    other.rules = WaffleRules.defaults();
    other.rules.defaults.clearance = .18;
    WaffleProjectRules.absorb(p, [other]);
    const single = WafflePanel.create(p, {board:other.id, rows:1, cols:1});
    p.documents.push(single);
    const mixed = WafflePanel.create(p, {board:primary.id, rows:1, cols:2, spacing:3, cells:{"0,1":{board:other.id}}});
    p.documents.push(mixed);
    Waffle.validate(p);

    const pcbBom = (board, variant) => ({name:"PCB BOM", board:board.id, outputs:[{kind:"bom", options:{source:"pcb", variant}}]});
    const releaseBoard = board => R.releaseSync(p, pcbBom(board), {date, revision:"A"});
    const bom = releaseBoard(other);
    assert.match(text(output(bom, /\.csv$/).data), /SECC1/);
    const parts = other.items.filter(i => i.kind === "part");
    assert.deepEqual(bom.record.packages[0].bom.flatMap(row => row[0].split(",")).sort(), parts.map(i => i.ref).sort());
    const primaryRecord = releaseBoard(primary).record;
    assert.equal(releaseBoard(other).record.id, bom.record.id, "repeating a board release preserves its ID");
    R.add(p, primaryRecord);
    R.add(p, bom.record);
    assert.deepEqual(R.list(p).map(r => r.id), [primaryRecord.id, bom.record.id], "same-date releases of different boards both survive");

    const fab = {name:"Fabrication", outputs:[{kind:"gerber"}]}, job = {...fab, panel:single.id};
    const drc = c => c.id === "drc";
    const clean = R.releaseSync(p, job, {date}).packages[0];
    assert.equal(clean.report.board, other.name);
    assert.equal(clean.manifest.revision, "B");
    assert.equal(clean.manifest.rulesHash, R.rulesHash(p, other));
    assert.notEqual(clean.manifest.rulesHash, R.rulesHash(p, primary));
    assert.equal(clean.manifest.gates.find(drc).status, "pass");
    assert.deepEqual(clean.manifest.waivers.map(w => w.board), [other.name]);
    const unrelated = {...job, board:primary.id};
    assert.throws(() => R.preflight(p, unrelated, {date}), /panel/i);
    assert.throws(() => R.releaseSync(p, unrelated, {date}), /panel/i);
    const mixedJob = {...fab, panel:mixed.id};
    const both = R.releaseSync(p, {...mixedJob, board:other.id}, {date}).packages[0];
    assert.notEqual(both.manifest.rulesHash, clean.manifest.rulesHash);
    assert.notEqual(both.manifest.rulesHash, R.rulesHash(p, primary));
    mixed.panel.cols++;
    const repeated = R.releaseSync(p, mixedJob, {date}).packages[0];
    assert.equal(repeated.manifest.rulesHash, both.manifest.rulesHash);
    assert.deepEqual(repeated.manifest.waivers.map(w => w.board), [primary.name, other.name]);

    const opts = {date, panel:single.id}, preview = await R.generate(p, mixedJob, opts);
    assert.equal(preview.report.board, other.name);
    for (const run of [R.releaseSync(p, mixedJob, opts), await R.release(p, mixedJob, opts)]) {
      assert.equal(run.record.rulesHash, clean.manifest.rulesHash);
      assert.equal(sha(run, /\.GTL$/), sha(preview, /\.GTL$/));
    }

    // A BOM can pin a different variant from the package, even with a schematic present.
    p.documents.push(sheet);
    const lite = WaffleVariants.create(p, {name:"Lite"}), capacitor = parts.find(i => i.ref === "SECC1");
    WaffleVariants.setParts(p, lite.id, [WaffleVariants.keyOf(capacitor)], {alternate:{value:"Custom capacitor"}});
    const pinned = R.releaseSync(p, pcbBom(other, lite.id), {date, variants:["base"]});
    assert.match(text(output(pinned, /\.csv$/).data), /Custom capacitor.*SECC1/);
    assert.equal(pinned.record.packages[0].bom.find(row => row[0] === "SECC1")[1], "Custom capacitor");

    Object.assign(parts[0], {x:parts[1].x, y:parts[1].y});
    assert.ok(R.releaseSync(p, {...fab, board:primary.id}, {date}).ok, "an unrelated board cannot block release");
    for (const set of [{...job, board:other.id}, job, mixedJob]) {
      const gate = R.preflight(p, set, {date}).checks.find(drc);
      assert.equal(gate.status, "fail", gate.summary);
      assert.ok(gate.items.some(i => i.target.doc === other.id));
      assert.throws(() => R.releaseSync(p, set, {date}), /DRC/);
    }
    const overrides = [{check:"drc", reason:"Engineering sample"}];
    const released = await R.release(p, job, {date, overrides});
    assert.equal(released.packages[0].manifest.gates.find(drc).status, "fail");
    assert.deepEqual(released.record.overrides, overrides);
  }

  // A stored panel ID must never fall back to a different panel by name.
  {
    const p = project(), board = p.documents.find(d => d.kind === "pcb");
    const first = WafflePanel.create(p, {name:"Original", board:board.id, rows:1, cols:1});
    first.id = "legacy-panel";
    const other = WafflePanel.create(p, {name:"LEGACY-PANEL", board:board.id, rows:1, cols:2});
    p.documents.push(other, first);
    const job = J.save(p, {name:"Panel saved", panel:first.id, outputs:[{kind:"gerber"}]});
    assert.equal(R.preflight(p, job.name).panel, first.id);
    p.documents.pop();
    assert.throws(() => J.describe(p, job.name), /no panel legacy-panel/);
    assert.throws(() => J.gerberMaskContext(p, job), /no panel legacy-panel/);
    assert.throws(() => R.preflight(p, {...job, name:"Copy"}), /no panel legacy-panel/);
    assert.throws(() => R.releaseSync(p, job.name, {date}), /no panel legacy-panel/);
    assert.equal(R.preflight(p, job.name, {panel:"legacy-panel"}).panel, other.id);
    assert.equal(R.preflight(p, job.name, {panel:other.id}).panel, other.id);
  }

  // History follows the rendered rows, including panel indices, saved filters and cache hits.
  {
    const p = project(), board = p.documents.find(d => d.kind === "pcb");
    const panel = WafflePanel.create(p, {board:board.id, rows:1, cols:2});
    p.documents.push(panel);
    p.bomViews = [{name:"One", source:"schematic", query:"R1"}];
    const set = {name:"Panel BOM", panel:panel.id, outputs:[{kind:"bom", options:{view:"One"}}]};
    const cache = R.createCache();
    // Multiple formats of one view share preparation, but each output is checked.
    const owner = WafflePanel;
    let layouts = 0;
    try {
      globalThis.WafflePanel = {...owner, panelBom(...args) { layouts++; return owner.panelBom(...args); }};
      const outputs = ["csv", "xlsx", "html"].map(format => ({kind:"bom", label:format, options:{view:"One", format}}));
      const gate = R.preflight(p, {...set, outputs}).checks.find(c => c.id === "bom");
      assert.equal(layouts, 1);
      assert.match(gate.summary, /3 fitted lines/);
      for (const {label} of outputs) assert.ok(gate.items.some(item => item.text.includes("[" + label + "]")));
      outputs[1].options.source = "pcb";
      layouts = 0;
      R.preflight(p, {...set, outputs:outputs.slice(0, 2)});
      assert.equal(layouts, 2, "a source override needs a different report");
    } finally { globalThis.WafflePanel = owner; }
    const first = await R.release(p, set, {date, cache});
    const csv = text(output(first, /\.csv$/).data);
    assert.match(csv, /Source,Schematic/);
    assert.match(csv, /R1_1, R1_2/);
    assert.deepEqual(first.record.packages[0].bom.map(row => row[0]), ["R1_1,R1_2"]);
    assert.match(first.record.gates.find(c => c.id === "bom").summary, /1 fitted line/);
    const warm = await R.release(p, set, {date, cache});
    assert.equal(warm.stats.cached, 1);
    assert.deepEqual(warm.record.packages[0].bom, first.record.packages[0].bom);
    panel.panel.cols++;
    const next = R.releaseSync(p, set, {date});
    assert.deepEqual(R.compare(first.record, next.record).bom.added.map(row => row.ref), ["R1_3"]);
    p.bomViews[0].columns = ["comment", "quantity"];
    const hidden = R.releaseSync(p, set, {date});
    assert.match(text(output(hidden, /\.csv$/).data), /,3\r?\n?$/);
    assert.deepEqual(hidden.record.packages[0].bom, next.record.packages[0].bom);
    set.outputs.push({kind:"bom", options:{name:"All", source:"pcb"}});
    const distinct = R.releaseSync(p, set, {date});
    const compared = R.compare(first.record, distinct.record);
    assert.equal(compared.bom.available, false, "different BOMs cannot collapse into one history entry");
    assert.deepEqual(compared.bom.removed, []);
    assert.ok(compared.files.added.some(f => f.path.endsWith("All.csv")));
  }

  // A grouped row can contain different manufacturer numbers. Compare by placement.
  {
    const p = project(), board = p.documents.find(d => d.kind === "pcb");
    const [r1, r2] = ["R1", "R2"].map(ref => board.items.find(i => i.ref === ref));
    r1.parameters = {MPN:"A"};
    r2.parameters = {MPN:"B"};
    p.bomViews = [{name:"Grouped", source:"pcb", groupBy:["footprint"], columns:["designator","mpn"]}];
    const set = {name:"Group by footprint", outputs:[{kind:"bom", options:{view:"Grouped"}}]};
    const first = R.releaseSync(p, set, {date});
    r2.parameters.MPN = "C";
    const second = R.releaseSync(p, set, {date});
    assert.deepEqual(R.compare(first.record, second.record).bom.changed.map(c => [c.ref, c.fields]), [["R2", ["mpn"]]]);
  }

  // A draft can change without advancing the current view's edit counter.
  {
    const p = project(), set = {name:"Checks", outputs:[{kind:"bom"}]};
    const host = globalThis.WaffleNavHost, rules = globalThis.WaffleRules;
    try {
      globalThis.WaffleNavHost = {project:() => p, projectEpoch:() => 1, authoredRevision:() => 1};
      p.revision = {id:"draft-a", letter:"A", status:"draft"};
      const preflight = R.preflight(p, set);
      p.revision = {id:"draft-b", letter:"B", status:"draft"};
      assert.throws(() => R.releaseSync(p, set, {date, preflight}), /changed since pre-flight/);
      const odb = {name:"ODB", outputs:[{kind:"odb"}]};
      const checked = R.preflight(p, odb, {odbEnabled:true});
      assert.throws(() => R.releaseSync(p, odb, {date, preflight:checked, odbEnabled:false}), /changed since pre-flight/);
      delete globalThis.WaffleRules;
      const partial = R.preflight(p, set);
      globalThis.WaffleRules = rules;
      assert.throws(() => R.releaseSync(p, set, {date, preflight:partial}), /changed since pre-flight/);
    } finally { globalThis.WaffleNavHost = host; globalThis.WaffleRules = rules; }
  }

  // Pre-flight belongs to one reviewed project, job and population.
  {
    const p = project(), board = p.documents.find(d => d.kind === "pcb");
    const panel = WafflePanel.create(p, {board:board.id, rows:1, cols:1});
    p.documents.push(panel);
    const lite = WaffleVariants.create(p, {name:"Lite"});
    const set = {name:"Reviewed", outputs:[{kind:"bom"}]};
    const preflight = await R.preflightAsync(p, set, {date});
    assert.throws(() => { preflight.checks.length = 0; }, TypeError);
    const opts = {date, preflight:{...preflight}};
    assert.ok((await R.release(p, set, opts)).ok);
    assert.throws(() => R.releaseSync(Waffle.clone(p), set, opts), /changed since pre-flight/);
    assert.throws(() => R.releaseSync(p, {...set, panel:panel.id}, opts), /changed since pre-flight/);
    await assert.rejects(R.release(p, set, {...opts, variants:[lite.id]}), /changed since pre-flight/);
    board.name = "Edited";
    assert.throws(() => R.releaseSync(p, set, opts), /changed since pre-flight/);
    assert.ok(R.releaseSync(p, set, {...opts, preflight:R.preflight(p, set)}).ok);
    const bad = flawed();
    const report = R.preflight(p, set, {reportOnly:true});
    for (const preflight of [{checks:[]}, report])
      assert.throws(() => R.releaseSync(bad, set, {date, preflight}), /DRC/);
    assert.throws(() => R.releaseSync(p, {...set, board:board.name}), /not in the project/, "stored IDs cannot fall back to names");
    delete board.items;
    assert.throws(() => R.releaseSync(p, {...set, panel:panel.id}, {force:true}), /not loaded/);
    p.documents = p.documents.filter(d => d !== board);
    assert.throws(() => R.releaseSync(p, {...set, panel:panel.id}, {force:true}), /no board layout/);
  }

  // ---- Release: one versioned package with release.json and RELEASE.md ---------------
  let first;
  {
    const p = flawed(), frozen = JSON.stringify(p);
    await assert.rejects(R.release(p, "JLCPCB order", {date}), /Pre-flight failed: Design rules \(DRC\)/);
    const overrides = [{check: "drc", reason: "Fab accepts the pin-1 dot"}, {check: "bom", reason: "unused"}];
    const out = await R.release(p, "JLCPCB order", {date, overrides, notes: "First build", git: {available: true, commit: "c".repeat(40), branch: "main", dirty: false}, force: true});
    assert.equal(JSON.stringify(p), frozen, "releasing never modifies the project");
    const name = "Sensor interface-1-2026-11-19";
    assert.equal(out.name, name);
    const names = out.files.map(f => f.name);
    for (const n of ["Sensor-interface-Gerber.zip", "BOM-Sensor-interface.csv", "CPL-Sensor-interface.csv", "Sensor-interface-Order-Notes.txt", "README.txt", "SHA256SUMS", "RELEASE.md", "release.json"])
      assert.ok(names.includes(name + "/" + n), n + " in " + names.join());
    const manifest = JSON.parse(text(out.files.find(f => f.name.endsWith("release.json")).data));
    assert.equal(manifest.format, "atrium-release"); assert.equal(manifest.revision, "1"); assert.equal(manifest.git.commit, "c".repeat(40));
    assert.equal(manifest.job.name, "JLCPCB order"); assert.equal(manifest.job.preset, true); assert.deepEqual(manifest.package, {mode: "vendor", vendor: "JLCPCB"});
    assert.match(manifest.rulesHash, /^[0-9a-f]{64}$/); assert.match(manifest.designHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(manifest.overrides.map(o => o.check), ["drc", "bom"]);
    assert.equal(manifest.notes, "First build");
    assert.ok(manifest.tool.version);
    // Every file but release.json is listed with its SHA-256, and the hashes match the bytes.
    const byPath = new Map(out.files.map(f => [f.name.slice(name.length + 1), f]));
    assert.equal(manifest.files.length, out.files.length - 1);
    for (const f of manifest.files) assert.equal(J.sha256(byPath.get(f.path).data), f.sha256, f.path);
    assert.deepEqual(out.packages[0].files, out.files.map(({name, data}) => ({name, bytes:J.bytesOf(data).length, sha256:J.sha256(data)})));
    const md = text(byPath.get("RELEASE.md").data);
    assert.match(md, /^# Sensor interface-1-2026-11-19/); assert.match(md, /Overridden: Fab accepts the pin-1 dot/); assert.match(md, /\| Git commit \| c{40} \(main\)/);
    assert.match(md, /- \[ \] \*\*Design rules \(DRC\)\*\*/);
    // The record for project.releases: small, with a BOM snapshot.
    const rec = out.record;
    assert.equal(rec.packages.length, 1); assert.equal(rec.packages[0].files.length, manifest.files.length);
    assert.ok(rec.packages[0].bom.length >= 7);
    assert.ok(JSON.stringify(rec).length < 20000);
    R.add(p, rec); R.add(p, rec);
    assert.equal(R.list(p).length, 1, "adding the same record twice keeps one");
    first = {p, rec};
  }

  // Every warm output must agree with an independent uncached release. Mutate one
  // dependency at a time, always starting with the same project and the same cache.
  {
    const p = project(), [, board] = p.documents, other = Waffle.clone(board);
    other.id = Waffle.id(); other.name = "Other";
    for (const part of other.items) part.id = Waffle.id();
    p.documents.push(other);
    const V = WaffleVariants, lite = V.create(p, {name: "Lite"});
    V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "R1").keys, {fitted: false});
    WaffleBOM.saveView(p, {name: "Build", variant: lite.id});
    p.documents.push(WafflePanel.create(p, {board: board.id, rows: 1, cols: 2}));
    // The fixture has no drawing or PDF renderer. The readme is assembled after the cached outputs.
    const kinds = J.ORDER.filter(k => !["drawing", "pdf", "readme"].includes(k));
    const set = {name: "Cache", board: board.id, outputs: kinds.map(kind =>
      ({kind, id: kind, folder: kind, options: kind === "bom" ? {view: "Build"} : {}}))};
    const opts = {date, force: true, odbEnabled: true, worker: false}, seed = R.createCache();
    const cache = {get: key => seed.get(key), set() {}};
    const rows = result => result.packages[0].report.outputs.map(({kind, status, summary, message, warnings, files}) =>
      ({kind, status, summary, message, warnings, files: files.map(f => [f.name, f.sha256])}));
    const baseline = rows(await R.release(p, set, {...opts, cache: seed}));
    assert.equal(baseline.length, kinds.length);
    assert.ok(baseline.every(r => r.files.length && r.files.every(([, sha]) => sha)));
    const r1 = doc => doc.items.find(i => i.ref === "R1");
    const changes = {
      unchanged() {},
      boardScope: ({board, sheet}) => board.sync = {scope: [sheet.id]},
      siblingScope: ({other, sheet}) => other.sync = {scope: [sheet.id]},
      boardMove: ({board}) => r1(board).x++,
      siblingLink: ({other}) => r1(other).link = "other",
      siblingRemoval: ({other}) => other.items = other.items.filter(i => i.ref !== "R1"),
      boardDNP: ({board}) => r1(board).dnp = true,
      sheetDNP: ({sheet}) => r1(sheet).dnp = true,
      sheetValue: ({sheet}) => r1(sheet).value = "999",
      sheetWires: ({sheet}) => sheet.items = sheet.items.filter(i => i.kind !== "wire"),
      active: ({p}) => V.setActive(p, lite.id),
      byName: ({set}) => set.variants = [lite.name],
      pinnedBase: ({p, set}) => { V.setActive(p, lite.id); for (const out of set.outputs) out.options.variant = null; },
      target: ({set, other}) => set.board = other.id,
      panel: ({set, panel}) => set.panel = panel.id,
      order: ({p}) => p.documents.reverse()
    };
    for (const [name, change] of Object.entries(changes)) {
      const design = Waffle.clone(p), job = Waffle.clone(set), [sheet, board, other, panel] = design.documents;
      change({p: design, set: job, sheet, board, other, panel});
      Waffle.validate(design);
      const fresh = rows(R.releaseSync(design, job, opts));
      const warm = await R.release(design, job, {...opts, cache});
      if (name === "unchanged") assert.equal(warm.stats.cached, kinds.length);
      // The job's board loses its sheet to the other board's scope. A scope of its own changes only the other board's findings.
      if (name === "siblingScope") assert.notDeepEqual(fresh.find(r => r.kind === "erc"), baseline.find(r => r.kind === "erc"));
      assert.deepEqual(rows(warm), fresh, "cached release disagrees after " + name);
    }
  }

  // ---- Zip package, the cache, preview runs ----------------------------------------
  {
    const p = project(), cache = R.createCache();
    const out = await R.release(p, "Generic fab + assembly", {date, cache});
    assert.deepEqual(out.files.map(f => f.name), ["Sensor interface-1-2026-11-19.zip"]);
    const inside = unzip(out.files[0].data).map(e => e.name);
    assert.ok(inside.includes("Sensor interface-1-2026-11-19/release.json") && inside.includes("Sensor interface-1-2026-11-19/Gerber/Sensor-interface.GTL"), inside.join());
    assert.equal(out.stats.cached, 0);
    // Same design and options: every output comes from the cache, with identical bytes.
    const again = await R.release(p, "Generic fab + assembly", {date, cache});
    assert.equal(again.stats.page, 0); assert.ok(again.stats.cached >= 6);
    assert.equal(J.sha256(again.files[0].data), J.sha256(out.files[0].data), "cached outputs are byte-identical");
    // A BOM option change regenerates only the BOM.
    const set = J.resolve(p, "Generic fab + assembly");
    set.outputs.find(o => o.kind === "bom").options.format = "html";
    const events = [];
    const prev = await R.generate(p, set, {date, cache, progress: e => e.phase === "done" && events.push(e.kind + (e.row.cached ? ":cached" : ""))});
    assert.equal(prev.stats.page, 1, JSON.stringify(prev.stats));
    assert.ok(events.includes("bom") && events.includes("gerber:cached"), events.join());
    // A board edit regenerates the board outputs but not the ERC.
    p.documents.find(d => d.kind === "pcb").items.push({id: "v-new", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: "GND"});
    const edited = await R.generate(p, set, {date, cache, progress: () => {}});
    assert.ok(edited.stats.page >= 3 && edited.stats.cached >= 1, JSON.stringify(edited.stats));
    // A cancelled preview reports its skipped work. A cancelled release cannot publish a package.
    const ac = new AbortController();
    ac.abort();
    const erc = globalThis.WaffleERC;
    let cancelled;
    try {
      globalThis.WaffleERC = {...erc, prepareCalculations() { assert.fail("A cancelled preview must not prepare ERC calculations."); }};
      cancelled = await R.generate(project(), "Everything", {date, signal: ac.signal});
    } finally { globalThis.WaffleERC = erc; }
    assert.equal(cancelled.report.ok, false);
    assert.ok(cancelled.report.outputs.length > 0);
    assert.ok(cancelled.report.outputs.every(o => o.status === "skipped" && /Cancelled/.test(o.message)));
    assert.deepEqual(cancelled.files, []);
    assert.deepEqual(cancelled.stats, {cached: 0, worker: 0, page: 0});
    await assert.rejects(R.release(project(), "Everything", {date, signal: ac.signal}), {name:"AbortError",message:"Cancelled."});
  }

  // ---- A worker that cannot start or fails an output: the page makes it, same bytes --
  {
    const p = project(), page = await R.release(p, "Generic fab + assembly", {date});
    const fake = (run, reason = "") => ({for: () => ({reason, run, setProject() {}}), cancel() {}, close() {}});
    // A worker that never started (release.js run() throws "No worker.") leaves every output to the page.
    const noStart = await R.release(p, "Generic fab + assembly", {date, worker: fake(async () => { throw Error("No worker."); }, "no file:// workers here")});
    assert.equal(noStart.stats.worker, 0); assert.match(noStart.stats.workerError, /could not start: no file:\/\/ workers here/);
    assert.equal(J.sha256(noStart.files[0].data), J.sha256(page.files[0].data), "the page fallback makes the same package");
    // An output the worker answers with an error is made again on the page, and the release is complete.
    const failing = await R.release(p, "Generic fab + assembly", {date, worker: fake(async (set, out) => ({status: "error", message: "boom in " + out.kind, files: [], warnings: []}))});
    assert.equal(failing.stats.worker, 0); assert.ok(failing.ok, "no output is left in error"); assert.match(failing.stats.workerError, /boom in/);
    assert.equal(J.sha256(failing.files[0].data), J.sha256(page.files[0].data));
    const odb = {name: "ODB++ release", folder: "", outputs: [{kind: "odb"}]};
    let called = false;
    const legacy = fake(async () => { called = true; return {status: "skipped", files: []}; });
    const cache = R.createCache(), opts = {date, worker: legacy, cache, force: true};
    const preview = odbEnabled => R.generate(p, odb, odbEnabled === undefined ? opts : {...opts, odbEnabled});
    function disabled(run, report = run.report) {
      assert.equal(report.outputs[0].status, "skipped");
      assert.match(report.outputs[0].message, /ODB\+\+ output is disabled/);
      assert.equal(run.stats.cached, 0);
      assert.equal(output(run, /\.tgz$/), undefined);
    }
    let labs;
    const prefs = globalThis.WafflePrefs;
    globalThis.WafflePrefs = {get:key => key === "butter.odb" ? labs : prefs?.get(key)};
    try {
      // ODB++ is enabled by default with no special preference or option.
      const defaultOn = await preview();
      assert.equal(defaultOn.report.outputs[0].status, "ok");
      assert.equal(sha(defaultOn, /\.tgz$/), sha(J.run(p, odb, {date}), /\.tgz$/));
      // Explicit preference opt-out or odbEnabled:false still skips cleanly.
      labs = false;
      disabled(await preview());
      const enabled = await preview(true);
      assert.equal(enabled.report.outputs[0].status, "ok");
      assert.equal(enabled.stats.cached, 1);
      assert.equal(sha(enabled, /\.tgz$/), sha(defaultOn, /\.tgz$/));
      disabled(await preview(false));
      labs = true;
      const labsEnabled = await preview();
      assert.equal(labsEnabled.stats.cached, 1);
      assert.equal(sha(labsEnabled, /\.tgz$/), sha(enabled, /\.tgz$/));
      labs = false;
      const releasedOff = await R.release(p, odb, opts);
      disabled(releasedOff, releasedOff.packages[0].report);
      labs = undefined;
      const releasedOn = await R.release(p, odb, opts);
      assert.equal(releasedOn.stats.cached, 1);
      assert.equal(sha(releasedOn, /\.tgz$/), sha(R.releaseSync(p, odb, opts), /\.tgz$/));
      assert.equal(called, false, "the file worker has no ODB++ writer");
    } finally { globalThis.WafflePrefs = prefs; }

    const sourced = {name:"Imported board",folder:"",outputs:[{kind:"gerber"},{kind:"kicad"}]};
    const provenance = [{files:[]}], F = globalThis.WaffleFabOutputs;
    let received;
    globalThis.WaffleFabOutputs = {...F, analyse(project, board, options) {
      received = options.provenance;
      return F.analyse(project, board, options);
    }};
    try {
      const generated = await R.generate(p, sourced, {...opts, provenance});
      assert.ok(generated.report.ok);
      assert.equal(received, provenance, "local Gerber receives the sidecar");
      assert.equal(generated.stats.worker, 0, "the file worker cannot receive the sidecar");
      assert.equal(generated.stats.page, 2);
      assert.equal(called, false);
      assert.equal(sha(generated, /\.GTL$/), sha(J.run(p, sourced, {date, provenance}), /\.GTL$/));
    } finally { globalThis.WaffleFabOutputs = F; }
  }

  // A cached release of unchanged native geometry must see changed retained drill artwork.
  {
    const p = Waffle.project("Retained drill drawing"), board = p.documents.find(d => d.kind === "pcb");
    board.outline = [[0,0],[20,0],[20,15],[0,15]];
    board.items = [{id:"source-hole",kind:"pad",layer:"Multi",x:5,y:5,w:1,h:1,shape:"circle",drill:.6,plated:false}];
    board.sourceDrillDrawing = {tools:[0,1].map(mark => ({mark,diameter:.6,slot:0,plated:false,hits:1}))};
    const panel = WafflePanel.create(p,{board:board.id,rows:1,cols:1,separation:"vscore",
      rails:{top:false,bottom:false},fiducials:{enabled:false},tooling:{enabled:false}});
    p.documents.push(panel);
    const set = {name:"Panel films",panel:panel.id,outputs:[{kind:"gerber",options:{readme:false}}]};
    const mark = [JSON.stringify(["source-hole","pad"]),0];
    const input = Uint8Array.of(13,46,77);
    const provenance = [{files:[{name:"original.PcbDoc",bytes:input}],
      drillDrawings:[{documentId:board.id,size:1.27,marks:[mark]}]}];
    const drill = out => sha(out,/\.GD1$/);
    const generate = opts => R.generate(p,set,opts);
    const release = opts => R.release(p,set,{...opts,preflight:{checks:[]},force:true});
    for (const run of [generate,release]) {
      const opts = {date,provenance}, cache = R.createCache();
      const first = await run({...opts,cache});
      mark[1] = 1;
      input[0] = 91;
      const changed = await run({...opts,cache}), fresh = await run(opts);
      assert.notEqual(drill(first),drill(fresh),"the changed tool symbol must affect the film");
      assert.equal(drill(changed),drill(fresh),"the same release cache must see the updated source");
      assert.deepEqual([...input],[91,46,77],"the original source bytes stay with the caller");
      mark[1] = 0;
    }
    const ordinary = {date,provenance:[],cache:R.createCache()};
    await generate(ordinary);
    assert.equal((await generate(ordinary)).stats.cached,1,"empty provenance keeps the ordinary output cache");

    const restoreWorker = require("../support/import-worker.cjs")({client:true});
    const {document,WaffleNavHost,WaffleImportReports} = globalThis;
    let hasIndexes = false, loaded = [], reads = 0;
    try {
      const folder = {hasImportIndexes:() => hasIndexes, async ensureImportReports() {
        if (hasIndexes) { loaded = provenance; reads++; }
      }};
      globalThis.document = {baseURI:"file:///application/index.html"};
      globalThis.WaffleNavHost = {project:() => p,folderProject:() => folder};
      globalThis.WaffleImportReports = {provenance:() => loaded};
      const opts = {date,provenance:[],cache:R.createCache()};
      assert.equal((await generate(opts)).stats.worker,1,"the folder runs through the translator client");
      assert.equal((await generate(opts)).stats.cached,1,"a folder without retained sources still uses the cache");
      hasIndexes = true;
      const first = await generate(opts);
      mark[1] = 1;
      const changed = await generate(opts), fresh = await generate({...opts,cache:R.createCache()});
      assert.equal(reads,3,"each indexed preview reads the retained input through the folder session");
      assert.notEqual(drill(first),drill(fresh));
      assert.equal(drill(changed),drill(fresh),"a translated release discovers current folder sources even with empty options");
      // Parameter overrides make an applied copy. The folder still belongs to
      // the authored project, even when the film writer receives that copy.
      const variant = WaffleVariants.create(p,{name:"Assembly"});
      variant.parts.unplaced = {params:{Manufacturer:"Other"}};
      const applied = await generate({...opts,variant:variant.id});
      assert.equal(reads,4);
      assert.equal(drill(applied),drill(fresh));
      const unrelated = {name:"Order notes",panel:panel.id,outputs:[{kind:"notes"}]};
      await R.generate(p,unrelated,opts);
      assert.equal((await R.generate(p,unrelated,opts)).stats.cached,1,"an output that does not use retained sources still uses the cache");
    } finally {
      Object.assign(globalThis,{document,WaffleNavHost,WaffleImportReports});
      restoreWorker();
    }
  }

  // ---- Preview keys sign only the output's inputs, and include the effective selection --
  {
    const p = project(), board = p.documents.find(d => d.kind === "pcb"), sheet = p.documents.find(d => d.kind === "schematic");
    const other = Waffle.clone(board);
    other.id = "other-board";
    for (const item of other.items) if (item.kind === "part") item.value = "Secondary placement";
    p.documents.push(other);
    const cache = R.createCache(), outputJob = (kind,options,fields) => ({name:"Cache proof",folder:"",outputs:[{kind,options}],...fields});
    const job = d => outputJob("bom",{source:"pcb",format:"csv"},{board:d.id});
    const a = await R.generate(p,job(board),{date,cache}), b = await R.generate(p,job(other),{date,cache});
    assert.notEqual(sha(a,/BOM\.csv$/),sha(b,/BOM\.csv$/),"same board names do not identify the BOM");
    assert.match(text(output(b,/BOM\.csv$/).data),/Secondary placement/);
    const panel = WafflePanel.create(p,{board:board.id,rows:1,cols:2,spacing:3,cells:{"0,1":{board:other.id}}});
    p.documents.push(panel);
    const panelJob = outputJob("gerber",{readme:false},{panel:panel.id});
    const oldPanel = await R.generate(p,panelJob,{date,cache});
    other.items.push({id:"second-board-trace",kind:"track",width:.2,layer:"Top",points:[[2,3],[7,3]],net:"EXTRA"});
    const changedPanel = await R.generate(p,panelJob,{date,cache});
    assert.notEqual(sha(oldPanel,/\.GTL$/),sha(changedPanel,/\.GTL$/),"the second board contributes panel copper");
    assert.equal(sha(changedPanel,/\.GTL$/),sha(await R.generate(p,panelJob,{date}),/\.GTL$/));
    const single = outputJob("gerber",{drill:false,readme:false},{board:board.id});
    const later = new Date(+date + 5000);
    const initial = await R.generate(p,single,{date,cache}), next = await R.generate(p,single,{date:later,cache});
    assert.notEqual(sha(initial,/\.GTL$/),sha(next,/\.GTL$/),"Gerber creation time includes seconds");
    assert.equal(sha(next,/\.GTL$/),sha(await R.generate(p,single,{date:later}),/\.GTL$/));
    const namedJob = name => ({...single,name,outputs:[{kind:"gerber",options:{profileOnly:true,pack:"{job}-{folder}.zip"}}]});
    const named = await R.generate(p,namedJob("One"),{date,cache}), renamed = await R.generate(p,namedJob("Two"),{date,cache});
    assert.notEqual(named.files[0].name,renamed.files[0].name,"file templates read the job even when the output folder does not");
    assert.match(renamed.files[0].name,/Two-\.zip$/);

    sheet.items.push({kind:"netlabel", id:"tagged", x:0, y:1, text:"Tagged", tags:["Wide"]});
    let fieldsRead = 0;
    for (let n=0;n<1000;n++) sheet.items.push({kind:"netlabel",id:"unrelated-" + n,x:n,y:0,
      get text() { fieldsRead++; return "Unrelated geometry"; }});
    const notes = outputJob("notes",{}, {board:board.id});
    const first = await R.generate(p,notes,{date,cache});
    fieldsRead = 0;
    const warmed = await R.generate(p,notes,{date,cache,worker:{for() {throw Error("A cache hit started a worker.");}}});
    assert.equal(fieldsRead,0,"a board-only cache hit leaves schematic row bodies unread");
    assert.equal(warmed.stats.cached,1);
    assert.equal(sha(warmed,/Notes\.txt$/),sha(first,/Notes\.txt$/));
  }

  // A schematic edit alone can move a tagged clearance rule onto a via.
  // The old pour no longer connects the ground vias until it is rebuilt.
  {
    const p = Waffle.project("Pour"), [sheet, board] = p.documents, defs = new Map();
    const P = WafflePolygonPour, Q = WaffleDesignQueryRecord;
    const via = (id, x, net) => ({id, kind:"via", layer:"Multi", x, y:7, net, diameter:.8, drill:.3});
    board.outline = [[0,0],[50,0],[50,40],[0,40]];
    board.items = [
      P.make([[1,1],[30,1],[30,30],[1,30]], {id:"fill", net:"GND", layer:"Top", removeDeadCopper:false}),
      via("a", 7, "GND"), via("b", 12, "GND"), via("foreign", 20, "FOREIGN")
    ];
    WaffleProjectRules.edit(p, book => {
      const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
      base.priority = 2;
      book.list.push({...base, id:"wide", name:"Wide clearance", priority:1, gap:1.4,
        scope:Q.selector("tag","Wide"), scope2:Q.selector("all")});
    });
    const label = {id:"label", kind:"netlabel", x:0, y:0, text:"OTHER"};
    sheet.items = [label, {id:"wire", kind:"wire", tags:["Wide"], points:[[0,0],[12,0]]}];
    const set = {name:"Copper", outputs:[{kind:"gerber", options:{readme:false}}]};
    const cache = R.createCache(), top = run => sha(run, /\.GTL$/);
    const airwires = () => WaffleConnectivity.inspectFull(board, defs, {project:p}).airwires.length;
    P.apply(board, defs, {project:p});
    assert.equal(airwires(), 0);
    const original = top(await R.generate(p, set, {date, cache}));
    label.text = "FOREIGN";
    assert.equal(airwires(), 1);
    const fresh = top(R.releaseSync(p, set, {date, force:true}));
    assert.notEqual(fresh, original);
    assert.equal(top(await R.release(p, set, {date, force:true, cache})), fresh, "release invalidates cached copper");
    assert.equal(top(await R.generate(p, set, {date})), fresh, "preview retains the tagged wire and net label");
    assert.equal(top(await R.generate(p, set, {date, cache})), fresh);
    sheet.items = [{...label, tags:["Wide"]}];
    assert.equal(top(await R.generate(p, set, {date, cache})), fresh, "a tagged label supplies its own net");
  }

  // Output pins select a design inside a package. They participate in the
  // same release gate even when the package itself only names Base.
  {
    const p = project(), v = WaffleVariants.create(p, {name:"Alternate"});
    const r = p.documents[0].items.find(i => i.ref === "R1");
    v.parts = {[r.link]: {alternate: {def:"deleted", value:"15k"}}};
    const set = J.save(p, {name:"Pinned order", variants:"base", outputs:[
      {kind:"bom", options:{variant:v.id}}, {kind:"pnp", options:{variant:"Alternate"}}
    ]});
    const pf = R.preflight(p, set.name), gate = pf.checks.find(c => c.id === "variants");
    assert.deepEqual(pf.targets.map(t => t.name), ["Base"]);
    assert.equal(gate.status, "fail");
    assert.equal(gate.items.length, 1, "the same alternate is checked once across outputs");
    assert.match(gate.items[0].text, /Alternate.*not in the library/);
    assert.throws(() => R.releaseSync(p, set.name, {date}), /Assembly variants/);
    await assert.rejects(R.release(p, set.name, {date}), /Assembly variants/);
    const disabled = {...set, outputs:[{kind:"pnp"}, {kind:"bom", enabled:false, options:{variant:v.id}}]};
    assert.equal(R.preflight(p, disabled).checks.find(c => c.id === "variants").status, "pass");
    delete v.parts[r.link].alternate.def;
    const run = R.releaseSync(p, set.name, {date});
    assert.equal(run.packages.length, 1);
    for (const o of run.packages[0].manifest.outputs) assert.deepEqual(o.variant, {id:v.id, name:v.name});
    assert.match(text(output(run, /RELEASE\.md$/).data), /Pick and place \(Alternate\)/);
  }

  // ---- A pinned variant is part of every assembly and ODB++ cache entry --
  {
    const p = project(), pnp = p.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "part" && i.ref === "R1");
    const lite = WaffleVariants.create(p,{name:"Lite"});
    WaffleVariants.setParts(p,lite.id,[pnp.link || pnp.id],{fitted:false});
    const set = {name:"Pinned variants",folder:"",outputs:[null,lite.id].flatMap((variant,i) =>
      ["pnp","assembly","odb"].map(kind => ({id:kind+"-"+i,kind,folder:i ? "Lite" : "Base",options:{variant}})))};
    const prefs = globalThis.WafflePrefs, cache = R.createCache(), opts = {date,cache,force:true};
    globalThis.WafflePrefs = {get:k => k === "butter.odb" ? true : prefs?.get(k)};
    try {
      const pair = await R.generate(p,set,opts);
      assert.match(text(output(pair,/Base\/Pick Place/).data),/"R1"/);
      assert.doesNotMatch(text(output(pair,/Lite\/Pick Place/).data),/"R1"/);
      assert.match(text(output(pair,/Lite\/.*Assembly-Top\.svg$/).data),/Variant Lite/);
      assert.notEqual(sha(pair,/Base\/.*\.tgz$/),sha(pair,/Lite\/.*\.tgz$/));
      assert.equal(pair.stats.cached,0);
      const released = await R.release(p,set,opts);
      assert.equal(released.stats.cached,6,"release reuses all six correct pinned outputs from its preview");
      for (const file of pair.files) {
        const packaged = released.files.find(f => f.name.endsWith("/" + file.name));
        assert.equal(J.sha256(packaged.data),J.sha256(file.data),file.name);
      }
      const sync = R.releaseSync(p,set,opts);
      assert.deepEqual(sync.files.map(f => [f.name,J.sha256(f.data)]),released.files.map(f => [f.name,J.sha256(f.data)]));
    } finally { globalThis.WafflePrefs = prefs; }
  }

  // ---- Writes during an asynchronous output cannot enter the release cache --
  {
    const p = project(), cache = R.createCache(), previous = globalThis.WaffleNavHost;
    let stamp = 0, epoch = 1;
    globalThis.WaffleNavHost = {project:()=>p,authoredRevision:()=>stamp,projectEpoch:()=>epoch};
    try {
      const set = {name:"Guarded output",outputs:[{kind:"pnp"}]};
      const worker = {for:() => ({async run() {
        stamp++;
        return {files:[{name:"Stale.csv",data:"do not publish"}]};
      }, stop() { assert.fail("Release must leave the supplied worker running."); }})};
      await assert.rejects(R.generate(p,set,{date,cache,worker}),/design changed/);
      assert.equal(cache.size,0);
      const reopened = {for:() => ({async run() { epoch++; return {files:[]}; }})};
      await assert.rejects(R.generate(p,set,{date,cache,worker:reopened}),/design changed/);
      assert.equal(cache.size,0);
    } finally { globalThis.WaffleNavHost = previous; }
  }

  // Callers without a session can edit while awaiting a release. Never publish
  // their later placements under the original approval, even if they undo the edit.
  {
    const p = project(), set = {name:"Approved placements",outputs:[{kind:"pnp"}]};
    const r = p.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "R1"), x = r.x;
    const preflight = R.preflight(p,set,{date}), cache = R.createCache();
    const original = R.releaseSync(p,set,{date,preflight});
    const restored = await R.release(p,set,{date,preflight,cache,progress({phase}) {
      if (phase === "start") r.x++;
      if (phase === "done") r.x = x;
    }});
    assert.equal(r.x,x);
    const placement = /Pick Place.*\.csv$/;
    assert.equal(sha(restored,placement),sha(original,placement));
    const warm = await R.generate(p,set,{date,cache});
    assert.equal(warm.stats.cached,1);
    assert.equal(sha(warm,placement),sha(original,placement));
    await assert.rejects(R.release(p,set,{date,preflight,progress({phase}) {
      if (phase === "start") { r.x++; p.library = flawed().library; }
    }}),/design changed/);
    assert.equal(R.preflight(p,set,{date}).checks.find(c => c.id === "drc").status,"fail");
  }

  // A cached preview cannot pass a borrowed file buffer or a transient variant
  // context to an approved release.
  {
    const p = project(), cache = R.createCache(), v = WaffleVariants.create(p,{name:"Lite"});
    const job = {name:"Preview",variants:[v.id],outputs:[{kind:"notes"},{kind:"pnp"},{kind:"gerber",options:{pack:"Fab.zip"}}]};
    for (const variants of [v.id, {id:v.id}])
      assert.throws(() => R.releaseSync(p,{...job,variants},{date}),/choose assembly variants/);
    const preflight = R.preflight(p,job,{date}), original = R.releaseSync(p,job,{date,preflight});
    const r = p.documents.find(d => d.kind === "schematic").items.find(i => i.ref === "R1");
    const preview = await R.generate(p,job,{date,cache,progress({phase,kind,files}) {
      if (kind === "gerber" && phase === "done") files[0].data[0] = 0;
      if (kind !== "notes") return;
      if (phase === "start") r.dnp = true;
      if (phase === "done") delete r.dnp;
    }});
    assert.equal(sha(preview,/Fab\.zip$/),sha(original,/Fab\.zip$/));
    output(preview,/Fab\.zip$/).data[0] = 0;
    for (let n = 0; n < 2; n++) {
      const warm = await R.release(p,job,{date,cache,preflight});
      assert.equal(warm.stats.cached,3);
      for (const file of [/Pick Place.*\.csv$/, /Fab\.zip$/]) assert.equal(sha(warm,file),sha(original,file));
      output(warm,/Fab\.zip$/).data[0] = 0;
    }
  }

  // A save can reorder parameter spellings without changing the input hash.
  // Neither the selected supplier part nor population may depend on insertion order.
  {
    const p = project(), V = WaffleVariants, lite = V.create(p, {name: "Lite"});
    const [sheet, board] = p.documents, part = board.items.find(i => i.ref === "R1");
    const key = sheet.items.find(i => i.ref === "R2").link;
    const set = {name: "Aliases", variants: [lite.id], outputs: [
      {kind: "pnp"}, {kind: "bom", options: {source: "pcb", style: "pcbway"}}
    ]};
    V.setParts(p, lite.id, [part.link], {params: {Manufacturer: "Acme"}});
    const cache = R.createCache(), opts = {date, cache, force: true};
    for (const reverse of [false, true]) {
      part.parameters = reverse ? {MPN: "AAA", "Manufacturer Part Number": "BBB"} : {"Manufacturer Part Number": "BBB", MPN: "AAA"};
      V.setParts(p, lite.id, [key], {params: reverse ? {dnp: "no", DNP: "yes"} : {DNP: "yes", dnp: "no"}});
      const warm = await R.release(p, set, opts), fresh = R.releaseSync(p, set, {date, force: true});
      assert.equal(warm.stats.cached, reverse ? 2 : 0);
      for (const file of [/Pick Place.*\.csv$/, /BOM.*\.csv$/]) assert.equal(sha(warm, file), sha(fresh, file));
      assert.match(text(output(fresh, /BOM.*\.csv$/).data), /Acme,AAA/);
      assert.doesNotMatch(text(output(fresh, /Pick Place.*\.csv$/).data), /"R2"/);
    }
  }

  // A linked placement on another board can change the selected board's population.
  {
    const p = project(), board = p.documents.find(d => d.kind === "pcb"), sibling = Waffle.clone(board);
    sibling.id = "other";
    for (const item of sibling.items) item.id = "other-" + item.id;
    p.documents.push(sibling);
    const set = {name:"Placements",board:board.id,outputs:[{kind:"pnp"}]}, cache = R.createCache();
    const csv = run => text(output(run,/Pick Place.*\.csv$/).data);
    assert.match(csv(await R.generate(p,set,{date,cache})),/"R1"/);
    const r = sibling.items.find(i => i.ref === "R1");
    r.dnp = true;
    assert.doesNotMatch(csv(await R.release(p,set,{date,cache})),/"R1"/);
    delete r.dnp;
    const lite = WaffleVariants.create(p,{name:"Lite"});
    WaffleVariants.setParts(p,lite.id,[r.link],{fitted:false});
    J.save(p,{...set,variants:[lite.id]});
    assert.doesNotMatch(csv(await R.generate(p,set.name,{date,cache})),/"R1"/);
    assert.match(csv(await R.generate(p,set.name,{date,variant:null,cache})),/"R1"/);
  }

  // Sheet exclusions, masks and schematic DNP all reach the same fabrication
  // model in standalone previews and in a release made from a warm cache.
  {
    const p = project(), sheet = p.documents.find(d => d.kind === "schematic");
    const r = sheet.items.find(i => i.ref === "R1"), cache = R.createCache();
    const set = {name:"Placement counts",outputs:[{kind:"notes"},{kind:"pnp",options:{style:"jlc"}}]};
    const notes = run => text(output(run,/Notes\.txt$/).data);
    const placement = run => text(output(run,/\.csv$/).data);
    const first = await R.generate(p,set,{date,cache});
    r.dnp = true;
    assert.notEqual(notes(await R.generate(p,set,{date,cache})),notes(first));
    delete r.dnp;
    r.parameters = {"EXCLUDE FROM BOM":"yes"};
    assert.doesNotMatch(placement(await R.generate(p,set,{date,cache})),/"R1"/);
    sheet.items.push({id:"mask",kind:"compilemask",x:-500,y:-500,w:1000,h:1000});
    Waffle.validate(p);
    const masked = await R.generate(p,set,{date,cache});
    assert.match(placement(masked),/"R1"/);
    assert.equal(placement(masked),placement(await R.release(p,set,{date,cache,force:true})));
    assert.equal(placement(masked),placement(R.releaseSync(p,set,{date,force:true})));
  }

  // A pinned ID can match a legacy alias. A scalar
  // base policy and an explicit null still select the base design.
  {
    const p = project(), r = p.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "R1");
    p.variants = [{id:"base",name:"Imported Lite",parts:{[r.link]:{fitted:false}}}];
    Waffle.validate(p);
    const set = {name:"Imported",variants:["base"],variantIds:true,outputs:[{kind:"pnp"}]};
    const named = WaffleVariants.create(p, {name:"Base"});
    assert.equal(R.targets(p, {variants:["Base"]})[0].ref, named.id);
    assert.equal(R.targets(p, {variants:"base"})[0].ref, null);
    const csv = run => text(output(run,/Pick Place.*\.csv$/).data);
    assert.doesNotMatch(csv(R.releaseSync(p,set,{date})),/"R1"/);
    J.save(p,set);
    assert.doesNotMatch(csv(await R.generate(p,set.name,{date})),/"R1"/);
    assert.match(csv(await R.generate(p,set.name,{date,variant:null})),/"R1"/);
    assert.match(csv(R.releaseSync(p,set.name,{date,variants:"base"})),/"R1"/);
  }

  // Derived repours can advance the view revision. Authored edits or replacement
  // while settling cannot produce files under the invocation's earlier revision.
  {
    const {parseGerber} = require("./gerber-compare.cjs");
    const set = {name:"While settling",folder:"{rev}",outputs:[{kind:"gerber",options:{profileOnly:true,origin:"absolute"}}]};
    const host = globalThis.WaffleNavHost, pour = globalThis.WafflePolygonPour;
    let active, view = 0, authored = 0, settled, starts;
    globalThis.WaffleNavHost = {project:() => active, authoredRevision:() => authored, revision:() => view};
    globalThis.WafflePolygonPour = {...pour, settle:() => new Promise(resolve => { settled = resolve; })};
    const verify = (result, revision, extent) => {
      assert.equal((result.report || result.record).revision,revision);
      const file = output(result,/\.GM1$/);
      assert.ok(file.name.includes(revision));
      assert.deepEqual(parseGerber(text(file.data)).bbox,[-2.05,-22.05,extent,1.05]);
      return file.data;
    };
    try {
      for (const run of [R.generate,R.release]) {
        const p = Waffle.project("Synthetic proof");
        const board = p.documents.find(d => d.kind === "pcb");
        board.outline = [[-2,-1],[21,-1],[21,22],[-2,22]];
        p.revision = "early"; active = p; starts = 0;
        const cache = R.createCache(), opts = {date,cache,preflight:{checks:[]},
          progress:e => { if (e.phase === "start") starts++; }};
        const current = run(p,set,opts);
        view++;
        settled();
        const original = verify(await current,"early",21.05);
        assert.equal(starts,1);
        assert.equal(cache.size,1);
        const warm = run(p,set,opts);
        settled();
        const cached = await warm;
        assert.deepEqual(verify(cached,"early",21.05),original);
        assert.equal(cached.stats.cached,1);

        starts = 0;
        const edited = run(p,set,opts);
        board.outline[1][0] = board.outline[2][0] = 25;
        p.revision = "newest";
        authored++;
        settled();
        await assert.rejects(edited,/design changed/);
        assert.equal(starts,0);
        assert.equal(cache.size,1);

        const retried = run(p,set,opts);
        settled();
        verify(await retried,"newest",25.05);
        assert.equal(starts,1);
        assert.equal(cache.size,2);

        cache.clear(); starts = 0;
        const stale = run(p,set,opts);
        active = Waffle.project("Replacement");
        settled();
        await assert.rejects(stale,/design changed/);
        assert.equal(starts,0);
        assert.equal(cache.size,0);
      }
      globalThis.WafflePolygonPour = {...pour, settle(_board, _defs, {signal}) {
        return new Promise((_resolve, reject) => signal.addEventListener("abort",
          () => reject(Object.assign(Error("Cancelled."), {name:"AbortError"})), {once:true}));
      }};
      for (const run of [R.generate,R.release]) {
        const ac = new AbortController(), cache = R.createCache();
        const pending = run(active,set,{date,cache,signal:ac.signal,preflight:{checks:[]},
          progress() { assert.fail("Cancelled settlement must not start an output."); }});
        ac.abort();
        await assert.rejects(pending,{name:"AbortError",message:"Cancelled."});
        assert.equal(cache.size,0);
      }
    } finally { globalThis.WaffleNavHost = host; globalThis.WafflePolygonPour = pour; }
  }

  // Distinct selectors can resolve to the same package path. Reject the whole
  // release before generating even the first file, including forced releases.
  {
    const job = {name:"Assembly", outputs:[{kind:"bom"}]};
    for (const names of [["Base"], ["A/B", "A-B"], ["Lite"]]) {
      const p = project();
      const [firstVariant] = names.map(name => WaffleVariants.create(p, {name}));
      const variants = names[0] === "Lite" ? [firstVariant.id, firstVariant.name] : "all";
      const opts = {date, variants, force:true};
      const collision = /package|destination|duplicate|same path/i;
      assert.throws(() => R.releaseSync(p, job, opts), collision);
      let starts = 0;
      await assert.rejects(R.release(p, job, {...opts, progress(e) { if (e.phase === "start") starts++; }}), collision);
      assert.equal(starts, 0);
    }
  }

  // ---- Per-variant release: one package per variant ---------------------------------
  {
    const p = project(), lite = WaffleVariants.create(p, {name: "Lite"});
    const r1 = p.documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part" && i.ref === "R1");
    const job = {name: "Assy", outputs: [{kind: "gerber"}, {kind: "bom", options: {format: "csv"}}, {kind: "pnp"}]};
    const before = R.releaseSync(p, job, {date, variants:"all"}).record;
    WaffleVariants.setParts(p, lite.id, [r1.link || r1.id], {fitted: false});
    const cache = R.createCache();
    const out = await R.release(p, job, {date, variants: "all", cache});
    const base = R.compare(before, out.record, {variant:"Base"});
    assert.deepEqual(base.bom.removed, []);
    assert.ok(!base.files.changed.some(f => /Pick Place/.test(f.path)));
    for (const diff of [R.compare(before, out.record, {variant:"Lite"}), R.compare(before, out.record)]) {
      assert.ok(diff.bom.removed.some(row => row.ref.includes("R1")), "history includes Lite's unfitted R1");
      assert.ok(diff.files.changed.some(f => /Pick Place/.test(f.path)), "history includes Lite's changed placement file");
    }
    assert.throws(() => R.compare(before, out.record, {variant:"Unknown"}), /variant|Unknown/i);
    assert.deepEqual(out.record.packages.map(pkg => pkg.variantId), [null, lite.id]);
    assert.deepEqual(out.packages.map(x => x.name), ["Sensor interface-1-Base-2026-11-19", "Sensor interface-1-Lite-2026-11-19"]);
    const pick = (pkg, re) => out.files.find(f => f.name.startsWith(pkg + "/") && re.test(f.name));
    const [b, l] = out.packages.map(x => x.name);
    assert.equal(J.sha256(pick(b, /\.GTL$/).data), J.sha256(pick(l, /\.GTL$/).data), "copper is the same in every variant");
    assert.ok(out.stats.cached >= 1, "the Lite package reuses the base Gerbers");
    const onlyGerber = {name:"Fabrication",folder:"",outputs:[{kind:"gerber"}]};
    const baseFab = await R.generate(p,onlyGerber,{date,variant:null}), liteFab = await R.generate(p,onlyGerber,{date,variant:lite.id});
    const fingerprints = run => run.files.map(f => [f.name,J.sha256(f.data)]);
    assert.deepEqual(fingerprints(baseFab),fingerprints(liteFab),"fit-only variants do not alter even uncached fabrication notes");
    assert.ok(!text(pick(l, /Pick Place/).data).includes('"' + r1.ref + '"'), "the not-fitted part leaves the Lite pick and place");
    assert.ok(text(pick(b, /Pick Place/).data).includes('"' + r1.ref + '"'));
    assert.equal(JSON.parse(text(pick(l, /release\.json$/).data)).variant.name, "Lite");
    // Older records have only the display name. Newer records survive a rename.
    const legacy = Waffle.clone(before);
    for (const pkg of legacy.packages) delete pkg.variantId;
    assert.deepEqual(R.compare(legacy, out.record).bom, R.compare(before, out.record).bom);
    WaffleVariants.rename(p, lite.id, {name:"Compact"});
    const renamed = R.releaseSync(p, job, {date, variants:"all"}).record;
    assert.equal(renamed.packages[1].variant, "Compact");
    assert.equal(renamed.packages[1].variantId, lite.id);
    assert.deepEqual(R.compare(before, renamed, {variant:lite.id}).bom.removed.map(r => r.ref), ["R1"]);
    const vc = R.preflight(p, {name: "x", outputs: [{kind: "bom"}]}, {variants: "all"}).checks.find(c => c.id === "variants");
    assert.equal(vc.status, "pass", JSON.stringify(vc));
    lite.parts.ghost = {fitted: false};
    assert.equal(R.preflight(p, {name: "x", outputs: [{kind: "bom"}]}, {variants: "all"}).checks.find(c => c.id === "variants").status, "warn", "stale variant entries warn");
  }

  // Both filenames normalize to BOM-{}.csv. Match the surviving path first.
  {
    const p = project(), lite = WaffleVariants.create(p, {name:"Lite"});
    const job = {name:"Two BOMs", revision:"1", variants:[lite.id],
      outputs:["BOM-1", "BOM-Lite"].map(name => ({kind:"bom", options:{name}}))};
    const before = R.releaseSync(p, job, {date}).record;
    job.outputs.shift();
    const after = R.releaseSync(p, job, {date}).record;
    const {files} = R.compare(before, after);
    assert.ok(files.same.includes("BOM/BOM-Lite.csv"));
    assert.deepEqual(files.removed.map(f => f.path), ["BOM/BOM-1.csv"]);
    assert.deepEqual(files.added, []);
  }

  // ---- Compare two releases ------------------------------------------------------
  {
    const {p, rec} = first, before = JSON.parse(JSON.stringify(p));
    const c1 = p.documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part" && /^C/.test(i.ref));
    c1.value = "22uF";
    for (const d of p.documents) for (const i of d.items) if (i.kind === "part" && i.ref === c1.ref) i.value = "22uF";
    p.revision = "2";
    const second = await R.release(p, "JLCPCB order", {date: new Date(Date.UTC(2026, 10, 20)), overrides: [{check: "drc", reason: "Still fine"}], force: true});
    const cmp = R.compare(rec, second.record, {before, after: p});
    assert.ok(cmp.files.changed.some(f => /BOM-/.test(f.path)), JSON.stringify(cmp.files));
    assert.ok([...cmp.files.same, ...cmp.files.datesOnly].some(f => /Gerber\.zip$/.test(f)), "the Gerber zip only differs in its dates: " + JSON.stringify(cmp.files));
    assert.ok(!cmp.files.changed.some(f => /Gerber|CPL-/.test(f.path)), "copper and placement did not change");
    assert.ok(cmp.notes.some(n => /only in dates/.test(n)));
    assert.equal(cmp.files.added.length + cmp.files.removed.length, 0, JSON.stringify(cmp.files));
    assert.deepEqual(cmp.bom.changed.map(c => [c.ref, c.fields.join()]), [[c1.ref, "comment"]]);
    assert.equal(cmp.design, null, "no diff engine loaded here");
    assert.ok(cmp.notes.some(n => /diff engine/.test(n)));
  }

  // ---- Synchronous release (MCP) makes the same package; groups; BOM cost ---------------
  {
    const p = project(), opts = {date, overrides: [{check: "bom", reason: "starter parts"}]};
    const a = await R.release(p, "Generic fab + assembly", opts), b = R.releaseSync(p, "Generic fab + assembly", opts);
    assert.deepEqual(b.files.map(f => f.name), a.files.map(f => f.name));
    assert.deepEqual(b.files.map(f => J.sha256(f.data)), a.files.map(f => J.sha256(f.data)), "release and releaseSync write the same bytes");
    for (const k of J.ORDER) assert.equal(J.GROUPS.filter(g => g.kinds.includes(k)).length, 1, k + " is in exactly one group");
    p.documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part" && i.ref === "R1").parameters = {"Unit Price": "$0.012"};
    for (const d of p.documents) for (const i of d.items) if (i.kind === "part" && i.ref === "R1") i.parameters = {...(i.parameters || {}), "Unit Price": "$0.012"};
    const cost = J.run(p, {name: "C", folder: "", outputs: [{kind: "bomcost", options: {boards: 10, format: "csv", currency: "USD"}}]}, {date});
    const row = cost.report.outputs[0], csv = text(cost.files[0].data);
    assert.equal(cost.files[0].name, "Reports/Sensor interface BOM cost.csv");
    assert.match(row.summary, /^total 0\.1200 USD for 10 boards, 1\/\d+ lines priced$/, row.summary);
    assert.ok(row.warnings.some(w => /no unit price/.test(w)));
    assert.match(csv, /^Designators,Comment,MPN,Per board,Quantity,Unit price \(USD\),Extended \(USD\)\r\n/);
  }

  // ---- The Release client and worker share one ordered module inventory ------------
  {
    assert.equal(R.WORKER_GLOBALS, globalThis.WaffleReleaseWorkerModules);
    const workerDir = path.dirname(require.resolve("../../app/packages/fab-outputs/release-worker.js"));
    const manifest = new Map(R.WORKER_GLOBALS);
    assert.equal(manifest.size, R.WORKER_GLOBALS.length);
    assert.equal(new Set(manifest.values()).size, manifest.size);
    assert.equal(manifest.get("WaffleFabPresetsJLCPCB"), "./presets/jlcpcb.js");
    const profiles = [...manifest.keys()].filter(name => /^WaffleFabPresets/.test(name) || name === "WaffleFabProfiles");
    assert.deepEqual(profiles, ["WaffleFabPresets", "WaffleFabPresetsJLCPCB", "WaffleFabProfiles"]);
    for (const [, f] of R.WORKER_GLOBALS) assert.ok(fs.existsSync(path.resolve(workerDir, f)), f);
  }

  // A pooled file worker retains the project across job renames.
  {
    const vm = require("node:vm"), p = project(), cache = R.createCache();
    const scope = vm.createContext({WaffleOutputJobs:J, self:{}, importScripts() {}});
    vm.runInContext(fs.readFileSync(require.resolve("../../app/packages/fab-outputs/release-worker.js"), "utf8"), scope);
    await scope.self.onmessage({data:{type:"project", project:p}});
    const worker = {for:() => ({run:(set, out, opts) => scope.WaffleReleaseWorker.run({set, out, opts})})};
    for (const name of ["Before", "After"]) {
      const set = {name, folder:"Test", outputs:[{kind:"pnp", options:{name:"{job}-Pick.csv"}}]};
      const preview = await R.generate(p, set, {date, worker, cache});
      assert.equal(preview.stats.worker, 1);
      assert.equal(preview.files[0].name, "Test/Assembly/" + name + "-Pick.csv");
    }
  }

  // The worker as a browser starts it, with nothing but the modules of its own list: two pours of a net,
  // each with holes over the other's copper. The round hole is the one joined to its outline.
  {
    const vm = require("node:vm"), p = Waffle.project("Overlapping pours"), board = p.documents.find(d => d.kind === "pcb");
    const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
    const circle = Array.from({length: 16}, (_, i) => [12 + Math.cos(i * Math.PI / 8), 12 - Math.sin(i * Math.PI / 8)]);
    board.outline = rect(0, 0, 30, 30);
    board.pcbDrawing = {annotations: {}, pours: [
      WafflePCBPours.region([rect(2, 2, 20, 20), circle], "Top", "GND", {arcs: [1, 0, 8, 12, 12, 1, 8, 16, 12, 12]}),
      WafflePCBPours.region([rect(10, 10, 28, 28), rect(16, 16, 18, 18).reverse(), rect(11, 17, 12, 18).reverse()], "Top", "GND")]};
    const scope = vm.createContext({ArrayBuffer, Uint8Array, DataView, TextEncoder, TextDecoder, atob, btoa, crypto: globalThis.crypto, performance});
    const entry = require.resolve("../../app/packages/fab-outputs/release-worker.js"), posted = [];
    const load = file => vm.runInContext(fs.readFileSync(file, "utf8"), scope, {filename: file});
    Object.assign(scope, {self: scope, postMessage: m => posted.push(m), importScripts: (...names) => names.forEach(name => load(path.resolve(path.dirname(entry), name)))});
    load(entry);
    const send = async data => { await scope.onmessage({data}); return posted.pop(); };
    const names = R.WORKER_GLOBALS.map(([name]) => name);
    assert.deepEqual([...(await send({type: "init", globals: names})).globals], names);
    await send({type: "project", project: p});
    const {result, error} = await send({type: "run", id: 1, set: {name: "Films", board: board.id}, out: {kind: "gerber", enabled: true, options: {origin: "absolute"}}, opts: {date: date.toISOString()}});
    assert.equal(error, undefined);
    const {parseGerber, rasterize} = require("./gerber-compare.cjs"), {shapes} = parseGerber(text(output(result, /\.GTL$/).data));
    const lit = (x, y) => rasterize(shapes, {x0: x - .005, y0: -y - .005, w: 1, h: 1, s: .01})[0];
    assert.deepEqual([lit(12, 12), lit(17, 17), lit(11.5, 17.5), lit(5, 5), lit(25, 5)], [1, 1, 1, 1, 0], "neither pour's hole erases the other's copper");
  }

  // ---- The DFM gate uses the selected Gerber outputs' mask openings ------------------
  {
    require("../../app/packages/pcb-stackup/viastack.js");
    require("../../app/packages/dfm-dfa/dfm.js");
    const {parseGerber} = require("./gerber-compare.cjs");
    const p = Waffle.project("Mask policy"), board = Waffle.sheet("pcb", "Board");
    board.fabPreset = {id: "jlcpcb-2l"};
    board.outline = [[0, 0], [26, 0], [26, 24], [0, 24]];
    const via = {id:"via", kind:"via", layer:"Multi", fromLayer:"Top", toLayer:"Bottom", x:8, y:10,
      diameter:.7, drill:.3, net:"SIG", tent:{top:false, bottom:true}};
    board.items = [via, ...["Silk", "Bottom silk"].map((layer, i) => ({
      id:i ? "bottom" : "top", kind:"graphic", width:.16, layer, points:[[7.3, 10.62], [8.7, 10.62]]
    }))];
    p.documents = [board];
    const film = (label, maskExpansion, opts = {}) => ({label, folder:label, kind:"gerber", options:{
      maskExpansion, units:"mm", origin:"absolute", overrideExpansions:true, drill:false, readme:false, ...opts
    }});
    const job = (...outputs) => ({name:"Mask jobs", board:board.id, folder:"", outputs,
      gates:{drc:false, erc:false, bom:false, variants:false, placeholders:false, git:false}});
    const gateOf = set => R.preflight(p, set).checks.find(row => row.id === "dfm");
    const standalone = () => WaffleDFM.headless({document_id:board.id, checks:["silkPad"]}, {project:() => p}).issues;
    const readFilm = (release, ext) => parseGerber(text(output(release, new RegExp("\\." + ext + "$")).data));
    const small = film("Small", .03), large = film("Large", .26);
    assert.equal(gateOf(job(small)).status, "pass");
    assert.deepEqual(standalone().map(i => i.id), ["top"], "with no job set the open top takes the export's default 0.1016 mm expansion");
    const released = R.releaseSync(p, job(large), {date});
    const gate = gateOf(job(large)), manifest = released.packages[0].manifest.gates.find(row => row.id === "dfm");
    assert.equal(manifest.status, "warn");
    assert.equal(manifest.summary, gate.summary);
    assert.deepEqual(gate.items.map(i => i.target.id), ["top"]);
    assert.match(gate.items[0].text, /overlaps the mask opening/);
    const [mask] = readFilm(released, "GTS").flashes, [stroke] = readFilm(released, "GTO").shapes;
    assert.equal(mask.ap.params[0], 1.22);
    assert.ok(Math.abs(Math.abs(mask.y - stroke.y1) - mask.shapes[0].r - stroke.r + .07) < 1e-9);
    assert.equal(readFilm(R.releaseSync(p, job(small), {date}), "GTS").flashes[0].ap.params[0], .76);

    const multiple = gateOf(job(small, large, film("Inches", .26, {units:"in"}),
      {...film("Disabled", .26), enabled:false}, film("No top mask", .26, {layers:{GTS:false}}),
      film("No top legend", .26, {layers:{GTO:false}}), film("Outline", .26, {profileOnly:true})));
    assert.equal(multiple.items.length, 1, "same physical overlap yields one row across outputs");
    assert.match(multiple.items[0].text, /Gerber outputs: Large, Inches\.$/);

    via.maskExpansion = .26;
    assert.equal(standalone()[0].id, "top");
    assert.match(gateOf(job(small)).items[0].text, /overlaps the mask opening/);
    delete via.maskExpansion;
    delete via.tent;
    assert.equal(gateOf(job(small)).status, "pass", "the job's default tents inherited vias");
    assert.deepEqual(gateOf(job(film("Opened", .26, {tentVias:false}))).items.map(i => i.target.id), ["top", "bottom"]);
    assert.deepEqual(standalone(), [], "stand-alone DFM tents the via as the export's default does");
    p.outputJobs = [job(film("Opened", .26, {tentVias:false}))];
    assert.deepEqual(standalone().map(i => i.id), ["top", "bottom"], "stand-alone DFM reads the board's own Gerber output settings");
    // A set for another board is not read; one that cannot be resolved is noted and passed over.
    const own = job(film("Opened", .26, {tentVias:false}));
    p.outputJobs = [{...own, name:"Stale", board:"gone-board"}, {name:"Empty"}, {...own, name:"Panel", board:undefined, panel:"P1"}, own];
    const past = WaffleDFM.headless({document_id:board.id, checks:["silkPad"]}, {project:() => p});
    assert.deepEqual(past.issues.map(i => i.id), ["top", "bottom"], "stand-alone DFM reads the board's own set past the others");
    assert.deepEqual(past.notes, ["Mask openings pass over the output job set “Panel”: The project has no panel P1."]);
    delete p.outputJobs;
    via.ipc4761 = "I";
    via.ipcSides = "top";
    const opened = film("IPC", .26);
    assert.deepEqual(gateOf(job(opened)).items.map(i => i.target.id), ["bottom"]);
    assert.deepEqual(readFilm(R.releaseSync(p, job(opened), {date}), "GTS").flashes, []);
    delete via.ipc4761;
    delete via.ipcSides;
    for (const silk of board.items.slice(1)) for (const point of silk.points) point[1] = 10;
    const scope = (kind, value) => WaffleDesignQueryRecord.selector(kind, value);
    WaffleRules.store(board, p, WaffleRules.normalize({list:[
      {id:"top", type:"solderMask", name:"Top tent", enabled:true, priority:1, scope:scope("layer", "Top"), expansion:.04, tentTop:true},
      {id:"fallback", type:"solderMask", name:"Open fallback", enabled:true, priority:2, scope:scope("all"), expansion:.02, tentBottom:false}
    ]}));
    assert.deepEqual(standalone().map(i => i.id), ["bottom"]);
    for (const units of ["mm", "in"]) {
      const scoped = job(film("Scoped", .03, {overrideExpansions:false, units}));
      assert.deepEqual(gateOf(scoped).items.map(i => i.target.id), ["bottom"]);
      const run = R.releaseSync(p, scoped, {date});
      assert.deepEqual(readFilm(run, "GTS").flashes, []);
      const [bottom] = readFilm(run, "GBS").flashes;
      assert.ok(Math.abs(bottom.shapes[0].r * 2 - .74) < .000026, units + " bottom face uses the fallback's 0.02 mm expansion");
    }

    // The two faces of a through pad use their own applicable rules too.
    board.items[0] = {id:"pad", kind:"pad", number:"1", layer:"Multi", shape:"round", x:8, y:10, w:1, h:1, drill:.4, net:"SIG"};
    WaffleRules.store(board, p, WaffleRules.normalize({list:[
      {id:"top", type:"solderMask", name:"Top expansion", enabled:true, priority:1, scope:scope("layer", "Top"), expansion:.05},
      {id:"bottom", type:"solderMask", name:"Bottom expansion", enabled:true, priority:2, scope:scope("layer", "Bottom"), expansion:.20}
    ]}));
    const scopedPad = R.releaseSync(p, job(film("Through pad", .03, {overrideExpansions:false})), {date});
    assert.equal(readFilm(scopedPad, "GTS").flashes[0].ap.params[0], 1.1);
    assert.equal(readFilm(scopedPad, "GBS").flashes[0].ap.params[0], 1.4);

    // A stroke at the corner is inside the plotted square, outside a rounded radius offset.
    board.items = [
      {id:"land", kind:"pad", number:"1", layer:"Top", shape:"rect", x:10, y:10, w:1, h:1, net:"SIG"},
      {id:"legend", kind:"graphic", layer:"Silk", width:.16, points:[[11.19, 11.19], [11.3, 11.19]]}
    ];
    const corner = job(film("Corner", .7));
    assert.deepEqual(gateOf(corner).items.map(i => i.target.id), ["legend"]);
    const square = readFilm(R.releaseSync(p, corner, {date}), "GTS").flashes[0];
    assert.deepEqual(square.ap.params, [2.4, 2.4]);
    assert.equal(gateOf(job(film("Smaller corner", .1))).status, "pass");

    // A rotated secondary board contributes Gerber artwork and targets its own document.
    const primary = Waffle.sheet("pcb", "Primary");
    primary.outline = board.outline;
    primary.fabPreset = board.fabPreset;
    p.documents.unshift(primary);
    board.items = [via, {id:"secondary-legend", kind:"graphic", width:.16, layer:"Silk", points:[[7.3, 10.62], [8.7, 10.62]]}];
    via.tent = {top:false, bottom:true};
    const panel = WafflePanel.create(p, {board:primary.id, rows:1, cols:2, alternate:"cols", separation:"vscore", cells:{"0,1":{board:board.id}}});
    p.documents.push(panel);
    const panelJob = output => ({...job(output), board:undefined, panel:panel.id});
    const secondary = gateOf(panelJob(large)).items;
    assert.deepEqual(secondary.map(i => [i.target.doc, i.target.id]), [[board.id, "secondary-legend"]]);
    assert.equal(gateOf(panelJob(small)).status, "pass");
  }

  // ---- Gerber thumbnail (DOM-free part of release-preview.js) ------------------------
  {
    const out = J.run(project(), {name: "G", folder: "", outputs: [{kind: "gerber"}]}, {date});
    const gtl = text(out.files.find(f => /\.GTL$/.test(f.name)).data), svg = WaffleReleasePreview.gerberSVG(gtl);
    assert.match(svg, /^<svg [^>]*viewBox="[-\d. ]+"/); assert.ok((svg.match(/<(path|circle|rect)/g) || []).length >= 10, "draws the pads and tracks, not just one shape");
    assert.ok(!/[<>"']\s*on\w+=|<script/i.test(svg), "no script in the thumbnail");
    assert.equal(WaffleReleasePreview.gerberSVG("not gerber"), "");
    const rows = WaffleReleasePreview.csvRows('a,"b,c",d\r\n1,"2 ""x""",3\r\n', 5);
    assert.deepEqual(rows, [["a", "b,c", "d"], ["1", '2 "x"', "3"]]);
  }
  // Loading a folder's frozen revision chunks does not change the working design.
  {
    for (const m of ["source-file", "sexpr", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "revisions"])
      require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
    const p = project(), set = {name:"History", outputs:[{kind:"pnp"}, {kind:"bom"}]};
    WaffleRevisions.freeze(p, {letter:"A"});
    const store = p.revisionStore;
    delete p.revisionStore;
    const opts = {date, cache:R.createCache(), preflight:R.preflight(p, set, {date})};
    const cold = await R.release(p, set, opts);
    const warm = await R.release(p, set, {...opts, progress() { p.revisionStore = store; }});
    assert.equal(p.revisionStore, store);
    assert.equal(R.designHash(p), cold.record.designHash);
    assert.equal(warm.record.id, cold.record.id);
    assert.equal((await R.release(p, set, opts)).stats.cached, 2);
  }

  console.log("PASS release: names, migration, vendor bundles, pre-flight + overrides, manifest, zip, cache, variants, compare, worker list, thumbnails");
});
