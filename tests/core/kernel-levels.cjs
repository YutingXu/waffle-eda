"use strict";
// Kernel level direction: app/kernel/ is ordered from level 0 (ground) to level 7 (calls), as
// documented in AGENTS.md. Calls inside app/kernel/ go down or stay on the level, never up.
// A use is, in a kernel script's code (comments do not count):
//   - a Waffle / Waffle* global whose defining kernel file sits at a higher level, however it is
//     reached or guarded (G.WaffleX?.f()); a bare .Waffle property on a non-global receiver does
//     not count;
//   - the name of such a global (other than the product name "Waffle") as a whole string;
//   - a string that resolves (relative to the script or from app/) to a higher-level kernel path.
// Uses of app/shell or app/packages are checked by tests/core/layer-direction.cjs, not here.
// Every app/kernel/**/*.js file must have an assigned level in LEVELS/MAP below.
// Today's upward uses are counted per file and target in kernel-levels-baseline.json, which may
// only shrink (tests/support/ratchet.cjs).
const assert = require("node:assert/strict");
const path = require("node:path");
const {appScripts, scan} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

const LEVELS = ["ground", "journal", "data", "meaning", "format", "commit", "services", "calls"];
const MAP = {
  ground: ["trace/*", "format2/source-file"],
  journal: ["journal/*"],
  data: ["model/layers", "model/spatial", "model/packed-board", "model/sch-semantics", "model/model", "model/body-models", "records/*"],
  meaning: ["geometry/*", "model/hierarchy", "model/signals", "model/net-ties", "model/packed-store", "transactions/edit-summary", "records/project-rules"],
  format: ["format2/*", "model/revision-store", "model/project-selection", "records/table-format"],
  commit: ["transactions/*", "model/board-edit", "collab/*"],
  services: ["findings/*", "jobs/*", "faults/*", "holdings/*", "runtime/project-session", "runtime/idle", "runtime/power", "runtime/adaptive"],
  calls: ["runtime/atrium-api", "runtime/api-calls", "runtime/extension-host-worker"]
};
const exact = new Map(), folder = new Map(), dirMax = new Map();
LEVELS.forEach((name, i) => {
  for (const p of MAP[name]) {
    if (p.endsWith("/*")) folder.set(p.slice(0, -2), i);
    else exact.set(p, i);
    const d = p.split("/")[0];
    dirMax.set(d, Math.max(dirMax.get(d) ?? -1, i));
  }
});
function levelOf(file) {
  if (!file.startsWith("kernel/")) return -1;
  const k = file.slice(7).replace(/\.js$/, "");
  const dir = k.split("/")[0];
  if (k.endsWith("/")) return dirMax.has(dir) ? dirMax.get(dir) : -1;
  if (exact.has(k)) return exact.get(k);
  return folder.has(dir) ? folder.get(dir) : -1;
}

const NAME = /^(?:Waffle(?:[A-Z0-9][\w$]*)?|CFB)$/;
const REL_PATH = /^\.\.?\/[\w./?=-]*$/;
const KERNEL_PATH = /^(?:\.{0,2}\/)*(?:app\/)?(kernel\/[\w./?=-]*)$/;
const GLOBAL_RECEIVER = /^(?:globalThis|G|window|self|root)$/;
// Globals that two different kernel levels both define, with the reason.
const REDEFINED = {};

// The globals a parsed script defines: G.WaffleX = …, var WaffleX, function WaffleX. A const is the script's own.
const defines = tok => tok.filter((t, k) => t.t === "id" && NAME.test(t.v) &&
  (tok[k - 1]?.v === "." && GLOBAL_RECEIVER.test(tok[k - 2]?.v) && ["=", "??=", "||="].includes(tok[k + 1]?.v) || ["var", "function"].includes(tok[k - 1]?.v))).map(t => t.v);

function homesOf(definitions) {
  const homes = new Map(), twice = new Set();
  for (const [name, level] of definitions) {
    const known = homes.get(name) ?? level, first = Math.min(known, level);
    if (known !== level) twice.add(name);
    homes.set(name, first);
  }
  return {homes, twice};
}

