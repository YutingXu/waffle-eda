"use strict";
// End-to-end pipeline for one corpus project: import -> model checks against the source ->
// outputs -> comparison with the original tool's own outputs -> native round trip.
//
// The oracles are never Waffle:
//   model checks   the source file read by an independent minimal reader in this folder
//                  (altium-oracle.cjs, kicad-oracle.cjs), never the importer;
//   output checks  fabrication files the source tool generated and the project ships;
//   round trip     Waffle's own first-generation outputs, which must be reproduced exactly.
// A snapshot of Waffle's own output is never used as the reference for correctness.
//
// Every check yields {id, pass, metric, detail}. Gating checks fail the suite unless
// known-failures.json lists them with a bug reference; informational ones never gate.
// The caller loads the app modules (modules.cjs) before requiring this file.

const C = require("../formats/gerber-compare.cjs");
const GerberCheck = require("../formats/gerber-check.cjs");
const Films = require("../altium-fidelity/films.cjs");
const AltiumOracle = require("./altium-oracle.cjs");
const KicadOracle = require("./kicad-oracle.cjs");
const EagleOracle = require("./eagle-oracle.cjs");
const {TOL, face, faceRow, landOf, segRow, arcRow} = require("./pipeline-rows.cjs");
const Render = require("./render.cjs");
const NativeSave = require("../support/native-save.cjs");

const DATE = new Date("2025-01-01T12:00:00Z");

// ------------------------------------------------------------------ helpers
const round = (v, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const mod = (a, m) => ((a % m) + m) % m;
function check(id, pass, metric = {}, detail = [], gating = true) {
  return {id, pass:!!pass, gating, metric, detail:detail.slice(0, 6)};
}
function inc(o, k, n = 1) { o[k] = (o[k] || 0) + n; return o; }

// Waffle layer names to the oracle's neutral names.
function neutralLayer(name) {
  if (name === "Top") return "top";
  if (name === "Bottom") return "bottom";
  if (name === "Multi") return "multi";
  const m = /^Inner (\d+)$/.exec(name || "");
  return m ? "mid" + m[1] : String(name || "").toLowerCase();
}
const COPPER = l => l === "top" || l === "bottom" || /^mid\d+$/.test(l);

// Spatial multiset matching. A row is {cat, v:[...], alt?:[...], tol:[...], ref}.
function match(source, output) {
  const cell = 0.05, key = (cat, x, y) => cat + "|" + Math.floor(x / cell) + "," + Math.floor(y / cell);
  const grid = new Map();
  for (const row of output) {
    const k = key(row.cat, row.v[0], row.v[1]);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(row);
  }
  const close = (a, b, tol) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) <= tol[i]);
  const missing = [], pairs = [];
  // The nearest free row within tolerance, not the first: where many short rows lie within tolerance of each other
  // (an arc drawn as micrometre segments), the first would take another row's exact match and leave rows unpaired.
  const gap = (v, w) => Math.max(...v.map((x, i) => Math.abs(x - w[i])));
  for (const row of source) {
    let found = null, best = Infinity;
    for (const v of [row.v, row.alt].filter(Boolean)) {
      const cx = Math.floor(v[0] / cell), cy = Math.floor(v[1] / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const cand of grid.get(row.cat + "|" + (cx + dx) + "," + (cy + dy)) || []) {
          if (cand.used || !close(v, cand.v, row.tol)) continue;
          const d = gap(v, cand.v);
          if (d < best) { best = d; found = cand; }
        }
      }
      if (best === 0) break;
    }
    if (found) { found.used = true; pairs.push([row, found]); } else missing.push(row);
  }
  const extra = output.filter(r => !r.used);
  for (const r of output) delete r.used;
  return {matched:pairs.length, missing, extra, pairs};
}
const describe = r => r.cat + " " + r.v.map(x => round(x, 4)).join(",") + (r.ref ? " " + r.ref : "");

// ------------------------------------------------------------------ Waffle side
function boardOf(model) { return model.documents.find(d => d.kind === "pcb"); }
function defsOf(model) { return new Map(model.library.map(d => [d.id, d])); }

// A stroked path (track, graphic, footprint shape) as rows: one arc row, or one row per segment.
function pathRows(rows, layer, item, place, net, ref) {
  const A = Waffle, arc = item.arc || A.pathArc?.(item);
  if (arc && arc.r > 0) {
    const sweep = A.arcSweep(arc), at = t => place(A.arcPoint(arc, t));
    rows.arcs.push(arcRow(layer, place(arc.c), arc.r, item.width || 0, sweep, at(arc.start), at(arc.start + sweep), at(arc.start + sweep / 2), net, ref));
    return;
  }
  const pts = item.points || [];
  for (let i = 0; i + 1 < pts.length; i++) rows.tracks.push(segRow(layer, place(pts[i]), place(pts[i + 1]), item.width || 0, net, ref));
}
// Placed copper from the Waffle model, in the Waffle frame (mm, Y down). A part's angle is its rotation as KiCad and Altium
// count it. EAGLE (eagle) counts that of a part on the bottom half a turn apart, as Waffle stores it (model.js pcbMirror).
function waffleCopper(model, {eagle = false} = {}) {
  const A = Waffle, board = boardOf(model), defs = defsOf(model);
  const rows = {tracks:[], arcs:[], pads:[], vias:[], slots:[]}, parts = [];
  const path = (layer, item, place, net, ref) => pathRows(rows, layer, item, place, net, ref);
  function pad(p, at, angle, layer, ref, mirror = false) {
    if (p.drill > 0 && p.slotLength > p.drill) {
      const slotTurn = (p.slotAngle || 0) * (mirror ? -1 : 1);
      const turn = (angle + slotTurn) * Math.PI / 180, half = (p.slotLength - p.drill) / 2;
      const dx = Math.cos(turn) * half, dy = Math.sin(turn) * half;
      rows.slots.push(segRow(p.plated !== false ? "plated" : "non-plated",
        [at[0] - dx, at[1] - dy], [at[0] + dx, at[1] + dy], p.drill, "", ref));
    }
    if (p.holeOnly || !(layer === "multi" || COPPER(layer))) return;
    const faces = layer === "multi" ? ["top", "bottom"] : [layer];
    for (const f of faces) {
      const s = p.padStack ? p.padStack[f === "top" ? "Top" : "Bottom"] : p;
      if (!s) continue;
      const shape = s.shape || p.shape, ratio = s.roundrectRadiusRatio ?? p.roundrectRadiusRatio;
      const radius = shape === "roundrect" ? (ratio ?? 0.25) * Math.min(s.w, s.h) : 0;
      if (p.plated === false && p.drill > 0 && p.drill >= Math.min(s.w, s.h) - 1e-6) continue;  // the hole removes the land
      const g = face(shape, s.w, s.h, angle, radius);
      const poly = shape === "custom" && (s.poly || p.poly);
      if (g) rows.pads.push(faceRow(f, g, at[0], at[1], p.drill, ref, poly ? landOf(poly, angle, mirror) : undefined));
    }
  }
  const keep = item => !(item.keepout || item.layer === "Keepout" || item.sourcePour != null || item.fill || item.closed);
  const via = (v, at, net) => rows.vias.push({cat:neutralLayer(v.fromLayer || "Top") + "-" + neutralLayer(v.toLayer || "Bottom"),
    v:[at[0], at[1], v.diameter, v.drill], tol:[TOL.mm, TOL.mm, TOL.mm, TOL.mm], net:net || ""});
  for (const item of board.items) {
    const layer = neutralLayer(item.layer);
    if (item.kind === "track" && COPPER(layer) && keep(item)) path(layer, item, q => q, item.net || "", "track");
    else if (item.kind === "via") via(item, [item.x, item.y], item.net);
    else if (item.kind === "pad") pad(item, [item.x, item.y], item.angle || 0, neutralLayer(item.layer || "Multi"), "free pad " + (item.number || ""));
    else if (item.kind === "part") {
      const def = defs.get(item.def);
      parts.push({ref:item.ref, x:item.x, y:item.y, angle:eagle ? item.angle || 0 : -A.pcbMirror.rotation(item, defs), side:item.layer === "Bottom" ? "bottom" : "top"});
      for (const s of def?.footprint?.shapes || []) {
        const l = neutralLayer(WaffleLayers.shapeLayer(item, s));
        if (COPPER(l) && !s.fill && !s.closed && !s.keepout && (s.kind === "path" || s.kind === "track" || s.points || s.arc))
          path(l, s, q => A.world(q, item), "", item.ref);
      }
      for (const p of A.pins(item, def, "pcb")) {
        // A footprint-owned via (Altium: a via whose component is set) is a via, not a pad.
        if (p.kind === "via") { via(p, p.at, p.net); continue; }
        const angle = (item.mirror ? -(p.angle || 0) : (p.angle || 0)) + (item.angle || 0);
        pad(p, p.at, angle, neutralLayer(WaffleLayers.padLayer(item, p)), item.ref + "." + p.number, item.mirror);
      }
    }
  }
  return {rows, parts};
}

// Pin -> net groups recorded on the Waffle board.
function waffleBoardNets(model) {
  const board = boardOf(model), defs = defsOf(model), groups = new Map();
  for (const item of board.items) {
    if (item.kind !== "part") continue;
    for (const p of Waffle.pins(item, defs.get(item.def), "pcb")) {
      if (p.kind === "via") continue;  // footprint-owned vias are not pins
      const net = item.pinNets?.[p.number] ?? p.net ?? "";
      if (!net) continue;
      if (!groups.has(net)) groups.set(net, new Set());
      groups.get(net).add(item.ref + "." + p.number);
    }
  }
  return groups;
}

// Compare two pin->net group maps by membership (the partition) and by name.
// Single-pin nets carry no connectivity and some tools omit them, so they are not compared.
function compareNets(source, actual) {
  // Designators compare case-insensitively (Altium's are; a board can spell one differently from its schematic).
  const sig = groups => new Map([...groups].filter(([, m]) => m.size > 1).map(([n, m]) => [[...m].map(p => p.toUpperCase()).sort().join(" "), n]));
  const a = sig(source), b = sig(actual);
  const missing = [...a.keys()].filter(k => !b.has(k)), extra = [...b.keys()].filter(k => !a.has(k));
  const renamed = [...a].filter(([k, n]) => b.has(k) && b.get(k) !== n).map(([k, n]) => n + " -> " + b.get(k));
  // Describe each missing group by its closest extra group: the pins it lost and gained.
  const diff = missing.map(k => {
    const want = new Set(k.split(" ")), best = extra.map(e => e.split(" ")).sort((x, y) => y.filter(p => want.has(p)).length - x.filter(p => want.has(p)).length)[0] || [];
    const have = new Set(best), lost = [...want].filter(p => !have.has(p)), gained = best.filter(p => !want.has(p));
    return "net " + a.get(k) + ": " + want.size + " pins" + (best.length ? ", closest has " + best.length : "") +
      (lost.length ? "; lost " + lost.slice(0, 8).join(" ") : "") + (gained.length ? "; gained " + gained.slice(0, 8).join(" ") : "");
  });
  return {groups:a.size, missing, extra, renamed, diff};
}

