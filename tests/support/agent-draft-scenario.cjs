"use strict";
// One question's work on the agent's draft of the demo project, with every tool: the real page code and its real worker.
// tests/automation/agent-draft.cjs runs it in Node, browser-agent-draft.cjs in the page. It reads nothing outside itself.
module.exports = async function agentDraftScenario() {
  const H = globalThis.WaffleNavHost, A = globalThis.Waffle, P = globalThis.WaffleProposal, used = new Set(), heard = [];
  const same = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw Error(what + ": " + JSON.stringify(a) + ", expected " + JSON.stringify(b)); };
  const ok = (value, what) => { if (!value) throw Error(what); };
  const board = () => H.project().documents.find(d => d.kind === "pcb"), sheet = () => H.project().documents.find(d => d.kind === "schematic"), part = ref => board().items.find(i => i.ref === ref);
  const user = (change, items) => H.edit(() => change(board()), "Edit", [{doc: board(), items, fields: []}]);
  const pages = () => JSON.stringify(H.project().documents.map(d => d.items));
  const draft = WaffleAgentDraft.open({progress: e => heard.push(e)});
  const ask = async (tool, args) => { used.add(tool); const a = await draft.run(tool, args); if (a.refused) throw Error(tool + " was refused: " + a.reason); return a; };
  const refusal = async (tool, args, words) => {
    const before = draft.steps(), a = await draft.run(tool, args);
    ok(a.refused === true && words.test(a.reason), tool + " should be refused with " + words + ": " + JSON.stringify(a).slice(0, 400));
    same(draft.steps(), before, "a refusal changes nothing");
  };
  const change = async (tool, args, title, needs) => {
    const a = await ask(tool, args), step = draft.steps().at(-1);
    same([a.step.id, a.step.title, a.step.ops], [step.id, step.title, step.ops.length], tool + " answers its step");
    same([step.title, step.tool, step.needs], [title, tool, needs], tool + " is a step");
    ok(a.step.documents.length && a.problems && ["introduced", "resolved", "open"].every(k => Number.isInteger(a.problems[k])), tool + " counts its problems");
    return a;
  };
  try {
    // ---- a part moves, its net is routed again, and what no longer holds is found
    const untouched = pages(), context = await ask("get_context");
    same([context.released, context.documents.map(d => d.kind), context.steps], [false, ["schematic", "pcb"], []], "the context");
    const [track] = (await ask("find_objects", {kind: "track", net: "VOUT"})).items, at = part("R2").x;
    await change("delete_objects", {ids: [track.id]}, "Delete track VOUT", []);
    const moved = await change("move_parts", {parts: [{component: "R2", dx: 1}, {component: "J2", rotation: 180}]}, "Move R2, J2", []);
    ok(moved.problems.introduced > 0, "the open net is a new problem");
    const drc = await ask("run_drc");
    ok(drc.introduced.items.some(v => v.type === "unrouted" && v.at && v.objects.some(o => o.name === "R2")), "with its place and names");
    const {places: [, placed]} = await ask("inspect_part", {component: "R2"});
    same([placed.at[0], placed.pins.map(p => p.net)], [at + 1, ["BUF", "VOUT"]], "the part in the draft");
    await change("route_connection", {from: {component: "R2", pad: "2"}, to: {component: "J2", pad: "1"}}, "Route VOUT", ["s1", "s2"]);
    same((await ask("inspect_net", {net: "VOUT", document_id: board().id})).places[0].open_connections, [], "the net is whole");
    await change("autoroute_nets", {}, "Route the open connections", ["s2"]);
    ok(heard.some(e => e.tool === "autoroute_nets"), "a long route says how far it is");
    // ---- copper: poured for the reads, and never part of the steps
    await change("pour_copper", {net: "GND", layer: "Bottom"}, "Pour GND", []);
    await change("stitch_vias", {net: "GND", params: {pitch: 4}}, "Add stitching vias for GND", ["s5"]);
    ok(!/copperBasis|sourcePourSignature|"pours"/.test(JSON.stringify(draft.steps())), "poured copper is in no step");
    const picture = await ask("show_picture", {net: "GND"});
    same([picture._mcpImage.mimeType, picture._mcpImage.data.slice(0, 11)], ["image/png", "iVBORw0KGgo"], "a picture");
    ok((await ask("show_picture", {part: "R2", document_id: sheet().id})).kind === "schematic", "and one of a sheet");
    // ---- a part from the library, through the sheet to the board
    ok((await ask("find_parts", {query: "100 nF"})).items.some(p => p.def_id === "std-c"), "a part is found");
    await change("place_part", {def: "std-c", sheet: sheet().id, x: 180, y: 100}, "Place C3", []);
    await change("connect_pins", {net: "VDD", pins: [{designator: "C3", pin: "1"}]}, "Connect VDD", ["s7"]);
    await change("connect_pins", {net: "GND", pins: [{designator: "C3", pin: "2"}]}, "Connect GND", ["s7"]);
    await change("update_board", {}, "Update the board from the schematic", ["s7", "s8", "s9"]);
    await change("set_values", {changes: [{object: "C3", x: 28, y: 16}, {object: "R1", value: "12 kΩ"}]}, "Change C3, R1", ["s10"]);
    same((await ask("run_erc")).introduced.total, 0, "the sheet stands");
    const compared = await ask("compare_draft", {limit: 500});
    same([compared.steps.length, compared.objects.items.filter(o => o.name === "C3").map(o => o.change)], [11, ["added", "added"]], "what the draft changes");
    same(pages(), untouched, "the open design is as it was");
    // ---- the steps are the draft: in order, on a copy of the open design
    const copy = A.clone(H.project());
    for (const s of draft.steps()) P.apply(copy, P.guarded(copy, "agent.draft", s.ops));
    A.validate(copy, {normalize: false});
    const c3 = copy.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "C3");
    same([c3.x, c3.y, c3.pinNets], [28, 16, {1: "VDD", 2: "GND"}], "the steps lead to the draft");
    // ---- taken back with what stands on it, by name and as the last
    const back = await ask("undo_step", {id: "s7"});
    same([back.step.id, back.undone.map(s => s.id)], ["s7", ["s7", "s8", "s9", "s10", "s11"]], "a step goes with those that need it");
    same((await ask("undo_step")).step.id, "s6", "the last step");
    same(draft.steps().map(s => s.id), ["s1", "s2", "s3", "s4", "s5"], "the rest stays");
    // ---- the user edits meanwhile
    user(d => { d.items.find(i => i.ref === "C1").value = "22 nF"; }, [part("C1")]);
    same((await ask("inspect_part", {component: "C1", document_id: board().id})).places[0].value, "22 nF", "the draft follows");
    same(draft.steps().length, 5, "with its steps");
    user(d => { d.items.find(i => i.ref === "R2").x += .5; }, [part("R2")]);
    await refusal("run_drc", {}, /^Step s2 \(Move R2, J2\) no longer fits the design: .+ Take the step back with undo_step\.$/);
    same((await ask("undo_step", {id: "s2"})).undone.map(s => s.id), ["s2", "s3", "s4"], "the clash is taken back");
    same((await ask("get_context")).steps.map(s => s.id), ["s1", "s5"], "and the draft works on");
    // ---- Stop
    const stopped = [draft.run("autoroute_nets"), draft.run("run_drc")];
    draft.stop();
    for (const a of await Promise.all(stopped)) ok(a.refused && /^Stopped\./.test(a.reason), "Stop ends what runs and what waits");
    await change("set_values", {changes: [{object: "R1", value: "13 kΩ"}]}, "Change R1", []);
    same(draft.steps().map(s => s.id), ["s1", "s5", "s12"], "the draft is as it was, and an ID is not used twice");
    // ---- what is refused
    user(d => { d.items.find(i => i.ref === "J1").locked = true; }, [part("J1")]);
    await refusal("move_parts", {component: "J1", dx: 1, include_locked: true}, /J1.*locked|locked.*J1/i);
    await refusal("delete_objects", {designators: ["J1"], document_id: board().id}, /locked/i);
    await refusal("move_parts", {component: "R99", x: 1, y: 1}, /R99/);
    await refusal("autoroute", {}, /no tool autoroute/);
    const many = Array.from({length: 5100}, (_, k) => ({id: "many-" + k, kind: "via", x: 1 + k % 100 * .3, y: 30 + Math.floor(k / 100) * .3, diameter: .2, drill: .1, net: "", layer: "Multi"}));
    user(d => { d.items.push(...many); }, many);
    await refusal("delete_objects", {ids: many.map(v => v.id), document_id: board().id}, /at most 5000 changes/);
    ok((await ask("find_objects", {kind: "via"})).total >= many.length, "and they are still in the draft");
    same((await ask("delete_objects", {ids: many.slice(0, 20).map(v => v.id), document_id: board().id})).step.title, "Delete 20 objects", "many of one name are counted");
    H.project().revision = {...H.project().revision, id: "rev-a", letter: "A", status: "released"};
    const late = WaffleAgentDraft.open();
    try {
      same((await late.run("get_context")).released, true, "a released board is read");
      ok(/released/.test((await late.run("move_parts", {component: "C2", dx: 1})).reason) && !late.steps().length, "and not changed");
    } finally { late.close(); }
    return {used: [...used].sort(), picture: picture._mcpImage.data};
  } finally { draft.close(); }
};
