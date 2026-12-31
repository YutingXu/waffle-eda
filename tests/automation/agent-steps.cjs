"use strict";
// A suggestion in steps (agent-steps.js, WaffleProposal.compose): the draft of an agent, made by the app's own commands in random order
// on the demo project. Every set of ticks that holds what its rows need applies, is the draft restricted to it, in the
// draft's order, and is taken back exactly by one Undo. Then: what a row needs, and which rows still fit after an edit of the user.
//   node tests/automation/agent-steps.cjs [SEED]      or      scripts/test-jsc.sh agent-steps
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "spatial", "altium-rules", "rules", "connectivity", "zip", "bom", "length-tuning", "pcb-appearance", "stackup", "sch-objects", "wire-edit", "auto-wire", "edit-selection", "sch-place", "pcb-edit",
  "eco", "sch-author", "undo-store", "proposal", "commit", "headless-keeper", "ai", "i18n-core", "generic-parts", "change-titles", "draft-titles", "agent-steps"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
// The page side of the draft, whose worker is not asked for anything here.
Object.assign(globalThis, {WaffleJobs: {work() {}, kind() {}}, WaffleDesignCopy: {}, WaffleAgentTools: {}});
require(require("../support/app-source-paths.cjs").appFile("agent-draft.js"));
const A = Waffle, P = WaffleProposal, S = WaffleAgentSteps, U = WaffleUndoStore, W = WaffleSchAuthor;
const base = WaffleParts.example(), of = (p, kind) => p.documents.find(d => d.kind === kind);
let seed = Number(process.argv[2]) || 1;
const random = () => { seed = Math.imul(seed ^ seed >>> 15, seed | 1) + 0x6D2B79F5 | 0; return ((seed ^ seed >>> 14) >>> 0) / 4294967296; };
const pick = list => list[Math.floor(random() * list.length)], some = (list, n) => list.filter(() => random() < n / list.length);

