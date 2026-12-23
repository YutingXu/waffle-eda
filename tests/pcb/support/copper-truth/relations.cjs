"use strict";
// What each consumer says about a board, held against the physical reference. A failure is
//   {relation, consumer, says: one line that names the state and what disagrees, no ids or numbers in it, at, detail}
const H = require("./host.cjs"), Ref = require("./reference.cjs"), {RULE, expected} = require("./boards.cjs");
const G = globalThis, F = G.WaffleFabOutputs;
const PIXEL = .04, EDGE = 1.6 * PIXEL;   // film images: a pixel, and the band along an edge that is not judged
const BAND = .02;                        // mm either side of a rule that is not judged
const TOUCH = .055;                      // mm: copper nearer than this may join in the image, so it is not judged

// ---------------------------------------------------------------- the board and its consumers
function outputs(p) {
  const d = H.boardOf(p), model = F.analyse(p, d, {}), plan = F.plan(model, {date: new Date(0)});
  const files = plan.files.map(f => ({name: f.name, kind: f.kind, content: F.generate(model, plan, f)?.content})).filter(f => typeof f.content === "string");
  return {files, warnings: [...new Set([...(plan.warnings || []), ...(model.warnings || []), ...[...model.notes.entries()].map(([k, n]) => k + (n > 1 ? " x" + n : ""))])]};
}
function drc(p) {
  const d = H.boardOf(p), defs = H.defsOf(p), rules = G.WaffleRules.stored(d, p) || G.WaffleRules.defaults();
  return G.WaffleDRC.batch(d, defs, rules, {limit: Infinity, project: p, checkMode: "all", connections: () => G.WaffleConnectivity.inspect(d, defs, undefined, {project: p})});
}
const connectivity = p => G.WaffleConnectivity.inspect(H.boardOf(p), H.defsOf(p), undefined, {project: p});

// The board as it physically is: its items, its copper, its films. b is its recipe.
function survey(p, b) {
  const d = H.boardOf(p), out = outputs(p), live = new Map(d.items.filter(i => i.kind === "polygon").map(i => [i.id, i]));
  const items = Ref.things(d, p.library, b.inner), stored = Ref.storedAreas(d, r => G.WafflePCBPours.contours(r));
  const regions = b.regions.map((r, i) => ({id: null, n: "region" + i, what: "region without a pour" + (r.net ? "" : " of no net"), net: r.net, layers: {[Ref.keyOf(r.layer)]: [{k: "poly", rings: r.rings}]}, at: Ref.insideOf({rings: r.rings})}));
  const named = r => { const o = live.get(r.id); return !o ? "deleted pour" : o.shelved ? "shelved pour" : (b.stale.has(r.id) ? "stale pour" : "pour") + (r.net ? "" : " of no net"); };
  const pours = stored.filter(r => r.id != null).map(r => ({...r, what: named(r), owner: live.get(r.id)}));
  const film = Ref.films(out.files, b.outline, b.inner, PIXEL);
  return {p, b, d, out, film, items, regions, stored, pours, lost: new Set(), waits: b.stale.size > 0 || out.warnings.some(w => /out of date|never poured/.test(w)), copper: [...items, ...pours.filter(r => r.owner && !r.owner.shelved), ...regions], gone: pours.filter(r => !r.owner || r.owner.shelved)};
}

// A pour that needs a fill is filled for the films, so its stored copper is not what they show.
const settled = t => !t.owner || !t.what.startsWith("stale");

// Copper without a pour that a fill took off the board: relation 1 says so, and no rule check can see it.
const taken = (v, t) => t.what.startsWith("region") && !v.stored.some(r => r.id === null && r.net === t.net && Object.keys(t.layers).every(l => r.layers[l]));

