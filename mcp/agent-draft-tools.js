"use strict";
// The tools of the agent's draft, over mcp/headless.js. The page's design worker runs them (packages/translator-worker/
// import-worker.js), for packages/ai-assistant/agent-draft.js, which keeps the draft's steps.
//   work({stamp, next, serial, steps, shaped, tool, args, engine}, project, progress) -> {answer, steps?} | {missing} | {shapes}
//     args       they fit the schema of the tool (packages/ai-assistant/agent-tool-list.js): the page has checked them.
//                engine: the dispatcher's call that WaffleAgentTools.request makes of them, for a read that needs no more
//     project()  the copy of the open design. stamp: the state of the draft that the page asks about. A worker that does
//                not hold it says missing, and is given the steps. steps: what the draft is now, called next from then on
//     shapes     the check measures 3D bodies: the page sends the STEP files too, and says so with shaped
//   work({tool: "check_changes", ops, hints}, project) -> {answer: {introduced, resolved, complete}}   what these operations bring to the open design
//   What a tool refuses is thrown with `refused` set, reason and help as Waffle.refuse has them, and changes nothing. Any
//   other error is a fault.
// A step is {id, title, tool, needs: [step IDs], ops: [WaffleProposal operations]}. The operations of all steps, in order,
// lead from the open design to the draft. Poured copper is no part of them: a refill makes it again, for each read here
// and in the page once the steps are applied.
globalThis.WaffleDraftTools = (() => {
  const A = globalThis.Waffle, P = globalThis.WaffleProposal, H = globalThis.WaffleHeadless, D = H.draft;
  const MAX_OPS = 5000, ROWS = 20, SHOWN = 100, EACH = 5, CHECKED = 10000;   // operations of a draft, findings of a check, for the user and of each type in turn, objects of a document that each step checks
  const LISTED = [40, 15, 5], LONG = 16000, ALL = 1e9;   // rows of the lists of an answer: the first number that keeps it under so many characters
  const refuse = message => { throw Object.assign(Error(message), {refused: true}); };
  const defsOf = p => new Map(p.library.map(d => [d.id, d])), up = s => String(s ?? "").trim().toUpperCase();
  const round = v => Math.round(v * 1e4) / 1e4 + 0, point = at => at ? [round(at[0]), round(at[1])] : null;
  const pick = (o, ...keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  const more = (rows, n) => rows.length > n ? [...rows.slice(0, n), {more: rows.length - n}] : rows;
  const page = (rows, a = {}) => ({total: rows.length, items: rows.slice(0, Math.max(1, Math.min(500, a.limit ?? ROWS)))});
  let held = null, list = [], shaped = false, hear = null, followed = [];   // followed: what followed the edits of this call (WaffleCommit)
  let refilled = new Map();   // the pours of imported boards that the draft had to fill again, as Apply will: by document

  // One operation of the dispatcher: {...its answer, body}. What it asks its host for is no answer.
  function call(op, args, body) {
    const text = H(JSON.stringify({op, args}), body), at = text.indexOf("\n"), out = JSON.parse(at < 0 ? text : text.slice(0, at));
    if (out.read_only_revision) released();
    if (out.modelsWanted) {
      if (!shaped) throw Object.assign(Error("The check needs the 3D models."), {shapes: true});
      for (const file of out.modelsWanted) call("model_shape", file);   // it could not be read, and the check says so
      return call(op, args, body);
    }
    if (out.followModules || out.assemblyWanted) throw TypeError("The draft cannot run " + op + ": " + text.slice(0, 200));
    followed.push(...(out.followNotes || []), ...(out.settlementModules ? ["Calculated number fields are worked out when the change is applied."] : []));
    return at < 0 ? out : {...out, body: text.slice(at + 1)};
  }
  function edit(change) {
    const out = D.edit(change);
    if (out.read_only_revision) released();
    followed.push(...(out.followNotes || []));
  }
  const command = (name, args) => call("command", {command: name, args}).result;
  const released = () => refuse(WaffleRevisionRecord.message(D.base()));

  // ---------------------------------------------------------------- the copper that reads see
  // The first edit of an imported board fills its pours again. What that alone brings or clears is no work of the draft:
  // the open design is compared with the same pours filled.
  function view(p, keep) {
    const PP = WafflePolygonPour, poured = d => d.kind === "pcb" && d.items.some(i => i.kind === "polygon" && !i.cutout && !i.shelved);
    if (!p.documents.some(poured)) return;
    const made = {...p}, boards = [];
    made.documents = p.documents.map(d => {
      if (!poured(d)) return d;
      const copy = {...d, items: d.items.map(i => i.kind === "polygon" ? {...i} : i), pcbDrawing: {...d.pcbDrawing}};
      globalThis.WaffleSignals?.bindOwner(copy, made);
      boards.push(copy);
      return copy;
    });
    keep(made);   // (the engine asks the journal for the design it reads: this one)
    for (const doc of boards) {
      const {sourceFill, pours, pourSignatures} = doc.pcbDrawing, imported = sourceFill || pours?.length && !pourSignatures, open = p === D.base();
      const stale = refill(doc, made, open ? refilled.get(doc.id) : []);
      if (stale.length && imported && !open && !refilled.has(doc.id)) { refilled.set(doc.id, stale); D.again(); }
    }
    return made;
  }
  function refill(doc, project, also = []) {
    const defs = defsOf(project), there = new Set(doc.items.filter(i => i.kind === "polygon" && !i.cutout && !i.shelved).map(i => i.id));
    const stale = [...new Set([...WafflePolygonPour.stale(doc, defs, {project}), ...also])].filter(id => there.has(id));
    if (stale.length) WafflePolygonPour.repourOne(doc, defs, stale, {project});
    return stale;
  }
  // What an edit made, less what a refill makes again.
  function made(was, now) {
    const {isDerived} = WaffleCopper;
    return P.diff(D.asSaved(was), D.asSaved(now)).filter(o => {
      const [key, inner] = o.path || [];
      if (o.target === "item") { if (o.op === "add") delete o.value.copperBasis; return key !== "copperBasis"; }
      if (o.target !== "document" || o.op !== "set") return true;
      if (key === "pcbDrawing" && !inner && o.after && !o.before) {
        for (const [k, v] of Object.entries(o.after)) if (isDerived(k) || JSON.stringify(v) === "{}") delete o.after[k];
        return Object.keys(o.after).length > 0;
      }
      return key !== "sourcePourSignature" && !(key === "pcbDrawing" && inner && isDerived(inner));
    });
  }

  // ---------------------------------------------------------------- the draft and its steps
  // Makes the draft again: the open design, and each step on it under its own guard.
  function begin(project) {
    held = null;
    if (refilled.size) D.again();
    refilled = new Map();
    let far = 0;   // the router takes connections up again, and what it has done does not count back
    D.hold(project, null, {view, tell: e => { if (e) hear?.({phase: e.phase, ...(e.total && {done: far = Math.max(e.routed, e.routed ? far : 0), total: e.total})}); }});
  }
  // A step was judged under the locks when it was made, with what the board update may do besides. Here and in the page
  // (agent-steps.js) one rule says whether they still let it.
  const mayNot = (step, p) => { const locked = WaffleAgentSteps.lockedIn(step, p); if (locked.length) throw Error(A.locks.named(locked) + "."); };
  function lay(steps, judged = false) {
    let out;
    const left = D.edit(p => {
      A.locks.automatic("checked");
      out = steps.map(step => {
        const ops = WaffleAgentSteps.placed(step.ops, p);
        if (!judged) mayNot({...step, ops}, p);
        P.apply(p, P.guarded(p, "agent.draft", ops));
        return ops === step.ops ? step : {...step, ops};
      });
      A.validate(p, {normalize: false});
    });
    if (left.read_only_revision) released();
    return out;
  }
  function settle(project, steps) {
    begin(project);
    if (!steps.length) return steps;
    if (WaffleRevisionRecord.locked(project)) released();
    let out;
    try { out = lay(steps); }
    catch (error) {
      if (!plain(error)) throw error;
      // Which one: a lock and a designator are judged once an edit is whole, so each step is an edit of its own.
      out = steps.map(step => {
        try { return lay([step])[0]; }
        catch (error) {
          if (plain(error)) Object.assign(error, {refused: true, help: undefined, reason: "Step " + step.id + " (" + step.title + ") no longer fits the design: " + worded(error) + " Take the step back with undo_step."});
          throw error;
        }
      });
    }
    return out.every((s, k) => s === steps[k]) ? steps : out;
  }
  // The engines refuse with a plain Error. Another kind is a fault of the program.
  const plain = error => error?.constructor === Error;
  // What they say to a person at the editor or to a server, for an agent: it has no tool that unlocks.
  const worded = ({reason, message}) => (reason || message).replace(/ Generate a fresh proposal\.$/, "").replace(/ (is|are) locked\b(?!\.$)[^]*$/, (_, verb) => " " + verb + " locked. Only the user can unlock " + (verb === "is" ? "it." : "them."));

  // ---------------------------------------------------------------- what a step stands on
  const COPPER = new Set(["track", "via", "arc"]);
  // What the operations touch (keys: an object, and apart from it what is changed in its place), what they use, their nets (of the copper, and of the pads of the parts), and the
  // designators they free and take: one part has a designator on a board, and one on all the sheets.
  function traits(ops, p) {
    const keys = new Set(), uses = new Set(), nets = new Set(), pads = new Set(), pours = new Set(), freed = new Set(), taken = new Set(), items = new Map();
    let sheets = false, parts = false;
    const docs = new Map(p.documents.map(d => [d.id, d]));
    for (const o of ops) {
      const id = o.op === "add" ? o.value.id : o.id;
      if (o.target !== "item") { keys.add(o.op === "set" ? o.target + "/" + (id ?? "") + "/" + o.path[0] : id); if (o.op === "set" && id) uses.add(id); continue; }
      const doc = docs.get(o.document);
      if (!items.has(o.document)) items.set(o.document, new Map((doc?.items || []).map(i => [i.id, i])));
      const item = o.value || o.before?.id && o.before || items.get(o.document).get(id) || {};
      if (!P.inPlace(o)) keys.add(id);
      if (o.op !== "set" || P.inPlace(o)) keys.add(id + "\0in place");
      uses.add(o.document);
      for (const k of ["def", "link"]) if (item[k]) uses.add(item[k]);
      if (item.kind === "part") {
        const name = ref => (doc?.kind === "pcb" ? doc.id : "") + "\0" + up(ref);
        if (o.op === "add") taken.add(name(item.ref));
        else if (o.op === "remove") freed.add(name(item.ref));
        else if (o.path[0] === "ref") { freed.add(name(o.before)); taken.add(name(o.after)); }
        parts ||= doc?.kind === "pcb";
      }
      if (doc?.kind !== "pcb") sheets = true;
      else if (P.inPlace(o)) continue;
      else if (COPPER.has(item.kind)) nets.add(item.net);
      else if (item.kind === "polygon") pours.add(item.net);
      else if (item.kind === "part") for (const net of Object.values(item.pinNets || {})) pads.add(net);
    }
    for (const net of ["", undefined, null]) { nets.delete(net); pads.delete(net); }
    return {keys, uses, nets, pads, pours, freed, taken, sheets, parts};
  }
  const meets = (a, b) => { for (const x of a) if (b.has(x)) return true; return false; };
  // The earlier steps that this one cannot stand without: the same object or setting, a part, sheet or library part that
  // an earlier one added, a designator that it freed, for copper the same net where it moved or changed, for stitching vias their pour, and for the
  // board update every change of the side it reads, and every part that is no longer where or what it was on the other.
  function needs(tool, ops, named, steps, p) {
    const mine = traits(ops, p);
    for (const id of named) if (!mine.keys.has(id + "\0in place")) mine.uses.add(id);
    return steps.filter(s => {
      const its = traits(s.ops, p);
      return meets(mine.keys, its.keys) || meets(mine.uses, its.keys) ||
        (tool === "stitch_vias" ? meets(mine.nets, its.pours) : meets(mine.nets, its.nets) || meets(mine.nets, its.pads)) ||
        meets(mine.taken, its.freed) || tool === "update_board" && (its.sheets || its.freed.size > 0 || mine.sheets && its.parts);
    }).map(s => s.id);
  }
  const brief = s => ({id: s.id, title: s.title, documents: P.footprint({version: 2, ops: s.ops}).documents.map(id => { const d = seen().documents.find(d => d.id === id); return d ? docOf(d) : id; }), ops: s.ops.length});

  function undo(steps, {step_id: step}) {
    if (!steps.length) refuse("The draft has no step to take back.");
    const first = step == null ? steps.at(-1) : steps.find(s => s.id === step) || refuse("The draft has no step " + step + ". Its steps are " + steps.map(s => s.id).join(", ") + ".");
    const gone = new Set([first.id]);
    for (const s of steps) if (s.needs.some(n => gone.has(n))) gone.add(s.id);
    return {first, gone: steps.filter(s => gone.has(s.id)), left: steps.filter(s => !gone.has(s.id))};
  }

  // ---------------------------------------------------------------- finding and naming objects
  const called = (d, key) => d.items.filter(i => i.kind === "part" && (i.id === key || up(i.ref) === up(key))), holds = (d, key) => called(d, key).length > 0;
  // The document a part or an object is on: the one named, else the board, else the first sheet.
  function documentOf(p, id, has = () => true, missing) {
    if (id != null) return A.findDocument(p, id) || refuse("The project has no document " + id + ".");
    const board = A.boardSelection(p, {}).board;
    return [board, ...p.documents].find(d => d && has(d)) || refuse(missing || "The project has no document.");
  }
  // What tells documents apart in a refusal: two can have one name.
  const called_ = d => d.name + " (" + (d.kind === "pcb" ? "board" : d.kind === "schematic" ? "sheet" : d.kind) + ", " + d.id + ")";
  const netsOf = d => new Set(d.items.flatMap(i => [netOf(i), ...Object.values(i.pinNets || {})]).filter(Boolean));
  const near = (names, key) => { const n = up(key), hits = [...new Set(names)].filter(x => up(x).includes(n) || n.includes(up(x))).slice(0, 8); return hits.length ? " There is " + hits.join(", ") + "." : ""; };
  /** Refuses a net that the board does not have: a name alone makes no connection. */
  function onBoard(board, net) {
    const nets = netsOf(board);
    if (net && !nets.has(net)) refuse("The board has no net " + net + "." + near(nets, net));
  }
  function partOf(p, key, id) {
    if (key == null || key === "") refuse("Name the part by its designator or ID.");
    const doc = documentOf(p, id, d => holds(d, key), "No part " + key + " is in the project.");
    return {doc, part: A.findPart(doc, key)};
  }
  const netOf = i => (i.net || A.netTagName?.(i) || "");
  const nameOf = i => i.kind === "part" ? i.ref || i.id : WaffleDraftTitles.kind(i.kind) + (netOf(i) ? " " + netOf(i) : i.name || i.text ? " " + String(i.name || i.text).slice(0, 60) : "");
  const seen = () => D.design();
  // A model reads each letter: a document goes by its name where that is its own, and a part by its designator.
  const docOf = d => { try { if (A.findDocument(seen(), d.name) === d) return d.name; } catch { /* silent: probe */ } return d.id; };
  const facts = (doc, i) => ({id: i.id, document_id: docOf(doc), kind: i.kind, name: nameOf(i), ...(netOf(i) && {net: netOf(i)}), ...(i.layer ? {layer: i.layer} : i.kind === "part" && doc.kind === "pcb" && {layer: "Top"}), ...(i.value && {value: i.value}),
    ...(Number.isFinite(i.x) ? {at: point([i.x, i.y])} : i.points?.length && {from: point(i.points[0]), to: point(i.points.at(-1))}), ...(i.width && {width: i.width}), ...(i.locked && {locked: true})});
  // The answer of an analysis, short enough to read: a longer list ends with how many more there are, and a document goes by its name.
  function readable(answer) {
    const docs = new Map(seen().documents.map(d => [d.id, docOf(d)])), shown = (k, x) => (k === "document_id" || k === "board") && docs.get(x) || x;
    const cut = (v, n) => Array.isArray(v) ? more(v, n).map(x => cut(x, n)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(shown(k, x), n)])) : v;
    let out;
    for (const n of LISTED) { out = cut(answer, n); if (JSON.stringify(out).length < LONG) break; }
    return out;
  }

  // ---------------------------------------------------------------- reads
  /** The pins of a part with their nets: [{at, number, name?, net}]. graph: of a sheet. */
  function pinsOf(doc, part, defs, graph) {
    return A.pins(part, defs.get(part.def), doc.kind).filter(x => !x.thermalVia).map(x => ({at: x.at, number: String(x.number), ...(x.name && x.name !== String(x.number) && {name: x.name}), net: (graph ? graph.byPin.get(part.id + "/" + x.number) : part.pinNets?.[x.number]) || null}));
  }
  const graphOf = (doc, defs) => doc.kind === "schematic" ? A.connectivity(doc, defs) : null;
  function inspectPart({component_id, document_id}) {
    const p = seen(), docs = document_id != null ? [documentOf(p, document_id)] : p.documents.filter(d => holds(d, component_id));
    if (!docs.length) partOf(p, component_id);
    const defs = defsOf(p);
    return {places: docs.flatMap(d => called(d, component_id).map(part => {   // each gate of a part that a sheet draws in pieces
      const def = defs.get(part.def);
      return {...facts(d, part), document_kind: d.kind, ...(part.gate != null && d.kind === "schematic" && {gate: part.gate}), angle: part.angle || 0, ...(d.kind === "pcb" && {side: part.layer || "Top"}),
        library_part: def?.name || part.def, footprint: A.placedFootprint(defs, part, d)?.name || null, ...(part.parameters && {parameters: part.parameters}), pins: pinsOf(d, part, defs, graphOf(d, defs)).map(({at, ...pin}) => pin)};
    }))};
  }
  // A net by its name on one document: {name, items, pins: [{part, pin}], pinsOf(part)}.
  function netOn(doc, same, defs) {
    const items = doc.items.filter(i => same(netOf(i))), graph = graphOf(doc, defs), rows = new Map(doc.items.filter(i => i.kind === "part").map(i => [i, pinsOf(doc, i, defs, graph)]));
    const pins = [...rows].flatMap(([part, all]) => all.filter(x => same(x.net)).map(pin => ({part, pin, all})));
    return {doc, items, rows, pins};
  }
  // Where the net has another name: a sheet and the board name it apart, and the pins of the same parts say which it is.
  function elsewhere(p, found, defs) {
    const links = new Set(found.flatMap(f => f.pins.filter(x => x.part.link).map(x => x.part.link + "/" + x.pin.number))), here = new Set(found.map(f => f.doc));
    return !links.size ? [] : p.documents.filter(d => !here.has(d) && (d.kind === "pcb" || d.kind === "schematic")).flatMap(d => {
      const graph = graphOf(d, defs), names = new Set(d.items.filter(i => i.kind === "part" && i.link).flatMap(i => pinsOf(d, i, defs, graph).filter(x => x.net && links.has(i.link + "/" + x.number)).map(x => x.net)));
      return [...names].slice(0, 5).map(net => ({document_id: docOf(d), net}));
    });
  }
  function inspectNet({net, document_id}) {
    const p = seen(), defs = defsOf(p), docs = document_id != null ? [documentOf(p, document_id)] : p.documents, on = same => docs.map(d => netOn(d, same, defs)).filter(f => f.pins.length || f.items.length);
    let found = on(name => name === net);
    if (!found.length) found = on(name => up(name) === up(net));
    if (!found.length) refuse("No net " + net + " is " + (document_id != null ? "on " + docs[0].name : "in the project") + "." + near(docs.flatMap(d => netOn(d, name => !!name, defs)).flatMap(f => [...f.items.map(netOf), ...f.pins.map(x => x.pin.net)]), net));
    // Of a large net the parts with the most pins first: those that make the net, before what hangs on it.
    // The pins of one part are one row.
    const pins = f => [...Map.groupBy(f.pins, x => x.part)].map(([part, rows]) => ({part, all: rows[0].all, pins: rows.map(x => x.pin)})).sort((a, b) => b.all.length - a.all.length || up(a.part.ref).localeCompare(up(b.part.ref), "en", {numeric: true})).map(({part, pins, all}) => {
      const other = all.length < 4 && new Set(all.filter(x => x.net && x.net !== pins[0].net).map(x => x.net)), names = [...new Set(pins.map(x => x.name).filter(Boolean))];
      return {part: part.ref, ...(pins.length > 1 ? {pins: pins.map(x => x.number)} : {pin: pins[0].number}), ...(names.length && {name: names.join(", ")}), ...(part.value && {value: part.value}), ...(other?.size === 1 && {other_net: [...other][0]})};
    });
    const places = found.map(f => {
      const {doc: d, items} = f, of = kind => items.filter(i => i.kind === kind), tracks = of("track"), each = (rows, k) => [...new Set(rows.map(i => i[k]).filter(Boolean))];
      const open = d.kind === "pcb" ? WaffleConnectivity.inspect(d, defs, undefined, {project: p}).airwires.filter(w => up(w.net) === up(net)) : [];
      return {document_id: docOf(d), document_kind: d.kind, pins: {total: f.pins.length, items: more(pins(f), 40)},
        ...(d.kind === "pcb" && {tracks: {total: tracks.length, ...(tracks.length && {length: round(tracks.reduce((n, t) => n + A.pathLength(t), 0)), widths: each(tracks, "width").map(round).sort((a, b) => a - b), layers: each(tracks, "layer")})},
          vias: of("via").length, pours: of("polygon").filter(i => !i.cutout).map(i => ({id: i.id, layer: i.layer})),
          open_connections: more(open.map(w => ({from: w.fromLabel, to: w.toLabel, from_at: point(w.from), to_at: point(w.to)})), 20)})};
    });
    const names = elsewhere(p, found, defs);
    return {net: found[0].pins[0]?.pin.net || netOf(found[0].items[0]), places, ...(names.length && {named_elsewhere: names})};
  }
  // A quantity comes in its base unit: 2.7e-10 F is told as 270 pF.
  const STEPS = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];
  function quantity(v, unit) {
    if (!/^(F|H|Ω|V|A|W|Hz|s)$/.test(unit)) return round(v) + (unit ? " " + unit : "");
    const [k, prefix] = v ? STEPS.find(([k]) => Math.abs(v) >= k * .9999999) || STEPS.at(-1) : [1, ""];
    return Number((v / k).toPrecision(6)) + " " + prefix + unit;
  }
  // The query engine answers later. The page asks nothing else meanwhile, so the draft stands still.
  async function findObjects({query, document_id}, {op, args}) {
    let out = call(op, {...args, args: {limit: LISTED[0], ...args.args, ...(document_id != null && {documentId: document_id})}});
    while (out.pendingButter) { await null; out = call("butter_result", {id: out.pendingButter}); }
    const {result, error} = out, wrong = error || !result.complete && result.diagnostic?.message;
    if (wrong) refuse("query: " + wrong);
    // A layer, net or part that the design does not have finds nothing, and that must not read as an answer.
    const p = seen(), doc = document_id != null ? documentOf(p, document_id) : null;
    const unknown = WaffleQueryLint.lint(query, {project: p, doc, context: "read"}).issues.filter(i => ["unknown-reference", "case-mismatch", "part-net"].includes(i.code)).map(i => i.message);
    if (unknown.length && !result.count) refuse("query: " + unknown.join(" "));
    const docs = new Map(p.documents.map(d => [d.id, d])), shown = new Set(result.rows.map(row => row.id)), items = new Map(p.documents.flatMap(d => d.items.filter(i => shown.has(i.id)).map(i => [i.id, i])));
    // A quantity by its magnitude and unit, and a pad with the part it belongs to.
    const told = v => v?.unit != null && Number.isFinite(v.magnitude) ? quantity(v.magnitude, v.unit) : v;
    const rows = result.rows.map(({documentId, id, kind, ownerId, padIndex, fields, ...row}) => {
      const d = docs.get(documentId), item = items.get(id), owner = ownerId && d?.items.find(i => i.id === ownerId);
      return {...(d && item ? facts(d, item) : {id, document_id: d ? docOf(d) : documentId, kind, ...(owner && {part: nameOf(owner)})}), ...row, ...(fields && {fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, told(v)]))})};
    });
    return {total: result.count, rows, ...(result.cursor && {cursor: result.cursor}), ...(result.summaries?.length && {summaries: result.summaries}), ...(unknown.length && {notes: unknown})};
  }
  // Findings with the names of their objects, and the ID of those that a name does not tell apart. An
  // object that the draft took away is named from the open design.
  function named(p, rows) {
    const asked = new Set(rows.flatMap(row => [row.id, row.other_id])), docs = new Map(p.documents.map(d => [d.id, docOf(d)]));
    const items = new Map([D.base(), p].flatMap(q => q.documents.flatMap(d => d.items.filter(i => asked.has(i.id)).map(i => [i.id, i]))));
    return rows.map(({id, other_id, rule_id, limit, document_id, ...row}) => ({...row, ...(document_id && {document_id: docs.get(document_id) ?? document_id}),
      objects: [...new Set([id, other_id])].filter(Boolean).map(x => { const i = items.get(x); return {...(!(i?.kind === "part" && i.ref) && {id: x}), ...(i && {name: nameOf(i)})}; })}));
  }
  // The rows of x that y does not have, each counted as often as it is there.
  function minus(x, y, key) {
    const left = new Map();
    for (const v of y) left.set(key(v), (left.get(key(v)) || 0) + 1);
    return x.filter(v => { const n = left.get(key(v)) || 0; if (n) left.set(key(v), n - 1); return !n; });
  }
  const NONE = {total: 0, items: []};
  /** Findings in the one order of every page: the worst type first, one of each type, then a few more of each in turn. rank(type): lower is worse. */
  function inTurn(rows, rank) {
    const types = [...Map.groupBy(rows, row => row.type)].sort(([a], [b]) => rank(a) - rank(b)), out = types.map(([, of]) => of[0]);
    for (let at = 1; out.length < rows.length; at += EACH) for (const [, of] of types) out.push(...of.slice(at, at + EACH));
    return {rows: out, by_type: Object.fromEntries(types.map(([type, of]) => [type, of.length]))};
  }
  // Copper that joins two nets, and pads that nothing joins, are what a board fails by. Then the order of the rules.
  const WORST = ["short", "unrouted"], drcRank = type => { const at = WORST.indexOf(type), of = WaffleRules.ORDER.indexOf(type); return at >= 0 ? at : of < 0 ? 1000 : 10 + of; };
  /** Which findings of a board are about one part, one net or one place: a test of a finding, or nothing when all are asked for. */
  function about(p, doc, {part, net, region}) {
    const tests = [];
    if (part != null) { const {id} = partOf(p, part, doc.id).part; tests.push(v => v.id === id || v.other_id === id); }
    if (net != null) {
      onBoard(doc, net);
      // The finding of a pad has the ID of its part, and says the net in its words.
      const words = text => " " + up(text).replace(/[\s,()]+/g, " ").trim() + " ", ids = new Set(doc.items.filter(i => up(netOf(i)) === up(net)).map(i => i.id)), word = words(net);
      tests.push(v => ids.has(v.id) || ids.has(v.other_id) || words(v.title + " " + (v.detail || "")).includes(word));
    }
    if (region) { const [x0, y0, x1, y1] = A.bounds([region.slice(0, 2), region.slice(2)]); tests.push(v => !!v.at && v.at[0] >= x0 && v.at[0] <= x1 && v.at[1] >= y0 && v.at[1] <= y1); }
    return tests.length ? v => tests.every(test => test(v)) : null;
  }
  /** The design rule check, with the open track ends that the editor shows beside it. */
  function runDrc({mine_only, limit = ROWS, offset = 0, part, net, region, ...a}) {
    const r = call("drc", {limit: ALL, antennae: !a.rules, ...a}), p = seen(), doc = p.documents.find(d => d.id === r.document_id), filter = about(p, doc, {part, net, region}), on = filter || (() => true);
    const told = ({items}) => { const {rows} = inTurn(items.filter(on), drcRank); return {total: rows.length, items: named(p, rows.slice(0, limit))}; };
    const {rows, by_type} = inTurn(r.items.filter(v => !v.waived && on(v)), drcRank), next = offset + limit;
    return {document_id: docOf(doc), [filter ? "whole_board_passed" : "passed"]: r.passed, introduced: told(r.introduced || NONE), resolved: told(r.resolved || NONE),
      open: {total: rows.length, ...(rows.length && {by_type}), ...(!mine_only && {items: named(p, rows.slice(offset, next))})}, ...(!mine_only && next < rows.length && {next_offset: next}), ...pick(r, "comparison"),
      // What the check cannot judge, and whether that is as it was: then the comparison with the open design holds.
      ...(r.complete === false && {not_checked: more([...(r.diagnostics || []), ...(r.unassessed || [])].map(text), ROWS)}), ...((r.comparison || r.more_unassessed) && {compared: false})};
  }
  const CLASSES = ["Fatal", "Error", "Warning", "Info"];
  function runErc({mine_only, ...a}) {
    const sheet = a.document_id ?? null, classes = a.classes || CLASSES.slice(0, 3), known = WaffleERC.CHECKS.map(c => c.id), none = (a.checks || []).filter(c => !known.includes(c));
    if (none.length) refuse("run_erc has no check " + none.join(", ") + ". Its checks are " + known.join(", ") + ".");
    const rows = p => {
      const r = WaffleERC.run(p), found = r.messages.filter(m => m.check !== "summary" && (!sheet || m.documentId === sheet));
      return {passed: r.complete !== false && !found.some(m => m.class === "Fatal" || m.class === "Error"), complete: r.complete !== false,
        list: found.filter(m => classes.includes(m.class) && (!a.checks || a.checks.includes(m.check)))
        .map(m => ({type: m.check, severity: m.class, title: m.text, document_id: m.documentId ?? null, id: m.objectId, ...(m.point && {at: point(m.point)})}))};
    };
    const now = rows(seen()), was = rows(D.base());
    const added = (x, y) => minus(x, y, v => [v.type, v.title, v.document_id, v.id].join("\0"));
    const ranked = list => {
      const worst = new Map();
      for (const {type, severity} of list) worst.set(type, Math.min(worst.get(type) ?? 9, CLASSES.indexOf(severity)));
      return inTurn(list, type => worst.get(type));
    };
    const told = list => ({total: list.length, items: named(seen(), ranked(list).rows.slice(0, a.limit ?? ROWS))}), {total, items} = told(now.list), {by_type} = ranked(now.list);
    return {passed: now.passed, introduced: told(added(now.list, was.list)), resolved: told(added(was.list, now.list)), open: {total, ...(total && {by_type}), ...(!mine_only && {items})},
      ...(!now.complete && {complete: false, ...(was.complete && {compared: false})})};
  }
  function showPicture(a) {
    const p = seen(), defs = defsOf(p), marked = [];
    let doc, region = a.region;
    const around = (points, least) => {
      const [x0, y0, x1, y1] = A.bounds(points), m = Math.max(least, Math.max(x1 - x0, y1 - y0) * .25);
      region = [x0 - m, y0 - m, x1 + m, y1 + m];
    };
    if (a.part != null) {
      const hit = partOf(p, a.part, a.document_id);
      doc = hit.doc; marked.push(hit.part.id);
      around(A.itemPoints(hit.part, defs.get(hit.part.def), doc.kind), doc.kind === "pcb" ? 2 : 5);
    } else if (a.net != null) {
      const same = net => up(net) === up(a.net), found = [A.boardSelection(p, {}).board, ...p.documents].filter(d => d && (a.document_id == null || d.id === a.document_id)).map(d => netOn(d, same, defs)).find(f => f.pins.length || f.items.length);
      if (!found) refuse("No net " + a.net + " is " + (a.document_id != null ? "on " + documentOf(p, a.document_id).name : "in the project") + ".");
      doc = found.doc;
      const {items, pins} = found;
      marked.push(...items.map(i => i.id));
      around([...pins.map(x => x.pin.at), ...items.flatMap(i => A.itemPoints(i, defs.get(i.def), doc.kind))], doc.kind === "pcb" ? 2 : 5);
    } else doc = documentOf(p, a.document_id);
    for (const key of a.highlight || []) {
      const hits = doc.items.filter(i => i.id === key || i.kind === "part" && up(i.ref) === up(key));
      if (!hits.length) refuse("highlight: nothing on " + doc.name + " is called " + key + ". Name parts by designator, and other objects by ID.");
      marked.push(...hits.map(i => i.id));
    }
    const {body, ...head} = call("render", {document_id: doc.id, format: "png", encoded: true, width: a.width || 1200, highlight: marked, ...(region && {region}), ...pick(a, "side", "hidden_layers", "airwires")});
    return {document_id: docOf(doc), ...pick(head, "kind", "width", "height", "region"), ...(a.side === "Bottom" && {note: "Seen from below, so left and right are exchanged. region is in the coordinates of the board."}), _mcpImage: {mimeType: "image/png", data: body}};
  }
  function getContext() {
    const p = seen();
    return {project: p.name, released: WaffleRevisionRecord.locked(p), documents: p.documents.map(d => ({id: d.id, kind: d.kind, name: d.name, parts: d.items.filter(i => i.kind === "part").length, objects: d.items.length})),
      ...(p.variants?.length && {variants: p.variants.map(v => v.name), variants_note: "The tools read the base design. A variant can leave parts out or fit others."}), steps: list.map(brief)};
  }
  // What the steps change of the open design, without making the draft: it also tells of steps that no longer fit.
  function compare(steps, base) {
    const ops = steps.flatMap(s => s.ops), docs = new Map(base.documents.map(d => [d.id, new Map(d.items.map(i => [i.id, i]))])), rows = new Map(), names = new Map(base.documents.map(d => [d.id, docOf(d)]));
    for (const o of ops) if (o.target === "item") {
      const id = o.op === "add" ? o.value.id : o.id, item = o.value || docs.get(o.document)?.get(id) || o.before, row = rows.get(id) || rows.set(id, {id, document_id: names.get(o.document) ?? o.document, kind: item?.kind, change: o.op === "set" ? "changed" : o.op === "add" ? "added" : "removed", name: item?.kind ? nameOf(item) : id}).get(id);
      if (o.op === "set") (row.fields ||= []).push({field: o.path.join("."), before: o.before ?? null, after: o.after ?? null});
      else if (o.op === "remove") { if (row.change === "added") rows.delete(id); else Object.assign(row, {change: "removed", fields: undefined}); }
    }
    const {documents, ...summary} = P.summarize(ops);
    return {steps: steps.map(s => ({...brief(s), needs: s.needs})), summary: {...summary, documents: Object.fromEntries(Object.entries(documents).map(([id, x]) => [names.get(id) ?? id, x]))}, objects: page([...rows.values()].sort((a, b) => (b.kind === "part") - (a.kind === "part")), {limit: 200})};   // parts first: a list can be cut
  }
  const READS = {get_context: getContext, find_objects: findObjects, inspect_part: inspectPart, inspect_net: inspectNet, run_drc: runDrc, run_erc: runErc, show_picture: showPicture};

  // ---------------------------------------------------------------- changes
  // Each answers {parts, nets} for the title (action: which, where the tool has several), ids: the parts it was
  // asked about, and notes. {found} is the answer of a call that only asked.
  const count = (n, noun) => WaffleI18n.plural(n, noun);
  const text = v => typeof v === "string" ? v : v?.message || v?.text || JSON.stringify(v);
  function moveParts({moves, document_id, ...one}) {
    const p = seen(), names = [], ids = [], still = [], rows = [];
    let doc;
    for (const {component, ...to} of moves || [one]) {
      const hit = partOf(p, component, document_id ?? doc?.id), {part} = hit, turn = ((to.rotation ?? 0) % 360 + 360) % 360;
      if (!Object.keys(to).length) refuse("Say where " + part.ref + " goes: x and y, dx and dy, or rotation.");
      doc = hit.doc;
      if ((to.x ?? part.x) === part.x && (to.y ?? part.y) === part.y && !to.dx && !to.dy && (to.rotation == null || turn === (part.angle || 0))) { still.push(part.ref); continue; }
      rows.push({component: part.id, ...to}); names.push(part.ref); ids.push(part.id);
    }
    const stays = still.length ? still.join(", ") + (still.length === 1 ? " is" : " are") + " already there." : "";
    if (!rows.length) refuse(stays);
    call("move_component", {document_id: doc.id, moves: rows});
    return {parts: names, ids, notes: [stays]};
  }
  // What an object other than a part takes, by its kind.
  const OF_OBJECT = {track: ["net", "layer", "width"], arc: ["net", "layer", "width"], via: ["net", "diameter", "drill"], polygon: ["net", "layer", "name"], label: ["text", "layer", "size"], text: ["text", "size"], netlabel: ["text"]};
  const OBJECT_FIELDS = ["net", "width", "diameter", "drill", "size", "text", "name"];
  // What a where of set_values finds, as rows of their own where they are no parts.
  function found({where, expect_count, ...row}, doc, named) {
    const {ids} = WaffleQuery.targets(seen(), doc, where, {named, expect: expect_count}), items = new Map(doc.items.map(i => [i.id, i])), kinds = [...new Set(ids.map(id => items.get(id).kind))];
    if (kinds.length > 1) refuse("The where query finds " + kinds.map(k => WaffleDraftTitles.kind(k)).join(" and ") + ". Change one kind at a time.");
    return ids.map(id => kinds[0] === "part" ? {component_id: id, ...row} : {object_id: id, ...row});
  }
  // Parts go through the MCP server's command. Tracks, vias, pours and texts through the Properties panel's writer.
  function setValues({changes: asked, document_id, all_documents = false}) {
    const p = seen(), rows = [], others = [], names = [], objects = [], ids = [], named = document_id != null, stale = new Map(), ordered = {};
    const changes = asked.flatMap(row => row.where != null ? found(row, documentOf(p, document_id), named) : [row]);
    const targets = ({object_id, component_id, designator}) => {
      const key = object_id ?? component_id ?? designator, on = named ? [documentOf(p, document_id)] : p.documents.filter(d => holds(d, key) || d.items.some(i => i.id === key));
      if (!on.length) refuse("Nothing in the project is called " + key + ".");
      if (on.length > 1 && !all_documents) refuse(key + " is on " + on.map(called_).join(" and on ") + ". Say which one with document_id, or all_documents for each.");
      return on.map(doc => ({doc, item: doc.items.find(i => i.id === key) || A.findPart(doc, key)}));
    };
    for (const {object_id, ...row} of changes) for (const {doc, item} of targets({object_id, ...row})) {
      const wrong = object_id == null && OBJECT_FIELDS.find(k => k in row);
      if (wrong) refuse("A part has no " + wrong + ". Name another object with object_id.");
      if (object_id == null) { const {component_id, designator, ...fields} = row; rows.push({component_id: item.id, ...fields}); continue; }
      if (item.kind === "part") refuse("Name the part " + item.ref + " with component_id or designator.");
      const takes = OF_OBJECT[item.kind] || refuse("The values of " + nameOf(item) + " cannot be changed here."), other = Object.keys(row).find(k => !takes.includes(k));
      if (other) refuse("A " + WaffleDraftTitles.kind(item.kind) + " has no " + other + ". It has " + takes.join(", ") + ".");
      if (row.net) onBoard(doc, row.net);
      const layer = row.layer && (WaffleLayers.key(row.layer) ?? refuse("No layer is called " + row.layer + "."));
      objects.push(item); ids.push(item.id); others.push({doc: doc.id, id: item.id, fields: {...row, ...(layer && {layer})}});
    }
    const notes = [];
    if (rows.length) {
      const orders = new Map(rows.filter(row => row.value != null).map(row => [row.component_id, partNumbers(p, row.component_id)]));
      const {updated, warnings} = command("set_values", {changes: rows, ...(document_id != null && {document_id})}), were = new Map(p.documents.flatMap(d => d.items.map(i => [i.id, i])));
      for (const {id} of updated) { names.push(were.get(id).ref); ids.push(id); }
      notes.push(...(warnings || []));
      for (const [id, was] of orders) if (was && were.get(id).value !== rows.findLast(row => row.component_id === id && row.value != null).value && partNumbers(seen(), id) === was) { stale.set(seen().documents.flatMap(d => d.items).find(i => i.id === id).ref, was); ordered[id] = was; }
      if (stale.size) notes.push([...stale].map(([ref, number]) => ref + " is still ordered as " + number).join(", ") + ". Set the part number for the new value in its parameters, or tell the user.");
    }
    if (others.length) edit(q => {
      const defs = defsOf(q);
      for (const o of others) for (const [key, value] of Object.entries(o.fields)) {
        const r = WafflePCBEdit.applyField(q.documents.find(d => d.id === o.doc), q, [o.id], key, value, defs);
        if (r.skipped.length) refuse(worded(r.skipped[0]));
        notes.push(...r.notes);
      }
    });
    // One value for all of them is in the title.
    const [{component_id: _, designator: __, object_id: ___, ...first}] = changes, [[field, value] = [], ...rest] = Object.entries(first), same = ["value", "width"].includes(field) && !rest.length && changes.every(row => row[field] === value);
    return {parts: all_documents ? [...new Set(names)] : names, objects: objects.map(titled), ids, notes, ...(stale.size && {ordered}), ...(same && {value: field === "width" ? value + " mm" : value})};
  }
  /** What a part is ordered by, its own before that of its library part. */
  function partNumbers(p, id) {
    const part = p.documents.flatMap(d => d.items).find(i => i.id === id), numbers = of => of ? WaffleAuthorV2.partNumbers(of).map(x => x.value).join(", ") : "";
    return numbers(part) || numbers(p.library.find(d => d.id === part?.def));
  }
  /** The steps with a note where a part that got another value is ordered as before, which a later step can have put right. */
  function noted(steps, p) {
    return steps.map(({note, ...step}) => {
      const stays = [...new Set(Object.entries(step.ordered || {}).filter(([id, was]) => partNumbers(p, id) === was).map(([, was]) => was))];
      return stays.length ? {...step, note: "Part number stays " + stays.join(", ")} : step;
    });
  }
  const titled = i => ({kind: i.kind, name: nameOf(i), net: netOf(i)});
  function deleteObjects(a) {
    const was = seen(), {removed} = call("delete_items", a);
    const ids = removed.map(r => r.id), gone = new Set(ids);
    const items = was.documents.flatMap(d => d.items.filter(i => gone.has(i.id)));
    return {parts: items.filter(i => i.kind === "part").map(nameOf), objects: items.filter(i => i.kind !== "part").map(titled), ids};
  }
  function endsOf(p, a) {
    const defs = defsOf(p);
    return [a.from, a.to].filter(e => e.component != null).map(e => {
      const {doc, part} = partOf(p, e.component, a.document_id), pin = e.pad != null && pinsOf(doc, part, defs).find(x => x.number === String(e.pad));
      if (pin && !pin.net) refuse(part.ref + " pad " + pin.number + " is on no net, so nothing can be routed to it. Connect it on the sheet with connect_pins, then bring the board up to date with update_board and parts [\"" + part.ref + "\"].");
      return part.id;
    });
  }
  function routeConnection(a) {
    const p = seen(), ids = endsOf(p, {...a, document_id: a.document_id ?? A.boardSelection(p, {}).board?.id}), r = call("route", a);
    const open = q => WaffleConnectivity.inspect(q.documents.find(d => d.id === r.document_id), defsOf(q), undefined, {project: q}).airwires.filter(w => w.net === r.net).length;
    return {nets: [r.net], ids, notes: [count(r.tracks, "track") + (r.layers.length ? " on " + r.layers.join(" and ") : "") + " and " + count(r.vias, "via") + ", " + r.length + " mm.",
      ...(open(seen()) >= open(p) ? ["This closes no open connection of " + r.net + ": its ends were connected already, or it stops short of a pad."] : [])]};
  }
  function autorouteNets(a) {
    const r = call("autoroute", a);
    const lost = r.failures.map(f => f.net + ", " + f.from + " to " + f.to + ": " + f.reason + ".");
    if (!r.tracks && !r.vias && !r.modified) refuse(r.connections ? "No connection could be routed. " + lost.join(" ") : "These nets have no open connection.");
    const p = seen();
    return {nets: a.nets || [], parts: (a.components || []).map(key => partOf(p, key, r.document_id).part.ref), ids: [], notes: [r.routed + " of " + count(r.connections, "connection") + " routed.", ...lost, ...r.notes]};
  }
  function placePart(a) {
    const r = call("place_part_v2", a), {ref, label, def_name, pin_names, warnings} = r.untrusted_design_text, others = r.matched.alternatives || [];
    return {parts: [label || ref], ids: [], notes: warnings, made: {library_part: def_name, definition_id: r.matched.def_id, ...(others.length && {runners_up: others}),
      pins: r.pins.map(({number, at}) => ({number, ...(pin_names[number] && pin_names[number] !== String(number) && {name: pin_names[number]}), at}))}};
  }
  /** The nets that these pins were on, and the one they are on now. */
  function inspectNames(p, {pins}, net) {
    const defs = defsOf(p), was = pins.flatMap(x => p.documents.filter(d => d.kind === "schematic").flatMap(d => { const graph = A.connectivity(d, defs); return called(d, x.designator).flatMap(part => pinsOf(d, part, defs, graph).filter(pin => up(pin.number) === up(x.pin) || up(pin.name) === up(x.pin)).map(pin => pin.net)); }));
    return [...new Set([net, ...was.filter(Boolean)])];
  }
  function connectPins(a) {
    const p = seen(), ids = a.pins.flatMap(x => p.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part" && up(i.ref) === up(x.designator)).map(i => i.id)));
    const {untrusted_design_text: t} = call("connect", a);
    return {nets: [t.net], ids, notes: [...(t.warnings || []), ...(t.conflicts || []).map(c => c.designator + " pin " + c.pin + (c.net ? " is on " + c.net : " is on no net") + ", not on " + t.net + "."),
      ...(t.merged_names?.length ? ["This joins nets of different names: " + inspectNames(p, a, t.net).join(", ") + "."] : [])]};
  }
  // What an update leaves out unless it is asked for, and what asks for it.
  const LEFT = {removeComponent: ["(no part on the sheets)", "remove_extras"], removeRoom: ["(rooms)", "remove_rooms"]};
  /** The first few of these changes in one sentence, or none. */
  function fewOf(changes, say, name = c => c.object) {
    if (!changes.length) return [];
    const rest = changes.length > EACH ? "; and " + (changes.length - EACH) + " more" : "";
    return [say(changes.slice(0, EACH).map(name).join("; ") + rest)];
  }
  /** What the update did not do: the chosen changes that it held back first, then what it leaves until it is told. */
  function leftOut(rows, a) {
    const why = c => c.object + (c.message ? ": " + c.message.replace(/\.$/, "") : "");
    const held = rows.filter(c => c.selected && c.state !== "done"), rest = rows.filter(c => !c.selected);
    const other = a.only || a.exclude ? [] : rest.filter(c => !LEFT[c.action] && !c.conflict);
    return [
      ...fewOf(held, names => "Not done: " + names + ".", why),
      ...fewOf(rest.filter(c => c.conflict), names => "Changed on the sheet and on the board, so left as it is: " + names + ".", why),
      ...Object.entries(LEFT).flatMap(([action, [what, how]]) =>
        fewOf(rest.filter(c => c.action === action), names => names + " " + what + " stays on the board. " + how + " removes it.")),
      ...fewOf(other, names => "Left out: " + names + ". Choose it with only.", c => c.action + " " + c.object)
    ];
  }
  /** A row of the comparison, as the agent reads it. */
  function updateRow({id, action, selected, state, conflict, untrusted_design_text: {object, before, after, message}}) {
    const told = message && state !== "done" && message !== "Not selected";
    return {id, action, object, before, after, selected, state, ...(told && {message}), ...(conflict && {conflict: conflict.untrusted_design_text})};
  }
  /** The remarks of the comparison about what was chosen. It also speaks of parts that this call is not about. */
  function remarks(issues, chosen, a) {
    const about = new Set(chosen.map(c => up(c.object).replace(/-\w+$/, ""))), some = a.only || a.exclude;
    const mine = some ? issues.filter(t => text(t).split(/[\s,;/]+/).some(word => about.has(up(word)))) : issues;
    const shown = mine.slice(0, EACH).map(text), more = issues.length - shown.length;
    return more > 0 ? [...shown, count(more, "remark") + " more on the whole comparison. dry_run lists them."] : shown;
  }
  function updateBoard({limit = LISTED[0], offset = 0, ...a}) {
    const {items, ...r} = call("update_pcb", {...a, limit: ALL}), {issues, component_review: review} = r.untrusted_design_text;
    if (r.error && !review?.pending) refuse(r.error);
    const rows = items.map(updateRow), chosen = rows.filter(c => c.selected), said = remarks(issues, chosen, a), notes = leftOut(rows, a);
    if (a.dry_run) {
      const shown = chosen.slice(offset, offset + limit).map(({selected, state, ...c}) => ({...c, ...(state !== "done" && {held: true})}));
      const others = {};
      for (const c of rows) if (!c.selected) others[c.action] = (others[c.action] || 0) + 1;
      return {found: {document_id: r.document_id, direction: r.direction, valid: r.valid, changes: {total: chosen.length, items: shown},
        ...(offset + limit < chosen.length && {next_offset: offset + limit}), ...(Object.keys(others).length && {not_chosen: others}),
        notes, issues: a.only || a.exclude ? said : issues.map(text), ...(review && {component_review: review})}};
    }
    if (review?.pending) refuse("The update needs decisions about replaced parts. Ask for them with dry_run, and answer them with match_decisions.");
    if (!r.applied) refuse(notes.length || said.length ? ["Nothing was updated.", ...notes, ...said].join(" ") : "The board and the schematic already agree.");
    return {action: r.direction, parts: a.parts, ids: [], notes: [...notes, ...said]};
  }
  function pourCopper({document_id, polygon_ids, action, settings, points}) {
    if (action !== "add") {
      const changes = settings && Object.keys(settings).length;
      if (!polygon_ids) refuse("Name the pours with polygon_ids, or make a new one with action add.");
      if (!changes && !action) refuse("Say what to change of the pours, with settings or action. Their copper is filled again without a step.");
      const board = documentOf(seen(), document_id, d => polygon_ids.some(id => d.items.some(i => i.id === id)), "No pour has the ID " + polygon_ids[0] + ".");
      onBoard(board, settings?.net);
      call("pour", {document_id: board.id, polygon_ids, settings, action: action || "list"});
      return {action: changes ? "change" : action, parts: board.items.filter(i => polygon_ids.includes(i.id)).map(nameOf), ids: polygon_ids};
    }
    const board = documentOf(seen(), document_id, d => d.kind === "pcb", "The project has no board."), {net, layer = "Top", ...rest} = settings || {};
    if (board.kind !== "pcb") refuse(board.name + " is not a board.");
    if (polygon_ids) refuse("A new pour has no ID yet. Leave polygon_ids out.");
    if (!net) refuse("Name the net of the pour in settings.");
    onBoard(board, net);
    const outline = points || board.outline;
    if (!(outline?.length >= 3)) refuse("Give the outline of the pour as points: the board has none.");
    let id;
    edit(p => {
      const doc = p.documents.find(d => d.id === board.id), defs = defsOf(p);
      const {item, why} = WafflePolygonPour.place(doc, defs, outline, {layer: WaffleStackup.layerNames(doc, defs).read(layer), net}, {project: p});
      if (why) refuse("The pour makes no copper: " + why);
      id = item.id;
    });
    if (Object.keys(rest).length) call("pour", {document_id: board.id, polygon_ids: [id], settings: rest, action: "list"});
    return {action: "add", nets: [net], ids: []};
  }
  function stitchVias(a) {
    const board = documentOf(seen(), a.document_id, d => d.kind === "pcb", "The project has no board.");
    if (a.action === "status") return {found: command("stitch_vias", {document_id: board.id, action: "status"})};
    if (board.items.some(i => i.kind === "polygon")) call("pour", {document_id: board.id, action: "repour_stale"});   // stitching stands on the copper
    const r = command("stitch_vias", {...a, document_id: board.id, repour: false}), gone = new Set(r.removed_fences);
    if (!r.added && !r.removed) refuse(a.action !== "place" ? "The board has no such fence of vias." : "No via fits there" + (r.stats?.candidates ? ": tried " + count(r.stats.skipped, "place") + "." : "."));
    return {action: a.action, nets: [...r.fences, ...(board.viaFences || []).filter(f => gone.has(f.id))].map(f => f.net), ids: [],
      notes: [count(r.added, "via") + " added" + (r.removed ? ", " + r.removed + " removed" : "") + (r.stats?.skipped ? ", " + count(r.stats.skipped, "place") + " skipped." : ".")]};
  }
  const CHANGES = {move_parts: moveParts, set_values: setValues, delete_objects: deleteObjects, route_connection: routeConnection, autoroute_nets: autorouteNets, place_part: placePart,
    connect_pins: connectPins, update_board: updateBoard, pour_copper: pourCopper, stitch_vias: stitchVias};

  // The problems of what the step touched, counted against the open design: those of its first board, else of the sheets.
  // A large document is checked when asked for.
  function problems(documents) {
    const p = seen(), docs = p.documents.filter(d => documents.has(d.id)), board = docs.find(d => d.kind === "pcb");
    if (docs.some(d => d.items.length > CHECKED)) return null;
    const r = board ? runDrc({document_id: board.id, limit: 3}) : docs.some(d => d.kind === "schematic") ? runErc({}) : null;
    const rest = board ? docs.filter(d => d !== board).map(called_) : [];
    if (rest.length) followed.push("The problems are those of " + called_(board) + ". Not checked: " + rest.join(", ") + ".");
    if (board && refilled.has(board.id) && !list.some(s => s.ops.some(o => o.document === board.id))) followed.push("The pours that came with the imported board are filled again, as with every first change of it. What that alone brings or clears is not counted as introduced or resolved.");
    if (r?.compared === false) followed.push("Not everything could be checked. " + (board ? "run_drc" : "run_erc") + " says what.");
    return r && {introduced: r.introduced.total, resolved: r.resolved.total, open: r.open.total, ...(r.introduced.total && {new: r.introduced.items.slice(0, 3).map(wrong)})};
  }
  // What is wrong, and by how much: a finding is titled by its objects.
  const wrong = v => [WaffleRules.types[v.type]?.title, v.title].filter(Boolean).join(": ") + (v.actual != null && v.required != null ? " (" + v.actual + ", " + (v.limit === "max" ? "at most " : "at least ") + v.required + ")" : v.detail ? " (" + v.detail + ")" : "");
  function change(tool, args, serial) {
    const base = D.base(), was = D.design();
    try {
      const did = CHANGES[tool](args);
      if (did.found) return {untrusted_design_text: true, ...readable(did.found)};
      const now = D.design(), ops = made(was, now), total = list.reduce((n, s) => n + s.ops.length, ops.length);
      if (!ops.length) refuse("This changes nothing in the design.");
      // No argument, setting or parameter of any tool may decide a lock.
      if (ops.some(o => o.target === "item" && o.op === "set" && /^(designatorL|l)ocked$/.test(o.path[0]))) refuse("Only the user can lock and unlock.");
      mayNot({tool, ops}, was);
      try { A.validate(now, {normalize: false}); }   // a step that would not fit is no step
      catch (error) { if (plain(error)) error.message = "The design would not be valid after this. " + error.message; throw error; }
      if (total > MAX_OPS) refuse("A draft holds at most " + MAX_OPS + " changes, and this would make " + total + ". Hand over what is ready first, or change less at once.");
      const step = {id: "s" + (serial + 1), title: WaffleDraftTitles.title(tool, {...pick(did, "action", "parts", "nets", "objects", "value"), count: did.ids.length || ops.length}), tool, needs: needs(tool, ops, did.ids, list, now), ops, ...pick(did, "ordered")};
      const added = ops.filter(o => o.op === "add" && o.target === "item").map(o => facts(now.documents.find(d => d.id === o.document), o.value));
      const said = brief(step), found = problems(new Set(P.footprint({version: 2, ops}).documents)), notes = [...(did.notes || []), ...new Set(followed)].filter(Boolean).map(text).slice(0, 20);
      if (!found) notes.push("The document is large. Check it with run_drc or run_erc.");
      list = noted([...list, step], now);
      return {step: said, ...(added.length && {added: more(added, 2 * EACH)}), ...did.made, ...(notes.length && {notes}), ...(found && {problems: found})};
    } catch (error) { D.hold(base, was === base ? null : was); throw error; }
  }

  // The problems of design p that the app lists (WaffleChecks): of the project, its sheets and these boards, waived ones left out.
  function listed(p, boards, hints) {
    const docs = p.documents.filter(d => d.kind === "schematic" || boards.has(d.id));
    const r = WaffleFindings.run(p, {domains: ["schematic", "layout"], documents: docs, whole: true, hints}, {drcOf: (doc, options) => D.drcOf(doc, {...options, antennae: true}, p)});
    return {open: WaffleWaivers.match(p, WaffleFindings.merge(r.list)).active, gaps: r.diagnostics.map(text)};
  }
  // The worst first: copper that joins two nets and pads that nothing joins, then by severity.
  const rank = v => { const at = WORST.indexOf(v.check.replace(/^layout\./, "")); return at >= 0 ? at - WORST.length : WaffleFindings.RANK[v.severity] ?? 9; };
  // What some operations bring to the open design, by every check of the app. A board that they do not touch stays as it is.
  function checkChanges(base, ops, hints) {
    begin(base); lay([{ops}], true);
    const p = D.reading(seen()), touched = new Set(P.footprint({version: 2, ops}).documents), boards = new Set(p.documents.filter(d => d.kind === "pcb" && touched.has(d.id)).map(d => d.id));
    for (const id of boards) call("drc", {document_id: id, antennae: true, limit: 1});   // (it asks for the 3D models that the rules want)
    const now = listed(p, boards, hints), was = listed(D.reading(base), boards, hints), added = minus(now.open, was.open, v => v.key);
    const items = new Map([base, p].flatMap(q => q.documents.flatMap(d => d.items.map(i => [i.id, i])))), on = v => x => (x.doc ?? v.doc) === v.doc;
    return {introduced: {total: added.length, items: added.toSorted((a, b) => rank(a) - rank(b)).slice(0, SHOWN).map(v => ({type: v.check, title: v.text, document_id: v.doc, at: v.at.find(on(v))?.point ?? null,
        objects: v.objects.filter(on(v)).map(({id}) => ({id, ...(items.has(id) && {name: nameOf(items.get(id))})}))}))},
      resolved: minus(was.open, now.open, v => v.key).length,
      // What was not checked before either is no news. The connections between the boards of a product are checked in its own view.
      complete: !minus(now.gaps, was.gaps, text => text).length && !WaffleChecks.hasAssemblyRows(p)};
  }

  /** The problems that the user is shown beside the draft. It leaves the draft to be made again. */
  function handover(base, hints) {
    if (!list.length) return {};
    const ops = P.compose(list.map(s => s.ops)), touched = new Set(P.footprint({version: 2, ops}).documents), large = base.documents.filter(d => d.items.length > CHECKED && (d.kind === "schematic" || touched.has(d.id)));
    if (large.length) return {notes: ["Its problems were not looked for here, since " + large.map(called_).join(" and ") + (large.length > 1 ? " are" : " is") + " large. Check it with run_drc or run_erc."]};
    held = null;
    try {
      const {introduced: {total, items}, resolved, complete} = checkChanges(base, ops, hints);
      const docs = new Map(seen().documents.map(d => [d.id, docOf(d)]));
      return {problems: {introduced: {total, items: items.map(({document_id, objects, ...v}) => ({...v, document_id: docs.get(document_id) ?? document_id, objects: objects.map(o => o.name || o.id)}))}, resolved, ...(!complete && {complete})}};
    } catch (error) {
      if (error.shapes || !plain(error)) throw error;
      return {notes: ["The draft no longer fits the open design: " + worded(error)]};
    }
  }

  async function work({stamp, next, serial = 0, steps, ops, hints, shaped: models = false, tool, args = {}, engine}, project, progress) {
    const fresh = held !== stamp;
    if (fresh && !steps) return {missing: true};
    if (fresh) { list = steps; held = null; }
    const sent = list;
    if (fresh) begin(project());
    shaped = models; hear = progress; followed = [];
    const answer = said => { held = list === sent ? stamp : next; return {answer: said, ...(list !== sent && {steps: list})}; };
    try {
      if (tool === "check_changes") return {answer: checkChanges(project(), ops, hints)};
      if (tool === "compare_draft") return {answer: {...readable({...compare(list, project()), ...handover(project(), hints)}), untrusted_design_text: true}};
      if (tool === "undo_step") {
        const {first, gone, left} = undo(list, args), out = answer({step: brief(first), undone: gone.map(({id, title}) => ({id, title}))});
        // The step is gone in any case. Another one can keep the rest from fitting, and is the next to take back.
        out.steps = list = left; held = null;
        try { out.steps = list = noted(settle(project(), left), seen()); held = next; } catch (error) { if (!plain(error)) throw error; out.answer.notes = [worded(error)]; }
        return out;
      }
      const changes = Object.hasOwn(CHANGES, tool), read = Object.hasOwn(READS, tool) ? READS[tool] : engine && (() => readable(call(engine.op, engine.args)));
      if (!changes && !read) refuse("The draft has no tool " + tool + ".");
      // Once the design is released, the steps fit it no more. It can still be read, as it is.
      const past = !changes && list.length && WaffleRevisionRecord.locked(project()) && {note: WaffleRevisionRecord.message(project()) + " This answer is about the released design, without the steps of the draft."};
      if (past) { begin(project()); held = null; } else if (fresh) { list = settle(project(), list); held = stamp; }
      if (args.document_id != null) {   // by ID or by name, and by ID from here on
        const on = {document_id: documentOf(seen(), args.document_id).id};
        args = {...args, ...on};
        if (engine?.args.document_id != null) engine = {...engine, args: {...engine.args, ...on}};
      }
      if (past) return {answer: {untrusted_design_text: true, ...past, ...await read(args, engine)}};
      return answer(changes ? change(tool, args, serial) : {untrusted_design_text: true, ...await read(args, engine)});
    } catch (error) {
      if (error.shapes || list !== sent) held = null;   // the page was not told of these steps
      if (error.shapes) return {shapes: true};
      if (plain(error) && !error.refused) Object.assign(error, {refused: true, reason: worded(error)});
      throw error;
    } finally { hear = null; }
  }
  return Object.freeze({work, MAX_OPS});
})();
