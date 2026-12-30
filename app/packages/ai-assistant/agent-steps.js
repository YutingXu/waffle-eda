"use strict";
// A suggestion in steps (WaffleAgentSteps). The agent's draft hands over its steps in the order they were made,
// {steps: [{id, title, tool, needs: [stepId], ops: [WaffleProposal operation]}]}, each on the result of those before it.
// Here they become one proposal whose rows can be ticked: proposal.steps = [{id, title, ops: [operation number], needs: [row number]}].
// Steps on the same object are one row, since only their joined result can be applied. A row needs the earlier ones
// that it was built on, so a set of ticks that holds what its rows need always is a design of its own. Headless.
globalThis.WaffleAgentSteps = (() => {
  const G = globalThis, P = () => G.WaffleProposal, idOf = op => op.op === "add" ? op.value.id : op.id;
  // The fields of a project or document are apart from each other; an item or a library part is one object.
  const objectOf = op => [op.target, op.document, idOf(op), op.target === "project" || op.target === "document" ? op.path?.[0] : ""].join("\0");
  const words = v => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(words) : [];
  const get = (map, key, make) => map.get(key) ?? map.set(key, make()).get(key);

  /** What each step leaves for later ones (gives) and what it builds on (wants), as keys. A piece of copper builds on what was
   *  done to its net or to a part on it, a wire on the pins it meets, and any object on the new ones it names. */
  function ties(steps, project) {
    const docs = new Map(project.documents.map(d => [d.id, d])), defs = new Map((project.library || []).map(d => [d.id, d])), items = new Map();
    const ids = new Set(steps.flatMap(s => s.ops.map(op => op.target === "item" ? idOf(op) : null)));
    for (const d of project.documents) for (const item of d.items) if (ids.has(item.id)) items.set(item.id, item);
    return steps.map(step => {
      const gives = new Set(), wants = new Set(), own = step.ops.filter(op => op.target === "item");
      const mark = (documentId, item) => {
        const doc = docs.get(documentId), sheet = doc?.kind === "schematic", part = item.kind === "part";
        const at = !sheet ? [item.net, ...Object.values(item.pinNets || {})].filter(Boolean).map(net => String(net).toLowerCase())
          : (part ? G.Waffle.pins(item, defs.get(item.def), "schematic").map(pin => pin.at) : item.points || [[item.x, item.y]]).filter(q => q.every(Number.isFinite)).map(q => q.map(v => Math.round(v * 1e4)).join());
        for (const key of at) { gives.add(documentId + "\0" + key); if (!part) wants.add(documentId + "\0" + key); }
        if (sheet) gives.add("sheet");
      };
      for (const op of step.ops) {
        if (op.target === "library" && op.op === "add") defs.set(op.value.id, op.value);
        if (op.op === "add") gives.add("new\0" + op.value.id);
        if (op.op === "remove") wants.add("free\0" + op.id);
        for (const word of words(op.op === "add" ? op.value : op.after)) wants.add("new\0" + word);
        for (const word of words(op.before)) gives.add("free\0" + word); // a designator or a library part that is free again
        const ref = op.op === "add" ? op.value.ref : op.path?.[0] === "ref" ? op.after : null;
        if (ref) wants.add("free\0" + ref);
      }
      if (step.tool === "update_board") wants.add("sheet");
      const before = new Map();
      for (const op of own) if (op.op !== "add" && items.has(op.id)) before.set(op.id, {op: "add", target: "item", document: op.document, after_id: null, value: items.get(op.id)});
      for (const op of before.values()) { mark(op.document, op.value); items.delete(op.value.id); }
      for (const op of P().compose([[...before.values()], own])) if (op.op === "add") { items.set(op.value.id, op.value); mark(op.document, op.value); }
      return {gives, wants};
    });
  }

  /** The one proposal of a draft, or null when its steps come to nothing. head: tool, summary and revision, as a proposal has them. */
  function suggestion({steps}, project, head = {}) {
    const ops = P().compose(steps.map(s => s.ops)), rowOf = steps.map((_, i) => i), first = new Map(), known = ties(steps, project), givers = new Map();
    if (!ops.length) return null;
    const join = (a, b) => { const [to, from] = [Math.min(a, b), Math.max(a, b)]; rowOf.forEach((r, i) => { if (r === from) rowOf[i] = to; }); };
    steps.forEach((step, i) => { for (const op of step.ops) join(rowOf[get(first, objectOf(op), () => i)], rowOf[i]); });
    const needs = steps.map(() => new Set()), at = new Map(steps.map((s, i) => [s.id, i]));
    steps.forEach((step, i) => {
      const on = [...(step.needs || []).map(id => at.get(id)), ...[...known[i].wants].flatMap(key => givers.get(key) || [])];
      for (const n of on) if (n != null && rowOf[n] !== rowOf[i]) needs[rowOf[i]].add(rowOf[n]);
      for (const key of known[i].gives) get(givers, key, () => []).push(i);
    });
    // What a need needs, too. (A set grows while it is read.)
    for (const set of needs) for (const n of set) for (const more of needs[n]) set.add(more);
    const mine = steps.map(() => []);
    ops.forEach((op, n) => mine[rowOf[first.get(objectOf(op))]].push(n));
    const kept = steps.flatMap((_, i) => mine[i].length ? [i] : []);
    const titled = i => { const all = [...new Set(steps.filter((_, n) => rowOf[n] === i).map(s => s.title))]; return all.length > 3 ? [...all.slice(0, 2), all.length - 2 + " more"].join(", ") : all.join(", "); };
    return {format: "atrium-ai", version: 2, project: project.name ?? "", document_ids: [...new Set(ops.map(op => op.document ?? (op.target === "document" ? op.id : null)).filter(id => id && project.documents.some(d => d.id === id)))],
      source_sha256: null, ...head, ops, steps: kept.map(i => ({id: steps[i].id, title: titled(i), ops: mine[i], needs: [...needs[i]].filter(n => n !== i && kept.includes(n)).map(n => kept.indexOf(n)).sort((a, b) => a - b)}))};
  }

  /** The rows of any proposal: its steps, or one for each operation. */
  const rows = proposal => proposal.steps ?? (proposal.ops || []).map((_, n) => ({ops: [n], needs: []}));
  /** A change without steps whose operations belong together: connected wires that move with their part, or a draft that is bound to its review. */
  const whole = proposal => !proposal.steps && (!!proposal.editor_source || (proposal.ops || []).some(op => op.op !== "set" || op.path?.[0] === "points"));
  const isOn = (row, on) => row.ops.every(n => on.has(n));
  /** Ticks row number n, and what it needs; or unticks it, and what needs it. on: the ticked operations (a Set, changed here). */
  function tick(proposal, on, n, yes) {
    const all = rows(proposal), put = i => { for (const op of all[i].ops) if (yes) on.add(op); else on.delete(op); };
    put(n);
    all.forEach((row, i) => { if (yes ? all[n].needs.includes(i) : row.needs.includes(n)) put(i); });
  }

  /** What the ticks choose, for WaffleProposal and the review: the operation numbers (undefined for all of them), the chosen steps, and the checked
   *  operations in their order. */
  function picked({result: {proposal}, enabledOps}) {
    const on = enabledOps ?? new Set(proposal.ops.keys()), chosen = rows(proposal).filter(row => isOn(row, on));
    return {select: on.size === proposal.ops.length ? undefined : [...on].sort((a, b) => a - b), steps: proposal.steps && chosen.map(row => ({title: row.title, state: "done", changes: row.ops.length})),
      sorted: checked => { const by = new Map(checked.map(c => [c.index, c])); return chosen.flatMap(row => row.ops.flatMap(n => by.get(n) ?? [])); }};
  }

  /** Why each row does not fit the design any more ("" where it does), or null when all of it fits together. */
  function misfits(proposal, project) {
    const all = rows(proposal), ends = new Map();
    // Where the object that a new one stood behind is gone, the new one goes to the end of its list: an order that no one saw is no clash.
    if (proposal.steps) {
      const made = new Set(proposal.ops.map(op => op.op === "add" ? op.value.id : null)), listOf = op => (op.target === "item" ? project.documents.find(d => d.id === op.document)?.items : project.library) || [];
      for (const op of proposal.ops) if (op.op === "add" && op.after_id != null && !made.has(op.after_id)) op.after_id = get(ends, op.after_id, () => { const list = listOf(op); return list.some(v => v.id === op.after_id) ? op.after_id : list.at(-1)?.id ?? null; });
    }
    let test;
    const said = ops => { try { (test ??= P().inspector(proposal, project))(ops); return ""; } catch (error) { return error.message; /* silent: probe */ } };
    const why = said(proposal.ops.keys());
    if (!why) return null;
    if (whole(proposal)) return all.map(() => why);
    const out = [], kept = new Set(), opsOf = set => [...set].flatMap(i => all[i].ops);
    all.forEach((row, i) => {
      if (kept.has(i)) { out[i] = ""; return; }
      const more = [i, ...row.needs];
      out[i] = row.needs.map(n => out[n]).find(Boolean) || said(opsOf(new Set([...kept, ...more])));
      if (!out[i]) for (const n of more) kept.add(n);
    });
    return out;
  }
  /** Brings a suggestion that waits in line with the design as it is now, and says whether that changed anything. A row that no longer
   *  fits loses its tick, and has it again once it fits; with no row left the suggestion is out of date. turn.unfit: misfits(). */
  function refresh(turn, project, revision) {
    const proposal = turn.result?.proposal, was = String([turn.proposal, turn.unfit]);
    if (!proposal?.ops?.length || turn.applying || turn.proposal !== "pending" && !(turn.proposal === "stale" && turn.unfit)) return false;
    // A draft that is bound to its review is bound to the revision too (ai.js).
    const all = rows(proposal), bound = proposal.editor_source && turn.proposalBaseRevision != null && turn.proposalBaseRevision !== revision;
    const unfit = bound ? all.map(() => "The design changed after this suggestion.") : misfits(proposal, project);
    const on = turn.enabledOps ??= new Set(proposal.ops.keys());
    all.forEach((row, i) => {
      const now = !!unfit?.[i], before = !!turn.unfit?.[i];
      if (now && !before && isOn(row, on)) (turn.held ??= new Set()).add(i);
      if (now) for (const n of row.ops) on.delete(n);
      else if (before && turn.held?.delete(i)) for (const n of row.ops) on.add(n);
    });
    const none = !!unfit && unfit.every(Boolean);
    Object.assign(turn, {unfit, proposal: none ? "stale" : "pending", proposalError: none ? unfit[0] : undefined});
    return String([turn.proposal, turn.unfit]) !== was;
  }

  return Object.freeze({suggestion, rows, whole, isOn, tick, picked, refresh});
})();
