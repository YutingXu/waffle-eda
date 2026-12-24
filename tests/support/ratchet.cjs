"use strict";
// Ratchet baselines for the static checks over app/ (tests/core/module-closure.cjs,
// tests/core/silent-fallbacks.cjs, tests/core/guarded-edits.cjs, tests/core/code-size.cjs,
// tests/core/layer-direction.cjs and tests/core/headless-code.cjs): known cases counted per key in a JSON file {comment, counts}, which may only shrink.
//   node tests/support/ratchet.cjs [--since-main] [--update] tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs tests/core/guarded-edits.cjs tests/core/code-size.cjs tests/core/layer-direction.cjs tests/core/headless-code.cjs
// runs the checks in one process, so app/ is parsed once, and reports every failure. With --since-main
// (scripts/ci-local.sh static) it first compares each check's baseline with the one where this branch
// left origin/main. --update lowers the counts that fell; it never raises one, and a new case still fails.
const fs = require("node:fs");
const path = require("node:path");
const repo = path.join(__dirname, "../..");

// found: key -> count. Returns the keys above the baseline and the counts that fell; with update, the
// fallen counts are lowered in the file (never raised) and not returned.
function settle(file, found, update) {
  const baseline = JSON.parse(String(fs.readFileSync(file, "utf8"))), known = baseline.counts;
  const over = [...found].filter(([key, n]) => n > (known[key] || 0)).map(([key, n]) => ({key, n, known: known[key] || 0}));
  const fallen = Object.entries(known).filter(([key, n]) => (found.get(key) || 0) < n).map(([key, n]) => key + " " + n + " -> " + (found.get(key) || 0));
  if (!update || !fallen.length) return {over, fallen};
  const counts = Object.fromEntries(Object.entries(known).map(([key, n]) => [key, Math.min(n, found.get(key) || 0)]).filter(([, n]) => n));
  fs.writeFileSync(file, JSON.stringify({...baseline, counts}, null, 1) + "\n");
  console.log(path.basename(file) + ": lowered " + fallen.length + " counts");
  return {over, fallen: []};
}

// The keys of a baseline that are new since the merge base with origin/main, or whose count rose, so a
// hand edit cannot grow it unseen. A baseline the merge base does not have yet is new on this branch and
// passes. Without a merge base (a shallow clone) this fails, never passes: fetch origin/main with history.
function grown(file) {
  const git = (...args) => require("node:child_process").execFileSync("git", args, {cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
  let base;
  try { base = git("merge-base", "HEAD", "origin/main").trim(); }
  catch (e) { throw Error("No merge base with origin/main, so " + path.basename(file) + " cannot be compared with it. Fetch origin/main with its history (git fetch --unshallow origin main) and run again.\n" + (e.stderr || e.message)); }
  const at = base + ":" + path.relative(repo, file).split(path.sep).join("/");
  try { git("cat-file", "-e", at); } catch { return []; } // silent: probe
  const then = JSON.parse(git("show", at)).counts || {}, now = JSON.parse(String(fs.readFileSync(file, "utf8"))).counts;
  return Object.entries(now).filter(([key, n]) => n > (then[key] || 0)).map(([key, n]) => key + " " + (then[key] || 0) + " -> " + n);
}

// The failure for counts that fell: one line with the command that writes the smaller baseline, then the keys.
const CORE = "tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs tests/core/guarded-edits.cjs tests/core/code-size.cjs tests/core/layer-direction.cjs tests/core/headless-code.cjs";
const lower = (fallen, checks = CORE) => fallen.length + " count(s) fell below the baseline (cases were fixed): run node tests/support/ratchet.cjs --update " +
  checks + " and commit the smaller baseline; --update only lowers counts.\n" + fallen.join("\n");

module.exports = {settle, grown, lower};

if (require.main === module) {
  const args = process.argv.slice(2), since = args.includes("--since-main");
  let failed = false;
  for (const check of args.filter(a => !a.startsWith("--")).map(a => path.resolve(a))) {
    try {
      const baseline = check.replace(/\.cjs$/, "-baseline.json"), up = since ? grown(baseline) : [];
      if (up.length) throw Error(path.relative(repo, baseline) + " grew since origin/main; it may only shrink. Fix the new cases instead:\n" + up.join("\n"));
      require(check);
    } catch (e) {
      failed = true;
      console.error(path.relative(repo, check) + ": " + e.message);
    }
  }
  if (failed) process.exitCode = 1;
}
