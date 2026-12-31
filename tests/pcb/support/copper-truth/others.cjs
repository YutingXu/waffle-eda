"use strict";
// Relation 4: every other consumer of copper sees the copper the board has, or says why not. Three kinds of question:
// boards that are physically equal get equal answers from an analysis; a design exported and read back still has its
// copper; and looking at a board, or passing it without its project, does not change what it is.
const H = require("./host.cjs"), Ref = require("./reference.cjs"), R = require("./relations.cjs");
const G = globalThis, copyOf = p => { const q = JSON.parse(JSON.stringify(p)); G.WaffleSignals?.attach(q); return q; };
const live = i => i.kind === "polygon" && !i.cutout && !i.shelved;

// ---------------------------------------------------------------- the analyses, as an agent asks for them
const ends = d => { const m = new Map(); for (const i of d.items) if (i.def === "one") { const n = i.pinNets[1]; m.set(n, [...(m.get(n) || []), i.ref]); } return [...m].filter(([, refs]) => refs.length === 2); };
const ANALYSES = {
  "drop analysis": p => ["pdn_analyze", {setups: ends(H.boardOf(p)).map(([net, [a, b]]) => ({net, voltage: 3.3, source: {ref: a}, loads: [{ref: b, current: 1}]}))}],
  "signal integrity": () => ["si_analysis", {}],
  "current capacity": p => ["current_capacity_check", {currents: Object.fromEntries([...new Set(H.boardOf(p).items.filter(i => i.kind === "track" && i.net).map(i => [i.net, 1]))]), max_rise: 10}],
  "via stubs": () => ["via_stubs", {}],
  "manufacturing check": () => ["dfm_check", {preset: "jlcpcb-2l"}], // (on any layer count, a strip under 0.05 mm is a sliver)
  "temperature map": p => ["thermal_map", {power: Object.fromEntries(H.boardOf(p).items.filter(i => i.def === "one").map(i => [i.ref, .5])), pitch: 1}],
};
const VOLATILE = new Set(["ms", "context_ms", "document_id", "elapsed", "examined", "stats", "phases", "iterations", "total"]);
const answers = new WeakMap(); // one answer for a board, however many boards it is held against
function ask(p, name) {
  if (!answers.has(p)) answers.set(p, {});
  const [op, args] = ANALYSES[name](p), all = answers.get(p);
  // (without a net to feed or a part to heat there is nothing to ask, and both refuse)
  return all[name] ??= [args.setups, args.power].some(x => x && !Object.keys(x).length) ? {} : H.mcp(p, op, args).result;
}
// Where two answers differ, or null: numbers within 1 % (or 0.01) are the same.
function differ(a, b, at = "") {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= Math.max(.01, .01 * Math.max(Math.abs(a), Math.abs(b))) ? null : `${at}: ${a}, then ${b}`;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b ? null : `${at}: ${String(JSON.stringify(a)).slice(0, 80)}, then ${String(JSON.stringify(b)).slice(0, 80)}`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!VOLATILE.has(k)) { const d = differ(a[k] ?? null, b[k] ?? null, at + "/" + k); if (d) return d; }
  return null;
}
const said = r => JSON.stringify([r.notes, r.warnings, (r.results || []).map(x => [x.notes, x.error])]);

