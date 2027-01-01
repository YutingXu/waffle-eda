"use strict";
// WaffleFaults (app/kernel/faults/faults.js): restart limits, per-request drops, idle/calm resets,
// bounded immutable record & listener fault isolation. Runs with timers and Promise.then removed.
const {assert, eq, throwsAll, withoutAsync, withConsole} = require("../support/kernel-test.cjs");
withoutAsync(() => {
  require("../../app/kernel/faults/faults.js");
  const F = WaffleFaults, heard = [], off = F.on(({row, stopped}) => heard.push((row?.kind ?? "-") + (stopped ? " stopped" : "")));
  const rows = () => F.record().map(r => [r.service, r.kind, r.attempt, r.outcome, r.revision].join(" "));
  const open = (o = {}) => F.service({id: "check", owner: "test", recovery: "rebuild", restarts: 2, name: "board worker", says: "Checks stopped.", ...o});
  const again = {do: "restart", again: true}, drop = {do: "drop", again: true}, fail = {do: "fail", again: false}, ask = (...ids) => ids.map(id => ({id, says: id + " stopped."}));
  let retried = 0;
  const a = open({retried: () => retried++}), b = open({recovery: "discard", restarts: 0}), c = open({id: "folder", recovery: "replay", restarts: Infinity});
  assert.ok(a !== b); eq([F.lost(a, "crash", 7), F.state(a)], [again, "restarting"]); F.ok(a); assert.equal(F.state(a), "ready");
  eq([F.lost(a, "crash"), F.lost(a, "silent"), F.lost(a, "start", 9), F.state(a)], [again, again, fail, "failed"]); F.ok(a); F.calm(a); F.retry(b);
  eq([F.state(a), F.lost(a, "crash"), F.failed(), F.refused(a, "x"), F.refused(b, "x"), F.state(b), retried],
    ["failed", fail, [{key: a, id: "check", says: "Checks stopped."}], "Checks stopped.", null, "ready", 0]);
  F.retry(a); eq([F.state(a), retried, F.refused(a, "x"), F.lost(a, "crash"), F.lost(b, "crash")], ["ready", 1, null, again, fail]);
  for (let k = 0; k < 50; k++) eq(F.lost(c, "crash"), again);
  eq([F.lost(open({recovery: "discard"}), "crash"), rows().slice(0, 6), heard.slice(0, 7)],
    [{do: "restart", again: false}, ["check crash 1 restarted 7", "check crash 1 restarted ", "check silent 2 restarted ", "check start 3 failed 9",
      "check crash 4 failed ", "check crash 1 restarted "], ["crash", "crash", "silent", "start stopped", "crash", "-", "crash"]]);
  F.close(b); eq([F.state(b), heard.at(-1), F.lost(b, "crash")], ["closed", "-", {do: "fail"}]); F.close(a); F.close(c);
  const r1 = open({restarts: 1}), r2 = open({recovery: "replay", restarts: Infinity}), rest = open({id: "rest", restarts: 1});
  eq([F.lost(r1, "crash", 1, ask("live", "search")), F.suspect(r1, "live"), F.suspect(r1, "search"), F.suspect(r1, "other")], [again, true, true, false]);
  eq([F.lost(r1, "crash", 1, ask("live")), F.refused(r1, "live"), F.refused(r1, "search"), F.state(r1), heard.at(-1), F.failed()],
    [drop, "live stopped.", null, "restarting", "crash stopped", [{key: r1, id: "check:live", says: "live stopped."}]]);
  F.ok(r1, "search"); eq([F.state(r1), F.suspect(r1, "search"), F.failed().length], ["ready", false, 1]);
  for (let k = 0; k < 3; k++) { F.retry(r1); eq([F.refused(r1, "live"), F.suspect(r1, "live"), F.failed(), F.lost(r1, "crash", 1, ask("live"))], [null, true, [], drop]); }
  eq([F.lost(r1, "crash", 1, ask("search")), F.state(r1), F.lost(r1, "crash", 1, ask("search")), F.failed()], [again, "restarting", fail, [{key: r1, id: "check", says: "Checks stopped."}]]);
  F.retry(r1); F.ok(r1, "search"); F.ok(r1, "live"); eq(F.lost(r1, "crash", 1, ask("live")), again); F.close(r1);
  F.lost(r2, "crash", 1, [{id: 1}]); eq([F.lost(r2, "crash", 1, [{id: 1}]), F.refused(r2, 1), F.failed(), heard.at(-1)], [drop, null, [], "crash"]); F.close(r2);
  for (let k = 0; k < 5; k++) eq(F.lost(rest, "crash", 1, []), again);
  assert.equal(F.record().filter(r => r.service === "rest").length, 5);
  F.lost(rest, "crash", 1, ask("x")); F.calm(rest); eq([F.state(rest), F.suspect(rest, "x"), F.lost(rest, "crash", 1, ask("x"))], ["ready", false, again]); F.close(rest);
  const from = Date.now(); for (let k = 0; k < 200; k++) F.note({service: "pool", kind: "silent", outcome: "restarted", revision: k % 2 ? k : "a name", text: "Private"});
  const list = F.record();
  eq([list.length, Object.keys(list[0]), list.slice(-2).map(r => r.revision), list.at(-1).time >= from, Object.isFrozen(list[0])],
    [64, ["service", "kind", "attempt", "outcome", "revision", "time"], [null, 199], true, true]);
  list.length = 0; assert.equal(F.record().length, 64);
  throwsAll([[() => F.note({service: "pool", kind: "Out of memory in Board.wpcb"}), /not a kind/], [() => open({recovery: "hope"}), /how it recovers/],
    [() => open({restarts: undefined}), /how it recovers/]]);
  const s = open(), before = heard.length, bad = F.on(() => { throw Error("bad listener"); }), good = F.on(() => heard.push("after"));
  let said; try { said = withConsole("error", () => eq(F.lost(s, "crash"), again)); } finally { bad(); good(); }
  eq([said.map(e => e.message), heard.length - before, heard.at(-1)], [["bad listener"], 2, "after"]); off(); F.lost(s, "crash"); assert.equal(heard.length - before, 2);
});
console.log("faults: ok");
