"use strict";
// A suggestion in steps (WaffleAgentSteps). The agent's draft hands over its steps in the order they were made,
// {steps: [{id, title, tool, needs: [stepId], ops: [WaffleProposal operation]}]}, each on the result of those before it.
// Here they become one proposal whose rows can be ticked: proposal.steps = [{id, title, note?, ops: [operation number],
// needs: [row number], synced, made: [stepId]}]. Steps on the same object are one row, since only their joined result can be applied; what
// leaves it in its place (its value, its width) is apart from what moves it. A
// row needs the earlier ones that it was built on, so a set of ticks that holds what its rows need is a design of its own.
// synced: an update of the board from the schematic is in the row. Headless.
globalThis.WaffleAgentSteps = (() => {
  const G = globalThis, P = () => G.WaffleProposal;
  const idOf = op => op.op === "add" ? op.value.id : op.id;
  const get = (map, key, make) => map.get(key) ?? map.set(key, make()).get(key);
  const words = v => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(words) : [];

  /** What each of these operations is on, as a key. The fields of a project or document are apart from each other, and so is what is changed
   *  in place on an item from the rest of it, unless one of them adds or removes the item. A library part is one object. */
  function objectOf(ops) {
    const whole = new Set(ops.filter(op => op.op !== "set").map(idOf));
    return op => [op.target, op.document, idOf(op), op.target === "project" || op.target === "document" ? op.path[0] : !whole.has(op.id) && P().inPlace(op) ? "in place" : ""].join("\0");
  }

  /** The items of the design that the operations are on, by ID, in one reading of it. */
  function itemsOf(ops, project) {
    const ids = new Set(), documents = new Set(), found = new Map();
    for (const op of ops) if (op.target === "item" && op.op !== "add") { ids.add(op.id); documents.add(op.document); }
    for (const doc of project?.documents || []) if (documents.has(doc.id)) for (const item of doc.items) if (ids.has(item.id)) found.set(item.id, item);
    return found;
  }

  // ------------------------------------------------------------------ what a step is built on

  /** Where an item meets others: copper and pads by net, wires and pins by place. */
  function contacts(item, sheet, defs) {
    if (!sheet) return [item.net, ...Object.values(item.pinNets || {})].filter(Boolean).map(net => String(net).toLowerCase());
    const points = item.kind === "part" ? G.Waffle.pins(item, defs.get(item.def), "schematic").map(pin => pin.at) : item.points || [[item.x, item.y]];
    return points.filter(at => at.every(Number.isFinite)).map(at => at.map(v => Math.round(v * 1e4)).join());
  }

  /** The names an operation brings in or lets go: a new object is wanted by those that name it, and an ID or a designator
   *  can only be taken, or a library part removed, once nothing has it any more. */
  function names(op, {gives, wants}) {
    const designator = value => P().designator(op.op !== "set" ? value : op.path[0] === "ref" ? {kind: "part", ref: value} : null);
    const old = designator(op.before), next = designator(op.op === "add" ? op.value : op.after);
    if (op.op === "add") gives.add("new\0" + op.value.id);
    for (const word of words(op.op === "add" ? op.value : op.after)) wants.add("new\0" + word);
    for (const word of words(op.before)) gives.add("free\0" + word);
    if (op.op === "remove") wants.add("free\0" + op.id);
    if (old) gives.add("designator\0" + old);
    if (next) wants.add("designator\0" + next);
  }

  /** What each step leaves for later ones (gives) and what it builds on (wants), as keys. A piece of copper builds on what
   *  was done to its net or to a part on it (not on a new value or width: those stay in place), a wire on the pins it meets, and an update of the board on the sheets. */
  function ties(steps, project) {
    const kinds = new Map(project.documents.map(d => [d.id, d.kind])), defs = new Map((project.library || []).map(d => [d.id, d]));
    const items = itemsOf(steps.flatMap(step => step.ops), project);
    return steps.map(step => {
      const tie = {gives: new Set(), wants: new Set()}, own = step.ops.filter(op => op.target === "item" && !P().inPlace(op));
      const meet = (document, item) => {
        const sheet = kinds.get(document) === "schematic";
        for (const at of contacts(item, sheet, defs)) { tie.gives.add(document + "\0" + at); if (item.kind !== "part") tie.wants.add(document + "\0" + at); }
      };
      for (const op of step.ops) { if (op.target === "library" && op.op === "add") defs.set(op.value.id, op.value); names(op, tie); if (kinds.get(op.document) === "schematic") tie.gives.add("sheet"); }
      if (step.tool === "update_board") tie.wants.add("sheet");
      // The objects of the step before it and after it, which is where the next one finds them.
      const before = new Map(own.filter(op => items.has(op.id)).map(op => [op.id, {op: "add", target: "item", document: op.document, after_id: null, value: items.get(op.id)}]));
      for (const op of before.values()) { meet(op.document, op.value); items.delete(op.value.id); }
      for (const op of P().compose([[...before.values()], own])) if (op.op === "add") { items.set(op.value.id, op.value); meet(op.document, op.value); }
      return tie;
    });
  }

  // ------------------------------------------------------------------ from steps to rows

  /** The row of each step, told by its first step: steps on the same object are in one. */
  function joined(steps) {
    const rowOf = steps.map((_, i) => i), first = new Map(), object = objectOf(steps.flatMap(step => step.ops));
    steps.forEach((step, i) => {
      for (const op of step.ops) {
        const a = rowOf[get(first, object(op), () => i)], b = rowOf[i];
        if (a !== b) rowOf.forEach((row, n) => { if (row === Math.max(a, b)) rowOf[n] = Math.min(a, b); });
      }
    });
    return {rowOf, rowFor: op => rowOf[first.get(object(op))]};
  }

  /** The rows that each row needs, with what those need in turn. */
  function needsOf(steps, rowOf, project) {
    const needs = steps.map(() => new Set()), at = new Map(steps.map((step, i) => [step.id, i])), givers = new Map();
    ties(steps, project).forEach(({gives, wants}, i) => {
      const on = [...(steps[i].needs || []).map(id => at.get(id)), ...[...wants].flatMap(key => givers.get(key) || [])];
      for (const n of on) if (n != null && rowOf[n] !== rowOf[i]) needs[rowOf[i]].add(rowOf[n]);
      for (const key of gives) get(givers, key, () => []).push(i);
    });
    for (const set of needs) for (const n of set) for (const more of needs[n]) set.add(more); // a set grows while it is read
    return needs;
  }

  function titleOf(steps) {
    const all = [...new Set(steps.map(step => step.title))];
    return all.length > 3 ? [...all.slice(0, 2), all.length - 2 + " more"].join(", ") : all.join(", ");
  }

  /** The one proposal of a draft, or null when its steps come to nothing. head: tool, summary and revision, as a proposal has them. */
  function suggestion({steps}, project, head = {}) {
    if (steps.some(step => step.ops.some(op => op.target === "document" && op.op !== "set"))) throw Error("A suggestion in steps cannot add or remove a whole sheet or board.");
    const ops = P().compose(steps.map(step => step.ops));
    if (!ops.length) return null;
    const {rowOf, rowFor} = joined(steps), needs = needsOf(steps, rowOf, project), mine = steps.map(() => []);
    ops.forEach((op, n) => mine[rowFor(op)].push(n));
    const kept = steps.flatMap((_, i) => mine[i].length ? [i] : []); // a row that came to nothing is left out
    const rows = kept.map(i => {
      const made = steps.filter((_, n) => rowOf[n] === i);
      return {id: steps[i].id, title: titleOf(made), ops: mine[i], needs: kept.flatMap((other, n) => other !== i && needs[i].has(other) ? [n] : []), synced: made.some(step => step.tool === "update_board"), made: made.map(step => step.id), ...(made.some(step => step.note) && {note: [...new Set(made.map(step => step.note).filter(Boolean))].join(". ")})};
    });
    const documents = new Set(ops.map(op => op.document ?? (op.target === "document" ? op.id : null)));
    return {format: "atrium-ai", version: 2, project: project.name ?? "", document_ids: project.documents.map(d => d.id).filter(id => documents.has(id)), source_sha256: null, ...head, ops, steps: rows};
  }

  // ------------------------------------------------------------------ the ticks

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

  // ------------------------------------------------------------------ the question after it

  /** The suggestion that the next question goes on from: the newest that waits and came from a draft (turn.result.draft: its steps). */
  const waiting = turns => turns.findLast(turn => turn.proposal === "pending" && turn.result?.draft);
  const landed = turn => turn.proposal === "applied" || turn.proposal === "undone";
  /** The steps of these rows, by ID. */
  const madeOf = list => new Set(list.flatMap(row => row.made));
  /** Where the draft of that question starts (WaffleAgentDraft.open): the steps that are ticked, under their own IDs. */
  function goOn(turn) {
    const {proposal, draft} = turn.result, out = madeOf(rows(proposal).filter(row => turn.enabledOps && !isOn(row, turn.enabledOps))), steps = [];
    for (const step of draft) if (out.has(step.id) || step.needs.some(id => out.has(id))) out.add(step.id); else steps.push(step);
    return {steps, serial: Math.max(...draft.map(step => Number(step.id.slice(1)))), waits: () => !landed(turn)};
  }
  /** What a question made of the suggestion that it went on from (turn.from) takes its place, also when it took all of it
   *  back. made: how its draft ended, or nothing where it left it as it was. What the user left out meanwhile stays out. */
  function replace(turn, made) {
    const {from: old, result: {proposal}} = turn;
    delete turn.from;
    if (!old || landed(old) || !made || made.suggestionRefused) return;
    const out = madeOf(rows(old.result.proposal).filter((row, i) => old.enabledOps && !isOn(row, old.enabledOps) && !old.held?.has(i)));
    if (proposal) {
      turn.enabledOps = new Set(proposal.ops.keys());
      proposal.steps.forEach((row, n) => { if (row.made.some(id => out.has(id))) tick(proposal, turn.enabledOps, n, false); });
    }
    old.proposal = "replaced";
    delete old.result.draft;
  }

  /** The operations with a place in this design for each new object. The one that it stands behind can be gone since: a step taken
   *  back, or an edit of the user. Then it goes to the end of its list: an order that no one saw is no clash. The suggestion keeps
   *  its own places, which are good again after Undo. */
  function placed(ops, p) {
    const lists = new Map();
    let moved = false;
    const out = ops.map(o => {
      if (o.op === "set") return o;
      const key = o.target + "/" + (o.document ?? "");
      let ids = lists.get(key);
      if (!ids) lists.set(key, ids = new Set((o.target === "library" ? p.library : o.target === "document" ? p.documents : p.documents.find(d => d.id === o.document)?.items || []).map(x => x.id)));
      if (o.op === "remove") { ids.delete(o.id); return o; }
      const stands = o.after_id == null || ids.has(o.after_id), after_id = stands ? o.after_id : [...ids].at(-1) ?? null;
      ids.add(o.value.id);
      moved ||= !stands;
      return stands ? o : {...o, after_id};
    });
    return moved ? out : ops;
  }

  /** The suggestion as it goes into this design. */
  function fitted(proposal, project) {
    const ops = proposal.steps ? placed(proposal.ops, project) : proposal.ops;
    return ops === proposal.ops ? proposal : {...proposal, ops};
  }

  /** What the ticks choose, for WaffleProposal and the review: the proposal as it goes into this design, the operation numbers (undefined
   *  for all of them), the chosen steps with the documents they change, and the checked operations in their order. */
  function picked({result: {proposal}, enabledOps}, project) {
    const names = row => [...new Set(row.ops.map(n => proposal.ops[n].document ?? proposal.ops[n].id))].map(id => project.documents.find(d => d.id === id)?.name).filter(Boolean).join(", ");
    const on = enabledOps ?? new Set(proposal.ops.keys()), chosen = rows(proposal).filter(row => isOn(row, on));
    return {proposal: fitted(proposal, project), select: on.size === proposal.ops.length ? undefined : [...on].sort((a, b) => a - b),
      steps: proposal.steps && chosen.map(row => ({title: row.title, state: "done", result: names(row), changes: row.ops.length})),
      sorted: checked => { const by = new Map(checked.map(c => [c.index, c])); return chosen.flatMap(row => row.ops.flatMap(n => by.get(n) ?? [])); }};
  }

  // ------------------------------------------------------------------ held against the design as it is now

  // A reviewed change is applied past the locks (Waffle.locks, "checked"), so what the user has locked since is asked here,
  // with the exceptions of Waffle.locks: lines and dimensions follow what they are attached to, and an update of the board
  // brings nets and channels up to date.
  const LINES = new Set(["wire", "bus", "signalharness", "junction"]), SYNCED = new Set(["net", "channel", "channelGroup"]);
  /** The locked objects of the design that a row would change. */
  function lockedBy(row, ops, items) {
    const {locks} = G.Waffle, own = row.ops.map(n => ops[n]).filter(op => items.has(op.id));
    const moved = new Set(own.filter(op => op.op === "set" && /^(x|y|angle|mirror)$/.test(op.path[0]) && !LINES.has(items.get(op.id).kind)).map(op => op.document));
    const follows = op => op.path[0] === "dimension" || row.synced && SYNCED.has(op.path[0]) || LINES.has(items.get(op.id).kind) && moved.has(op.document);
    const held = own.filter(op => locks.is(items.get(op.id)) && (op.op === "remove" || locks.holds(op.path[0]) && !follows(op)));
    return [...new Set(held.map(op => items.get(op.id)))];
  }

  /** The locked objects of the design that a step of a draft would change: the rule that Apply holds it to. */
  const lockedIn = ({tool, ops}, project) => lockedBy({ops: [...ops.keys()], synced: tool === "update_board"}, ops, itemsOf(ops, project));

  /** Why each row does not fit the design any more, {text, short} or null where it does; or null when all of it fits together. */
  function misfits(proposal, project) {
    const all = rows(proposal), items = itemsOf(proposal.ops, project), together = whole(proposal);
    const locked = (together ? [{ops: [...proposal.ops.keys()]}] : all).map(row => {
      const held = lockedBy(row, proposal.ops, items), short = held.length && G.Waffle.locks.named(held);
      return short ? {text: short + ".", short} : null;
    });
    let test;
    const said = ops => {
      try { (test ??= P().inspector(fitted(proposal, project), project))(ops); return null; }
      catch (error) { return {text: error.message, short: "No longer fits"}; /* silent: probe */ }
    };
    const why = locked.find(Boolean) || said(proposal.ops.keys());
    if (!why) return null;
    if (together) return all.map(() => why);
    const out = [], kept = new Set();
    all.forEach((row, i) => {
      if (kept.has(i)) { out[i] = null; return; }
      const more = [i, ...row.needs];
      out[i] = more.map(n => out[n] || locked[n]).find(Boolean) || said([...new Set([...kept, ...more])].flatMap(n => all[n].ops));
      if (!out[i]) for (const n of more) kept.add(n);
    });
    return out;
  }

  /** Brings a suggestion that waits in line with the design as it is now, and says whether that changed anything. A row that no longer
   *  fits loses its tick, and has it again once it fits; with no row left the suggestion is out of date. turn.unfit: misfits(). */
  function refresh(turn, project, revision) {
    const proposal = turn.result?.proposal, state = () => JSON.stringify([turn.proposal, turn.unfit ?? null]), was = state();
    if (!proposal?.ops?.length || turn.applying || turn.proposal !== "pending" && !(turn.proposal === "stale" && turn.unfit)) return false;
    // A draft that is bound to its review is bound to the revision too (ai.js).
    const all = rows(proposal), bound = proposal.editor_source && turn.proposalBaseRevision != null && turn.proposalBaseRevision !== revision;
    const unfit = bound ? all.map(() => ({text: "The design changed after this suggestion.", short: "No longer fits"})) : misfits(proposal, project);
    const on = turn.enabledOps ??= new Set(proposal.ops.keys());
    all.forEach((row, i) => {
      const now = !!unfit?.[i], before = !!turn.unfit?.[i];
      if (now && !before && isOn(row, on)) (turn.held ??= new Set()).add(i);
      if (now) for (const n of row.ops) on.delete(n);
      else if (before && turn.held?.delete(i)) for (const n of row.ops) on.add(n);
    });
    const none = !!unfit && unfit.every(Boolean);
    Object.assign(turn, {unfit, proposal: none ? "stale" : "pending", proposalError: none ? unfit[0].text : undefined});
    if (state() === was) return false;
    turn.refused = null; // said of what was ticked then (ai-ui.js)
    return true;
  }

  return Object.freeze({suggestion, itemsOf, lockedIn, rows, whole, isOn, tick, waiting, goOn, replace, placed, picked, refresh});
})();
