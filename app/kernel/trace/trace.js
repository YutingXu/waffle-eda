"use strict";
// Execution trace spans (app/kernel/trace/trace.js): pure state, no timers/workers/DOM.
globalThis.WaffleTrace = (() => {
  const KEEP = 2048, SAMPLES = 128, STEP = 8, DEEP = 100, all = new Map(), rows = new Map(), open = new Set();
  let last = 0, current = 0, closed = 0;
  function now() {
    try { const c = globalThis.performance, v = c && Object.hasOwn(c, "__waffleDiagnosticsNow") ? Reflect.get(c, "__waffleDiagnosticsNow")?.() : c?.now?.() ?? Date.now(); if (Number.isFinite(v) && v >= 0) return v; }
    catch { /* silent: probe (without a clock a span has no times) */ }
    return NaN;
  }
  const known = o => (/^[a-z0-9]+$/.test(o) ? o : "extension"), range = () => ({samples: [], next: 0, max: null}), round = ms => Math.round(ms) + " ms";
  const add = (counts, n) => { counts[n] = (counts[n] || 0) + 1; };
  const sample = (s, ms) => { if (ms >= 0) { s.samples[s.next] = ms; s.next = (s.next + 1) % SAMPLES; s.max = Math.max(s.max ?? 0, ms); } };
  const rowOf = (type, owner) => { const k = owner + "/" + type; return rows.get(k) || rows.set(k, {type, owner, counts: {}, wait: range(), held: range(), whole: range()}).get(k); };
  const forget = kept => { for (const id of all.keys()) { if (all.size <= kept) break; if (!open.has(id)) all.delete(id); } closed = 0; };
  const phase = (id, from, to, fn) => { const s = all.get(id); if (!s || s.phase !== from) return false; s.phase = to; fn(s, now()); add(s.row.counts, to === "running" ? "started" : to); return true; };
  const start = id => phase(id, "queued", "running", (s, t) => { s.started = t; sample(s.row.wait, t - s.at); });
  const ready = id => phase(id, "running", "ready", (s, t) => sample(s.row.held, t - s.started));
  function close(id, outcome) {
    const s = all.get(id); if (!s || !open.delete(id)) return false;
    s.ended = now(); s.outcome = outcome; add(s.row.counts, outcome);
    if (s.phase === "queued") sample(s.row.wait, s.ended - s.at);
    if (s.phase === "running") sample(s.row.held, s.ended - s.started);
    sample(s.row.whole, s.ended - s.at); s.phase = "ended";
    if (++closed >= KEEP && all.size > 2 * KEEP) forget(KEEP);
    return true;
  }
  const count = (id, name) => { const s = all.get(id); if (s) { add(s.counts, name); add(s.row.counts, name); } };
  const within = (id, fn, args) => { const outer = current; current = id; try { return fn(...args); } finally { current = outer; } };
  function run(id, fn, ...args) {
    const s = all.get(id), from = s && now();
    try { return within(s ? id : current, fn, args); }
    finally { if (s) { const ms = now() - from; s.steps++; s.held += ms; s.longest = Math.max(s.longest, ms); if (ms >= STEP && s.long.length < SAMPLES) s.long.push([from, ms]); } }
  }
  function lines(list, indent, under) {
    if (list.length && indent.length > 2 * DEEP) return [indent + "(and what these asked for)"];
    const same = new Map();
    for (const s of list) {
      const who = [s.owner, s.cause].filter(Boolean).join(", ");
      const what = s.type + (s.name ? " " + s.name : "") + (who ? " (" + who + ")" : ""), k = what + "/" + s.phase + s.outcome;
      (same.get(k) || same.set(k, {what, spans: []}).get(k)).spans.push(s);
    }
    return [...same.values()].flatMap(({what, spans}) => {
      const [s0] = spans, sum = f => spans.reduce((n, s) => n + s[f], 0), counts = {}, steps = sum("steps");
      for (const s of spans) for (const [name, n] of Object.entries(s.counts)) counts[name] = (counts[name] || 0) + n;
      const line = [what + (spans.length > 1 ? " x" + spans.length : ""), s0.outcome || "open",
        ...(s0.ended ? [round(Math.max(...spans.map(s => s.ended - s.at)))] : []),
        ...(steps ? ["held " + round(sum("held")) + (steps > spans.length ? ", steps " + steps + ", longest " + round(Math.max(...spans.map(s => s.longest))) : "")] : []),
        ...Object.entries(counts).map(([n, c]) => n + " " + c)].join(", ");
      return [indent + line, ...lines(spans.flatMap(s => under.get(s.id) || []), indent + "  ", under)];
    });
  }
  function tree(id) {
    const under = new Map();
    for (const s of all.values()) (under.get(s.parent) || under.set(s.parent, []).get(s.parent)).push(s);
    return lines(id ? [all.get(id)].filter(Boolean) : [...all.values()].filter(s => !all.has(s.parent)), "", under).join("\n");
  }
  return Object.freeze({
    open(type, name, {owner, cause, parent = current, queued = false, recorded = false} = {}) {
      let above = all.get(parent);
      if (above?.type === type && above.name === name && above.owner === owner) above = all.get(above.parent);
      const at = now(), who = owner ? known(owner) : above?.owner;
      const s = {id: ++last, type, name, owner: who, row: rowOf(type, who), cause, parent: above?.id || 0, phase: queued ? "queued" : "running", at, started: queued ? 0 : at, ended: 0, outcome: "", recorded, steps: 0, held: 0, longest: 0, long: [], counts: {}};
      all.set(s.id, s); open.add(s.id); add(s.row.counts, queued ? "queued" : "started"); return s.id;
    },
    start, ready, close, count, run, tree, carry: fn => { const id = current; return id ? (...a) => within(id, fn, a) : fn; },
    get current() { return current; }, spans: () => [...all.values()].map(({row, ...s}) => s),
    openSpans: () => [...open].map(id => { const {type, name} = all.get(id); return {id, type, name}; }),
    rows: () => [...rows.values()], reset() { for (const id of open) if (all.get(id).recorded) open.delete(id); rows.clear(); forget(0); }
  });
})();