// ------------------------------------------------------------------ source side (Altium)
// Source copper in the Waffle frame. Polygon-owned primitives are the stored pour (counted
// separately, compared through the plots); keep-outs are not copper.
function altiumCopper(src) {
  const flip = (x, y) => [x, -y], rows = {tracks:[], arcs:[], pads:[], vias:[], slots:[]}, owned = {polygonTracks:0, polygonArcs:0, keepouts:0};
  for (const t of src.tracks) {
    if (!COPPER(t.layer)) continue;
    if (t.keepout) { owned.keepouts++; continue; }
    if (t.polygon !== 0xffff) { owned.polygonTracks++; continue; }
    rows.tracks.push(segRow(t.layer, flip(t.x1, t.y1), flip(t.x2, t.y2), t.width, t.component ? "" : t.net, t.component || "track"));
  }
  for (const a of src.arcs) {
    if (!COPPER(a.layer)) continue;
    if (a.keepout) { owned.keepouts++; continue; }
    if (a.polygon !== 0xffff) { owned.polygonArcs++; continue; }
    const sweep = mod(a.end - a.start, 360) || 360, rad = d => d * Math.PI / 180;
    const pt = d => flip(a.cx + a.r * Math.cos(rad(d)), a.cy + a.r * Math.sin(rad(d)));
    rows.arcs.push(arcRow(a.layer, flip(a.cx, a.cy), a.r, a.width, sweep, pt(a.start), pt(a.start + sweep), pt(a.start + sweep / 2), a.component ? "" : a.net, a.component || "arc"));
  }
  for (const p of src.pads) {
    const ref = (p.component || "free pad") + "." + p.name;
    if (p.slot) {
      const [a, b] = p.slot.ends.map(([x, y]) => flip(x, y));
      rows.slots.push(segRow(p.plated ? "plated" : "non-plated", a, b, p.slot.width, "", ref));
    }
    const faces = p.layer === "multi" ? ["top", "bottom"] : COPPER(p.layer) ? [p.layer] : [];
    for (const f of faces) {
      const s = p.stack[f];
      if (!(s.w > 0 && s.h > 0)) continue;
      if (!p.plated && p.drill > 0 && p.drill >= Math.min(s.w, s.h) - 1e-6) continue;  // the hole removes the land
      const radius = s.shape === "roundrect" ? (s.cornerPct ?? 50) / 100 * Math.min(s.w, s.h) / 2 : 0;
      const g = face(s.shape, s.w, s.h, -p.rotation, radius);
      if (g) rows.pads.push(faceRow(f, g, p.x, -p.y, p.drill, ref));
    }
  }
  for (const v of src.vias) rows.vias.push({cat:v.from + "-" + v.to, v:[v.x, -v.y, v.diameter, v.drill], tol:[TOL.mm, TOL.mm, TOL.mm, TOL.mm], net:v.net});
  const parts = src.components.map(c => ({ref:c.designator, x:c.x, y:-c.y, angle:-c.rotation, side:c.layer}));
  return {rows, parts, owned};
}

// ------------------------------------------------------------------ model checks
// Approximations: geometry the model holds in a different, equivalent form. A source arc drawn
// as chords that stay on its circle, or a parametric pad replaced by an outline of the same
// extent and area, passes the geometry check and is counted by the "-parametric" check.
function approximatePads(m) {
  const found = [];
  for (const s of [...m.missing]) {
    const face = s.cat.split("|")[0];
    const c = m.extra.find(e => e.cat === face + "|custom" && Math.abs(e.v[0] - s.v[0]) <= TOL.mm && Math.abs(e.v[1] - s.v[1]) <= TOL.mm &&
      Math.abs(e.v[2] - s.v[2]) <= TOL.mm && Math.abs(e.v[3] - s.v[3]) <= TOL.mm && Math.abs(e.area - s.area) <= Math.max(0.01 * s.area, 1e-4));
    if (!c) continue;
    m.missing.splice(m.missing.indexOf(s), 1); m.extra.splice(m.extra.indexOf(c), 1); found.push(s.cat + " as custom outline " + s.ref);
  }
  return found;
}
function approximateArcs(arcs, tracks) {
  const found = [], mod2 = a => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  for (const s of [...arcs.missing]) {
    const {c, r, width, p0, p1, mid, full} = s.geom, ang = q => Math.atan2(q[1] - c[1], q[0] - c[0]);
    const t0 = ang(p0), span = full ? 2 * Math.PI : mod2(ang(p1) - t0), forward = full || mod2(ang(mid) - t0) <= span;
    const inside = q => { const d = forward ? mod2(ang(q) - t0) : mod2(t0 - ang(q)); return d <= (forward ? span : 2 * Math.PI - span) + 1e-6; };
    const on = q => Math.abs(Math.hypot(q[0] - c[0], q[1] - c[1]) - r) <= 0.005 && inside(q);
    const chords = tracks.extra.filter(t => t.cat === s.cat && Math.abs(t.v[4] - width) <= TOL.mm && on([t.v[0], t.v[1]]) && on([t.v[2], t.v[3]]));
    const length = chords.reduce((n, t) => n + Math.hypot(t.v[2] - t.v[0], t.v[3] - t.v[1]), 0), want = r * (full ? 2 * Math.PI : Math.abs(s.v[4]) * Math.PI / 180);
    if (!chords.length || Math.abs(length - want) > Math.max(0.02 * want, 0.01)) continue;
    arcs.missing.splice(arcs.missing.indexOf(s), 1);
    for (const t of chords) tracks.extra.splice(tracks.extra.indexOf(t), 1);
    found.push(s.cat + " arc r=" + round(r, 3) + " as " + chords.length + " chords");
  }
  return found;
}
function primitiveChecks(source, actual, label) {
  const out = [], kinds = ["tracks", "arcs", "pads", "vias"], m = {};
  if (source.rows.slots) kinds.push("slots");
  for (const kind of kinds) m[kind] = match(source.rows[kind], actual.rows[kind]);
  const approximated = {arcs:approximateArcs(m.arcs, m.tracks), pads:approximatePads(m.pads)};
  for (const kind of kinds) {
    const {missing, extra, pairs} = m[kind], byCat = {};
    for (const r of missing) inc(byCat, "missing " + r.cat);
    for (const r of extra) inc(byCat, "extra " + r.cat);
    let nets = 0;
    const netDetail = [];
    for (const [s, w] of pairs) {
      const sn = s.net || "", wn = w.net || "";
      if (sn !== wn) { nets++; netDetail.push(describe(s) + " net " + (sn || "(none)") + " -> " + (wn || "(none)")); }
    }
    out.push(check("model." + kind, !missing.length && !extra.length && !nets,
      {source:source.rows[kind].length, waffle:actual.rows[kind].length, matched:pairs.length, approximated:(approximated[kind] || []).length,
        missing:missing.length, extra:extra.length, netMismatch:nets, byCategory:byCat},
      [...missing.map(r => "missing " + describe(r)), ...extra.map(r => "extra " + describe(r)), ...netDetail]));
    if (approximated[kind]) out.push(check("model." + kind + "-parametric", !approximated[kind].length, {approximated:approximated[kind].length}, approximated[kind]));
  }
  // Placement of every component origin.
  const want = new Map(source.parts.map(p => [p.ref.toUpperCase(), p])), placement = [];
  let bad = 0;
  for (const p of actual.parts) {
    const s = want.get(p.ref.toUpperCase());
    if (!s) { bad++; placement.push("extra " + p.ref); continue; }
    want.delete(p.ref.toUpperCase());
    const d = Math.hypot(p.x - s.x, p.y - s.y), r = Math.abs(mod(p.angle - s.angle + 180, 360) - 180);
    if (d > TOL.mm || r > TOL.deg || p.side !== s.side) { bad++; placement.push(p.ref + " moved " + round(d) + " mm, " + round(r, 2) + " deg, " + s.side + " -> " + p.side); }
  }
  for (const ref of want.keys()) { bad++; placement.push("missing " + ref); }
  out.push(check("model.placement", !bad, {source:source.parts.length, waffle:actual.parts.length, wrong:bad}, placement));
  return out;
}

function outlineChecks(sourceRing, model) {
  const board = boardOf(model), ring = board.outline || [];
  const area = r => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);
  const box = r => r.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  if (!sourceRing.length) return check("model.outline", ring.length > 0, {reason:"source has no outline record"}, [], false);
  const sa = area(sourceRing), wa = area(ring), sb = box(sourceRing), wb = box(ring);
  const boxErr = Math.max(...sb.map((v, i) => Math.abs(v - wb[i])));
  return check("model.outline", ring.length >= 3 && Math.abs(sa - wa) <= Math.max(0.05, sa * 1e-4) && boxErr <= TOL.mm * 5,
    {sourceAreaMm2:round(sa, 3), waffleAreaMm2:round(wa, 3), boxErrorMm:round(boxErr, 4)});
}

// The Altium Board6 outline with arcs sampled (Waffle frame).
function altiumOutline(src) {
  const v = src.outline, ring = [];
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length];
    ring.push([a.x, -a.y]);
    if (a.arc && a.r > 0 && i + 1 < v.length) {
      const ang = p => Math.atan2(p.y - a.cy, p.x - a.cx), t0 = ang(a), t1 = ang(b);
      // Altium arcs run counter-clockwise from SA to EA; walk the direction that matches.
      const ccw = Math.abs(mod(t0 * 180 / Math.PI, 360) - mod(a.sa, 360)) < 1;
      let sweep = ccw ? mod(t1 - t0, 2 * Math.PI) : -mod(t0 - t1, 2 * Math.PI);
      for (let k = 1; k < 64; k++) { const t = t0 + sweep * k / 64; ring.push([a.cx + a.r * Math.cos(t), -(a.cy + a.r * Math.sin(t))]); }
    }
  }
  if (ring.length > 1 && Math.hypot(ring[0][0] - ring.at(-1)[0], ring[0][1] - ring.at(-1)[1]) < 1e-6) ring.pop();
  return ring;
}

function polygonChecks(sourceCount, model) {
  const board = boardOf(model);
  const pours = board.items.filter(i => i.kind === "polygon" && !i.cutout && !i.keepout).length;
  return check("model.pours", pours === sourceCount, {source:sourceCount, waffle:pours});
}

// A board file read by its independent oracle, as neutral rows: {kicad, copper:{rows, parts}, nets, outline, pours}.
// Each part is read when first asked for, so a reader that throws on one loses only that check.
function oracleBoard(file) {
  if (/\.brd$/i.test(file.name)) {
    const src = EagleOracle.readBoard(new TextDecoder().decode(file.bytes)), once = fn => { let value, done = false; return () => done ? value : (done = true, value = fn()); };
    const copper = once(() => EagleOracle.copper(src)), nets = once(() => EagleOracle.padNetGroups(src)), outline = once(() => EagleOracle.outline(src));
    return {kicad:false, eagle:true, get copper() { return copper(); }, get nets() { return nets(); }, get outline() { return outline(); },
      get pours() { return EagleOracle.pours(src); }, fixed:EagleOracle.fixed(src)};
  }
  const kicad = /\.kicad_pcb$/i.test(file.name);
  const src = kicad ? KicadOracle.readBoard(new TextDecoder().decode(file.bytes)) : AltiumOracle.readBoard(file.bytes);
  const once = fn => { let value, done = false; return () => done ? value : (done = true, value = fn()); };
  const copper = once(() => kicad ? KicadOracle.copper(src) : altiumCopper(src));
  const nets = once(() => kicad ? KicadOracle.padNetGroups(src) : AltiumOracle.padNetGroups(src));
  const outline = once(() => kicad ? KicadOracle.outline(src) : altiumOutline(src));
  // Every copper pour record, split planes included (Waffle keeps a split plane as a plane-layer pour).
  const pours = once(() => kicad ? src.zones.length : src.polygons.filter(p => /^(TOP|BOTTOM|MID\d+|PLANE\d+)$/i.test(p.layer.replace(/LAYER$/i, ""))).length);
  return {kicad, get copper() { return copper(); }, get nets() { return nets(); }, get outline() { return outline(); }, get pours() { return pours(); },
    // What the source does not let move on its own (Waffle frame); null when the reader does not know.
    fixed:kicad ? null : {refs:src.components.filter(c => c.fixed).map(c => c.designator), vias:src.vias.filter(v => v.fixed).map(v => [v.x, -v.y]),
      free:src.vias.filter(v => !v.fixed && v.net).map(v => [v.x, -v.y])}};
}
// The Waffle model against a board read by its oracle: primitives, placement, netlist, outline, pours.
// Rows are pushed to `out` as they are made, so the ones before a throw are kept.
function sourceChecks(source, model, label, out = []) {
  out.push(...primitiveChecks(source.copper, waffleCopper(model, source), label));
  const nets = compareNets(source.nets, waffleBoardNets(model));
  out.push(check("model.netlist", !nets.missing.length && !nets.extra.length && !nets.renamed.length,
    {groups:nets.groups, missing:nets.missing.length, extra:nets.extra.length, renamed:nets.renamed.length}, [...nets.diff, ...nets.renamed]));
  out.push(outlineChecks(source.outline, model));
  out.push(polygonChecks(source.pours, model));
  return out;
}