function pathTarget(str, dir) {
  if (REL_PATH.test(str)) {
    const norm = path.posix.normalize(dir + "/" + str.split("?")[0]).replace(/^(?:\.\.\/)*app\//, "");
    return norm.startsWith("kernel/") ? norm : null;
  }
  const m = KERNEL_PATH.exec(str);
  if (!m) return null;
  const norm = path.posix.normalize(m[1].split("?")[0]);
  return norm.startsWith("kernel/") ? norm : null;
}

// The uses of higher kernel levels in one parsed kernel script: target -> its lines.
function upward(tok, file, level, homes) {
  const uses = new Map(), dir = path.posix.dirname(file);
  for (let k = 0; k < tok.length; k++) {
    const {t, v, line} = tok[k];
    if (t === "str") {
      const target = pathTarget(v, dir);
      if (target) {
        if (levelOf(target) > level) uses.set(target, [...uses.get(target) || [], line]);
      } else if (v !== "Waffle" && homes.get(v) > level) {
        uses.set(v, [...uses.get(v) || [], line]);
      }
    } else if (t === "id" && homes.get(v) > level) {
      if (v === "Waffle" && (tok[k - 1]?.v === "." || tok[k - 1]?.v === "?.") && !GLOBAL_RECEIVER.test(tok[k - 2]?.v)) continue;
      uses.set(v, [...uses.get(v) || [], line]);
    }
  }
  return uses;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const homes = new Map([["WaffleTrace", 0], ["WaffleJournal", 1], ["Waffle", 2], ["WaffleCopper", 3], ["WaffleJobs", 6]]);
  const of = (src, file = "kernel/model/model.js") => [...upward(scan(src), file, levelOf(file), homes)].map(([t, l]) => t + ":" + l.join());
  assert.deepEqual(of("WaffleCopper.f();\nglobalThis.WaffleJobs?.g();"), ["WaffleCopper:1", "WaffleJobs:2"]);
  assert.equal(levelOf("kernel/trace/kernel-host.js"), 0, "kernel-host.js is Level 0 (Ground)");
  assert.deepEqual(of("WaffleTrace.f(); WaffleJournal.f(); Waffle.f(); // WaffleJobs.f()\n/* ../jobs/jobs.js */"), []);
  assert.deepEqual(of("need('WaffleJobs'); G[\"WaffleCopper\"]; say('WaffleJobs is missing');"), ["WaffleJobs:1", "WaffleCopper:1"]);
  assert.deepEqual(of("require('../geometry/copper.js'); load('kernel/jobs/jobs.js?v=2'); load('app/kernel/faults/faults.js');"),
    ["kernel/geometry/copper.js:1", "kernel/jobs/jobs.js:1", "kernel/faults/faults.js:1"]);
  assert.deepEqual(of("require('./layers.js'); require('../format2/source-file.js'); require('../../packages/a/b.js');"), []);
  assert.deepEqual(of("load('kernel/trace/../jobs/jobs.js'); load('kernel//jobs/jobs.js'); load('kernel/format2/./source-file.js');", "kernel/journal/journal.js"),
    ["kernel/jobs/jobs.js:1,1"]);
  assert.deepEqual(of("Waffle.f(); G.Waffle.g(); obj.Waffle; obj?.Waffle; const {Waffle: W} = globalThis; say('Waffle');", "kernel/trace/trace.js"),
    ["Waffle:1,1,1"]);
  assert.deepEqual(of("require('../format2/' + n); require('../../kernel/jobs/' + m); require('../runtime/' + r);", "kernel/model/model.js"),
    ["kernel/format2/:1", "kernel/jobs/:1", "kernel/runtime/:1"]);
  assert.deepEqual(of("require('../model/' + m);", "kernel/journal/journal.js"), ["kernel/model/:1"]);
  assert.deepEqual(defines(scan("globalThis.Waffle = {}; G.WaffleA = {}; self.WaffleB ??= 1; function WaffleC() {} var WaffleD = 1; meta.Waffle = 1; obj.WaffleJobs = 1;")),
    ["Waffle", "WaffleA", "WaffleB", "WaffleC", "WaffleD"]);
  const both = homesOf([["WaffleA", 3], ["WaffleA", 1], ["WaffleB", 2], ["WaffleB", 2]]);
  assert.deepEqual([[...both.homes], [...both.twice]], [[["WaffleA", 1], ["WaffleB", 2]], ["WaffleA"]]);
  assert.equal(levelOf("kernel/format2/source-file.js"), 0);
  assert.equal(levelOf("kernel/format2/format-2-codec.js"), 4);
  assert.equal(levelOf("kernel/records/note-fields.js"), 2);
  assert.equal(levelOf("kernel/records/project-rules.js"), 3);
  assert.equal(levelOf("kernel/records/table-format.js"), 4);
  assert.equal(levelOf("kernel/records/"), 4);
  assert.equal(levelOf("kernel/transactions/edit-summary.js"), 3);
  assert.equal(levelOf("kernel/transactions/commit.js"), 5);
  assert.equal(levelOf("kernel/transactions/"), 5);
  assert.deepEqual(of("require('./' + f);", "kernel/records/note-fields.js"), ["kernel/records/:1"]);
  assert.equal(levelOf("kernel/holdings/holdings.js"), 6);
  assert.equal(levelOf("kernel/model/"), 5);
  assert.equal(levelOf("kernel/runtime/"), 7);
  assert.equal(levelOf("kernel/model/unknown.js"), -1);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, source} = appScripts();
const kernelFiles = files.filter(f => f.startsWith("kernel/"));
const unmapped = kernelFiles.filter(f => levelOf(f) < 0);
assert.deepEqual(unmapped, [], "Every app/kernel/*.js file needs a level in AGENTS.md and tests/core/kernel-levels.cjs: " + unmapped.join(", "));

const scripts = kernelFiles.map(f => ({f, level: levelOf(f), tok: scan(source(f))}));
const {homes, twice} = homesOf(scripts.flatMap(({level, tok}) => defines(tok).map(name => [name, level])));
assert.deepEqual([...twice].sort(), Object.keys(REDEFINED).sort(),
  "Globals defined at two different kernel levels, against REDEFINED in this check.");

const BASELINE = path.join(__dirname, "kernel-levels-baseline.json"), update = process.argv.includes("--update");
const found = new Map();
let total = 0;
for (const {f, level, tok} of scripts) for (const [target, lines] of upward(tok, f, level, homes)) {
  total += lines.length;
  found.set(f + "|" + target, lines);
}

// ---- The ratchet -----------------------------------------------------------------------------
const {over, fallen} = settle(BASELINE, new Map([...found].map(([key, lines]) => [key, lines.length])), update);
const problems = over.map(({key, n, known}) => {
  const [f, target] = key.split("|"), from = levelOf(f), to = target.includes("/") ? levelOf(target) : homes.get(target);
  return "app/" + f + ":" + [...new Set(found.get(key))].join(", :") + " (level " + from + " " + LEVELS[from] + ") uses " + target +
    " from level " + to + " (" + LEVELS[to] + ")" + (known ? " (" + n + " uses, baseline " + known + ")" : "") +
    "; calls inside app/kernel/ must go down or stay on the level.";
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
console.log("kernel levels: " + total + " upward uses inside app/kernel (baseline, " + found.size + " file|target pairs)");
