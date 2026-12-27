"use strict";
// Relation 5: the same board said another way gives the same answers. A variant is the recipe with its layers spelled by
// their display names, its items in another order, or its place moved, or its project saved and opened again.
const Ref = require("./reference.cjs"), H = require("./host.cjs"), R = require("./relations.cjs"), B = require("./boards.cjs");

// What a stored record or an item is, for the layer names it holds.
function kindOf(r) {
  const v = r.value && typeof r.value === "object" ? {...r, ...r.value, kind: r.kind, layer: r.value.layer} : r, layer = v.layer && Ref.keyOf(v.layer);
  if (r.kind === "via") return r.fromLayer || r.toLayer ? "via's span" : "via";
  if (r.kind === "pad") return r.value ? "library pad" : layer === "Multi" ? "pad through all layers" : "pad";
  if (r.kind === "shape") return "footprint copper";
  if (r.kind === "copperRegion") return "region without a pour";
  if (r.kind === "polygon") return r.cutout ? "cutout" : r.powerPlane ? "plane" : "pour";
  if (r.kind === "graphic" || r.kind === "label") return layer === "Keepout" ? "keep-out" : /silk/i.test(layer) ? r.kind === "label" ? "text" : "ink" : /paste/.test(layer) ? "paste" : /^Mechanical/.test(layer) ? "mechanical drawing" : r.kind === "label" ? "copper text" : "copper drawing";
  return ["track", "part"].includes(r.kind) ? r.kind : null;
}
function spell(r) {
  const out = {...r};
  if (out.value?.layer) out.value = {...out.value, layer: Ref.displayOf(out.value.layer)};
  for (const k of ["layer", "fromLayer", "toLayer"]) if (typeof out[k] === "string") out[k] = Ref.displayOf(out[k]);
  return out;
}

const speller = kind => r => kindOf(r) === kind ? spell(r) : r;

const plain = b => ({...b, items: b.items.slice(), steps: b.steps.slice()});
// Pours of one order fill as they are listed, and a step that fills, shelves or deletes a pour fills those after it:
// a board where that shows keeps its pours' order.
function reversed(b) {
  const pours = b.items.filter(i => i.kind === "polygon" && !i.cutout), order = b.items.slice().reverse(); let n = 0;
  const tie = b.steps.some(s => ["fill", "shelve", "delete"].includes(s.do)) || pours.some((i, k) => pours.slice(0, k).some(o => o.layer === i.layer && o.pourIndex === i.pourIndex && Ref.gapOf([{k: "poly", rings: [i.points]}], [{k: "poly", rings: [o.points]}], 1) === 0));
  return {...plain(b), items: tie ? order.map(i => i.kind === "polygon" && !i.cutout ? pours[n++] : i) : order};
}
function moved(b, dx, dy) {
  const at = ([x, y]) => [Math.round((x + dx) * 1e6) / 1e6, Math.round((y + dy) * 1e6) / 1e6];
  const item = i => { const o = {...i}; if (o.points) o.points = o.points.map(at); if (o.x != null) [o.x, o.y] = at([o.x, o.y]); return o; };
  return {...b, outline: b.outline.map(at), split: b.split && {flex: b.split.flex.map(at), rigid: b.split.rigid.map(at)}, items: b.items.map(item), regions: b.regions.map(r => ({...r, rings: r.rings.map(g => g.map(at))})), steps: b.steps.map(s => s.item ? {...s, item: item(s.item)} : s.set?.x != null ? {...s, set: item(s.set)} : s)};
}
// The item is not on the board as it opens: a tool or a script adds it, before the fill.
const added = (b, item, how) => ({...plain(b), items: b.items.filter(i => i.id !== item.id), before: [{do: "add", how, item}]});

// The variants a board can have, as {way, kind, id}: way is order, moved, reopened, file (kind), mcp or script (kind, id).
function ways(b) {
  const list = [{way: "order"}, {way: "moved"}, {way: "reopened"}], kinds = new Set(b.items.map(kindOf));
  if (b.regions.length) kinds.add("region without a pour");
  if (b.items.some(i => ["arm", "tht"].includes(i.def))) kinds.add("library pad");
  if (b.items.some(i => i.def === "arm")) kinds.add("footprint copper");
  kinds.delete(null); kinds.delete("via");
  for (const kind of kinds) list.push({way: "file", kind});
  for (const i of b.items) if (kinds.has(kindOf(i))) for (const way of ["mcp", ...(i.kind === "polygon" ? [] : ["script"])]) list.push({way, kind: kindOf(i), id: i.id});
  return list;
}
const saysOf = w => ({order: "the items are listed in another order", moved: "the board is moved", reopened: "the file is saved and opened again",
  file: `the file names the layer of a ${w.kind} by its display name`, mcp: `a tool adds a ${w.kind} by its layer's display name`, script: `a script adds a ${w.kind} by its layer's display name`})[w.way];
