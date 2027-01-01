"use strict";
// Ratchet baselines for the static checks over app/ (tests/core/module-closure.cjs,
// tests/core/silent-fallbacks.cjs, tests/core/guarded-edits.cjs, tests/core/code-size.cjs,
// tests/core/layer-direction.cjs, tests/core/shell-direction.cjs, tests/core/kernel-levels.cjs and tests/core/headless-code.cjs): known cases counted per key in a JSON file {comment, counts}, which may only shrink.
//   node tests/support/ratchet.cjs [--since-main] [--update] tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs tests/core/guarded-edits.cjs tests/core/code-size.cjs tests/core/layer-direction.cjs tests/core/shell-direction.cjs tests/core/kernel-levels.cjs tests/core/headless-code.cjs
// runs the checks in one process, so app/ is parsed once, and reports every failure. With --since-main
// (scripts/ci-local.sh static) it first compares each check's baseline with the one where this branch
// left origin/main. --update lowers the counts that fell; it never raises one, and a new case still fails.
// A listed file may be split: see "moved" below.
const fs = require("node:fs");
const path = require("node:path");
const repo = path.join(__dirname, "../..");

const git = (...args) => require("node:child_process").execFileSync("git", args, {cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
// The commit where this branch left origin/main. Without one (a shallow clone) this fails, never passes: fetch origin/main with history.
function mergeBase(file) {
  try { return git("merge-base", "HEAD", "origin/main").trim(); }
  catch (e) { throw Error("No merge base with origin/main, so " + path.basename(file) + " cannot be compared with it. Fetch origin/main with its history (git fetch --unshallow origin main) and run again.\n" + (e.stderr || e.message)); }
}
const onMain = (base, file) => { try { git("cat-file", "-e", base + ":" + file); return true; } catch { return false; } }; // silent: probe

// A split file. A baseline may say {"moved": {"new file": "old file"}}: what the old file had on main may now stand in
// either, so growth is counted for the two together, per target (the part of a key after "|"). Several new files may
// name one old file; both are spelled as in the baseline's keys. An entry is live only while main has the old file and
// not the new one, and at least half of the new file's non-empty lines stand in the old file on main: after the split
// has landed it does nothing, and --update drops it.
function copied(oldText, newText) {
  const trivial = new Set(['"use strict";', "'use strict';", "{", "}", "});", "})();"]);
  const lines = s => String(s || "").split(/\r?\n/).map(l => l.trim()).filter(l => l && !trivial.has(l));
  const have = new Map();
  for (const l of lines(oldText)) have.set(l, (have.get(l) || 0) + 1);
  const next = lines(newText);
  if (!next.length) return false;
  let hit = 0;
  for (const l of next) { const n = have.get(l); if (n) { hit++; have.set(l, n - 1); } }
  return hit * 2 >= next.length;
}
const live = (moved, exists, matches) => Object.fromEntries(Object.entries(moved || {}).filter(([to, from]) => exists(from) && !exists(to) && (!matches || matches(to, from))));
// The keys whose count rose from then to now (counts per key), split files counted with the file they came from.
function rose(then, now, moved = {}) {
  const home = key => { const [file, ...target] = key.split("|"); return [moved[file] ?? file, ...target].join("|"); };
  const total = counts => { const sum = {}; for (const [key, n] of Object.entries(counts)) sum[home(key)] = (sum[home(key)] || 0) + n; return sum; };
  const before = total(then);
  return Object.entries(total(now)).filter(([key, n]) => n > (before[key] || 0)).map(([key, n]) => {
    const parts = Object.keys(now).filter(k => k !== key && home(k) === key);
    return key + " " + (before[key] || 0) + " -> " + n + (parts.length ? " (with " + parts.join(", ") + ")" : "");
  });
}

// found: key -> count. Returns the keys above the baseline and the counts that fell; with update, the
// fallen counts are lowered in the file (never raised) and not returned, and spent moved entries go.
function settle(file, found, update) {
  const {moved, ...baseline} = JSON.parse(String(fs.readFileSync(file, "utf8"))), known = baseline.counts;
  const over = [...found].filter(([key, n]) => n > (known[key] || 0)).map(([key, n]) => ({key, n, known: known[key] || 0}));
  const fallen = Object.entries(known).filter(([key, n]) => (found.get(key) || 0) < n).map(([key, n]) => key + " " + n + " -> " + (found.get(key) || 0));
  if (!update) return {over, fallen};
  const kept = moved && liveMoves(file, moved), spent = Object.keys(moved || {}).length - Object.keys(kept || {}).length;
  if (!fallen.length && !spent) return {over, fallen};
  const counts = Object.fromEntries(Object.entries(known).map(([key, n]) => [key, Math.min(n, found.get(key) || 0)]).filter(([, n]) => n));
  fs.writeFileSync(file, JSON.stringify({...baseline, ...(kept && Object.keys(kept).length && {moved: kept}), counts}, null, 1) + "\n");
  console.log(path.basename(file) + ": lowered " + fallen.length + " counts" + (spent ? ", dropped " + spent + " spent moved entries" : ""));
  return {over, fallen: []};
}
const repoPath = (base, name) => onMain(base, name) || fs.existsSync(path.join(repo, name)) ? name : name.replace(/^(?!app\/)/, "app/");
const liveMoves = (file, moved, base = mergeBase(file)) => {
  const at = name => repoPath(base, name);
  return live(moved, name => onMain(base, at(name)), (to, from) => {
    const disk = path.join(repo, at(to));
    return fs.existsSync(disk) && copied(git("show", base + ":" + at(from)), fs.readFileSync(disk, "utf8"));
  });
};

// The keys of a baseline that are new since the merge base with origin/main, or whose count rose, so a
// hand edit cannot grow it unseen. A baseline the merge base does not have yet is new on this branch and passes.
function grown(file) {
  const base = mergeBase(file), at = path.relative(repo, file).split(path.sep).join("/");
  if (!onMain(base, at)) return [];
  const {counts, moved} = JSON.parse(String(fs.readFileSync(file, "utf8")));
  return rose(JSON.parse(git("show", base + ":" + at)).counts || {}, counts, moved && liveMoves(file, moved, base));
}

// The failure for counts that fell: one line with the command that writes the smaller baseline, then the keys.
const CORE = "tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs tests/core/guarded-edits.cjs tests/core/code-size.cjs tests/core/layer-direction.cjs tests/core/shell-direction.cjs tests/core/kernel-levels.cjs tests/core/headless-code.cjs";
const lower = (fallen, checks = CORE) => fallen.length + " count(s) fell below the baseline (cases were fixed): run node tests/support/ratchet.cjs --update " +
  checks + " and commit the smaller baseline; --update only lowers counts.\n" + fallen.join("\n");

module.exports = {settle, grown, lower, live, rose, copied};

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