// ---- The commands, as [tool, title, edit(p)] ----
const parts = d => d.items.filter(i => i.kind === "part"), tracks = d => d.items.filter(i => i.kind === "track");
const track = net => ({id: A.id(), kind: "track", net, layer: pick(["Top", "Bottom"]), width: .3, points: [[random() * 30, random() * 20], [random() * 30, random() * 20]].map(q => q.map(v => Math.round(v * 100) / 100))});
const COMMANDS = {
  move_parts: p => { const part = pick(parts(of(p, "pcb"))); W.moveComponent(p, {board: of(p, "pcb").id, component: part.id, dx: 1 + random(), dy: 0}); return "Move " + part.ref; },
  delete_objects: p => { const d = of(p, pick(["pcb", "schematic"])), ids = some(d.items.filter(i => i.kind !== "part" || random() < .2), 2).map(i => i.id); if (ids.length) W.deleteItems(p, {document: d.id, ids}); return "Delete " + ids.length; },
  route_connection: p => { const d = of(p, "pcb"), net = pick(tracks(d))?.net ?? "VDD", add = [track(net), track(net), {id: A.id(), kind: "via", net, x: 3, y: 3, diameter: .6, drill: .3}];
    d.items.splice(random() < .4 ? d.items.length : 3, 0, ...add); return "Route " + net; },
  set_values: p => { const d = of(p, pick(["pcb", "schematic"])), list = d.kind === "pcb" && random() < .5 ? tracks(d) : parts(d), one = pick(list); if (one.kind === "track") one.width = .2 + random(); else if (random() < .5) one.value = "v" + Math.floor(random() * 99);
    else { const free = ["R1", "R2", "R7", "C1", "C9"].find(ref => !parts(d).some(i => P.designator(i) === ref)); if (free) one.ref = pick([free, free.toLowerCase(), " " + free]); } return "Set " + (one.ref ?? one.net); },
  place_part: p => { const lib = random() < .4 && {...A.clone(pick(p.library)), id: A.id(), name: "New part"}; if (lib) p.library.push(lib);
    const def = lib || random() < .5 && p.library.findLast(d => d.symbol) || pick(p.library.filter(d => d.symbol)), n = Math.floor(random() * 40); W.placePart(p, {sheet: of(p, "schematic").id, def: def.id, x: 200 + 20 * n, y: 200}); return "Place " + parts(of(p, "schematic")).at(-1).ref; },
  connect_pins: p => { const d = of(p, "schematic"), part = parts(d).at(-1), [x, y] = A.pins(part, p.library.find(l => l.id === part.def), "schematic")[0].at; W.addWire(p, {sheet: d.id, points: [[x, y], [x, y - 10]]}); W.addNetLabel(p, {sheet: d.id, x, y: y - 10, text: "N" + Math.floor(random() * 9)}); return "Connect " + part.ref; },
  update_board: p => { const {plan, E} = {E: WaffleECO, plan: WaffleECO.plan(p, {board: of(p, "pcb").id, direction: "pcb"})}; E.execute(p, plan, null, {}); return "Update board"; },
  board_rules: p => { const d = of(p, "pcb"); d.grid = pick([.1, .2, .25, .5]); return "Set grid"; }
};
function draftOf(project, count) {
  let now = A.clone(project);
  const steps = [];
  for (let n = 0; steps.length < count && n < 60; n++) {
    const tool = pick(Object.keys(COMMANDS)), next = A.clone(now);
    let title;
    try { title = COMMANDS[tool](next); A.validate(next); } catch { /* silent: probe */ continue; } // the command does not fit this draft
    const ops = P.diff(now, next);
    if (ops.length) { steps.push({id: "s" + n, tool, title, needs: [], ops}); now = next; }
  }
  return {steps, draft: now};
}
// ---- What ticks must give, told from the steps alone: every object that ever was, in its order, some of them left out ----
const idOf = op => op.op === "add" ? op.value.id : op.id, keyOf = op => [op.target, op.document, idOf(op), ...(op.target === "document" ? [op.path[0]] : [])].join("\0");
// What is changed in place on an object that stays (its value, its width) has a tick apart from the rest of it.
const apart = (op, steps) => P.inPlace(op) && !steps.some(s => s.ops.some(o => o.op !== "set" && idOf(o) === op.id)), tickOf = (op, steps) => keyOf(op) + (apart(op, steps) ? "\0in place" : "");
function restricted(project, steps, draft, ticked) {
  const out = A.clone(project);
  const lists = p => [["library", undefined, p.library], ...p.documents.map(d => ["item", d.id, d.items])];
  for (const [target, document, list] of lists(out)) {
    const all = list.map(v => v.id), last = new Map(lists(draft).find(l => l[0] === target && l[1] === document)[2].map(v => [v.id, v])), was = new Map(list.map(v => [v.id, v]));
    for (const op of steps.flatMap(s => s.ops)) if (op.op === "add" && op.target === target && op.document === document && !all.includes(op.value.id)) all.splice(op.after_id == null ? 0 : all.indexOf(op.after_id) + 1, 0, op.value.id);
    const mixed = id => {
      const key = [target, document, id].join("\0"), one = (ticked.has(key) ? last : was).get(id), sets = steps.flatMap(s => s.ops).filter(op => keyOf(op) === key && apart(op, steps));
      if (!one || !sets.length) return one;
      const out = A.clone(one), from = (ticked.has(key + "\0in place") ? last : was).get(id);
      for (const op of sets) if (op.path[0] in from) out[op.path[0]] = from[op.path[0]]; else delete out[op.path[0]];
      return out;
    };
    list.splice(0, list.length, ...all.map(mixed).filter(Boolean));
  }
  for (const d of out.documents) for (const op of steps.flatMap(s => s.ops)) if (op.target === "document" && op.id === d.id && ticked.has(keyOf(op))) d[op.path[0]] = draft.documents.find(x => x.id === d.id)[op.path[0]];
  return JSON.parse(JSON.stringify(out));
}
const sorted = p => ({...JSON.parse(JSON.stringify(p)), library: Object.fromEntries(p.library.map(d => [d.id, JSON.stringify(d)])), documents: p.documents.map(({items, ...d}) => [JSON.stringify(d), Object.fromEntries(items.map(i => [i.id, JSON.stringify(i)]))])});
const ctxOf = project => ({project, defs: new Map(project.library.map(d => [d.id, d])), edit: fn => { fn(); }});