// The two boards a variant compares, [as it was, said another way], or null when it no longer applies (a smaller board).
function boardsOf(b, w) {
  if (w.way === "order") return [{b}, {b: reversed(b)}];
  if (w.way === "moved") return [{b}, {b: moved(b, -113.35, 57.1)}];
  if (w.way === "reopened") return [{b}, {b: {...plain(b), steps: [...b.steps, {do: "reopen"}]}}];
  if (w.way === "file") return [{b}, {b, rewrite: speller(w.kind)}];
  const item = b.items.find(i => i.id === w.id);
  return item && [{b: added(b, item, w.way)}, {b: added(b, spell(item), w.way)}];
}

// What the consumers say of a board, in terms that do not depend on order, place or names.
function observe(p, b) {
  const out = R.outputs(p), film = Ref.films(out.files, b.outline, b.inner, b.pixel || R.PIXEL), c = R.connectivity(p), o = b.outline[0];
  const at = h => [h.shape.x ?? h.shape.x1, h.shape.y ?? h.shape.y1].map((v, i) => (v - o[i]).toFixed(2));
  return {film, drills: film.drills.map(h => [...at(h), h.shape.r.toFixed(3), h.plated, h.layers].join(" ")).sort(),
    drc: [...new Set(R.drc(p).violations.filter(f => f.type !== "unrouted").map(f => f.type + " " + [f.id ?? "", f.otherId ?? ""].sort().join(" ")))].sort(),
    nets: c.nets.map(n => `${n.name}: ${n.islands} ${n.shorted ? "short" : ""}`).sort()};
}
const both = (a, b) => [...a.filter(x => !b.includes(x)).map(x => "-" + x), ...b.filter(x => !a.includes(x)).map(x => "+" + x)];
function compare(a, b, name) {
  const fails = [], add = (consumer, at, detail) => fails.push({relation: 5, consumer, says: "change when " + name, at, detail});
  for (const set of ["images", "others"]) for (const layer of new Set([...Object.keys(a.film[set]), ...Object.keys(b.film[set])])) {
    const x = a.film[set][layer] || a.film.blank(), y = b.film[set][layer] || a.film.blank(), {w, h} = a.film.grid, d = a.film.blank();
    for (let k = 0; k < x.length; k++) if (!x[k] !== !y[k]) d[k] = 1;
    // Rounding of a place moves edges by a pixel: only differences that hold a square of three pixels count.
    const [m] = R.blobs(d, a.film, 12, (k, dd) => { for (let j = -w; j <= w; j += w) for (let i = -1; i <= 1; i++) if (!dd[k + j + i]) return false; return true; });
    if (m) add(set === "images" ? "films" : layer.split(",")[0].toLowerCase() + " films", m.at, `${layer}: ${m.size.toFixed(2)} mm2 differ`);
  }
  for (const [consumer, k] of [["drill files", "drills"], ["DRC", "drc"], ["connectivity", "nets"]]) { const d = both(a[k], b[k]); if (d.length) add(consumer, null, d.slice(0, 6).join(", ")); }
  return fails;
}

// What a board that does not open with a layer's display name is: known-faults.json lists where that is meant.
const refusal = (e, name) => ({relation: 5, consumer: "project", says: (/Invalid Waffle editor model\.$/.test(e.message) ? "is refused when " : /Invalid polygon pour: layer$/.test(e.message) ? "has a pour that cannot be edited when " : "stops with an error when ") + name, detail: e.message.slice(0, 200)});
// p is the board of recipe b as it was run.
async function variants(p, b, list) {
  const fails = [], base = observe(p, b);
  for (const w of list) {
    const pair = boardsOf(b, w); if (!pair) continue;
    const before = pair[0].b === b ? base : observe(await B.run(pair[0].b), pair[0].b);
    let q;
    try { q = await B.run(pair[1].b, pair[1]); } catch (e) { fails.push({...refusal(e, saysOf(w)), way: w}); continue; }
    for (const f of compare(before, observe(q, pair[1].b), saysOf(w))) fails.push({...f, way: w});
  }
  return fails;
}

module.exports = {kindOf, speller, saysOf, ways, observe, compare, refusal, variants};
