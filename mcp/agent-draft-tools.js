"use strict";
// The tools of the agent's draft, over mcp/headless.js. The page's design worker runs them (packages/translator-worker/
// import-worker.js), for packages/ai-assistant/agent-draft.js, which keeps the draft's steps.
//   work({stamp, next, serial, steps, shaped, tool, args}, project, progress) -> {answer, steps?} | {missing} | {shapes}
//     project()  the copy of the open design. stamp: the state of the draft that the page asks about. A worker that does
//                not hold it says missing, and is given the steps. steps: what the draft is now, called next from then on
//     shapes     the check measures 3D bodies: the page sends the STEP files too, and says so with shaped
//   What a tool refuses is thrown with `refused` set, and changes nothing. Any other error is a fault.
// A step is {id, title, tool, needs: [step IDs], ops: [WaffleProposal operations]}. The operations of all steps, in order,
// lead from the open design to the draft. Poured copper is no part of them: a refill makes it again, for each read here
// and in the page once the steps are applied.
globalThis.WaffleDraftTools = (() => {
  const A = globalThis.Waffle, P = globalThis.WaffleProposal, H = globalThis.WaffleHeadless, D = H.draft;
  const MAX_OPS = 5000, ROWS = 50, CHECKED = 10000;   // operations of a draft, rows of a list, objects of a document that each step checks
  const refuse = message => { throw Object.assign(Error(message), {refused: true}); };
  const defsOf = p => new Map(p.library.map(d => [d.id, d])), up = s => String(s ?? "").trim().toUpperCase();
  const round = v => Math.round(v * 1e4) / 1e4 + 0, point = at => at ? [round(at[0]), round(at[1])] : null;
  const pick = (o, ...keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  const page = (rows, a = {}) => ({total: rows.length, items: rows.slice(0, Math.max(1, Math.min(500, a.limit ?? ROWS)))});
  let held = null, list = [], shaped = false, hear = null, followed = [];   // followed: what followed the edits of this call (WaffleCommit)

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
    for (const doc of boards) refill(doc, made);
    return made;
  }
  function refill(doc, project) {
    const defs = defsOf(project), stale = WafflePolygonPour.stale(doc, defs, {project});
    if (stale.length) WafflePolygonPour.repourOne(doc, defs, stale, {project});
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
  function settle(project, steps) {
    held = null;
    D.hold(project, null, {view, tell: e => { if (e) hear?.({phase: e.phase, ...(e.total && {done: e.routed, total: e.total})}); }});
    let at = null, out = steps;
    const told = message => (at ? "Step " + at.id + " (" + at.title + ") no longer fits the design: " : "The draft no longer fits the design: ") + message.replace(/ Generate a fresh proposal\.$/, "") + " Take the step back with undo_step.";
    if (steps.length) {
      let left;
      try {
        left = D.edit(p => {
          out = steps.map(step => {
            at = step;
            const ops = placed(step.ops, p);
            P.apply(p, P.guarded(p, "agent.draft", ops));
            return ops === step.ops ? step : {...step, ops};
          });
          at = null;
          A.validate(p, {normalize: false});
        });
      } catch (error) { if (plain(error)) error.message = told(error.message); throw error; }
      if (left.read_only_revision) released();
    }
    return out.every((s, k) => s === steps[k]) ? steps : out;
  }
  // The engines refuse with a plain Error. Another kind is a fault of the program.
  const plain = error => error?.constructor === Error;

  // ---------------------------------------------------------------- what a step stands on
  const COPPER = new Set(["track", "via", "arc"]);
  // What the operations touch (keys), what they use, and their nets: of the copper, and of the pads of the parts.
  function traits(ops, p) {
    const keys = new Set(), uses = new Set(), nets = new Set(), pads = new Set(), pours = new Set(), items = new Map();
    let sheets = false;
    const docs = new Map(p.documents.map(d => [d.id, d]));
    for (const o of ops) {
      const id = o.op === "add" ? o.value.id : o.id;
      if (o.target !== "item") { keys.add(o.op === "set" ? o.target + "/" + (id ?? "") + "/" + o.path[0] : id); if (o.op === "set" && id) uses.add(id); continue; }
      const doc = docs.get(o.document);
      if (!items.has(o.document)) items.set(o.document, new Map((doc?.items || []).map(i => [i.id, i])));
      const item = o.value || o.before?.id && o.before || items.get(o.document).get(id) || {};
      keys.add(id); uses.add(o.document);
      for (const k of ["def", "link"]) if (item[k]) uses.add(item[k]);
      if (doc?.kind !== "pcb") sheets = true;
      else if (COPPER.has(item.kind)) nets.add(item.net);
      else if (item.kind === "polygon") pours.add(item.net);
      else if (item.kind === "part") for (const net of Object.values(item.pinNets || {})) pads.add(net);
    }
    for (const net of ["", undefined, null]) { nets.delete(net); pads.delete(net); }
    return {keys, uses, nets, pads, pours, sheets};
  }
  const meets = (a, b) => { for (const x of a) if (b.has(x)) return true; return false; };
  // The earlier steps that this one cannot stand without: the same object or setting, a part, sheet or library part that
  // an earlier one added, for copper the same net, for stitching vias their pour, and for the board update every change of the sheets.
  function needs(tool, ops, named, steps, p) {
    const mine = traits(ops, p);
    for (const id of named) mine.uses.add(id);
    return steps.filter(s => {
      const its = traits(s.ops, p);
      return meets(mine.keys, its.keys) || meets(mine.uses, its.keys) ||
        (tool === "stitch_vias" ? meets(mine.nets, its.pours) : meets(mine.nets, its.nets) || meets(mine.nets, its.pads)) || tool === "update_board" && its.sheets;
    }).map(s => s.id);
  }
  const brief = s => ({id: s.id, title: s.title, documents: P.footprint({version: 2, ops: s.ops}).documents, ops: s.ops.length});

  function undo(steps, {id, step = id}) {
    if (!steps.length) refuse("The draft has no step to take back.");
    const first = step == null ? steps.at(-1) : steps.find(s => s.id === step) || refuse("The draft has no step " + step + ". Its steps are " + steps.map(s => s.id).join(", ") + ".");
    const gone = new Set([first.id]);
    for (const s of steps) if (s.needs.some(n => gone.has(n))) gone.add(s.id);
    return {first, gone: steps.filter(s => gone.has(s.id)), left: steps.filter(s => !gone.has(s.id))};
  }

  // ---------------------------------------------------------------- finding and naming objects
  const holds = (d, key) => d.items.some(i => i.kind === "part" && (i.id === key || up(i.ref) === up(key)));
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
  const nameOf = i => i.kind === "part" ? i.ref || i.id : i.kind + (netOf(i) ? " " + netOf(i) : i.name || i.text ? " " + String(i.name || i.text).slice(0, 60) : "");
  const seen = () => D.design();
  const facts = (doc, i) => ({id: i.id, document_id: doc.id, kind: i.kind, name: nameOf(i), ...(netOf(i) && {net: netOf(i)}), ...(i.layer && {layer: i.layer}), ...(i.value && {value: i.value}),
    ...(Number.isFinite(i.x) ? {at: point([i.x, i.y])} : i.points?.length && {from: point(i.points[0]), to: point(i.points.at(-1))}), ...(i.width && {width: i.width}), ...(i.locked && {locked: true})});

  // ---------------------------------------------------------------- reads
  function pinsOf(p, doc, part) {
    const defs = defsOf(p), pins = A.pins(part, defs.get(part.def), doc.kind);
    const graph = doc.kind === "schematic" ? A.connectivity(doc, defs) : null;
    return pins.filter(x => !x.thermalVia).map(x => ({number: String(x.number), ...(x.name && {name: x.name}), net: (graph ? graph.byPin.get(part.id + "/" + x.number) : part.pinNets?.[x.number]) || null, at: point(x.at)}));
  }
  function inspectPart({component, component_id = component, document_id}) {
    const p = seen(), docs = document_id != null ? [documentOf(p, document_id)] : p.documents.filter(d => component_id && holds(d, component_id));
    if (!docs.length) partOf(p, component_id);
    const defs = defsOf(p);
    return {places: docs.map(d => {
      const part = A.findPart(d, component_id), def = defs.get(part.def);
      return {...facts(d, part), document_kind: d.kind, angle: part.angle || 0, ...(d.kind === "pcb" && {side: part.layer || "Top"}), ...(part.link && {link: part.link}),
        library_part: def?.name || part.def, footprint: A.placedFootprint(defs, part, d)?.name || null, ...(part.parameters && {parameters: part.parameters}), pins: pinsOf(p, d, part)};
    })};
  }
  function inspectNet({net, document_id}) {
    const want = up(net) || refuse("Name the net."), p = seen(), defs = defsOf(p);
    const places = (document_id != null ? [documentOf(p, document_id)] : p.documents).map(d => {
      const items = d.items.filter(i => up(netOf(i)) === want), tracks = items.filter(i => i.kind === "track");
      const parts = d.items.filter(i => i.kind === "part"), graph = d.kind === "schematic" ? A.connectivity(d, defs) : null;
      const pins = parts.flatMap(i => A.pins(i, defs.get(i.def), d.kind).filter(x => !x.thermalVia && up(graph ? graph.byPin.get(i.id + "/" + x.number) : i.pinNets?.[x.number]) === want).map(x => ({part: i.ref, pin: String(x.number), at: point(x.at)})));
      if (!pins.length && !items.length) return null;
      const open = d.kind === "pcb" ? WaffleConnectivity.inspect(d, defs, undefined, {project: p}).airwires.filter(w => up(w.net) === want) : [];
      return {document_id: d.id, document_kind: d.kind, pins, objects: page(items.map(i => facts(d, i))),
        ...(d.kind === "pcb" && {tracks: tracks.length, vias: items.filter(i => i.kind === "via").length, length: round(tracks.reduce((n, t) => n + A.pathLength(t), 0)),
          open_connections: open.map(w => ({from: w.fromLabel, to: w.toLabel, from_at: point(w.from), to_at: point(w.to)}))})};
    }).filter(Boolean);
    if (!places.length) refuse("No net " + net + " is in the project.");
    return {net, places};
  }
  function findObjects({expression, document_id, limit, ...a}) {
    const p = seen(), doc = documentOf(p, document_id), found = expression ? WaffleQuery.headless(p, {document_id: doc.id, expression}) : null;
    const ids = found && new Set([...found.ids, ...found.pins.map(x => x.id)]);
    const rows = doc.items.filter(i => (!ids || ids.has(i.id)) && (!a.kind || i.kind === a.kind) && (!a.layer || i.layer === WaffleLayers.key(a.layer)) && (!a.ref || up(i.ref) === up(a.ref)) &&
      (!a.net || up(netOf(i)) === up(a.net) || Object.values(i.pinNets || {}).some(n => up(n) === up(a.net))) && (!a.text || up([i.ref, i.value, i.text, i.name, netOf(i)].filter(Boolean).join(" ")).includes(up(a.text))));
    return {document_id: doc.id, ...page(rows.map(i => facts(doc, i)), {limit}), ...(found && !found.complete && {complete: false})};
  }
  // Findings with the names of their objects. An object that the draft took away is named from the open design.
  function named(p, docId, rows) {
    const items = new Map([D.base(), p].flatMap(q => (q.documents.find(d => d.id === docId)?.items || []).map(i => [i.id, i])));
    return rows.map(({id, other_id, ...row}) => ({...row, objects: [id, other_id].filter(Boolean).map(x => ({id: x, ...(items.has(x) && {name: nameOf(items.get(x))})}))}));
  }
  const NONE = {total: 0, items: []};
  function runDrc(a) {
    const {items, document_id, total, introduced = NONE, resolved = NONE, ...r} = call("drc", {limit: ROWS, ...pick(a, "document_id", "rules", "limit", "offset", "all_checks", "rule_set")}), p = seen();
    const named_ = x => ({total: x.total, items: named(p, document_id, x.items)});
    return {document_id, passed: r.passed, open: named_({total, items}), introduced: named_(introduced), resolved: named_(resolved), next_offset: r.next_offset,
      ...pick(r, "comparison", "complete", "diagnostics", "unassessed", "waived", "units")};
  }
  function runErc(a) {
    const sheet = a.document_id != null ? documentOf(seen(), a.document_id).id : null;
    const rows = p => {
      const r = WaffleERC.run(p);
      return {complete: r.complete !== false, list: r.messages.filter(m => m.check !== "summary" && m.class !== "Info" && (!sheet || m.documentId === sheet))
        .map(m => ({type: m.check, severity: m.class, detail: m.text, document_id: m.documentId ?? null, ...(m.objectId && {objects: [{id: m.objectId}]}), ...(m.point && {at: point(m.point)})}))};
    };
    const now = rows(seen()), was = rows(D.base());
    const minus = (x, y) => {
      const key = v => [v.type, v.detail, v.document_id, v.objects?.[0].id].join("\0"), left = new Map();
      for (const v of y) left.set(key(v), (left.get(key(v)) || 0) + 1);
      return x.filter(v => { const n = left.get(key(v)) || 0; if (n) left.set(key(v), n - 1); return !n; });
    };
    return {passed: now.complete && !now.list.some(v => v.severity !== "Warning"), open: page(now.list, a), introduced: page(minus(now.list, was.list), a), resolved: page(minus(was.list, now.list), a),
      ...(!now.complete && {complete: false})};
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
      const on = d => inspectNet({net: a.net, document_id: d.id});
      doc = documentOf(p, a.document_id, d => d.items.some(i => up(netOf(i)) === up(a.net) || Object.values(i.pinNets || {}).some(n => up(n) === up(a.net))), "No net " + a.net + " is in the project.");
      const [place] = on(doc).places, items = doc.items.filter(i => up(netOf(i)) === up(a.net));
      marked.push(...items.map(i => i.id));
      around([...place.pins.map(x => x.at), ...items.flatMap(i => A.itemPoints(i, defs.get(i.def), doc.kind))], doc.kind === "pcb" ? 2 : 5);
    } else doc = documentOf(p, a.document_id);
    const {body, ...head} = call("render", {document_id: doc.id, format: "png", encoded: true, width: Math.max(64, Math.min(1600, a.width || 1000)), highlight: marked, ...(region && {region}), ...pick(a, "side", "hidden_layers", "airwires")});
    return {document_id: doc.id, ...pick(head, "kind", "width", "height", "region"), _mcpImage: {mimeType: "image/png", data: body}};
  }
  function getContext() {
    const p = seen();
    return {project: p.name, released: WaffleRevisionRecord.locked(p), documents: p.documents.map(d => ({id: d.id, kind: d.kind, name: d.name, objects: d.items.length})), steps: list.map(brief)};
  }
  // What the steps change of the open design, without making the draft: it also tells of steps that no longer fit.
  function compare(steps, base, a) {
    const ops = steps.flatMap(s => s.ops), docs = new Map(base.documents.map(d => [d.id, new Map(d.items.map(i => [i.id, i]))])), rows = new Map();
    for (const o of ops) if (o.target === "item") {
      const id = o.op === "add" ? o.value.id : o.id, item = o.value || docs.get(o.document)?.get(id) || o.before, row = rows.get(id) || rows.set(id, {id, document_id: o.document, change: o.op === "set" ? "changed" : o.op === "add" ? "added" : "removed", name: item?.kind ? nameOf(item) : id}).get(id);
      if (o.op === "set") (row.fields ||= []).push({field: o.path.join("."), before: o.before ?? null, after: o.after ?? null});
      else if (o.op === "remove") { if (row.change === "added") rows.delete(id); else Object.assign(row, {change: "removed", fields: undefined}); }
    }
    return {steps: steps.map(s => ({...brief(s), needs: s.needs})), summary: P.summarize(ops), objects: page([...rows.values()], a)};
  }
  const READS = {get_context: getContext, find_objects: findObjects, inspect_part: inspectPart, inspect_net: inspectNet, run_drc: runDrc, run_erc: runErc, show_picture: showPicture,
    find_parts: a => call("find_parts", pick(a, "query", "match", "sources", "placeable_only", "limit", "offset"))};

  // ---------------------------------------------------------------- changes
  // Each answers {parts, nets} for the title, ids: the parts it was asked about, and notes.
  const text = v => typeof v === "string" ? v : v?.message || v?.text || JSON.stringify(v);
  function moveParts({parts, document_id, ...one}) {
    const p = seen(), names = [], ids = [];
    const changes = (parts || [one]).map(({component, x, y, dx, dy, rotation, side, document_id: on = document_id}) => {
      const {part} = partOf(p, component, on), row = {component_id: part.id};
      if ([x, dx, y, dy, rotation, side].every(v => v == null)) refuse("Say where " + part.ref + " goes: x and y, dx and dy, rotation or side.");
      if (x != null || dx) row.x = x ?? round(part.x + dx);
      if (y != null || dy) row.y = y ?? round(part.y + dy);
      if (rotation != null) row.angle = rotation;
      if (side != null) row.layer = side;
      names.push(part.ref); ids.push(part.id);
      return row;
    });
    return {parts: names, ids, notes: command("edit_components", {changes}).warnings};
  }
  const FIELDS = ["width", "layer", "net", "diameter", "drill", "size", "text", "name", "x", "y", "angle"];
  const PART_FIELDS = ["ref", "value", "parameters", "dnp", "x", "y", "angle", "mirror", "layer", "refAt", "valueAt", "designator_placement", "designator_height", "show_ref", "show_value"];
  function setValues({changes, document_id}) {
    const p = seen(), rows = [], others = [], names = [], ids = [];
    for (const {object, component_id, designator, id = object ?? component_id ?? designator, document_id: on = document_id, ...fields} of changes || []) {
      if (!Object.keys(fields).length) refuse("Say what to change of " + id + ".");
      const doc = documentOf(p, on, d => holds(d, id) || d.items.some(i => i.id === id), "Nothing in the project is called " + id + "."), item = doc.items.find(i => i.id === id) || A.findPart(doc, id);
      names.push(nameOf(item)); ids.push(item.id);
      const known = item.kind === "part" ? PART_FIELDS : FIELDS, odd = Object.keys(fields).filter(k => !known.includes(k));
      if (odd.length) refuse("set_values cannot change " + odd.join(", ") + " of a " + item.kind + ". It changes " + known.join(", ") + ".");
      if (item.kind === "part") { rows.push({component_id: item.id, ...fields}); continue; }
      if (fields.layer) fields.layer = WaffleLayers.key(fields.layer) ?? refuse("No layer is called " + fields.layer + ".");
      others.push({doc: doc.id, id: item.id, fields});
    }
    if (!ids.length) refuse("Name what to change.");
    const notes = rows.length ? command("edit_components", {changes: rows}).warnings || [] : [];
    if (others.length) edit(q => {
      const defs = defsOf(q);
      for (const o of others) for (const [key, value] of Object.entries(o.fields)) {
        const r = WafflePCBEdit.applyField(q.documents.find(d => d.id === o.doc), q, [o.id], key, value, defs);
        if (r.skipped.length) refuse(r.skipped[0].reason);
        notes.push(...r.notes);
      }
      A.validate(q, {normalize: false});
    });
    return {parts: names, ids, notes};
  }
  function deleteObjects(a) {
    const was = seen(), {removed} = call("delete_items", pick(a, "ids", "designators", "document_id", "where", "expect_count", "all_documents"));
    const ids = removed.map(r => r.id), gone = new Set(ids);
    return {parts: was.documents.flatMap(d => d.items.filter(i => gone.has(i.id)).map(nameOf)), ids};
  }
  const endsOf = (p, a) => [a.from, a.to].filter(e => e?.component != null).map(e => partOf(p, e.component, a.document_id).part.id);
  function routeConnection(a) {
    const p = seen(), ids = endsOf(p, {...a, document_id: a.document_id ?? A.boardSelection(p, {}).board?.id}), r = call("route", pick(a, "from", "to", "net", "layer", "width", "document_id", "room", "corridor", "time_limit_ms"));
    return {nets: [r.net], ids, notes: [r.tracks + " tracks and " + r.vias + " vias, " + r.length + " mm."]};
  }
  function autorouteNets(a) {
    const r = call("autoroute", pick(a, "nets", "components", "layers", "strategy", "document_id", "time_limit_ms"));
    const lost = r.failures.map(f => f.net + ", " + f.from + " to " + f.to + ": " + f.reason + ".");
    if (!r.tracks && !r.vias && !r.modified) refuse(r.connections ? "No connection could be routed. " + lost.join(" ") : "These nets have no open connection.");
    return {nets: a.nets || [], ids: [], notes: [r.routed + " of " + r.connections + " connections are routed.", ...lost, ...r.notes]};
  }
  function placePart(a) {
    const r = call("place_part_v2", {...a, ...(a.sheet == null && a.document_id != null && {sheet: a.document_id}), document_id: undefined}), {ref, label} = r.untrusted_design_text;
    return {parts: [label || ref], ids: [], notes: r.untrusted_design_text.warnings};
  }
  function connectPins(a) {
    const p = seen(), ids = (a.pins || []).filter(x => x.designator).flatMap(x => p.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part" && up(i.ref) === up(x.designator)).map(i => i.id)));
    const {untrusted_design_text: t} = call("connect", {...pick(a, "net", "pins", "style", "stub", "allow_join", "power_style"), sheet: a.sheet ?? a.document_id});
    return {nets: [t.net], ids, notes: [...(t.warnings || []), ...(t.conflicts || []).map(c => c.designator + " pin " + c.pin + (c.net ? " is on " + c.net : " is on no net") + ", not on " + t.net + ".")]};
  }
  function updateBoard(a) {
    const r = call("update_pcb", pick(a, "document_id", "scope", "only", "exclude", "remove_extras", "remove_rooms", "rooms")), t = r.untrusted_design_text;
    if (r.error) refuse(r.error);
    if (t.component_review?.pending) refuse("The update needs decisions about replaced parts. The user makes them in Update PCB from schematic.");
    if (!r.applied) refuse("The board already agrees with the schematic.");
    return {ids: [], notes: [...(r.failed ? [r.failed + " of " + r.changes + " changes could not be made."] : []), ...t.issues.map(text)]};
  }
  function pourCopper({document_id, polygon_ids, settings, net, layer, points, name, action}) {
    if (polygon_ids || action) {
      if (!settings && !["shelve", "restore", "move_up", "move_down"].includes(action)) refuse("Say what to change of the pour (settings). Its copper is refilled without a step.");
      const {pours} = call("pour", {document_id, polygon_ids, settings, action: action || "list"});
      return {nets: pours.filter(r => !polygon_ids || polygon_ids.includes(r.id)).map(r => r.net), ids: polygon_ids || []};
    }
    const board = documentOf(seen(), document_id, d => d.kind === "pcb", "The project has no board.");
    if (board.kind !== "pcb") refuse(board.name + " is not a board.");
    const known = new Set(board.items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]));
    if (!net || !known.has(net)) refuse(net ? "The board has no net " + net + "." : "Name the net of the pour.");
    const outline = points || board.outline;
    if (!(outline?.length >= 3)) refuse("Give the outline of the pour as points: the board has none.");
    let id;
    edit(p => {
      const doc = p.documents.find(d => d.id === board.id), defs = defsOf(p);
      const on = WaffleStackup.layerNames(doc, defs).read(layer || "Top");
      const {item, why} = WafflePolygonPour.place(doc, defs, outline, {layer: on, net, ...(name && {name})}, {project: p});
      if (why) refuse("The pour makes no copper: " + why);
      id = item.id;
    });
    if (settings) call("pour", {document_id: board.id, polygon_ids: [id], settings, action: "list"});
    return {nets: [net], ids: []};
  }
  function stitchVias(a) {
    const board = documentOf(seen(), a.document_id, d => d.kind === "pcb", "The project has no board.");
    if (board.items.some(i => i.kind === "polygon")) call("pour", {document_id: board.id, action: "repour_stale"});   // stitching stands on the copper
    const r = command("via_fence", {kind: "area", ...pick(a, "kind", "net", "source", "params", "name", "fence_ids", "ids"), document_id: board.id, action: a.action || "place", repour: false});
    if (!r.added && !r.removed) refuse("No via fits there" + (r.stats?.candidates ? ": " + r.stats.skipped + " places were tried." : "."));
    return {nets: r.fences.map(f => f.net), ids: [], notes: [r.added + " vias added" + (r.removed ? ", " + r.removed + " removed" : "") + (r.stats?.skipped ? ", " + r.stats.skipped + " places skipped." : ".")]};
  }
  const CHANGES = {move_parts: moveParts, set_values: setValues, delete_objects: deleteObjects, route_connection: routeConnection, autoroute_nets: autorouteNets, place_part: placePart,
    connect_pins: connectPins, update_board: updateBoard, pour_copper: pourCopper, stitch_vias: stitchVias};

  // The problems of what the step touched, counted against the open design. A large document is checked when asked for.
  function problems(documents) {
    const p = seen(), docs = p.documents.filter(d => documents.includes(d.id)), board = docs.find(d => d.kind === "pcb");
    if (docs.some(d => d.items.length > CHECKED)) return null;
    const r = board ? runDrc({document_id: board.id, limit: 1}) : docs.some(d => d.kind === "schematic") ? runErc({}) : null;
    if (r?.complete === false) followed.push("Not everything could be checked. " + (board ? "run_drc" : "run_erc") + " says what.");
    return r && {introduced: r.introduced.total, resolved: r.resolved.total, open: r.open.total};
  }
  function change(tool, args, serial) {
    const base = D.base(), was = D.design();
    try {
      const did = CHANGES[tool](args), ops = made(was, D.design()), total = list.reduce((n, s) => n + s.ops.length, ops.length);
      if (!ops.length) refuse("This changes nothing in the design.");
      if (total > MAX_OPS) refuse("A draft holds at most " + MAX_OPS + " changes, and this would make " + total + ". Hand over what is ready first, or change less at once.");
      const step = {id: "s" + (serial + 1), title: WaffleDraftTitles.title(tool, {parts: did.parts, nets: did.nets, count: did.ids.length || ops.length}), tool, needs: needs(tool, ops, did.ids, list, D.design()), ops};
      const said = brief(step), found = problems(said.documents), notes = [...(did.notes || []), ...new Set(followed)].filter(Boolean).map(text).slice(0, 20);
      if (!found) notes.push("The document is large. Check it with run_drc or run_erc.");
      list = [...list, step];
      return {step: said, ...(notes.length && {notes}), ...(found && {problems: found})};
    } catch (error) { D.hold(base, was === base ? null : was); throw error; }
  }

  function work({stamp, next, serial = 0, steps, shaped: models = false, tool, args = {}}, project, progress) {
    const fresh = held !== stamp;
    if (fresh && !steps) return {missing: true};
    if (fresh) { list = steps; held = null; }
    const sent = list, {include_locked, plan, mode, ...given} = args;   // locks, plans and writing are not the agent's to choose
    shaped = models; hear = progress; followed = [];
    const answer = said => { held = list === sent ? stamp : next; return {answer: said, ...(list !== sent && {steps: list})}; };
    try {
      if (tool === "compare_draft") return {answer: {...compare(list, project(), given), untrusted_design_text: true}};
      if (tool === "undo_step") {
        const {first, gone, left} = undo(list, given), out = answer({step: brief(first), undone: gone.map(({id, title}) => ({id, title}))});
        // The step is gone in any case. Another one can keep the rest from fitting, and is the next to take back.
        out.steps = list = left; held = null;
        try { out.steps = list = settle(project(), left); held = next; } catch (error) { if (!plain(error)) throw error; out.answer.notes = [error.message]; }
        return out;
      }
      if (!Object.hasOwn(READS, tool) && !Object.hasOwn(CHANGES, tool)) refuse("The draft has no tool " + tool + ".");
      if (fresh) { list = settle(project(), list); held = stamp; }
      return answer(Object.hasOwn(READS, tool) ? {untrusted_design_text: true, ...READS[tool](given)} : change(tool, given, serial));
    } catch (error) {
      if (error.shapes || list !== sent) held = null;   // the page was not told of these steps
      if (error.shapes) return {shapes: true};
      if (plain(error)) error.refused = true;
      throw error;
    } finally { hear = null; }
  }
  return Object.freeze({work, MAX_OPS});
})();
