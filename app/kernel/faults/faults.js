"use strict";
// What happens when a service fails. A service is something that lasts and can be lost with what it holds: a background
// worker, above all. This file decides whether it is started again, says what state it is in, and keeps the one record of
// failures. It does nothing itself: it names no timer, promise, worker or part of the page.
//
//   service({id, owner, recovery, restarts, name, says, retried}) -> key   one service that runs; several may have the same id
//     recovery  what the next one starts from: "rebuild" (what is asked of it brings the project's state along),
//               "replay" (its owner gives it back what it held) or "discard" (nothing: what was asked is given up)
//     restarts  how many times it is started again without a success in between
//     name      of its worker, in messages; says: what the user is told once it has failed
//     retried() is called when the user has it tried again
//   lost(key, kind, revision) -> {do: "restart", again} | {do: "fail"}   kind: "crash", "silent" or "start"
//     again     whether what it was asked is asked again
//   ok(key)     it did what it was asked: the count begins anew
//   state(key)  "ready", "restarting" or "failed". A failed service stays so until retry(key) or close(key)
//   failed()    [{key, id, says}] of those that have failed
//   note({service, kind, outcome, attempt, revision})   a failure of something that has its own limits (a pool's worker)
//   on(fn) -> off   fn({key, id, says, state, row}) after each change; row when a failure was recorded
//   record()    [{service, kind, attempt, outcome, revision, time}], the last KEEP failures. No text of a project
globalThis.WaffleFaults = (() => {
  const KEEP = 64, RECOVERY = new Set(["rebuild", "replay", "discard"]), KINDS = new Set(["crash", "silent", "start"]);
  const services = new Map(), listeners = new Set(), rows = [];
  let last = 0;
  const report = error => { globalThis.console?.error?.(error); };
  function tell(event) {
    for (const fn of [...listeners]) try { fn(event); } catch (error) { report(error); }
  }
  function add({service, kind, outcome, attempt = 1, revision = null}) {
    if (!KINDS.has(kind)) throw Error(kind + " is not a kind of failure.");
    const row = Object.freeze({service, kind, attempt, outcome, revision: Number.isSafeInteger(revision) ? revision : null, time: Date.now()});
    rows.push(row);
    if (rows.length > KEEP) rows.shift();
    return row;
  }
  function turn(key, s, state, row) { s.state = state; tell({key, id: s.id, says: s.says, state, row}); }

  function service({id, owner, recovery, restarts, name, says, retried}) {
    if (!RECOVERY.has(recovery) || !(restarts >= 0)) throw Error(id + " does not say how it recovers.");
    services.set(++last, {id, owner, recovery, restarts, name, says, retried, losses: 0, state: "ready"});
    return last;
  }
  function lost(key, kind, revision) {
    const s = services.get(key);
    if (!s) return {do: "fail"};
    const failed = s.state === "failed" || ++s.losses > s.restarts;
    turn(key, s, failed ? "failed" : "restarting", add({service: s.id, kind, attempt: s.losses, outcome: failed ? "failed" : "restarted", revision}));
    return failed ? {do: "fail"} : {do: "restart", again: s.recovery !== "discard"};
  }
  function ok(key) {
    const s = services.get(key);
    if (!s || s.state !== "restarting") return;
    s.losses = 0;
    turn(key, s, "ready");
  }
  function retry(key) {
    const s = services.get(key);
    if (s?.state !== "failed") return;
    s.losses = 0;
    turn(key, s, "ready");
    s.retried?.();
  }
  function close(key) {
    const s = services.get(key);
    if (services.delete(key)) turn(key, s, "closed");
  }
  return Object.freeze({service, lost, ok, retry, close, state: key => services.get(key)?.state ?? "closed",
    failed: () => [...services].filter(([, s]) => s.state === "failed").map(([key, {id, says}]) => ({key, id, says})),
    note(failure) { tell({id: failure.service, row: add(failure)}); },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); }, record: () => rows.slice()});
})();
