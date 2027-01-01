"use strict";
// Census: is everything a source file holds accounted for after import?
//
// The end-to-end suite compares what it knows to look for: copper, pads, nets, placement, the
// outline, outputs. A property nobody thought to compare is not in any of those rows, so an
// importer that never reads it passes. The census turns the question round. It starts from the
// source: an independent reader lists every object and every field the file holds (census-<format>.cjs,
// no app code), and each one must then be accounted for in exactly one of three ways:
//
//   held      the imported model holds it (the census locates it there and compares the value);
//   reported  the Import Report says it was approximated or dropped, so the user is told, and
//             census-reported.json has as many for the fixture: telling the user is not enough for a loss nobody
//             has agreed to;
//   outside   the census table declares it outside a design's meaning, with a written reason
//             (an editor window position, a cache the tool rebuilds).
//
// Anything else fails, in one of two ways that the rows keep apart:
//
//   lost      the census looked for it and the model does not hold it (or holds another value), and
//             the Import Report says nothing. This is proven.
//   unmapped  the census has no check for this field, so nothing has looked. It may be held, lost or
//             fit for an outside reason; it fails until somebody writes the check or the reason.
//
// A field whose object was not found is counted once, on the object's row; on its own row it is
// "unplaced" and does not fail a second time. The Import Report packs references past the first
// 256 of a kind; census-report.cjs unpacks them, so read the report through it.
//
// A census module exports
//   FIXTURES                    [{id, files:[repository-relative paths], translator?}]
//   census(files)               -> [{kind, id, fields:{name: value}}]   files: [{name, bytes}]
//   account(entries, imported, files) -> [{id, pass, gating, metric, detail}]
// where imported is WaffleTranslators.import's result ({model, report, provenance}). Row ids are
// "<kind>" for the objects of a kind and "<kind>.<field>" for one field of them, with metric
// {source, held, reported, outside, lost, unmapped?, unplaced?} and the first failing ones in detail.
// A row passes when lost and unmapped are both zero.
//
//   node tests/e2e/census.cjs [--tier fast|full] [--cache DIR] [--verbose] [--json OUT] [--update-known] [--only FORMAT|FIXTURE ...]
// Exit status 1 when a gating row fails that census-known-failures.json does not list, or a listed
// one now passes or loses more or less; the same for a reported loss and census-reported.json. --update-known rewrites both
// lists from this run (--tier full with every fixture cached): read the difference before committing it.
// A loss of something the model has a place for is a fault to fix, not a line to add. Prepare app assets first with python3 scripts/prepare-assets.py.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const root = path.join(__dirname, "../..");

const FORMATS = ["kicad", "altium", "eagle", "easyeda", "kicad-sch", "altium-sch"];
// The design formats that Waffle imports without a census, and why.
const WITHOUT = {"altium-dblib": "A database library draws nothing. It names the table and the columns where parts are listed, and the Altium libraries with their drawings, which the Altium census covers. tests/library/library-l3-importers.cjs checks what the links give.",
  orcad: "Open: its census comes with the import of hierarchical blocks, which decides what Capture shows for a part. Until then tests/formats/import-orcad.cjs compares its nets with Capture's own netlists, and nothing says what else the import loses."};
const uncovered = translators => translators.filter(t => t.group === "design" && t.adapter?.import && !FORMATS.includes(t.id) && !WITHOUT[t.id]).map(t => t.id);
const defaultCacheDir = () => path.join(typeof os.homedir === "function" ? os.homedir() : os.tmpdir(), ".cache/waffle/altium-fidelity");
const CORPUS_FORMAT = {
  kicad: {translator: "kicad"},
  altium: {translator: "altium", library: /\.pcblib$/i},
  "kicad-sch": {translator: "kicad", ext: /\.kicad_sch$/i},
  "altium-sch": {translator: "altium", ext: /\.schdoc$/i, library: /\.schlib$/i},
};