// Boards that are physically the same as p: [what was done, the analyses it holds for, the board, p when it is another].
function equals(v) {
  const list = [], {p, d} = v, without = drop => { const q = copyOf(p), e = H.boardOf(q); e.items = e.items.filter(i => !drop.has(i.id)); H.keepCopper(e, r => !drop.has(r.polygon)); return q; };
  const all = Object.keys(ANALYSES), shelved = d.items.filter(i => i.kind === "polygon" && i.shelved), filled = new Set(v.stored.map(r => r.id));
  if (shelved.length) list.push(["a shelved pour is taken away", all, without(new Set(shelved.map(i => i.id)))]);
  // Any other pour hides what one shelved pour does to the heat a track sheds, so that is asked of a board without them.
  const lone = q => { const e = H.boardOf(q); e.items = e.items.filter(i => !live(i)); H.keepCopper(e, () => false); return q; };
  if (shelved.length) list.push(["a shelved pour, the only one, is taken away", ["current capacity"], lone(without(new Set(shelved.map(i => i.id)))), lone(copyOf(p))]);
  // A Plane layer nobody drew is solid copper but for its cutouts: one cutout on its layer, or on every layer.
  const plane = d.items.find(i => i.powerPlane);
  const cut = layer => {
    const q = without(new Set([plane.id])), at = plane.points[0], box = (a, b) => [[a, a], [b, a], [b, b], [a, b]].map(([x, y]) => [at[0] + x, at[1] + y]);
    H.boardOf(q).items.push({id: "cut", kind: "polygon", cutout: true, layer, points: box(3, 7), closed: true, width: 0}, {id: "over", kind: "track", net: "OVER", layer: "Top", width: .3, points: [[at[0] + 1, at[1] + 5], [at[0] + 9, at[1] + 5]]});
    return q;
  };
  if (plane) list.push(["a cutout on every layer is written on the plane's own", ["signal integrity"], cut(plane.layer), cut("Multi")]);
  const empty = d.items.filter(i => live(i) && !i.powerPlane && !v.stale.has(i.id) && !filled.has(i.id));
  if (empty.length && !v.waits) list.push(["a pour that filled to nothing is taken away", all, without(new Set(empty.map(i => i.id)))]);
  const owned = new Set(d.items.filter(i => live(i) && !i.powerPlane && filled.has(i.id)).map(i => i.id));
  if (owned.size && !empty.length && !v.waits) {
    // (that a fill is hatched is a setting of its pour: signal integrity says so in a note)
    const hatched = d.items.some(i => owned.has(i.id) && i.fillMode === "hatched");
    const q = without(new Set()), e = H.boardOf(q); e.items = e.items.filter(i => !owned.has(i.id)); H.orphan(e, r => owned.has(r.polygon));
    list.push(["poured copper is kept without its pour", ["drop analysis", ...(hatched ? [] : ["signal integrity"]), "temperature map"], q]);
  }
  const none = d.items.filter(i => live(i) && !i.net);
  if (none.length && !v.waits) {
    const drop = new Set(none.map(i => i.id)), q = without(drop);
    const qStale = new Set(G.WaffleCopper.inspect(H.boardOf(q), H.defsOf(q), {project: q}).stale);
    if (qStale.size) {
      // Removing a higher-priority pour invalidates lower-priority pours' signatures; keep those pours' stored copper
      // ownerless on both sides so neither board is stale while the no-net pour is still present on one side only.
      const clean = side => { const b = copyOf(side), e = H.boardOf(b); e.items = e.items.filter(i => !qStale.has(i.id)); H.orphan(e, r => qStale.has(r.polygon)); return b; };
      list.push(["a pour of no net is taken away", ["signal integrity"], clean(q), clean(p)]);
    } else list.push(["a pour of no net is taken away", ["signal integrity"], q]);
  }
  // (a fill that takes copper without a pour off the board makes another board: relation 1 says that)
  if (v.waits) { const q = H.mcp(p, "pour", {action: "repour_stale"}).project, loose = d => (d.pcbDrawing?.pours || []).filter(r => r.polygon == null).length; if (loose(H.boardOf(q)) === loose(d)) list.push(["a pour that needs a fill is filled", all, q]); }
  return list;
}
// Boards that are not the same as p, and the analyses that have to see it: [what was done, the analyses, the board, p when it is another].
function unequals(v) {
  const list = [], {p, d} = v; if (v.waits) return list;
  const change = edit => { const q = copyOf(p); edit(H.boardOf(q)); return q; }, lives = new Map(d.items.filter(live).map(i => [i.id, i]));
  // The board with only the poured copper (and the pours) a test accepts.
  const keep = (copper, pour) => change(e => { e.items = e.items.filter(i => i.kind !== "polygon" || i.cutout || pour(i)); let n = 0; H.keepCopper(e, r => copper(r, n++)); });
  const ask = (what, names, q, of) => { if (!list.some(x => x[0] === what)) list.push([what, names, q(), of?.()]); };
  const warm = d.items.filter(i => i.def === "one"), fed = new Set(ends(d).map(([n]) => n)), tracks = d.items.filter(i => i.kind === "track" && i.net), vias = v.items.filter(t => t.what.endsWith("via"));
  for (const t of v.stored) if (t.id === null || lives.has(t.id)) {
    const [layer, [s]] = Object.entries(t.layers)[0], box = Ref.boxOf(s), what = t.id === null ? "a region without a pour" : "a pour", within = (x, y) => Ref.inRings(x, y, [s.rings[0]]);
    const mine = t.id === null ? (r, n) => n === t.n : r => r.polygon === t.id, gone = () => keep((r, n) => !mine(r, n), i => i.id !== t.id);
    const on = i => within(i.x, i.y) && (i.layer === layer || vias.some(h => h.net === t.net && h.layers[layer] && h.at[0] === i.x && h.at[1] === i.y));
    if (fed.has(t.net) && warm.filter(i => i.pinNets[1] === t.net && on(i)).length === 2) {
      ask(what + " that joins two parts is taken away", ["drop analysis", "temperature map"], gone);
      if (t.id === null && s.rings.length > 1) ask("the opening of a region without a pour is filled", ["drop analysis", "temperature map"], () => change(e => { e.pcbDrawing.pours[t.n] = G.WafflePCBPours.region([s.rings[0]], layer, t.net, {}); }));
    }
    const under = tracks.some(i => i.layer !== layer && i.net !== t.net && i.points.every(q => Ref.inRings(...q, s.rings)));
    if (under && t.net === "GND" && !v.b.inner) ask(what + " under a track is taken away", ["signal integrity"], gone);
    // Any other copper area hides what one does to the heat a track sheds.
    if (under && !v.b.plane) ask(what + " under a track, the only one, is taken away", ["current capacity"], () => keep(() => false, () => false), () => keep(mine, i => i.id === t.id));
    // (The stub report lists the vias of the board, not those of a footprint.)
    if (t.id !== null && t.net && vias.some(h => h.what !== "part's via" && h.net === t.net && h.hole.layers.includes(layer) && within(...h.at) && !v.items.some(o => o !== h && o.net === t.net && Ref.gapOf(o.layers[layer] || [], [h.hole.shape], 1) === 0)))
      ask(`the pours that join a via on ${layer.replace(/ .*/, "")} are taken away`, ["via stubs"], () => keep(r => r.net !== t.net || r.layer !== layer, i => i.net !== t.net || i.layer !== layer));
    if (!t.net && warm.some(i => i.layer === layer && within(i.x, i.y))) ask(what + " of no net round a warm part is taken away", ["temperature map"], gone);
    if (Math.min(box[2] - box[0], box[3] - box[1]) < .06) ask(`a sliver of ${t.id === null ? "copper without a pour" : "poured copper"} is taken away`, ["manufacturing check"], gone);
  }
  return list;
}
function analyses(v) {
  const fails = [], still = (k, x) => VOLATILE.has(k) ? undefined : x;
  for (const [what, names, q, p = v.p] of unequals(v)) for (const name of names) if (JSON.stringify(ask(p, name), still) === JSON.stringify(ask(q, name), still)) fails.push({relation: 4, consumer: name, says: "stays as it was when " + what, detail: ""});
  for (const [what, names, q, p = v.p] of equals(v)) for (const name of names) {
    const a = ask(p, name), detail = differ(a, ask(q, name));
    if (detail && !(what.includes("needs a fill") && /pour|copper|fill/i.test(said(a)))) fails.push({relation: 4, consumer: name, says: "changes when " + what, detail});
  }
  return fails;
}