// ------------------------------------------------------------------ outputs
function generate(model, fixture, layers) {
  const F = WaffleFabOutputs, board = boardOf(model);
  const fab = F.build(model, board.id, {date:DATE, origin:fixture.origin || "auto", layers, pnp:true, drillDrawing:false,
    ...(fixture.drillOrigin && F.drillOriginFor ? {drillOrigin:fixture.drillOrigin} : {})});
  const bom = WaffleBOM.report(model, {titleBlock:false, columns:["designator", "quantity", "mpn"], now:DATE.toISOString()});
  const netlist = WaffleNetlist.protel(WaffleNetlist.extract(model, {source:"pcb", board:board.id}), {name:model.name, date:DATE.toISOString()});
  return {fab, bom, bomCsv:WaffleBOM.csv(bom), netlist};
}
const ext = name => (/\.([^.]+)$/.exec(name)?.[1] || "").toUpperCase();
// Dates and times are the only legitimate difference between two runs.
const normalise = text => String(text).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, "<date>")
  .replace(/\b\d{4}-\d\d-\d\d\b/g, "<date>").replace(/^(Date:\s*)\S+/gm, "$1<date>").replace(/^(Time:\s*)\S+/gm, "$1<time>");
function outputDigest(gen) {
  const out = {};
  for (const f of gen.fab.files) out[f.name] = normalise(typeof f.content === "string" ? f.content : JSON.stringify(f.content));
  out["bom.csv"] = normalise(gen.bomCsv);
  out["netlist.net"] = normalise(gen.netlist);
  return out;
}

// Protel netlist: "[" DESIGNATOR ... "]" parts and "(" NET "REF-PIN"... ")" net blocks.
function protelGroups(text, knownRefs) {
  const refs = new Set(knownRefs || []), groups = new Map();
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === "[") {
      if (i + 1 < lines.length && lines[i + 1] !== "]") refs.add(lines[i + 1]);
      while (i + 1 < lines.length && lines[i] !== "]") i++;
    } else if (lines[i] === "(") {
      const net = lines[++i];
      if (!net || net === ")") continue;
      const raw = [];
      while (i + 1 < lines.length && lines[i + 1] !== ")") raw.push(lines[++i]);
      if (lines[i + 1] === ")") i++;
      groups.set(net, raw);
    }
  }
  const sortedRefs = [...refs].sort((a, b) => b.length - a.length);
  const splitNode = n => {
    for (const r of sortedRefs) if (n.startsWith(r + "-")) return r + "." + n.slice(r.length + 1);
    let i = n.lastIndexOf("-");
    if (i <= 0) return n;
    while (i > 1 && n[i - 1] === "-") i--;
    return n.slice(0, i) + "." + n.slice(i + 1);
  };
  for (const [net, raw] of groups) groups.set(net, new Set(raw.map(splitNode)));
  return groups;
}

// Shipped plot comparison: per-layer XOR area on the shipped protocol's grid.
function plotChecks(gen, references, fixture) {
  const F = WaffleFabOutputs, fab = gen.fab;
  const legacy = F.originFor(fab.model, {...fab.options, origin:fixture.origin === "auto" ? "outline" : fixture.origin});
  const actual = F.originFor(fab.model, fab.options);
  const offset = Films.referenceOffset(fixture.plotOffsetMm, legacy, actual);
  const plots = fab.files.filter(f => f.kind === "gerber").map(f => ({layer:ext(f.name), text:f.content}));
  const films = Films.measure(references, plots, offset);
  const out = [];
  for (const [key, layer] of Object.entries(films.layers)) {
    const ref = references.find(r => r.key === key), cls = ref.layer === "profile" ? "profile" : /^G(TO|BO)$/.test(ref.layer) ? "legend"
      : /^G(TS|BS|TP|BP)$/.test(ref.layer) ? "mask" : /^G(TL|BL|\d+|P\d+)$/.test(ref.layer) ? "copper" : "other";
    const xor = offset ? layer.registeredXorMm2 : layer.xorMm2;
    const metric = {xorMm2:xor ?? null, missingMm2:offset ? layer.registeredMissingMm2 : layer.missingMm2, addedMm2:offset ? layer.registeredAddedMm2 : layer.addedMm2};
    if (xor == null) { out.push(check("plot." + key, false, {...metric, reason:layer.reason}, [], cls === "copper" || cls === "mask")); continue; }
    if (cls === "profile") {
      const p = layer.profile || {};
      out.push(check("plot." + key, p.centrelineDeviationMm != null && p.centrelineDeviationMm <= TOL.profileMm,
        {...metric, centrelineDeviationMm:p.centrelineDeviationMm, uniformWidthXorMm2:p.uniformWidthXorMm2}));
    } else if (cls === "copper") out.push(check("plot." + key, xor <= TOL.xorCopperMm2, metric));
    else if (cls === "mask") out.push(check("plot." + key, xor <= TOL.xorMaskMm2, metric));
    else out.push(check("plot." + key, true, metric, [], false));  // legend fonts differ by design: reported, not gated
  }
  return out;
}

function drillCheck(gen, referenceTexts, fixture) {
  if (!referenceTexts.length) return check("drill", true, {reason:"no shipped NC drill"}, [], false);
  const F = WaffleFabOutputs, fab = gen.fab;
  const parse = texts => texts.reduce((all, t) => { const p = C.parseExcellon(t); for (const k of ["hits", "slots", "warnings"]) all[k].push(...p[k]); return all; }, {hits:[], slots:[], warnings:[]});
  const out = parse(fab.files.filter(f => f.kind === "drill").map(f => f.content)), ref = parse(referenceTexts);
  const legacy = F.originFor(fab.model, {...fab.options, origin:fixture.origin === "auto" ? "outline" : fixture.origin});
  const frame = F.drillOriginFor?.(fab.model, fab.options) || F.originFor(fab.model, fab.options);
  const offset = Films.referenceOffset(fixture.drillOffsetMm, legacy, frame);
  const hits = offset ? out.hits.map(h => ({...h, x:h.x + offset[0], y:h.y + offset[1]})) : out.hits;
  const d = C.compareDrills(ref, {...out, hits}, TOL.drillMm);
  const metric = {referenceHits:d.ref, missing:d.missing.length, extra:d.extra.length, wrongSize:d.wrong.length, referenceSlots:d.slots.ref, slots:d.slots.out};
  return check("drill", !d.missing.length && !d.extra.length && !d.wrong.length && d.slots.ref === d.slots.out, metric,
    [...d.missing.slice(0, 3).map(h => "missing " + JSON.stringify(h)), ...d.extra.slice(0, 3).map(h => "extra " + JSON.stringify(h))]);
}

