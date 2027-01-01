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
  let draft = WaffleAgentDraft.open();
  const ask = async (tool, args) => { used.add(tool); const a = await draft.run(tool, args, e => heard.push({tool, ...e})); if (a.refused) throw Error(tool + " was refused: " + a.reason); return a; };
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
    // ---- the findings about one thing, and pads on opposite sides
    const flipped = await change("set_values", {changes: [{designator: "R1", layer: "Bottom"}], document_id: board().id}, "Change R1", []);
    ok(/^UnRoutedNet: /.test(flipped.problems.new[0]), "the worst problem is the first: " + flipped.problems.new.join("; "));
    const near = await ask("run_drc", {part: "R1", mine_only: true}), far = await ask("run_drc", {part: "J2", mine_only: true});
    ok(near.introduced.total && near.introduced.items.every(v => v.objects.some(o => o.name === "R1")) && !far.introduced.total, "only what is about the part");
    const across = await change("route_connection", {net: "FILTER", from: {component: "C1", pad: "1"}, to: {component: "R1", pad: "2"}}, "Route FILTER", ["s1"]);
    same([across.added.filter(i => i.kind === "via").length, (await ask("run_drc", {net: "FILTER"})).open.by_type?.unrouted], [1, undefined], "a via joins them, and the answer names it");
    draft.close(); draft = WaffleAgentDraft.open();
    // ---- a layer that no pad is on is reached with vias, and a pad is not looked for where it is not
    const under = await change("route_connection", {from: {component: "R2", pad: "2"}, to: {component: "J2", pad: "1"}, layer: "Bottom"}, "Route VOUT", []);
    ok(under.added.every(i => i.kind === "via" || i.layer === "Top" || under.added.some(v => v.kind === "via")), "no track without a way to it: " + JSON.stringify(under.added));
    await refusal("route_connection", {from: {component: "R2", pad: "2", layer: "Bottom"}, to: {component: "J2", pad: "1"}}, /^R2 pad 2 is on Top, not on Bottom\.$/);
    // ---- another value is no other part number: the step says so until a later one sets it. A value and a move of one part stand apart
    const sets = (fields, needs, title = "Change C1") => change("set_values", {changes: [{designator: "C1", ...fields}], document_id: board().id}, title, needs), note = () => draft.steps().find(s => s.id === "s3")?.note;
    await sets({parameters: {MPN: "GRM-10N"}}, []);
    await sets({value: "12 nF"}, ["s2"], "Set C1 to 12 nF");
    same(note(), "Part number stays GRM-10N", "the old number is told");
    await sets({parameters: {MPN: "GRM-12N"}}, ["s2", "s3"]);
    same(note(), undefined, "and no more once it is right");
    await change("move_parts", {component: "C1", dy: .1}, "Move C1", []);
    await ask("undo_step", {step_id: "s4"});
    same([note(), draft.steps().at(-1).id], ["Part number stays GRM-10N", "s5"], "it is told again, and the move stays");
    // ---- the next question goes on from the steps of a suggestion that waits, until the user has it in the design
    const started = draft.steps();
    let waits = true;
    draft.close(); draft = WaffleAgentDraft.open({steps: started, serial: 5, waits: () => waits});
    const value = async () => (await ask("find_objects", {query: "capacitor where designator = \"C1\"", fields: ["value"], document_id: board().id})).rows[0].fields.value;
    same([await value(), draft.changed()], ["12 nF", false], "it reads the design with them, and has done nothing");
    await change("move_parts", {component: "R2", dy: .1}, "Move R2", []);
    same([draft.steps().map(s => s.id), draft.changed()], [["s1", "s2", "s3", "s5", "s6"], true], "its own step comes after them");
    await ask("undo_step", {step_id: "s3"});
    waits = false;
    same([await value(), draft.steps().map(s => s.id), draft.changed()], ["10 nF", ["s6"], true], "what was applied or undone is left to the design");
    draft.close(); draft = WaffleAgentDraft.open();
    // ---- a part becomes the library part of another, on its sheet and its board
    await change("set_values", {changes: [{designator: "C1", like: "C2"}]}, "Set C1 to 100 nF", []);
    const libraryOf = async id => (await ask("inspect_part", {component_id: id})).places.map(x => [x.document_kind, x.value, x.library_part]);
    same(await libraryOf("C1"), await libraryOf("C2"), "its value and its library part change together");
    await refusal("set_values", {changes: [{designator: "C1", like: "U1"}]}, /different pin count/);
    draft.close(); draft = WaffleAgentDraft.open();
    // ---- a part on a sheet moves one way and then the other, with its wires, on the draft alone
    const nets = async () => (await ask("inspect_part", {component_id: "R1", document_id: sheet().id})).places[0].pins.map(p => p.net), wired = await nets(), was = pages();
    for (const [move, needs] of [[{dx: 2.54}, []], [{dy: 5.08}, ["s1"]]]) await change("move_parts", {component: "R1", ...move, document_id: sheet().id}, "Move R1", needs);
    const net = P.compose(draft.steps().map(s => s.ops)), set = key => net.find(op => op.path?.[0] === key);
    same([await nets(), set("x").after - set("x").before, set("y").after - set("y").before, !!set("points"), pages() === was].map(v => typeof v === "number" ? +v.toFixed(3) : v), [wired, 2.54, 5.08, true, true], "both moves hold, and the wires with them");
    draft.close(); draft = WaffleAgentDraft.open();
    // ---- a part is placed on the nets of its pins, on a wire of one too, a pin is left open on purpose, and a designator goes where it is asked for
    const [wire] = (await ask("find_objects", {query: "wire in net VDD", document_id: sheet().id})).rows, [a0, b0] = wire.points, middle = {x: (a0[0] + b0[0]) / 2, y: (a0[1] + b0[1]) / 2};
    const probe = await change("place_part", {def: "starter-tp-1mm", x: 200, y: 200, nets: {1: "VDD"}}, "Place TP1", []);
    const onWire = await change("place_part", {def: "starter-tp-1mm", x: middle.x, y: middle.y - 2.54, snap: false, nets: {1: "VDD"}}, "Place TP2", ["s1"]);
    same([probe, onWire].map(a => a.added.filter(i => i.kind === "netlabel").length), [1, 0], "one is given a net label, the other lies on the wire");
    same((await ask("inspect_net", {net: "VDD"})).places[0].pins.items.filter(p => /^TP/.test(p.part)).map(p => p.part), ["TP1", "TP2"], "and both are on the net");
    await change("place_part", {def: "starter-tp-1mm", x: 220, y: 200}, "Place TP3", ["s1"]);
    await refusal("place_part", {def: "starter-tp-1mm", x: middle.x, y: middle.y - 2.54, snap: false, nets: {1: "GND"}}, /pin 1 would lie on VDD, not on GND/);
    const open = (await ask("run_erc")).open.by_type.unconnectedPins;
    await change("connect_pins", {pins: [{designator: "TP3", pin: 1}], no_connect: true}, "Leave pins of TP3 open", ["s3"]);
    same((await ask("run_erc")).open.by_type.unconnectedPins, open > 1 ? open - 1 : undefined, "a pin that is marked is no problem");
    await change("move_parts", {component: "R1", designator_side: "bottom", document_id: board().id}, "Move R1", []);
    const led = await change("route_connection", {from: {component: "R2", pad: "2"}, to: {component: "J2", pad: "1"}, through: [[28, 6], [30, 6]]}, "Route VOUT", []), [way] = led.added;
    ok(led.added.length === 1 && [[28, 6], [30, 6]].every(p => way.points.some(q => String(p) === String(q))), "one track by the points that were given: " + JSON.stringify(way));
    draft.close(); draft = WaffleAgentDraft.open();
    // ---- a part moves, its net is routed again, and what no longer holds is found
    const untouched = pages(), context = await ask("get_context");
    same([context.released, context.documents.map(d => d.kind), context.steps], [false, ["schematic", "pcb"], []], "the context");
    same(context.documents[1].stack.filter(l => l.layer), [{layer: "Top", thickness: .035}, {layer: "Bottom", thickness: .035}], "how thick the copper is");
    const caught = await ask("decoupling");
    same([caught.capacitors.items, caught.supply_pins.items.map(r => [r.part, r.pin, r.nearest])], [[{part: "C2", value: "100 nF", net: "VDD", side: "Top", nearest: "U1-5", distance: 4.0181}], [["U1", "5", "C2"]]], "a capacitor and the supply pin it serves");
    await refusal("decoupling", {component: "R1"}, /Supply nets: VDD/);
    const load = {setups: [{net: "VDD", voltage: 3.3, source: {ref: "J1"}, loads: [{ref: "U1", current: .5}], return_net: "GND"}]};
    const {copper_mm, results: [{power_w: lost, ...rail}]} = await ask("pdn_analyze", load), warm = (await ask("thermal_analyze", load)).summary;
    same([copper_mm.Top, rail.stats, rail.setup, rail.vias.every(v => v.current)], [.035, undefined, undefined, true], "the answer without what it was asked and how it was solved");
    ok(Math.abs(warm.pdnPower - lost.supply - lost.ret) < 1e-4 && warm.maxRise > 0, "the same setups heat the board");
    const caps = (await ask("find_objects", {query: "capacitor where value < 50nF", fields: ["designator", "value"], document_id: board().id})).rows;
    same(caps.map(r => r.fields), [{designator: "C1", value: "10 nF"}], "a quantity is told as an engineer writes it");
    await refusal("find_objects", {query: "capacitor where value = \"10nF\""}, /without quotes/);
    await refusal("find_objects", {query: "capacitor in net VDD"}, /pad in net VDD/);
    const buf = await ask("find_objects", {query: "track in net BUF", region: [16, 8, 26, 12], fields: ["points", "width", "colour"]});
    ok(buf.rows.some(r => r.points?.length > 2 && r.fields.width) && /No field colour here\. Known: .*x1/.test(buf.notes[0]), "the course of a track, and a field that is not known does not lose the others");
    await refusal("find_objects", {query: "net where x > 5 mm"}, /No net has a value for x/);
    ok((await ask("find_objects", {query: "object near U1 within 1 mm"})).rows.some(r => r.part === "U1" && r.at && r.size), "a pad comes with its place and size");
    await refusal("run_erc", {checks: ["shorts"]}, /no check shorts\. Its checks are .*unconnectedPins/);
    await refusal("show_picture", {highlight: ["C1", "X1"]}, /nothing on Sensor board is called X1/);
    const [track] = (await ask("find_objects", {query: "track where net = \"VOUT\"", document_id: board().id})).rows, at = part("R2").x;
    await change("delete_objects", {ids: [track.id]}, "Delete track VOUT", []);
    const moved = await change("move_parts", {moves: [{component: "R2", dx: 1}, {component: "J2", rotation: 180}, {component: "C1", dx: 0, dy: 0}]}, "Move R2, J2", []);
    ok(moved.problems.introduced > 0, "the open net is a new problem");
    ok(moved.notes.some(n => n === "C1 is already there."), "and one that stays is told");
    const drc = await ask("run_drc");
    ok(drc.introduced.items.some(v => v.type === "unrouted" && v.at && v.objects.some(o => o.name === "R2")), "with its place and names");
    const {places: [, placed]} = await ask("inspect_part", {component_id: "R2"});
    same([placed.at[0], placed.pins.map(p => p.net)], [at + 1, ["BUF", "VOUT"]], "the part in the draft");
    const anew = await change("route_connection", {from: {component: "R2", pad: "2"}, to: {component: "J2", pad: "1"}}, "Route VOUT", ["s1", "s2"]);
    same(anew.added.filter(i => i.kind === "track").map(i => i.width).filter(w => w !== track.width), [], "as wide as the track that was deleted");
    same((await ask("inspect_net", {net: "VOUT", document_id: board().id})).places[0].open_connections, [], "the net is whole");
    await change("autoroute_nets", {}, "Route the open connections", ["s2"]);
    ok(heard.some(e => e.tool === "autoroute_nets"), "a long route says how far it is");
    // ---- copper: poured for the reads, and never part of the steps
    await change("pour_copper", {action: "add", settings: {net: "GND", layer: "Bottom"}}, "Pour GND", []);
    await change("stitch_vias", {action: "place", kind: "area", net: "GND", params: {pitch: 4}}, "Add stitching vias for GND", ["s5"]);
    ok(!/copperBasis|sourcePourSignature|"pours"/.test(JSON.stringify(draft.steps())), "poured copper is in no step");
    const picture = await ask("show_picture", {net: "GND"});
    same([picture._mcpImage.mimeType, picture._mcpImage.data.slice(0, 11)], ["image/png", "iVBORw0KGgo"], "a picture");
    ok((await ask("show_picture", {part: "R2", document_id: sheet().id})).kind === "schematic", "and one of a sheet");
    // ---- the ticked steps alone, against the open design: all of them, or the deletion without the new route
    const ticked = steps => WaffleAgentDraft.check(P.compose(steps.map(s => s.ops))), whole = await ticked(draft.steps()), alone = await ticked(draft.steps().slice(0, 1));
    same([whole.introduced.items.some(v => v.type === "layout.unrouted"), whole.complete], [false, true], "the route closes what the deletion opened");
    const opened = alone.introduced.items.find(v => v.type === "layout.unrouted");
    ok(alone.introduced.total > 0 && opened.title && opened.at && opened.document_id === board().id && opened.objects.every(o => o.id && o.name), "a problem that can be pointed at: " + JSON.stringify(opened));
    same((await ask("get_context")).steps.length, 6, "and the draft goes on");
    // ---- a part from the library, through the sheet to the board
    ok((await ask("find_parts", {query: "100 nF"})).items.some(p => p.def_id === "std-c"), "a part is found");
    const c3made = await change("place_part", {def: "std-c", sheet: sheet().id, x: 180, y: 100}, "Place C3", []);
    same([c3made.added.map(i => i.name), c3made.definition_id, c3made.pins.map(p => p.number)], [["C3"], "std-c", ["1", "2"]], "what was placed, and where its pins are");
    await change("connect_pins", {net: "VDD", pins: [{designator: "C3", pin: "1"}]}, "Connect VDD", ["s7"]);
    await change("connect_pins", {net: "GND", pins: [{designator: "C3", pin: "2"}]}, "Connect GND", ["s7"]);
    await change("update_board", {}, "Update the board from the schematic", ["s7", "s8", "s9"]);
    await change("move_parts", {component: "C3", x: 28, y: 16}, "Move C3", ["s10"]);
    same((await ask("run_erc")).introduced.total, 0, "the sheet stands");
    const compared = await ask("compare_draft");
    same([compared.steps.length, compared.objects.items.filter(o => o.name === "C3").map(o => o.change)], [11, ["added", "added"]], "what the draft changes");
    same(compared.problems.introduced.total, (await ticked(draft.steps())).introduced.total, "with the problems that the user sees");
    same(pages(), untouched, "the open design is as it was");
    // ---- the steps are the draft: in order, on a copy of the open design
    const copy = A.clone(H.project());
    for (const s of draft.steps()) P.apply(copy, P.guarded(copy, "agent.draft", s.ops));
    A.validate(copy, {normalize: false});
    const c3 = copy.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "C3");
    same([c3.x, c3.y, c3.pinNets], [28, 16, {1: "VDD", 2: "GND"}], "the steps lead to the draft");
    // ---- taken back with what stands on it, by name and as the last
    const back = await ask("undo_step", {step_id: "s7"});
    same([back.step.id, back.undone.map(s => s.id)], ["s7", ["s7", "s8", "s9", "s10", "s11"]], "a step goes with those that need it");
    same((await ask("undo_step")).step.id, "s6", "the last step");
    same(draft.steps().map(s => s.id), ["s1", "s2", "s3", "s4", "s5"], "the rest stays");
    // ---- a designator that a step freed is taken again, and each change has its own title
    await change("set_values", {changes: [{designator: "C2", ref: "C9"}], document_id: sheet().id}, "Change C2", []);
    await change("place_part", {def: "std-c", sheet: sheet().id, x: 180, y: 100, designator: "C2"}, "Place C2", ["s12"]);
    same((await ask("undo_step", {step_id: "s12"})).undone.map(s => s.id), ["s12", "s13"], "the new C2 goes with the step that freed the name");
    const [pour] = (await ask("find_objects", {query: "polygon"})).rows;
    await change("pour_copper", {polygon_ids: [pour.id], settings: {clearance: .4}}, "Change pour GND", ["s5"]);
    await change("stitch_vias", {action: "place", kind: "area", net: "GND", params: {pitch: 4}}, "Add stitching vias for GND", ["s5", "s14"]);
    const [fence] = (await ask("stitch_vias", {action: "status"})).fences;
    await change("stitch_vias", {action: "remove", fence_ids: [fence.id]}, "Remove the stitching vias of GND", ["s5", "s14", "s15"]);
    await change("set_values", {changes: [{object_id: pour.id, name: "Ground"}]}, "Change pour GND", ["s5"]);
    same((await ask("undo_step", {step_id: "s14"})).undone.length, 3, "all that stood on the changed pour");
    same((await ask("undo_step")).step.id, "s17", "its name stands apart");
    // ---- the user edits meanwhile
    user(d => { d.items.find(i => i.ref === "C1").value = "22 nF"; }, [part("C1")]);
    same((await ask("inspect_part", {component_id: "C1", document_id: board().id})).places[0].value, "22 nF", "the draft follows");
    same(draft.steps().length, 5, "with its steps");
    user(d => { d.items.find(i => i.ref === "R2").x += .5; }, [part("R2")]);
    await refusal("run_drc", {}, /^Step s2 \(Move R2, J2\) no longer fits the design: .+ Take the step back with undo_step\.$/);
    same((await ask("undo_step", {step_id: "s2"})).undone.map(s => s.id), ["s2", "s3", "s4"], "the clash is taken back");
    same((await ask("get_context")).steps.map(s => s.id), ["s1", "s5"], "and the draft works on");
    // ---- Stop
    const stopped = [draft.run("autoroute_nets"), draft.run("run_drc")];
    draft.stop();
    for (const a of await Promise.all(stopped)) ok(a.refused && /^Stopped\./.test(a.reason), "Stop ends what runs and what waits");
    await change("set_values", {changes: [{designator: "R1", value: "13 kΩ"}], document_id: board().id}, "Set R1 to 13 kΩ", []);
    same(draft.steps().map(s => s.id), ["s1", "s5", "s18"], "the draft is as it was, and an ID is not used twice");
    // ---- a new track ends on a part that the user moves before Apply
    await change("route_connection", {from: {component: "R2", pad: "2"}, to: {component: "J2", pad: "1"}}, "Route VOUT", ["s1"]);
    const bring = async () => (await ticked(draft.steps())).introduced.items.map(v => [v.type, v.objects.map(o => o.name)]), stood = part("J2").x;
    const unsynced = ["cross.sync", ["R1"]];
    same(await bring(), [unsynced], "the route brings no problem, and the value that only the board has is one of the project");
    user(d => { d.items.find(i => i.ref === "J2").x += 3; }, [part("J2")]);
    same(await bring(), [["layout.netAntennae", ["track VOUT"]], unsynced], "its open end is one");
    user(d => { d.items.find(i => i.ref === "J2").x = stood; }, [part("J2")]);
    same((await ask("undo_step")).step.id, "s19", "taken back as the first call after an edit");
    // ---- the board update goes through locked copper, wherever its step is judged, and says what it leaves
    const label = sheet().items.find(i => i.kind === "netlabel" && i.text === "BUF"), held = board().items.filter(i => i.kind === "track" && i.net === "BUF"), hold = locked => user(() => { for (const i of held) i.locked = locked; }, held);
    hold(true);
    await change("set_values", {changes: [{object_id: label.id, text: "OUT"}]}, "Change net label BUF", []);
    await change("update_board", {}, "Update the board from the schematic", ["s18", "s20"]);
    same([(await bring()).map(([type]) => type), (await ask("run_drc", {mine_only: true})).open.items], [["layout.unrouted"], undefined], "the check and the replay let it through: only the deleted track is missed");
    await refusal("delete_objects", {ids: [held[0].id]}, /is locked\. Only the user can unlock/);
    same((await ask("undo_step", {step_id: "s20"})).undone.length, 2, "and it can be taken back");
    hold(false);
    const extra = {...A.clone(part("C2")), id: "extra", ref: "X9", x: 6, y: 6, link: undefined, pinNets: {}};
    user(d => { d.items.push(extra); }, [extra]);
    const {notes: left} = await change("update_board", {}, "Update the board from the schematic", ["s18"]);
    same(left, ["X9 (no part on the sheets) stays on the board. remove_extras removes it."], "what is left out is told");
    await refusal("update_board", {}, /^Nothing was updated\. X9 \(no part on the sheets\) stays on the board\. remove_extras removes it\.$/);
    await ask("undo_step");
    await refusal("update_board", {parts: ["R99"]}, /No part R99/);
    user(d => { d.items.pop(); }, [extra]);
    // ---- a board with another name for a net: a part joins it under the board's own
    const renamed = board().items.filter(i => i.net === "VDD" || Object.values(i.pinNets || {}).includes("VDD")), name = (from, to) => user(() => {
      for (const i of renamed) { if (i.net === from) i.net = to; for (const k in i.pinNets) if (i.pinNets[k] === from) i.pinNets[k] = to; } }, renamed);
    name("VDD", "VDD_1");
    await change("place_part", {def: "std-c", sheet: sheet().id, x: 180, y: 100, designator: "C7"}, "Place C7", []);
    await change("connect_pins", {net: "VDD", pins: [{designator: "C7", pin: "1"}]}, "Connect VDD", ["s23"]);
    await change("update_board", {parts: ["C7"]}, "Update C7 on the board", ["s23", "s24"]);
    const joined = (await ask("inspect_net", {net: "VDD_1", document_id: board().id})).places[0].pins.items;
    ok(joined.some(p => p.part === "C7" && p.pin === "1") && joined.some(p => p.part === "U1"), "C7 is on the net of the others: " + JSON.stringify(joined));
    same((await ask("undo_step", {step_id: "s23"})).undone.length, 3, "all of it is taken back");
    name("VDD_1", "VDD");
    // ---- what is refused
    user(d => { d.items.find(i => i.ref === "J1").locked = true; }, [part("J1")]);
    await refusal("move_parts", {component: "J1", dx: 1}, /^J1 is locked\. Only the user can unlock an object\.$/);
    await refusal("delete_objects", {designators: ["J1"], document_id: board().id}, /locked/i);
    await refusal("pour_copper", {polygon_ids: [pour.id], settings: {locked: false}}, /locked/);
    // What is grouped with a locked part stays with it, whichever tool would move it. Its value is no matter of place.
    for (const key of ["unionId", "groupId"]) {
      const together = on => user(() => { for (const ref of ["J1", "R1"]) if (on) part(ref)[key] = "u1"; else delete part(ref)[key]; }, [part("J1"), part("R1")]);
      together(true);
      for (const move of [{dx: 1}, {rotation: 90}]) await refusal("move_parts", {component: "R1", ...move, document_id: board().id}, /^Grouped objects stay together\. J1 is locked\. Only the user can unlock it\.$/);
      await refusal("set_values", {changes: [{designator: "R1", layer: "Bottom"}], document_id: board().id}, /^Grouped objects stay together\. J1 is locked/);
      ok((await ask("set_values", {changes: [{designator: "R1", value: "9 kΩ"}], document_id: board().id})).step, "its value can change");
      await ask("undo_step");
      together(false);
    }
    await refusal("move_parts", {component: "R1", dx: "1"}, /dx/);
    await refusal("set_values", {changes: [{object_id: pour.id, width: 1}]}, /pour has no width/);
    await refusal("route_connection", {from: "R2", to: {component: "J2", pad: "1"}}, /from/);
    await refusal("find_objects", {query: "track on layer \"Nowhere\""}, /Nowhere/);
    await refusal("move_parts", {component: "R99", x: 1, y: 1}, /R99/);
    await refusal("autoroute", {}, /no tool autoroute\./);
    const of = async (kind, doc) => (await ask("find_objects", {query: kind + " in net FILTER", document_id: doc().id})).rows.map(r => r.id), going = {wires: await of("wire", sheet), tracks: await of("track", board)};
    ok(going.wires.length > 1 && going.tracks.length > 1, "both are there: " + JSON.stringify(going));
    const said = ["wires", "tracks"].sort((a, b) => going[b].length - going[a].length).map(k => going[k].length + " " + k).join(", ");
    same((await ask("delete_objects", {ids: [...going.wires, ...going.tracks]})).step.title, "Delete " + said + " of FILTER", "what is deleted is told by its kinds");
    await ask("undo_step");
    const many = Array.from({length: 5100}, (_, k) => ({id: "many-" + k, kind: "via", x: 1 + k % 100 * .3, y: 30 + Math.floor(k / 100) * .3, diameter: .2, drill: .1, net: "", layer: "Multi"}));
    user(d => { d.items.push(...many); }, many);
    await refusal("delete_objects", {ids: many.slice(0, 5000).map(v => v.id), document_id: board().id}, /at most 5000 changes/);
    ok((await ask("find_objects", {query: "via"})).total >= many.length, "and they are still in the draft");
    same((await ask("delete_objects", {ids: many.slice(0, 20).map(v => v.id), document_id: board().id})).step.title, "Delete 20 vias", "many of one name are counted");
    same((await ask("set_values", {changes: [{where: "track in net VDD", width: .3}], document_id: board().id})).step.title.replace(/\d+/, "N"), "Set N tracks of VDD to 0.3 mm", "one value for many is in the title");
    H.project().revision = {...H.project().revision, id: "rev-a", letter: "A", status: "released"};
    WaffleAgentDraft.rest();   // (set past the editor, which would have told of an edit)
    const after = await ask("run_drc", {mine_only: true});
    ok(/released design, without the steps/.test(after.note) && draft.steps().length, "the draft can still read, and says of what");
    await refusal("move_parts", {component: "C2", dx: 1}, /released/);
    const late = WaffleAgentDraft.open();
    try {
      same((await late.run("get_context")).released, true, "a released board is read");
      ok(/released/.test((await late.run("move_parts", {component: "C2", dx: 1})).reason) && !late.steps().length, "and not changed");
    } finally { late.close(); }
    return {used: [...used].sort(), picture: picture._mcpImage.data};
  } finally { draft.close(); }
};
