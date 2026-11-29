"use strict";
// Independent minimal reader for Eagle XML boards (.brd): the edit flow's oracle for a board saved
// as Eagle, as kicad-oracle.cjs and altium-oracle.cjs are for theirs.
//
// It shares no code with app/formats/import-eagle.js. The XML reader, the placement of a package
// child, the copper layer stack and the restring and elongation rules are the census's own
// (census-eagle.cjs), so a saved board is read the way the census reads a source. It reads only what
// the suite compares: pad lands (at the size Eagle manufactures them), copper wires and arcs, vias,
// element placement, pad nets, the outline (Dimension and Milling wires and circles) and the pours.
// Eagle works in millimetres with Y up and counter-clockwise angles; the rows use the suite's neutral
// frame (Y down, angles clockwise-positive), so a point (x, y) is (x, -y).
const E = require("./census-eagle.cjs");
const P = require("./pipeline-rows.cjs");
const {kids, kid, rot} = E, n = (v, d = 0) => { const x = E.mm(v); return Number.isFinite(x) ? x : d; };
const W = p => [p[0], -p[1]];
const rad = a => a * Math.PI / 180;
const OUTLINE = new Set([20, 46]);

function readBoard(text) {
  const root = E.parse(String(text).replace(/^﻿/, "")), brd = kid(kid(kid(root, "eagle"), "drawing"), "board");
  if (!brd) throw Error("not an Eagle board");
  const rules = E.boardRules(brd), packages = new Map();
  for (const lib of kids(kid(brd, "libraries"), "library")) for (const p of kids(kid(lib, "packages"), "package")) packages.set(lib.attrs.name + "\0" + p.attrs.name, p);
  const elements = kids(kid(brd, "elements"), "element").map(el => ({ref: el.attrs.name || "", at: [n(el.attrs.x), n(el.attrs.y)], r: rot(el.attrs.rot),
    pkg: packages.get(el.attrs.library + "\0" + el.attrs.package) || null, locked: el.attrs.locked === "yes"}));
  const signals = kids(kid(brd, "signals"), "signal").map(s => ({name: s.attrs.name || "", contacts: kids(s, "contactref").map(c => c.attrs),
    wires: kids(s, "wire").map(w => w.attrs), vias: kids(s, "via").map(v => v.attrs), polygons: kids(s, "polygon")}));
  return {rules, elements, signals, plain: kid(brd, "plain")?.kids || []};
}

// An Eagle wire as a track or an arc row: a curved wire turns by `curve` degrees from its first end.
function wireRow(rows, layer, a, b, width, curve, net, ref) {
  if (!curve) { rows.tracks.push(P.segRow(layer, W(a), W(b), width, net, ref)); return; }
  const chord = Math.hypot(b[0] - a[0], b[1] - a[1]), r = chord / 2 / Math.sin(Math.abs(rad(curve)) / 2);
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], h = Math.sqrt(Math.max(0, r * r - chord * chord / 4)) * Math.sign(curve) * (Math.abs(curve) > 180 ? -1 : 1);
  const c = [mid[0] - (b[1] - a[1]) / chord * h, mid[1] + (b[0] - a[0]) / chord * h];
  const t0 = Math.atan2(a[1] - c[1], a[0] - c[0]), m = [c[0] + r * Math.cos(t0 + rad(curve) / 2), c[1] + r * Math.sin(t0 + rad(curve) / 2)];
  // Y flips, so the sweep changes sign.
  rows.arcs.push(P.arcRow(layer, W(c), r, width, -curve, W(a), W(b), W(m), net, ref));
}

function copper(src) {
  const rows = {tracks: [], arcs: [], pads: [], vias: []}, parts = [], {copper: layerOf, ring, elongation, inner} = src.rules;
  const neutral = l => { const name = layerOf(l); return name === "Top" ? "top" : name === "Bottom" ? "bottom" : name ? "mid" + name.slice(6) : null; };
  for (const el of src.elements) {
    const r = el.r, place = p => W(E.eaglePlace(el.at, r, [n(p[0]), n(p[1])]));
    // Waffle's part frame: a mirrored (bottom) element turns the other way.
    parts.push({ref: el.ref, x: el.at[0], y: -el.at[1], angle: r.mirror ? r.angle : -r.angle, side: r.mirror ? "bottom" : "top"});
    for (const c of el.pkg?.kids || []) {
      const a = c.attrs, ref = el.ref + "." + (a.name ?? "");
      if (c.name === "smd") {
        const l = +a.layer || 1, face = neutral(r.mirror && E.SWAP[l] ? E.SWAP[l] : l), w = n(a.dx), h = n(a.dy), round = n(a.roundness);
        const g = face && P.face(round > 0 ? "roundrect" : "rect", w, h, E.padTurn({r}, a), round / 200 * Math.min(w, h));
        if (g) rows.pads.push(P.faceRow(face, g, ...place([a.x, a.y]), 0, ref));
      } else if (c.name === "pad") {
        const want = E.padExpect({ring, elongation}, a, false), shape = a.shape || "round", turn = E.padTurn({r}, a);
        const kind = shape === "square" ? "rect" : shape === "octagon" ? "octagon" : "round";
        // An offset pad's land reaches from the drill to one side, along the pad's long axis.
        const shift = shape === "offset" ? (want.w - want.h) / 2 : 0, at = place([n(a.x) + shift * Math.cos(rad(rot(a.rot).angle)), n(a.y) + shift * Math.sin(rad(rot(a.rot).angle))]);
        for (const [face, land] of [["top", want], ["bottom", want.bottom]]) {
          const g = P.face(kind, land.w, land.h, turn, 0);
          if (g) rows.pads.push(P.faceRow(face, g, ...at, want.drill, ref));
        }
      } else if (c.name === "wire" && neutral(+a.layer)) {
        const l = neutral(r.mirror && E.SWAP[+a.layer] ? E.SWAP[+a.layer] : +a.layer), curve = n(a.curve);
        wireRow(rows, l, place([a.x1, a.y1]), place([a.x2, a.y2]), n(a.width), r.mirror ? -curve : curve, "", el.ref);
      }
    }
  }
  for (const s of src.signals) {
    for (const w of s.wires) {
      const l = neutral(+w.layer);
      if (l) wireRow(rows, l, [n(w.x1), n(w.y1)], [n(w.x2), n(w.y2)], n(w.width), n(w.curve), s.name, "track");
    }
    for (const v of s.vias) {
      const [from, to] = String(v.extent || "1-16").split("-").map(Number), drill = n(v.drill, .3), d = n(v.diameter);
      const outer = Math.max(d, drill + 2 * ring(drill, "ViaOuter")), mid = Math.max(d, drill + 2 * ring(drill, "ViaInner"));
      // The via's largest land: an inner one counts where the via passes an inner copper layer.
      const spans = inner.some(l => l > Math.min(from, to) && l < Math.max(from, to));
      rows.vias.push({cat: neutral(Math.min(from, to)) + "-" + neutral(Math.max(from, to)), v: [n(v.x), -n(v.y), spans ? Math.max(outer, mid) : outer, drill],
        tol: [P.TOL.mm, P.TOL.mm, P.TOL.mm, P.TOL.mm], net: s.name});
    }
  }
  for (const c of src.plain) if (c.name === "wire" && neutral(+c.attrs.layer)) {
    const a = c.attrs;
    wireRow(rows, neutral(+a.layer), [n(a.x1), n(a.y1)], [n(a.x2), n(a.y2)], n(a.width), n(a.curve), "", "track");
  }
  return {rows, parts};
}

