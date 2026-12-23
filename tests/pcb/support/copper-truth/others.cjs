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
  "manufacturing check": () => ["dfm_check", {}],
  "temperature map": p => ["thermal_map", {power: Object.fromEntries(H.boardOf(p).items.filter(i => i.def === "one").map(i => [i.ref, .5])), pitch: 1}],
};
const VOLATILE = new Set(["ms", "context_ms", "document_id", "elapsed", "examined", "stats", "phases", "iterations", "total"]);
function ask(p, name) {
  const [op, args] = ANALYSES[name](p);
  return args.setups?.length === 0 ? {} : H.mcp(p, op, args).result;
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
  const empty = d.items.filter(i => live(i) && !i.powerPlane && !v.b.stale.has(i.id) && !filled.has(i.id));
  if (empty.length && !v.b.stale.size) list.push(["a pour that filled to nothing is taken away", all, without(new Set(empty.map(i => i.id)))]);
  const none = d.items.filter(i => live(i) && !i.net);
  if (none.length && !v.b.stale.size) list.push(["a pour of no net is taken away", ["signal integrity"], without(new Set(none.map(i => i.id)))]);
  if (v.b.stale.size) list.push(["a pour that needs a fill is filled", all, H.mcp(p, "pour", {action: "repour_stale"}).project]);
  return list;
}
function analyses(v) {
  const fails = [];
  for (const [what, names, q, p = v.p] of equals(v)) for (const name of names) {
    const a = ask(p, name), detail = differ(a, ask(q, name));
    if (detail && !(what.includes("needs a fill") && /pour|copper|fill/i.test(said(a)))) fails.push({relation: 4, consumer: name, says: "changes when " + what, detail});
  }
  return fails;
}

// ---------------------------------------------------------------- the picture, the exports and the comparison
function drawn(v) {
  const {result, body} = H.mcp(v.p, "render", {format: "svg", airwires: false, width: 400}), count = (body.match(/<path[^>]*evenodd/g) || []).length;
  const most = v.pours.filter(t => t.owner && !t.owner.shelved).length, least = v.pours.filter(t => t.owner && !t.owner.shelved && !t.what.startsWith("stale")).length + v.stored.filter(r => r.id === null).length;
  if (count >= least || /pour|copper/i.test(JSON.stringify([result.notes, result.warnings]))) return [];
  return [{relation: 4, consumer: "picture", says: (count ? "lacks some" : "lacks every") + " pour" + (v.waits ? " while one needs a fill" : ""), detail: `${count} of ${least} to ${most} areas drawn; ${JSON.stringify(result).slice(0, 200)}`}];
}

const FORMATS = {KiCad: ["kicad"], Altium: ["altium"], Eagle: ["eagle"], "EasyEDA Standard": ["easyeda", {edition: "standard"}], "EasyEDA Pro": ["easyeda", {edition: "pro"}]};
function exported(v, names = Object.keys(FORMATS)) {
  const fails = [], shot = G.WaffleImportExport.snapshot(v.p), least = o => { const xs = o.map(q => q[0]), ys = o.map(q => q[1]); return [Math.min(...xs), Math.min(...ys)]; };
  for (const name of names) {
    const [id, options = {}] = FORMATS[name], out = G.WaffleTranslators.export(id, shot, options);
    const rows = (out.report.kinds || []).flatMap(k => k.references.filter(r => r.status !== "kept").map(r => k.kind + ": " + (r.reason || r.status))), notes = JSON.stringify([rows, out.details?.notes, out.report.notes]);
    const refused = i => (out.report.kinds || []).some(k => k.references.some(r => r.status === "dropped" && r.source?.object?.includes(i.id)));
    const back = G.WaffleTranslators.import(out.files.map(f => ({name: f.name, bytes: f.bytes || new TextEncoder().encode(f.text)})), {name: "Back", source_rules: "use"}).model;
    const d = back.documents.find(x => x.kind === "pcb"), [ax, ay] = least(v.b.outline), [bx, by] = least(d.outline), here = ([x, y]) => [x - ax + bx, y - ay + by];
    const holds = (i, q) => i.points && Ref.inRings(...q, [i.points]), on = (i, l) => i.layer === l || i.layer === "Multi";
    const areas = d.items.filter(i => live(i) || i.kind === "graphic" && i.fill && i.layer !== "Keepout"), voids = d.items.filter(i => i.cutout || i.layer === "Keepout");
    const has = (l, net, q) => areas.some(i => i.layer === l && (i.net || "") === net && holds(i, q)) || Ref.storedAreas(d, r => G.WafflePCBPours.contours(r)).some(t => t.layers[l] && Ref.inRings(...q, t.layers[l][0].rings));
    const fail = (says, detail) => fails.push({relation: 4, consumer: name + " export", says, detail: detail + "; the report says " + (rows.filter(r => /poly|copper|region|pour|zone/i.test(r)).join(" | ").slice(0, 200) || "nothing of it")});
    for (const i of v.d.items) if (i.kind === "polygon" && !refused(i)) {
      const q = here(Ref.insideOf({rings: [i.points]})), l = Ref.keyOf(i.layer), hit = areas.some(a => live(a) && on(a, l) && (a.net || "") === (i.net || "") && holds(a, q));
      if (i.cutout) { if (!voids.some(a => holds(a, q)) && !/cutout|void|opening/i.test(notes)) fail("loses a pour cutout", i.id); }
      else if (i.shelved) { if (hit && !/shelv/i.test(notes)) fail("writes a shelved pour as a live one", i.id); }
      else if (!hit && !/poly|pour|zone/i.test(notes)) fail("lacks a pour", i.id);
    }
    for (const t of v.stored) if (t.id === null) { const l = Object.keys(t.layers)[0]; if (!has(l, t.net, here(t.at)) && !has(l, "", here(t.at)) && !/region|poured copper/i.test(notes)) fail("lacks a region without a pour" + (v.d.items.some(i => v.b.stale.has(i.id) && Ref.keyOf(i.layer) === l && (i.net || "") === t.net) ? " while a pour of its net needs a fill" : ""), t.net || "no net"); }
  }
  return fails;
}

// Shelving a pour is as large a change as the pieces of a net it parts.
function compared(v) {
  const fails = [], joins = v.d.items.filter(i => live(i) && !i.powerPlane && !v.b.stale.has(i.id) && ends(v.d).some(([n]) => n === i.net));
  if (joins.length && !v.b.stale.size) {
    const q = H.mcp(v.p, "pour", {action: "shelve", polygon_ids: [joins[0].id]}).project, pieces = p => R.connectivity(p).nets.find(n => n.name === joins[0].net)?.islands;
    const diff = G.WaffleDiff.compare(copyOf(v.p), q), text = JSON.stringify(diff);
    if (pieces(q) > pieces(v.p) && !/pad\.opened|net\.(split|opened)/.test(text)) fails.push({relation: 4, consumer: "design comparison", says: "does not call shelving the pour that joins a net an open", detail: `${joins[0].id}: ${text.slice(0, 200)}`});
  }
  if (v.stored.some(r => r.id === null)) {
    const q = copyOf(v.p); H.keepCopper(H.boardOf(q), r => r.polygon != null);
    if (G.WaffleDiff.compare(copyOf(v.p), q).summary.identical) fails.push({relation: 4, consumer: "design comparison", says: "finds no change when a region without a pour is gone", detail: ""});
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