// Blobs of an image that are not a sliver along an edge: [{at, points, size}], those with a pixel that `solid` accepts.
function blobs(image, film, least = 12, solid = null) {
  const {w, h} = film.grid; if (!image.some(v => v)) return [];
  const labels = new Int32Array(w * h); Ref.pieces(image, w, h, labels, 1);
  const seen = new Map(); for (let k = 0; k < labels.length; k++) if (labels[k]) { const s = seen.get(labels[k]); if (s) s.pixels.push(k); else seen.set(labels[k], {pixels: [k]}); }
  return [...seen.values()].filter(s => s.pixels.length >= least && (!solid || s.pixels.some(k => solid(k, image)))).map(s => ({at: film.point(s.pixels[s.pixels.length >> 1]), points: [0, .25, .5, .75].map(f => film.point(s.pixels[Math.floor(f * s.pixels.length)])), size: s.pixels.length * film.grid.s ** 2}));
}
// The state that tells one loss of copper from another.
function lostHow(v, t, layer) {
  if (t.what.startsWith("region")) return t.what + (taken(v, t) ? " that a fill took off the board" : "");
  if (t.owner && v.d.items.some(i => i !== t.owner && i.kind === "polygon" && !i.cutout && !i.shelved && i.net === t.net && Ref.keyOf(i.layer) === layer)) return t.what + " with another of its net on the layer";
  if (t.hole && v.d.items.some(i => i.powerPlane && i.shelved && i.layer === layer)) return t.what + " on a layer with a shelved plane";
  return t.what;
}
const names = list => [...new Set(list)].sort().join(" and ") || "nothing";
const covering = (list, layer, points) => list.filter(t => t.layers[layer] && points.some(q => t.layers[layer].some(s => Ref.pointGap(...q, s) === 0)));

