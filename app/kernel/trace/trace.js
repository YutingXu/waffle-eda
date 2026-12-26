"use strict";
// What ran: a span for each job and each request in it, with its owner, its cause and how it ended. The last ended
// jobs stay readable as text (tree). Names are the ids that code registers, so a trace holds nothing of a project.
// The trace calls nothing and names no timer, worker or part of the page (tests/core/jobs.cjs).
//   open(type, name, {owner, cause, parent}) -> id, count(id, name), close(id, outcome)
//   tree(id) -> text, openSpans() -> [{id, type, name}], totals() -> {name: n}
globalThis.WaffleTrace = (() => {
  const KEEP = 64;
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const open = new Map(), trees = new Map(), counted = new Map();
  let last = 0;
  const add = (map, name) => { map.set(name, (map.get(name) || 0) + 1); };
  // An app package is one plain word. A manifest's id (publisher.name) could be private, so it is not kept.
  const known = owner => /^[a-z0-9]+$/.test(owner) ? owner : "extension";

  function count(id, name) {
    add(counted, name);
    const span = open.get(id);
    if (span) add(span.counts, name);
  }
  function close(id, outcome) {
    const span = open.get(id);
    if (!span) return;
    span.ended = now(); span.outcome = outcome;
    open.delete(id); add(counted, span.type + " " + outcome);
    if (!span.parent) for (const old of trees.keys()) { if (trees.size <= KEEP) break; if (!open.has(old)) trees.delete(old); }
  }
  const ms = (from, until) => Math.round(until - from) + " ms";
  function text(span, indent) {
    const who = [span.owner, span.cause].filter(Boolean).join(", ");
    const line = [span.type + " " + span.name + (who ? " (" + who + ")" : ""), span.outcome || "open",
      ...(span.ended ? [ms(span.at, span.ended)] : []), ...[...span.counts].map(([name, n]) => name + " " + n)].join(", ");
    return [indent + line, ...span.children.map(child => text(child, indent + "  "))].join("\n");
  }
  return Object.freeze({
    open(type, name, {owner, cause, parent} = {}) {
      const above = open.get(parent) || null;
      const span = {id: ++last, type, name, owner: owner ? known(owner) : above?.owner, cause, parent: above?.id, at: now(), ended: 0, outcome: "", counts: new Map(), children: []};
      open.set(span.id, span); add(counted, type);
      if (above) above.children.push(span); else trees.set(span.id, span);
      return span.id;
    },
    count, close,
    tree: id => trees.has(id) ? text(trees.get(id), "") : "",
    openSpans: () => [...open.values()].map(({id, type, name}) => ({id, type, name})),
    totals: () => Object.fromEntries(counted)
  });
})();
