"use strict";
// Static-check ratchet baselines (tests/support/ratchet.cjs): counts only fall; split files inherit budget until merged.
const {eq, eqTable, withGlobals} = require("../support/kernel-test.cjs");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), {execFileSync} = require("node:child_process");
const {live, rose, copied} = require("../support/ratchet.cjs");
const main = {"a.js|file": 1, "a.js|WaffleX": 3, "b.js|file": 1}, mv0 = {"new.js": "a.js"}, has = (...ns) => n => ns.includes(n);
eqTable((n, m) => rose(main, n, m), [
  [[{"a.js|file": 1, "a.js|WaffleX": 1, "new.js|WaffleX": 2, "b.js|file": 1}, mv0], []], [[{"new.js|file": 1, "new.js|WaffleX": 3}, mv0], []],
  [[{"a.js|WaffleX": 2, "new.js|WaffleX": 2}, mv0], ["a.js|WaffleX 3 -> 4 (with new.js|WaffleX)"]], [[{"a.js|WaffleX": 1, "new.js|WaffleY": 1}, mv0], ["a.js|WaffleY 0 -> 1 (with new.js|WaffleY)"]],
  [[{"a.js|file": 1, "new.js|file": 1}, mv0], ["a.js|file 1 -> 2 (with new.js|file)"]], [[{"b.js|file": 1, "c.js|file": 1}, mv0], ["c.js|file 0 -> 1"]],
  [[{"a.js|WaffleX": 1, "new.js|WaffleX": 1, "more.js|WaffleX": 1}, {...mv0, "more.js": "a.js"}], []], [[{"new.js|WaffleX": 1}, {}], ["new.js|WaffleX 0 -> 1"]]]);
eq([rose({"app/a.js": 2}, {"app/a.js": 1, "app/new.js": 1}, {"app/new.js": "app/a.js"}), live(mv0, has("a.js")), live(mv0, has("a.js", "new.js")), live(mv0, has()),
  copied("const a = 1;\nconst b = 2;\n", "const a = 1;\nconst c = 3;\n"), copied("const a = 1;\nconst b = 2;\n", "const a = 1;\nconst c = 3;\nconst d = 4;\n"),
  copied("return null;\n", "return null;\nreturn null;\nreturn null;\n"), copied("const a = 1;\n", "")], [[], mv0, {}, {}, true, false, false, false]);
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "waffle-ratchet-"));
try {
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], {cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
  const at = n => path.join(dir, n), baseline = at("tests/core/x-baseline.json"), moved = {"b.js": "a.js"};
  const put = (n, txt) => { fs.mkdirSync(path.dirname(at(n)), {recursive: true}); fs.writeFileSync(at(n), txt); };
  const state = v => put("tests/core/x-baseline.json", JSON.stringify(v)), read = () => JSON.parse(fs.readFileSync(baseline, "utf8"));
  put("tests/support/ratchet.cjs", fs.readFileSync(path.join(__dirname, "../support/ratchet.cjs"), "utf8"));
  put("app/a.js", "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n"); state({comment: "c", counts: {"a.js|catch": 5}});
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "main"); git("update-ref", "refs/remotes/origin/main", "HEAD");
  const {grown, settle} = require(at("tests/support/ratchet.cjs"));
  put("app/b.js", "const x = 10;\nconst y = 20;\nconst z = 30;\n"); state({comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 3}}); eq(grown(baseline), ["b.js|catch 0 -> 3"]);
  put("app/b.js", "const one = 1;\nconst two = 2;\nconst added = 5;\n");
  for (const [st, want] of [[{comment: "c", counts: {"a.js|catch": 2, "b.js|catch": 3}}, ["b.js|catch 0 -> 3"]], [{comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 3}}, []],
    [{comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 4}}, ["a.js|catch 5 -> 6 (with b.js|catch)"]]]) { state(st); eq(grown(baseline), want); }
  withGlobals({console: {...console, log() {}}}, () => {
    settle(baseline, new Map([["a.js|catch", 2], ["b.js|catch", 1]]), true); eq(read(), {comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 1}});
    git("add", "-A"); git("commit", "-qm", "split"); git("update-ref", "refs/remotes/origin/main", "HEAD");
    state({comment: "c", moved, counts: {"a.js|catch": 1, "b.js|catch": 2}}); eq(grown(baseline), ["b.js|catch 1 -> 2"]);
    state({comment: "c", moved, counts: {"a.js|catch": 2, "b.js|catch": 1}}); settle(baseline, new Map([["a.js|catch", 2], ["b.js|catch", 1]]), true);
    eq(read(), {comment: "c", counts: {"a.js|catch": 2, "b.js|catch": 1}});
  });
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
console.log("ratchet: ok");