// ---------------------------------------------------------------- the picture, the exports and the comparison
function drawn(v) {
  const {result, body} = H.mcp(v.p, "render", {format: "svg", airwires: false, width: 400}), rings = list => list.reduce((n, t) => n + Object.values(t.layers)[0][0].rings.length, 0);
  const paths = body.match(/<path[^>]*evenodd[^>]*>/g) || [], shown = v.stored.filter(t => t.id === null || v.copper.some(c => c.n === t.n && c.owner)), sure = shown.filter(t => !v.stale.has(t.id) && !v.late.has(t.id));
  const areas = paths.length, holes = paths.join("").match(/M/g)?.length || 0, waits = v.waits ? " while one needs a fill" : "";
  const says = areas < sure.length ? (areas ? "lacks some" : "lacks every") + " pour" + waits : areas > shown.length || v.gone.length && holes > rings(shown) ? "shows the copper of a " + R.names(v.gone.map(t => t.what)) : holes < rings(sure) ? "lacks openings of poured copper" : holes > rings(shown) ? "shows more openings than poured copper has" : null;
  if (!says || /pour|copper/i.test(JSON.stringify([result.notes, result.warnings]))) return [];
  return [{relation: 4, consumer: "picture", says, detail: `${areas} of ${sure.length} to ${shown.length} areas drawn with ${holes} of ${rings(sure)} to ${rings(shown)} outlines; ${JSON.stringify(result).slice(0, 200)}`}];
}