// ---------------------------------------------------------------- relations 1 to 3
// Before anything is plotted: the board holds the items its edits left, as they left them.
function kept(v) {
  const fails = [], want = expected(v.b), have = new Map(v.d.items.map(i => [i.id, i])), same = (a, b) => typeof a === "number" ? Math.abs(a - b) < 1e-5 : Array.isArray(a) ? a.length === b?.length && a.every((x, i) => same(x, b[i])) : (a || "") === (b || "");
  const fail = (i, says) => fails.push({relation: 1, consumer: "board", says, detail: `${i.id} after ${v.b.steps.map(s => s.do + (s.how ? " by " + s.how : "")).join(", ") || "opening"}`});
  for (const [id, i] of want) { const o = have.get(id); if (!o) fail(i, "lost a " + i.kind); else for (const k of ["layer", "net", "points", "x", "y", "shelved", "cutout"]) if (!same(i[k], o[k])) fail(i, `changed the ${k} of a ${i.kind}`); }
  for (const [id, i] of have) if (!want.has(id)) fail(i, "still has a " + i.kind);
  return fails;
}
// 1. The plotted copper of a layer is the board's copper, and every hole is drilled; what is left out has a warning.
function plotted(v) {
  const fails = [], {film, out} = v;
  for (const layer of film.copper) {
    const must = film.blank(), may = film.blank(), image = film.images[layer];
    for (const t of v.copper) if (t.layers[layer] && settled(t)) { film.paint(must, t.layers[layer], -EDGE); film.paint(may, t.layers[layer], EDGE); }
    for (const i of v.d.items) if (v.b.stale.has(i.id) && Ref.keyOf(i.layer) === layer) film.paint(may, [{k: "poly", rings: [i.points]}], EDGE);
    const lost = film.blank(), extra = film.blank();
    for (let k = 0; k < image.length; k++) if (must[k] && !image[k]) lost[k] = 1; else if (image[k] && !may[k]) extra[k] = 1;
    for (const m of blobs(lost, film)) {
      const owners = covering(v.copper, layer, m.points); for (const t of owners) v.lost.add(t.net);
      fails.push({relation: 1, consumer: "films", says: "lack a " + names(owners.map(t => lostHow(v, t, layer))), at: m.at, detail: `${layer}: ${m.size.toFixed(2)} mm2 of ${owners.map(t => t.id ?? t.n)} not plotted; warnings: ${out.warnings.join(" | ") || "none"}`});
    }
    for (const m of blobs(extra, film)) {
      const owners = covering(v.gone, layer, m.points); for (const t of owners) v.lost.add(t.net);
      fails.push({relation: 1, consumer: "films", says: "plot a " + names(owners.map(t => t.what)), at: m.at, detail: `${layer}: ${m.size.toFixed(2)} mm2 plotted that no object makes`});
    }
  }
  // Artwork that is not copper is on some film.
  for (const i of v.d.items) if (i.kind === "graphic" && !Ref.copperOf(v.b.inner).includes(Ref.keyOf(i.layer)) && i.layer !== "Keepout") {
    const a = i.points[0], b = i.points[1], q = film.at((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    if (!Object.values(film.others).some(x => x[q]) && !out.warnings.some(w => w.includes(Ref.displayOf(i.layer)))) fails.push({relation: 1, consumer: "films", says: `lack artwork on ${i.layer}`, at: a, detail: i.id + "; warnings: " + (out.warnings.join(" | ") || "none")});
  }
  const holes = v.items.filter(t => t.hole), near = (a, b) => { const p = Ref.boxOf(a), q = Ref.boxOf(b); return p.every((x, i) => Math.abs(x - q[i]) < .02); };
  for (const t of holes) {
    const hit = film.drills.find(h => near(h.shape, t.hole.shape));
    if (!hit) fails.push({relation: 1, consumer: "drill files", says: "lack the hole of a " + t.what, at: t.at, detail: t.id + "; warnings: " + (out.warnings.join(" | ") || "none")});
    else if (hit.plated !== t.hole.plated) fails.push({relation: 1, consumer: "drill files", says: (hit.plated ? "plate" : "do not plate") + " the hole of a " + t.what, at: t.at, detail: t.id});
    else if (hit.layers.join() !== t.hole.layers.join()) fails.push({relation: 1, consumer: "drill files", says: "drill a " + t.what + " through other layers", at: t.at, detail: hit.layers + ", not " + t.hole.layers});
  }
  for (const h of film.drills) if (!holes.some(t => near(h.shape, t.hole.shape))) fails.push({relation: 1, consumer: "drill files", says: "have a hole no object makes", at: [h.shape.x ?? h.shape.x1, h.shape.y ?? h.shape.y1], detail: ""});
  return fails;
}

// 2. DRC reports a pair exactly when its copper is nearer than the rule. Copper of no net is foreign to every net, and
// not to other copper of no net.
const key = t => t.id ?? t.n;
function clearances(v) {
  const fails = [], report = drc(v.p), found = new Map(), pair = (a, b) => [a, b].map(x => x ?? "").sort().join(" ");
  for (const f of report.violations) { const k = pair(f.id, f.otherId); if (!found.has(k)) found.set(k, []); found.get(k).push(f); }
  const all = v.copper.filter(t => settled(t) && !taken(v, t)), expected = new Map(), unsure = new Set(), kinds = new Map();
  const note = (a, b, g, kind) => {
    const k = pair(a.id, b.id ?? null), e = expected.get(k); kinds.set(k, [a, b]);
    if (g < kind.rule - BAND) { if (!e || g < e.g) expected.set(k, {a, b, g, kind}); } else if (g < kind.rule + BAND) unsure.add(k);
  };
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const a = all[i], b = all[j]; if (a.net === b.net || a.id != null && a.id === b.id) continue;
    const A = {...a.barrel, ...a.layers}, B = {...b.barrel, ...b.layers};
    let g = 1; for (const l of Object.keys(A)) if (B[l]) g = Math.min(g, Ref.gapOf(A[l], B[l], g));
    note(a, b, g, {name: g < 1e-6 ? "short" : "gap", rule: RULE.clearance});
  }
  // A fill keeps its own clearance to everything that is not of its net.
  for (const t of all) if (t.owner && !t.owner.powerPlane) for (const o of all) if (o !== t && o.net !== t.net && !(o.owner?.powerPlane)) {
    const own = Math.min(...[t, o].map(x => x.owner?.clearance ?? RULE.clearance * (x.owner || x === t ? 1 : 9))), A = {...o.barrel, ...o.layers};
    let g = 1; for (const l of Object.keys(t.layers)) if (A[l]) g = Math.min(g, Ref.gapOf(t.layers[l], A[l], g));
    if (g < own - BAND && !(o.owner && o.n < t.n)) fails.push({relation: 2, consumer: "pour engine", says: `fills too near a ${o.what}`, at: o.at, detail: `${key(t)} (${t.net || "no net"}) to ${key(o)} (${o.net || "no net"}): ${g.toFixed(3)} of ${own} mm`});
  }
  // An unplated hole keeps every net's copper off.
  for (const h of v.items) if (h.hole && !h.hole.plated) for (const t of all) if (t !== h) {
    let g = 1; for (const l of h.hole.layers) if (t.layers[l]) g = Math.min(g, Ref.gapOf([h.hole.shape], t.layers[l], g));
    note(h, t, g, {name: "hole", rule: RULE.clearance});
  }
  for (const [k, e] of expected) if (!found.has(k)) fails.push({relation: 2, consumer: "DRC", says: `misses a ${e.kind.name} of ${names([e.a.what, e.b.what])}`, at: e.a.at || e.b.at, detail: `${key(e.a)} (${e.a.net || "no net"}) and ${key(e.b)} (${e.b.net || "no net"}): ${e.g.toFixed(3)} mm`});
    else if (e.g < 1e-6 && !found.get(k).some(f => f.type === "short") ) fails.push({relation: 2, consumer: "DRC", says: `does not call ${names([e.a.what, e.b.what])} that touch a short`, at: e.a.at || e.b.at, detail: `${key(e.a)} and ${key(e.b)}: ${[...new Set(found.get(k).map(f => f.type))]}`});
  // The outputs check the fill they plot against the same rule.
  const tight = [...expected.values()].filter(e => !e.a.owner !== !e.b.owner && !e.a.what.startsWith("region") && !e.b.what.startsWith("region"));
  if (tight.length && !v.waits && !v.out.warnings.some(w => /Poured copper is closer/.test(w))) fails.push({relation: 2, consumer: "output check", says: `misses a ${tight[0].kind.name} of ${names([tight[0].a.what, tight[0].b.what])}`, at: tight[0].a.at, detail: `${tight[0].g.toFixed(3)} mm; warnings: ${v.out.warnings.join(" | ") || "none"}`});
  // Each piece of copper that touches an object is a finding of its own, also when the pieces have no pour to name them.
  const pieces = new Map();
  for (const t of all) if (t.id === null) for (const o of v.items) if (o.net !== t.net && Object.keys(t.layers).some(l => o.layers[l] && Ref.gapOf(t.layers[l], o.layers[l], 1) === 0)) pieces.set(o, [...(pieces.get(o) || []), t]);
  for (const [o, list] of pieces) {
    const n = (found.get(pair(null, o.id)) || []).length;
    if (n && n < list.length) fails.push({relation: 2, consumer: "DRC", says: `reports one of several regions without a pour that touch a ${o.what}`, at: o.at, detail: `${o.id}: ${n} of ${list.length}`});
  }
  // Copper inside a keep-out.
  for (const i of v.d.items) if (i.layer === "Keepout") for (const t of all) {
    const deep = Object.values(t.layers).flat().some(s => s.k === "poly" && i.points.some(q => Ref.depth(...q, s) > BAND));
    if (deep && !report.violations.some(f => /keep/i.test(f.type + f.title) && [f.id, f.otherId].includes(i.id))) fails.push({relation: 2, consumer: "DRC", says: `misses a ${t.what} in a keep-out`, at: t.at, detail: `${key(t)} in ${i.id}`});
  }
  // The board edge: copper nearer to it than its rule.
  const edge = {k: "poly", rings: [v.b.outline]}, ring = Ref.edgesOf(edge).map(([a, b]) => ({k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: 0})), atEdge = new Set(report.violations.filter(f => f.type === "boardOutlineClearance").map(f => f.id));
  for (const t of all) {
    const g = Math.min(...Object.values(t.layers).map(s => Ref.gapOf(s, ring, 1)));
    if (g < RULE.edge - BAND && !atEdge.has(t.id)) fails.push({relation: 2, consumer: "DRC", says: "misses copper at the board edge of a " + t.what, at: t.at, detail: `${key(t)}: ${g.toFixed(3)} mm`});
    if (g > RULE.edge + BAND && t.id != null && atEdge.has(t.id) && !all.some(o => o.id === t.id && o !== t)) fails.push({relation: 2, consumer: "DRC", says: "reports copper at the board edge of a " + t.what + " that is not near it", at: t.at, detail: `${key(t)}: ${g.toFixed(3)} mm`});
  }
  const CLEAR = new Set(["clearance", "pourClearance", "short"]);
  for (const [k, list] of found) if (!expected.has(k) && !unsure.has(k)) for (const f of list) if (CLEAR.has(f.type) && f.otherId != null && [f.id, f.otherId].every(id => !v.b.stale.has(id))) {
    const [a, b] = kinds.get(k) || [f.id, f.otherId].map(id => all.find(t => t.id === id) || {what: "?"});
    fails.push({relation: 2, consumer: "DRC", says: `reports a ${f.type} of ${names([a.what, b.what])} that are apart`, at: f.at, detail: `${f.id} and ${f.otherId}: ${f.title} ${f.actual} of ${f.required}`}); break;
  }
  return fails;
}

// 3. Connectivity's islands and shorts are what the films and the plated holes join. A net whose copper relation 1 found
// wrong in the films is not judged: that is reported already.
function joins(v) {
  const fails = [], c = connectivity(v.p), groups = Ref.islands(v.film), nets = new Map(), touching = new Set();
  const spot = t => { for (const l of Object.keys(t.layers)) { const g = groups.islandAt(l, ...t.at); if (g) return g; } return 0; };
  // Objects by the piece of copper they stand on. A net's pieces are counted by its objects: poured copper alone is none.
  const on = v.copper.filter(t => settled(t) && Object.keys(t.layers).length).map(t => ({t, g: spot(t)})).filter(x => x.g);
  for (const {t, g} of on) if (t.net && t.hole !== undefined || t.what === "track") { if (!nets.has(t.net)) nets.set(t.net, new Map()); const m = nets.get(t.net); if (!m.has(g)) m.set(g, []); m.get(g).push(t); }
  // Copper that almost touches may or may not join in the image.
  const list = v.copper;
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) for (const l of Object.keys(list[i].layers)) if (list[j].layers[l]) {
    const g = Ref.gapOf(list[i].layers[l], list[j].layers[l], 1); if (g > 1e-6 && g < TOUCH) { touching.add(list[i].net); touching.add(list[j].net); }
  }
  const waits = v.waits ? " while a pour needs a fill" : "", missing = new Set([...v.lost, ...v.d.items.filter(i => v.b.stale.has(i.id)).map(i => i.net)]);
  for (const [net, m] of nets) {
    if (touching.has(net) || missing.has(net)) continue;
    const row = c.nets.find(n => n.name === net), ends = [...m.values()].flat(), via = names([...v.copper.filter(t => t.net === net && (t.owner || t.n)).map(t => t.what)]);
    if (!row) { fails.push({relation: 3, consumer: "connectivity", says: "does not list a net with a " + names(ends.map(t => t.what)), at: ends[0].at, detail: net}); continue; }
    if (row.islands !== m.size) fails.push({relation: 3, consumer: "connectivity", says: `finds ${row.islands > m.size ? "more" : "fewer"} pieces of a net of ${names(ends.map(t => t.what))} with ${via}${waits}`, at: ends[0].at, detail: `${net}: ${row.islands}, the films join it into ${m.size}`});
    const others = new Set([...m.keys()].flatMap(g => on.filter(x => x.g === g && x.t.net && x.t.net !== net).map(x => x.t.net))), shorted = !!row.shorted;
    if (others.size && !shorted) fails.push({relation: 3, consumer: "connectivity", says: "does not call a short: " + names(v.copper.filter(t => t.net === net).map(t => t.what)) + " with " + names(v.copper.filter(t => others.has(t.net)).map(t => t.what)), at: ends[0].at, detail: `${net} with ${[...others]}`});
    if (!others.size && shorted && ![...touching].length) fails.push({relation: 3, consumer: "connectivity", says: "calls a short on a net of " + names(ends.map(t => t.what)) + " that touches no other", at: ends[0].at, detail: net});
  }
  return fails;
}

module.exports = {PIXEL, blobs, outputs, drc, connectivity, survey, kept, plotted, clearances, joins};
