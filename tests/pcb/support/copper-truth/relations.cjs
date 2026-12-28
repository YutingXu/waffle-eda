"use strict";
// What each consumer says about a board, held against the physical reference. A failure is
//   {relation, consumer, says: one line that names the state and what disagrees, no ids or numbers in it, at, detail}
const H = require("./host.cjs"), Ref = require("./reference.cjs"), {RULE, expected, staleOf} = require("./boards.cjs");
const G = globalThis, F = G.WaffleFabOutputs;
const PIXEL = .04, EDGE = 1.6 * PIXEL;   // film images: a pixel, and the band along an edge that is not judged
const BAND = .02;                        // mm either side of a rule that is not judged
const TOUCH = .055;                      // mm: copper nearer than this may join in the image, so it is not judged

// ---------------------------------------------------------------- the board and its consumers
function outputs(p) {
  const d = H.boardOf(p), model = F.analyse(p, d, {}), plan = F.plan(model, {date: new Date(0)});
  const files = plan.files.map(f => ({name: f.name, kind: f.kind, content: F.generate(model, plan, f)?.content})).filter(f => typeof f.content === "string");
  return {files, pourClearance: model.pourClearance, warnings: [...new Set([...(plan.warnings || []), ...(model.warnings || []), ...[...model.notes.entries()].map(([k, n]) => k + (n > 1 ? " x" + n : ""))])]};
}
function drc(p) {
  const d = H.boardOf(p), defs = H.defsOf(p), rules = G.WaffleRules.stored(d, p) || G.WaffleRules.defaults();
  return G.WaffleDRC.batch(d, defs, rules, {limit: Infinity, project: p, checkMode: "all", connections: () => G.WaffleConnectivity.inspect(d, defs, undefined, {project: p})});
}
const connectivity = p => G.WaffleConnectivity.inspect(H.boardOf(p), H.defsOf(p), undefined, {project: p});

// The board as it physically is: its items, its copper, its films. b is its recipe.
function survey(p, b) {
  const d = H.boardOf(p), out = outputs(p), stale = staleOf(b), wanted = [...expected(b).values()], live = new Map(wanted.filter(i => i.kind === "polygon").map(i => [i.id, i]));
  const areas = q => Ref.storedAreas(H.boardOf(q), r => G.WafflePCBPours.contours(r)), stored = areas(p), film = Ref.films(out.files, b.outline, b.inner, PIXEL);
  const items = [...Ref.things(wanted, b.library, b.inner, b.split), ...wanted.filter(i => i.kind === "label" && film.copper.includes(i.layer)).map(i => text(i, film))];
  const regions = b.regions.map((r, i) => ({id: null, n: "region" + i, what: "region without a pour" + (r.net ? "" : " of no net"), net: r.net, layers: {[Ref.keyOf(r.layer)]: [{k: "poly", rings: r.rings}]}, at: Ref.insideOf({rings: r.rings})}));
  const named = r => { const o = live.get(r.id); return !o ? "deleted pour" : o.shelved ? "shelved pour" : (stale.has(r.id) ? "stale pour" : "pour") + (r.net ? "" : " of no net"); };
  const owned = list => list.filter(r => r.id != null).map(r => ({...r, what: named(r), owner: live.get(r.id)})), pours = owned(stored);
  // What a pour that needs a fill holds once it is filled: the films show that.
  const filled = stale.size ? owned(areas(H.mcp(p, "pour", {action: "repour_stale"}).project)).filter(r => stale.has(r.id)) : [];
  // The engine also takes a pour to need a fill when an edit came near it, whether or not that changes its copper.
  const late = new Set(G.WafflePolygonPour.inspectCopper(d, H.defsOf(p), {project: p}).stale);
  return {p, b, d, out, film, wanted, items, regions, stored, pours, stale, late, filled, lost: new Set(), waits: stale.size + late.size > 0, copper: [...items, ...pours.filter(r => r.owner && !r.owner.shelved), ...regions], gone: pours.filter(r => !r.owner || r.owner.shelved)};
}