function padNetGroups(src) {
  const groups = new Map();
  for (const s of src.signals) for (const c of s.contacts) {
    if (!s.name || !c.element || c.pad == null) continue;
    if (!groups.has(s.name)) groups.set(s.name, new Set());
    groups.get(s.name).add(c.element + "." + c.pad);
  }
  return groups;
}

// Dimension and Milling wires and circles chained into closed rings (arcs sampled); the outer ring is the largest.
function outline(src) {
  const pieces = [], arc = (a, b, curve) => {
    if (!curve) return [a, b];
    const chord = Math.hypot(b[0] - a[0], b[1] - a[1]), r = chord / 2 / Math.sin(Math.abs(rad(curve)) / 2);
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], h = Math.sqrt(Math.max(0, r * r - chord * chord / 4)) * Math.sign(curve) * (Math.abs(curve) > 180 ? -1 : 1);
    const c = [mid[0] - (b[1] - a[1]) / chord * h, mid[1] + (b[0] - a[0]) / chord * h], t0 = Math.atan2(a[1] - c[1], a[0] - c[0]);
    const pts = Array.from({length: 33}, (_, k) => [c[0] + r * Math.cos(t0 + rad(curve) * k / 32), c[1] + r * Math.sin(t0 + rad(curve) * k / 32)]);
    pts[0] = a; pts[32] = b;
    return pts;
  };
  const add = (c, place) => {
    const a = c.attrs;
    if (!OUTLINE.has(+a.layer)) return;
    if (c.name === "wire") pieces.push(arc([n(a.x1), n(a.y1)], [n(a.x2), n(a.y2)], n(a.curve)).map(place));
    if (c.name === "circle") pieces.push(Array.from({length: 65}, (_, k) => place([n(a.x) + n(a.radius) * Math.cos(2 * Math.PI * k / 64), n(a.y) + n(a.radius) * Math.sin(2 * Math.PI * k / 64)])));
  };
  for (const c of src.plain) add(c, W);
  for (const el of src.elements) for (const c of el.pkg?.kids || []) add(c, p => W(E.eaglePlace(el.at, el.r, p)));
  const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-3, rings = [];
  while (pieces.length) {
    const ring = pieces.shift().slice();
    for (let grown = true; grown && !near(ring[0], ring.at(-1));) {
      grown = false;
      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i];
        if (near(ring.at(-1), p[0])) ring.push(...p.slice(1));
        else if (near(ring.at(-1), p.at(-1))) ring.push(...p.slice(0, -1).reverse());
        else continue;
        pieces.splice(i, 1); grown = true; break;
      }
    }
    if (near(ring[0], ring.at(-1)) && ring.length > 3) rings.push(ring.slice(0, -1));
  }
  const area = r => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);
  return rings.sort((x, y) => area(y) - area(x))[0] || [];
}

// Pours: every signal polygon on a copper layer, and every unnamed copper polygon that is not a cutout.
function pours(src) {
  const cu = l => !!src.rules.copper(+l), polygon = p => kids(p, "vertex").length >= 3;
  return src.signals.reduce((k, s) => k + s.polygons.filter(p => cu(p.attrs.layer) && polygon(p)).length, 0) +
    src.plain.filter(c => c.name === "polygon" && cu(c.attrs.layer) && c.attrs.pour !== "cutout" && polygon(c)).length;
}

// What the source fixes in place: locked elements. Eagle has no via lock.
function fixed(src) {
  return {refs: src.elements.filter(e => e.locked).map(e => e.ref), vias: [], free: src.signals.flatMap(s => s.name ? s.vias.map(v => [n(v.x), -n(v.y)]) : [])};
}

module.exports = {readBoard, copper, padNetGroups, outline, pours, fixed};
