"use strict";
// A suggestion in steps (WaffleAgentSteps). The agent's draft hands over its steps in the order they were made,
// {steps: [{id, title, tool, needs: [stepId], ops: [WaffleProposal operation]}]}, each on the result of those before it.
// Here they become one proposal whose rows can be ticked, each told by what it comes to and not by the steps that made it:
// proposal.steps = [{id, title, clause?, verb?, name?, also? (WaffleChangeTitles), note?, ops: [operation number], needs: [row number], synced}].
// A part is one row, and so is the copper of a net; an operation that several rows share (a new library part) is in each of them.
// A row needs those that it was built on, two rows can need each other, and a set of ticks that holds what its rows need is a
// design of its own. synced: an update of the board from the schematic is in the row. Headless.
globalThis.WaffleAgentSteps = (() => {
  const G = globalThis, P = () => G.WaffleProposal, Titles = G.WaffleChangeTitles;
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

  /** The library of the design with the parts that the operations bring along, by ID. */
  const libraryWith = (ops, project) => new Map([...project.library || [], ...ops.flatMap(op => op.op === "add" && op.target === "library" ? [op.value] : [])].map(def => [def.id, def]));

  // ------------------------------------------------------------------ what a step is built on

  /** Where an item meets others: copper and pads by net, wires and pins by place. */
  function contacts(item, sheet, defs) {
    if (!sheet) return [item.net, ...Object.values(item.pinNets || {})].filter(Boolean).map(net => String(net).toLowerCase());
    const points = item.kind === "part" ? G.Waffle.pins(item, defs.get(item.def), "schematic").map(pin => pin.at) : item.points || [[item.x, item.y]];
    return points.filter(at => at.every(Number.isFinite)).map(at => at.map(v => Math.round(v * 1e4)).join());
  }

  /** The names an operation brings in or lets go: a new object is wanted by those that name it, and an ID
   *  can only be taken, or a library part removed, once nothing has it any more. Parts that hand on a designator are one row (grouped). */
  function names(op, {gives, wants}) {
    if (op.op === "add") gives.add("new\0" + op.value.id);
    for (const word of words(op.op === "add" ? op.value : op.after)) wants.add("new\0" + word);
    for (const word of words(op.before)) gives.add("free\0" + word);
    if (op.op === "remove") wants.add("free\0" + op.id);
  }

  // ------------------------------------------------------------------ from steps to rows

  // On a sheet these are drawn at the pins of a part and belong to it. On a board copper belongs to its net.
  const LINES = new Set(["wire", "bus", "signalharness", "junction"]), COPPER = new Set(["track", "arc", "via", "polygon"]), SYNCED = new Set(["net", "channel", "channelGroup"]), NETS = new Set([...SYNCED, "pinNets"]);
  /** The row of every operation, told by what it is about: one row for a part on its sheet and its board, with the wires and labels that are new at its
   *  pins, one for the copper of a net, and one for each step (by its title) that does anything else. What stays in its place (a value, a width) is a row
   *  apart, unless the part becomes another library part: its value, its order number and its footprint are one choice. rowsOf(operation) are row
   *  keys: a new library part is in the row of each part that uses it, and the record of a board update in each row that it made. */
  function grouped(steps, ops, project) {
    const kinds = new Map(project.documents.map(d => [d.id, d.kind])), defs = libraryWith(steps.flatMap(step => step.ops), project);
    const raw = steps.flatMap(step => step.ops), object = objectOf(raw), was = itemsOf(raw, project), objects = new Map(), group = G.WaffleGeometry.keyedUnionFind();
    steps.forEach((step, i) => {
      for (const op of step.ops) {
        const o = get(objects, object(op), () => ({op, ops: [], steps: new Set(), item: was.get(op.id)}));
        o.ops.push(op); o.steps.add(i); if (op.op === "add") o.item = op.value;
      }
    });
    for (const op of ops) if (op.op === "add") objects.get(object(op)).item = op.value;
    const stepKey = o => "step\0" + steps[Math.min(...o.steps)].title, partKey = ref => "part\0" + ref, isSheet = o => kinds.get(o.op.document) === "schematic";
    const still = o => o.ops.every(op => P().inPlace(op)), items = [...objects.values()].filter(o => o.op.target === "item" && o.item), rowOf = new Map();
    // A step that moves, cuts or removes something of the design on a sheet is one there: wires follow their part.
    const redrawn = new Set(items.filter(o => isSheet(o) && !still(o) && o.op.op !== "add").flatMap(o => o.ops.some(op => op.op !== "add" && !P().inPlace(op) && op.path?.[0] !== "def") ? [...o.steps] : []));
    const refsOf = ({item, ops}) => [item, ...ops.flatMap(op => op.op === "set" && op.path[0] === "ref" ? [{kind: "part", ref: op.before}, {kind: "part", ref: op.after}] : [])].map(P().designator).filter(ref => ref != null);
    const swapped = new Set(items.filter(o => o.item.kind === "part" && o.ops.some(op => Titles.swaps(op, defs))).flatMap(refsOf));
    const pins = new Map(), loose = [];
    for (const o of items) {
      const {item, op: {document}} = o, refs = item.kind === "part" ? refsOf(o) : [], place = still(o) && !refs.some(ref => swapped.has(ref)) ? "in place\0" : "";
      if (item.kind === "part") {
        const nets = !isSheet(o) && !place && o.ops.every(op => op.op === "set" && NETS.has(op.path[0]));
        rowOf.set(o, nets ? stepKey(o) : place + partKey(refs[0] ?? item.id));
        for (const ref of refs.slice(1)) group.join(rowOf.get(o), place + partKey(ref));
        if (isSheet(o) && o.ops.some(op => op.op === "add")) for (const at of contacts(item, true, defs)) pins.set(document + "\0" + at, rowOf.get(o));
      } else if (!isSheet(o)) rowOf.set(o, COPPER.has(item.kind) && item.net && !o.ops.every(op => op.op === "set" && NETS.has(op.path[0])) ? place + "net\0" + document + "\0" + item.net : stepKey(o));
      else if (place || [...o.steps].some(i => redrawn.has(i))) rowOf.set(o, stepKey(o));
      else loose.push(o);
      if (isSheet(o) && !place) for (const i of o.steps) if (redrawn.has(i) && rowOf.has(o)) group.join("step\0" + steps[i].title, rowOf.get(o));
    }
    // New wires and labels go to the last new part that they meet, and take along what hangs on them.
    for (let left = loose, more = true; more; ) {
      const met = [];
      left = left.filter(o => { const at = contacts(o.item, true, defs).map(at => o.op.document + "\0" + at).filter(at => pins.has(at)); if (at.length) met.push([o, at]); return !at.length; });
      const order = [...new Set(pins.values())];
      for (const [o, at] of met) rowOf.set(o, at.map(at => pins.get(at)).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0]);
      for (const [o] of met) for (const at of contacts(o.item, true, defs)) if (!pins.has(o.op.document + "\0" + at)) pins.set(o.op.document + "\0" + at, rowOf.get(o));
      more = met.length > 0;
      if (!more) for (const o of left) rowOf.set(o, stepKey(o));
    }
    const users = new Map();
    for (const [o, row] of rowOf) for (const op of o.ops) for (const word of words(op.op === "add" ? op.value : op.after)) if (defs.has(word)) get(users, word, () => new Set()).add(row);
    const synced = o => new Set(items.filter(x => x.op.document === o.op.id && [...x.steps].some(i => o.steps.has(i) && steps[i].tool === "update_board")).map(x => rowOf.get(x)));
    const rowsOf = new Map();
    for (const [key, o] of objects) {
      const shared = o.op.target === "library" ? users.get(idOf(o.op)) : P().isRecord(o.op) ? synced(o) : null;
      rowsOf.set(key, shared?.size ? [...new Set([...shared].map(group.root))] : [group.root(rowOf.get(o) ?? stepKey(o))]);
    }
    return op => rowsOf.get(object(op));
  }

  /** The rows that each row needs, with what those need in turn. A piece of copper builds on what was done to its net or to a part on it
   *  (not on a new value or width: those stay in place), a wire on the pins it meets, the nets of a new part on the board on the wires at its
   *  pins, and any other update of the board on the sheets. */
  function needsOf(steps, project, rowsOf) {
    const kinds = new Map(project.documents.map(d => [d.id, d.kind])), defs = new Map((project.library || []).map(d => [d.id, d]));
    const items = itemsOf(steps.flatMap(step => step.ops), project), needs = new Map(), givers = new Map(), pins = new Map(), held = new Map();
    // held: the places of a sheet where a row has a pin or a label of its own, which needs nothing else to stand there or to have its net.
    const holds = (kind, key, row) => held.get(kind + "\0" + key)?.has(row);
    for (const step of steps) {
      const ties = new Map(), own = step.ops.filter(op => op.target === "item" && !P().inPlace(op)), update = step.tool === "update_board";
      const each = (op, fn) => { for (const row of rowsOf(op)) fn(get(ties, row, () => ({gives: new Set(), wants: new Set(), copper: new Set()})), row); };
      const meet = (op, item, now) => {
        const sheet = kinds.get(op.document) === "schematic", at = contacts(item, sheet, defs).map(at => op.document + "\0" + at);
        if (sheet && item.kind === "part") { if (now) pins.set(item.id, {ref: P().designator(item), at}); else pins.delete(item.id); }
        each(op, (tie, row) => {
          for (const key of at) {
            tie.gives.add(key);
            if (item.kind !== "part" && !(sheet && holds("pin", key, row))) tie[sheet ? "wants" : "copper"].add(key);
            if (now && sheet && !LINES.has(item.kind)) get(held, (item.kind === "part" ? "pin" : "label") + "\0" + key, () => new Set()).add(row);
          }
        });
      };
      for (const op of step.ops) {
        if (op.target === "library" && op.op === "add") defs.set(op.value.id, op.value);
        each(op, tie => { if (!P().isRecord(op)) names(op, tie); if (kinds.get(op.document) === "schematic") tie.gives.add("sheet"); });
      }
      // The objects of the step before it and after it, which is where the next one finds them.
      const before = new Map(own.filter(op => items.has(op.id)).map(op => [op.id, {op: "add", target: "item", document: op.document, after_id: null, value: items.get(op.id)}]));
      for (const op of before.values()) { meet(op, op.value, false); items.delete(op.value.id); }
      for (const op of P().compose([[...before.values()], own])) if (op.op === "add") { items.set(op.value.id, op.value); meet(op, op.value, true); }
      if (update) for (const op of own) each(op, (tie, row) => {
        const ref = op.op === "add" && P().designator(op.value), at = ref && [...pins.values()].filter(pin => pin.ref === ref).flatMap(pin => pin.at);
        if (at?.length) { for (const key of at) if (!holds("label", key, row)) tie.wants.add(key); } else if (op.op !== "remove") tie.wants.add("sheet");
      });
      const need = (row, keys) => {
        for (const key of keys) {
          const given = givers.get(key);
          if (given && !(key.startsWith("new\0") && given.has(row))) for (const other of given) if (other !== row) get(needs, row, () => new Set()).add(other);
        }
      };
      for (const [row, {copper}] of ties) need(row, copper);
      for (const [row, {gives}] of ties) for (const key of gives) get(givers, key, () => new Set()).add(row);
      for (const [row, {wants}] of ties) need(row, wants);
    }
    for (const set of needs.values()) for (const n of set) for (const more of needs.get(n) || []) set.add(more); // a set grows while it is read
    return needs;
  }

  /** The one proposal of a draft, or null when its steps come to nothing. head: tool, summary and revision, as a proposal has them. */
  function suggestion({steps}, project, head = {}, units) {
    if (steps.some(step => step.ops.some(op => op.target === "document" && op.op !== "set"))) throw Error("A suggestion in steps cannot add or remove a whole sheet or board.");
    const ops = P().compose(steps.map(step => step.ops));
    if (!ops.length) return null;
    const rowsOf = grouped(steps, ops, project), needs = needsOf(steps, project, rowsOf), mine = new Map();
    const design = {items: itemsOf(ops, project), defs: libraryWith(ops, project), sheets: new Set(project.documents.filter(d => d.kind === "schematic").map(d => d.id)), units};
    for (const step of steps) for (const op of step.ops) for (const row of rowsOf(op)) get(mine, row, () => ({ops: [], made: new Set()})).made.add(step);
    ops.forEach((op, n) => { for (const row of rowsOf(op)) mine.get(row).ops.push(n); });
    // A row that came to nothing is left out, and one with only a share in what others have too.
    const own = n => rowsOf(ops[n]).length === 1, told = new Set([...mine.values()].filter(row => row.ops.some(own)).flatMap(row => row.ops));
    const kept = [...mine].filter(([, row]) => row.ops.some(own) || row.ops.some(n => !told.has(n)) && row.ops.forEach(n => told.add(n)) === undefined)
      .map(([key, row]) => { const made = [...row.made]; return [key, {ops: row.ops, made, says: Titles.row({ops: row.ops.map(n => ops[n]), titles: made.map(step => step.title)}, design)}]; });
    kept.sort(([, a], [, b]) => Titles.rank(a.says) - Titles.rank(b.says)); // the parts first, then what joins them
    const at = new Map(kept.map(([key], n) => [key, n]));
    const rows = kept.map(([key, {ops, says, made}], n) => {
      const notes = [...new Set(made.map(step => step.note).filter(Boolean))];
      return {id: "r" + (n + 1), ...says, ops,
        needs: [...needs.get(key) || []].flatMap(other => other !== key && at.has(other) ? [at.get(other)] : []).sort((a, b) => a - b), synced: made.some(step => step.tool === "update_board"), ...(notes.length && {note: notes.join(". ")})};
    });
    const documents = new Set(ops.map(op => op.document ?? (op.target === "document" ? op.id : null)));
    return {format: "atrium-ai", version: 2, project: project.name ?? "", document_ids: project.documents.map(d => d.id).filter(id => documents.has(id)), source_sha256: null, ...head, ops, steps: rows};
  }

  // ------------------------------------------------------------------ the ticks

  /** The rows of any proposal: its steps, or one for each operation. */
  const rows = proposal => proposal.steps ?? (proposal.ops || []).map((_, n) => ({ops: [n], needs: []}));
  /** A change without steps whose operations belong together. */
  const whole = proposal => !proposal.steps && P().isWholeOnly(proposal);
  const isOn = (row, on) => row.ops.every(n => on.has(n));
  /** Takes these rows (their numbers) out of the ticked operations; what another ticked row shares with them stays. */
  function drop(all, on, gone) {
    const stay = all.filter((row, i) => !gone.has(i) && isOn(row, on));
    for (const i of gone) for (const n of all[i].ops) on.delete(n);
    for (const row of stay) for (const n of row.ops) on.add(n);
  }
  // The rows that lost their tick only because of another, by the set of ticks: row number to the number of that other one.
  const fell = new WeakMap();
  /** Ticks row number n, and what it needs; or unticks it, and what needs it. A row that went only because of another is back
   *  once that one is. on: the ticked operations (a Set, changed here). */
  function tick(proposal, on, n, yes) {
    const all = rows(proposal), taken = get(fell, on, () => new Map()), put = i => { taken.delete(i); for (const op of all[i].ops) on.add(op); };
    if (!yes) {
      const gone = new Set([n]);
      all.forEach((row, i) => { if (i !== n && row.needs.includes(n) && isOn(row, on)) { gone.add(i); taken.set(i, n); } });
      taken.delete(n); drop(all, on, gone);
      return;
    }
    for (const i of [n, ...all[n].needs]) put(i);
    for (let more = true; more; ) {
      more = false;
      for (const [i, cause] of taken) if (isOn(all[cause], on) && all[i].needs.every(k => isOn(all[k], on) || taken.get(k) === cause)) { put(i); more = true; }
    }
  }

  // ------------------------------------------------------------------ the question after it

  /** The suggestion that the next question goes on from: the newest that waits and came from a draft (turn.result.draft: its steps). */
  const waiting = turns => turns.findLast(turn => turn.proposal === "pending" && turn.result?.draft);
  const landed = turn => turn.proposal === "applied" || turn.proposal === "undone";
  /** The steps of an open suggestion that only the user may apply: those that were not made in Write mode (turn.waits: made in it, and not applied
   *  by itself). They stay so where a later question goes on from them (turn.offered). */
  const offered = turn => new Set((turn.result.draft || []).map(step => step.id).filter(id => !turn.waits || turn.offered?.has(id)));
  /** Whether what a question made in Write mode holds such steps, so that all of it is for the user to apply. */
  const undecided = turn => (turn.result?.draft || []).some(step => turn.offered?.has(step.id));
  /** Where the draft of a question starts (WaffleAgentDraft.open), which goes on from the suggestion of turn.from: its steps under their
   *  own IDs, each with those of its operations whose objects are ticked. A step can have a share in several rows. */
  function goOn(turn) {
    const old = turn.from, {proposal, draft} = old.result, object = objectOf(draft.flatMap(step => step.ops));
    turn.took = new Set(old.enabledOps ?? proposal.ops.keys());
    turn.offered = offered(old);
    const on = new Set([...turn.took].map(n => object(proposal.ops[n]))), left = draft.map(step => ({...step, ops: step.ops.filter(op => on.has(object(op)))})).filter(step => step.ops.length), ids = new Set(left.map(step => step.id));
    return {steps: left.map(step => ({...step, needs: step.needs.filter(id => ids.has(id))})), serial: Math.max(...draft.map(step => Number(step.id.slice(1)))), waits: () => !landed(old)};
  }
  /** What a question made of the suggestion that it went on from takes its place, also when it took all of it back. made: how
   *  its draft ended, or nothing where it left it as it was. What the user left out meanwhile stays out. */
  function replace(turn, made) {
    const {from: old, took, result: {proposal}} = turn;
    delete turn.from; delete turn.took;
    if (!old || landed(old) || !made || made.suggestionRefused) return;
    if (proposal) {
      const {ops} = old.result.proposal, held = new Set(rows(old.result.proposal).flatMap((row, i) => old.held?.has(i) ? row.ops : [])), common = op => P().isRecord(op) || op.target === "library" && op.op === "add"; // of several rows
      const object = objectOf(ops), out = new Set(ops.filter((op, n) => took.has(n) && !old.enabledOps.has(n) && !held.has(n) && !common(op)).map(object)), now = objectOf(proposal.ops);
      turn.enabledOps = new Set(proposal.ops.keys());
      proposal.steps.forEach((row, n) => { if (row.ops.some(i => out.has(now(proposal.ops[i])))) tick(proposal, turn.enabledOps, n, false); });
    }
    old.proposal = proposal ? "replaced" : "withdrawn";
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
   *  for all of them), the chosen steps with the documents they change, and the checked operations in their order, without the record that a board
   *  update keeps of itself. */
  function picked({result: {proposal}, enabledOps}, project) {
    const names = row => { const of = new Set(row.ops.map(n => proposal.ops[n].document ?? proposal.ops[n].id)); return project.documents.filter(d => of.has(d.id)).map(d => d.name).join(", "); };
    const on = enabledOps ?? new Set(proposal.ops.keys()), told = new Set(proposal.ops.flatMap((op, n) => P().isRecord(op) ? [n] : []));
    const chosen = rows(proposal).filter(row => isOn(row, on)).map(row => ({row, ops: row.ops.filter(n => !told.has(n) && told.add(n))}));
    return {proposal: fitted(proposal, project), select: on.size === proposal.ops.length ? undefined : [...on].sort((a, b) => a - b),
      steps: proposal.steps && chosen.map(({row, ops}) => ({title: row.title, state: "done", result: names(row), changes: ops.length})),
      sorted: checked => { const by = new Map(checked.map(c => [c.index, c])); return chosen.flatMap(({ops}) => ops.flatMap(n => by.get(n) ?? [])); }};
  }

  // ------------------------------------------------------------------ held against the design as it is now

  // A reviewed change is applied past the locks (Waffle.locks, "checked"), so what the user has locked since is asked here,
  // with the exceptions of Waffle.locks: lines and dimensions follow what they are attached to, and an update of the board
  // brings nets and channels up to date.
  /** Why locks hold a row back: {text, short}, or null where they do not. */
  function lockedBy(row, ops, items, project) {
    const {locks} = G.Waffle, own = row.ops.map(n => ops[n]).filter(op => items.has(op.id));
    const moved = new Set(own.filter(op => op.op === "set" && /^(x|y|angle|mirror)$/.test(op.path[0]) && !LINES.has(items.get(op.id).kind)).map(op => op.document));
    const follows = op => op.path[0] === "dimension" || row.synced && SYNCED.has(op.path[0]) || LINES.has(items.get(op.id).kind) && moved.has(op.document);
    const held = [...new Set(own.filter(op => locks.is(items.get(op.id)) && (op.op === "remove" || locks.holds(op.path[0]) && !follows(op))).map(op => items.get(op.id)))];
    // What is grouped with a locked object does not go without it.
    const goes = new Set(own.filter(op => op.op === "set" && /^(x|y|angle|mirror|layer|points)$/.test(op.path[0]) && !follows(op)).map(op => items.get(op.id)).filter(i => i.unionId || i.groupId).map(i => i.id));
    const tied = held.length || !goes.size ? [] : project.documents.flatMap(d => locks.group(d.items, {moves: goes}).tied), short = (held.length || tied.length) && locks.named(held.length ? held : tied);
    return short ? {text: (tied.length ? "Grouped objects stay together. " : "") + short + ".", short} : null;
  }

  /** The same of a step of a draft: the rule that Apply holds it to. */
  const lockedIn = ({tool, ops}, project) => lockedBy({ops: [...ops.keys()], synced: tool === "update_board"}, ops, itemsOf(ops, project), project);

  /** Why each row does not fit the design any more, {text, short} or null where it does; or null when all of it fits together. */
  function misfits(proposal, project) {
    const all = rows(proposal), items = itemsOf(proposal.ops, project), together = whole(proposal);
    const locked = (together ? [{ops: [...proposal.ops.keys()]}] : all).map(row => lockedBy(row, proposal.ops, items, project));
    let test;
    const said = ops => {
      try { (test ??= P().inspector(fitted(proposal, project), project))(ops); return null; }
      catch (error) { return {text: error.message, short: "No longer fits"}; /* silent: probe */ }
    };
    const why = locked.find(Boolean) || said(proposal.ops.keys());
    if (!why) return null;
    if (together) return all.map(() => why);
    // Row after row goes in with those that fit before it. Most do: so many at once, and only where that fails each half of them, down to one.
    const out = [], kept = new Set();
    (function settle(some) {
      const left = some.filter(i => !kept.has(i)), more = [...new Set(left.flatMap(i => [i, ...all[i].needs]))], held = more.map(n => out[n] || locked[n]).find(Boolean);
      if (!left.length) return;
      const wrong = held || said([...new Set([...kept, ...more])].flatMap(n => all[n].ops));
      if (!wrong) for (const n of more) kept.add(n);
      else if (left.length === 1) out[left[0]] = wrong;
      else { const half = left.length >> 1; settle(left.slice(0, half)); settle(left.slice(half)); }
    })([...all.keys()]);
    return all.map((row, i) => out[i] ?? null);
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
    const gone = new Set(unfit ? all.keys() : []);
    all.forEach((row, i) => {
      const now = !!unfit?.[i], before = !!turn.unfit?.[i];
      if (now && !before && isOn(row, on)) (turn.held ??= new Set()).add(i);
      if (now) fell.get(on)?.delete(i); else gone.delete(i);
      if (!now && before && turn.held?.delete(i)) for (const n of row.ops) on.add(n);
    });
    drop(all, on, gone);
    const none = !!unfit && unfit.every(Boolean);
    Object.assign(turn, {unfit, proposal: none ? "stale" : "pending", proposalError: none ? unfit[0].text : undefined});
    if (state() === was) return false;
    turn.refused = null; // said of what was ticked then (ai-ui.js)
    return true;
  }

  return Object.freeze({suggestion, itemsOf, libraryWith, lockedIn, rows, whole, isOn, tick, waiting, offered, undecided, goOn, replace, placed, picked, refresh});
})();
