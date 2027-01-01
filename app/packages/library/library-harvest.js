"use strict";
if (typeof require === "function") {
  if (!globalThis.WaffleBodyModels) require("../../kernel/model/body-models.js");
  if (!globalThis.WaffleLibraryPairing) require("./library-pairing.js");
  if (!globalThis.WaffleLibraryStore) require("./library-store.js");
}
// The components a design uses, each as one library part: the symbol of its sheets joined to the footprint and 3D
// models of its board. An imported design has them apart, with a footprint for every placement. Headless: the import
// worker runs it on a design read for this alone (translator-adapters.js, role "harvest"), so it may take the design apart.
//
//   harvest(project) -> {library, report: {parts, rows: [{id, ids, refs, noPad, noPin, missing?, drawings?, beside?}]}}
//     ids: the component's identity, and the one it has beside a different component of that identity; id is one of them
//     noPad, noPin: pins without a pad and pads without a pin; missing: "footprint" or "symbol"; drawings: how many
//     ways the board draws it (its lines, 3D models, solder mask and paste; the lands are the same), when more than one;
//     beside: {ref, fields}: a part of the component that has this one's identity, and the fields in which they differ
//   content(def)     -> one text for copies of the same component: symbol, fields and lands, not where it came from,
//                       how far it is approved, or how its outline is drawn
//   fresh({model, provenance}, existing) -> {library, report}: the components that a project library has not
//   compare(library, rows, find) -> Map(id -> {state: "new" | "same" | "different" | "unread", id, there?, like?, fields?, message?})
//                       against what find(id) gives: the ID to save it with, the component it would replace, or one there
//                       that is this or its namesake with changes, and the fields in which they differ
//   remarks(row, at) -> [text], in words, what of a component differs from the library's (at: of compare), from another of its
//                       name and between its placements
globalThis.WaffleLibraryHarvest = (() => {
  const A = Waffle, Pairing = WaffleLibraryPairing, Store = WaffleLibraryStore;
  const identity = (...key) => "part-" + Store.sha256(JSON.stringify(key)).slice(0, 24);
  const bare = (k, v) => k === "nativeId" || k === "nativeIdOwner" ? undefined : v;
  // The prefix follows the designator of each part, so it does not tell components apart.
  const APART = new Set(["footprint", "footprintName", "footprintModels", "prefix", "category", "source", "sourceName", "state", "verified", "releaseNote"]);
  const fields = (def, names = Object.keys(def)) => Store.contentHash(JSON.parse(JSON.stringify(Object.fromEntries(names.filter(k => !APART.has(k)).map(k => [k, def[k]])), bare)));
  // A board sets the solder mask and paste of its own pads, so its parts are one component however they have those.
  const COPPER = {openings: false};
  const key = (hash, def, footprint, o) => JSON.stringify([hash, footprint?.name || def.footprintName || "", footprint ? Pairing.lands(footprint, o) : ""]);
  const content = def => key(fields(def), def, def.footprint);
  const differing = (a, b, o) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k =>
    k === "footprint" ? key("", a, a[k], o) !== key("", b, b[k], o) : fields(a, [k]) !== fields(b, [k]));
  // What a component saved over another changes there: also what does not tell components apart.
  const around = ({footprint, prefix, category}, k) => Store.contentHash(JSON.parse(JSON.stringify({prefix: {prefix}, category: {category}, drawing: {footprint: {...footprint, pads: []}}}[k], bare)));
  const replaced = (a, b) => [...differing(a, b), ...["prefix", "category", "drawing"].filter(k => around(a, k) !== around(b, k))];
  // A component is known by the library entry it was placed from, what it is ordered by and its footprint. It keeps the
  // ID, so its later versions are revisions of it.
  const idOf = def => identity(def.source.library || "", def.source.entry, def.value, A.partParameters.fieldOf(A.partParameters.parameters(null, def)).mpn, def.footprint?.name || def.footprintName || "");

  // What a placement gave its footprint, which the library's has not.
  const PLACED = ["net", "locked", "sourceRecord", "shapeRecord", "sourceDrillTool", "sourceTextBox", "nativeId", "nativeIdOwner"];
  function footprintOf({board, item, def}, drawn) {
    const fp = A.clone(drawn({...def, footprint: {...def.footprint, ...(item.height > 0 && {height: item.height}), ...(item.bodies3d?.length && {bodyModelVersion: 1, bodies3d: item.bodies3d})}}).footprint);
    const models = WaffleBodyModels.of([item], board);
    if (models.length) fp.bodyModels = models;
    for (const row of [...fp.pads, ...fp.shapes, ...(fp.bodies3d || [])]) for (const field of PLACED) delete row[field];
    // Altium closes a pad's paste with a negative expansion. In a library that is a mistake unless the pad says it is meant.
    for (const p of fp.pads) if (p.pasteExpansion * 2 <= -Math.min(p.w, p.h)) p.noPaste = true;
    fp.bodies3d?.forEach((body, i) => { body.sourceRecord = "waffle/body/" + i; });
    return fp;
  }
  const drawing = ({item}, footprint) => JSON.stringify([Pairing.lands(footprint), footprint.shapes.length, (item.bodies3d || []).map(b => [b.type, b.identifier || ""])]);
  // The placement to take the footprint from: one with 3D models, and that lies as the library has it.
  const rank = ({item}) => (item.bodies3d?.length ? 4 : 0) + (item.layer !== "Bottom" ? 2 : 0) + (Number(item.angle || 0) % 360 ? 0 : 1);

  function harvest(project) {
    const defs = new Map(project.library.map(d => [d.id, d])), drawn = A.pcbMirror.libraryDrawings(project);
    const hashOf = new Map(project.documents.map(d => [d.sourceName, d.sourceSha256]));
    const onBoard = new Set(project.documents.flatMap(d => d.kind === "pcb" ? d.items.filter(i => i.kind === "part").map(i => JSON.stringify([i.link, i.ref])) : []));
    const sheets = new Map(), used = new Set(), groups = new Map(), hashes = new Map();
    // Parts of a copied sheet have one link between them, so a part is known by its designator too. Its first gate says
    // what it is.
    for (const doc of project.documents) if (doc.kind === "schematic") for (const item of doc.items) {
      const def = item.kind === "part" && defs.get(item.def), gate = item.part || 1;
      if (!def?.symbol) continue;
      if (!sheets.has(item.link)) sheets.set(item.link, new Map());
      const parts = sheets.get(item.link), other = parts.get(item.ref);
      if (!other || gate < other.gate) parts.set(item.ref, {ref: item.ref, def, gate});
    }
    // What the sheets have for a part of the board. A channel's part has a designator of its own there: then it is any
    // part of that link that is not on the board itself, when they are all the same component.
    function drawnAs({link, ref}) {
      const parts = sheets.get(link), own = parts?.get(ref), all = own ? [own] : [...parts?.values() || []].filter(p => !onBoard.has(JSON.stringify([link, p.ref])));
      if (all.some(p => fieldsOf(p.def) !== fieldsOf(all[0].def))) return null;
      for (const p of all) used.add(p);
      return all[0]?.def;
    }
    const fieldsOf = def => { let h = hashes.get(def.id); if (h === undefined) hashes.set(def.id, h = fields(def)); return h; };
    function add(ref, base, placed) {
      const footprint = placed && drawn(placed.def).footprint, id = key(fieldsOf(base), base, footprint, COPPER);
      let g = groups.get(id);
      if (!g) groups.set(id, g = {id, base, placed, symbol: !!base.symbol, refs: new Set(), drawings: new Set()});
      else if (placed && rank(placed) > rank(g.placed)) g.placed = placed;
      if (placed) g.drawings.add(drawing(placed, footprint));
      g.refs.add(ref);
    }
    let parts = 0;
    for (const board of project.documents) if (board.kind === "pcb") for (const item of board.items) {
      const def = item.kind === "part" && defs.get(item.def);
      if (!def?.footprint) continue;
      parts++;
      add(item.ref, drawnAs(item) || def, {board, item, def});
    }
    for (const drawn of sheets.values()) for (const part of drawn.values()) if (!used.has(part)) { parts++; add(part.ref, part.def); }

    // Two different components may answer to one identity. The one with the most parts has the plain ID.
    const taken = new Map(), library = [], rows = [];
    for (const g of [...groups.values()].sort((a, b) => b.refs.size - a.refs.size || (a.id < b.id ? -1 : 1))) {
      const {footprintModels, sourceName, ...base} = A.clone(g.base), footprint = g.placed && footprintOf(g.placed, drawn), board = g.placed?.board;
      const from = footprint && {kind: "altium-pcbdoc", file: board.sourceName, ...(board.sourceSha256 && {sha256: board.sourceSha256}), entry: footprint.name};
      const def = {...base, category: "Imported components", state: "draft", source: {...(base.source ? {...base.source, ...(hashOf.get(base.source.file) && {sha256: hashOf.get(base.source.file)})} : {...from, entry: base.name}), ...(g.symbol && from && {footprint: from})},
        ...(footprint && {footprint, footprintName: footprint.name})};
      const plain = idOf(def), ids = [plain, identity(plain, g.id)], other = taken.get(plain), own = {...def, id: ids[other ? 1 : 0]}, refs = [...g.refs].sort((a, b) => a.localeCompare(b, undefined, {numeric: true})), missing = !footprint ? "footprint" : !g.symbol ? "symbol" : null;
      if (!other) taken.set(plain, {def, ref: refs[0]});
      library.push(own);
      rows.push({id: own.id, ids, refs, ...(other && {beside: {ref: other.ref, fields: differing(def, other.def, COPPER)}}), ...(g.drawings.size > 1 && {drawings: g.drawings.size}),
        ...(missing ? {missing, noPad: [], noPin: []} : Pairing.difference(Pairing.pinsOf(own), Pairing.padsOf(footprint), own.pinMap))});
    }
    return {library, report: {parts, rows}};
  }
  // found[i]: what the library has under each of rows[i].ids. An ID under which it has another of these components is
  // not free for this one. Nor is the plain one when two of these answer to it and the library's is neither as it is:
  // nobody can tell which of them it was.
  function match(library, rows, found) {
    const same = library.map((def, i) => { const mine = content(def); return rows[i].ids.find((id, at) => found[i][at] && content(found[i][at]) === mine); });
    const held = new Set(same.filter(Boolean)), shared = new Set(rows.filter(r => r.beside).map(r => r.ids[0]));
    return library.map((def, i) => {
      if (same[i]) return {state: "same", id: same[i]};
      const [plain, second] = rows[i].ids, [first, own] = found[i], like = held.has(plain) ? null : first;
      const id = held.has(plain) || like && shared.has(plain) ? second : def.id, there = id === plain ? first : own;
      return there ? {state: "different", id, there, fields: replaced(def, there)} : {state: "new", id, ...(like && {like, fields: differing(def, like)})};
    });
  }
  async function compare(library, rows, find) {
    const looked = await Promise.all(rows.map(r => Promise.allSettled(r.ids.map(find))));
    const states = match(library, rows, looked.map(row => row.map(r => r.value))), out = new Map();
    for (const [i, def] of library.entries()) {
      const failed = states[i].state !== "same" && looked[i].find(r => r.status === "rejected");
      out.set(def.id, failed ? {state: "unread", id: states[i].id, message: failed.reason.message} : states[i]);
    }
    return out;
  }
  const FIELD = {footprint: "footprint pads", drawing: "footprint drawing or 3D model", schDrawing: "symbol drawing", componentKind: "component type", prefix: "designator prefix"};
  const differ = fields => {
    const named = fields.map(k => FIELD[k] || k.replace(/[A-Z]/g, c => " " + c.toLowerCase())), all = named.slice(0, -1).join(", ") + (named.length > 1 ? " and " : "") + named.at(-1);
    return all[0].toUpperCase() + all.slice(1) + (named.length > 1 || /s$/.test(all) ? " differ" : " differs");
  };
  const remarks = (row, at) => [at?.fields?.length && differ(at.fields), row.beside?.fields.length && differ(row.beside.fields) + " from " + row.beside.ref + "'s",
    row.drawings && "Drawn in more than one way on the board; one is added"].filter(Boolean);
  // The components that a project library has not, reported as the pairs of library files are: one that is there is
  // left out, and one with a taken ID takes its other.
  function fresh({model, provenance: {pairing: {rows}, notes}}, existing) {
    const known = new Map(existing.map(d => [d.id, d])), count = f => rows.filter(f).length;
    const states = match(model.library, rows, rows.map(r => r.ids.map(id => known.get(id))));
    const library = model.library.flatMap((def, i) => states[i].state === "same" ? [] :
      [{...def, id: states[i].there ? rows[i].ids.slice(rows[i].ids.indexOf(states[i].id) + 1).find(id => !known.has(id)) || A.id() : states[i].id}]);
    const all = rows.map((r, i) => ({...r, name: model.library[i].name})), mismatches = all.filter(r => r.noPad.length || r.noPin.length);
    const said = [...mismatches.map(r => [r, Pairing.mismatches(r)]), ...all.map(r => [r, remarks(r)])].filter(([, said]) => said.length).map(([r, said]) => r.name + " (" + r.refs[0] + "): " + said.join(". ") + ".");
    return {library, report: {paired: count(r => !r.missing), symbolOnly: count(r => r.missing === "footprint"), footprintOnly: count(r => r.missing === "symbol"),
      skipped: rows.length - library.length, mismatches, unmatched: [], ambiguous: [], notes: [...(notes || []), ...said]}};
  }
  return Object.freeze({harvest, content, compare, fresh, remarks});
})();