// A text on copper as its film draws it, inside the box its size allows to either side.
function text(i, film) {
  const long = (i.text.length + 1) * i.size, box = [i.x - long, i.y - 2 * i.size, i.x + long, i.y + i.size], strokes = (film.strokes[i.layer] || []).filter(s => { const b = Ref.boxOf(s); return Math.abs(2 * s.r - i.width) < .02 && b[0] > box[0] && b[1] > box[1] && b[2] < box[2] && b[3] < box[3]; });
  return {id: i.id, what: "copper text", net: "", layers: strokes.length ? {[i.layer]: strokes} : {}, at: [i.x, i.y]};
}

// The stored copper of a pour that needs a fill is not what the films show.
const settled = t => !t.owner || !t.what.startsWith("stale");

// Copper without a pour that a fill took off the board: relation 1 says so, and no rule check can see it.
const taken = (v, t) => t.what.startsWith("region") && !v.stored.some(r => r.id === null && r.net === t.net && Object.keys(t.layers).every(l => r.layers[l]));

// Blobs of an image that are not a sliver along an edge: [{at, points, size}], those with a pixel that `solid` accepts.
function blobs(image, film, least = 12, solid = null) {
  const {w, h} = film.grid; if (!image.includes(1)) return [];
  const labels = new Int32Array(w * h), seen = Array.from({length: Ref.pieces(image, w, h, labels, 1) - 1}, () => ({pixels: []}));
  for (let k = 0; k < labels.length; k++) if (labels[k]) seen[labels[k] - 1].pixels.push(k);
  return seen.filter(s => s.pixels.length >= least && (!solid || s.pixels.some(k => solid(k, image)))).map(s => ({at: film.point(s.pixels[s.pixels.length >> 1]), points: [0, .25, .5, .75].map(f => film.point(s.pixels[Math.floor(f * s.pixels.length)])), size: s.pixels.length * film.grid.s ** 2}));
}
// Where an image of a layer lacks copper of the things in `must`, and where it has copper that none in `may` makes.
function differences(film, layer, image, must, may) {
  const need = film.blank(), room = film.blank(), lost = film.blank(), extra = film.blank();
  for (const t of must) if (t.layers[layer]) film.paint(need, t.layers[layer], -EDGE);
  for (const t of may) if (t.layers[layer]) film.paint(room, t.layers[layer], EDGE);
  for (let k = 0; k < image.length; k++) if (need[k] && !image[k]) lost[k] = 1; else if (image[k] && !room[k]) extra[k] = 1;
  return {lost: blobs(lost, film), extra: blobs(extra, film)};
}
// The state that tells one loss of copper from another.
function lostHow(v, t, layer) {
  const pours = v.wanted.filter(i => i !== t.owner && i.kind === "polygon" && !i.cutout && !i.shelved && i.net === t.net && i.layer === layer);
  if (t.what.startsWith("region")) return t.what + (taken(v, t) ? " that a fill took off the board" : pours.length && v.waits ? " with a pour of its net on the layer, while a pour needs a fill" : "");
  if (t.owner && pours.some(i => Ref.gapOf(t.layers[layer], [{k: "poly", rings: [i.points]}], 1) === 0)) return t.what + " with another of its net on the layer";
  if (t.hole && v.wanted.some(i => i.powerPlane && i.shelved && i.layer === layer)) return t.what + " on a layer with a shelved plane";
  return t.what;
}
// The distance of two things on the layers they share, `far` when it is at least that; a plated hole's wall is copper too.
const surfaces = t => Object.fromEntries(Object.keys({...t.barrel, ...t.layers}).map(l => [l, [...t.layers[l] || [], ...t.barrel?.[l] || []]]));
function distance(a, b, far = 1) { const A = surfaces(a), B = surfaces(b); let g = far; for (const l of Object.keys(A)) if (B[l]) g = Math.min(g, Ref.gapOf(A[l], B[l], g)); return g; }
const meets = (a, b) => distance(a, b) < 1e-6;
const names = list => [...new Set(list)].sort().join(" and ") || "nothing";
const covering = (list, layer, points) => list.filter(t => t.layers[layer] && points.some(q => t.layers[layer].some(s => Ref.pointGap(...q, s) === 0)));