let subsets = 0, partly = 0;
for (let round = 0; round < 60; round++) {
  const {steps, draft} = draftOf(base, 2 + Math.floor(random() * 9)), proposal = S.suggestion({steps}, base, {tool: "test"});
  if (!proposal) continue;
  const rows = S.rows(proposal);
  assert.deepEqual([...new Set(rows.flatMap(r => r.ops))].sort((a, b) => a - b), [...proposal.ops.keys()], "each operation is in a row");
  assert.equal(new Set(proposal.ops.filter(op => op.op !== "set").map(keyOf)).size, proposal.ops.filter(op => op.op !== "set").length);
  for (let n = 0; n < 12; n++) {
    const on = new Set(n % 2 ? proposal.ops.keys() : []);
    for (let k = 0; k < n; k++) { const i = Math.floor(random() * rows.length); S.tick(proposal, on, i, !S.isOn(rows[i], on)); }
    for (const r of rows) if (S.isOn(r, on)) for (const i of r.needs) assert.ok(S.isOn(rows[i], on), "a ticked row has what it needs");
    if (!on.size) continue;
    U.reset();
    const live = A.clone(base), before = JSON.stringify(live), history = [], future = [], mark = U.mark(live), told = () => "round " + round + ", ticks " + rows.filter(r => S.isOn(r, on)).map(r => r.title) + " of " + rows.map((r, i) => i + " " + r.title + " needs [" + r.needs + "]").join("; ");
    try { assert.equal(WaffleAI.apply(ctxOf(live), proposal, on.size === proposal.ops.length ? undefined : [...on]), on.size); } catch (e) { e.message = told() + ": " + e.message; throw e; }
    assert.deepEqual(JSON.parse(JSON.stringify(live)), restricted(base, steps, draft, new Set([...on].map(i => tickOf(proposal.ops[i], steps)))), told());
    // The draft of the next question, which goes on from these ticks, is the same design.
    globalThis.WaffleNavHost = {project: () => base};
    const next = WaffleAgentDraft.open(S.goOn({from: {enabledOps: on, proposal: "pending", result: {proposal, draft: steps}}})).project();
    assert.deepEqual(sorted(next), sorted(live), told());
    U.checkpoint(history, future, mark); WaffleJournal.record(live);
    assert.equal(history.length, 1);
    U.jump(history, future, U.mark(live), -1);
    assert.equal(JSON.stringify(live), before, told());
    subsets++; if (on.size < proposal.ops.length) partly++;
  }
}
assert.ok(partly > 200, "enough sets are partial: " + partly + " of " + subsets);

