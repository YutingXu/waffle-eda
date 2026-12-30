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
  const MAX_OPS = 5000, ROWS = 20, ALL = 100, EACH = 5, CHECKED = 10000;   // operations of a draft, findings of a check, for the user and of each rule, objects of a document that each step checks
  const LISTED = [40, 15, 5], LONG = 16000;   // rows of the lists of an answer: the first number that keeps it under so many characters
  const refuse = message => { throw Object.assign(Error(message), {refused: true}); };
  const defsOf = p => new Map(p.library.map(d => [d.id, d])), up = s => String(s ?? "").trim().toUpperCase();
  const round = v => Math.round(v * 1e4) / 1e4 + 0, point = at => at ? [round(at[0]), round(at[1])] : null;
  const pick = (o, ...keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  const more = (rows, n) => rows.length > n ? [...rows.slice(0, n), {more: rows.length - n}] : rows;
  const page = (rows, a = {}) => ({total: rows.length, items: rows.slice(0, Math.max(1, Math.min(500, a.limit ?? ROWS)))});
  let held = null, list = [], shaped = false, hear = null, followed = [];   // followed: what followed the edits of this call (WaffleCommit)
  let refilled = new Set();   // boards whose imported copper the draft had to fill again, as Apply will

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
      const {sourceFill, pours, pourSignatures} = doc.pcbDrawing, imported = sourceFill || pours?.length && !pourSignatures;
      if (refill(doc, made) && imported && p !== D.base()) refilled.add(doc.id);
    }
    return made;
  }
  function refill(doc, project) {
    const defs = defsOf(project), stale = WafflePolygonPour.stale(doc, defs, {project});
    if (stale.length) WafflePolygonPour.repourOne(doc, defs, stale, {project});
    return stale.length;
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
  // An object is added after the one before it. That one can be gone since: a step taken back, or an edit of the user.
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
  // Makes the draft again: the open design, and each step on it under its own guard.
  function begin(project) {
    held = null; refilled = new Set();
    D.hold(project, null, {view, tell: e => { if (e) hear?.({phase: e.phase, ...(e.total && {done: e.routed, total: e.total})}); }});
  }
  function lay(steps) {
    let out;
    const left = D.edit(p => {
      out = steps.map(step => {
        const ops = placed(step.ops, p);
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
  const worded = ({reason, message}) => reason || message.replace(/ Generate a fresh proposal\.$/, "").replace(/ (is|are) locked\b[^]*$/, (_, verb) => " " + verb + " locked. Only the user can unlock " + (verb === "is" ? "it." : "them."));

  // ---------------------------------------------------------------- what a step stands on
  const COPPER = new Set(["track", "via", "arc"]);
  // What the operations touch (keys), what they use, their nets (of the copper, and of the pads of the parts), and the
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
      keys.add(id); uses.add(o.document);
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
    for (const id of named) mine.uses.add(id);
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
  const brief_ = (doc, i) => { const {at, from, to, ...rest} = facts(doc, i); return rest; };
  // The answer of an analysis, short enough to read: a longer list ends with how many more there are.
  function readable(answer) {
    const cut = (v, n) => Array.isArray(v) ? more(v, n).map(x => cut(x, n)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x, n)])) : v;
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
    if (!found.length) {
      const all = [...new Set(p.documents.flatMap(d => netOn(d, name => !!name, defs)).flatMap(f => [...f.items.map(netOf), ...f.pins.map(x => x.pin.net)]))], near = all.filter(n => up(n).includes(up(net)) || up(net).includes(up(n))).slice(0, 8);
      refuse("No net " + net + " is " + (document_id != null ? "on " + docs[0].name : "in the project") + "." + (near.length ? " There is " + near.join(", ") + "." : ""));
    }
    // Of a large net the parts with the most pins first: those that make the net, before what hangs on it.
    const pins = f => f.pins.sort((a, b) => b.all.length - a.all.length || up(a.part.ref).localeCompare(up(b.part.ref), "en", {numeric: true})).map(({part, pin, all}) => {
      const other = all.length < 4 && new Set(all.filter(x => x !== pin && x.net && x.net !== pin.net).map(x => x.net));
      return {part: part.ref, pin: pin.number, ...(pin.name && {name: pin.name}), ...(part.value && {value: part.value}), ...(other?.size === 1 && {other_net: [...other][0]})};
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
  // The query engine answers later. The page asks nothing else meanwhile, so the draft stands still.
  async function findObjects({query, document_id}, {op, args}) {
    let out = call(op, {...args, args: {limit: LISTED[0], ...args.args, ...(document_id != null && {documentId: document_id})}});
    while (out.pendingButter) { await null; out = call("butter_result", {id: out.pendingButter}); }
    const {result, error} = out, wrong = error || !result.complete && result.diagnostic?.message;
    if (wrong) refuse("query: " + wrong);
    // A layer, net or part that the design does not have finds nothing, and that must not read as an answer.
    const p = seen(), doc = document_id != null ? documentOf(p, document_id) : null;
    const unknown = WaffleQueryLint.lint(query, {project: p, doc, context: "read"}).issues.filter(i => i.code === "unknown-reference" || i.code === "case-mismatch").map(i => i.message);
    if (unknown.length && !result.count) refuse("query: " + unknown.join(" "));
    const docs = new Map(p.documents.map(d => [d.id, d])), shown = new Set(result.rows.map(row => row.id)), items = new Map(p.documents.flatMap(d => d.items.filter(i => shown.has(i.id)).map(i => [i.id, i])));
    // A quantity by its magnitude and unit, and a pad with the part it belongs to.
    const told = v => v?.unit != null && Number.isFinite(v.magnitude) ? round(v.magnitude) + (v.unit ? " " + v.unit : "") : v;
    const rows = result.rows.map(({documentId, id, kind, ownerId, padIndex, fields, ...row}) => {
      const d = docs.get(documentId), item = items.get(id), owner = ownerId && d?.items.find(i => i.id === ownerId);
      return {...(d && item ? brief_(d, item) : {id, document_id: d ? docOf(d) : documentId, kind, ...(owner && {part: nameOf(owner)})}), ...row, ...(fields && {fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, told(v)]))})};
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
  const NONE = {total: 0, items: []}, tally = rows => { const n = {}; for (const {type} of rows) n[type] = (n[type] || 0) + 1; return n; };
  /** The design rule check, with the open track ends that the editor shows beside it. open lists a few of each rule, by_type counts all of them. */
  function runDrc(a) {
    const r = call("drc", {limit: ROWS, ...(!a.rules && {antennae: true, ...(!a.offset && {max_per_rule: EACH})}), ...a}), p = seen(), told = ({total, items}) => ({total, items: named(p, items.slice(0, a.limit ?? ROWS))});
    const total = Object.values(r.by_check).reduce((n, k) => n + k, 0);
    return {document_id: docOf(p.documents.find(d => d.id === r.document_id)), passed: r.passed, open: {...told({total, items: r.items}), ...(total && {by_type: r.by_check})},
      introduced: told(r.introduced || NONE), resolved: told(r.resolved || NONE), ...(r.next_offset != null && {next_offset: r.next_offset}), ...pick(r, "comparison"),
      // What the check cannot judge, and whether that is as it was: then the comparison with the open design holds.
      ...(r.complete === false && {not_checked: more([...(r.diagnostics || []), ...(r.unassessed || [])].map(text), ROWS)}), ...((r.comparison || r.more_unassessed) && {compared: false})};
  }
  function runErc(a) {
    const sheet = a.document_id ?? null, classes = a.classes || ["Fatal", "Error", "Warning"];
    const rows = p => {
      const r = WaffleERC.run(p), found = r.messages.filter(m => m.check !== "summary" && (!sheet || m.documentId === sheet));
      return {passed: r.complete !== false && !found.some(m => m.class === "Fatal" || m.class === "Error"), complete: r.complete !== false,
        list: found.filter(m => classes.includes(m.class) && (!a.checks || a.checks.includes(m.check)))
        .map(m => ({type: m.check, severity: m.class, title: m.text, document_id: m.documentId ?? null, id: m.objectId, ...(m.point && {at: point(m.point)})}))};
    };
    const now = rows(seen()), was = rows(D.base());
    const added = (x, y) => minus(x, y, v => [v.type, v.title, v.document_id, v.id].join("\0"));
    // A few of each check, as run_drc has it.
    const few = rows => { const n = {}; return a.checks || a.limit ? rows : rows.filter(v => (n[v.type] = (n[v.type] || 0) + 1) <= EACH); };
    const told = rows => ({total: rows.length, items: named(seen(), few(rows).slice(0, a.limit ?? ROWS))});
    return {passed: now.passed, open: {...told(now.list), ...(now.list.length && {by_type: tally(now.list)})}, introduced: told(added(now.list, was.list)), resolved: told(added(was.list, now.list)),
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
    const {body, ...head} = call("render", {document_id: doc.id, format: "png", encoded: true, width: a.width || 1200, highlight: [...marked, ...(a.highlight || [])], ...(region && {region}), ...pick(a, "side", "hidden_layers", "airwires")});
    return {document_id: docOf(doc), ...pick(head, "kind", "width", "height", "region"), _mcpImage: {mimeType: "image/png", data: body}};
  }
  function getContext() {
    const p = seen();
    return {project: p.name, released: WaffleRevisionRecord.locked(p), documents: p.documents.map(d => ({id: d.id, kind: d.kind, name: d.name, parts: d.items.filter(i => i.kind === "part").length, objects: d.items.length})), steps: list.map(brief)};
  }
  // What the steps change of the open design, without making the draft: it also tells of steps that no longer fit.
  function compare(steps, base) {
    const ops = steps.flatMap(s => s.ops), docs = new Map(base.documents.map(d => [d.id, new Map(d.items.map(i => [i.id, i]))])), rows = new Map(), names = new Map(base.documents.map(d => [d.id, docOf(d)]));
    for (const o of ops) if (o.target === "item") {
      const id = o.op === "add" ? o.value.id : o.id, item = o.value || docs.get(o.document)?.get(id) || o.before, row = rows.get(id) || rows.set(id, {id, document_id: names.get(o.document) ?? o.document, change: o.op === "set" ? "changed" : o.op === "add" ? "added" : "removed", name: item?.kind ? nameOf(item) : id}).get(id);
      if (o.op === "set") (row.fields ||= []).push({field: o.path.join("."), before: o.before ?? null, after: o.after ?? null});
      else if (o.op === "remove") { if (row.change === "added") rows.delete(id); else Object.assign(row, {change: "removed", fields: undefined}); }
    }
    return {steps: steps.map(s => ({...brief(s), needs: s.needs})), summary: P.summarize(ops), objects: page([...rows.values()], {limit: 200})};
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
  // Parts go through the MCP server's command. Tracks, vias, pours and texts (object_id) through the Properties panel's writer.
  function setValues({changes, document_id}) {
    const p = seen(), rows = [], others = [], names = [], ids = [];
    for (const {object_id, ...row} of changes) {
      const key = object_id ?? row.component_id ?? row.designator;
      const wrong = object_id == null && ["net", "width", "diameter", "drill", "size", "text", "name"].find(k => k in row);
      if (wrong) refuse("A part has no " + wrong + ". Name another object with object_id.");
      if (key == null) { rows.push(row); continue; }   // where
      const on = document_id != null ? [documentOf(p, document_id)] : p.documents.filter(d => holds(d, key) || d.items.some(i => i.id === key));
      if (!on.length) refuse("Nothing in the project is called " + key + ".");
      if (on.length > 1) refuse(key + " is on " + on.map(d => d.name).join(" and on ") + ". Say which one with document_id.");
      const [doc] = on, item = doc.items.find(i => i.id === key) || A.findPart(doc, key);
      if (object_id == null) { const {component_id, designator, ...fields} = row; rows.push({component_id: item.id, ...fields}); continue; }
      if (item.kind === "part") refuse("Name the part " + item.ref + " with component_id or designator.");
      const takes = OF_OBJECT[item.kind] || refuse("The values of " + nameOf(item) + " cannot be changed here."), other = Object.keys(row).find(k => !takes.includes(k));
      if (other) refuse("A " + WaffleDraftTitles.kind(item.kind) + " has no " + other + ". It has " + takes.join(", ") + ".");
      if (row.layer) row.layer = WaffleLayers.key(row.layer) ?? refuse("No layer is called " + row.layer + ".");
      names.push(nameOf(item)); ids.push(item.id); others.push({doc: doc.id, id: item.id, fields: row});
    }
    const notes = [];
    if (rows.length) {
      const {updated, warnings} = command("set_values", {changes: rows, ...(document_id != null && {document_id})}), were = new Map(p.documents.flatMap(d => d.items.map(i => [i.id, i])));
      for (const {id} of updated) { names.push(were.get(id).ref); ids.push(id); }
      notes.push(...(warnings || []));
    }
    if (others.length) edit(q => {
      const defs = defsOf(q);
      for (const o of others) for (const [key, value] of Object.entries(o.fields)) {
        const r = WafflePCBEdit.applyField(q.documents.find(d => d.id === o.doc), q, [o.id], key, value, defs);
        if (r.skipped.length) refuse(worded(r.skipped[0]));
        notes.push(...r.notes);
      }
    });
    const [{value}] = changes, same = changes.every(row => row.value === value && !Object.keys(row).some(k => !["component_id", "designator", "where", "value"].includes(k)));
    return {parts: names, ids, notes, ...(same && {value})};
  }
  function deleteObjects(a) {
    const was = seen(), {removed} = call("delete_items", a);
    const ids = removed.map(r => r.id), gone = new Set(ids);
    return {parts: was.documents.flatMap(d => d.items.filter(i => gone.has(i.id)).map(nameOf)), ids};
  }
  const endsOf = (p, a) => [a.from, a.to].filter(e => e.component != null).map(e => partOf(p, e.component, a.document_id).part.id);
  function routeConnection(a) {
    const p = seen(), ids = endsOf(p, {...a, document_id: a.document_id ?? A.boardSelection(p, {}).board?.id}), r = call("route", a);
    return {nets: [r.net], ids, notes: [count(r.tracks, "track") + " and " + count(r.vias, "via") + ", " + r.length + " mm."]};
  }
  function autorouteNets(a) {
    const r = call("autoroute", a);
    const lost = r.failures.map(f => f.net + ", " + f.from + " to " + f.to + ": " + f.reason + ".");
    if (!r.tracks && !r.vias && !r.modified) refuse(r.connections ? "No connection could be routed. " + lost.join(" ") : "These nets have no open connection.");
    const p = seen();
    return {nets: a.nets || [], parts: (a.components || []).map(key => partOf(p, key, r.document_id).part.ref), ids: [], notes: [r.routed + " of " + count(r.connections, "connection") + " routed.", ...lost, ...r.notes]};
  }
  function placePart(a) {
    const r = call("place_part_v2", a), {ref, label} = r.untrusted_design_text;
    return {parts: [label || ref], ids: [], notes: r.untrusted_design_text.warnings};
  }
  function connectPins(a) {
    const p = seen(), ids = a.pins.flatMap(x => p.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part" && up(i.ref) === up(x.designator)).map(i => i.id)));
    const {untrusted_design_text: t} = call("connect", a);
    return {nets: [t.net], ids, notes: [...(t.warnings || []), ...(t.conflicts || []).map(c => c.designator + " pin " + c.pin + (c.net ? " is on " + c.net : " is on no net") + ", not on " + t.net + ".")]};
  }
  function updateBoard(a) {
    const r = call("update_pcb", a), t = r.untrusted_design_text;
    if (r.error) refuse(r.error);
    if (a.dry_run) return {found: r};
    if (t.component_review?.pending) refuse("The update needs decisions about replaced parts. Ask for them with dry_run, and answer them with match_decisions.");
    if (!r.applied) refuse(t.issues.length ? "Nothing was updated. " + t.issues.map(text).join(" ") : "The board and the schematic already agree.");
    return {action: a.direction || "pcb", ids: [], notes: [...(r.failed ? [r.failed + " of " + count(r.changes, "change") + " could not be made."] : []), ...t.issues.map(text)]};
  }
  function pourCopper({document_id, polygon_ids, action, settings, points}) {
    if (action !== "add") {
      const changes = settings && Object.keys(settings).length;
      if (!polygon_ids) refuse("Name the pours with polygon_ids, or make a new one with action add.");
      if (!changes && !action) refuse("Say what to change of the pours, with settings or action. Their copper is filled again without a step.");
      const board = documentOf(seen(), document_id, d => polygon_ids.some(id => d.items.some(i => i.id === id)), "No pour has the ID " + polygon_ids[0] + ".");
      call("pour", {document_id: board.id, polygon_ids, settings, action: action || "list"});
      return {action: changes ? "change" : action, parts: board.items.filter(i => polygon_ids.includes(i.id)).map(nameOf), ids: polygon_ids};
    }
    const board = documentOf(seen(), document_id, d => d.kind === "pcb", "The project has no board."), {net, layer = "Top", ...rest} = settings || {};
    if (board.kind !== "pcb") refuse(board.name + " is not a board.");
    if (polygon_ids) refuse("A new pour has no ID yet. Leave polygon_ids out.");
    const known = new Set(board.items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]));
    if (!net || !known.has(net)) refuse(net ? "The board has no net " + net + "." : "Name the net of the pour in settings.");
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
    const rest = board ? docs.filter(d => d !== board).map(d => d.name) : [];
    if (rest.length) followed.push("The problems are those of " + board.name + ". Not checked: " + rest.join(", ") + ".");
    if (board && refilled.has(board.id)) followed.push("The pours that came with the imported board are filled again for the first time. Some problems come or go with that, and not with this step.");
    if (r?.compared === false) followed.push("Not everything could be checked. " + (board ? "run_drc" : "run_erc") + " says what.");
    return r && {introduced: r.introduced.total, resolved: r.resolved.total, open: r.open.total, ...(r.introduced.total && {new: r.introduced.items.slice(0, 3).map(v => v.title)})};
  }
  function change(tool, args, serial) {
    const base = D.base(), was = D.design();
    try {
      const did = CHANGES[tool](args);
      if (did.found) return {untrusted_design_text: true, ...did.found};
      const now = D.design(), ops = made(was, now), total = list.reduce((n, s) => n + s.ops.length, ops.length);
      if (!ops.length) refuse("This changes nothing in the design.");
      // No argument, setting or parameter of any tool may decide a lock.
      if (ops.some(o => o.target === "item" && o.op === "set" && /^(designatorL|l)ocked$/.test(o.path[0]))) refuse("Only the user can lock and unlock.");
      try { A.validate(now, {normalize: false}); }   // a step that would not fit is no step
      catch (error) { if (plain(error)) error.message = "The design would not be valid after this. " + error.message; throw error; }
      if (total > MAX_OPS) refuse("A draft holds at most " + MAX_OPS + " changes, and this would make " + total + ". Hand over what is ready first, or change less at once.");
      const step = {id: "s" + (serial + 1), title: WaffleDraftTitles.title(tool, {action: did.action, parts: did.parts, nets: did.nets, value: did.value, count: did.ids.length || ops.length}), tool, needs: needs(tool, ops, did.ids, list, now), ops};
      const said = brief(step), found = problems(new Set(P.footprint({version: 2, ops}).documents)), notes = [...(did.notes || []), ...new Set(followed)].filter(Boolean).map(text).slice(0, 20);
      if (!found) notes.push("The document is large. Check it with run_drc or run_erc.");
      list = [...list, step];
      return {step: said, ...(notes.length && {notes}), ...(found && {problems: found})};
    } catch (error) { D.hold(base, was === base ? null : was); throw error; }
  }

  // The problems of design p that the app lists (WaffleChecks): of the project, its sheets and these boards, waived ones left out.
  function listed(p, boards, hints) {
    const docs = p.documents.filter(d => d.kind === "schematic" || boards.has(d.id));
    const r = WaffleFindings.run(p, {domains: ["schematic", "layout"], documents: docs, whole: true, hints}, {drcOf: (doc, options) => D.drcOf(doc, {...options, antennae: true}, p)});
    return {open: WaffleWaivers.match(p, WaffleFindings.merge(r.list)).active, gaps: r.diagnostics.map(text)};
  }
  // What some operations bring to the open design, by every check of the app. A board that they do not touch stays as it is.
  function checkChanges(base, ops, hints) {
    begin(base); lay([{ops}]);
    const p = D.reading(seen()), touched = new Set(P.footprint({version: 2, ops}).documents), boards = new Set(p.documents.filter(d => d.kind === "pcb" && touched.has(d.id)).map(d => d.id));
    for (const id of boards) call("drc", {document_id: id, antennae: true, limit: 1});   // (it asks for the 3D models that the rules want)
    const now = listed(p, boards, hints), was = listed(D.reading(base), boards, hints), added = minus(now.open, was.open, v => v.key);
    const items = new Map([base, p].flatMap(q => q.documents.flatMap(d => d.items.map(i => [i.id, i])))), on = v => x => (x.doc ?? v.doc) === v.doc;
    return {introduced: {total: added.length, items: added.slice(0, ALL).map(v => ({type: v.check, title: v.text, document_id: v.doc, at: v.at.find(on(v))?.point ?? null,
        objects: v.objects.filter(on(v)).map(({id}) => ({id, ...(items.has(id) && {name: nameOf(items.get(id))})}))}))},
      resolved: minus(was.open, now.open, v => v.key).length,
      // What was not checked before either is no news. The connections between the boards of a product are checked in its own view.
      complete: !minus(now.gaps, was.gaps, text => text).length && !WaffleChecks.hasAssemblyRows(p)};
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
      if (tool === "compare_draft") return {answer: {...compare(list, project()), untrusted_design_text: true}};
      if (tool === "undo_step") {
        const {first, gone, left} = undo(list, args), out = answer({step: brief(first), undone: gone.map(({id, title}) => ({id, title}))});
        // The step is gone in any case. Another one can keep the rest from fitting, and is the next to take back.
        out.steps = list = left; held = null;
        try { out.steps = list = settle(project(), left); held = next; } catch (error) { if (!plain(error)) throw error; out.answer.notes = [error.reason]; }
        return out;
      }
      const changes = Object.hasOwn(CHANGES, tool), read = Object.hasOwn(READS, tool) ? READS[tool] : engine && (() => readable(call(engine.op, engine.args)));
      if (!changes && !read) refuse("The draft has no tool " + tool + ".");
      if (fresh) { list = settle(project(), list); held = stamp; }
      if (args.document_id != null) {   // by ID or by name, and by ID from here on
        const on = {document_id: documentOf(seen(), args.document_id).id};
        args = {...args, ...on};
        if (engine?.args.document_id != null) engine = {...engine, args: {...engine.args, ...on}};
      }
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
