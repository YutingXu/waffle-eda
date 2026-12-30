"use strict";
// How the agent is told of problems (WaffleAgentProblems), alike by every tool: the findings that the app lists and counts
// (WaffleFindings, WaffleChecks), so a total here is the number that the user sees for the same objects. Headless.
//   told(findings, {limit, offset, most, fit}, designs) -> {total, by_severity, by_type, items, next_offset}
//     total and the counts are of all findings. items: a page of them, most: at most so many of each rule, fit: in at most so many characters
//   LONG               the characters of a list that an answer has room for
//   worst(findings)    the worst first
//   typeOf(check)      the type by which run_drc and run_erc take it: "unrouted" of layout.unrouted, "cross.sync" as it is
//   names(designs)     {object(ID) -> {name, own}, document(ID)}: from the first of these designs that has it. own: the name alone tells it
globalThis.WaffleAgentProblems = (() => {
  const G = globalThis, EACH = 5, LONG = 16000;
  const typeOf = check => check.replace(/^(layout|schematic)\./, "");
  // Copper that joins two nets, and pads that nothing joins, are what a board fails by. Then the severity, then the order of the rules.
  const WORST = ["short", "unrouted"];
  function rank(v) {
    const first = WORST.indexOf(typeOf(v.check)), order = G.WaffleRules?.ORDER.indexOf(typeOf(v.check)) ?? -1;
    return first >= 0 ? first - WORST.length : G.WaffleFindings.RANK[v.severity] + (order < 0 ? .999 : order / 1000);
  }
  const groups = findings => [...Map.groupBy(findings, v => typeOf(v.check))].map(([type, of]) => ({type, of, rank: Math.min(...of.map(rank))})).sort((a, b) => a.rank - b.rank);
  const worst = findings => findings.map(v => [rank(v), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  /** One of each type, then a few more of each in turn. */
  function ranked(findings) {
    const types = groups(findings), out = types.map(({of}) => of[0]);
    for (let at = 1; out.length < findings.length; at += EACH) for (const {of} of types) out.push(...of.slice(at, at + EACH));
    return out;
  }
  const round = v => typeof v === "number" ? Math.round(v * 1e4) / 1e4 + 0 : v;
  function names(designs) {
    const T = G.WaffleDraftTitles, docs = new Map(), items = new Map();
    for (const p of designs) for (const d of p.documents) {
      if (!docs.has(d.id)) docs.set(d.id, T.document(p, d));
      for (const i of d.items || []) if (!items.has(i.id)) items.set(i.id, i);
    }
    return {document: id => docs.get(id) ?? id, object: id => { const i = items.get(id); return i && {name: T.object(i), own: i.kind === "part" && !!i.ref}; }};
  }
  function row(v, {document, object}) {
    const of = v.objects.map(o => { const called = object(o.id); return {...(!called?.own && {id: o.id}), ...(called && {name: called.name}), ...(o.doc && o.doc !== v.doc && {document_id: document(o.doc)})}; });
    const at = (v.at.find(p => p.doc === v.doc) || v.at[0])?.point, m = v.measure;
    return {type: typeOf(v.check), severity: v.severity, title: v.text, ...(v.detail && {detail: v.detail}), ...(m?.actual != null && {actual: round(m.actual), required: round(m.required), limit: m.limit, unit: m.unit}),
      document_id: v.doc == null ? null : document(v.doc), ...(at && {at: at.map(round)}), objects: of};
  }
  function told(findings, {limit = 20, offset = 0, most = Infinity, fit = Infinity} = {}, designs) {
    const seen = new Map(), rows = ranked(findings).filter(v => { const rule = v.ruleId || v.check, n = (seen.get(rule) || 0) + 1; seen.set(rule, n); return n <= most; });
    const called = names(designs), severities = Map.groupBy(findings, v => v.severity), items = [];
    for (let size = 0; items.length < limit && offset + items.length < rows.length; ) {
      const item = row(rows[offset + items.length], called);
      if ((size += JSON.stringify(item).length) > fit && items.length) break;
      items.push(item);
    }
    const next = offset + items.length;
    return {total: findings.length, ...(findings.length && {by_severity: Object.fromEntries(G.WaffleFindings.TIERS.filter(t => severities.has(t)).map(t => [t, severities.get(t).length])),
      by_type: Object.fromEntries(groups(findings).map(({type, of}) => [type, of.length]))}), items, ...(next < rows.length && {next_offset: next})};
  }
  return Object.freeze({told, worst, typeOf, names, LONG});
})();