// The two that write the fill itself; the others give the outline of a pour and leave the fill to the program that reads it.
const FILLS = new Set(["KiCad", "Altium"]);
const FORMATS = {KiCad: ["kicad"], Altium: ["altium"], Eagle: ["eagle"], "EasyEDA Standard": ["easyeda", {edition: "standard"}], "EasyEDA Pro": ["easyeda", {edition: "pro"}]};
function exported(v, names = Object.keys(FORMATS)) {
  const fails = [], shot = G.WaffleImportExport.snapshot(v.p), least = o => { const xs = o.map(q => q[0]), ys = o.map(q => q[1]); return [Math.min(...xs), Math.min(...ys)]; };
  for (const name of names) {
    const [id, options = {}] = FORMATS[name], out = G.WaffleTranslators.export(id, shot, options);
    const rows = (out.report.kinds || []).flatMap(k => k.references.filter(r => r.status !== "kept").map(r => k.kind + ": " + (r.reason || r.status))), notes = JSON.stringify([rows, out.details?.notes, out.report.notes]);
    const refused = i => (out.report.kinds || []).some(k => k.references.some(r => r.status === "dropped" && r.source?.object?.includes(i.id)));
    const back = G.WaffleTranslators.import(out.files.map(f => ({name: f.name, bytes: f.bytes || new TextEncoder().encode(f.text)})), {name: "Back", source_rules: "use"}).model;
    const d = back.documents.find(x => x.kind === "pcb"), [ax, ay] = least(v.b.outline), [bx, by] = least(d.outline), here = ([x, y]) => [x - ax + bx, y - ay + by];
    const holds = (i, q) => i.points && Ref.inRings(...q, [i.points]), on = (i, l) => i.layer === l || i.layer === "Multi" || [i.layer, l].every(x => /^Inner/.test(x)); // (a reader may number the inner layers from 1)
    const areas = d.items.filter(i => live(i) || i.kind === "graphic" && i.fill && !i.keepout && i.layer !== "Keepout"), voids = d.items.filter(i => i.cutout || i.keepout || i.layer === "Keepout");
    const pieces = [...Ref.storedAreas(d, r => G.WafflePCBPours.contours(r)), ...areas.filter(i => i.kind === "graphic").map(i => ({net: i.net || "", layers: {[i.layer]: [{k: "poly", rings: [i.points]}]}}))];
    const has = (l, net, q) => areas.some(i => i.layer === l && (i.net || "") === net && holds(i, q)) || pieces.some(t => t.layers[l] && t.net === net && Ref.inRings(...q, t.layers[l][0].rings));
    const fail = (says, detail) => fails.push({relation: 4, consumer: name + " export", says, detail: detail + "; the report says " + (rows.filter(r => /poly|copper|region|pour|zone/i.test(r)).join(" | ").slice(0, 200) || "nothing of it")});
    for (const i of v.d.items) if (i.kind === "polygon" && !refused(i)) {
      const q = here(Ref.insideOf({rings: [i.points]})), l = Ref.keyOf(i.layer), hit = areas.some(a => live(a) && on(a, l) && (a.net || "") === (i.net || "") && holds(a, q));
      if (i.cutout) { if (!voids.some(a => holds(a, q)) && !/cutout|void|opening/i.test(notes)) fail("loses a pour cutout", i.id); }
      else if (i.shelved) { if (hit && !/shelv/i.test(notes)) fail("writes a shelved pour as a live one", i.id); }
      else if (!hit) fail("lacks a pour", i.id);
    }
    if (/region|poured copper/i.test(notes)) continue;
    for (const t of v.regions) if (!R.taken(v, t)) {
      const l = Object.keys(t.layers)[0];
      if (has(l, t.net, here(t.at))) continue;
      if (t.net && has(l, "", here(t.at))) fail("loses the net of a region without a pour" + (v.wanted.some(i => i.net === t.net || Object.values(i.pinNets || {}).includes(t.net)) ? "" : " that nothing else is on"), t.net);
      else if (!FILLS.has(name)) fail("lacks a " + t.what, t.net || "no net");
    }
    // The copper that is read back, on the films' grid: all of the board's, and nothing in its openings. (Altium's reader
    // fills every pour by the rules when one has no copper, so then only copper without a pour is judged.)
    if (FILLS.has(name)) for (const l of v.film.copper) {
      const {film} = v, back = film.blank(), refilled = name === "Altium" && v.d.items.some(i => live(i) && (v.stale.has(i.id) || !v.pours.some(t => t.id === i.id))), poured = v.copper.filter(t => t.n != null && R.settled(t) && !R.taken(v, t) && !(refilled && t.owner)), may = [...poured, ...v.filled, ...v.pours.filter(t => v.stale.has(t.id)), ...v.items.filter(t => t.what === "copper drawing")];
      film.paint(back, pieces.flatMap(t => t.layers[l] || []).map(s => ({k: "poly", rings: s.rings.map(g => g.map(([x, y]) => [x + ax - bx, y + ay - by]))})));
      const {lost, extra} = R.differences(film, l, back, poured, may);
      for (const m of lost) fail("lacks a " + R.names(R.covering(poured, l, m.points).map(t => R.lostHow(v, t, l))), `${l}: ${m.size.toFixed(2)} mm2 at ${m.at.map(x => x.toFixed(1))}`);
      if (!refilled) for (const m of extra) fail(R.names(R.covering(v.gone, l, m.points).map(t => "writes a " + t.what)).replace("nothing", "fills where the board has no copper"), `${l}: ${m.size.toFixed(2)} mm2 at ${m.at.map(x => x.toFixed(1))}`);
    }
  }
  return fails;
}

