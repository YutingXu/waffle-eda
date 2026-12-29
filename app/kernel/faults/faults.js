"use strict";
// Service fault recovery policy & failure log (app/kernel/faults/faults.js): pure state, no timers/workers/DOM.
globalThis.WaffleFaults = (() => {
  const KEEP = 64, RECOVERY = new Set(["rebuild", "replay", "discard"]), KINDS = new Set(["crash", "silent", "start"]);
  const OUTCOME = {restart: "restarted", drop: "dropped", fail: "failed"}, services = new Map(), listeners = new Set(), rows = [];
  let last = 0;
  const report = e => { globalThis.console?.error?.(e); }, begin = s => Object.assign(s, {state: "ready", losses: 0, dropped: false, attempt: 0});
  const tell = (row = null, stopped = false) => { for (const fn of [...listeners]) try { fn({row, stopped}); } catch (e) { report(e); } };
  function add({service, kind, outcome, attempt = 1, revision = null}) {
    if (!KINDS.has(kind)) throw Error(kind + " is not a kind of failure.");
    const row = Object.freeze({service, kind, attempt, outcome, revision: Number.isSafeInteger(revision) ? revision : null, time: Date.now()});
    rows.push(row); if (rows.length > KEEP) rows.shift(); return row;
  }
  function service({id, owner, recovery, restarts, name, says, retried}) {
    if (!RECOVERY.has(recovery) || !(restarts >= 0)) throw Error(id + " does not say how it recovers.");
    services.set(++last, {id, owner, recovery, restarts, name, says, retried, state: "ready", losses: 0, dropped: false, attempt: 0, suspects: new Set(), given: new Map()});
    return last;
  }
  function lost(key, kind, revision, asked) {
    const s = services.get(key); if (!s) return {do: "fail"};
    const was = s.state, one = asked?.length === 1 && s.suspects.has(asked[0].id) ? asked[0] : null;
    let counts = !asked || asked.length > 0;
    if (one) { s.suspects.delete(one.id); if (one.says) s.given.set(one.id, one.says); counts = s.dropped; s.dropped = true; }
    else for (const {id} of asked || []) s.suspects.add(id);
    const how = was === "failed" || counts && ++s.losses > s.restarts ? "fail" : one ? "drop" : "restart";
    s.state = how === "fail" ? "failed" : "restarting";
    tell(add({service: s.id, kind, attempt: ++s.attempt, outcome: OUTCOME[how], revision}), how === "drop" ? !!one.says : how === "fail" && was !== "failed");
    return {do: how, again: how !== "fail" && s.recovery !== "discard"};
  }
  const settle = (key, fn) => { const s = services.get(key); if (s && s.state !== "failed") { fn(s); begin(s); } };
  function retry(key) {
    const s = services.get(key); if (!s || s.state !== "failed" && !s.given.size) return;
    for (const id of s.given.keys()) s.suspects.add(id); s.given.clear(); begin(s); tell();
    try { s.retried?.(); } catch (e) { report(e); }
  }
  function failed() {
    const out = [];
    for (const [key, s] of services) {
      if (s.state === "failed") out.push({key, id: s.id, says: s.says});
      else for (const [id, says] of s.given) out.push({key, id: s.id + ":" + id, says});
    }
    return out;
  }
  return Object.freeze({service, lost, retry, failed, ok: (k, id) => settle(k, s => s.suspects.delete(id)), calm: k => settle(k, s => s.suspects.clear()),
    close: k => { if (services.delete(k)) tell(); }, refused: (k, id) => { const s = services.get(k); return s?.given.get(id) ?? (s?.state === "failed" ? s.says : null); },
    state: k => services.get(k)?.state ?? "closed", suspect: (k, id) => !!services.get(k)?.suspects.has(id),
    note: f => tell(add(f)), on: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    record: () => rows.slice(), recall: l => { rows.splice(0, rows.length, ...l.slice(-KEEP)); }});
})();
