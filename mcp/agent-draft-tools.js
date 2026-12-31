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
  const LISTED = [40, 15, 5], Problems = globalThis.WaffleAgentProblems, {LONG} = Problems, ALL = 1e9;   // rows of the lists of an answer: the first number that keeps it under so many characters
  const refuse = message => { throw Object.assign(Error(message), {refused: true}); };
  const defsOf = p => new Map(p.library.map(d => [d.id, d])), up = s => String(s ?? "").trim().toUpperCase();
  const round = v => Math.round(v * 1e4) / 1e4 + 0, point = at => at ? [round(at[0]), round(at[1])] : null;
  const pick = (o, ...keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  const more = (rows, n) => rows.length > n ? [...rows.slice(0, n), {more: rows.length - n}] : rows;
  const page = (rows, a = {}) => ({total: rows.length, items: rows.slice(0, Math.max(1, Math.min(500, a.limit ?? ROWS)))});
  let held = null, list = [], shaped = false, hear = null, hinted = true, followed = [];   // followed: what followed the edits of this call (WaffleCommit)
  let refilled = new Map();   // the pours of imported boards that the draft had to fill again, as Apply will: by document

  // One operation of the dispatcher: {...its answer, body}. What it asks its host for is no answer.
  function call(op, args, body) {
    const text = H(JSON.stringify({op, args}), body), at = text.indexOf("\n"), out = JSON.parse(at < 0 ? text : text.slice(0, at));
    if (out.read_only_revision) released();
    if (out.modelsWanted) { learn(out.modelsWanted); return call(op, args, body); }
    if (out.followModules || out.assemblyWanted) throw TypeError("The draft cannot run " + op + ": " + text.slice(0, 200));
    followed.push(...(out.followNotes || []), ...(out.settlementModules ? ["Calculated number fields are worked out when the change is applied."] : []));
    return at < 0 ? out : {...out, body: text.slice(at + 1)};
  }
  /** The 3D models that a check wants: the page sends them, and one that it did not could not be read, which the check says. */
  function learn(files) {
    if (!shaped) throw Object.assign(Error("The check needs the 3D models."), {shapes: true});
    for (const file of files) call("model_shape", file);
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
    const PP = WafflePolygonPour, poured = d => d.kind === "pcb" && d.items.some(WaffleCopper.isPour);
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
    const defs = defsOf(project), there = new Set(doc.items.filter(WaffleCopper.isPour).map(i => i.id));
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
  const mayNot = (step, p) => { const locked = WaffleAgentSteps.lockedIn(step, p); if (locked) throw Error(locked.text); };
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
  const worded = ({reason, message}) => (reason || message).replace(/ Generate a fresh proposal\.$/, "").replace(/ (is|are) locked\b(?!\.$)[^]*$/,
    (_, verb) => " " + verb + " locked. Only the user can unlock " + (verb === "is" ? "it." : "them."));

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
  /** A part of a repeated sheet by its designator in one channel, as a tab of that sheet and the board have it: [{doc, part, inst}]. part has that designator. */
  function inChannel(p, key, docs = p.documents) {
    const channels = WaffleHierarchy.projectChannels(p);
    return docs.filter(d => channels.byDoc.has(d.id) && !holds(d, key)).flatMap(doc => doc.items.filter(i => i.kind === "part").flatMap(i => {
      const inst = WaffleHierarchy.channelInstance(channels, doc, i, key);
      return inst ? {doc, part: {...i, ref: WaffleHierarchy.refIn(inst, i)}, inst} : [];
    }));
  }
  /** Refuses to change a part or net of a sheet by its name in one channel: the sheet has one for all of them. on: the documents that have a part of that name as well. */
  function ofAll({doc, part}, on = [], name = part.ref, ref = doc.items.find(i => i.id === part.id).ref) {
    refuse(name + " is " + (on.length ? "on " + on.map(called_).join(" and on ") + ", and it is " : "") + ref + " on the sheet " + doc.name + ", which all its channels share. To change all of them, ask the user, then name " + ref + "."
      + (on.length ? " To change only " + on.map(d => d.name).join(" or ") + ", give its document_id." : ""));
  }
  function notOfAll(p, key, docs) {
    const [shared] = docs.some(d => holds(d, key)) ? [] : inChannel(p, key, docs);
    if (shared) ofAll(shared);
  }
  /** A part to change. */
  function partOf(p, key, id) {
    if (key == null || key === "") refuse("Name the part by its designator or ID.");
    notOfAll(p, key, id != null ? [documentOf(p, id)] : p.documents);
    const doc = documentOf(p, id, d => holds(d, key), "No part " + key + " is in the project.");
    return {doc, part: A.findPart(doc, key)};
  }
  const netOf = i => (i.net || A.netTagName?.(i) || "");
  const nameOf = WaffleDraftTitles.object, seen = () => D.design(), docOf = d => WaffleDraftTitles.document(seen(), d);
  // The corners of a track between its ends, and the way it bends there: what a picture was needed for.
  const CORNERS = 20, course = i => i.points.length < 3 || i.kind !== "track" && i.kind !== "wire" ? null : i.points.length <= CORNERS ? {points: i.points.map(point)} : {corners: i.points.length - 2};
  const facts = (doc, i) => ({id: i.id, document_id: docOf(doc), kind: i.kind, name: nameOf(i), ...(netOf(i) && {net: netOf(i)}),
    ...(i.layer ? {layer: i.layer} : i.kind === "part" && doc.kind === "pcb" && {layer: "Top"}), ...(i.value && {value: i.value}),
    ...(Number.isFinite(i.x) ? {at: point([i.x, i.y])} : i.points?.length && {from: point(i.points[0]), to: point(i.points.at(-1)), ...course(i)}), ...(i.width && {width: i.width}), ...(i.locked && {locked: true})});
  // The answer of an analysis, short enough to read: a longer list ends with how many more there are, and a document goes by its name.
  // What tells how the solver ran, and what was asked, says nothing of the design. Nor does a via or series part without current.
  const ASIDE = new Set(["stats", "setup", "ms", "phases", "iterations", "nodes", "balance", "document_ids", "spice"]);
  const idle = x => x?.current === 0 && x.status === "ok";
  const bare = v => Array.isArray(v) ? v.filter(x => !idle(x)).map(bare) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !ASIDE.has(k)).map(([k, x]) => [k, bare(x)])) : v;
  function readable(answer) {
    const docs = new Map(seen().documents.map(d => [d.id, docOf(d)])), shown = (k, x) => (k === "document_id" || k === "board") && docs.get(x) || x;
    const cut = (v, n) => Array.isArray(v) ? more(v, n).map(x => cut(x, n)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(shown(k, x), n)])) : v;
    let out;
    for (const n of LISTED) { out = cut(answer, n); if (JSON.stringify(out).length < LONG) break; }
    return out;
  }

  // ---------------------------------------------------------------- reads
  /** The pins of a part with their nets: [{at, size, number, name?, net}]. graph: of a sheet. all: with the vias that its footprint has, as the library part lists them. */
  function pinsOf(doc, part, defs, graph, all) {
    const own = A.pins(part, defs.get(part.def), doc.kind);
    return own.filter(x => all || !WaffleResolvedLand.partVia(x, own))
      .map(x => ({at: point(x.at), ...(doc.kind === "pcb" && {size: [round(x.w || x.diameter || 0), round(x.h || x.diameter || 0)]}), number: String(x.number),
      ...(x.name && x.name !== String(x.number) && {name: x.name}), net: (graph ? graph.byPin.get(part.id + "/" + x.number) : WaffleResolvedLand.padNet(x, part)) || null}));
  }
  const pickFull = ({mpn, parameters}, description) => ({...(description && {description}), ...(mpn && {mpn}), ...(Object.keys(parameters).length && {parameters})});
  /** What a part is ordered by and its parameters, its own before those of its library part. A part of an imported board can have them on its sheet alone. */
  function data(p, part, defs) {
    const of = i => { const all = Object.entries(A.partParameters.parameters(i, defs.get(i.def))).filter(([, v]) => v != null && v !== ""); return {mpn: numbersOf(i, defs.get(i.def)), parameters: Object.fromEntries(all)}; };
    const own = of(part), sheet = part.link && p.documents.flatMap(d => d.kind === "schematic" ? d.items : []).find(i => i.kind === "part" && i.link === part.link);
    return sheet ? {mpn: own.mpn || of(sheet).mpn, parameters: {...of(sheet).parameters, ...own.parameters}} : own;
  }
  const numbersOf = (...of) => of.map(x => x && WaffleAuthorV2.partNumbers(x).map(n => n.value).join(", ")).find(Boolean) || "";
  const graphOf = (doc, defs) => doc.kind === "schematic" ? A.connectivity(doc, defs) : null;
  const placed = (p, defs) => WaffleHierarchy.compileCached(p, {defs}).byInstance;   // the nets of each place of a sheet in the design
  function inspectPart({component_id, document_id}) {
    const p = seen(), docs = document_id != null ? [documentOf(p, document_id)] : p.documents, defs = defsOf(p), other = [...otherwise(p)];
    const found = [...docs.flatMap(d => called(d, component_id).map(part => ({doc: d, part}))), ...inChannel(p, component_id, docs)];   // each gate of a part that a sheet draws in pieces
    if (!found.length) partOf(p, component_id, document_id);
    return {places: found.map(({doc: d, part, inst}) => {
      const def = defs.get(part.def), rows = pinsOf(d, part, defs, inst ? placed(p, defs).get(inst.id) : graphOf(d, defs));
      const usual = [...Map.groupBy(rows, x => String(x.size)).values()].sort((a, b) => b.length - a.length)[0]?.[0].size;   // what most of its pads measure
      const fits = other.flatMap(([variant, rows]) => rows.filter(r => r.key === A.partParameters.keyOf(part)).map(({key, part: _, ...r}) => ({variant, ...r})));
      return {...facts(d, part), document_kind: d.kind, ...(fits.length && {variants: fits}), ...(part.gate != null && d.kind === "schematic" && {gate: part.gate}), angle: part.angle || 0,
        ...(d.kind === "pcb" && {side: part.layer || "Top"}),
        library_part: def?.name || part.def, footprint: A.placedFootprint(defs, part, d)?.name || null, ...(d.kind === "schematic" && pickFull(data(p, part, defs), def?.description)),
          ...(d.kind === "pcb" && rows.length && {pad_size: usual}),
        pins: rows.map(({at, size, ...pin}) => ({...pin, ...(size && {at}), ...(size && String(size) !== String(usual) && {size})}))};
    })};
  }
  // A net by its name on one document: {name, items, rows, pins: [{part, pin, all}]}. at: one place of a sheet, with the names there; on it, `own` are the names that the sheet itself has for it.
  function netOn(doc, same, defs, at) {
    const graph = at || graphOf(doc, defs), sheet = at && graphOf(doc, defs), nameOn = (i, nets = at) => nets ? A.itemNet(doc, i, () => nets) : netOf(i), items = doc.items.filter(i => same(nameOn(i)));
    const rows = new Map(doc.items.filter(i => i.kind === "part").map(i => [at ? {...i, ref: WaffleHierarchy.refIn(at.instance, i)} : i, pinsOf(doc, i, defs, graph)]));
    const pins = [...rows].flatMap(([part, all]) => all.filter(x => same(x.net)).map(pin => ({part, pin, all})));
    const own = at && [...new Set([...pins.map(x => sheet.byPin.get(x.part.id + "/" + x.pin.number)), ...items.map(i => nameOn(i, sheet))])].filter(Boolean);
    return {name: pins[0]?.pin.net || items[0] && nameOn(items[0]), doc, items, rows, pins, at, own};
  }
  /** A net on each of these documents: by its name on them, else on a sheet by its name in the whole design, in each channel of the sheet. */
  function netIn(p, docs, same, defs) {
    const has = f => f.pins.length || f.items.length;
    return docs.flatMap(d => {
      const own = netOn(d, same, defs);
      return has(own) ? own : d.kind !== "schematic" ? [] : [...placed(p, defs).values()].filter(at => at.instance.doc.id === d.id && [at.byPin, at.byWire, at.byTag].some(names => [...names.values()].some(same))).map(at => netOn(d, same, defs, at)).filter(has);
    });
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
    const p = seen(), defs = defsOf(p), docs = document_id != null ? [documentOf(p, document_id)] : p.documents, on = same => netIn(p, docs, same, defs);
    let found = on(name => name === net);
    if (!found.length) found = on(name => up(name) === up(net));
    if (!found.length) {
      const nets = docs.flatMap(d => netOn(d, name => !!name, defs)).flatMap(f => [...f.items.map(netOf), ...f.pins.map(x => x.pin.net)]);
      refuse("No net " + net + " is " + (document_id != null ? "on " + docs[0].name : "in the project") + "." + near(nets, net));
    }
    // Of a large net the parts with the most pins first: those that make the net, before what hangs on it.
    // The pins of one part are one row.
    const pins = f => [...Map.groupBy(f.pins, x => x.part)].map(([part, rows]) => ({part, all: rows[0].all, pins: rows.map(x => x.pin)}))
      .sort((a, b) => b.all.length - a.all.length || up(a.part.ref).localeCompare(up(b.part.ref), "en", {numeric: true})).map(({part, pins, all}) => {
      const other = all.length < 4 && new Set(all.filter(x => x.net && x.net !== pins[0].net).map(x => x.net)), names = [...new Set(pins.map(x => x.name).filter(Boolean))];
      return {part: part.ref, ...(pins.length > 1 ? {pins: pins.map(x => x.number)} : {pin: pins[0].number}), ...(names.length && {name: names.join(", ")}),
        ...(part.value && {value: part.value}), ...(other?.size === 1 && {other_net: [...other][0]})};
    });
    const places = found.map(f => {
      const {doc: d, items} = f, filled = d.kind === "pcb" && WaffleCopper.evaluated(d), of = kind => items.filter(i => i.kind === kind), tracks = of("track"), each = (rows, k) => [...new Set(rows.map(i => i[k]).filter(Boolean))];
      const open = d.kind === "pcb" ? WaffleConnectivity.inspect(d, defs, undefined, {project: p}).airwires.filter(w => up(w.net) === up(net)) : [];
      return {document_id: docOf(d), document_kind: d.kind, ...(f.own?.length && {name_on_sheet: f.own.join(", ")}), pins: {total: f.pins.length, items: more(pins(f), 40)},
        ...(d.kind === "pcb" && {tracks: {total: tracks.length,
          ...(tracks.length && {length: round(tracks.reduce((n, t) => n + A.pathLength(t), 0)), widths: each(tracks, "width").map(round).sort((a, b) => a - b),
          layers: each(tracks, "layer")})},
          vias: of("via").length, pours: of("polygon").filter(i => !i.cutout).map(i => ({id: i.id, layer: i.layer, ...(!WaffleCopper.isPour(i) ? {shelved: true} : !filled.has(i.id) && {filled: false})})),
          open_connections: more(open.map(w => ({from: w.fromLabel, to: w.toLabel, from_at: point(w.from), to_at: point(w.to)})), 20)})};
    });
    const names = elsewhere(p, found, defs);
    return {net: found[0].name, places, ...(names.length && {named_elsewhere: names})};
  }
  // A quantity comes in its base unit: 2.7e-10 F is told as 270 pF.
  const STEPS = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];
  function quantity(v, unit) {
    if (!/^(F|H|Ω|V|A|W|Hz|s)$/.test(unit)) return round(v) + (unit ? " " + unit : "");
    const [k, prefix] = v ? STEPS.find(([k]) => Math.abs(v) >= k * .9999999) || STEPS.at(-1) : [1, ""];
    return Number((v / k).toPrecision(6)) + " " + prefix + unit;
  }
  // What a row of the answer has already, by the names it is asked for.
  const IN_ROW = /^(start|end|from|to|at|points|corners|id)$/;
  // The query engine answers later. The page asks nothing else meanwhile, so the draft stands still.
  async function findObjects({query, document_id, region}, {op, args}) {
    const p = seen(), doc = document_id != null ? documentOf(p, document_id) : region ? p.documents.find(d => d.kind === "pcb") || p.documents[0] : null, {region: _, ...given} = args.args || {}, notes = [];
    const key = f => /^(mpn|part[_ ]?number)$/i.test(f) ? "mpn" : /^param(eter)?s$/i.test(f) ? "parameters" : null, own = (given.fields || []).filter(key);
    let fields = given.fields?.filter(f => !key(f) && !IN_ROW.test(f));
    // A region is a condition like others: a part, pad or via lies there by its centre, a track by any piece of it.
    const [x0, y0, x1, y1] = region || [], within = region && `x >= ${Math.min(x0, x1)} mm and x <= ${Math.max(x0, x1)} mm and y >= ${Math.min(y0, y1)} mm and y <= ${Math.max(y0, y1)} mm`,
      source = within ? `(${query}) and ${within}` : query;
    const ask = async more => {
      let out = call(op, {...args, args: {limit: LISTED[0], ...given, source, ...(fields && {fields}), ...(doc && {documentId: doc.id}), ...more}});
      while (out.pendingButter) { await null; out = call("butter_result", {id: out.pendingButter}); }
      return out;
    };
    let {result, error} = await ask();
    if (result?.diagnostic?.unknown) {   // a field that nothing has: the others are answered, and the known ones named
      const {unknown, known} = result.diagnostic;
      notes.push(`No field ${unknown.join(", ")} here. Known: ${known.join(", ")}, parameters, mpn, points, and the name of any parameter.`);
      fields = fields.filter(f => !unknown.includes(f));
      ({result, error} = await ask());
    }
    const unmeasured = !error && !result.complete && result.diagnostic?.code === "measurement" && result.rows;
    const wrong = error || !result.complete && !unmeasured && result.diagnostic?.message;
    if (wrong) refuse("query: " + wrong);
    if (unmeasured) notes.push("Objects without a shape that can be measured, such as a text or a pad without copper, are not in this answer."
      + (result.rows.length < result.lowerBound ? " Only the first " + result.rows.length + " are listed: narrow the query for the others." : ""));
    const total = unmeasured ? result.lowerBound : result.count;
    // A layer, net or part that the design does not have finds nothing, and that must not read as an answer.
    const unknown = WaffleQueryLint.lint(query, {project: p, doc, context: "read"}).issues.filter(i => ["unknown-reference", "case-mismatch", "part-net"].includes(i.code)).map(i => i.message);
    if (unknown.length && !total) refuse("query: " + unknown.join(" "));
    if (!total) {
      await testable(query, doc, ask);
      if (/=\s*"[^"]*[*?]/.test(query)) notes.push("= takes * and ? as they are written. like finds a pattern: designator like \"C*\".");
    }
    const docs = new Map(p.documents.map(d => [d.id, d]));
    // A quantity by its magnitude and unit, and a pad with the part it belongs to.
    const told = v => v?.unit != null && Number.isFinite(v.magnitude) ? quantity(v.magnitude, v.unit) : v, defs = defsOf(p), pads = new Map();
    const padOf = (d, owner, pin, index) => { const of = pads.get(owner) || pads.set(owner, pinsOf(d, owner, defs, graphOf(d, defs), true)).get(owner); return of[index] ?? of.find(x => x.number === String(pin)); };
    const rowsOf = found => {
      const shown = new Set(found.map(row => row.id)), items = new Map(p.documents.flatMap(d => d.items.filter(i => shown.has(i.id)).map(i => [i.id, i])));
      const rows = found.map(({documentId, id, kind, ownerId, padIndex, padId, fields: read, ...row}) => {
        const d = docs.get(documentId), item = items.get(id), owner = ownerId && d?.items.find(i => i.id === ownerId), pad = owner && padOf(d, owner, row.pin, padIndex);
        const values = {...Object.fromEntries(Object.entries(read || {}).map(([k, v]) => [k, told(v)])), ...Object.fromEntries((item || owner)?.kind === "part" ? own.map(f => [f, data(p, item || owner, defs)[key(f)] || null]) : [])};
        const where = d && item ? facts(d, item) : owner ? {document_id: docOf(d), kind, part: nameOf(owner), pin: row.pin || null, ...(pad?.net && {net: pad.net}),
          ...(pad && {at: pad.at}), ...(pad?.size && {size: pad.size})} : {id, document_id: d ? docOf(d) : documentId, kind, ...row};
        if (!given.fields) return where;
        // With fields named, a row is what it is called and these.
        const names = ["id", "document_id", ...(where.name ? ["name"] : ["part", "pin"]), ...(given.fields.some(f => IN_ROW.test(f)) ? ["at", "from", "to", "points", "corners"] : [])];
        return {...Object.fromEntries(names.filter(k => where[k] != null).map(k => [k, where[k]])), fields: values};
      });
      // What a part has under one number, such as the drain of a transistor in pieces, is one row: the largest, and how many there are.
      const area = row => row.size ? row.size[0] * row.size[1] : 0;
      return [...Map.groupBy(rows, (row, i) => row.part && !row.fields ? [row.document_id, row.part, row.kind, row.pin, row.net].join("/") : i).values()]
        .map(same => same.length > 1 ? {...same.reduce((a, b) => area(b) > area(a) ? b : a), pads: same.length} : same[0]);
    };
    let list = rowsOf(result.rows);
    const size = JSON.stringify(list).length;
    if (size > LONG && result.rows.length > 1) {   // so many as there is room for; the cursor goes on from there
      const few = await ask({limit: Math.max(1, Math.floor(result.rows.length * LONG / size))});
      if (few.result?.rows) { result = few.result; list = rowsOf(result.rows); }
    }
    const hints = result.summaries?.flatMap(x => [...x.hints, ...(x.suggestions || [])]) || [];
    return {total, rows: list, ...(result.cursor && {cursor: result.cursor}), ...(hints.length && {hints}), ...([...unknown, ...notes].length && {notes: [...unknown, ...notes]})};
  }
  /** Nothing was found. Refuses where that says nothing: where no object of the kind has a value for a field that the query tests. */
  async function testable(query, doc, ask) {
    const kind = WaffleDesignQuery.parse(query).kind, of = doc || seen().documents.find(d => d.kind === "pcb") || seen().documents[0];
    const tested = [...new Set((WaffleDesignQuery.compile(query, {project: seen(), doc: of}).plan?.comparisons || []).map(c => c.sourceKey))].filter(f => f !== "kind");
    if (!tested.length) return;
    const bare = v => v == null || v === "";
    let blank = tested, cursor;
    for (let page = 0; blank.length && page < 20; page++) {
      const {result} = await ask({source: kind, fields: [...new Set([...tested, "x1"])], limit: 200, ...(cursor && {cursor})});
      if (!result?.rows?.length) return;
      // x and y of a track test where it runs, between x1, y1 and x2, y2.
      blank = blank.filter(f => result.rows.every(({fields: v = {}}) => bare(v[f]) && !(/^[xy]$/i.test(f) && !bare(v.x1))));
      if (!(cursor = result.cursor)) break;
    }
    if (blank.length && !cursor) refuse("query: No " + kind + " has a value for " + blank.join(", ") + (doc ? " on " + doc.name : "") + ", so this finds nothing.");
  }
  // The rows of x that y does not have, each counted as often as it is there.
  function minus(x, y, key) {
    const left = new Map();
    for (const v of y) left.set(key(v), (left.get(key(v)) || 0) + 1);
    return x.filter(v => { const n = left.get(key(v)) || 0; if (n) left.set(key(v), n - 1); return !n; });
  }
  // ---------------------------------------------------------------- the problems, as the app lists and counts them
  const listings = new WeakMap();   // of the open design, by its boards
  /** The problems of design p that the app lists (WaffleChecks): of the project, its sheets and these boards, waived ones left out. all: with the checks that an imported board leaves out. */
  function listed(p, boards, all = false) {
    const key = [...boards].sort().join() + "|" + all + "|" + hinted, known = p === D.reading(D.base()) ? listings.get(p) || listings.set(p, new Map()).get(p) : null;
    if (known?.has(key)) return known.get(key);
    const docs = p.documents.filter(d => d.kind === "schematic" || boards.has(d.id)), rules = new Map(docs.filter(d => d.kind === "pcb").map(d => [d, boardCheck(d, {antennae: true, ...(all && {checkMode: "all"})}, p)]));
    const r = WaffleFindings.run(p, {domains: ["schematic", "layout"], documents: docs, whole: true, hints: hinted}, {drcOf: doc => rules.get(doc)});
    const out = {open: WaffleWaivers.match(p, WaffleFindings.merge(r.list)).active, gaps: r.diagnostics.map(text)};
    if (known) known.set(key, out);
    return out;
  }
  function boardCheck(doc, options, p) {
    try { return D.drcOf(doc, options, p); }
    catch (error) { if (!error.files) throw error; learn(error.files); return D.drcOf(doc, options, p); }
  }
  /** The problems of the draft, those of the open design before it, and by their difference what the draft brought and solved. */
  function weighed(boards, all) {
    const now = listed(D.reading(seen()), boards, all), was = listed(D.reading(D.base()), boards, all);
    // Several findings can be told by one cause (WaffleECOFindings): one more of them, or one less, is no change of it.
    const cause = v => v.raw?.same, other = (x, y) => { const there = new Set(y.map(cause)); return minus(x, y, v => v.key).filter(v => !cause(v) || !there.has(cause(v))); };
    return {now, brought: other(now.open, was.open), solved: other(was.open, now.open), compared: !minus(now.gaps, was.gaps, text => text).length};
  }
  /** What run_drc and run_erc answer of them. on: a test of a finding. */
  function judged({now, brought, solved, compared}, on, {limit = ROWS, offset, most, fit = LONG, mine_only}) {
    const designs = [seen(), D.base()], told = (rows, page) => Problems.told(rows.filter(on), {limit, fit, ...page}, designs), few = rows => pick(told(rows), "total", "items"), open = told(now.open, {offset, most});
    return {introduced: few(brought), resolved: few(solved), open: mine_only ? pick(open, "total", "by_severity", "by_type") : open,
      // What a check could not judge, and whether that is as it was: then the comparison with the open design holds.
      ...(now.gaps.length && {not_checked: more(now.gaps, ROWS)}), ...(!compared && {compared})};
  }
  /** Which findings of a board are about one part, one net or one place: tests of a finding. */
  function about(p, doc, {part, net, region}) {
    const tests = [];
    if (part != null) { const {id} = partOf(p, part, doc.id).part; tests.push(v => v.objects.some(o => o.id === id)); }
    if (net != null) {
      onBoard(doc, net);
      // The finding of a pad has the ID of its part, and says the net in its words.
      const words = text => " " + up(text).replace(/[\s,()]+/g, " ").trim() + " ", ids = new Set(doc.items.filter(i => up(netOf(i)) === up(net)).map(i => i.id)), word = words(net);
      tests.push(v => v.objects.some(o => ids.has(o.id)) || words(v.text + " " + (v.detail || "")).includes(word));
    }
    if (region) { const [x0, y0, x1, y1] = A.bounds([region.slice(0, 2), region.slice(2)]); tests.push(v => v.at.some(({point: [x, y]}) => x >= x0 && x <= x1 && y >= y0 && y <= y1)); }
    return tests;
  }
  /** The names of these checks as a test of a finding. Unknown ones go to refuse. */
  function ofChecks(asked, unknown) {
    const names = new Set(asked.map(up)), known = new Set(WaffleFindings.checks().flatMap(c => [c.id, Problems.typeOf(c.id)]).map(up)), none = asked.filter(name => !known.has(up(name)));
    if (none.length) unknown(none);
    return v => [v.check, Problems.typeOf(v.check), v.ruleName, v.ruleId].some(name => name && names.has(up(name)));
  }
  const passes = ({open, gaps}, on, severities) => !gaps.length && !open.some(v => on(v) && severities.includes(v.severity));
  function runDrc({document_id, rules, all_checks, max_per_rule: most, part, net, region, ...page}) {
    const p = seen(), doc = documentOf(p, document_id, d => d.kind === "pcb", "The project has no board.");
    if (doc.kind !== "pcb") refuse(called_(doc) + " is not a board.");
    const here = v => v.doc === doc.id, tests = [...about(p, doc, {part, net, region}), ...(rules ? [ofChecks(rules, none => call("drc", {document_id: doc.id, rules: none, limit: 1}))] : [])];
    const found = weighed(new Set([doc.id]), !!(all_checks || rules)), later = WaffleRules.onlyInBatch(doc, {project: p});
    return {document_id: docOf(doc), ...(later.length && {check_design_only: later}),
      [tests.length ? "whole_board_passed" : "passed"]: passes(found.now, here, ["fatal", "error", "warning"]),
      ...judged(found, v => here(v) && tests.every(test => test(v)), {...page, most})};
  }
  const CLASSES = {Fatal: "fatal", Error: "error", Warning: "warning", Info: "hint"};
  function runErc({document_id: sheet, classes, checks, ...page}) {
    const boards = new Set(seen().documents.filter(d => d.kind === "pcb").map(d => d.id)), here = v => sheet ? v.doc === sheet : !boards.has(v.doc);
    const known = () => WaffleFindings.checks().map(c => c.id).filter(id => !id.startsWith("layout.")).map(Problems.typeOf);
    const tests = [here, ...(classes ? [v => classes.some(c => CLASSES[c] === v.severity)] : []),
      ...(checks ? [ofChecks(checks, none => refuse("run_erc has no check " + none.join(", ") + ". Its checks are " + known().join(", ") + "."))] : [])];
    const found = weighed(new Set());
    return {passed: passes(found.now, here, ["fatal", "error"]), ...judged(found, v => tests.every(test => test(v)), page)};
  }
  function showPicture(a) {
    const p = seen(), defs = defsOf(p), marked = [];
    let doc, region = a.region;
    const named = (key, docs) => docs.some(d => holds(d, key)) ? null : inChannel(p, key, docs)[0];
    const around = (points, least) => {
      const [x0, y0, x1, y1] = A.bounds(points), m = Math.max(least, Math.max(x1 - x0, y1 - y0) * .25);
      region = [x0 - m, y0 - m, x1 + m, y1 + m];
    };
    if (a.part != null) {
      const hit = named(a.part, a.document_id != null ? [documentOf(p, a.document_id)] : p.documents) || partOf(p, a.part, a.document_id);
      doc = hit.doc; marked.push(hit.part.id);
      around(A.itemPoints(hit.part, defs.get(hit.part.def), doc.kind), doc.kind === "pcb" ? 2 : 5);
    } else if (a.net != null) {
      const same = net => up(net) === up(a.net), [found] = netIn(p, [A.boardSelection(p, {}).board, ...p.documents].filter(d => d && (a.document_id == null || d.id === a.document_id)), same, defs);
      if (!found) refuse("No net " + a.net + " is " + (a.document_id != null ? "on " + documentOf(p, a.document_id).name : "in the project") + ".");
      doc = found.doc;
      const {items, pins} = found;
      marked.push(...items.map(i => i.id));
      around([...pins.map(x => x.pin.at), ...items.flatMap(i => A.itemPoints(i, defs.get(i.def), doc.kind))], doc.kind === "pcb" ? 2 : 5);
    } else doc = documentOf(p, a.document_id);
    for (const key of a.highlight || []) {
      const own = doc.items.filter(i => i.id === key || i.kind === "part" && up(i.ref) === up(key)), hits = own.length ? own : inChannel(p, key, [doc]).map(c => c.part);
      if (!hits.length) refuse("highlight: nothing on " + doc.name + " is called " + key + ". Name parts by designator, and other objects by ID.");
      marked.push(...hits.map(i => i.id));
    }
    const {body, ...head} = call("render", {document_id: doc.id, format: "png", encoded: true, width: a.width || 1200, highlight: marked, ...(region && {region}), ...pick(a, "side", "hidden_layers", "airwires")});
    return {document_id: docOf(doc), ...pick(head, "kind", "width", "height", "region"),
      ...(a.side === "Bottom" && {note: "Seen from below, so left and right are exchanged. region is in the coordinates of the board."}), _mcpImage: {mimeType: "image/png", data: body}};
  }
  /** The copper and the insulation of a board from the top, in mm: [{layer, thickness}, {material, thickness, er}]. */
  const stackOf = (doc, defs) => WaffleStackup.get(doc, defs).layers.filter(l => l.thickness > 0)
    .map(l => ({...(l.key ? {layer: l.key} : {material: l.material || l.type}), thickness: round(l.thickness), ...(l.er && !l.key && {er: l.er})}));
  /** What the variants fit otherwise than the base design, which the documents hold: Map(name, [{key, part, not_fitted | value, number, description}]). */
  function otherwise(p) {
    const told = ({value, params}) => ({value, number: numbersOf({parameters: params}), description: Object.entries(params).find(([k]) => /^description$/i.test(k))?.[1]});
    return new Map((p.variants || []).map(v => [v.name, WaffleVariants.compare(p, null, v.id)
      .map(({key, ref, b}) => ({key, part: ref, ...(b.fitted ? Object.fromEntries(Object.entries(told(b)).filter(([, x]) => x)) : {not_fitted: true})}))]));
  }
  /** The supply pins of the ICs with the nearest capacitor to ground, and the capacitors with their nearest supply pin, the farthest first. */
  function decoupling({component, document_id, limit = ROWS}) {
    const p = seen(), doc = document_id != null ? documentOf(p, document_id) : p.documents.find(d => d.kind === "pcb");
    if (doc?.kind !== "pcb") refuse(document_id != null ? doc.name + " is not a board." : "The project has no board.");
    const only = component != null && partOf(p, component, doc.id).part, {supplies, limit: far, pins, caps} = WaffleInsightsPCB.decoupling(p, doc, defsOf(p)), side = i => i.layer || "Top";
    const list = rows => { const mine = rows.filter(r => !only || r.part.id === only.id); return {total: mine.length, too_far: mine.filter(r => !(r.d <= far)).length, items: mine.slice(0, limit)}; };
    const of = (rows, row) => { const out = list(rows); return {...out, items: out.items.map(row)}; };
    if (only && ![...pins, ...caps].some(r => r.part.id === only.id)) refuse(only.ref + " is not between a supply net and ground, nor an IC with a supply pin. Supply nets: " + (supplies.join(", ") || "none") + ".");
    return {document_id: docOf(doc), advised_mm: far, supply_nets: supplies,
      capacitors: of(caps, r => ({part: r.part.ref, value: r.part.value, net: r.net, side: side(r.part),
      ...(r.to ? {nearest: r.to.ref + "-" + r.pin.number, distance: round(r.d)} : {nearest: null})})),
      supply_pins: of(pins, r => ({part: r.part.ref, pin: String(r.pin.number), net: r.net, at: point(r.pin.at), side: side(r.part), ...(r.cap ? {nearest: r.cap.ref, distance: round(r.d)} : {nearest: null})}))};
  }
  function getContext() {
    const p = seen(), defs = defsOf(p), other = otherwise(p);
    return {project: p.name, released: WaffleRevisionRecord.locked(p),
      documents: p.documents.map(d => ({id: d.id, kind: d.kind, name: d.name, parts: d.items.filter(i => i.kind === "part").length, objects: d.items.length,
      ...(d.kind === "pcb" && {stack: stackOf(d, defs)})})),
      ...(other.size && {variants: [...other].map(([name, rows]) => ({name,
        changes: more([...Map.groupBy(rows, ({key, part, ...r}) => JSON.stringify(r)).values()]
        .map(([{key, part, ...r}, ...same]) => ({parts: [part, ...same.map(x => x.part)].join(", "), ...r})), SHOWN)})),
        variants_note: "What you search, inspect and change is the base design. The pictures, decoupling and the analyses (signal integrity, power, temperature, stress) are of the variant that the user has chosen, or of the base design where none is. inspect_part also tells what each variant fits, and stress_check takes a variant."}), steps: list.map(brief)};
  }
  // What the steps change of the open design, without making the draft: it also tells of steps that no longer fit.
  function compare(steps, base) {
    const ops = steps.flatMap(s => s.ops), docs = new Map(base.documents.map(d => [d.id, new Map(d.items.map(i => [i.id, i]))])), rows = new Map(), names = new Map(base.documents.map(d => [d.id, docOf(d)]));
    for (const o of ops) if (o.target === "item") {
      const id = o.op === "add" ? o.value.id : o.id, item = o.value || docs.get(o.document)?.get(id) || o.before, change = {set: "changed", add: "added", remove: "removed"}[o.op];
      const row = rows.get(id) || rows.set(id, {id, document_id: names.get(o.document) ?? o.document, kind: item?.kind, change, name: item?.kind ? nameOf(item) : id}).get(id);
      if (o.op === "set") (row.fields ||= []).push({field: o.path.join("."), before: o.before ?? null, after: o.after ?? null});
      else if (o.op === "remove") { if (row.change === "added") rows.delete(id); else Object.assign(row, {change: "removed", fields: undefined}); }
    }
    const {documents, ...summary} = P.summarize(ops);
    return {steps: steps.map(s => ({...brief(s), needs: s.needs})),
      summary: {...summary, documents: Object.fromEntries(Object.entries(documents).map(([id, x]) => [names.get(id) ?? id, x]))},
      objects: page([...rows.values()].sort((a, b) => (b.kind === "part") - (a.kind === "part")), {limit: 200})};   // parts first: a list can be cut
  }
  const READS = {get_context: getContext, find_objects: findObjects, inspect_part: inspectPart, inspect_net: inspectNet, decoupling, run_drc: runDrc, run_erc: runErc, show_picture: showPicture};

  // ---------------------------------------------------------------- changes
  // Each answers {parts, nets} for the title (action: which, where the tool has several), ids: the parts it was
  // asked about, and notes. {found} is the answer of a call that only asked.
  const count = (n, noun) => WaffleI18n.plural(n, noun);
  const text = v => typeof v === "string" ? v : v?.message || v?.text || JSON.stringify(v);
  /** Puts the designators of these parts of a board upright on a free place, where they are not, and of those that they now cover. side: where they are asked for. */
  function tidy(id, ids, side) {
    const notes = [];
    if (ids.length) edit(q => {
      const doc = q.documents.find(d => d.id === id), defs = defsOf(q), options = {project: q, asDrawn: true, ...(side && {keep: false, ...(side !== "auto" && {prefer: side})})};
      if (doc.kind !== "pcb") return;
      const plan = WaffleDesignators.relayout(doc, defs, ids, options);
      WaffleDesignators.apply(doc, plan);
      if (plan.unplaced.length) notes.push("There is no free place for the designator of " + plan.unplaced.join(", ") + ". It stays where it was on the part.");
      const [first] = side && side !== "auto" ? plan.moves : [], part = first && doc.items.find(i => i.id === first.id);
      if (part) {
        const [dx, dy] = A.rotate([first.designator.x, first.designator.y], part.angle || 0), at = Math.abs(dx) > Math.abs(dy) ? dx < 0 ? "left" : "right" : dy < 0 ? "top" : "bottom";
        if (at !== side) notes.push("The " + side + " of " + part.ref + " is not free, so its designator is at the " + at + ".");
      }
    });
    return notes;
  }
  function moveParts({moves, document_id, ...one}) {
    const p = seen(), names = [], ids = [], still = [], rows = [], beside = new Map();
    let doc;
    for (const {component, designator_side: side, ...to} of moves || [one]) {
      const hit = partOf(p, component, document_id ?? doc?.id), {part} = hit, turn = ((to.rotation ?? 0) % 360 + 360) % 360;
      if (side) { doc = hit.doc; beside.set(side, [...(beside.get(side) || []), part.id]); if (!Object.keys(to).length) { names.push(part.ref); ids.push(part.id); continue; } }
      if (!Object.keys(to).length) refuse("Say where " + part.ref + " goes: x and y, dx and dy, or rotation.");
      doc = hit.doc;
      if ((to.x ?? part.x) === part.x && (to.y ?? part.y) === part.y && !to.dx && !to.dy && (to.rotation == null || turn === (part.angle || 0))) { still.push(part.ref); continue; }
      rows.push({component: part.id, ...to}); names.push(part.ref); ids.push(part.id);
    }
    const stays = still.length ? still.join(", ") + (still.length === 1 ? " is" : " are") + " already there." : "";
    if (!rows.length && !beside.size) refuse(stays);
    if (rows.length) try { call("move_component", {document_id: doc.id, moves: rows}); } catch (error) {
      if (/ would be joined\.$/.test(error.message)) refuse(error.message + " To join them, leave the part beside the wire and connect its pin with connect_pins, or place it there with place_part and nets.");
      throw error;
    }
    const sided = new Set([...beside.values()].flat());
    return {parts: names, ids, notes: [stays, ...tidy(doc.id, rows.map(row => row.component).filter(id => !sided.has(id))), ...[...beside].flatMap(([side, of]) => tidy(doc.id, of, side))]};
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
  /** Makes a part the library part of another, on its sheets and boards: value, description, ratings, parameters and order number are then those of like. */
  function become(q, key, like, notes) {
    const {doc, part} = partOf(q, key, q.documents.find(d => d.kind === "schematic" && holds(d, key))?.id), defs = defsOf(q);
    const source = q.documents.filter(d => d.kind === doc.kind).flatMap(d => holds(d, like) ? [A.findPart(d, like)] : [])[0], def = source ? defs.get(source.def) : q.library.find(d => [d.id, d.name].includes(like) && !d.mirrorOf);
    if (!def) refuse("No part or library part of the project is called " + like + ".");
    const same = def.id === part.def;
    if (!same) {
      const plan = WaffleSwap.planLibrary(doc, defs, part.id, def.id, {project: q, keepValue: true});
      if (!plan.ok) refuse(plan.message);
      WaffleSwap.apply(q, plan);
      notes.push(...plan.kept);
    }
    const each = q.documents.flatMap(d => d.items.filter(i => i.id === part.id || i.kind === "part" && part.link && i.link === part.link && d.kind === "pcb").map(i => [d, i])), value = source?.value ?? def.value ?? def.name;
    for (const [, i] of each) {
      i.value = value;
      if (source?.parameters) i.parameters = structuredClone(source.parameters); else delete i.parameters;
    }
    // Two parts of one library part can have land patterns of their own on a board from another program. Those stay too.
    if (same) for (const [d, i] of each) if (d.kind === "pcb" && i.def !== def.id) {
      const at = d.items.find(x => x.kind === "part" && x.link && x.link === source?.link), [has, wants] = [i, at].map(x => x && A.placedFootprint(defsOf(q), x, d)?.name);
      if (at && has !== wants) notes.push(i.ref + " keeps its footprint " + has + " on " + d.name + ". " + source.ref + " has " + wants + ".");
    }
    return {ids: each.map(([, i]) => i.id), ref: part.ref, value};
  }
  // Parts go through the MCP server's command. Tracks, vias, pours and texts through the Properties panel's writer.
  function setValues({changes: asked, document_id, all_documents = false}) {
    const p = seen(), rows = [], others = [], names = [], objects = [], ids = [], named = document_id != null, stale = new Map(), ordered = {};
    const changes = asked.flatMap(row => row.where != null ? found(row, documentOf(p, document_id), named) : [row]);
    const placesOf = key => {
      const has = d => d.items.some(i => i.id === key), on = named ? [documentOf(p, document_id)] : p.documents.filter(d => holds(d, key) || has(d));
      const [shared] = on.some(has) ? [] : inChannel(p, key, named ? on : undefined);
      if (shared) ofAll(shared, on.filter(d => holds(d, key)));
      return on;
    };
    const targets = ({object_id, component_id, designator}) => {
      const key = object_id ?? component_id ?? designator, on = placesOf(key);
      if (!on.length) refuse("Nothing in the project is called " + key + ".");
      if (on.length > 1 && !all_documents) refuse(key + " is on " + on.map(called_).join(" and on ") + ". Say which one with document_id, or all_documents for each.");
      return on.map(doc => ({doc, item: doc.items.find(i => i.id === key) || A.findPart(doc, key)}));
    };
    const notes = [], alike = [];
    for (const {object_id, like, ...row} of changes) if (like != null) {
      const key = row.component_id ?? row.designator, more = Object.keys(row).find(k => !["component_id", "designator"].includes(k));
      if (key == null || more) refuse("like takes the whole library part. Name the part with it, and change " + (more || "values") + " in a row of its own after it.");
      placesOf(key);
      edit(q => { const made = become(q, key, like, notes); names.push(made.ref); ids.push(...made.ids); alike.push(made.value); });
    } else for (const {doc, item} of targets({object_id, ...row})) {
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
    if (rows.length) {
      const orders = new Map(rows.filter(row => row.value != null).map(row => [row.component_id, partNumbers(p, row.component_id)]));
      const {updated, warnings} = command("set_values", {changes: rows, ...(document_id != null && {document_id})}), were = new Map(p.documents.flatMap(d => d.items.map(i => [i.id, i])));
      for (const {id} of updated) { names.push(were.get(id).ref); ids.push(id); }
      const turned = new Set(rows.filter(row => row.layer || row.ref || row.show_ref).map(row => row.component_id));
      for (const d of p.documents) if (d.kind === "pcb") notes.push(...tidy(d.id, d.items.filter(i => turned.has(i.id)).map(i => i.id)));
      notes.push(...(warnings || []));
      for (const [id, was] of orders) {
        if (!was || were.get(id).value === rows.findLast(row => row.component_id === id && row.value != null).value || partNumbers(seen(), id) !== was) continue;
        stale.set(seen().documents.flatMap(d => d.items).find(i => i.id === id).ref, was);
        ordered[id] = was;
      }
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
    const [{component_id: _, designator: __, object_id: ___, ...first}] = changes, [[field, value] = [], ...rest] = Object.entries(first), same = ["value", "width"].includes(field)
      && !rest.length && changes.every(row => row[field] === value);
    if (alike.length && alike.length === changes.length && new Set(alike).size === 1) return {parts: names, ids, notes, value: alike[0]};
    return {parts: names, objects: objects.map(titled), ids, notes, ...(stale.size && {ordered}), ...(same && {value: field === "width" ? value + " mm" : value})};
  }
  /** What a part is ordered by, its own before that of its library part. */
  function partNumbers(p, id) {
    const part = p.documents.flatMap(d => d.items).find(i => i.id === id);
    return numbersOf(part, p.library.find(d => d.id === part?.def));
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
    const was = seen();
    for (const key of a.designators || []) notOfAll(was, key, a.document_id != null ? [documentOf(was, a.document_id)] : was.documents);
    const {removed} = call("delete_items", a);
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
  /** The width of each net's tracks on a board: the one that most of their length has, in the draft or else as the design was opened. */
  function widthsOf(id) {
    const of = {};
    for (const p of [D.base(), seen()]) {
      const lengths = new Map();
      for (const i of p.documents.find(d => d.id === id)?.items || []) if (i.kind === "track" && i.net && i.points?.length > 1) {
        const l = lengths.get(i.net) || lengths.set(i.net, new Map()).get(i.net);
        l.set(round(i.width), (l.get(round(i.width)) || 0) + A.pathLength(i));
      }
      for (const [net, l] of lengths) of[net] = [...l].sort((x, y) => y[1] - x[1])[0][0];
    }
    return of;
  }
  /** Tidies the tracks that are new since `had` where they meet pads, and joins the pieces of a way that was given point by point. */
  function finish(id, had, joinThem = false) {
    edit(q => {
      const doc = q.documents.find(d => d.id === id), fresh = doc.items.filter(i => i.kind === "track" && !had.has(i.id));
      WaffleRouter.invalidate(doc);
      for (const {id: track, points} of WaffleRouteEnds.tidy(doc, defsOf(q), fresh.map(t => t.id), {project: q})) doc.items.find(i => i.id === track).points = points;
      for (let n = 1; joinThem && n < fresh.length;) {
        const [t, u] = [fresh[n - 1], fresh[n]];
        if (t.layer !== u.layer || t.width !== u.width || !A.same(t.points.at(-1), u.points[0])) { n++; continue; }
        t.points = WaffleRouter.core.simplify([...t.points, ...u.points.slice(1)]);
        doc.items.splice(doc.items.indexOf(u), 1); fresh.splice(n, 1);
      }
      WaffleRouter.invalidate(doc);
    });
  }
  const itemsOf = id => new Set(seen().documents.find(d => d.id === id).items.map(i => i.id));
  function routeConnection({through = [], ...a}) {
    const p = seen(), board = documentOf(p, a.document_id), id = board.id, defs = defsOf(p), ids = endsOf(p, {...a, document_id: id});
    const pads = [a.from, a.to].map(e => { const part = e.component != null && A.findPart(board, e.component), all = part ? A.placedFootprint(defs, part, board)?.pads || [] : [];
      const pad = e.pad == null && all.length === 1 ? all[0] : all.find(x => String(x.number) === String(e.pad)); return pad && {net: WaffleResolvedLand.padNet(pad, part), width: Math.min(pad.w, pad.h)}; });
    const net = a.net ?? pads.find(x => x?.net)?.net, usual = a.width == null && net && widthsOf(id)[net], had = itemsOf(id), notes = [];
    // As wide as the net's other tracks, but no wider than the pads.
    const width = a.width ?? (usual ? Math.min(usual, ...pads.filter(Boolean).map(x => x.width)) : undefined), ends = [a.from, ...through.map(([x, y]) => ({x, y})), a.to];
    let made = {layer: a.layer};
    for (let n = 1; n < ends.length; n++) {
      const leg = {...a, from: ends[n - 1], to: ends[n], ...(net != null && {net}), ...(made.layer && {layer: made.layer})};
      try { made = call("route", {...leg, ...(width && {width})}); }
      catch (error) {
        if (!usual || !/^No route was found|is outside/.test(error.message)) throw error;
        made = call("route", leg);
        notes.push("There is no way for the " + round(width) + " mm that " + net + " has elsewhere, so this has the width that the rules prefer.");
      }
    }
    finish(id, had, true);
    const now = seen().documents.find(d => d.id === id).items.filter(i => !had.has(i.id)), tracks = now.filter(i => i.kind === "track"), layers = [...new Set(tracks.map(i => i.layer))];
    const open = q => WaffleConnectivity.inspect(q.documents.find(d => d.id === id), defsOf(q), undefined, {project: q}).airwires.filter(w => w.net === made.net).length;
    return {nets: [made.net], ids, notes: [count(tracks.length, "track") + (layers.length ? " on " + layers.join(" and ") : "") + " and "
      + count(now.filter(i => i.kind === "via").length, "via") + ", " + round(tracks.reduce((l, i) => l + A.pathLength(i), 0)) + " mm.",
      ...notes, ...(open(seen()) >= open(p) ? ["This closes no open connection of " + made.net + ": its ends were connected already, or it stops short of a pad."] : [])]};
  }
  function autorouteNets(a) {
    const id = documentOf(seen(), a.document_id).id, widths = widthsOf(id), had = itemsOf(id), route = more => call("autoroute", {...a, engine: "v2", ...more});
    let r = route({widths}), routed = r.routed;
    const narrow = [...new Set(r.failures.map(f => f.net))].filter(net => widths[net]), notes = [...r.notes], connections = r.connections;
    if (narrow.length) {
      const again = route({nets: narrow});
      routed += again.routed;
      if (again.routed) notes.push(count(again.routed, "connection") + " of " + narrow.slice(0, EACH).join(", ") + (narrow.length > EACH ? " and others" : "")
        + " had no room for the net's usual width and got the width that the rules prefer.");
      r = {...again, failures: [...r.failures.filter(f => !widths[f.net]), ...again.failures], tracks: r.tracks + again.tracks, vias: r.vias + again.vias, modified: r.modified + again.modified};
    }
    const lost = r.failures.map(f => f.net + ", " + f.from + " to " + f.to + ": " + f.reason + ".");
    if (!r.tracks && !r.vias && !r.modified) refuse(connections ? "No connection could be routed. " + lost.join(" ") : "These nets have no open connection.");
    finish(id, had);
    const p = seen();
    return {nets: a.nets || [], parts: (a.components || []).map(key => partOf(p, key, r.document_id).part.ref), ids: [], notes: [routed + " of " + count(connections, "connection") + " routed.", ...lost, ...notes]};
  }
  function placePart({nets: on, ...a}) {
    const r = call("place_part_v2", a), {ref, label, def_name, pin_names, warnings} = r.untrusted_design_text, others = r.matched.alternatives || [], notes = [...(warnings || [])], open = new Map();
    // A pin that landed on a wire of its net is on it already.
    for (const [pin, net] of Object.entries(on || {})) {
      const doc = documentOf(seen(), r.document_id), defs = defsOf(seen()), part = doc.items.find(i => i.id === r.id), hit = pinsOf(doc, part, defs, graphOf(doc, defs)).find(x => up(x.number) === up(pin) || up(x.name) === up(pin));
      if (!hit) refuse(ref + " has no pin " + pin + ". It has " + r.pins.map(x => x.number).slice(0, 20).join(", ") + ".");
      if (hit.net && hit.net !== net) refuse("There pin " + pin + " would lie on " + hit.net + ", not on " + net + ".");
      if (!hit.net) open.set(net, [...(open.get(net) || []), {designator: ref, pin: hit.number}]);
    }
    for (const [net, pins] of open) notes.push(...connectPins({sheet: r.document_id, net, pins}).notes);
    return {parts: [label || ref], ids: [], notes, made: {library_part: def_name, definition_id: r.matched.def_id, ...(others.length && {runners_up: others}),
      pins: r.pins.map(({number, at}) => ({number, ...(pin_names[number] && pin_names[number] !== String(number) && {name: pin_names[number]}), at}))}};
  }
  /** The nets that these pins were on, and the one they are on now. */
  function inspectNames(p, {pins}, net) {
    const defs = defsOf(p), was = pins.flatMap(x => p.documents.filter(d => d.kind === "schematic").flatMap(d => {
      const graph = A.connectivity(d, defs), asked = pin => up(pin.number) === up(x.pin) || up(pin.name) === up(x.pin);
      return called(d, x.designator).flatMap(part => pinsOf(d, part, defs, graph).filter(asked).map(pin => pin.net));
    }));
    return [...new Set([net, ...was.filter(Boolean)])];
  }
  // A mark that a pin is left open on purpose (No ERC).
  function leaveOpen({sheet, pins}, ids) {
    const refs = new Set();
    edit(q => {
      const doc = WaffleSchAuthor.documentOf(q, sheet, "schematic"), defs = defsOf(q), graph = A.connectivity(doc, defs);
      for (const x of pins) {
        const {at, part, pin} = WaffleSchAuthor.pinAt(q, doc, x.designator, x.pin), net = graph.byPin.get(part.id + "/" + pin.number);
        if (net) refuse(part.ref + " pin " + pin.number + " is on " + net + ", so it is not open.");
        if (!doc.items.some(i => i.kind === "noerc" && A.same([i.x, i.y], at))) doc.items.push({id: A.id(), kind: "noerc", x: at[0], y: at[1]});
        refs.add(part.ref);
      }
    });
    return {parts: [...refs], ids, action: "open"};
  }
  function connectPins(a) {
    const p = seen(), ids = a.pins.flatMap(x => p.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part" && up(i.ref) === up(x.designator)).map(i => i.id)));
    const sheet = a.sheet != null ? A.findDocument(p, a.sheet) : p.documents.find(d => d.kind === "schematic");
    if (sheet?.kind === "schematic") {
      for (const x of a.pins) notOfAll(p, x.designator, [sheet]);
      const name = up(a.net), places = a.net == null ? [] : netIn(p, [sheet], net => up(net) === name, defsOf(p));
      const only = places.find(f => f.own?.length && f.at.instance.suffix && name.endsWith(up(f.at.instance.suffix)) && !places.some(o => o !== f && o.own.some(own => f.own.includes(own))));   // the others call that net otherwise
      if (only) ofAll({doc: sheet}, [], a.net, only.own.join(", "));
    }
    if (a.no_connect) return a.net == null ? leaveOpen(a, ids) : refuse("Name a net or leave the pins open with no_connect, not both.");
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

  // The problems that the draft has now, of its sheets and of the boards that this step touched, counted against the open design as run_drc
  // and run_erc count them. A large document is checked when asked for.
  function problems(ops, documents) {
    if (seen().documents.some(d => d.items.length > CHECKED && (documents.has(d.id) || d.kind === "schematic"))) return null;
    const boards = boardsOf(ops), {introduced, resolved, open, compared} = judged(weighed(boards), () => true, {limit: 3});
    if ([...boards].some(id => refilled.has(id) && !list.some(s => s.ops.some(o => o.document === id))))
      followed.push("The pours that came with the imported board are filled again, as with every first change of it. What that alone brings or clears is not counted as introduced or resolved.");
    if (compared === false) followed.push("Not everything could be checked. " + (boards.size ? "run_drc" : "run_erc") + " says what.");
    return {introduced: introduced.total, resolved: resolved.total, open: open.total, ...(introduced.total && {new: introduced.items.map(wrong)})};
  }
  // What is wrong, and by how much: a finding is titled by its objects.
  const wrong = v => v.title + (v.actual != null && v.required != null ? " (" + v.actual + ", " + (v.limit === "max" ? "at most " : "at least ") + v.required + ")" : v.detail ? " (" + v.detail + ")" : "");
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
      const step = {id: "s" + (serial + 1), title: WaffleDraftTitles.title(tool, {...pick(did, "action", "parts", "nets", "objects", "value"), count: did.ids.length || ops.length}), tool,
        needs: needs(tool, ops, did.ids, list, now), ops, ...pick(did, "ordered")};
      const added = ops.filter(o => o.op === "add" && o.target === "item").map(o => facts(now.documents.find(d => d.id === o.document), o.value));
      const said = brief(step), found = problems(ops, new Set(P.footprint({version: 2, ops}).documents)), notes = [...(did.notes || []), ...new Set(followed)].filter(Boolean).map(text).slice(0, 20);
      if (!found) notes.push("The document is large. Check it with run_drc or run_erc.");
      list = noted([...list, step], now);
      return {step: said, ...(added.length && {added: more(added, 2 * EACH)}), ...did.made, ...(notes.length && {notes}), ...(found && {problems: found})};
    } catch (error) { D.hold(base, was === base ? null : was); throw error; }
  }

  // What some operations bring to the open design, by every check of the app. A board that they do not touch stays as it is.
  const boardsOf = ops => { const touched = new Set(P.footprint({version: 2, ops}).documents); return new Set(seen().documents.filter(d => d.kind === "pcb" && touched.has(d.id)).map(d => d.id)); };
  function changed(base, ops) { begin(base); lay([{ops}], true); return weighed(boardsOf(ops)); }
  // What was not checked before either is no news. The connections between the boards of a product are checked in its own view.
  const complete = ({compared}) => compared && !WaffleChecks.hasAssemblyRows(seen());
  function checkChanges(base, ops) {
    const found = changed(base, ops), named = Problems.names([seen(), D.base()]), on = v => x => (x.doc ?? v.doc) === v.doc;
    return {introduced: {total: found.brought.length, items: Problems.worst(found.brought).slice(0, SHOWN).map(v => ({type: v.check, severity: v.severity, title: v.text, document_id: v.doc, at: v.at.find(on(v))?.point ?? null,
        objects: v.objects.filter(on(v)).map(({id}) => ({id, ...pick(named.object(id) || {}, "name")}))}))},
      resolved: found.solved.length, complete: complete(found)};
  }

  /** The problems that the user is shown beside the draft. It leaves the draft to be made again. */
  function handover(base) {
    if (!list.length) return {};
    const ops = P.compose(list.map(s => s.ops)), touched = new Set(P.footprint({version: 2, ops}).documents), large = base.documents.filter(d => d.items.length > CHECKED && (d.kind === "schematic" || touched.has(d.id)));
    if (large.length) return {notes: ["Its problems were not looked for here, since " + large.map(called_).join(" and ") + (large.length > 1 ? " are" : " is") + " large. Check it with run_drc or run_erc."]};
    held = null;
    try {
      const found = changed(base, ops), {introduced, resolved} = judged(found, () => true, {limit: SHOWN, fit: Infinity});
      return {problems: {introduced, resolved: {...resolved, items: resolved.items.slice(0, ROWS)}, ...(!complete(found) && {complete: false})}};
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
    shaped = models; hear = progress; followed = []; hinted = hints;
    const answer = said => { held = list === sent ? stamp : next; return {answer: said, ...(list !== sent && {steps: list})}; };
    try {
      if (tool === "check_changes") return {answer: checkChanges(project(), ops)};
      if (tool === "compare_draft") return {answer: {...readable({...compare(list, project()), ...handover(project())}), untrusted_design_text: true}};
      if (tool === "undo_step") {
        const {first, gone, left} = undo(list, args), out = answer({step: brief(first), undone: gone.map(({id, title}) => ({id, title}))});
        // The step is gone in any case. Another one can keep the rest from fitting, and is the next to take back.
        out.steps = list = left; held = null;
        try { out.steps = list = noted(settle(project(), left), seen()); held = next; } catch (error) { if (!plain(error)) throw error; out.answer.notes = [worded(error)]; }
        return out;
      }
      const changes = Object.hasOwn(CHANGES, tool), read = Object.hasOwn(READS, tool) ? READS[tool] : engine && (() => readable(bare(call(engine.op, engine.args))));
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