// ---- What a row needs and what happens to it when the user goes on working ----
{
  const live = A.clone(base), board = of(live, "pcb"), sheet = of(live, "schematic"), part = parts(board).find(i => Object.values(i.pinNets).includes("VDD")), other = tracks(board).find(i => !Object.values(part.pinNets).includes(i.net));
  const steps = [], made = (tool, title, change) => { const next = A.clone(now); change(next); steps.push({id: "s" + steps.length, tool, title, needs: [], ops: P.diff(now, next)}); now = next; };
  let now = A.clone(live);
  made("move_parts", "Move the part", p => W.moveComponent(p, {board: board.id, component: part.id, dx: 1, dy: 0}));
  made("route_connection", "Route VDD", p => { of(p, "pcb").items.push({...track("VDD"), id: "new-1"}); });
  made("set_values", "Widen the track", p => { of(p, "pcb").items.find(i => i.id === other.id).width = .7; });
  made("set_values", "Widen the new track", p => { of(p, "pcb").items.find(i => i.id === "new-1").width = .8; });
  made("place_part", "Place a part", p => W.placePart(p, {sheet: sheet.id, def: "std-r", x: 200, y: 200}));
  made("connect_pins", "Wire it", p => { const placed = parts(of(p, "schematic")).at(-1), [x, y] = A.pins(placed, p.library.find(l => l.id === placed.def), "schematic")[0].at; W.addWire(p, {sheet: sheet.id, points: [[x, y], [x, y - 10]]}); });
  made("update_board", "Update the board", p => WaffleECO.execute(p, WaffleECO.plan(p, {board: board.id, direction: "pcb"}), null, {}));
  const proposal = S.suggestion({steps}, live), rows = S.rows(proposal), turn = {proposal: "pending", result: {proposal}}, on = turn.enabledOps = new Set(proposal.ops.keys());
  const ticks = () => rows.map(r => Number(S.isOn(r, on))).join("");
  assert.deepEqual(rows.map(r => [r.title, r.needs]), [["Move " + part.ref + " 1 mm", []], [other.net + " tracks to 0.7 mm", []], ["Add R3", []], ["Route VDD", [0]]], "each row tells its result, and a part is one on its sheet and its board");
  assert.equal(WaffleChangeTitles.heading(rows), "Move " + part.ref + " 1 mm, " + other.net + " tracks to 0.7 mm, add R3, 1 more change");
  assert.deepEqual([...WaffleSchObjects.KINDS].map(kind => WaffleDraftTitles.counted(kind, 2)).filter(said => /(?:s|[^aeiou]y)s$/.test(said)), [], "each kind of a sheet has its plural");
  // Apply takes whole rows with what they need, whoever asks: not a share of one, and not one without the row that it stands on.
  const applied = select => { const p = A.clone(live), undo = []; try { WaffleAI.apply({...ctxOf(p), edit: fn => { undo.push(1); fn(); }}, proposal, select); return "applied"; } catch (e) { assert.deepEqual([JSON.stringify(p), undo], [JSON.stringify(live), []]); return e.message; } };
  assert.ok(rows[2].ops.length > 2);
  assert.deepEqual([rows[2].ops, [...rows[0].ops, ...rows[3].ops]].map(applied), ["applied", "applied"]);
  for (const share of [rows[2].ops.slice(1), rows[3].ops, [...rows[1].ops, rows[2].ops[0]]]) assert.match(applied(share), /as one change/);
  S.tick(proposal, on, 0, false); assert.equal(ticks(), "0110", "what needs the row goes with it");
  S.tick(proposal, on, 0, true); assert.equal(ticks(), "1111", "and is back with it");
  S.tick(proposal, on, 3, false); S.tick(proposal, on, 0, false); S.tick(proposal, on, 0, true); assert.equal(ticks(), "1110", "but not what the user had left out");
  S.tick(proposal, on, 0, false); S.tick(proposal, on, 3, true); assert.equal(ticks(), "1111", "what the row needs comes with it");
  // The next question goes on from what is ticked, under the same step IDs, and what it makes takes the place of this suggestion: what the user
  // unticks while it works stays out, what was left out before and is made again does not. Once the design has the steps, they are none of the draft.
  turn.result.draft = steps;
  S.tick(proposal, on, 3, false);
  const next = {from: turn}, from = S.goOn(next), waiting = () => ({proposal: "pending", enabledOps: new Set(on), result: {proposal, draft: steps}});
  assert.deepEqual([from.steps.map(s => s.id), from.serial, from.waits(), S.waiting([turn, {proposal: "applied", result: {draft: steps}}])], [["s0", "s2", "s4", "s5", "s6"], 6, true, turn]);
  for (const made of [null, {suggestionRefused: "No."}]) { const old = waiting(); S.replace({from: old, took: next.took, result: {}}, made); assert.equal(old.proposal, "pending", "an answer that changed nothing leaves it"); }
  const old = waiting(), later = {from: old, took: next.took, result: {proposal: S.suggestion({steps: [...from.steps, steps[1], steps[3]]}, live)}};
  S.tick(proposal, old.enabledOps, 1, false); S.replace(later, {proposal: later.result.proposal});
  assert.deepEqual([old.proposal, S.rows(later.result.proposal).filter(r => !S.isOn(r, later.enabledOps)).map(r => r.title)], ["replaced", [rows[1].title]]);
  const undone = waiting(); S.replace({from: undone, took: next.took, result: {}}, {}); assert.equal(undone.proposal, "withdrawn", "an answer that took all of it back leaves nothing to go on from");
  assert.equal(S.goOn({from: {...turn, proposal: "applied"}}).waits(), false);
  // Write mode applies what is made in it, and nothing that still waited for the user before: that stays theirs until it is taken back.
  const [first, second] = [{waits: true}, {}].map(more => { const made = {from: {...waiting(), ...more}, result: {draft: steps}}; S.goOn(made); return made; });
  assert.deepEqual([S.undecided(first), S.undecided(second), S.undecided({...second, result: {draft: [{...steps[0], id: "s9"}]}})], [false, true, false]);
  assert.equal(S.offered({...second, waits: true}).size, second.offered.size, "a later question in Write mode makes it no more accepted");
  S.tick(proposal, on, 3, true); delete turn.result.draft;
  // An edit of the user elsewhere leaves the suggestion as it is, also where it takes away the neighbour that a new object stood
  // behind: that one goes to the end, and to its own place again after Undo.
  const order = () => { const out = A.clone(live), {proposal: placed, select} = S.picked(turn, live); P.apply(out, placed, {select}); return of(out, "pcb").items.map(i => i.id); };
  const [neighbour] = board.items.splice(-1), value = parts(sheet)[0].value;
  parts(sheet)[0].value = "mine";
  assert.equal(S.refresh(turn, live, 1), false); assert.equal(ticks(), "1111"); assert.equal(turn.proposal, "pending");
  assert.equal(order().filter(id => id === "new-1").length, 1);
  board.items.push(neighbour); parts(sheet)[0].value = value;
  assert.deepEqual(order(), of(now, "pcb").items.map(i => i.id), "the draft's order");
  // One on the same object takes only its row away, and gives the tick back with Undo.
  const track0 = tracks(board).find(i => i.id === other.id), was = track0.width; track0.width = 1.5;
  assert.equal(S.refresh(turn, live, 2), true); assert.equal(ticks(), "1011"); assert.match(turn.unfit[1].text, /has changed/);
  assert.equal(P.apply(A.clone(live), S.picked(turn, live).proposal, {select: [...on]}), on.size, "the rest applies");
  track0.width = was; assert.equal(S.refresh(turn, live, 3), true); assert.equal(ticks(), "1111"); assert.equal(turn.unfit, null);
  // What the user has locked since is not changed: its row does not fit while the lock is there, and neither does one that needs it. What the
  // locks let through (Waffle.locks) still goes: a text about the part, a wire on its pins, a net that the schematic renames.
  part.locked = true; assert.equal(S.refresh(turn, live, 3), true); assert.equal(ticks(), "0110"); assert.deepEqual([turn.unfit[0].text, turn.unfit[3].short], [part.ref + " is locked.", part.ref + " is locked"]);
  delete part.locked; S.refresh(turn, live, 3); assert.equal(ticks(), "1111");
  const board0 = p => of(p, "pcb").items, sheet0 = p => of(p, "schematic").items, named = (list, id) => list.find(i => i.id === id);
  const r1 = parts(sheet).find(i => i.ref === "R1"), pins = A.pins(r1, live.library.find(l => l.id === r1.def), "schematic").map(pin => String(pin.at));
  const lead = sheet.items.find(i => i.kind === "wire" && i.points.some(at => pins.includes(String(at)))), shift = w => { w.points = w.points.map(([x, y]) => [x + 10, y]); };
  for (const [what, tool, list, id, change, fits] of [
    ["the value of a locked part", "set_values", board0, part.id, i => { i.value = "x"; }, true],
    ["a turn of a locked part", "move_parts", board0, part.id, i => { i.angle = 90; }, false],
    ["a part that an update would move", "update_board", board0, part.id, i => { i.x += 1; }, false],
    ["a locked track that is removed", "delete_objects", board0, other.id, (i, p) => { W.deleteItems(p, {document: board.id, ids: [i.id]}); }, false],
    ["a net that the schematic renames", "update_board", board0, other.id, i => { i.net = "NEW"; }, true],
    ["another net for a locked track", "set_values", board0, other.id, i => { i.net = "NEW"; }, false],
    ["a locked wire that follows its part", "move_parts", sheet0, lead.id, (i, p) => { named(sheet0(p), r1.id).x += 10; shift(i); }, true],
    ["a locked wire on its own", "move_parts", sheet0, lead.id, shift, false]
  ]) {
    const open = A.clone(live), next = A.clone(live);
    change(named(list(next), id), next);
    const alone = {proposal: "pending", result: {proposal: S.suggestion({steps: [{id: "s", tool, title: what, needs: [], ops: P.diff(open, next)}]}, open)}};
    named(list(open), id).locked = true; S.refresh(alone, open, 1);
    assert.equal(alone.proposal, fits ? "pending" : "stale", what);
  }
  // Nor is what the user has grouped with a locked object since.
  const mate = board.items.find(i => i.kind === "part" && i.id !== part.id);
  mate.locked = true; mate.unionId = part.unionId = "u"; S.refresh(turn, live, 3); assert.equal(turn.unfit[0].text, "Grouped objects stay together. " + mate.ref + " is locked.");
  for (const i of [mate, part]) { delete i.locked; delete i.unionId; } S.refresh(turn, live, 3); assert.equal(ticks(), "1111");
  const added = {...live, documents: [...live.documents, {id: "sheet-2", kind: "schematic", name: "Two", items: []}]};
  assert.throws(() => S.suggestion({steps: [{id: "s", tool: "any", title: "Add a sheet", needs: [], ops: P.diff(live, added)}]}, live), /cannot add or remove a whole sheet/);
  // A row goes with one that it needs; with none left the suggestion is out of date, and a proposal without steps always goes as a whole.
  board.items.splice(board.items.findIndex(i => i.id === part.id), 1); S.refresh(turn, live, 4); assert.equal(ticks(), "0110");
  const wires = {proposal: "pending", result: {proposal: {...proposal, steps: undefined}}}; S.refresh(wires, live, 4);
  assert.deepEqual([wires.proposal, wires.enabledOps.size], ["stale", 0]); assert.match(wires.proposalError, /not in this project/);
}