function cachedCorpusFixtures(format, {tier = "fast", cacheDir = defaultCacheDir()} = {}) {
  if (tier !== "full") return [];
  const spec = CORPUS_FORMAT[format];
  if (!spec) return [];
  const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, "corpus.json"), "utf8")).projects;
  const altium = new Map(JSON.parse(fs.readFileSync(path.join(root, "tests/altium-fidelity/fixtures.json"), "utf8")).projects.map(p => [p.id, p]));
  const out = [];
  for (const entry of corpus) {
    const p = entry.fixtures === "altium-fidelity" ? {translator: "altium", ...altium.get(entry.id)} : entry;
    if (p.translator !== spec.translator) continue;
    const rawItems = p.translator === "altium"
      ? (p.assets || []).flatMap(a => a.members || [a])
      : (p.files || []);
    const names = rawItems
      .filter(m => m.role === "source")
      .map(m => path.basename(m.path || decodeURIComponent(new URL(m.url).pathname)));
    const libraries = names.filter(name => /\.(sch|pcb)lib$/i.test(name));  // imported on their own, as a library is
    const add = (id, files) => { if (files.length) out.push({id, translator: p.translator, absFiles: files.map(name => path.join(cacheDir, p.id, p.revision, name))}); };
    add(p.id, names.filter(name => !libraries.includes(name) && (!spec.ext || spec.ext.test(name))));
    if (spec.library && libraries.some(name => spec.library.test(name))) add(p.id + "-libraries", libraries);
  }
  return out;
}