// Shelving a pour is as large a change as the pieces of a net it parts.
function compared(v) {
  const fails = [], joins = v.d.items.filter(i => live(i) && !i.powerPlane && ends(v.d).some(([n]) => n === i.net));
  if (joins.length && !v.waits) {
    const q = H.mcp(v.p, "pour", {action: "shelve", polygon_ids: [joins[0].id]}).project, pieces = p => R.connectivity(p).nets.find(n => n.name === joins[0].net)?.islands;
    const diff = G.WaffleDiff.compare(copyOf(v.p), q), text = JSON.stringify(diff);
    if (pieces(q) > pieces(v.p) && !/pad\.opened|net\.(split|opened)/.test(text)) fails.push({relation: 4, consumer: "design comparison", says: "does not call shelving the pour that joins a net an open", detail: `${joins[0].id}: ${text.slice(0, 200)}`});
  }
  if (v.stored.some(r => r.id === null)) {
    const q = copyOf(v.p); H.keepCopper(H.boardOf(q), r => r.polygon != null);
    // By default a comparison counts poured copper as left out, and lists it when it is asked to.
    if (G.WaffleDiff.compare(copyOf(v.p), q, {ignorePourFill: false}).summary.identical) fails.push({relation: 4, consumer: "design comparison", says: "finds no change when a region without a pour is gone", detail: ""});
  }
  return fails;
}

// Reading a board leaves it as it was, and a detached copy of it has the same copper.
function untouched(v) {
  const fails = [];
  for (const [name, read] of [["DRC", R.drc], ["films", R.outputs], ["connectivity", R.connectivity]]) {
    const q = copyOf(v.p), before = JSON.stringify(q); read(q); const after = JSON.stringify(q);
    if (before !== after) { let k = 0; while (before[k] === after[k]) k++; fails.push({relation: 4, consumer: name, says: "changes the board it reads", detail: `${before.slice(Math.max(0, k - 40), k + 40)}  |  ${after.slice(Math.max(0, k - 40), k + 40)}`}); }
  }
  // (a copy no signals index knows, as a stored revision or the other side of a merge is)
  const bare = () => JSON.parse(JSON.stringify(v.p));
  const open = project => { const q = bare(), d = H.boardOf(q); return JSON.stringify(G.WaffleRules.drc(d, H.defsOf(q), G.WaffleRules.stored(d, q), {limit: 1000, project: project && q}).violations.filter(f => f.type === "unrouted").map(f => f.title).sort()); };
  if (open(true) !== open(false)) fails.push({relation: 4, consumer: "DRC", says: "changes when the project is not passed with the board", detail: open(true).slice(0, 100) + "  |  " + open(false).slice(0, 100)});
  const nets = project => { const q = bare(); return JSON.stringify(G.WaffleConnectivity.inspect(H.boardOf(q), H.defsOf(q), undefined, project ? {project: q} : {}).nets.map(n => [n.name, n.islands, !!n.shorted])); };
  if (nets(true) !== nets(false)) fails.push({relation: 4, consumer: "connectivity", says: "changes when the project is not passed with the board", detail: ""});
  return fails;
}

const others = v => [...analyses(v), ...drawn(v), ...exported(v), ...compared(v), ...untouched(v)];
module.exports = {others};