// ---------------------------------------------------------------- relations 1 to 3
// Before anything is plotted: the board holds the items its edits left, as they left them.
function kept(v) {
  const fails = [], want = new Map(v.wanted.map(i => [i.id, i])), have = new Map(v.d.items.map(i => [i.id, i])), same = (a, b) => typeof a === "number" ? Math.abs(a - b) < 1e-5 : a && typeof a === "object" ? Object.keys(a).every(k => same(a[k], b?.[k])) && (!Array.isArray(a) || a.length === b?.length) : (a ?? "") === (b ?? "");
  const fail = (i, says) => fails.push({relation: 1, consumer: "board", says, detail: `${i.id} after ${v.b.steps.map(s => s.do + (s.how ? " by " + s.how : "")).join(", ") || "opening"}`});
  for (const [id, i] of want) { const o = have.get(id); if (!o) fail(i, "lost a " + i.kind); else for (const k of Object.keys(i)) if (!same(i[k], o[k])) fail(i, `changed the ${k} of a ${i.kind}`); }
  for (const [id, i] of have) if (!want.has(id)) fail(i, "still has a " + i.kind);
  return fails;
}
// 1. The plotted copper of a layer is the board's copper, and every hole is drilled; what is left out has a warning.
function plotted(v) {
  const fails = [], {film, out} = v, all = [...v.copper.filter(settled), ...v.filled];
  for (const layer of film.copper) {
    const {lost, extra} = differences(film, layer, film.images[layer], all, [...all, ...v.items.map(t => ({layers: t.drawn || {}}))]);
    for (const m of lost) {
      const owners = covering(all, layer, m.points); for (const t of owners) v.lost.add(t.net);
      fails.push({relation: 1, consumer: "films", says: "lack a " + names(owners.map(t => lostHow(v, t, layer))), at: m.at, detail: `${layer}: ${m.size.toFixed(2)} mm2 of ${owners.map(t => t.id ?? t.n)} not plotted; warnings: ${out.warnings.join(" | ") || "none"}`});
    }
    for (const m of extra) {
      const owners = covering(v.gone, layer, m.points); for (const t of owners) v.lost.add(t.net);
      fails.push({relation: 1, consumer: "films", says: "plot " + (owners.length ? "a " + names(owners.map(t => t.what)) : "copper that no object makes"), at: m.at, detail: `${layer}: ${m.size.toFixed(2)} mm2 plotted that no object makes`});
    }
  }
  for (const id of v.stale) { const i = v.wanted.find(i => i.id === id); if (!out.warnings.some(w => /were filled/.test(w) && w.includes(`${i.net || "No Net"} on ${i.layer}`))) fails.push({relation: 1, consumer: "films", says: "show a pour that needed a fill without a warning that names it", detail: `${id}; warnings: ${out.warnings.join(" | ") || "none"}`}); }
  for (const t of v.items) if (t.what === "copper text" && !Object.keys(t.layers).length) fails.push({relation: 1, consumer: "films", says: "lack a copper text", at: t.at, detail: t.id});
  // Artwork that is not copper is on some film.
  for (const i of v.wanted) if (i.kind === "graphic" && !film.copper.includes(i.layer) && i.layer !== "Keepout") {
    const a = i.points[0], b = i.points[1], q = film.at(...(i.fill ? Ref.insideOf({rings: [i.points]}) : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]));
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

// A pour the engine takes to need a fill is one an edit came near: within NEAR mm of its outline.
const NEAR = 3;
function dated(v) {
  const fails = [], before = new Map(v.b.items.map(i => [i.id, i])), touched = v.b.steps.flatMap(s => s.item ? [s.item] : [s.id, ...(s.ids || [])].flatMap(id => [before.get(id), v.wanted.find(i => i.id === id)])).filter(Boolean);
  const spot = i => ({k: "poly", rings: [i.points || [[i.x - 1, i.y - 1], [i.x + 1, i.y - 1], [i.x + 1, i.y + 1], [i.x - 1, i.y + 1]]]});
  const level = (a, b) => a.kind !== "polygon" || [b.layer, "Multi"].includes(a.layer);
  for (const id of v.late) { const i = v.wanted.find(i => i.id === id); if (!v.stale.has(id) && !(i && touched.some(o => level(o, i) && Ref.gapOf([spot(o)], [spot(i)], NEAR) < NEAR))) fails.push({relation: 4, consumer: "pour engine", says: "takes a pour that no edit came near to need a fill", at: i?.points[0], detail: id}); }
  for (const id of v.stale) if (!v.late.has(id)) fails.push({relation: 4, consumer: "pour engine", says: "takes a pour whose board was edited for filled", detail: id});
  return fails;
}

// The copper a pour's own fill should have, worked out coarsely: solid wherever its outline has room for it, none in an
// opening, less than solid when it is hatched, and on the pads and vias of its net it is meant to join. An area
// imported or poured before it is taken to keep it out, whatever its net.
const ROOM = .3; // mm beyond a clearance: where a fill has that much room no width or neck setting takes it away
function filling(v) {
  const fails = [], {film} = v, solid = i => ({k: "poly", rings: [i.points]}), pours = v.wanted.filter(i => i.kind === "polygon" && !i.cutout && !i.shelved && !i.powerPlane);
  const say = (i, says, at, detail) => fails.push({relation: 1, consumer: "pour engine", says, at, detail: `${i.id} (${i.net || "no net"}) on ${i.layer}: ${detail}`});
  const rim = Ref.edgesOf({k: "poly", rings: [v.b.outline]}).map(([a, b]) => ({k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: 0}));
  pours.forEach((i, n) => {
    const own = i.clearance ?? RULE.clearance, what = "pour" + (i.net ? "" : " of no net"), areas = [...v.pours.filter(settled), ...v.filled].filter(t => t.id === i.id).flatMap(t => t.layers[i.layer] || []);
    const has = film.paint(film.blank(), areas), room = film.paint(film.blank(), [solid(i)], -EDGE), never = film.blank(), off = (shapes, by) => film.paint(room, shapes, by, 0);
    const before = pours.filter((o, k) => o !== i && o.layer === i.layer && (o.pourIndex < i.pourIndex || o.pourIndex === i.pourIndex && k < n)), openings = v.wanted.filter(o => o.cutout ? [i.layer, "Multi"].includes(o.layer) : o.layer === "Keepout");
    const joins = t => i.net && t.net === i.net && t.hole !== undefined, styleAt = t => t.what.endsWith("via") ? i.viaConnectStyle : i.connectStyle;
    for (const t of [...v.items, ...v.regions]) {
      const on = surfaces(t)[i.layer] || (t.hole?.layers.includes(i.layer) ? [t.hole.shape] : []);
      off(on, t.what === "copper text" ? own + 2 * ROOM : joins(t) && styleAt(t) === "direct" ? EDGE : own + ROOM);
    }
    off(before.map(solid), Math.max(own, ...before.map(o => o.clearance ?? 0)) + ROOM); off(openings.map(solid), own + ROOM); off(rim, RULE.edge + ROOM);
    if (v.b.split && !/^Inner/.test(i.layer)) off([{k: "poly", rings: [v.b.split.flex]}], RULE.edge + ROOM);
    film.paint(never, openings.map(solid), -EDGE);
    const lost = film.blank(), wrong = film.blank(); let all = 0, got = 0;
    for (let k = 0; k < has.length; k++) { if (room[k]) { all++; if (has[k]) got++; else lost[k] = 1; } if (has[k] && never[k]) wrong[k] = 1; }
    if (i.fillMode === "hatched") { if (all && (got < .15 * all || got > .8 * all)) say(i, `fills a hatched ${what} ${got > .8 * all ? "solid" : "with next to nothing"}`, i.points[0], `${Math.round(100 * got / all)} % covered`); }
    else for (const m of blobs(lost, film)) say(i, `leaves out copper a ${what} has room for${v.items.some(t => t.what === "copper text" && t.layers[i.layer] && Math.hypot(t.at[0] - m.at[0], t.at[1] - m.at[1]) < 3) ? " beside a copper text" : ""}`, m.at, `${m.size.toFixed(2)} mm2`);
    for (const m of blobs(wrong, film)) say(i, `fills an opening of a ${what}`, m.at, `${m.size.toFixed(2)} mm2`);
    // A pad or a via well inside the outline, clear of everything that keeps the fill away: its land there, or its barrel.
    for (const t of v.items) if (joins(t) && surfaces(t)[i.layer] && Ref.depth(...t.at, solid(i)) > 1.5 && ![...before, ...openings].some(o => Ref.pointGap(...t.at, solid(o)) < 1.5)) {
      const g = Ref.gapOf(surfaces(t)[i.layer], areas, 1), none = styleAt(t) === "none";
      if (none ? g < own - BAND : g > .005) say(i, `${none ? "joins" : "does not join"} a ${t.what} of its net`, t.at, `${t.id}: ${g.toFixed(3)} mm away`);
      // Relief spokes cross the air gap round a barrel, and leave most of it open.
      const wall = t.layers[i.layer] ? null : t.barrel?.[i.layer]?.[0];
      if (wall?.k === "circle" && styleAt(t) === "relief") {
        const r = wall.r + i.reliefAirGap / 2, crossed = Array.from({length: 72}, (_, k) => [wall.x + r * Math.cos(k * Math.PI / 36), wall.y + r * Math.sin(k * Math.PI / 36)]).filter(q => areas.some(s => Ref.pointGap(...q, s) === 0)).length;
        if (!crossed || crossed > 36) say(i, `joins the barrel of a ${t.what} of its net without spokes`, t.at, `${t.id}: copper on ${crossed} of 72 points of the air gap`);
      }
    }
  });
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
    const g = distance(a, b);
    note(a, b, g, {name: g < 1e-6 ? "short" : "gap", rule: RULE.clearance});
  }
  // A fill keeps its own clearance to everything that is not of its net.
  for (const t of all) if (t.owner && !t.owner.powerPlane) for (const o of all) if (o !== t && o.net !== t.net && !(o.owner?.powerPlane)) {
    const own = Math.min(...[t, o].map(x => x.owner?.clearance ?? RULE.clearance * (x.owner || x === t ? 1 : 9))), g = distance(t, o);
    if (g < own - BAND && !(o.owner && o.n < t.n)) fails.push({relation: 2, consumer: "pour engine", says: `fills too near a ${o.what}`, at: o.at, detail: `${key(t)} (${t.net || "no net"}) to ${key(o)} (${o.net || "no net"}): ${g.toFixed(3)} of ${own} mm`});
  }
  // An unplated hole keeps every net's copper off.
  for (const h of v.items) if (h.hole && !h.hole.plated) for (const t of all) if (t !== h) {
    let g = 1; for (const l of h.hole.layers) if (t.layers[l]) g = Math.min(g, Ref.gapOf([h.hole.shape], t.layers[l], g));
    note(h, t, g, {name: "hole", rule: RULE.clearance});
  }
  // The gap of two pours that comes from the setting of one is reported for that pour alone.
  const kept = e => e.g > 1e-6 && e.a.owner && e.b.owner && report.violations.some(f => f.type === "pourClearance" && f.otherId == null && [e.a.id, e.b.id].includes(f.id));
  for (const [k, e] of expected) if (!found.has(k)) { if (!kept(e)) fails.push({relation: 2, consumer: "DRC", says: `misses a ${e.kind.name} of ${names([e.a.what, e.b.what])}`, at: e.a.at || e.b.at, detail: `${key(e.a)} (${e.a.net || "no net"}) and ${key(e.b)} (${e.b.net || "no net"}): ${e.g.toFixed(3)} mm`}); }
    else if (e.g < 1e-6 && e.a.net && e.b.net && !found.get(k).some(f => f.type === "short") ) fails.push({relation: 2, consumer: "DRC", says: `does not call ${names([e.a.what, e.b.what])} that touch a short`, at: e.a.at || e.b.at, detail: `${key(e.a)} and ${key(e.b)}: ${[...new Set(found.get(k).map(f => f.type))]}`});
  // Copper of no net is no short by itself; it is one when it joins two nets.
  const bridges = [];
  for (const t of all) if (!t.net && !(t.hole && !t.hole.plated)) {
    const nets = [...new Set(all.filter(o => o.net && meets(t, o)).map(o => o.net))]; if (nets.length > 1) bridges.push(t);
    if (nets.length > 1 && !report.violations.some(f => f.type === "short" && nets.filter(n => f.subject?.nets?.includes(n)).length > 1)) fails.push({relation: 2, consumer: "DRC", says: `does not call two nets joined by a ${t.what} a short`, at: t.at, detail: `${key(t)} joins ${nets}`});
  }
  // The outputs check the fill they plot against the same rule, each object near a fill by its own finding.
  const checked = new Set((v.out.pourClearance || []).map(f => pair(f.id, f.otherId))), area = t => t.n != null;
  if (!v.stale.size) for (const [k, e] of expected) if (area(e.a) !== area(e.b) && !checked.has(k)) fails.push({relation: 2, consumer: "output check", says: `misses a ${e.kind.name} of ${names([e.a.what, e.b.what])}`, at: e.a.at, detail: `${key(e.a)} and ${key(e.b)}: ${e.g.toFixed(3)} mm; warnings: ${v.out.warnings.join(" | ") || "none"}`});
  // Each piece of copper that touches an object is a finding of its own, also when the pieces have no pour to name them.
  const pieces = new Map();
  for (const t of all) if (t.id === null) for (const o of v.items) if (o.net !== t.net && Object.keys(t.layers).some(l => o.layers[l] && Ref.gapOf(t.layers[l], o.layers[l], 1) === 0)) pieces.set(o, [...(pieces.get(o) || []), t]);
  for (const [o, list] of pieces) {
    const n = (found.get(pair(null, o.id)) || []).length;
    if (n && n < list.length) fails.push({relation: 2, consumer: "DRC", says: `reports one of several regions without a pour that touch a ${o.what}`, at: o.at, detail: `${o.id}: ${n} of ${list.length}`});
  }
  // Copper inside a keep-out.
  for (const i of v.wanted) if (i.layer === "Keepout") for (const t of all) {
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
  for (const f of report.violations) if (f.subject?.bridge && ![f.id, f.otherId].some(id => bridges.some(t => t.id === id))) fails.push({relation: 2, consumer: "DRC", says: "reports a short through copper of no net that joins no two nets", at: f.at, detail: `${f.id} and ${f.otherId}: ${f.detail}`});
  for (const [k, list] of found) if (!expected.has(k) && !unsure.has(k)) for (const f of list) if (CLEAR.has(f.type) && f.what !== "Keep-out" && !f.subject?.bridge && f.otherId != null && [f.id, f.otherId].every(id => !v.stale.has(id))) {
    const [a, b] = kinds.get(k) || [f.id, f.otherId].map(id => all.find(t => t.id === id) || {what: "?"});
    fails.push({relation: 2, consumer: "DRC", says: `reports a ${f.type} of ${names([a.what, b.what])} that are apart`, at: f.at, detail: `${f.id} and ${f.otherId}: ${f.title} ${f.actual} of ${f.required}`}); break;
  }
  return fails;
}

// 3. Connectivity's islands and shorts are what the films and the plated holes join. A net whose copper relation 1 found
// wrong in the films is not judged: that is reported already.
function joins(v) {
  const fails = [], c = connectivity(v.p), groups = Ref.islands(v.film), nets = new Map(), touching = new Set();
  // (A hole with no land at all stands on the copper that meets its wall, on a piece of its own where none does.)
  const spot = t => {
    for (const l of Object.keys(t.layers)) { const g = groups.islandAt(l, ...t.at); if (g) return g; }
    return Object.keys(t.layers).length ? 0 : groups.islandOf(t.hole) || t;
  };
  // Objects by the piece of copper they stand on. A net's pieces are counted by its objects: poured copper alone is none.
  const on = v.copper.filter(t => settled(t) && Object.keys(surfaces(t)).length).map(t => ({t, g: spot(t)})).filter(x => x.g);
  for (const {t, g} of on) if (t.net && (t.hole !== undefined || ["track", "copper drawing"].includes(t.what))) { if (!nets.has(t.net)) nets.set(t.net, new Map()); const m = nets.get(t.net); if (!m.has(g)) m.set(g, []); m.get(g).push(t); }
  // Copper that almost touches may or may not join in the image.
  const list = v.copper;
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) for (const l of Object.keys(list[i].layers)) if (list[j].layers[l]) {
    const g = Ref.gapOf(list[i].layers[l], list[j].layers[l], 1); if (g > 1e-6 && g < TOUCH) { touching.add(list[i].net); touching.add(list[j].net); }
  }
  const waits = v.waits ? " while a pour needs a fill" : "", missing = new Set([...v.lost, ...v.wanted.filter(i => v.stale.has(i.id) || v.late.has(i.id)).map(i => i.net)]);
  for (const [net, m] of nets) {
    if (touching.has(net) || missing.has(net)) continue;
    const row = c.nets.find(n => n.name === net), ends = [...m.values()].flat(), via = names([...v.copper, ...v.gone].filter(t => t.net === net && t.n != null).map(t => t.what));
    if (!row) { fails.push({relation: 3, consumer: "connectivity", says: "does not list a net with a " + names(ends.map(t => t.what)), at: ends[0].at, detail: net}); continue; }
    if (row.islands !== m.size) fails.push({relation: 3, consumer: "connectivity", says: `finds ${row.islands > m.size ? "more" : "fewer"} pieces of a net of ${names(ends.map(t => t.what))} with ${via}${waits}`, at: ends[0].at, detail: `${net}: ${row.islands}, the films join it into ${m.size}`});
    const others = new Set([...m.keys()].flatMap(g => on.filter(x => x.g === g && x.t.net && x.t.net !== net).map(x => x.t.net))), shorted = !!row.shorted;
    // Named by the objects that touch, of two nets or of one and none.
    if (others.size && !shorted) {
      const here = [...m.keys()].flatMap(g => on.filter(x => x.g === g).map(x => x.t)), pairs = new Set(here.filter(t => t.net === net).flatMap(t => here.filter(o => o.net !== net && meets(t, o)).map(o => names([t.what, o.what]))));
      for (const pair of pairs.size ? pairs : ["nothing"]) fails.push({relation: 3, consumer: "connectivity", says: "does not call a short: " + pair, at: ends[0].at, detail: `${net} with ${[...others]}`});
    }
    if (!others.size && shorted && ![...touching].length) fails.push({relation: 3, consumer: "connectivity", says: "calls a short on a net of " + names(ends.map(t => t.what)) + " that touches no other", at: ends[0].at, detail: net});
  }
  // A short is of two objects that touch, or of the copper of no net that joins their nets.
  const called = id => v.copper.filter(t => t.id === id);
  for (const s of c.shorts) if (!s.bridge && !called(s.fromId).some(a => called(s.toId).some(b => meets(a, b)))) fails.push({relation: 3, consumer: "connectivity", says: `calls a short of ${names([...called(s.fromId), ...called(s.toId)].map(t => t.what))} that are apart`, at: s.from, detail: `${s.fromId} and ${s.toId}: ${s.nets}`});
  return fails;
}

module.exports = {PIXEL, settled, differences, taken, lostHow, covering, names, blobs, outputs, drc, connectivity, survey, kept, dated, plotted, filling, clearances, joins};
