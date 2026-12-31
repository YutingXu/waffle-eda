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
//     ways the board draws it (its lines, texts and 3D models; the lands are the same), when there is more than one;
//     beside: {ref, fields}: a part of the component that has this one's identity, and the fields in which they differ
//   content(def)     -> one text for copies of the same component: symbol, fields and lands, not where it came from,
//                       how far it is approved, or how its outline is drawn
//   fresh({model, provenance}, existing) -> {library, report}: the components that a project library has not
//   compare(library, rows, find) -> Map(id -> {state: "new" | "same" | "different", id}) against what find(id) gives
globalThis.WaffleLibraryHarvest = (() => {
  const A = Waffle, Pairing = WaffleLibraryPairing, Store = WaffleLibraryStore;
  const identity = (...key) => "part-" + Store.sha256(JSON.stringify(key)).slice(0, 24);
  const bare = (k, v) => k === "nativeId" || k === "nativeIdOwner" ? undefined : v;
  // The prefix follows the designator of each part, so it does not tell components apart.
  const fields = ({footprint, footprintName, footprintModels, prefix, category, source, sourceName, state, verified, releaseNote, ...def}) => Store.contentHash(JSON.parse(JSON.stringify(def, bare)));
  const key = (hash, def, footprint) => JSON.stringify([hash, footprint?.name || def.footprintName || "", footprint ? Pairing.lands(footprint) : ""]);
  const content = def => key(fields(def), def, def.footprint);
  const differing = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !["id", "prefix", "source"].includes(k) &&
    (k === "footprint" ? Pairing.lands(a[k]) !== Pairing.lands(b[k]) : JSON.stringify(a[k]) !== JSON.stringify(b[k])));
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
    fp.bodies3d?.forEach((body, i) => { body.sourceRecord = "waffle/body/" + i; });
    return fp;
  }
  const drawing = ({item, def}) => JSON.stringify([def.footprint.shapes.length, (item.bodies3d || []).map(b => [b.type, b.identifier || ""])]);
  // The placement to take the footprint from: one with 3D models, and that lies as the library has it.
  const rank = ({item}) => (item.bodies3d?.length ? 4 : 0) + (item.layer !== "Bottom" ? 2 : 0) + (Number(item.angle || 0) % 360 ? 0 : 1);

  function harvest(project) {
    const defs = new Map(project.library.map(d => [d.id, d])), drawn = A.pcbMirror.libraryDrawings(project);
    const hashOf = new Map(project.documents.map(d => [d.sourceName, d.sourceSha256]));
    const sheets = new Map(), used = new Set(), groups = new Map(), hashes = new Map();
    for (const doc of project.documents) if (doc.kind === "schematic") for (const item of doc.items) {
      const def = item.kind === "part" && defs.get(item.def);
      if (def?.symbol && !sheets.has(item.link)) sheets.set(item.link, {ref: item.ref, def});
    }
    const fieldsOf = def => { let h = hashes.get(def.id); if (h === undefined) hashes.set(def.id, h = fields(def)); return h; };
    function add(ref, base, placed) {
      const id = key(fieldsOf(base), base, placed && drawn(placed.def).footprint);
      let g = groups.get(id);
      if (!g) groups.set(id, g = {id, base, placed, symbol: !!base.symbol, refs: new Set(), drawings: new Set()});
      else if (placed && rank(placed) > rank(g.placed)) g.placed = placed;
      if (placed) g.drawings.add(drawing(placed));
      g.refs.add(ref);
    }
    let parts = 0;
    for (const board of project.documents) if (board.kind === "pcb") for (const item of board.items) {
      const def = item.kind === "part" && defs.get(item.def);
      if (!def?.footprint) continue;
      parts++; used.add(item.link);
      add(item.ref, sheets.get(item.link)?.def || def, {board, item, def});
    }
    for (const [link, {ref, def}] of sheets) if (!used.has(link)) { parts++; add(ref, def); }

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
      rows.push({id: own.id, ids, refs, ...(other && {beside: {ref: other.ref, fields: differing(def, other.def)}}), ...(g.drawings.size > 1 && {drawings: g.drawings.size}),
        ...(missing ? {missing, noPad: [], noPin: []} : Pairing.difference(Pairing.pinsOf(own), Pairing.padsOf(footprint), own.pinMap))});
    }
    return {library, report: {parts, rows}};
  }
  async function compare(library, rows, find) {
    const out = new Map();
    for (const [i, def] of library.entries()) {
      const mine = content(def), found = await Promise.all(rows[i].ids.map(find)), same = found.find(d => d && content(d) === mine);
      out.set(def.id, same ? {state: "same", id: same.id} : {state: found[rows[i].ids.indexOf(def.id)] ? "different" : "new", id: def.id});
    }
    return out;
  }
  // The components that a project library has not, reported as the pairs of library files are: one that is there is
  // left out, and one with a taken ID takes its other.
  function fresh({model, provenance: {pairing: {rows}}}, existing) {
    const known = new Map(existing.map(d => [d.id, d])), count = f => rows.filter(f).length;
    const library = model.library.flatMap((def, i) => {
      const mine = content(def), there = rows[i].ids.map(id => known.get(id));
      if (there.some(d => d && content(d) === mine)) return [];
      return [there[rows[i].ids.indexOf(def.id)] ? {...def, id: rows[i].ids.find((id, at) => !there[at]) || A.id()} : def];
    });
    const mismatches = rows.map((r, i) => ({...r, name: model.library[i].name})).filter(r => r.noPad.length || r.noPin.length);
    return {library, report: {paired: count(r => !r.missing), symbolOnly: count(r => r.missing === "footprint"), footprintOnly: count(r => r.missing === "symbol"),
      skipped: rows.length - library.length, mismatches, unmatched: [], ambiguous: [], notes: mismatches.map(r => r.name + " (" + r.refs[0] + "): " +
        [r.noPad.length && "pins without pads " + r.noPad.join(", "), r.noPin.length && "pads without pins " + r.noPin.join(", ")].filter(Boolean).join("; ") + ".")}};
  }
  return Object.freeze({harvest, content, compare, fresh});
})();