// Pick-and-place: Altium "Center-X(mm|mil)", KiCad "PosX". The shipped file's frame is aligned
// by the single translation that best fits all parts; each part must then agree.
function placementTable(text) {
  const lines = String(text).split(/\r?\n/), rows = [];
  let head = null, unit = 1;
  const cells = l => (l.match(/("([^"]*)"|[^,]+|(?<=,)(?=,|$))/g) || []).map(c => c.replace(/^"|"$/g, "").trim());
  for (const line of lines) {
    if (!head) {
      if (/designator|^#?\s*ref\b/i.test(line) && /(x|posx)/i.test(line)) {
        head = (/,/.test(line) ? cells(line) : line.replace(/^#\s*/, "").trim().split(/\s+/)).map(s => s.toLowerCase());
        if (/\(mil\)/i.test(line)) unit = 0.0254;
      }
      continue;
    }
    if (!line.trim() || /^#/.test(line)) continue;
    const c = /,/.test(line) ? cells(line) : line.trim().split(/\s+/), get = re => c[head.findIndex(h => re.test(h))];
    const ref = get(/^(designator|ref)$/);
    if (!ref) continue;
    rows.push({ref, x:+get(/^(center-x|mid x|posx|ref-x|x)/) * unit, y:+get(/^(center-y|mid y|posy|ref-y|y)/) * unit,
      rot:+get(/^rot/), side:/bottom|^b/i.test(get(/^(layer|side|tb)/) || "") ? "bottom" : "top"});
  }
  return rows;
}
function pnpCheck(gen, referenceText) {
  if (!referenceText) return check("pnp", true, {reason:"no shipped pick and place"}, [], false);
  const file = gen.fab.files.find(f => f.kind === "pnp");
  const ref = placementTable(referenceText), out = new Map(placementTable(file.content).map(r => [r.ref, r]));
  const pairs = ref.filter(r => out.has(r.ref)).map(r => [r, out.get(r.ref)]);
  const finite = (r, o) => [r.x, r.y, r.rot, o.x, o.y, o.rot].every(Number.isFinite);
  const validPairs = pairs.filter(([r, o]) => finite(r, o));
  const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
  const dx = median(validPairs.map(([r, o]) => r.x - o.x)), dy = median(validPairs.map(([r, o]) => r.y - o.y));
  const bad = [];
  let maxOffsetMm = 0, maxRotDeg = 0;  // how far the worst part is off, so a limit bounds more than the count
  for (const [r, o] of pairs) {
    if (!finite(r, o)) {
      bad.push(r.ref + " non-finite PnP value (ref=" + r.x + "," + r.y + "," + r.rot + " out=" + o.x + "," + o.y + "," + o.rot + ")");
      continue;
    }
    const d = Math.hypot(o.x + dx - r.x, o.y + dy - r.y), rot = Math.abs(mod(o.rot - r.rot + 180, 360) - 180);
    maxOffsetMm = Math.max(maxOffsetMm, d); maxRotDeg = Math.max(maxRotDeg, rot);
    if (d > TOL.placeMm || rot > TOL.rotDeg || o.side !== r.side) bad.push(r.ref + " " + round(d, 3) + " mm " + round(rot, 2) + " deg " + r.side + "/" + o.side);
  }
  const missing = ref.filter(r => !out.has(r.ref)).map(r => r.ref), extra = [...out.keys()].filter(k => !ref.some(r => r.ref === k));
  return check("pnp", !bad.length && !missing.length && !extra.length,
    {reference:ref.length, generated:out.size, frameOffsetMm:[round(dx, 4), round(dy, 4)], wrong:bad.length,
      maxOffsetMm:round(maxOffsetMm, 3), maxRotDeg:round(maxRotDeg, 2), missing:missing.length, extra:extra.length},
    [...bad, ...missing.map(r => "missing " + r), ...extra.map(r => "extra " + r)]);
}

// BOM: every populated designator the shipped BOM lists, its quantity, and MPN where present.
function expandRefs(text) {
  const out = [];
  for (const part of String(text).split(/\s*[,;]\s*|\s+/)) {
    const m = /^([^\d]*)(\d+)-([^\d]*)(\d+)$/.exec(part);
    if (m && m[1] === m[3] && +m[4] - +m[2] < 10000 && +m[4] >= +m[2]) for (let i = +m[2]; i <= +m[4]; i++) out.push(m[1] + i);
    else if (part) out.push(part);
  }
  return out;
}
// Shipped BOM headers vary by tool and template ("Qty.", "Quantity", "Manufacturer Part Number 1",
// "Manufacturer_Part_Number", "MPN"): compare them lower-cased, with punctuation, underscores and
// runs of whitespace folded to one space and a trailing index ("... 1") dropped.
function bomHeader(cell) {
  return String(cell ?? "").toLowerCase().replace(/[\s_.,:;#/\\()[\]-]+/g, " ").trim().replace(/\s+\d+$/, "");
}
const BOM_QTY = new Set(["qty", "quantity", "qnty", "count"]);
const BOM_MPN = new Set(["mpn", "manufacturer part number", "manufacturer part no", "manufacturer part", "manufacturer pn",
  "mfr part number", "mfr part no", "mfr part", "mfr pn", "mfg part number", "mfg part no", "mfg part", "mfg pn"]);
const BOM_DNP = new Set(["dnp", "dni", "dnf", "do not populate", "do not fit", "fitted", "populate", "populated"]);
function bomCheck(gen, referenceRows) {
  if (!referenceRows) return check("bom", true, {reason:"no shipped BOM"}, [], false);
  const head = referenceRows.findIndex(r => r.some(c => /designator|reference/i.test(c)));
  const col = referenceRows[head]?.findIndex(c => /designator|reference/i.test(c));
  if (head < 0 || col < 0) return check("bom", false, {reason:"the shipped BOM has no designator column"}, [], false);
  const header = referenceRows[head].map(bomHeader);
  const qtyCol = header.findIndex(c => BOM_QTY.has(c));
  const mpnCol = header.findIndex(c => BOM_MPN.has(c));
  const dnpCol = header.findIndex(c => BOM_DNP.has(c));
  const dnpHeaderNeg = dnpCol >= 0 && /^(fitted|populate|populated)$/.test(header[dnpCol]);
  const isUnpopulated = (cell, qty) => {
    if (qty === 0) return true;
    if (dnpCol < 0) return false;
    const v = String(cell ?? "").trim().toLowerCase();
    if (!v) return false;
    return dnpHeaderNeg ? /^(0|n|no|false|f|dnp|dni|dnf|not\s*fitted)$/.test(v)
      : /^(1|y|yes|true|t|x|dnp|dni|dnf|do\s*not\s*(?:populate|fit))$/.test(v);
  };
  const normMpn = s => {
    const t = String(s ?? "").trim().replace(/\s+/g, " ").toUpperCase();
    return /^(|-|N\/A|NA|NONE|\[NOPARAM\])$/.test(t) ? "" : t;
  };
  const want = new Set(), wantQty = new Map(), wantMpn = new Map(), qtyErrors = [];
  let refTotalQty = 0;
  for (const r of referenceRows.slice(head + 1)) {
    const refs = expandRefs(r[col] || "");
    if (!refs.length) continue;
    const rawQty = qtyCol >= 0 ? String(r[qtyCol] ?? "").trim() : "";
    const hasNumericQty = qtyCol >= 0 && /^\d+$/.test(rawQty);
    const statedQty = hasNumericQty ? +rawQty : refs.length;
    if (isUnpopulated(dnpCol >= 0 ? r[dnpCol] : "", hasNumericQty ? +rawQty : null)) continue;
    if (qtyCol >= 0 && rawQty !== "" && !hasNumericQty) {
      if (/^(dnp|dni|dnf|no\s*pop|not\s*fitted|do\s*not\s*(?:populate|fit))$/i.test(rawQty)) continue;
      qtyErrors.push(refs.join(",") + ": invalid shipped BOM quantity " + JSON.stringify(rawQty));
    } else if (hasNumericQty && statedQty !== refs.length) {
      qtyErrors.push(refs.join(",") + ": shipped BOM row quantity " + statedQty + " != " + refs.length + " designators");
    }
    refTotalQty += statedQty;
    const perRefQty = statedQty / refs.length;
    const mpn = mpnCol >= 0 ? normMpn(r[mpnCol]) : "";
    for (const d of refs) {
      want.add(d);
      wantQty.set(d, (wantQty.get(d) || 0) + perRefQty);
      if (mpn && !wantMpn.has(d)) wantMpn.set(d, mpn);
    }
  }
  const col2 = gen.bom.columns.findIndex(c => c.key === "designator");
  const qtyCol2 = gen.bom.columns.findIndex(c => c.key === "quantity");
  const mpnCol2 = gen.bom.columns.findIndex(c => c.key === "mpn");
  if (col2 < 0) return check("bom", false, {reason:"the generated BOM has no designator column"}, ["generated BOM is missing the designator column"]);
  if (qtyCol2 < 0) qtyErrors.push("generated BOM is missing the quantity column");
  const have = new Set(), haveQty = new Map(), haveMpn = new Map();
  let genTotalQty = 0;
  for (const r of gen.bom.rows) {
    const refs = expandRefs(r[col2] || "");
    if (!refs.length) continue;
    const rowQty = qtyCol2 >= 0 && Number.isFinite(+r[qtyCol2]) ? +r[qtyCol2] : refs.length;
    if (qtyCol2 >= 0 && rowQty !== refs.length)
      qtyErrors.push(refs.join(",") + ": generated BOM row quantity " + rowQty + " != " + refs.length + " designators");
    genTotalQty += rowQty;
    const perRefQty = rowQty / refs.length;
    const mpn = mpnCol2 >= 0 ? normMpn(r[mpnCol2]) : "";
    for (const d of refs) {
      have.add(d);
      haveQty.set(d, (haveQty.get(d) || 0) + perRefQty);
      if (mpn) haveMpn.set(d, mpn);
    }
  }
  const missing = [...want].filter(r => !have.has(r)), extra = [...have].filter(r => !want.has(r));
  for (const d of want) {
    if (!have.has(d)) continue;
    const rq = wantQty.get(d), hq = haveQty.get(d);
    if (Math.abs(rq - hq) > 1e-6) qtyErrors.push(d + ": quantity " + hq + " != shipped " + rq);
  }
  if (refTotalQty !== genTotalQty && !qtyErrors.length)
    qtyErrors.push("total quantity " + genTotalQty + " != shipped " + refTotalQty);
  const mpnErrors = [];
  if (wantMpn.size > 0 && mpnCol2 < 0) {
    mpnErrors.push("generated BOM is missing the mpn column");
  } else if (mpnCol >= 0 && mpnCol2 >= 0) {
    for (const [d, expectedMpn] of wantMpn) {
      if (!have.has(d)) continue;
      const actualMpn = haveMpn.get(d) || "";
      if (actualMpn !== expectedMpn) mpnErrors.push(d + ": MPN " + (actualMpn || "(empty)") + " != shipped " + expectedMpn);
    }
  }
  const wrong = qtyErrors.length + mpnErrors.length;
  const metric = {reference:want.size, generated:have.size, referenceQty:refTotalQty, generatedQty:genTotalQty,
    missing:missing.length, extra:extra.length, qtyMismatch:qtyErrors.length, mpnMismatch:mpnErrors.length, wrong};
  const notes = [];
  if (qtyCol < 0 && mpnCol < 0) {
    metric.note = "the shipped BOM has no quantity or MPN column; only designators were compared";
    notes.push(metric.note + " (headers: " + referenceRows[head].map(c => JSON.stringify(String(c ?? ""))).join(", ").slice(0, 160) + ")");
  }
  return check("bom", !missing.length && !extra.length && !wrong && refTotalQty === genTotalQty, metric,
    [...notes, ...missing.map(r => "missing " + r), ...extra.map(r => "extra " + r), ...qtyErrors, ...mpnErrors]);
}

// ------------------------------------------------------------------ render stage
// The editor's 2D renderer, one copper layer at a time, against the original tool's film for
// that layer (see render.cjs). Inner films are numbered by stack position like Waffle's layers.
function renderChecks(model, gen, references, fixture) {
  const F = WaffleFabOutputs, fab = gen.fab, board = boardOf(model), defs = defsOf(model);
  const legacy = F.originFor(fab.model, {...fab.options, origin:fixture.origin === "auto" ? "outline" : fixture.origin});
  const origin = F.originFor(fab.model, fab.options);
  const offset = Films.referenceOffset(fixture.plotOffsetMm, legacy, origin) || [0, 0];
  const plot = ([x, y]) => [x - origin[0], origin[1] - y];
  // Drilled holes, in the plot frame: copper inside them does not exist.
  const holes = [];
  const hole = (at, d) => { if (d > 0) { const [x, y] = plot(at); holes.push({x, y, r:d / 2}); } };
  for (const i of board.items) {
    if (i.kind === "via" || i.kind === "pad") hole([i.x, i.y], i.drill);
    if (i.kind === "part") for (const p of Waffle.pins(i, defs.get(i.def), "pcb")) hole(p.at, p.drill);
  }
  const out = [];
  for (const ref of references) {
    const m = /^G(TL|BL|(\d+))$/.exec(ref.layer);
    if (!m) continue;
    const layer = m[1] === "TL" ? "Top" : m[1] === "BL" ? "Bottom" : "Inner " + m[2];
    const film = C.parseGerber(ref.text);
    if (film.warnings.length || /TF\.FilePolarity,Negative/.test(ref.text)) {
      out.push(check("render." + ref.key, true, {reason:"negative or unreadable reference film"}, [], false));
      continue;
    }
    const {shapes} = Render.copperShapes(board, defs, layer);
    const toPlot = s => s.k === "poly" ? {...s, rings:s.rings.map(r => r.map(plot))}
      : s.k === "capsule" ? (() => { const a = plot([s.x1, s.y1]), b = plot([s.x2, s.y2]); return {...s, x1:a[0], y1:a[1], x2:b[0], y2:b[1]}; })()
      : (() => { const a = plot([s.x, s.y]); return {...s, x:a[0], y:a[1]}; })();
    const {worst, ...metric} = Render.xorWithMask(C, film, shapes.map(toPlot), holes, offset, 0.025, fixture.dump?.(ref.key));
    out.push(check("render." + ref.key, metric.xorMm2 <= TOL.xorRenderMm2, {...metric, layer, shapes:shapes.length}, worst));
  }
  return out;
}

// ------------------------------------------------------------------ native round trip
// Save through the same native writer the MCP/CLI import uses (mcp/folder-project.js "initial"),
// open through its verified reader ("start"/"feed"/"project"), then save the opened project
// again without edits: no member may change, and the outputs must be reproduced exactly.
// Node's Buffer when present (large STEP payloads), else a chunked fallback for JavaScriptCore.
function base64(bytes) {
  if (typeof Buffer === "function" && !Buffer.prototype.dv)
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
const utf8 = text => new TextEncoder().encode(text);
function nativeSave(model, report, provenance, sources) {
  // As mcp/headless.js hands it to the host: provenance carries file identities, not their bytes.
  provenance = {...provenance, files:(provenance.files || []).map(({bytes, ...identity}) => identity)};
  const {head, members} = NativeSave.nativeSave(model, report, provenance, sources.map(({name, bytes}) => ({name, path:name, bytes})));
  return {manifest:head.manifest, members};
}
// A gzip member through the app's own inflater, for hosts without zlib (JavaScriptCore).
function gunzipWithApp(bytes) {
  const size = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true);
  return WaffleImportFormats.inflate(bytes.subarray(10, -8), size, size, true);
}
function nativeOpen(saved, gunzip) {
  const run = (args, bytes) => WaffleMCPFolder.run(args, bytes == null ? null : base64(bytes));
  let part = run({action:"start", full:true, models:false}, saved.members.get(saved.manifest)), raw = null;
  while (part.request) {
    const ref = part.request;
    if (part.verify_model) {
      if (!gunzip) throw Error("model verification needs zlib (Node)");
      const data = gunzip(raw);
      part = run({action:"feed", path:ref.path, model:{length:data.length, sha256:WaffleFormat2.sha256(data)}, modelEncoding:null}, null);
    } else {
      raw = saved.members.get(ref.path);
      if (!raw) throw Error("saved project is missing a member it references");
      part = run({action:"feed"}, raw);
    }
  }
  const [, json] = WaffleMCPFolder.run({action:"project"});
  // The import data a host hands its plot worker (mcp/automation.py export_provenance, manufacturing).
  const [, grouped] = WaffleMCPFolder.run({action:"export_provenance", manufacturing:true});
  return Object.defineProperty(JSON.parse(json), "manufacturing", {value:JSON.parse(grouped)});
}
// The editor's copper state of a native project's board (polygon-pour.js state: none, source or stale).
function pourState(project) {
  const board = boardOf(project);
  if (!board) return "none";
  globalThis.WaffleSignals?.attach?.(project);
  const defs = defsOf(project);
  if(board.pcbDrawing?.sourceFill)WafflePolygonPour.adopt(board,defs,{project},false);
  return WafflePolygonPour.state(board, defs, {project});
}
// The import is the project its first save reopens (format-2-model.js quantize): documents, library and the
// project's own fields deep-equal. Only payload storage differs: the import holds a 3D model or an image inline
// (zlib, stepText, a data: URL), the reopened project a reference to its member.
const MODEL_PAYLOAD = new Set(["sha256", "stepText", "zlib", "assetId", "model", "checksum"]);  // format-2-model.js modelLink
function storedView(project) {
  return JSON.parse(JSON.stringify(project, (key, value) => {
    if (key === "bodyModels" && Array.isArray(value)) return value.map(m => ({
      ...Object.fromEntries(Object.entries(m).filter(([k]) => !MODEL_PAYLOAD.has(k))), payload:Object.keys(m).some(k => MODEL_PAYLOAD.has(k))}));
    if (value?.kind === "image" && ("src" in value || "asset" in value)) {
      const {src, asset, ...kept} = value;
      return {...kept, payload:Boolean(asset) || /^data:[^,]+,./.test(src || "")};
    }
    return value;
  }));
}
// Every path where two JSON values differ, array entries named by id; examples keep the first few.
function valueDifferences(a, b, at, out) {
  if (a === b) return out;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) {
    out.count++;
    if (out.examples.length < 6) out.examples.push(at + ": " + String(JSON.stringify(a)).slice(0, 60) + " -> " + String(JSON.stringify(b)).slice(0, 60));
    return out;
  }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const name = at + "/" + (Array.isArray(a) ? a[k]?.id ?? b[k]?.id ?? k : k);
    if (k in a && k in b) { valueDifferences(a[k], b[k], name, out); continue; }
    out.count++;
    if (out.examples.length < 6) out.examples.push(name + (k in a ? " dropped" : " added"));
  }
  return out;
}
function importEqualsReopen(imported, reopened) {
  const out = valueDifferences(storedView(imported), storedView(reopened), "", {count:0, examples:[]});
  return check("roundtrip.import-equals-reopen", !out.count,
    {compared:imported.documents.length + imported.library.length, changed:out.count}, out.examples);
}
function nativeRoundTrip(imported, sources, fixture, layers, first, gunzip, model) {
  const saved = nativeSave(imported.model, imported.report, imported.provenance, sources);
  const reopened = nativeOpen(saved, gunzip), equal = importEqualsReopen(imported.model, reopened);
  // Save the opened project again, unedited, the way the editor saves (folder-project-engine.js):
  // every document item and setting is put back through documentEdits, every library through
  // libraryEdits, the manifest through manifestEdits. No member may change by a byte.
  const M = WaffleFormat2Model, F2 = WaffleFormat2, rewritten = [];
  const manifest = M.manifest(M.parse(saved.members.get(saved.manifest), {kind:"project"}));
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const resave = (path, base, patch) => {
    const after = (F2.serializePhysical || F2.serialize)(F2.applyDelta(base, patch).file);
    if (!same(saved.members.get(path), after)) rewritten.push(path.replace(/^.*\//, ""));
  };
  for (const ref of manifest.members) {
    const bytes = saved.members.get(ref.path);
    if (!bytes) continue;
    if (ref.kind === "library") {
      const def = reopened.library.find(d => d.id === ref.id);
      if (def) resave(ref.path, M.parse(bytes, {kind:"library", id:ref.id}), M.libraryEdits(M.parse(bytes, {kind:"library", id:ref.id}), def));
    } else {
      const doc = reopened.documents.find(d => d.id === ref.id);
      if (!doc) continue;
      const base = M.parse(bytes, {kind:ref.kind, id:ref.id}), {items, ...settings} = doc;
      resave(ref.path, base, M.documentEdits(base, settings, {put:items, settings:true}));
    }
  }
  const root = M.parse(saved.members.get(saved.manifest), {kind:"project"});
  resave(saved.manifest, root, M.manifestEdits(root, reopened));
  // As the hosts plot a saved project: its legacy view with the retained manufacturing data.
  const second = outputDigest(generate(Waffle.validate(WaffleTranslatorProvenance.toLegacy(reopened, reopened.manufacturing)), fixture, layers));
  const pours = {legacy:pourState(model), imported:pourState(imported.model), reopened:pourState(reopened)};
  const outputs = compareOutputs(first, second);
  return [
    equal,
    check("roundtrip.reopen-no-rewrite", rewritten.length === 0, {members:saved.members.size, resaved:manifest.members.length + 1, rewritten:rewritten.length}, rewritten),
    // The working copy, its legacy view and the reopened project agree on the stored copper: none
    // of them may judge it stale while another does (a background repour would replace it).
    check("roundtrip.pours-current", (pours.imported === "none" || pours.reopened !== "stale") && pours.reopened === pours.imported && pours.imported === pours.legacy, pours),
    check("roundtrip.outputs-identical", !outputs.metric.changed, outputs.metric, outputs.detail),
  ];
}

// Two output digests ({name: text}) compared as the round trips need: byte-identical, or
// geometry-identical (the same text with every number within two units of its last written digit:
// the native format stores integer nanometres, imported floats round once), or the same image.
const NUMBER = /-?\d+(?:\.\d+)?/g;
function nearText(a, b) {
  if (a == null || b == null) return false;
  if (a.replace(NUMBER, "#") !== b.replace(NUMBER, "#")) return false;
  const na = a.match(NUMBER) || [], nb = b.match(NUMBER) || [];
  return na.every((x, i) => {
    const places = Math.max((x.split(".")[1] || "").length, (nb[i].split(".")[1] || "").length);
    return Math.abs(+x - +nb[i]) <= (places === 0 ? 0 : 2 * 10 ** -places + 1e-12);
  });
}
// For the report: how many lines differ, and the largest numeric change on a line of the same shape.
function describeChange(name, before, after) {
  const a = String(before ?? "").split("\n"), b = String(after ?? "").split("\n");
  let lines = 0, worst = 0, shape = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    lines++;
    const na = (a[i] || "").match(NUMBER) || [], nb = (b[i] || "").match(NUMBER) || [];
    if ((a[i] || "").replace(NUMBER, "#") !== (b[i] || "").replace(NUMBER, "#")) { shape++; continue; }
    na.forEach((x, j) => { worst = Math.max(worst, Math.abs(+x - +nb[j])); });
  }
  return {lines, text:name + ": " + (before == null ? "added, " : after == null ? "dropped, " : "") + lines + " lines differ" +
    (shape ? ", " + shape + " change shape" : "") + ", largest numeric change " + round(worst, 6) + " (file units)"};
}
function compareOutputs(first, second) {
  const keys = Object.keys({...first, ...second});
  // A plot whose text changed (draw order, aperture numbering) can still be the same image.
  const R = require("../altium-fidelity/raster.cjs");
  const xorOf = k => {
    if (!/\.(G[A-Z0-9]+|gbr)$/i.test(k) || first[k] == null || second[k] == null) return null;
    try { return R.compare(C.parseGerber(first[k]), C.parseGerber(second[k])).xorMm2; } catch { return null; }
  };
  const differ = keys.filter(k => first[k] !== second[k]), rounded = differ.filter(k => nearText(first[k], second[k]));
  const reordered = differ.filter(k => !rounded.includes(k) && (xorOf(k) ?? Infinity) <= 0.05);
  const changed = differ.filter(k => !rounded.includes(k) && !reordered.includes(k));
  return {metric:{files:keys.length, byteIdentical:keys.length - differ.length, lastDigitRounding:rounded.length, sameImageReordered:reordered.length, changed:changed.length},
    detail:changed.map(k => { const xor = xorOf(k); return describeChange(k, first[k], second[k]).text + (xor != null ? ", image XOR " + xor + " mm²" : ""); })};
}

function ipc2581Check(model, board, fixture = {}, ipcMod = globalThis.WaffleIPC2581) {
  try {
    if (!ipcMod?.build || !ipcMod?.check) return {ok:false, status:"missing WaffleIPC2581", result:check("outputs.ipc2581", false, {bytes:0, errors:1, warnings:0}, ["WaffleIPC2581.build/check unavailable"])};
    const built = ipcMod.build(model, board, {date:DATE, origin:fixture.origin || "auto"});
    const content = typeof built?.content === "string" ? built.content : "";
    const chk = content.length > 0 ? ipcMod.check(content) : {ok:false, errors:["empty IPC-2581 output"], warnings:[]};
    const errors = Array.isArray(chk?.errors) ? chk.errors : [];
    const warnings = Array.isArray(chk?.warnings) ? chk.warnings : [];
    const ok = content.length > 0 && Boolean(chk?.ok) && errors.length === 0;
    return {
      ok,
      status: ok ? "ok" : (errors[0] || "invalid IPC-2581 output"),
      result: check("outputs.ipc2581", ok, {bytes:content.length, errors:errors.length, warnings:warnings.length, ...(built?.stats || {})}, errors)
    };
  } catch (e) {
    const msg = String(e?.message || e);
    return {ok:false, status:msg, result:check("outputs.ipc2581", false, {bytes:0, errors:1, warnings:0}, [msg])};
  }
}

function gerberX2Check(fab) {
  const gerberFiles = (fab?.files || []).filter(f => f.kind === "gerber");
  const issues = [], kinds = new Set();
  let errors = 0;  // every defect, not only the (capped) listed messages, so the bound can see growth
  for (const f of gerberFiles) {
    const r = GerberCheck.check(f.content, {x2:true});
    errors += r.total;
    for (const k in r.kinds) kinds.add(k);
    for (const issue of r.issues) issues.push(f.name + ": " + issue);
  }
  // errorKinds lets a limit refuse a different defect at the same count.
  return check("outputs.gerber-x2", gerberFiles.length > 0 && errors === 0,
    {files:gerberFiles.length, errors, errorKinds:[...kinds].sort()}, issues);
}

// ------------------------------------------------------------------ foreign round trip
// The project's own format: import -> export -> import of that export -> export again, the way
// File > Export writes an imported project back (import-export.js prepare: the whole project, used
// features reported, the import's provenance with its retained originals). As in the native round
// trip, Waffle's own first result is the reference: a codec must reach a fixed point on its format.
const FOREIGN = new Set(["altium", "kicad", "eagle", "easyeda"]);
const isNode = typeof Buffer === "function" && !Buffer.prototype.dv;  // not the JavaScriptCore shim
const view = b => Buffer.from(b.buffer, b.byteOffset, b.byteLength);
const latin1 = bytes => isNode ? view(bytes).toString("latin1") : Array.from(bytes, c => String.fromCharCode(c)).join("");
const unlatin1 = text => isNode ? new Uint8Array(Buffer.from(text, "latin1")) : Uint8Array.from(text, c => c.charCodeAt(0));
const sameBytes = (a, b) => a.length === b.length && (isNode ? view(a).equals(view(b)) : a.every((x, i) => x === b[i]));
function foreignExport(translator, imported) {
  const r = WaffleTranslators.export(translator, WaffleImportExport.snapshot(imported.model), {scope:"project", usedFeatures:true, provenance:imported.provenance});
  return {report:r.report, details:r.details || {}, files:r.files.map(f => ({name:f.name, bytes:f.bytes == null ? utf8(f.text) : f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes)}))};
}
// foreign.export: every design document is written, or the export report says it was dropped.
function foreignExportCheck(imported, exported) {
  const docs = WaffleImportExport.snapshot(imported.model).documents.filter(d => d.kind === "pcb" || d.kind === "schematic");
  const names = new Set(exported.files.map(f => f.name)), written = new Set(exported.details.documents || []);
  for (const o of exported.details.outputs || []) if (names.has(o.name)) for (const id of [o.documentId, ...(o.documentIds || [])]) if (id) written.add(id);
  const rows = exported.report.kinds, total = k => rows.reduce((n, r) => n + (r[k] || 0), 0);
  const reported = {pcb:rows.find(r => r.kind === "PCB document")?.dropped || 0, schematic:rows.find(r => r.kind === "Schematic document")?.dropped || 0};
  const unwritten = docs.filter(d => !written.has(d.id)), silent = unwritten.filter(d => reported[d.kind]-- <= 0);
  const lossy = rows.filter(r => r.approximated || r.dropped).sort((a, b) => b.approximated + b.dropped - a.approximated - a.dropped);
  return check("foreign.export", exported.files.length > 0 && !silent.length,
    {files:exported.files.length, bytes:exported.files.reduce((n, f) => n + f.bytes.length, 0), documents:docs.length, written:docs.length - unwritten.length,
      missing:silent.length, kept:total("kept"), approximated:total("approximated"), dropped:total("dropped"), notes:exported.report.notes.length},
    [...silent.map(d => "not written and not reported: " + d.kind + " " + d.name),
      ...lossy.map(r => "reported " + r.kind + ": approximated " + (r.approximated || 0) + ", dropped " + (r.dropped || 0) +
        (r.references?.[0]?.reason ? " (" + r.references[0].reason.slice(0, 100) + ")" : ""))]);
}
function foreignImport(exported, translator, name) {
  return WaffleTranslators.import(exported.files.map(f => ({name:f.name.split("/").pop(), bytes:f.bytes})), {name, source_rules:"use", translator});
}
// Strict file comparison (fixed point, determinism): byte-identical or changed, per file.
function compareFiles(before, after) {
  const a = new Map(before.map(f => [f.name, f.bytes])), b = new Map(after.map(f => [f.name, f.bytes]));
  const names = [...new Set([...a.keys(), ...b.keys()])].sort(), changedLines = {}, detail = [];
  for (const name of names) {
    const x = a.get(name), y = b.get(name);
    if (x && y && sameBytes(x, y)) continue;
    const d = describeChange(name, x && latin1(x), y && latin1(y));
    changedLines[name] = d.lines; detail.push(d.text);
  }
  return {metric:{files:names.length, byteIdentical:names.length - detail.length, changed:detail.length, changedLines}, detail};
}

// The model read back from Waffle's own export against the first import's, by class. Each class
// gives the objects compared, how many differ (lost, new, moved, renamed or re-valued) and the
// largest numeric deviation among the objects it could pair (mm, or degrees for angles). A codec
// reading its own output back must reproduce every value to EXACT (half of the coarsest file
// resolution, Altium's 0.0001 mil, with float margin); pairing uses the model checks' matcher and
// tolerances, so a larger move shows as one object lost and one new.
const EXACT = 1.5e-6;
function classDiff() { return {compared:0, changed:0, maxDeviation:0, examples:[]}; }
function differ(out, text, deviation = 0) {
  out.changed++; out.maxDeviation = Math.max(out.maxDeviation, deviation);
  if (out.examples.length < 3) out.examples.push(text);
}
function rowsDiff(before, after, out = classDiff()) {
  // Rows read back unchanged pair first. The matcher takes the first candidate within its tolerance, so
  // two rows closer than that to each other (a 1 um track beside a 2 um one) could swap partners when the
  // reader lists them in another order, and show as moved.
  const same = match(before.map(r => ({...r, tol:r.tol.map(() => EXACT), row:r})), after), rest = match(same.missing.map(r => r.row), same.extra);
  const m = {missing:rest.missing, extra:rest.extra, pairs:[...same.pairs.map(([s, w]) => [s.row, w]), ...rest.pairs]};
  out.compared += before.length;
  for (const r of m.missing) differ(out, "lost " + describe(r));
  for (const r of m.extra) differ(out, "new " + describe(r));
  for (const [s, w] of m.pairs) {
    const dev = Math.min(...[s.v, s.alt].filter(Boolean).map(v => Math.max(...v.map((x, i) => Math.abs(x - w.v[i])))));
    const net = (s.net || "") !== (w.net || "");
    if (dev > EXACT || net) differ(out, describe(s) + (dev > EXACT ? " moved " + round(dev, 6) : "") + (net ? " net " + (s.net || "(none)") + " -> " + (w.net || "(none)") : ""), dev);
    else out.maxDeviation = Math.max(out.maxDeviation, dev);
  }
  return out;
}
// Leaf values by path: numbers compare to EXACT (angles modulo a turn), everything else exactly.
function flatten(value, prefix = "", out = new Map()) {
  if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) flatten(v, prefix ? prefix + "." + k : k, out);
  else out.set(prefix, value);
  return out;
}
function valuesDiff(before, after, out = classDiff()) {
  const a = flatten(before), b = flatten(after);
  out.compared += a.size;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key), y = b.get(key);
    if (typeof x === "number" && typeof y === "number") {
      const dev = /(angle|rotation)$/i.test(key) ? Math.abs(mod(x - y + 180, 360) - 180) : Math.abs(x - y);
      if (dev > EXACT) differ(out, key + " " + x + " -> " + y, dev); else out.maxDeviation = Math.max(out.maxDeviation, dev);
    } else if (x !== y) differ(out, key + " " + JSON.stringify(x) + " -> " + JSON.stringify(y));
  }
  return out;
}
function netsDiff(before, after, out = classDiff()) {
  const n = compareNets(before, after);
  out.compared += n.groups;
  for (const line of [...n.diff, ...n.extra.map(k => "new group " + k.slice(0, 80)), ...n.renamed.map(r => "renamed " + r)]) differ(out, line);
  return out;
}
// Ids are made fresh by every import: they never compare (a channel is the path of ids of the sheet
// symbols a part is placed through). Rules and documents are keyed by content.
const IDS = new Set(["id", "board", "boards", "exceptBoards", "def", "link", "channel"]);
// Where a reader found an object, and the source's own object identities: fresh in every file the
// writer makes (foreign.fixed-point shows a writer that does not carry identities through).
const SOURCE_POINTERS = /^(sourceRecord|kicadPath)$|SourceId$/;
const withoutIds = value => Array.isArray(value) ? value.map(withoutIds) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).filter(([k]) => !IDS.has(k)).map(([k, v]) => [k, withoutIds(v)])) : value;
function keyed(list, key) {
  const out = {}, seen = {};
  for (const item of list) { const k = key(item); seen[k] = (seen[k] || 0) + 1; out[seen[k] > 1 ? k + "#" + seen[k] : k] = withoutIds(item); }
  return out;
}
function schematicConnectivity(model) {
  if (!model.documents.some(d => d.kind === "schematic")) return {groups:new Map(), components:{}};
  const list = WaffleNetlist.extract(model, {source:"schematic"}), groups = new Map();
  for (const net of list.nets) groups.set(net.name, new Set(net.nodes.map(n => n.ref + "." + n.pin)));
  return {groups, components:keyed(list.components.map(c => ({ref:c.ref, value:c.value, footprint:c.footprint, part:c.part,
    pins:Object.fromEntries(c.pins.map(p => [p.number, p.type + " " + p.name]))})), c => c.ref)};
}
// A closed ring, without the repeated closing vertex some readers keep.
const ring = points => points.length > 1 && Math.hypot(points[0][0] - points.at(-1)[0], points[0][1] - points.at(-1)[1]) <= EXACT ? points.slice(0, -1) : points;
const angle360 = a => { const m = mod(a || 0, 360); return m > 360 - TOL.deg ? m - 360 : m; };
// Board text, and each part's designator and value as placed (a binary Altium import keeps them in
// the board's annotation table, other imports on the part: pcb-appearance.js sourceLabelRows).
function boardTexts(board) {
  // TrueType text draws from the glyph outlines its source saved (pcb-text.js withLetters), if any.
  const T = WafflePCBAppearance, glyphs = l => !!board.pcbDrawing?.letterSets?.[l.sourceTextBox?.letterSet];
  const rows = [], row = (cat, at, l) => rows.push({cat:cat + "|" + [T.textJustification(l), T.textMirrored(l, l.layer), l.font || "stroke", !!l.bold, !!l.italic, glyphs(l) ? "saved glyphs" : ""].join(" "),
    v:[at[0], at[1], l.size || 0, angle360(l.angle), l.width || 0], tol:[TOL.mm, TOL.mm, TOL.mm, TOL.deg, TOL.mm], ref:cat});
  for (const i of board.items) {
    if (i.kind === "label") row("label|" + i.layer + "|" + i.text, [i.x, i.y], i);
    if (i.kind === "part") for (const [state, list] of [["shown", WafflePCBAppearance.sourceLabelRows(board, i)], ["hidden", i.hiddenBoardLabels]])
      for (const l of list || []) row(state + " " + l.field + " " + i[l.field] + "|" + l.layer, l.at, l);
  }
  return rows;
}
// Drawn, not copper: board graphics and each placed footprint's graphics, outlines closed.
function waffleGraphics(model) {
  const board = boardOf(model), defs = defsOf(model), rows = {tracks:[], arcs:[], pads:[]};
  const add = (layer, s, place, ref) => {
    if (COPPER(layer) || !(s.points || s.arc)) return;
    const closed = (s.closed || s.fill) && s.points?.length > 2 && !s.arc, pts = closed && ring(s.points);
    pathRows(rows, layer + (s.fill ? "|fill" : ""), closed ? {...s, points:[...pts, pts[0]]} : s, place, "", ref);
  };
  // A pad on a layer that is not copper (an Altium pad on an overlay or mechanical layer) draws there.
  const pad = (p, at, angle, layer, ref) => {
    if (p.holeOnly || layer === "multi" || COPPER(layer)) return;
    const g = face(p.shape, p.w, p.h, angle, p.shape === "roundrect" ? (p.roundrectRadiusRatio ?? 0.25) * Math.min(p.w, p.h) : 0);
    if (g) rows.pads.push(faceRow(layer, g, at[0], at[1], p.drill, ref));
  };
  for (const item of board.items) {
    if (item.kind === "graphic" || item.kind === "track") add(neutralLayer(item.layer), item, q => q, item.kind);
    if (item.kind === "pad") pad(item, [item.x, item.y], item.angle || 0, neutralLayer(item.layer || "Multi"), "free pad " + (item.number || ""));
    if (item.kind !== "part") continue;
    const def = defs.get(item.def);
    for (const s of def?.footprint?.shapes || []) add(neutralLayer(WaffleLayers.shapeLayer(item, s)), s, q => Waffle.world(q, item), item.ref);
    for (const p of Waffle.pins(item, def, "pcb")) if (p.kind !== "via")
      pad(p, p.at, (item.mirror ? -(p.angle || 0) : (p.angle || 0)) + (item.angle || 0), neutralLayer(WaffleLayers.padLayer(item, p)), item.ref + "." + p.number);
  }
  return rows;
}
// The copper waffleCopper leaves to the pours: pour pieces (an Altium polygon's tracks, arcs and
// regions, stored fill state) and closed or filled copper shapes, each with its net.
function copperFillRows(board) {
  const rows = {tracks:[], arcs:[]};
  for (const i of board.items) {
    const layer = neutralLayer(i.layer), piece = i.sourcePour != null;
    if (!(i.kind === "track" || i.kind === "graphic") || !COPPER(layer) || i.keepout || !(i.points || i.arc) || !(piece || i.fill || i.closed)) continue;
    const closed = (i.closed || i.fill) && i.points?.length > 2 && !i.arc, pts = closed && ring(i.points);
    pathRows(rows, layer + (piece ? "|pour piece" : "") + (i.fill ? "|fill" : ""), closed ? {...i, points:[...pts, pts[0]]} : i, q => q, i.net || "", piece ? "pour piece" : i.kind);
  }
  return rows;
}
function pourRows(board) {
  return board.items.filter(i => i.kind === "polygon" && Array.isArray(i.points)).map(i => {
    const pts = ring(i.points.filter(Array.isArray)), box = pts.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
    const area = Math.abs(pts.reduce((s, p, k) => { const q = pts[(k + 1) % pts.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);
    return {cat:"pour|" + i.layer + (i.cutout ? "|cutout" : i.keepout ? "|keepout" : ""), v:[...box, area, pts.length], tol:[TOL.mm, TOL.mm, TOL.mm, TOL.mm, 0.01, 0], net:i.net || "", ref:i.name || "pour"};
  });
}
const FOREIGN_CLASSES = {
  documents:(a, b) => valuesDiff(keyed(a.documents.map(d => d.kind + " " + d.name), d => d), keyed(b.documents.map(d => d.kind + " " + d.name), d => d)),
  placement(a, b) {
    const parts = m => new Map(boardOf(m) ? waffleCopper(m).parts.map(p => [p.ref.toUpperCase(), p]) : []), before = parts(a), after = parts(b), out = classDiff();
    out.compared = before.size;
    for (const [ref, p] of before) {
      const q = after.get(ref);
      if (!q) { differ(out, "lost " + p.ref); continue; }
      const dev = Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y), Math.abs(mod(p.angle - q.angle + 180, 360) - 180));
      if (dev > EXACT || p.side !== q.side) differ(out, p.ref + " moved " + round(dev, 6) + (p.side !== q.side ? ", " + p.side + " -> " + q.side : ""), dev);
      else out.maxDeviation = Math.max(out.maxDeviation, dev);
    }
    for (const [ref, q] of after) if (!before.has(ref)) differ(out, "new " + q.ref);
    // Each part's own fields (fitted, locked, value, parameters ...), but not its pose, nets or labels
    // (compared above and in their classes), nor where a reader found it.
    const fields = m => keyed(boardOf(m)?.items.filter(i => i.kind === "part").map(({x, y, angle, pinNets, boardLabels, hiddenBoardLabels, ...rest}) =>
      Object.fromEntries(Object.entries(rest).filter(([k]) => !SOURCE_POINTERS.test(k)))) || [], p => String(p.ref).toUpperCase());
    return valuesDiff(fields(a), fields(b), out);
  },
  copper(a, b) {
    const x = waffleCopper(a).rows, y = waffleCopper(b).rows, out = classDiff();
    for (const kind of Object.keys(x)) rowsDiff(x[kind], y[kind], out);
    const fx = copperFillRows(boardOf(a)), fy = copperFillRows(boardOf(b));
    rowsDiff(fx.arcs, fy.arcs, rowsDiff(fx.tracks, fy.tracks, out));
    return rowsDiff(pourRows(boardOf(a)), pourRows(boardOf(b)), out);
  },
  nets:(a, b) => netsDiff(waffleBoardNets(a), waffleBoardNets(b)),
  text:(a, b) => rowsDiff(boardTexts(boardOf(a)), boardTexts(boardOf(b))),
  graphics(a, b) {
    const x = waffleGraphics(a), y = waffleGraphics(b);
    return rowsDiff(x.pads, y.pads, rowsDiff(x.arcs, y.arcs, rowsDiff(x.tracks, y.tracks)));
  },
  outline:(a, b) => rowsDiff(...[a, b].map(m => ring(boardOf(m).outline || []).map(p => ({cat:"outline", v:[p[0], p[1]], tol:[TOL.mm, TOL.mm]})))),
  rules:(a, b) => valuesDiff(...[a, b].map(m => keyed(m.rules?.list || [], r => r.type + " " + r.name))),
  stackup:(a, b) => valuesDiff(withoutIds(boardOf(a).stackup || {}), withoutIds(boardOf(b).stackup || {})),
  schematic(a, b) {
    const x = schematicConnectivity(a), y = schematicConnectivity(b);
    return valuesDiff(x.components, y.components, netsDiff(x.groups, y.groups));
  },
};
function foreignModelCheck(before, after) {
  const compared = {}, changed = {}, maxDeviation = {}, detail = [];
  const hasBoard = !!boardOf(before) && !!boardOf(after);
  for (const [name, diff] of Object.entries(FOREIGN_CLASSES)) {
    let d;
    if (!hasBoard && !["documents", "rules", "schematic"].includes(name)) d = boardOf(before) || boardOf(after) ? Object.assign(classDiff(), {changed:1, examples:["board " + (boardOf(before) ? "lost" : "new")]}) : classDiff();
    else try { d = diff(before, after); } catch (error) { d = Object.assign(classDiff(), {changed:1, examples:["comparison failed: " + String(error?.message || error).slice(0, 120)]}); }
    compared[name] = d.compared; changed[name] = d.changed; maxDeviation[name] = round(d.maxDeviation, 6);
    if (d.changed) detail.push(name + ": " + d.changed + " of " + d.compared + " differ, largest deviation " + round(d.maxDeviation, 6) + "; " + d.examples.join("; ").slice(0, 160));
  }
  return check("foreign.reimport-model", Object.values(changed).every(n => !n), {compared, changed, maxDeviation}, detail);
}

// Export mutations: each damages one export as a broken writer would, so tests/e2e/run.py --mutations
// shows the foreign checks see it. "export" damages the export the round trip reads back, "repeat"
// the second export of the same model, "reexport" the export of the model read back. Text edits are
// byte-exact (Latin-1 both ways); a format a selector does not know is not applicable.
const boardFile = files => files.find(f => /\.(pcbdoc|kicad_pcb|brd)$/i.test(f.name));
function editBoard(files, edit) {
  const f = boardFile(files);
  if (!f) return false;
  const text = latin1(f.bytes), out = edit(text, f.name.replace(/^.*\./, "").toLowerCase());
  if (out == null || out === text) return false;
  f.bytes = unlatin1(out);
  return true;
}
const shiftNumber = (s, by) => String(round(+s + by, 6));
const EXPORT_EDITS = {
  "drop-track":files => editBoard(files, (t, ext) => ext === "pcbdoc" ? t.replace(/^\|RECORD=Track(?=[^\n]*\|LAYER=(?:TOP|BOTTOM)\|)(?=[^\n]*\|NET=\d)[^\n]*\n/m, "")
    : ext === "kicad_pcb" ? t.replace(/^[ \t]*\(segment [^\n]*\n/m, "")
    : t.replace(/(<signal [^>]*>[^]*?)<wire [^>]*\/>/, "$1")),
  "shift-pad":files => editBoard(files, (t, ext) => ext === "pcbdoc" ? t.replace(/^(\|RECORD=Pad\|[^\n]*?\|X=)(-?[\d.]+)mil/m, (m, head, x) => head + shiftNumber(x, 20) + "mil")
    : ext === "kicad_pcb" ? t.replace(/(\(pad "[^"]*" [^\n]*?\(at )(-?[\d.]+)/, (m, head, x) => head + shiftNumber(x, 0.5))
    : t.replace(/(<(?:pad|smd) [^>]*?\bx=")(-?[\d.]+)/, (m, head, x) => head + shiftNumber(x, 0.5))),
  // An Altium project names its board nets from the schematic, so a board-only rename is no defect there.
  "rename-net":files => editBoard(files, (t, ext) => {
    const m = ext === "kicad_pcb" ? /\(net [1-9]\d* "([^"]+)"\)/.exec(t) : ext === "brd" ? /<signal name="([^"]+)"/.exec(t) : null;
    if (!m) return null;
    const name = m[1], renamed = name + "_RENAMED";
    return ext === "kicad_pcb" ? t.split('"' + name + '")').join('"' + renamed + '")') : t.replace(m[0], '<signal name="' + renamed + '"');
  }),
  // One routed track moved to another net.
  "swap-net":files => editBoard(files, (t, ext) => ext === "pcbdoc" ? t.replace(/^(\|RECORD=Track(?=[^\n]*\|LAYER=(?:TOP|BOTTOM)\|)[^\n]*?\|NET=)(\d+)/m, (m, head, n) => head + (+n ? 0 : 1))
    : ext === "kicad_pcb" ? t.replace(/^([ \t]*\(segment [^\n]*\(net )(\d+)\)/m, (m, head, n) => head + (+n === 1 ? 2 : 1) + ")") : null),
  "drop-board":files => { const f = boardFile(files); if (!f) return false; files.splice(files.indexOf(f), 1); return true; },
};
const EXPORT_MUTATIONS = {
  "export-drop-track":{target:"export", edit:EXPORT_EDITS["drop-track"]},
  "export-shift-pad":{target:"export", edit:EXPORT_EDITS["shift-pad"]},
  "export-rename-net":{target:"export", edit:EXPORT_EDITS["rename-net"]},
  "export-swap-net":{target:"export", edit:EXPORT_EDITS["swap-net"]},
  "export-drop-board":{target:"export", edit:EXPORT_EDITS["drop-board"]},
  "reexport-drop-track":{target:"reexport", edit:EXPORT_EDITS["drop-track"]},
  "repeat-swap-net":{target:"repeat", edit:EXPORT_EDITS["swap-net"]},
};

// ------------------------------------------------------------------ project runner
// spec: {fixture, translator:"altium"|"kicad", sources:[{name, bytes}], references:{gerbers:[{key, layer, text}],
//        drills:[text], pnp:text, bomRows:[[...]]}, mutate?:fn(model)}
function run(spec) {
  const {fixture} = spec, results = [], t0 = Date.now(), timings = {}, cpuMs = {}, peakRssMb = {};
  // Node only (not the JavaScriptCore shim): CPU time of each stage, and the process's peak
  // resident size when the stage ends (a high-water mark, so the stage that raised it shows).
  const host = typeof process === "object" && typeof process.cpuUsage === "function" && typeof process.resourceUsage === "function" ? process : null;
  // A stage that throws is a failing check, so one broken component cannot hide the others.
  const stage = (name, fn) => {
    const t = Date.now(), cpu = host?.cpuUsage();
    if (spec.trace) spec.trace(name);
    try { return fn(); }
    catch (error) { results.push(check("stage." + name, false, {error:String(error?.message || error).slice(0, 240)})); }
    finally {
      timings[name] = Date.now() - t;
      if (host) {
        const used = host.cpuUsage(cpu);
        cpuMs[name] = Math.round((used.user + used.system) / 1000);
        peakRssMb[name] = Math.round(host.resourceUsage().maxRSS / 1024);
      }
    }
  };
  const done = extra => ({id:fixture.id, results, ...extra, timings, ...(host ? {cpuMs, peakRssMb} : {}), ms:Date.now() - t0});
  // 1. Import exactly as File > Import does.
  const imported = stage("import", () => WaffleTranslators.import(spec.sources, {name:fixture.name || fixture.id, source_rules:"use",
    ...(spec.translator ? {translator:spec.translator} : {})}));
  const accounting = {};
  for (const row of imported?.report?.kinds || []) accounting[row.kind] = {kept:row.kept, approximated:row.approximated, dropped:row.dropped};
  const model = imported && stage("validate", () => Waffle.validate(WaffleTranslatorProvenance.toLegacy(imported.model, imported.provenance)));
  if (!model) return done({accounting});
  if (spec.mutate?.(model) === false) return done({accounting});  // nothing here to damage: every check would answer as before
  const board = boardOf(model);
  results.push(check("import", !!board && board.items.length > 0, {documents:model.documents.length, boardItems:board?.items.length || 0}));
  if (!board) return done({accounting});

  // An export mutation damages an export only: what comes before the export answers as it did undamaged.
  const damage = spec.mutateExport;
  // 2. Model against the source read independently.
  if (!damage) stage("model", () => {
    const source = oracleBoard(spec.sources.find(f => /\.(pcbdoc|kicad_pcb)$/i.test(f.name)) || spec.sources.find(f => /\.brd$/i.test(f.name)));
    sourceChecks(source, model, fixture.id, results);
    if (source.copper.owned) results.push(check("model.pour-strokes", true, source.copper.owned, [], false));
  });

  // 2b. ERC and DRC run on the imported design without crashing.
  if (!damage) stage("checks", () => {
    try {
      const command = (op, args, body) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body));
      command("load", {digest:fixture.id}, JSON.stringify(model));
      const erc = command("erc", {limit:0}), drc = command("drc", {document_id:board.id, limit:0});
      const drcTotal = drc.rules.reduce((n, r) => n + r.count, 0);
      const metric = {erc:erc.counts, drcFindings:drcTotal, rulesChecked:drc.rules_checked};
      if (spec.sourceDrcViolations != null) metric.sourceDrcViolations = spec.sourceDrcViolations;
      results.push(check("checks.erc-drc", true, metric, [], true));
    } catch (error) {
      results.push(check("checks.erc-drc", false, {error:String(error.message || error).slice(0, 200)}));
    }
  });

  // 3. Outputs, and 4. comparison with the original tool's files.
  const refs = spec.references || {};
  const layers = Object.fromEntries((refs.gerbers || []).map(r => r.layer === "profile" ? "GM1" : r.layer).filter(k => /^[A-Z0-9]+$/.test(k)).map(k => [k, true]));
  let gen;
  stage("outputs", () => {
    gen = generate(model, fixture, layers);
    const ipc = ipc2581Check(model, board, fixture);
    results.push(check("outputs.generated", gen.fab.files.some(f => f.kind === "gerber") && gen.fab.files.some(f => f.kind === "drill") && gen.fab.files.some(f => f.kind === "pnp"),
      {files:gen.fab.files.length, gerbers:gen.fab.files.filter(f => f.kind === "gerber").length, bomLines:gen.bom.lineCount, ipc2581:ipc.status}));
    results.push(ipc.result);
    results.push(gerberX2Check(gen.fab));
    const ours = protelGroups(gen.netlist), theirs = waffleBoardNets(model);
    const n = compareNets(theirs, ours);
    results.push(check("outputs.netlist", !n.missing.length && !n.extra.length, {groups:n.groups, missing:n.missing.length, extra:n.extra.length},
      n.diff));
  });
  if (!damage) stage("compare", () => {
    if (refs.gerbers?.length) results.push(...plotChecks(gen, refs.gerbers, fixture));
    results.push(drillCheck(gen, refs.drills || [], fixture));
    results.push(pnpCheck(gen, refs.pnp));
    results.push(bomCheck(gen, refs.bomRows));
  });
  if (refs.gerbers?.length && spec.render !== false) stage("render", () => results.push(...renderChecks(model, gen, refs.gerbers, fixture)));

  // 5. Native round trip.
  if (!spec.mutate && spec.roundTrip !== false) stage("roundtrip", () => {
    try { results.push(...nativeRoundTrip(imported, spec.sources, fixture, layers, outputDigest(gen), spec.gunzip || gunzipWithApp, model)); }
    catch (error) { results.push(check("roundtrip.reopen-no-rewrite", false, {error:String(error.message || error).slice(0, 200)})); }
  });

  // 6. Foreign round trip, in the project's own format (FOREIGN): the export, a second export of the
  // same model, the import of the first export, its export, and its fabrication outputs.
  const translator = imported.report.translator;
  let harmless = false;  // the export mutation found nothing to damage
  const damaged = (target, files) => { if (damage?.target === target && damage.edit(files) === false) harmless = true; return files; };
  if (!spec.mutate && spec.foreign !== false && FOREIGN.has(translator)) {
    const failed = (id, error) => results.push(check(id, false, {error:String(error?.message || error).slice(0, 200)}));
    let first, again;
    stage("foreign-export", () => {
      try { first = foreignExport(translator, imported); }
      catch (error) { return failed("foreign.export", error); }
      try {
        const repeat = foreignExport(translator, imported);
        const same = compareFiles(first.files, damaged("repeat", repeat.files));
        results.push(check("foreign.deterministic", !same.metric.changed, same.metric, same.detail));
      } catch (error) { failed("foreign.deterministic", error); }
      damaged("export", first.files);
      results.push(foreignExportCheck(imported, first));
    });
    if (first && !harmless) stage("foreign-import", () => {
      try { again = foreignImport(first, translator, fixture.name || fixture.id); }
      catch (error) { return failed("foreign.reimport-model", error); }
      // Both sides built the same way, after the stages above have used the working model.
      const legacy = i => Waffle.validate(WaffleTranslatorProvenance.toLegacy(i.model, i.provenance));
      again.legacy = legacy(again);
      results.push(foreignModelCheck(legacy(imported), again.legacy));
    });
    if (again) stage("foreign-reexport", () => {
      try {
        const fixed = compareFiles(first.files, damaged("reexport", foreignExport(translator, again).files));
        results.push(check("foreign.fixed-point", !fixed.metric.changed, fixed.metric, fixed.detail));
      } catch (error) { failed("foreign.fixed-point", error); }
    });
    if (again && gen && !harmless && spec.foreignOutputs !== false) stage("foreign-outputs", () => {
      try {
        const outputs = compareOutputs(outputDigest(gen), outputDigest(generate(again.legacy, fixture, layers)));
        results.push(check("foreign.outputs-identical", !outputs.metric.changed, outputs.metric, outputs.detail));
      } catch (error) { failed("foreign.outputs-identical", error); }
    });
  }
  return done({accounting, notes:(model.importNotes || []).length});
}

// ------------------------------------------------------------------ known failures
// known: [{project, check, bug, reason}]. A listed check that passes is reported as fixed and
// fails, so the list cannot go stale.
function verdict(report, known) {
  const failures = [], expected = [], fixed = [];
  for (const r of report.results) {
    const k = known.find(k => (k.project === report.id || k.project === "*") && (k.check === r.id || r.id.startsWith(k.check + ".")));
    if (!r.gating) continue;
    if (!r.pass && k) expected.push({...r, bug:k.bug});
    else if (!r.pass) failures.push(r);
    else if (k && k.project === report.id && k.check === r.id) fixed.push({...r, bug:k.bug});
  }
  return {failures, expected, fixed};
}

// A project may ship several published fabrication sets (gerber/ and gerber/elecrow/, say). The
// comparison reads one: the set in the shallowest folder, ties by path order. Gerbers and drill
// files in the other folders that hold Gerbers are left out, and an info line names those folders.
// files: [{path, role}] as run.py sends them. Returns {files, result} (result null with one set).
function publishedSet(files) {
  const slash = f => f.path.replace(/\\/g, "/"), dirOf = f => slash(f).replace(/\/[^/]*$/, "");
  const sets = [...new Set(files.filter(f => f.role.startsWith("gerber:")).map(dirOf))]
    .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));
  if (sets.length < 2) return {files, result:null};
  const ignored = new Set(sets.slice(1)), fab = f => f.role.startsWith("gerber:") || f.role === "drill";
  let root = dirOf(files[0]);
  for (const f of files) while (root && !(dirOf(f) + "/").startsWith(root + "/")) root = root.replace(/\/?[^/]*$/, "");
  const rel = d => d.slice(root.length).replace(/^\//, "") || ".";
  return {files:files.filter(f => !(fab(f) && ignored.has(dirOf(f)))),
    result:check("references.sets", true, {sets:sets.length, note:"compared the published set in " + rel(sets[0]) + "; ignored " + sets.slice(1).map(rel).join(", ")}, [], false)};
}

// Mutations: each injects one gross import error into the model before the checks run.
// Mutations target what the checks compare: footprints of placed parts, free copper tracks.
const usedDefs = model => { const b = boardOf(model), ids = new Set(b.items.filter(i => i.kind === "part").map(i => i.def)); return model.library.filter(d => ids.has(d.id)); };
const copperPad = p => /^(Top|Bottom|Multi)$/.test(p.layer || "Multi") && !p.holeOnly;
const freeTrack = i => i.kind === "track" && i.points?.length >= 2 && i.sourcePour == null && !i.keepout && /^(Top|Bottom|Inner \d+)$/.test(i.layer);
const MUTATIONS = {
  "roundrect-to-round"(model) {
    for (const d of usedDefs(model)) for (const p of d.footprint?.pads || []) {
      if (!copperPad(p)) continue;
      if (p.shape === "roundrect" && !p.padStack) { p.shape = "round"; delete p.roundrectRadiusRatio; return true; }
      if (p.padStack) for (const f of Object.values(p.padStack)) if (f.shape === "roundrect") { f.shape = "round"; return true; }
    }
    return false;
  },
  "any-pad-to-round"(model) {
    for (const d of usedDefs(model)) for (const p of d.footprint?.pads || [])
      if (copperPad(p) && !p.padStack && (p.shape === "rect" || p.shape === "roundrect") && Math.abs(p.w - p.h) > 0.05) { p.shape = "round"; return true; }
    return false;
  },
  "track-width"(model) {
    const t = boardOf(model).items.find(freeTrack);
    if (!t) return false;
    t.width += 0.05; return true;
  },
  "track-endpoint"(model) {
    const t = boardOf(model).items.find(freeTrack);
    if (!t) return false;
    t.points = t.points.map((p, i) => i === t.points.length - 1 ? [p[0] + 0.3, p[1] - 0.2] : p); return true;
  },
  "layer-remap"(model) {
    const t = boardOf(model).items.find(i => freeTrack(i) && (i.layer === "Top" || i.layer === "Bottom"));
    if (!t) return false;
    t.layer = t.layer === "Top" ? "Bottom" : "Top"; return true;
  },
  "drop-polygon"(model) {
    const b = boardOf(model), i = b.items.findIndex(i => i.kind === "polygon" && !i.cutout && !i.keepout);
    if (i < 0) return false;
    const [poly] = b.items.splice(i, 1);
    if (b.pcbDrawing?.pours) b.pcbDrawing.pours = b.pcbDrawing.pours.filter(r => r.polygon !== poly.id);
    b.items = b.items.filter(x => x.sourcePour !== poly.id);
    return true;
  },
};
// Checks a mutation made red, or (for a check already failing) measurably worse.
const WORSE = ["xorMm2", "missing", "extra", "wrong", "wrongSize", "netMismatch", "changed", "rewritten", "missingMm2", "addedMm2", "errors",
  "maxOffsetMm", "maxRotDeg", "errorKinds", "changedLines", "maxDeviation"];  // numbers are worse when higher, lists (kinds) when they gain an entry, maps when any entry is
function grew(k, v, was) {
  if (Array.isArray(v) && Array.isArray(was)) return v.some(x => !was.includes(x));
  if (v && was && typeof v === "object" && typeof was === "object") return Object.keys(v).some(s => grew(k, v[s], was[s] ?? 0));
  return typeof v === "number" && typeof was === "number" && v > was + (/Mm2$/.test(k) ? 0.05 : 0);
}
function newlyRed(clean, mutated) {
  const before = new Map(clean.results.map(r => [r.id, r]));
  return mutated.results.filter(r => {
    if (!r.gating || r.pass) return false;
    const old = before.get(r.id);
    if (!old || old.pass) return true;
    return WORSE.some(k => grew(k, r.metric[k], old.metric[k]));
  }).map(r => r.id);
}

// Source mutations: re-evaluate one app module with a known fix reverted, so a renderer or
// exporter regression (not only a model error) is shown to turn the suite red. edits: [found, put in its place].
const SOURCE_MUTATIONS = {
  // Revert 2d00bf08: pour (and zero-width region) outlines drawn at the 0.18 mm default width in copper colour ("spaghetti").
  "pour-outline-stroke":{file:"app/shell/canvas-host/canvas.js", edits:[["PCB.boardStrokeWidth(i)",
    "(PCB.boardStrokeWidth(i) === 0 ? .18 : PCB.boardStrokeWidth(i))"]]},
  // Revert the import's quantisation: the import keeps the foreign file's exact numbers, which its first save rounds.
  // The quantisation also signs the source's copper, so the import signs it itself here: only the numbers are wrong.
  "import-unquantized":{file:"app/packages/translator-worker/translator-adapters.js", edits:[
    ["exactValues = globalThis.WaffleFormat2Model.quantize(p, grid, adopted);", "exactValues = undefined;"],
    ["adoptSourceCopper(p, {deferSignatures: true, deferred})", "adoptSourceCopper(p, {deferred})"]]},
};
function applySourceMutation(name, readText) {
  const m = SOURCE_MUTATIONS[name];
  if (!m) return null;
  let text = readText(m.file);
  for (const [find, replace] of m.edits) {
    if (!text.includes(find)) return false;
    text = text.replace(find, replace);
  }
  (0, eval)(text);
  return true;
}

// Model checks only, for a board read from streams (synthetic variants of real boards).
function altiumModelChecks(src, model) { return primitiveChecks(altiumCopper(src), waffleCopper(model)); }

module.exports = {oracleBoard, sourceChecks, waffleCopper, generate, check, match, describe, mod, boardOf,
  newlyRed, altiumModelChecks, SOURCE_MUTATIONS, EXPORT_MUTATIONS, foreignModelCheck, compareFiles, compareOutputs, publishedSet, applySourceMutation, _native:{save:nativeSave, open:nativeOpen}, run, verdict, MUTATIONS, TOL, face, placementTable, pnpCheck, protelGroups, expandRefs, compareNets, bomCheck, bomHeader, ipc2581Check, gerberX2Check};