function main(argv) {
  require("./modules.cjs").load(root);

  // The report reader must unpack a grouped reference, or a board with more than 256 parts reads as
  // one that lost the rest. No vendored fixture is that large, so it is checked here.
  {
    const got = require("./census-report.cjs").references({references:[{source:{file:"f", object:"a#0"}, id:"x"},
      {source:{file:"f"}, grouped:true, objects:[{prefix:"a#", first:1, last:3, width:0}, "b"], ids:["p", "q", "r", "s"]}]});
    if (got.map(r => r.object + "=" + r.id).join(" ") !== "a#0=x a#1=p a#2=q a#3=r b=s") throw Error("census-report.cjs no longer unpacks grouped report references.");
  }

  const args = argv.slice(), flag = (name, def = null) => { const i = args.indexOf(name); return i < 0 ? def : args.splice(i, 2)[1]; };
  const tier = flag("--tier", "fast");
  if (tier !== "fast" && tier !== "full") { console.error("Unknown --tier: " + tier); process.exit(2); }
  const cacheDir = path.resolve(flag("--cache", defaultCacheDir()));
  const jsonOut = flag("--json"), verbose = args.includes("--verbose") && !!args.splice(args.indexOf("--verbose"), 1);
  const update = args.includes("--update-known") && !!args.splice(args.indexOf("--update-known"), 1);
  const only = args[0] === "--only" ? new Set(args.slice(1)) : null;
  const knownFile = path.join(__dirname, "census-known-failures.json"), knownList = JSON.parse(fs.readFileSync(knownFile, "utf8"));
  const known = knownList.failures;
  if (update && (only || tier !== "full")) { console.error("--update-known rewrites the whole list; run it with --tier full and without --only."); process.exit(2); }
  const reportedFile = path.join(__dirname, "census-reported.json"), reportedList = JSON.parse(fs.readFileSync(reportedFile, "utf8")), found = {};

  let status = 0, skipped = 0;
  for (const id of uncovered(JSON.parse(fs.readFileSync(path.join(root, "app/translators.json"), "utf8")))) {
    status = 1;
    console.log("FAIL  " + id + ": Waffle imports this design format, and no census says what the import loses. Write census-" + id + ".cjs, or a reason in WITHOUT.");
  }
  const reports = [];
  for (const format of FORMATS) {
    const Census = require("./census-" + format + ".cjs");
    const fixtures = [
      ...Census.FIXTURES.map(f => ({...f, absFiles: f.files.map(rel => path.join(root, rel))})),
      ...cachedCorpusFixtures(format, {tier, cacheDir}),
    ];
    for (const fixture of fixtures) {
      if (only && !only.has(format) && !only.has(fixture.id)) continue;
      if (fixture.absFiles.some(f => !fs.existsSync(f))) {
        skipped++;
        console.log("SKIP  " + format + " " + fixture.id + " (not cached in " + cacheDir + ")");
        continue;
      }
      const files = fixture.absFiles.map(f => ({name:path.basename(f), bytes:new Uint8Array(fs.readFileSync(f))}));
      let rows;
      try {
        const imported = WaffleTranslators.import(files, {name:fixture.id, source_rules:"use", ...(fixture.translator ? {translator:fixture.translator} : {})});
        rows = Census.account(Census.census(files), imported, files);
      } catch (error) {
        rows = [{id:"census", pass:false, gating:true, metric:{error:String(error?.stack || error).split("\n").slice(0, 2).join(" | ").slice(0, 300)}, detail:[]}];
      }
      const lines = [];
      let failed = false;
      for (const r of rows) {
        const k = known.find(k => k.fixture === fixture.id && k.check === r.id);
        const same = k && (k.lost || 0) === (r.metric.lost || 0) && (k.unmapped || 0) === (r.metric.unmapped || 0);
        const tag = !r.gating ? "info" : r.pass ? (k ? "FIXED" : "ok") : same ? "known" : "FAIL";
        if (tag === "FAIL" || tag === "FIXED") failed = true;
        if (tag === "ok" || tag === "known" && !verbose) continue;  // known losses are listed with --verbose
        lines.push("  " + tag.padEnd(5) + " " + r.id.padEnd(44) + " " + JSON.stringify(r.metric).slice(0, 200));
        if (tag === "FAIL" || tag === "known") for (const d of (r.detail || []).slice(0, 4)) lines.push("          " + String(d).slice(0, 200));
        if (k && !r.pass) lines.push("          known: " + k.bug);
        if (tag === "FIXED") lines.push("          now passes; remove it from tests/e2e/census-known-failures.json");
      }
      const name = format + "/" + fixture.id, was = reportedList.losses[name] || {}, now = found[name] = Object.fromEntries(rows.filter(r => r.metric.reported).map(r => [r.id, r.metric.reported]).sort());
      for (const id of new Set([...Object.keys(was), ...Object.keys(now)])) if (was[id] !== now[id]) {
        failed = true;
        lines.push("  LOSS  " + id.padEnd(44) + " the import says it does not keep " + (now[id] || 0) + " of these; census-reported.json has " + (was[id] || 0));
      }
      const gating = rows.filter(r => r.gating);
      const listed = rows.filter(r => r.gating && !r.pass && known.some(k => k.fixture === fixture.id && k.check === r.id));
      const proven = listed.filter(r => r.metric.lost > 0 || r.metric.error).length;
      console.log((failed ? "FAIL" : "ok  ") + "  " + format + " " + fixture.id + " (" + gating.filter(r => r.pass).length + " of " + gating.length + " accounted for" +
        (listed.length ? "; known: " + proven + " lost, " + (listed.length - proven) + " unmapped" : "") + ")");
      if (lines.length) console.log(lines.join("\n"));
      if (failed) status = 1;
      reports.push({format, id:fixture.id, results:rows});
    }
  }
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(reports, null, 1));
  if (update) {
    if (skipped) { console.error("--update-known needs every fixture; " + skipped + " are not cached."); process.exit(2); }
    const count = m => [m.lost ? m.lost + " lost" : "", m.unmapped ? m.unmapped + " unmapped" : ""].filter(Boolean).join(", ") || "failed";
    const failures = reports.flatMap(r => r.results.filter(x => x.gating && !x.pass).map(x => ({fixture:r.id, check:x.id, lost:x.metric.lost || 0, unmapped:x.metric.unmapped || 0,
      bug:count(x.metric) + (x.metric.source ? " of " + x.metric.source : "") + ". First: " + String((x.detail || [])[0] ?? JSON.stringify(x.metric)).slice(0, 160)})));
    fs.writeFileSync(knownFile, JSON.stringify({...knownList, failures}, null, 1) + "\n");
    fs.writeFileSync(reportedFile, JSON.stringify({...reportedList, losses:found}, null, 1) + "\n");
    console.log("Wrote " + failures.length + " known failures to " + path.relative(root, knownFile) + ".");
    status = 0;
  }
  process.exitCode = status;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {FORMATS, uncovered, CORPUS_FORMAT, cachedCorpusFixtures};
