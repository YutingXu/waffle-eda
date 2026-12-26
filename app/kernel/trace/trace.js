"use strict";
// What ran and what asked for it. A span is one command, edit, job, request, check or paint: its type and owner (ids
// from code), a name, when it was asked for, began and ended, how, and the span that was running when it was asked
// for (parent). So one edit is one tree, however late its work runs. Names are the ids that code registers: a trace
// holds nothing of a project. The trace calls nothing but the work it is handed, and names no timer, worker or part
// of the page (tests/core/jobs.cjs).
//   open(type, name, {owner, cause, parent, queued, recorded}) -> id   start(id)  ready(id)  close(id, outcome)  count(id, name)
//   run(id, fn, ...args)   fn's value; what fn asks for belongs to this span, and the page time it took is noted
//   carry(fn) -> fn        the same function for a timer or a frame: what it asks for belongs to the present span
//   tree(id?) -> text, spans() -> [plain spans], openSpans(), rows() -> [{type, owner, counts, wait, held, whole}]
//   reset()   a new recording: forgets the rows, the spans that ended and those of the last one (recorded)
globalThis.WaffleTrace = (() => {
  // Spans kept; samples a row keeps; ms from which one step is kept by itself; levels of a tree that are shown.
  const KEEP = 2048, SAMPLES = 128, STEP = 8, DEEP = 100;
  const all = new Map(), rows = new Map(), open = new Set();
  let last = 0, current = 0, closed = 0; // closed: since the last walk
  function now() {
    try {
      const clock = globalThis.performance;
      const value = clock && Object.hasOwn(clock, "__waffleDiagnosticsNow") ? Reflect.get(clock, "__waffleDiagnosticsNow")?.()
        : clock?.now?.() ?? Date.now();
      if (Number.isFinite(value) && value >= 0) return value;
    } catch { /* silent: probe (without a clock a span has no times) */ }
    return NaN;
  }
  // An app package is one plain word. A manifest's id (publisher.name) could be private, so it is not kept.
  const known = owner => /^[a-z0-9]+$/.test(owner) ? owner : "extension";
  const range = () => ({samples: [], next: 0, max: null});
  function sample(series, ms) {
    if (!(ms >= 0)) return;
    series.samples[series.next] = ms; series.next = (series.next + 1) % SAMPLES;
    series.max = Math.max(series.max ?? 0, ms);
  }
  function rowOf(type, owner) {
    const key = owner + "/" + type;
    if (!rows.has(key)) rows.set(key, {type, owner, counts: {}, wait: range(), held: range(), whole: range()});
    return rows.get(key);
  }
  const add = (counts, name) => { counts[name] = (counts[name] || 0) + 1; };

  function forget(kept) {
    for (const id of all.keys()) { if (all.size <= kept) break; if (!open.has(id)) all.delete(id); }
    closed = 0;
  }
  function start(id) {
    const span = all.get(id);
    if (!span || span.phase !== "queued") return false;
    span.phase = "running"; span.started = now();
    add(span.row.counts, "started"); sample(span.row.wait, span.started - span.at);
    return true;
  }
  function ready(id) {
    const span = all.get(id);
    if (!span || span.phase !== "running") return false;
    span.phase = "ready";
    add(span.row.counts, "ready"); sample(span.row.held, now() - span.started);
    return true;
  }
  function close(id, outcome) {
    const span = all.get(id);
    if (!span || !open.delete(id)) return false;
    span.ended = now(); span.outcome = outcome;
    const {row} = span; add(row.counts, outcome);
    if (span.phase === "queued") sample(row.wait, span.ended - span.at);
    if (span.phase === "running") sample(row.held, span.ended - span.started);
    sample(row.whole, span.ended - span.at);
    span.phase = "ended";
    if (++closed >= KEEP && all.size > 2 * KEEP) forget(KEEP); // in batches: a walk for each costs more than the rest of a span
    return true;
  }
  function count(id, name) {
    const span = all.get(id);
    if (span) { add(span.counts, name); add(span.row.counts, name); }
  }
  function within(id, fn, args) {
    const outer = current;
    current = id;
    try { return fn(...args); } finally { current = outer; }
  }
  function run(id, fn, ...args) {
    const span = all.get(id), from = span && now();
    try { return within(span ? id : current, fn, args); }
    finally {
      if (span) {
        const ms = now() - from;
        span.steps++; span.held += ms; span.longest = Math.max(span.longest, ms);
        if (ms >= STEP && span.long.length < SAMPLES) span.long.push([from, ms]);
      }
    }
  }
  const round = ms => Math.round(ms) + " ms";
  // One line for spans of the same kind that ended the same way, so a check of 200 steps is not 200 lines.
  function lines(list, indent, under) {
    if (list.length && indent.length > 2 * DEEP) return [indent + "(and what these asked for)"];
    const same = new Map();
    for (const span of list) {
      const who = [span.owner, span.cause].filter(Boolean).join(", ");
      const what = span.type + (span.name ? " " + span.name : "") + (who ? " (" + who + ")" : ""), key = what + "/" + span.phase + span.outcome;
      if (!same.has(key)) same.set(key, {what, spans: []});
      same.get(key).spans.push(span);
    }
    return [...same.values()].flatMap(({what, spans}) => {
      const [span] = spans, sum = field => spans.reduce((n, s) => n + s[field], 0), counts = {}, steps = sum("steps");
      for (const s of spans) for (const [name, n] of Object.entries(s.counts)) counts[name] = (counts[name] || 0) + n;
      const line = [what + (spans.length > 1 ? " x" + spans.length : ""), span.outcome || "open",
        ...(span.ended ? [round(Math.max(...spans.map(s => s.ended - s.at)))] : []),
        ...(steps ? ["held " + round(sum("held")) + (steps > spans.length ? ", steps " + steps + ", longest " + round(Math.max(...spans.map(s => s.longest))) : "")] : []),
        ...Object.entries(counts).map(([name, n]) => name + " " + n)].join(", ");
      return [indent + line, ...lines(spans.flatMap(s => under.get(s.id) || []), indent + "  ", under)];
    });
  }
  function tree(id) {
    const under = new Map();
    for (const span of all.values()) { if (!under.has(span.parent)) under.set(span.parent, []); under.get(span.parent).push(span); }
    const roots = id ? [all.get(id)].filter(Boolean) : [...all.values()].filter(s => !all.has(s.parent));
    return lines(roots, "", under).join("\n");
  }
  return Object.freeze({
    open(type, name, {owner, cause, parent = current, queued = false, recorded = false} = {}) {
      let above = all.get(parent);
      // Work that asks for its own next step is one line of steps, not a stair.
      if (above?.type === type && above.name === name && above.owner === owner) above = all.get(above.parent);
      const at = now(), who = owner ? known(owner) : above?.owner;
      const span = {id: ++last, type, name, owner: who, row: rowOf(type, who), cause, parent: above?.id || 0, phase: queued ? "queued" : "running",
        at, started: queued ? 0 : at, ended: 0, outcome: "", recorded, steps: 0, held: 0, longest: 0, long: [], counts: {}};
      all.set(span.id, span); open.add(span.id); add(span.row.counts, queued ? "queued" : "started");
      return span.id;
    },
    start, ready, close, count, run, tree,
    carry: fn => { const id = current; return id ? (...args) => within(id, fn, args) : fn; },
    get current() { return current; },
    spans: () => [...all.values()].map(({row, ...s}) => s),
    openSpans: () => [...open].map(id => all.get(id)).map(({id, type, name}) => ({id, type, name})),
    rows: () => [...rows.values()], reset() { for (const id of open) if (all.get(id).recorded) open.delete(id); rows.clear(); forget(0); }
  });
})();
