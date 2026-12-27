"use strict";
// The baselines of the static checks (tests/support/ratchet.cjs): counts may only fall, and a listed file may be split.
// The rule for a split runs in a repository of its own, with an origin/main it left.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {execFileSync} = require("node:child_process");
const {live, rose, copied} = require("../support/ratchet.cjs");

// ---- The rule --------------------------------------------------------------------------------
{
  const main = {"a.js|file": 1, "a.js|WaffleX": 3, "b.js|file": 1}, moved = {"new.js": "a.js"};
  const ok = (now, m = moved) => rose(main, now, m);
  assert.deepEqual(ok({"a.js|file": 1, "a.js|WaffleX": 1, "new.js|WaffleX": 2, "b.js|file": 1}), [], "a split passes");
  assert.deepEqual(ok({"new.js|file": 1, "new.js|WaffleX": 3}), [], "so does a file that moved whole");
  assert.deepEqual(ok({"a.js|WaffleX": 2, "new.js|WaffleX": 2}), ["a.js|WaffleX 3 -> 4 (with new.js|WaffleX)"], "a case more in the two together");
  assert.deepEqual(ok({"a.js|WaffleX": 1, "new.js|WaffleY": 1}), ["a.js|WaffleY 0 -> 1 (with new.js|WaffleY)"], "another target does not pay for it");
  assert.deepEqual(ok({"a.js|file": 1, "new.js|file": 1}), ["a.js|file 1 -> 2 (with new.js|file)"], "two long files out of one");
  assert.deepEqual(ok({"b.js|file": 1, "c.js|file": 1}), ["c.js|file 0 -> 1"], "a file the entry does not name");
  assert.deepEqual(ok({"a.js|WaffleX": 1, "new.js|WaffleX": 1, "more.js|WaffleX": 1}, {...moved, "more.js": "a.js"}), [], "three files out of one");
  assert.deepEqual(ok({"new.js|WaffleX": 1}, {}), ["new.js|WaffleX 0 -> 1"], "without an entry a new file has no allowance");
  assert.deepEqual(rose({"app/a.js": 2}, {"app/a.js": 1, "app/new.js": 1}, {"app/new.js": "app/a.js"}), [], "keys without a target");
  const has = (...names) => name => names.includes(name);
  assert.deepEqual(live(moved, has("a.js")), moved);
  assert.deepEqual(live(moved, has("a.js", "new.js")), {}, "spent: main has the new file");
  assert.deepEqual(live(moved, has()), {}, "main never had the old file");
  assert.equal(copied("const a = 1;\nconst b = 2;\n", "const a = 1;\nconst c = 3;\n"), true, "half of lines match");
  assert.equal(copied("const a = 1;\nconst b = 2;\n", "const a = 1;\nconst c = 3;\nconst d = 4;\n"), false, "under half does not");
  assert.equal(copied("return null;\n", "return null;\nreturn null;\nreturn null;\n"), false, "repeated line counts once per occurrence");
  assert.equal(copied("const a = 1;\n", ""), false, "empty file does not match");
}

// ---- In a repository ---------------------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "waffle-ratchet-"));
try {
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], {cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
  const at = name => path.join(dir, name), baseline = at("tests/core/x-baseline.json");
  const put = (name, text) => { fs.mkdirSync(path.dirname(at(name)), {recursive: true}); fs.writeFileSync(at(name), text); };
  const state = value => put("tests/core/x-baseline.json", JSON.stringify(value));
  put("tests/support/ratchet.cjs", fs.readFileSync(path.join(__dirname, "../support/ratchet.cjs"), "utf8"));
  put("app/a.js", "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n"); state({comment: "c", counts: {"a.js|catch": 5}});
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "main"); git("update-ref", "refs/remotes/origin/main", "HEAD");
  const {grown, settle} = require(at("tests/support/ratchet.cjs")), read = () => JSON.parse(fs.readFileSync(baseline, "utf8"));
  const moved = {"b.js": "a.js"}, log = console.log;

  put("app/b.js", "const x = 10;\nconst y = 20;\nconst z = 30;\n");
  state({comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 3}});
  assert.deepEqual(grown(baseline), ["b.js|catch 0 -> 3"], "an unrelated file gets no allowance from moved");

  put("app/b.js", "const one = 1;\nconst two = 2;\nconst added = 5;\n");
  state({comment: "c", counts: {"a.js|catch": 2, "b.js|catch": 3}});
  assert.deepEqual(grown(baseline), ["b.js|catch 0 -> 3"]);
  state({comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 3}});
  assert.deepEqual(grown(baseline), []);
  state({comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 4}});
  assert.deepEqual(grown(baseline), ["a.js|catch 5 -> 6 (with b.js|catch)"]);
  console.log = () => {};
  settle(baseline, new Map([["a.js|catch", 2], ["b.js|catch", 1]]), true);
  assert.deepEqual(read(), {comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 1}}, "--update keeps an entry that is live");

  // The split lands. The entry stays behind, and a file it names grows.
  git("add", "-A"); git("commit", "-qm", "split"); git("update-ref", "refs/remotes/origin/main", "HEAD");
  state({comment: "c", moved, counts: {"a.js|catch": 1, "b.js|catch": 2}});
  assert.deepEqual(grown(baseline), ["b.js|catch 1 -> 2"], "a spent entry does nothing");
  state({comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 1}});
  settle(baseline, new Map([["a.js|catch", 2], ["b.js|catch", 1]]), true);
  assert.deepEqual(read(), {comment: "c", counts: {"a.js|catch": 2, "b.js|catch": 1}}, "and --update drops it");
  console.log = log;
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
console.log("ratchet: a split counts with the file it came from, growth behind it fails, and a spent entry does nothing");