// ---- New parts on a sheet and its board: whatever is ticked, the two stay in step ----
{
  const live = A.clone(base), board = of(live, "pcb").id, sheet = of(live, "schematic").id, steps = [], at = {};
  let now = A.clone(live);
  const made = (tool, title, change) => { const next = A.clone(now); change(next); steps.push({id: "s" + steps.length, tool, title, needs: [], ops: P.diff(now, next)}); now = next; };
  const place = (name, x) => made("place_part", "Place " + name, p => { W.placePart(p, {sheet, def: "std-r", x, y: 400}); const placed = parts(of(p, "schematic")).at(-1); placed.ref = name; at[name] = A.pins(placed, p.library.find(l => l.id === placed.def), "schematic").map(pin => pin.at); });
  const label = (name, [x, y]) => made("connect_pins", "Connect " + name, p => W.addNetLabel(p, {sheet, x, y, text: name}));
  place("R51", 200); place("R52", 300); place("R53", 400);
  label("IN_A", at.R51[0]); label("VDD", at.R53[0]); label("GND", at.R53[1]); label("GND", at.R52[1]);
  made("connect_pins", "Connect MID", p => W.addWire(p, {sheet, points: [at.R51[1], [at.R51[1][0], 440], [at.R52[0][0], 440], at.R52[0]]}));
  made("update_board", "Update the board", p => WaffleECO.execute(p, WaffleECO.plan(p, {board, direction: "pcb"}), null, {}));
  const proposal = S.suggestion({steps}, live), rows = S.rows(proposal), open = p => WaffleECO.plan(p, {board, direction: "pcb"}).changes.length;
  assert.deepEqual(rows.map(r => [r.title, r.needs]), [["Add R51", [1]], ["Add R52", [0]], ["Add R53", []]], "the wire between two parts holds them together, a label does not");
  assert.equal(WaffleChangeTitles.heading(rows), "Add R51, R52 and R53");
  for (const [n, yes, ticks] of [[2, false, "110"], [0, false, "000"], [2, true, "001"], [1, true, "111"]]) {
    const on = (at.on ??= new Set(proposal.ops.keys())), p = A.clone(live);
    S.tick(proposal, on, n, yes); assert.equal(rows.map(r => Number(S.isOn(r, on))).join(""), ticks);
    if (on.size) P.apply(p, S.picked({result: {proposal}, enabledOps: on}, live).proposal, {select: [...on]});
    assert.equal(open(p), open(live), "in step with " + ticks);
  }
}
// ---- The row of a part names every kind of change that it makes, and another library part is one choice with its value ----
{
  const live = A.clone(base), docs = p => p.documents.map(d => ({d, part: ref => d.items.find(i => i.ref === ref)})), std = live.library.find(d => d.id === "std-c");
  live.library.push({...A.clone(std), id: "cap-22n", name: "C 22n", parameters: {MPN: "CL10B223KB8"}}, {...A.clone(std), id: "std-c-m", mirrorOf: "std-c"});
  const rowsOf = change => { const next = A.clone(live); change(next, docs(next)); return S.rows(S.suggestion({steps: [{id: "s", tool: "set_values", title: "Change it", needs: [], ops: P.diff(live, next)}]}, live, {}, "mm")).map(r => r.title.replace(/\u00a0/g, " ")); };
  const both = change => (p, on) => { for (const {d, part} of on) change(part, d); };
  for (const [change, rows] of [
    [both(part => Object.assign(part("C1"), {value: "22 nF", def: "cap-22n"})), ["C1 10 nF to 22 nF, part number CL10B223KB8"]],
    [both((part, d) => { Object.assign(part("C1"), {value: "22 nF", def: "cap-22n"}); if (d.kind === "pcb") part("C1").x += 1; }), ["C1 10 nF to 22 nF, part number CL10B223KB8, moved 1 mm"]],
    [both(part => { for (const ref of ["C1", "R1"]) part(ref).def = "cap-22n"; }), ["R1 to CL10B223KB8, footprint C_0603", "C1 to CL10B223KB8"]],
    [both(part => Object.assign(part("C1"), {value: "15 nF", dnp: true})), ["C1 10 nF to 15 nF, not fitted"]],
    [both((part, d) => { part("C1").x += d.kind === "pcb" ? 1 : 20; }), ["Move C1 1 mm, moved on its sheet"]],
    [both((part, d) => { part("R1").ref = "R9"; if (d.kind === "pcb") part("R9").x += 1; }), ["Move R1 1 mm, now R9"]],
    [both(part => { part("C1").parameters = {Tolerance: "5%"}; }), ["C1 Tolerance to 5%"]],
    [both(part => Object.assign(part("C1"), {value: "47nF", parameters: {CAPACITANCE: "47 nF", Tolerance: "5%"}})), ["C1 10 nF to 47 nF, Tolerance to 5%"]],
    [both(part => { part("C1").parameters = {MPN: "ABC-1"}; }), ["C1 part number ABC-1"]],
    [both((part, d) => { part("R1").value = d.kind === "pcb" ? "1 kΩ" : "47 kΩ"; }), [/^R1 .* to (1 kΩ and 47 kΩ|47 kΩ and 1 kΩ)$/]],
    [both((part, d) => { if (d.kind === "pcb") Object.assign(part("C1"), {def: "std-c-m", layer: "Bottom"}); }), ["Move C1 to the bottom"]]
  ]) {
    const told = rowsOf(change);
    assert.equal(told.length, rows.length, told.join(" | "));
    rows.forEach((row, i) => row instanceof RegExp ? assert.match(told[i], row) : assert.equal(told[i], row));
  }
}
console.log("agent-steps ok: " + subsets + " sets, " + partly + " partial");
