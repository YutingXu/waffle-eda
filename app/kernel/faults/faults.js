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
//   lost(key, kind, revision, asked) -> {do: "restart" | "drop" | "fail", again}   kind: "crash", "silent" or "start"
//     asked     the requests it was lost with, each {id, says}. The same thing asked anew has the same id; says is what the
//               user is told when it is given up. None: it was at rest, which is recorded and does not count. Left out:
//               it was only starting
//     drop      the one request it was lost with has lost it before: that one is given up, and the others are asked again.
//               Whoever asks the same thing is refused until it is tried again. This is no loss more for the service: only
//               a second request that ends so, without a success in between, is
//     again     whether what it was asked is asked again
//   ok(key, id)          it did what it was asked: the count begins anew
//   calm(key)            nobody waits any more for what it was lost with: so it does
//   suspect(key, id)     a worker was lost with this request before: it is asked alone, so that it takes no other along
//   refused(key, id)     what the user was told when this service, or this request of it, was given up; else null
//   state(key)  "ready", "restarting" or "failed". A failed service stays so until retry(key) or close(key)
//   retry(key)  tries again what was given up, the service or its requests
//   failed()    [{key, id, says}] of what has failed: the service, or requests of it. id tells them apart
//   note({service, kind, outcome, attempt, revision})   a failure of something that has its own limits (a pool's worker)
//   on(fn) -> off   fn({row, stopped}) after each change; row when a failure was recorded, stopped when that ended something
//   record()    [{service, kind, attempt, outcome, revision, time}], the last KEEP failures. No text of a project
//   recall(rows)   the record as it was kept over a restart, or without what is too old
globalThis.WaffleFaults = (() => {
  const KEEP = 64, RECOVERY = new Set(["rebuild", "replay", "discard"]), KINDS = new Set(["crash", "silent", "start"]);
  const OUTCOME = {restart: "restarted", drop: "dropped", fail: "failed"};
  const services = new Map(), listeners = new Set(), rows = [];
  let last = 0;
  const report = error => { globalThis.console?.error?.(error); };
  function tell(row = null, stopped = false) {
    for (const fn of [...listeners]) try { fn({row, stopped}); } catch (error) { report(error); }
  }
  function add({service, kind, outcome, attempt = 1, revision = null}) {
    if (!KINDS.has(kind)) throw Error(kind + " is not a kind of failure.");
    const row = Object.freeze({service, kind, attempt, outcome, revision: Number.isSafeInteger(revision) ? revision : null, time: Date.now()});
    rows.push(row);
    if (rows.length > KEEP) rows.shift();
    return row;
  }

  function service({id, owner, recovery, restarts, name, says, retried}) {
    if (!RECOVERY.has(recovery) || !(restarts >= 0)) throw Error(id + " does not say how it recovers.");
    // losses: those that count, dropped: a request was given up, attempt: the losses of all kinds, since the last success.
    // suspects: the ids of requests it was lost with. given: those given up, with what the user is told.
    services.set(++last, {id, owner, recovery, restarts, name, says, retried, state: "ready", losses: 0, dropped: false, attempt: 0, suspects: new Set(), given: new Map()});
    return last;
  }
  function lost(key, kind, revision, asked) {
    const s = services.get(key);
    if (!s) return {do: "fail"};
    const was = s.state, one = asked?.length === 1 && s.suspects.has(asked[0].id) ? asked[0] : null;
    let counts = !asked || asked.length > 0;
    if (one) {
      s.suspects.delete(one.id);
      if (one.says) s.given.set(one.id, one.says);
      counts = s.dropped; s.dropped = true;
    } else for (const {id} of asked || []) s.suspects.add(id);
    const how = was === "failed" || counts && ++s.losses > s.restarts ? "fail" : one ? "drop" : "restart";
    s.state = how === "fail" ? "failed" : "restarting";
    tell(add({service: s.id, kind, attempt: ++s.attempt, outcome: OUTCOME[how], revision}), how === "drop" ? !!one.says : how === "fail" && was !== "failed");
    return {do: how, again: how !== "fail" && s.recovery !== "discard"};
  }
  const begin = s => Object.assign(s, {state: "ready", losses: 0, dropped: false, attempt: 0});
  function ok(key, id) {
    const s = services.get(key);
    if (!s || s.state === "failed") return;
    s.suspects.delete(id);
    begin(s);
  }
  function calm(key) {
    const s = services.get(key);
    if (!s || s.state === "failed") return;
    s.suspects.clear();
    begin(s);
  }
  function retry(key) {
    const s = services.get(key);
    if (!s || s.state !== "failed" && !s.given.size) return;
    for (const id of s.given.keys()) s.suspects.add(id);
    s.given.clear();
    begin(s);
    tell();
    try { s.retried?.(); } catch (error) { report(error); }
  }
  function close(key) { if (services.delete(key)) tell(); }
  function refused(key, id) {
    const s = services.get(key);
    return s?.given.get(id) ?? (s?.state === "failed" ? s.says : null);
  }
  function failed() {
    const out = [];
    for (const [key, s] of services) {
      if (s.state === "failed") out.push({key, id: s.id, says: s.says});
      else for (const [id, says] of s.given) out.push({key, id: s.id + ":" + id, says});
    }
    return out;
  }
  return Object.freeze({service, lost, ok, calm, retry, close, refused, failed, state: key => services.get(key)?.state ?? "closed",
    suspect: (key, id) => !!services.get(key)?.suspects.has(id),
    note(failure) { tell(add(failure)); },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    record: () => rows.slice(), recall(list) { rows.splice(0, rows.length, ...list.slice(-KEEP)); }});
})();
