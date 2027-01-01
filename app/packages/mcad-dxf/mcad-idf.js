"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// IDF 3.0 (Intermediate Data Format) board (.emn) and library (.emp) files: the fallback for MCAD
// tools without IDX. DOM-free; needs WaffleMCAD (and WaffleIDX for component body outlines).
//
//   WaffleIDF.write(project, doc, {date, pinHoles}) -> {emn: {name, text}, emp: {name, text}, stats}
//   WaffleIDF.read(emn, emp?)                       -> design for WaffleMCAD.compare (full data set); reads IDF 2.0 too
//
// The .emn has HEADER, BOARD_OUTLINE (thickness; loop 0 counter-clockwise, cutouts clockwise, each
// loop closed by repeating its first point; an arc is the included angle on its end point, a
// circle a centre then a point with 360), DRILLED_HOLES, PLACE_KEEPOUT / ROUTE_KEEPOUT /
// VIA_KEEPOUT / PLACE_OUTLINE and PLACEMENT. The height of a PLACE_KEEPOUT bars parts taller than it (none, or 0: every part),
// the one of a PLACE_OUTLINE, the area parts must stay in, is the most they may have. Slotted holes are cutout loops (IDF 3.0 holes are round). Units are MM. Y is up (Waffle's Y negated). IDF has
// no object identifiers: components match by designator, holes by position and diameter.
// Imported text is untrusted: size, line and loop caps; nothing is evaluated or fetched.
globalThis.WaffleIDF = (() => {
  const G = globalThis, M = () => G.WaffleMCAD;
  const LIMITS = Object.freeze({bytes: 32 * 1048576, lines: 2000000, points: 500000});
  const n6 = v => { const r = Math.round(v * 1e6) / 1e6; return Object.is(r, -0) ? "0" : String(r); };
  const sanitize = s => String(s ?? "").replace(/"/g, "'").replace(/[\r\n]/g, " ");
  const q = s => "\"" + sanitize(s) + "\"";
  const unitScale = u => { const s = String(u || "MM").toUpperCase(); return s === "THOU" || s === "MIL" ? 0.0254 : s === "TNM" ? 1e-5 : 1; };
  const okCoord = v => Number.isFinite(v) && Math.abs(v) < 1e8, okHoleCoord = v => Number.isFinite(v) && Math.abs(v) < 1e100;
  const idfDate = d => { const t = d ? new Date(d) : new Date(), v = Number.isFinite(t.getTime()) ? t : new Date(), p = k => String(k).padStart(2, "0");
    return v.getUTCFullYear() + "/" + p(v.getUTCMonth() + 1) + "/" + p(v.getUTCDate()) + "." + p(v.getUTCHours()) + ":" + p(v.getUTCMinutes()) + ":" + p(v.getUTCSeconds()); };
  const area = P => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], r = P[(i + 1) % P.length]; a += p[0] * r[1] - r[0] * p[1]; } return a / 2; };

  // IDF turns a component counter-clockwise as seen from its own side of the board: a bottom one is turned, then turned
  // over about its Y axis. Waffle's angles are clockwise seen from the top. The same rule both ways.
  // older: a file of Waffle 0.8.9 or earlier, whose source is "Waffle" without a number. It counts the angles of both
  // sides from the top, and the height of its PLACE_KEEPOUT is the upper limit of the area (mcad.js compareKeepouts).
  const SOURCE = "Waffle 2", OLDER = "Waffle";
  const spin = (angle, side, older) => M().norm(side === "Bottom" && !older ? angle : -angle);

  // ---------------------------------------------------------------- writer
  // A loop as IDF point records (Y up). contour: Waffle segments (lines, arcs) or null; pts: polygon (Y down).
  function loopRecords(label, contour, pts, ccw) {
    const B = G.WaffleBoardShape, out = [];
    if (contour?.length && B) {
      if (contour.length === 1 && contour[0].kind === "arc" && Math.abs(B.sweep(contour[0])) >= 359.999) {
        const s = contour[0];
        return [label + " " + n6(s.c[0]) + " " + n6(-s.c[1]) + " 0", label + " " + n6(s.c[0] + s.r) + " " + n6(-s.c[1]) + " 360"];
      }
      const flat = B.flattenContour(contour, 0.01).map(p => [p[0], -p[1]]);
      let segs = contour;
      if ((area(flat) > 0) !== ccw) segs = contour.slice().reverse().map(B.reverse);
      const [a0] = B.ends(segs[0]);
      out.push(label + " " + n6(a0[0]) + " " + n6(-a0[1]) + " 0");
      for (const s of segs) { const [, b] = B.ends(s); out.push(label + " " + n6(b[0]) + " " + n6(-b[1]) + " " + (s.kind === "arc" ? n6(B.sweep(s)) : "0")); }
      return out;
    }
    let P = pts.map(p => [p[0], -p[1]]);
    if ((area(P) > 0) !== ccw) P = P.slice().reverse();
    for (const p of [...P, P[0]]) out.push(label + " " + n6(p[0]) + " " + n6(p[1]) + " 0");
    return out;
  }
  function write(project, doc, o = {}) {
    const MC = M(), snap = MC.exportSnapshot(project, doc, {...o, single: true}), b = snap.board;
    o.snapshotResult?.(snap);
    const name = MC.fileBase(project, doc);
    const L = [".HEADER", "BOARD_FILE 3.0 " + q(SOURCE) + " " + idfDate(o.date) + " 1", q(b.name) + " MM", ".END_HEADER", ".BOARD_OUTLINE ECAD", n6(b.thickness)];
    L.push(...loopRecords(0, b.contour, b.outline, true));
    const cuts = b.cutoutContours?.length ? b.cutoutContours : b.cutouts;
    cuts.forEach((c, i) => L.push(...loopRecords(i + 1, b.cutoutContours?.length ? c : null, b.cutoutContours?.length ? null : c, false)));
    // IDF 3.0 drilled holes are round: a slot is a cutout loop on its outline (WaffleMCAD.compare reads it back as the hole).
    const slots = snap.holes.filter(h => h.slot);
    slots.forEach((h, i) => L.push(...loopRecords(cuts.length + i + 1, MC.slotContour(h.slot[0], h.slot[1], h.d), null, false)));
    L.push(".END_BOARD_OUTLINE", ".DRILLED_HOLES");
    for (const h of snap.holes) {
      if (h.slot) continue;
      const owner = h.owner ? snap.index.get(h.owner) : null;
      L.push(n6(h.d) + " " + n6(h.x) + " " + n6(-h.y) + " " + (h.plated ? "PTH" : "NPTH") + " " + (owner ? q(owner.ref) : "BOARD") + " " + (owner ? (h.plated ? "PIN" : "MTG") : h.via ? "VIA" : "MTG") + " ECAD");
    }
    L.push(".END_DRILLED_HOLES");
    const SECTION = {component: "PLACE_KEEPOUT", route: "ROUTE_KEEPOUT", via: "VIA_KEEPOUT", keepin: "PLACE_OUTLINE", other: "PLACE_KEEPOUT"};
    for (const k of snap.keepouts) {
      if (k.type) continue; // an area of a type IDF has no section for
      const sec = SECTION[k.kind] || "PLACE_KEEPOUT", side = /^bottom$/i.test(k.layer || "") ? "BOTTOM" : /^top$/i.test(k.layer || "") ? "TOP" : "BOTH";
      L.push("." + sec + " ECAD");
      if (sec === "ROUTE_KEEPOUT") L.push(side === "BOTH" ? "ALL" : side);
      else if (sec === "VIA_KEEPOUT") { /* no layer record */ }
      else if (sec === "PLACE_OUTLINE") L.push(side + (k.z1 != null ? " " + n6(k.z1) : ""));
      else L.push(side + " " + n6(k.z0));
      L.push(...loopRecords(0, null, k.points, true));
      L.push(".END_" + sec);
    }
    L.push(".PLACEMENT");
    const packages = new Map(), rewritten = [];
    for (const p of snap.parts) {
      if (sanitize(p.ref) !== String(p.ref ?? "")) rewritten.push(p.ref);
      // A mirrored or bottom-side part has its own top-viewed package outline (IDF mirrors BOTTOM about Y).
      const raw = p.body.outline;
      const fp = p.side === "Bottom" ? raw.map(([x, y]) => [-x, y]) : raw;
      const asym = p.side === "Bottom" && !MC.samePoly(raw, fp, 1e-4);
      const geom = p.package, same = p.def + (p.height ? "_" + n6(p.height) : "") + (asym ? "_bottom" : "") + (p.mirror ? "_mirrored" : "");
      // Components of one footprint can have 3D bodies of their own: each outline is a package.
      let n = 1, part = same;
      for (; packages.has(geom + "|" + part) && !MC.samePoly(packages.get(geom + "|" + part).fp, fp, 1e-4); part = same + "_" + ++n);
      L.push(q(geom) + " " + q(part) + " " + q(p.ref), n6(p.x) + " " + n6(-p.y) + " 0 " + n6(spin(p.angle, p.side)) + " " + (p.side === "Bottom" ? "BOTTOM" : "TOP") + " " + (p.locked ? "ECAD" : "PLACED"));
      if (!packages.has(geom + "|" + part)) packages.set(geom + "|" + part, {geom, part, p, fp});
    }
    L.push(".END_PLACEMENT");
    const E = [".HEADER", "LIBRARY_FILE 3.0 " + q(SOURCE) + " " + idfDate(o.date) + " 1", ".END_HEADER"];
    for (const {geom, part, p, fp} of packages.values()) {
      E.push(".ELECTRICAL", q(geom) + " " + q(part) + " MM " + n6(p.height), ...loopRecords(0, null, fp, true), ".END_ELECTRICAL");
    }
    const problems = [...MC.boardProblems(snap), ...(rewritten.length ? [{message: "IDF cannot hold double quotes or line breaks in reference designators; rewritten for " + rewritten.slice(0, 5).join(", ") + (rewritten.length > 5 ? " and " + (rewritten.length - 5) + " more" : "") + "."}] : [])];
    return {emn: {name: name + ".emn", text: L.join("\n") + "\n"}, emp: {name: name + ".emp", text: E.join("\n") + "\n"},
      stats: {parts: snap.parts.length, holes: snap.holes.length, keepouts: snap.keepouts.length, packages: packages.size},
      ...(problems.length && {problems})};
  }

  // ---------------------------------------------------------------- reader
  // Tokens of one record: quoted strings keep their spaces.
  function tokens(line) {
    const out = [], re = /"([^"]*)"|(\S+)/g;
    let m;
    while ((m = re.exec(line))) out.push(m[1] != null ? m[1] : m[2]);
    return out;
  }
  function sections(text) {
    if (typeof text !== "string") throw Error("The IDF file is not text.");
    if (text.length > LIMITS.bytes) throw Error("The IDF file is larger than 32 MB.");
    const lines = text.split(/\r?\n/);
    if (lines.length > LIMITS.lines) throw Error("The IDF file has too many lines.");
    const out = [];
    let cur = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line[0] === "#") continue;
      if (line[0] === ".") {
        const t = tokens(line), tag = t[0].slice(1).toUpperCase();
        if (tag.startsWith("END_")) { cur = null; continue; }
        cur = {tag, args: t.slice(1), rows: []}; out.push(cur); continue;
      }
      if (cur) cur.rows.push(tokens(line));
    }
    // Every IDF section closes with its .END_ record: a file that ends inside one was cut short.
    if (cur) throw Error("The IDF file ends inside its ." + cur.tag + " section: it is incomplete.");
    return out;
  }
  const num = (v, what) => { const x = +v; if (!Number.isFinite(x)) throw Error("IDF: " + what + " is not a number (" + String(v).slice(0, 20) + ")."); return x; };
  // Point records -> loops by label, arcs flattened (Y up). One with less than three points could not be read.
  function loops(rows, scale, budget = {points: LIMITS.points * 8}) {
    const by = new Map(), short = new Set();
    let count = 0;
    for (const r of rows) {
      if (r.length < 4) { if (/^\d+$/.test(r[0])) short.add(r[0]); continue; }
      if (++count > LIMITS.points) throw Error("The IDF file has more than " + LIMITS.points + " outline points.");
      const label = r[0], px = num(r[1], "x") * scale, py = num(r[2], "y") * scale, ang = num(r[3], "angle");
      if (!okCoord(px) || !okCoord(py)) { short.add(label); continue; }
      const p = [px, py];
      let l = by.get(label);
      if (!l) by.set(label, l = []);
      l.push({p, ang});
    }
    const out = [];
    function project(c, r, start, sweep, min, max) {
      const points = M().projectArc(c, r, start, sweep, min, max);
      if ((budget.points -= points.length - 1) < 0) throw Error("The IDF file's arcs expand to more than " + LIMITS.points * 8 + " outline points.");
      return points.slice(1, -1);
    }
    // Without one of its points a loop is another one: it has none then.
    for (const label of short) { by.delete(label); out.push({label, pts: []}); }
    for (const [label, recs] of by) {
      if (recs.length === 2 && Math.abs(Math.abs(recs[1].ang) - 360) < 1e-6) {
        const c = recs[0].p, end = recs[1].p, r = Math.hypot(end[0] - c[0], end[1] - c[1]);
        if (!okCoord(r)) { out.push({label, pts: []}); continue; }
        const pts = r > 0 ? [[c[0] + r, c[1]], ...project(c, r, 0, 360, 16, 1024)] : [c];
        out.push({label, pts, circle: {c, d: 2 * r}}); continue;
      }
      let slot = null;
      if (recs.length === 5 && Math.hypot(recs[4].p[0] - recs[0].p[0], recs[4].p[1] - recs[0].p[1]) < 1e-4) {
        const segs = [0, 1, 2, 3].map(i => ({a: recs[i].p, b: recs[i + 1].p, ang: recs[i + 1].ang}));
        const semi = i => Math.abs(Math.abs(segs[i].ang) - 180) < 1e-3;
        const straight = i => Math.abs(segs[i].ang) < 1e-6;
        const pair = semi(0) && semi(2) && straight(1) && straight(3) ? [0, 2, 1, 3]
          : semi(1) && semi(3) && straight(0) && straight(2) ? [1, 3, 0, 2] : null;
        if (pair) {
          const [s0, s1, l0, l1] = pair.map(i => segs[i]);
          const d0 = Math.hypot(s0.b[0] - s0.a[0], s0.b[1] - s0.a[1]), d1 = Math.hypot(s1.b[0] - s1.a[0], s1.b[1] - s1.a[1]);
          const c0 = [(s0.a[0] + s0.b[0]) / 2, (s0.a[1] + s0.b[1]) / 2], c1 = [(s1.a[0] + s1.b[0]) / 2, (s1.a[1] + s1.b[1]) / 2];
          const len = Math.hypot(c1[0] - c0[0], c1[1] - c0[1]);
          const e0 = Math.hypot(l0.b[0] - l0.a[0], l0.b[1] - l0.a[1]), e1 = Math.hypot(l1.b[0] - l1.a[0], l1.b[1] - l1.a[1]);
          const outward = (s, other) => {
            const c = s === s0 ? c0 : c1;
            const mx = Math.sign(s.ang) * (s.b[1] - s.a[1]), my = -Math.sign(s.ang) * (s.b[0] - s.a[0]);
            return (c[0] - other[0]) * mx + (c[1] - other[1]) * my > 0;
          };
          if (Math.abs(d0 - d1) <= 1e-3 && d0 > 1e-4 && len > 1e-4 && Math.abs(e0 - len) <= 1e-3 && Math.abs(e1 - len) <= 1e-3 && outward(s0, c1) && outward(s1, c0)) {
            const dot = (c1[0] - c0[0]) * (s0.b[0] - s0.a[0]) + (c1[1] - c0[1]) * (s0.b[1] - s0.a[1]);
            if (Math.abs(dot) <= 1e-3 * len * d0) slot = {c0, c1, d: (d0 + d1) / 2};
          }
        }
      }
      const pts = [recs[0].p];
      for (let i = 1; i < recs.length; i++) {
        const a = recs[i - 1].p, b = recs[i].p, th = recs[i].ang;
        const k = Math.abs(th) > 1e-9 && G.WaffleGeometry.chordCircle(a, b, th);
        if (k && Number.isFinite(k.r) && k.r > 0 && Number.isFinite(k.c[0]) && Number.isFinite(k.c[1])) pts.push(...project(k.c, k.r, k.start, th, 2, 1024));
        pts.push(b);
      }
      if (pts.length > 2 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 1e-6) pts.pop();
      out.push({label, pts, recs, ...(slot && {slot})});
    }
    return out;
  }
  const down = P => P.map(p => [p[0], -p[1]]);
  // A loop's exact contour on the board (Y down), its arcs as the file's included angles state them.
  function contourOf(l) {
    const segs = l.circle ? [G.WaffleBoardShape.arc([l.circle.c[0], -l.circle.c[1]], l.circle.d / 2, 0, 360, true)]
      : (() => {
        const P = down(l.recs.map(r => r.p));
        return M().contourOf(P.slice(1).map((b, i) => ({a: P[i], b, arc: G.WaffleGeometry.arcFromChord(P[i], b, l.recs[i + 1].ang)})));
      })();
    return segs.every(g => G.WaffleBoardShape.validSegment(g)) ? segs : null;
  }
  function read(emn, emp, trace) {
    const S = sections(emn), head = S.find(s => s.tag === "HEADER");
    if (!head || !/^BOARD_FILE$/i.test(head.rows[0]?.[0] || "")) throw Error("This is not an IDF board (.emn) file.");
    const scale = unitScale(head.rows[1]?.[1]);
    const design = {source: "idf", kind: "baseline", full: true, parts: [], holes: [], keepouts: [], removed: [], responses: [], notes: [],
      board: null, header: {system: head.rows[0]?.[2] || "", creator: "", transaction: head.rows[1]?.[0] || ""}};
    // IDF 2.0 records are shorter: a hole has neither plating nor owner and names its type before its component, and a
    // placement has no height above the board (KiCad 8's utils/idftools reader, idf_common.cpp and idf_parser.cpp).
    const version = (head.rows[0]?.[1] || "3.0").replace(/^v/i, "").replace(",", "."), v2 = /^2(\.0*)?$/.test(version);
    if (!v2 && !/^3(\.|$)/.test(version)) throw Error("IDF version " + version.slice(0, 20) + " can't be read. Export IDF 3.0 or 2.0 from the mechanical tool.");
    if (v2) design.compare = {ignorePlating: true};
    if (design.header.system === OLDER) design.older = true;
    const unread = new Map(), groups = [];
    let unclosed = 0;
    const heights = new Map(), budget = {points: LIMITS.points * 8};
    if (emp) for (const s of sections(emp)) if (s.tag === "ELECTRICAL" || s.tag === "MECHANICAL") {
      const h = s.rows[0];
      if (h?.length >= 4) {
        const hv = num(h[3], "height") * unitScale(h[2]);
        if (okCoord(hv) && hv >= 0) heights.set(h[0] + "|" + h[1], hv);
      }
      if (s.rows.length > 1) trace?.omitted("IDF package contour", s.tag + "/" + h[0] + "/" + h[1], "The change reviewer reads package height only.", "library");
    }
    for (const s of S) {
      if (s.tag === "BOARD_OUTLINE") {
        const th = num(s.rows[0]?.[0], "board thickness") * scale;
        if (!okCoord(th) || th < 0) { trace?.omitted("Mechanical board profile", s.tag, "The board thickness is invalid."); design.notes.push("The IDF board outline has an invalid thickness."); continue; }
        const L = loops(s.rows.slice(1), scale, budget);
        const outer = L.find(l => l.label === "0") || L[0];
        if (!outer || outer.pts.length < 3) { trace?.omitted("Mechanical board profile", s.tag, "No closed outline could be read."); design.notes.push("The IDF board outline has no closed loop."); continue; }
        const outerContour = contourOf(outer);
        if (!outerContour) { trace?.omitted("Mechanical board profile", s.tag, "The board outline coordinates are out of range."); design.notes.push("The IDF board outline has no closed loop."); continue; }
        const cuts = L.filter(l => l !== outer && l.pts.length >= 3), unreadCuts = L.length - 1 - cuts.length;
        if (unreadCuts) { trace?.omitted("Mechanical board cutout", s.tag, "A cutout has no closed boundary."); design.notes.push(M().unreadCutouts(unreadCuts)); }
        const slotCutouts = [];
        cuts.forEach((l, index) => {
          if (!l.slot) return;
          const a = [l.slot.c0[0], -l.slot.c0[1]], b = [l.slot.c1[0], -l.slot.c1[1]];
          slotCutouts.push({index, hole: {ident: null, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, d: l.slot.d, plated: false, slot: [a, b], _fromCutout: true}});
        });
        const cutContours = unreadCuts ? null : cuts.map(contourOf);
        const badCut = !unreadCuts && cutContours.some(c => !c);
        if (badCut) { trace?.omitted("Mechanical board cutout", s.tag, "A cutout has out-of-range coordinates."); design.notes.push(M().unreadCutouts(cutContours.filter(c => !c).length)); }
        design.board = {ident: null, outline: down(outer.pts), thickness: th, contour: outerContour,
          ...(unreadCuts || badCut ? {cutouts: null} : {cutouts: cuts.map(l => down(l.pts)), cutoutContours: cutContours, ...(slotCutouts.length && {slotCutouts})})};
      } else if (s.tag === "DRILLED_HOLES") {
        let short = 0;
        for (let i = 0; i < s.rows.length; i++) {
          const r = s.rows[i];
          if (r.length < (v2 ? 5 : 6)) { short++; trace?.omitted("Drilled hole", s.tag + "/" + (i + 1), "The hole record is incomplete."); continue; }
          const assoc = r[4], type = String(v2 ? r[3] : r[5]).toUpperCase();
          if (type === "VIA" || ((type === "PIN" || type === "MTG") && !/^(BOARD|NOREFDES|PANEL)$/i.test(assoc))) {
            trace?.omitted("Drilled hole", s.tag + "/" + (i + 1), "Component and via holes do not become mechanical change proposals."); continue;
          }
          const d = num(r[0], "diameter") * scale, x = num(r[1], "x") * scale, y = -num(r[2], "y") * scale;
          if (!(d > 0) || !okCoord(d) || !okHoleCoord(x) || !okHoleCoord(y)) {
            short++; trace?.omitted("Drilled hole", s.tag + "/" + (i + 1), "The hole diameter or coordinates are invalid."); continue;
          }
          design.holes.push({ident: null, x, y, d, plated: !v2 && /^PTH$/i.test(r[3])});
        }
        // A hole behind an unreadable record is not a hole MCAD removed.
        if (short) { design.scope = {...design.scope, holes: false}; design.notes.push(short + (short === 1 ? " incomplete .DRILLED_HOLES line was" : " incomplete .DRILLED_HOLES lines were") + " skipped, so holes missing from the file are not proposed for removal."); }
      } else if (/^(PLACE_KEEPOUT|ROUTE_KEEPOUT|VIA_KEEPOUT|PLACE_OUTLINE|PLACE_REGION)$/.test(s.tag)) {
        const region = s.tag === "PLACE_REGION", kind = s.tag === "ROUTE_KEEPOUT" ? "route" : s.tag === "VIA_KEEPOUT" ? "via" : region || s.tag === "PLACE_OUTLINE" ? "keepin" : "component";
        const first = s.rows[0] || [], hasLayer = s.tag !== "VIA_KEEPOUT" && first.length && first.length < 4 && !/^-?\d/.test(first[0]);
        const layerRow = hasLayer ? first : null;
        // The area of a named group of parts bounds no others. Waffle once wrote its keep-ins here, with an empty name and a height.
        if (region && layerRow?.[1]) { groups.push(layerRow[1]); trace?.omitted("Placement group area", s.tag + "/" + layerRow[1], "Waffle has no area for a group of components."); continue; }
        const field = layerRow?.[region ? 2 : 1], height = kind !== "route" && field != null ? num(field, "height") * scale : 0;
        if (!okCoord(height)) { unclosed++; trace?.omitted("Mechanical keep-out", s.tag, "The keep-out height is out of range."); continue; }
        const side = layerRow?.[0]?.toUpperCase();
        const L = loops(s.rows.slice(hasLayer ? 1 : 0), scale, budget);
        const curved = trace && new Set(s.rows.filter(r => Math.abs(Number(r[3])) > 1e-9).map(r => r[0]));
        if (!L.length || L.some(l => l.pts.length < 3)) { unclosed++; trace?.omitted("Mechanical keep-out", s.tag, "The area has no closed boundary."); }
        for (const l of L) if (l.pts.length >= 3) {
          const item = {ident:null, kind, points:down(l.pts), z0:kind === "component" ? height : 0, z1:kind === "keepin" && height > 0 ? height : null,
            layer:side === "TOP" ? "Top" : side === "BOTTOM" ? "Bottom" : null};
          design.keepouts.push(item);
          if (curved?.has(l.label)) trace.approximate(item, "The keep-out's curved edges were sampled into a polygon.");
        }
      } else if (s.tag === "PLACEMENT") {
        // Each component is a name record followed by a placement record (x y z rotation side status; IDF 2.0 has no z).
        // A line that does not start such a pair is skipped alone, so it cannot shift the pairing.
        let stray = 0;
        const turn = v2 ? 2 : 3;
        for (let i = 0; i < s.rows.length; i++) {
          const a = s.rows[i], b = s.rows[i + 1];
          if (a.length < 3 || !(b?.length > turn + 1)) { stray++; trace?.omitted("Component placement", s.tag + "/" + (i + 1), "The placement record is incomplete."); continue; }
          i++;
          // An unplaced component's position means nothing.
          if (/^UNPLACED$/i.test(b[turn + 2] || "")) { (design.unplaced ||= []).push(a[2]); trace?.omitted("Component placement", s.tag + "/" + i, "The component is not placed in the file."); continue; }
          const side = /^BOTTOM$/i.test(b[turn + 1]) ? "Bottom" : "Top";
          const x = num(b[0], "x") * scale, y = -num(b[1], "y") * scale, lift = v2 ? 0 : num(b[2], "mounting height") * scale;
          if (!okCoord(x) || !okCoord(y) || !okCoord(lift)) { stray++; trace?.omitted("Component placement", s.tag + "/" + i, "The placement coordinates are out of range."); continue; }
          design.parts.push({ident: null, ref: a[2], x, y, angle: spin(num(b[turn], "rotation"), side, design.older), side,
            lift, height: heights.get(a[0] + "|" + a[1]) ?? null});
        }
        if (stray) design.notes.push(stray + (stray === 1 ? " incomplete .PLACEMENT line was" : " incomplete .PLACEMENT lines were") + " skipped.");
      } else if (s.tag !== "HEADER") { unread.set(s.tag, (unread.get(s.tag) || 0) + 1); trace?.omitted("IDF section", s.tag, "This section has no mechanical change proposal."); }
    }
    if (design.unplaced) design.notes.push("Not placed in the file, so left where they are: " + design.unplaced.slice(0, 5).join(", ") + (design.unplaced.length > 5 ? " and " + (design.unplaced.length - 5) + " more" : "") + ".");
    // An area that could not be read is not one MCAD removed.
    if (unclosed) { design.scope = {...design.scope, keepouts: false}; design.notes.push(unclosed + (unclosed === 1 ? " keep-out or keep-in has" : " keep-outs or keep-ins have") + " no closed boundary and could not be read, so areas missing from the file are not proposed for removal."); }
    if (groups.length) design.notes.push("Areas for groups of components were not read: " + groups.slice(0, 5).join(", ") + (groups.length > 5 ? " and " + (groups.length - 5) + " more" : "") + ".");
    if (design.parts.length && !emp) design.notes.push("Component heights are in the library file (.emp), which was not read with this one, so they were not compared.");
    if (unread.size) design.notes.push("These IDF sections were not read: " + [...unread].map(([tag, n]) => "." + tag.slice(0, 40) + (n > 1 ? " (" + n + ")" : "")).slice(0, 20).join(", ") + ".");
    // Footprint holes of placed parts are part of the footprint, not proposals: only free holes compare.
    return design;
  }
  return Object.freeze({LIMITS, write, read});
})();
