"use strict";
// EasyEDA importer, from EasyEDA's published document formats.
//
// Standard edition (.json): a document {head:{docType}, canvas, shape:[...]} whose
// shapes are "~"-separated command strings ("TRACK~...", "LIB~...#@$PAD~...").
// docType 1 is a schematic, 3 a PCB; a project export holds {schematics:[{dataStr}]}.
// Units are 10 mil (0.254 mm) with Y down. PCB pad and component rotations turn
// the other way from Waffle's angles (see PAD). Component sub-shapes are stored in sheet coordinates, so each
// definition is taken back to the component origin and rotation.
//
// Professional edition: .esch/.epcb documents are one JSON array per line
// (["DOCTYPE","PCB",...], ["LINE",...]); an .epro project is a ZIP of them with
// SYMBOL/*.esym and FOOTPRINT/*.efoo libraries. Pro boards use mil with Y up.
// The V3 and V4 editors write a record log instead (.epro2, .esch2, .epcb2), which
// import-easyeda-log.js turns into the same rows.
// Pro support covers the record types listed in readPro and is less complete.
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
globalThis.WaffleEasyEDAImport = (() => {
  const A = Waffle, F = () => WaffleImportFormats, G = () => WaffleImportFormats.geom;
  const U = .254, MIL = .0254;
  // The importers' 0.005 mm chord tolerance in source units of `unit` mm: Pro arcs are sampled in mil
  // (or 10 mil) before they are scaled, so the tolerance must be too.
  const chordIn = unit => .005 / unit;
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0, r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const n360 = a => ((a % 360) + 360) % 360;
  const norm = a => { const v = n360(a); return v > 180 ? v - 360 : v; };
  // A missing field reads as its default. A field that is present but not a number rejects its
  // record (F().guard skips it with a note) instead of reading as 0. soft() keeps the default for
  // document settings and rules, which have no record to skip.
  const soft = (v, d = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
  const num = (v, d = 0) => {
    if (v == null || v === "") return d;
    if (Array.isArray(v) || typeof v === "object") throw Error("Invalid EasyEDA number.");
    const x = parseFloat(v);
    if (!Number.isFinite(x)) throw Error("Invalid EasyEDA number.");
    return x;
  };
  // Required fields (positions, sizes, outlines) use num(). A minor field (a rotation, line width,
  // drill, expansion or label position) that is malformed reads as its default with a note, so
  // one bad cosmetic value does not drop a pad or a pin and open its net.
  const MINOR = "Malformed optional values were replaced by their defaults";
  const minorNum = notes => (v, d = 0) => {
    if (v == null || v === "") return d;
    const x = parseFloat(v);
    if (Number.isFinite(x)) return x;
    notes.add(MINOR);
    return d;
  };
  // Runs fn for a minor part of a record (a pin's graphic, a slot axis); a malformed value
  // leaves fallback with the same note. Budget and size errors still stop the import.
  function minorPart(notes, fn, fallback) {
    try { return fn(); }
    catch (error) {
      if (error?.fatal || error instanceof RangeError) throw error;
      notes.add(MINOR);
      return fallback;
    }
  }
  function pairs(s) {
    const n = String(s || "").trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (n.length % 2 || n.some(x => !Number.isFinite(x))) throw Error("Invalid EasyEDA point list.");
    F().spend(n.length / 2);
    const out = [];
    for (let i = 0; i < n.length; i += 2) out.push([n[i], n[i + 1]]);
    return out;
  }
  const STANDARD_FIELDS = new Set(["pre", "package", "name", "nameAlias", "value", "Value", "spicePre", "spiceSymbolName", "Contributor"]);
  const on = v => v === true || v === 1 || v === "1";
  const OFF_BOARD = "Parts that EasyEDA keeps off the board (Convert to PCB: no) have no such setting here: ";
  const LOCKS = "Locks on board outline drawings not kept: the board shape has no lock";
  const DASHED = "Dashed and dotted lines are drawn solid";
  const dashed = v => v != null && v !== "" && !/^(0|none|solid)$/i.test(String(v));
  // EasyEDA's sheet text: turn, anchor, weight and slant. Plain sheet text is upright and starts at its point; schPaint
  // draws the rest (sch-appearance.js). turn: the text's angle against its owner's.
  const USUAL_FACE = /^(arial|default)?$/i;
  function textPaint(/** @type {any} */ {family, size, align, baseline, bold, italic, underline}, turn = 0) {
    align = /^(middle|center|1)$/i.test(align ?? "") ? "center" : /^(end|right|2)$/i.test(align ?? "") ? "right" : "left";
    baseline = /^(0|top)$/i.test(baseline ?? "") ? "top" : /^(1|middle|center)$/i.test(baseline ?? "") ? "middle" : "bottom";
    const style = {...on(bold) && {bold: true}, ...on(italic) && {italic: true}, ...on(underline) && {underline: true}};
    return align === "left" && baseline === "bottom" && !turn && !Object.keys(style).length && USUAL_FACE.test(family || "") ? null :
      {family: String(family || "Arial"), size, angle: r4(norm(turn)), align, baseline, ...style};
  }
  const painted = paint => paint ? {schPaint: paint} : {};
  // A path of several rings fills by even-odd: a ring inside another is a hole in it, and a ring in that is copper again.
  // A ring given twice counts once. The polygon kernel joins rings that touch or cross. points has the holes cut in, for a
  // reader of one ring.
  const WHOLE = "A filled region whose rings could not be joined is filled whole, without its holes, near ";
  function regions(rings, notes) {
    const sides = ring => ring.map((p, i) => [p, ring[(i + 1) % ring.length]].map(q => q.map(r4).join()).sort()).filter(([a, b]) => a !== b);
    const once = new Map(rings.map(ring => [sides(ring).sort().join(" "), ring])), list = [...once.values()];
    if (list.length < 2) return list.map(points => ({points}));
    const edges = ring => ring.map((a, i) => ({kind: "line", a, b: ring[(i + 1) % ring.length]})), closed = ring => [...ring, ring[0]], size = ring => Math.abs(G().area(ring));
    const whole = ring => { notes.add(WHOLE + ring[0].map(r4).join(", ")); return {points: closed(ring)}; };
    const areas = WafflePolygonOverlay.boolean([list], ([winding]) => winding % 2 !== 0, 1e6).map(a => ({outline: a.outline.map(p => p.map(r6)), holes: a.holes.map(h => h.map(p => p.map(r6)))}));
    if (!areas.length) return [whole(list.reduce((a, b) => size(b) > size(a) ? b : a))];
    return areas.map(({outline, holes}) => {
      if (!holes.length) return {points: closed(outline)};
      const cutouts = holes.map(edges), path = WaffleBoardShapeSources.cutInContours(edges(outline), cutouts);
      if (!path) return whole(outline);
      const points = WaffleBoardShape.flattenContour(path);
      return {points, regionShape: {version: 1, contour: edges(outline), cutouts, sig: WaffleBoardShape.signature(points)}};
    });
  }
  // An area's rings in another frame.
  function placed({points, regionShape}, map) {
    const to = ring => ring.map(e => ({kind: "line", a: map(e.a), b: map(e.b)}));
    points = points.map(map);
    return {points, ...(regionShape && {regionShape: {version: 1, contour: to(regionShape.contour), cutouts: regionShape.cutouts.map(to), sig: WaffleBoardShape.signature(points)}})};
  }
  const para = s => { const p = String(s || "").split("`"), o = Object.create(null); for (let i = 0; i + 1 < p.length; i += 2) o[p[i]] = p[i + 1]; return o; };
  const has = (o, k) => o != null && Object.hasOwn(o, k);
  const pick = (o, k, d) => has(o, k) ? o[k] : d;

  // SVG path subset (M L H V A C S Q T Z, absolute and relative) -> polylines.
  // Supports uppercase scientific notation ('E'), compact W3C arc flags ('01'), and smooth Beziers ('S'/'T').
  function svgPath(d, tol = .02) {
    const text = String(d || ""), len = text.length, out = [];
    const numRe = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;
    let pos = 0, cmd = "", prevCmd = "", cur = [0, 0], start = [0, 0], prevC = null, prevQ = null, line = null;
    const skip = () => { while (pos < len && (text[pos] === " " || text[pos] === "\t" || text[pos] === "\n" || text[pos] === "\r" || text[pos] === ",")) pos++; };
    const nextNum = () => {
      skip();
      numRe.lastIndex = pos;
      const m = numRe.exec(text);
      if (!m) throw Error("Invalid EasyEDA path.");
      pos = numRe.lastIndex;
      const v = +m[0];
      if (!Number.isFinite(v)) throw Error("Invalid EasyEDA path.");
      return v;
    };
    const nextFlag = () => {
      skip();
      const ch = text[pos];
      if (ch !== "0" && ch !== "1") throw Error("Invalid EasyEDA path.");
      pos++;
      return ch === "1" ? 1 : 0;
    };
    const hasParam = () => {
      skip();
      if (pos >= len) return false;
      const ch = text[pos];
      return ch === "+" || ch === "-" || ch === "." || (ch >= "0" && ch <= "9");
    };
    while (true) {
      skip();
      if (pos >= len) break;
      const ch = text[pos];
      if (/[MLHVACSQTZmlhvacsqtz]/.test(ch)) { cmd = ch; pos++; }
      else if (!cmd || !hasParam()) throw Error("Invalid EasyEDA path.");
      const rel = cmd === cmd.toLowerCase(), c = cmd.toUpperCase();
      const finPt = p => { if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) throw Error("Invalid EasyEDA path."); return p; };
      const pt = () => { const x = nextNum(), y = nextNum(); return finPt(rel ? [cur[0] + x, cur[1] + y] : [x, y]); };
      if (c === "M") { cur = pt(); start = cur; line = [cur]; out.push(line); cmd = rel ? "l" : "L"; prevC = prevQ = null; }
      else if (c === "L") { cur = pt(); (line ||= (out.push([cur]), out.at(-1))).push(cur); prevC = prevQ = null; }
      else if (c === "H") { const x = nextNum(); cur = finPt([rel ? cur[0] + x : x, cur[1]]); line?.push(cur); prevC = prevQ = null; }
      else if (c === "V") { const y = nextNum(); cur = finPt([cur[0], rel ? cur[1] + y : y]); line?.push(cur); prevC = prevQ = null; }
      // Z closes back to the start, unless the path already ended there.
      else if (c === "Z") { if (line?.length && (line.at(-1)[0] !== start[0] || line.at(-1)[1] !== start[1])) line.push(start); cur = start; line = null; cmd = ""; prevC = prevQ = null; }
      else if (c === "A") {
        const rx = nextNum(), ry = nextNum(), rot = nextNum(), large = nextFlag(), sweep = nextFlag(), end = pt();
        line?.push(...svgArc(cur, end, rx, ry, rot, large, sweep, tol).slice(1));
        cur = end; prevC = prevQ = null;
      } else if (c === "C" || c === "S") {
        const c1 = c === "C" ? pt() : (prevCmd === "C" || prevCmd === "S") && prevC ? finPt([2 * cur[0] - prevC[0], 2 * cur[1] - prevC[1]]) : cur;
        const c2 = pt(), end = pt(), a = cur;
        for (let k = 1; k <= 12; k++) {
          const t = k / 12, u = 1 - t;
          line?.push(finPt([0, 1].map(j => u * u * u * a[j] + 3 * u * u * t * c1[j] + 3 * u * t * t * c2[j] + t * t * t * end[j])));
        }
        prevC = c2; prevQ = null; cur = end;
      } else if (c === "Q" || c === "T") {
        const q1 = c === "Q" ? pt() : (prevCmd === "Q" || prevCmd === "T") && prevQ ? finPt([2 * cur[0] - prevQ[0], 2 * cur[1] - prevQ[1]]) : cur;
        const end = pt(), a = cur;
        for (let k = 1; k <= 12; k++) {
          const t = k / 12, u = 1 - t;
          line?.push(finPt([0, 1].map(j => u * u * a[j] + 2 * u * t * q1[j] + t * t * end[j])));
        }
        prevQ = q1; prevC = null; cur = end;
      }
      prevCmd = c;
    }
    const lines = out.filter(l => l.length >= 2);
    F().spend(lines.reduce((n, l) => n + l.length, 0));
    return lines;
  }
  // SVG elliptical arc, endpoint form -> points (W3C SVG implementation notes).
  function svgArc(a, b, rx, ry, rot, large, sweep, tol) {
    rx = Math.abs(rx); ry = Math.abs(ry);
    if (!rx || !ry || (a[0] === b[0] && a[1] === b[1])) return [a, b];
    const phi = rot * Math.PI / 180, cs = Math.cos(phi), sn = Math.sin(phi);
    const dx = (a[0] - b[0]) / 2, dy = (a[1] - b[1]) / 2, x1 = cs * dx + sn * dy, y1 = -sn * dx + cs * dy;
    const lam = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry);
    if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
    const sign = (+large === +sweep) ? -1 : 1, nume = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
    const k = sign * Math.sqrt(Math.max(0, nume / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
    const cxp = k * rx * y1 / ry, cyp = -k * ry * x1 / rx;
    const cx = cs * cxp - sn * cyp + (a[0] + b[0]) / 2, cy = sn * cxp + cs * cyp + (a[1] + b[1]) / 2;
    const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const t1 = ang(1, 0, (x1 - cxp) / rx, (y1 - cyp) / ry);
    let dt = ang((x1 - cxp) / rx, (y1 - cyp) / ry, (-x1 - cxp) / rx, (-y1 - cyp) / ry);
    if (!+sweep && dt > 0) dt -= 2 * Math.PI; else if (+sweep && dt < 0) dt += 2 * Math.PI;
    if (![cx, cy, t1, dt].every(Number.isFinite)) return [a, b];
    const degrees = 180 / Math.PI, center = [cx * U, cy * U];
    const edge = rx === ry ? {kind: "arc", center, radius: rx * U, start: -(t1 + phi) * degrees, sweep: -dt * degrees}
      : {kind: "ellipseArc", center, cosineAxis: [rx * cs * U, rx * sn * U], sineAxis: [-ry * sn * U, ry * cs * U],
        start: t1 * degrees, sweep: dt * degrees};
    const points = WaffleGeometryCurves.project([edge], tol * U, {minSegments: 2, maxSegments: 360,
      maxStep: tol < Math.max(rx, ry) ? 360 : .5 * degrees}).map(([x, y]) => [x / U, y / U]);
    points[0] = a; points[points.length - 1] = b;
    return points;
  }

  // Only the report path retains these records. A library row can supply many
  // placements, but accounts for one source object at its original location.
  const objectKinds = new Set("W B J N O BE F T LIB PL PG R E A PT I P TRACK ARC CIRCLE RECT TEXT VIA HOLE PAD COPPERAREA SOLIDREGION SVGNODE DIMENSION PROTRACTOR HEAD LAYER LAYER_PHYS LINE POLY FILL POUR FPC_FILL REGION RULE COMPONENT ATTR PADNET PAD_NET WIRE BUS PIN PART STRING".split(" "));
  const metadataKinds = new Set(["invalid shape", "invalid record", "header field", "layer settings", "design rule", "document field", "project field", "project symbols", "project footprints", "project devices", "archive member"]);
  function sourceEvidence(file, sink) {
    const records = [];
    /** @this {{object: string}} */
    function produced(doc, first) {
      if (!sink.produced) return;
      const source = {file, object: this.object};
      for (let i = first; i < doc.items.length; i++) sink.produced(doc.kind, source, doc.items[i]);
    }
    return {
      row(kind, object) {
        kind = typeof kind === "string" && kind ? kind.slice(0, 96) : "invalid record";
        if (!objectKinds.has(kind) && !metadataKinds.has(kind)) {
          sink.add("Other EasyEDA record", "dropped", {file, object}, "Unsupported EasyEDA record " + kind + ".");
          return null;
        }
        const row = {kind, object, produced};
        records.push(row);
        return row;
      },
      finish() {
        for (const r of records) {
          const source = {file, object: r.object};
          const status = r.approximation ? "approximated" : r.represented ? "kept" : "dropped";
          const reason = r.approximation || (r.represented ? undefined : r.omission || "No native representation was produced for this EasyEDA record.");
          if (r.target && sink.track) sink.track(r.kind, status, source, r.target, reason);
          else sink.add(r.kind, status, source, reason);
        }
      }
    };
  }
  function used(record, target, reason) {
    if (!record) return;
    record.represented = true;
    if (target && !record.target) record.target = target;
    if (reason) record.approximation = reason;
  }
  function standardShapes(data, notes, evidence, scope, convert) {
    const shapes = Array.isArray(data.shape) ? data.shape : [];
    for (let i = 0; i < shapes.length; i++) F().guard(notes, () => {
      const raw = shapes[i];
      if (typeof raw !== "string") { evidence?.row("invalid shape", scope + ".shape[" + i + "]"); return; }
      const [head, ...subs] = raw.split("#@$"), fields = head.split("~");
      const record = evidence?.row(fields[0], scope + ".shape[" + i + "]");
      convert(raw, fields, subs, record, i);
    });
  }
  const sheetApprox = kind => ["A", "PT", "E"].includes(kind) ? "Curved artwork converted to a sampled path." :
    ["PL", "PG", "R"].includes(kind) ? "Geometry retained with native graphic styling." : kind === "F" ? "Flag redrawn as a native port." : undefined;
  // Runs after the record's object is added, so it reads leniently and never throws.
  function boardApprox(f, inFootprint, slotFallback, target) {
    const t = f[0];
    if (t === "ARC" && !target?.arc || t === "CIRCLE" && !inFootprint) return "Curved graphic sampled into line segments.";
    if (t === "COPPERAREA") return "Imported the first pour boundary without its pen width; native copper fill is regenerated.";
    if (t === "TEXT" && !["", "0", "1"].includes(f[14] || "")) return "The typeface is not kept: the text is drawn in the stroke font.";
    if (t === "SOLIDREGION" && f[4] === "cutout") return "Cutout represented by a keepout outline.";
    if (t === "PAD") {
      if (slotFallback) return "Slotted drill length retained; slot axis follows the pad.";
      if (!stdLayer(f[6])) return "Unknown pad layer replaced by the native top layer.";
      if (soft(f[9]) > 0 && f[19] && !/^\s*$/.test(f[19])) { const c = String(f[19]).split(/[\s,]+/).map(Number); if (Math.hypot(c[0] - soft(f[2]), c[1] - soft(f[3])) > .01) return "The place of the hole off the pad's centre is not kept."; }
      if (!Object.hasOwn(PAD_SHAPE, f[1]) && f[1] !== "POLYGON" || f[1] === "ELLIPSE" && soft(f[4]) !== soft(f[5])) return "Pad mapped to a native basic shape.";
    }
    return undefined;
  }
  function outlineSource(records, edges, first, record, reason) {
    if (!record || !records) return;
    if (reason) record.edgeApproximation = reason;
    for (let i = first; i < edges.length; i++) records[i] = record;
  }
  function finishOutline(doc, edges, records, notes) {
    const observe = records && ((index, status, reason) => {
      const record = records[index];
      if (status === "dropped") {
        record.edgeDropped = true;
        record.omission = reason;
        if (record.represented) used(record, null, "Only part of the outline record was retained.");
      } else used(record, null, record.edgeDropped ? "Only part of the outline record was retained." : reason || record.edgeApproximation);
    });
    for (const warning of G().setOutline(doc, edges, observe)) notes.add(warning);
  }

  // ------------------------------------------------------------ Standard: schematic
  // EasyEDA pin types: 0 Undefined, 1 Input, 2 Output, 3 I/O, 4 Power. Undefined (and a missing or
  // unknown type) maps to Waffle passive (4), so only a real Power pin becomes Waffle power (7).
  const ELECTRIC = {0: 4, 1: 0, 2: 2, 3: 1, 4: 7};
  // Adds a pin to a symbol with the line it draws, from the connection point to `inner` at the body, and the
  // name and number the sheet shows for it (def.schDrawing.pins, placed by sch-appearance.js pinText).
  // turn: the way a pin with no line points, away from the body.
  function addPin({pins, shapes, text}, pin, inner, turn, name, number) {
    const d = [pin.x - inner[0], pin.y - inner[1]], length = Math.hypot(...d), dir = length ? d.map(v => v / length) : turn;
    const side = Object.keys(A.PIN_DIR).find(k => A.same(A.PIN_DIR[k], dir));
    if (side) Object.assign(pin, {length: r4(length), orientation: side});
    if (pin.name && !name) pin.hideName = true;
    if (pin.number && !number) pin.hideNumber = true;
    pins.push(pin);
    if (length) shapes.push(...(side ? A.pinArt(pin, A.PIN_DIR[side], pin.length) : [{kind: "path", style: "body", points: [[pin.x, pin.y], inner], closed: false, fill: false, width: 0}]));
    if (pin.hidden || !(name && pin.name) && !(number && pin.number)) return;
    text.push({start: inner, end: [pin.x, pin.y], direction: Math.abs(dir[0]) >= Math.abs(dir[1]) ? [Math.sign(dir[0]) || 1, 0] : [0, Math.sign(dir[1])],
      name: name ? pin.name : "", number: number ? pin.number : ""});
  }
  const drawing = text => text.length ? {schDrawing: {pins: text}} : {};
  const points = v => r4((soft(String(v ?? "").replace("pt", ""), 7) || 7) * .35);
  const BASELINE = {middle: "middle", central: "middle", hanging: "top", "text-before-edge": "top", "text-top": "top"};
  const stdFont = (f, turn) => textPaint({family: f[6], size: points(f[7]), align: f[14], baseline: BASELINE[String(f[10] || "").toLowerCase()], bold: /^(bold|bolder|[6-9]00)$/i.test(f[8] || ""), italic: /^(italic|oblique)$/i.test(f[9] || "")}, turn);
  // Where a shape says "locked" ("1").
  const SHEET_LOCK = {W: 7, B: 7, PL: 7, PG: 7, PT: 7, A: 8, R: 12, E: 10, J: 6, O: 6, BE: 7, N: 12, T: 16, F: 6, LIB: 9};
  function stdSheet(name, data, title, notes, defs, evidence, scope) {
    const doc = A.sheet("schematic", title);
    doc.sourceName = name; doc.sourceEncoding = "easyeda-standard"; doc.grid = 2.54;
    const mm = p => [r4(p[0] * U), r4(p[1] * U)], records = [], minor = minorNum(notes);
    standardShapes(data, notes, evidence, scope, (raw, f, subs, record, index) => {
      const t = f[0], first = doc.items.length;
      if (t === "W" || t === "B") { const p = pairs(f[1]).map(mm); if (dashed(f[4])) notes.add(DASHED); if (p.length >= 2) doc.items.push({id: A.id(), kind: t === "W" ? "wire" : "bus", points: p, ...(f[3] ? {width: r4(minor(f[3], 1) * U)} : {})}); }
      else if (t === "J") { const p = mm([num(f[1]), num(f[2])]); doc.items.push({id: A.id(), kind: "junction", x: p[0], y: p[1]}); }
      else if (t === "N") { const p = mm([num(f[1]), num(f[2])]); if (f[5]) doc.items.push({id: A.id(), kind: "netlabel", x: p[0], y: p[1], text: f[5], angle: r4(norm(minor(f[3]))), ...(f[11] ? {size: points(f[11])} : {}), ...painted(textPaint({family: f[10], size: points(f[11]), align: f[7]}))}); }
      else if (t === "O") { const p = mm([num(f[1]), num(f[2])]); doc.items.push({id: A.id(), kind: "noerc", x: p[0], y: p[1]}); }
      else if (t === "BE") {
        const a = mm([num(f[2]), num(f[3])]), b = mm([num(f[4]), num(f[5])]), d = [b[0] - a[0], b[1] - a[1]], size = Math.hypot(...d) / Math.SQRT2;
        if (size > 0) doc.items.push({id: A.id(), kind: "busentry", x: a[0], y: a[1], size: r4(size), angle: r4(Math.atan2(d[1], d[0]) * 180 / Math.PI + 45)});
      } else if (t === "F") flag(raw, doc, mm, notes);
      else if (t === "T") { const p = mm([num(f[2]), num(f[3])]); if (f[12] && f[13] !== "0") doc.items.push({id: A.id(), kind: "label", x: p[0], y: p[1], text: f[12], angle: r4(norm(minor(f[4]))), size: points(f[7]), ...painted(stdFont(f))}); }
      else if (t === "LIB") records.push(stdSymbol(f, subs, mm, name, evidence, record, notes));
      else if (["PL", "PG", "R", "E", "A", "PT"].includes(t)) for (const p of stdGraphic(f, notes)) doc.items.push({id: A.id(), kind: "graphic", points: p.points.map(mm), width: p.width, ...(p.closed ? {closed: true} : {}), ...(p.fill ? {fill: true} : {})});
      else if (t === "I") notes.add("Images omitted");
      else notes.add("Schematic " + t + " objects omitted");
      if (f[SHEET_LOCK[t]] === "1") for (let i = first; i < doc.items.length; i++) doc.items[i].locked = true;
      if (doc.items.length === first + 1) doc.items[first].sourceRecord = "easyeda/shape/" + index;
      if (record && doc.items[first]) { used(record, doc.items[first], sheetApprox(t)); record.produced(doc, first); }
    });
    const offBoard = records.filter(r => r.offBoard).map(r => r.ref);
    if (offBoard.length) notes.add(OFF_BOARD + offBoard.join(", "));
    stdFinish(records, doc, defs);
    doc.notes = [];
    return doc;
  }
  // Graphics shared by sheets and symbols, in source units.
  const PEN = {PL: 3, PG: 3, PT: 3, A: 4, R: 8, E: 6}, drawn = (f, notes) => {
    const at = PEN[f[0]], fill = f[at + 2];
    if (dashed(f[at + 1])) notes.add(DASHED);
    return {width: r4((f[at] ? minorNum(notes)(f[at], 1) : 1) * U), fill: f[0] !== "PL" && f[0] !== "A" && !!fill && fill !== "none"};
  };
  // The outline of a rectangle; an elliptic corner of radii rx and ry.
  function rectPath(x, y, w, h, rx, ry) {
    rx = Math.min(Math.abs(rx || ry || 0), w / 2); ry = Math.min(Math.abs(ry || rx || 0), h / 2);
    if (!(rx > 0 && ry > 0)) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]];
    const to = (dx, dy) => " a " + [rx, ry, 0, 0, 1, dx, dy].join(" ");
    return svgPath("M " + (x + rx) + " " + y + " H " + (x + w - rx) + to(rx, ry) + " V " + (y + h - ry) + to(-rx, ry) + " H " + (x + rx) + to(-rx, -ry) + " V " + (y + ry) + to(rx, -ry) + " Z")[0];
  }
  const stdGraphic = (f, notes) => stdOutline(f, notes).map(g => ({...drawn(f, notes), ...g}));
  function stdOutline(f, notes) {
    const t = f[0];
    if (t === "PL" || t === "PG") {
      const p = pairs(f[1]); if (p.length < 2) return [];
      // A polygon closes back to its first point, unless its list already does.
      const open = p.at(-1)[0] !== p[0][0] || p.at(-1)[1] !== p[0][1];
      return [{points: t === "PG" && open ? [...p, p[0]] : p, closed: t === "PG"}];
    }
    if (t === "R") {
      const x = num(f[1]), y = num(f[2]), w = num(f[5]), h = num(f[6]);
      return w > 0 && h > 0 ? [{points: rectPath(x, y, w, h, minorNum(notes)(f[3]), minorNum(notes)(f[4])), closed: true}] : [];
    }
    if (t === "E") {
      const c = [num(f[1]), num(f[2])], rx = num(f[3]), ry = num(f[4]) || rx;
      return rx > 0 ? [{points: Array.from({length: 49}, (_, i) => [c[0] + rx * Math.cos(i * Math.PI / 24), c[1] + ry * Math.sin(i * Math.PI / 24)]), closed: true, circle: rx === ry ? {c, r: rx} : null}] : [];
    }
    if (t === "A" || t === "PT") return svgPath(f[1]).map(points => ({points, closed: t === "PT" && A.same(points[0], points.at(-1))}));
    return [];
  }
  function flag(raw, doc, mm, notes) {
    const seg = raw.split("^^"), f = seg[0].split("~"), dot = (seg[1] || "").split("~"), label = (seg[2] || "").split("~");
    const at = mm(dot.length >= 2 && dot[0] !== "" ? [num(dot[0]), num(dot[1])] : [num(f[2]), num(f[3])]);
    const kind = f[1] || "", text = label[0] || "", turn = minorNum(notes)(f[4]);
    if (!text) return;
    const hidden = label[6] === "0";
    if (/netport/i.test(kind)) { if (hidden) notes.add("Hidden names of net ports are shown"); doc.items.push({id: A.id(), kind: "offsheet", x: at[0], y: at[1], text, angle: r4(norm(turn))}); return; }
    const style = /gnd|ground/i.test(kind) ? (/protect|analog|earth/i.test(kind) ? "earth" : "gnd") : "bar", base = style === "bar" ? 1 : 3;
    doc.items.push({id: A.id(), kind: "power", x: at[0], y: at[1], text, style, direction: ((base - Math.round(turn / 90)) % 4 + 4) % 4, ...(hidden ? {showName: false} : {})});
  }
  function stdSymbol(f, subs, mm, source, evidence, record, notes) {
    // Children are in sheet coordinates, so a malformed rotation still leaves every pin in place.
    const minor = minorNum(notes), origin = [num(f[1]), num(f[2])], angle = r4(norm(minor(f[4]))), p = para(f[3]);
    const local = q => A.rotate([(q[0] - origin[0]) * U, (q[1] - origin[1]) * U], -angle).map(r4);
    const shapes = [], pins = [], text = [];
    let ref = "", value = "", refAt = null, valueAt = null, showRef, showValue;
    const paint = {};
    for (let i = 0; i < subs.length; i++) F().guard(notes, () => {
      const s = subs[i], g = s.split("~"), t = g[0], firstShape = shapes.length, firstPin = pins.length;
      const child = evidence?.row(t, record.object + "#@$" + (i + 1));
      if (t === "P") {
        const seg = s.split("^^"), h = seg[0].split("~"), name = (seg[3] || "").split("~"), numb = (seg[4] || "").split("~");
        // The pin dot ("^^x~y", second segment) is the connection point. The header x~y usually
        // equals it, but some files keep a stale header (both pins of a resistor at one point).
        const dot = (seg[1] || "").split("~"), useDot = Number.isFinite(parseFloat(dot[0])) && Number.isFinite(parseFloat(dot[1]));
        const at = local(useDot ? [num(dot[0]), num(dot[1])] : [num(h[4]), num(h[5])]);
        // The connection point is required; the pin graphic is minor.
        const graphic = minorPart(notes, () => svgPath((seg[2] || "").split("~")[0]), []).map(line => line.map(local));
        // The pin line runs from the connection point to the body. A pin without one (Waffle writes "M x y h 0")
        // points where its rotation says.
        const lead = graphic.find(line => line.length === 2 && A.same(line[0], at) && !A.same(line[1], at)), turn = lead ? 0 : minor(h[6]) * Math.PI / 180;
        addPin({pins, shapes, text}, {x: at[0], y: at[1], number: numb[4] || h[3] || "", name: name[4] || "", hidden: h[1] === "0", electrical: pick(ELECTRIC, h[2], 4),
          ...((seg[5] || "").split("~")[0] === "1" && {inverted: true}), ...((seg[6] || "").split("~")[0] === "1" && {clock: true})},
          lead?.[1] || at, A.rotate([Math.cos(turn), -Math.sin(turn)], -angle), name[0] === "1", numb[0] === "1");
        // A pin line of no length ("M x y h 0", as Waffle writes a pin drawn by the symbol's body) draws nothing.
        for (const line of graphic) if (line !== lead && line.some(q => q[0] !== line[0][0] || q[1] !== line[0][1]))
          shapes.push({kind: "path", style: "body", points: line, closed: false, fill: false, width: 0});
      } else if (t === "T") {
        const q = local([num(g[2]), num(g[3])]), turn = r4(norm(minor(g[4]) - angle));
        // Plain part text is upright at Waffle's own size.
        if ((g[1] === "P" || g[1] === "N") && (g[7] || minor(g[4]) || stdFont(g))) paint[g[1] === "P" ? "ref" : "value"] = {...stdFont(g, 1), angle: turn};
        if (g[1] === "P") { ref = g[12] || ""; refAt = q; showRef=g[13]!=="0"; }
        else if (g[1] === "N") { value = g[12] || ""; valueAt = q; showValue=g[13]!=="0"; }
        else if (g[12] && g[13] !== "0") shapes.push({kind: "text", x: q[0], y: q[1], text: g[12], size: g[7] ? points(g[7]) : 1.27, style: "body", ...(turn && {angle: turn}), ...painted(stdFont(g) && {...stdFont(g), angle: turn})});
      } else for (const gr of stdGraphic(g, notes)) {
        if (gr.circle) { const c = local(gr.circle.c); shapes.push({kind: "circle", style: "body", x: c[0], y: c[1], r: r4(gr.circle.r * U), width: gr.width, ...(gr.fill && {fill: true})}); }
        else shapes.push({kind: "path", style: "body", points: gr.points.map(local), closed: !!gr.closed, fill: !!gr.fill, width: gr.width});
      }
      if (child) {
        const target = pins[firstPin] || shapes[firstShape];
        if (target) used(child, target, t === "E" && target.kind === "circle" ? undefined : sheetApprox(t));
        else if (t === "T" && (g[1] === "P" || g[1] === "N")) used(child);
      }
    });
    if (!valueAt) value=p.value ?? p.Value ?? p.name ?? "";
    // Every c_para attribute the symbol carries is a part parameter, apart from the ones this
    // importer reads as the designator prefix, value, footprint and symbol name, and the library
    // author (Contributor), which describes the symbol rather than the part.
    return {p, ref, value, refAt, valueAt, showRef, showValue, paint, shapes, pins, text, at: mm(origin), angle, params: stdParameters(p), source, record,
      locked: f[SHEET_LOCK.LIB] === "1", offBoard: f[11] === "no", offBOM: f[12] === "no"};
  }
  function stdParameters(p) {
    const params = {};
    for (const [k, v] of Object.entries(p)) if (k && v && !STANDARD_FIELDS.has(k)) params[k] = v;
    return params;
  }
  // Placed symbols -> definitions. Sub-parts of one package ("U1.1", "U1.2", from a
  // prefix such as "U?.1") become the gates of one definition.
  function stdFinish(records, doc, defs) {
    const groups = new Map();
    for (const r of records) {
      const m = /^(.+)\.(\d+)$/.exec(r.ref), multi = m && /\.\d+$/.test(String(r.p.pre || ""));
      r.base = multi ? m[1] : r.ref; r.unit = multi ? +m[2] : 0;
      if (multi) { const k = r.base + "\u001f" + (r.p.package || ""); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    }
    const gated = new Map();
    for (const list of groups.values()) {
      const parts = Math.max(...list.map(r => r.unit));
      if (parts < 1 || parts > 64) continue;
      const symbol = {shapes: [], pins: [], ...(parts > 1 ? {parts} : {})}, seen = new Set(), text = [];
      for (const r of list.sort((a, b) => a.unit - b.unit)) {
        if (seen.has(r.unit)) continue;
        seen.add(r.unit);
        for (const sh of r.shapes) symbol.shapes.push(Object.assign(sh, {part: r.unit}));
        for (const pin of r.pins) symbol.pins.push(Object.assign(pin, {part: r.unit}));
        for (const t of r.text) text.push(Object.assign(t, {part: r.unit}));
      }
      const r0 = list[0], def = defs.add({id: A.id(), name: r0.p.spiceSymbolName || r0.p.name || r0.p.package || "Symbol", category: "EasyEDA symbols",
        prefix: String(r0.p.pre || r0.base).replace(/[?\d.]+$/, "") || "U", value: r0.value, symbol, ...drawing(text), footprintName: r0.p.package || "", parameters: {}, sourceName: r0.source});
      for (const r of list) gated.set(r, def);
    }
    for (const r of records) {
      let def = gated.get(r), ref = r.ref;
      if (def) ref = r.base;
      else {
        const prefix = String(r.p.pre || r.ref || "U").replace(/[?\d]+$/, "") || "U";
        def = defs.add({id: A.id(), name: r.p.spiceSymbolName || r.p.name || r.p.package || "Symbol", category: "EasyEDA symbols", prefix, value: r.value,
          symbol: {shapes: r.shapes, pins: r.pins}, ...drawing(r.text), footprintName: r.p.package || "", parameters: {}, sourceName: r.source});
        ref ||= prefix + "?";
      }
      const item = {id: A.id(), kind: "part", def: def.id, ref, value: r.value, link: "easyeda-" + (ref || A.id()), pinNets: {}, x: r.at[0], y: r.at[1], angle: r.angle};
      if (gated.has(r)) item.unit = r.unit;
      if (r.showRef===false)item.showRef=false;
      if (r.showValue===false)item.showValue=false;
      if (r.refAt) item.refAt = r.refAt;
      if (r.valueAt) item.valueAt = r.valueAt;
      if (Object.keys(r.params).length) item.parameters = r.params;
      if (Object.keys(r.paint).length) item.schPaint = r.paint;
      if (r.offBOM) item.excludeFromBOM = true;
      if (r.locked) item.locked = true;
      used(r.record, item);
      doc.items.push(item);
      r.record?.produced(doc, doc.items.length - 1);
    }
  }

  // ------------------------------------------------------------ Standard: PCB
  const STD_LAYERS = {1: "Top", 2: "Bottom", 3: "Silk", 4: "Bottom silk", 5: "Top paste", 6: "Bottom paste", 7: "Top mask", 8: "Bottom mask",
    11: "Multi", 12: "Mechanical", 13: "Mechanical 13", 14: "Mechanical 14", 15: "Mechanical 16"};
  const stdLayer = id => { const n = +id; return n >= 21 && n <= 52 ? "Inner " + (n - 20) : pick(STD_LAYERS, n, null); };
  const isCopper = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || "");
  const PAD_SHAPE = {ELLIPSE: "round", RECT: "rect", OVAL: "oval", POLYGON: "rect"};
  function standardDimensions(rule) {
    // Keep the same rounding as the board objects so a via at the minimum passes DRC.
    return {clearance:r4(soft(rule.clearance,NaN)*U),trackWidth:r4(soft(rule.trackWidth,NaN)*U),viaDrill:r4(soft(rule.viaHoleD,NaN)*U),viaDiameter:r4(soft(rule.viaHoleDiameter,NaN)*U)};
  }
  // A board's design rules. What the file does not give is Waffle's stock rule book, and says so (origin).
  function boardRules(doc, given, evidence) {
    const {viaDiameter, holeClearance} = given, R = globalThis.WaffleRules;
    F().setClassRules(doc, given, {}, evidence);
    if (!R || !(viaDiameter > 0 || holeClearance > 0)) return;
    doc.rules = R.migrate(doc.rules);
    for (const rule of doc.rules.list) {
      rule.origin = {kind: "default", key: rule.id};
      if (rule.type === "viaStyle" && viaDiameter > 0) rule.diameterMin = viaDiameter;
      if (rule.type === "clearance" && holeClearance > 0) for (const k of R.clearanceKinds) if (k.key !== "hole") (rule.objects = {...rule.objects})[R.clearanceKey(k.key, "hole")] = Math.max(r6(holeClearance), rule.gap || 0);
    }
  }
  const FILLS = "Copper areas with a grid fill or none import as solid pours";
  // The stack of `inner` inner layers. given: copper layer -> {name, plane} of the file; a name that only says which
  // layer it is gives way to Waffle's own.
  const PLAIN_NAME = /^((top|bottom) ?(layer)?|(inner|mid-layer)[ _]?\d+)$/i;
  function namedStack(inner, given) {
    const layers = ["Top", ...Array.from({length: inner}, (_, i) => "Inner " + (i + 1)), "Bottom"].map(l => given.get(l) || {});
    return WaffleStackup.build(layers.map(l => l.plane ? "Plane" : "Signal"), layers.map(l => PLAIN_NAME.test(l.name || "") ? "" : l.name));
  }
  const ASSUMED = "The file gives no thickness for the board's layers, so the standard layer stack is assumed. Set it in the Layer stack manager";
  const INCOMPLETE = "The thicknesses in the file do not cover every copper layer and what is between them, so the standard layer stack is assumed. Set it in the Layer stack manager";
  function arcItemPoints(arc) {
    const fa = A.fileArc(arc), sweep = A.arcSweep(fa);
    const n = Math.max(2, G().arcPoints([fa.c[0], -fa.c[1]], fa.r, fa.start, sweep, .005).length - 1);
    return {arc: fa, points: A.arcProjection(fa, Math.min(6, Math.abs(sweep) / n + 1e-9))};
  }
  function stdShape(f, sink, frame, info, {ox, oy, mm, edges, notes, minor}) {
    const t = f[0];
    const pathEdges = d => { for (const line of svgPath(d)) edges.push({kind: "path", points: line.map(mm)}); };
    if (t === "TRACK") {
      const l = stdLayer(f[2]), p = pairs(f[4]).map(mm);
      if (+f[2] === 10) { edges.push({kind: "path", points: p}); return; }
      if (p.length < 2 || !l) { if (!l) notes.add("Tracks on unsupported layers omitted"); return; }
      // Only copper carries a net: silk and mechanical lines may name EasyEDA's "$BOARDOUTLINENET".
      sink({kind: isCopper(l) && !frame ? "track" : isCopper(l) ? "path" : "graphic", points: p, layer: l, width: r4(minor(f[1]) * U), ...(isCopper(l) ? {net: f[3] || ""} : {})});
    } else if (t === "ARC") {
      const l = stdLayer(f[2]);
      if (+f[2] === 10) { pathEdges(f[4]); return; }
      if (!l) return;
      const width = r4(minor(f[1]) * U);
      for (const line of svgPath(f[4])) {
        const rawPts = line.map(p => [(p[0] - ox) * U, (p[1] - oy) * U]);
        const fit = isCopper(l) && !frame && rawPts.length > 2 ? G().arcFrom3(rawPts[0], rawPts[rawPts.length >> 1], rawPts.at(-1)) : null;
        const isCirc = fit && rawPts.every(p => Math.abs(Math.hypot(p[0] - fit.c[0], p[1] - fit.c[1]) - fit.r) <= 1e-3);
        const geom = isCirc ? arcItemPoints(fit) : {points: line.map(mm)};
        sink({kind: isCopper(l) && !frame ? "track" : isCopper(l) ? "path" : "graphic", ...geom, layer: l, width, net: f[3] || ""});
      }
    } else if (t === "CIRCLE") {
      const c = mm([num(f[1]), num(f[2])]), r = num(f[3]) * U, l = stdLayer(f[5]);
      if (+f[5] === 10) { edges.push({kind: "circle", c, r}); return; }
      if (l && r > 0) sink({kind: "circle", c, r, layer: l, width: r4(minor(f[4]) * U), ...(isCopper(l) && !frame && f[8] ? {net: f[8]} : {})});
    } else if (t === "RECT") {
      const x = num(f[1]), y = num(f[2]), w = num(f[3]), h = num(f[4]), l = stdLayer(f[5]);
      const p = [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]].map(mm);
      if (+f[5] === 10) { edges.push({kind: "path", points: p}); return; }
      // A stroke with the fill "none" is an outline; any other rectangle is solid.
      const width = r4(minor(f[8]) * U);
      if (l) sink({kind: "graphic", points: p, layer: l, width, closed: true, fill: !(width > 0 && f[9] === "none"), ...(isCopper(l) && !frame && f[11] ? {net: f[11]} : {})});
    } else if (t === "TEXT") {
      const l = stdLayer(f[7]), q = mm([num(f[2]), num(f[3])]);
      // A hidden designator or value ("none" display) still names its footprint.
      const hidden = f[12] === "none";
      if (l && (f[10] || f[1]==="N" || f[1]==="P") && (!hidden || f[1] === "P" || f[1] === "N")) sink({kind: "label", x: q[0], y: q[1], text: f[10], angle: r4(norm(minor(f[5]))), size: r4(minor(f[9]) * U) || .5, layer: l, role: f[1],
        ...(minor(f[4]) > 0 ? {width: r4(minor(f[4]) * U)} : {}), ...(/^Bottom/.test(l) ? f[6] === "0" && {mirrored: false} : on(f[6]) && {mirrored: true}), ...(hidden ? {hidden: true} : {})});
    } else if (t === "VIA") {
      const q = mm([num(f[1]), num(f[2])]), d = num(f[3]) * U, drill = minor(f[5]) * 2 * U;
      if (d > 0) sink({kind: "via", x: q[0], y: q[1], diameter: r4(d), drill: r4(drill || d / 2), layer: "Multi", net: f[4] || ""});
    } else if (t === "HOLE") {
      const q = mm([num(f[1]), num(f[2])]), d = r4(num(f[3]) * 2 * U);
      if (d > 0) sink({kind: "pad", number: "", x: q[0], y: q[1], w: d, h: d, drill: d, rotation: 0, shape: "round", layer: "Multi", plated: false, holeOnly: true, tent: {top: true, bottom: true}});
    } else if (t === "PAD") {
      // Only multi-layer pads (layer 11) are drilled: surface pads sometimes keep a stray hole radius.
      // Position, size and a polygon outline are required; the other fields are minor.
      const rawX = num(f[2]), rawY = num(f[3]), q = mm([rawX, rawY]), l = stdLayer(f[6]), drill = l === "Multi" ? r4(minor(f[9]) * 2 * U) : 0;
      let w = num(f[4]) * U, h = num(f[5]) * U;
      const shapeName = String(f[1]).toUpperCase(), turn = minor(f[11]), slot = minor(f[13]);
      let poly = null;
      if (shapeName === "POLYGON") {
        // Polygon pads keep their outline relative to the pad and unrotated (at r6 to avoid round-trip drift).
        const pts = pairs(f[10]).map(v => A.rotate([(v[0] - rawX) * U, (v[1] - rawY) * U], -turn).map(r6));
        if (pts.length >= 3) {
          const m = pts.reduce((e, v) => [Math.max(e[0], Math.abs(v[0])), Math.max(e[1], Math.abs(v[1]))], [0, 0]);
          poly = pts; w = 2 * m[0]; h = 2 * m[1];
        }
      }
      if (!(w > 0 && h > 0)) return;
      // Pad and component rotations turn the other way from Waffle's angles: the outline points of
      // 45° oval pads in real boards lie along -rotation. Polygon pads keep their exact outline.
      const pad = {kind: "pad", number: String(f[8] || ""), x: q[0], y: q[1], w: r4(w), h: r4(h), drill: drill > 0 ? drill : 0, rotation: poly ? turn : -turn,
        shape: shapeName === "ELLIPSE" && Math.abs(w - h) > 1e-6 ? "round" : pick(PAD_SHAPE, shapeName, "rect"), layer: l === "Multi" || drill > 0 ? "Multi" : l || "Top", net: f[7] || ""};
      if (f[15] === "N") pad.plated = false;
      if(Number.isFinite(parseFloat(f[17])))pad.pasteExpansion=r4(num(f[17])*U);
      if(Number.isFinite(parseFloat(f[18])))pad.maskExpansion=r4(num(f[18])*U);
      if (drill>0 && slot*U>drill) {
        pad.slotLength=r4(slot*U);
        const ends=minorPart(notes, () => pairs(f[14]), []);
        if(ends.length>=2)pad.slotAngle=r4(norm(Math.atan2(ends[1][1]-ends[0][1],ends[1][0]-ends[0][0])*180/Math.PI-pad.rotation));
        else if (info) info.slotFallback = true;
      }
      if (poly) { pad.shape = "custom"; pad.poly = poly; }
      sink(pad);
    } else if (t === "COPPERAREA") {
      const l = stdLayer(f[2]), lines = svgPath(f[4]);
      if (!isCopper(l) || !lines.length) return;
      if (f[6] && f[6] !== "solid") notes.add(FILLS);
      const pts = lines[0].map(mm);
      if (pts.length > 1 && A.same(pts[0], pts.at(-1))) pts.pop();
      if (pts.length < 3) return;
      const item = {kind: "polygon", points: pts, closed: true, layer: l, net: f[3] || "", connectStyle: f[8] === "direct" ? "direct" : "relief",
        viaConnectStyle: "direct", pourOverSameNet: true, removeDeadCopper: f[9] !== "yes", fillMode: "solid", pourIndex: minor(f[13]), ...(f[12] ? {name: f[12]} : {})};
      const clearance = minor(f[5]);
      if (clearance > 0) item.clearance = r4(clearance * U);
      sink(item);
      notes.add("Copper areas import as unpoured polygon pours. Repour them before fabrication");
      } else if (t === "SOLIDREGION") {
      const l = stdLayer(f[1]), type = f[4];
      if (type === "npth" || +f[1] === 10 || +f[1] === 11 && type === "npth") { pathEdges(f[3]); return; }
      if (type === "cutout" && !isCopper(l) && l !== "Multi") return;
      for (const line of svgPath(f[3])) {
        const p = line.map(mm);
        if (type === "cutout") sink({kind: "graphic", points: p, layer: isCopper(l) ? l : "Keepout", width: 0, closed: true, fill: true, ...(isCopper(l) ? {keepout: true} : {})});
      }
      if (type !== "cutout" && l) for (const area of regions(svgPath(f[3]).map(line => line.map(mm)), notes)) sink({kind: "graphic", ...area, layer: l, width: 0, closed: true, fill: true, ...(f[2] ? {net: f[2]} : {})});
    } else if (["SVGNODE", "DIMENSION", "PROTRACTOR"].includes(t)) notes.add(t === "SVGNODE" ? "3D outlines omitted" : "Dimensions omitted");
    else if (t) notes.add("PCB " + t + " objects omitted");
  }
  function usedInnerMax(doc, defList) {
    const byId = new Map(defList.map(d => [d.id, d]));
    let max = 0;
    const note = l => { const m = /^Inner (\d+)$/.exec(l || ""); if (m) max = Math.max(max, +m[1]); };
    for (const i of doc.items) {
      note(i.layer); note(i.fromLayer); note(i.toLayer);
      if (i.kind === "part") {
        const fp = A.placedFootprint(byId, i, doc);
        for (const p of fp?.pads || []) { note(p.layer); note(p.fromLayer); note(p.toLayer); }
        for (const s of fp?.shapes || []) note(s.layer);
      }
    }
    return max;
  }
  const BOARD_LOCK = {TRACK: 6, ARC: 7, CIRCLE: 7, RECT: 7, TEXT: 15, VIA: 7, HOLE: 5, PAD: 16, COPPERAREA: 11, SOLIDREGION: 9, LIB: 10};
  function stdBoard(name, data, notes, defs, evidence, scope) {
    const doc = A.sheet("pcb", F().stem(name));
    doc.sourceName = name; doc.sourceEncoding = "easyeda-standard";
    const ca = String(data.canvas || "").split("~"), ox = soft(ca[16]), oy = soft(ca[17]);
    const mm = p => [r4((p[0] - ox) * U), r4((p[1] - oy) * U)], edges = [], minor = minorNum(notes);
    const outlineRecords = evidence && [], env = {ox, oy, mm, edges, notes, minor};
    const shape = (f, sink, frame, info) => stdShape(f, sink, frame, info, env);
    const parts = new Map();
    standardShapes(data, notes, evidence, scope, (_raw, f, subs, record, index) => {
      if (f[0] !== "LIB") {
        const first = doc.items.length, edgeStart = edges.length, info = {};
        shape(f, o => {
          if (o.kind === "label" && o.hidden) return;
          if (o.kind === "circle") o = {kind: "graphic", points: G().circlePoints(o.c, o.r), layer: o.layer, width: o.width, closed: true, ...(o.net ? {net: o.net} : {})};
          if (o.kind === "pad") { o.angle = r4(norm(o.rotation || 0)); delete o.rotation; }
          doc.items.push({id: A.id(), ...o});
        }, null, info);
        if (f[BOARD_LOCK[f[0]]] === "1" || f[0] === "TEXT" && f[14] === "1") {
          for (let i = first; i < doc.items.length; i++) doc.items[i].locked = true;
          if (edges.length > edgeStart) notes.add(LOCKS);
        }
        if (doc.items.length === first + 1) doc.items[first].sourceRecord = "easyeda/shape/" + index;
        if (record && doc.items[first]) { used(record, doc.items[first], boardApprox(f, false, info.slotFallback, doc.items[first])); record.produced(doc, first); }
        if (record && edges.length > edgeStart) outlineSource(outlineRecords, edges, edgeStart, record, f[0] === "ARC" ? "Curved outline sampled into segments." : undefined);
        return;
      }
      // Children are in board coordinates, so a malformed rotation still leaves every pad in place.
      const p = para(f[3]), origin = mm([num(f[1]), num(f[2])]), angle = r4(norm(-minor(f[4])));
      const frame = {x: origin[0], y: origin[1], angle}, local = q => A.rotate([q[0] - origin[0], q[1] - origin[1]], -angle).map(r4);
      const pads = [], shapes = [];
      const item = {id: A.id(), kind: "part", def: "", ref: "", value: "", x: origin[0], y: origin[1], angle, layer: "Top", link: "", pinNets: {}};
      let bottom = 0, top = 0;
      const label = (o, field) => {
        item[field === "ref" ? "refAt" : "valueAt"] = local([o.x, o.y]);
        (o.hidden ? item.hiddenBoardLabels ||= [] : item.boardLabels ||= []).push({field, at: local([o.x, o.y]), angle: r4(norm(o.angle - angle)), size: o.size, layer: o.layer, mirrored: A.pcbMirror.lettering(o), ...(o.width ? {width: o.width} : {})});
      };
      for (let i = 0; i < subs.length; i++) F().guard(notes, () => {
        const fields = subs[i].split("~"), child = evidence?.row(fields[0], record.object + "#@$" + (i + 1));
        const padStart = pads.length, shapeStart = shapes.length, itemStart = doc.items.length, edgeStart = edges.length, info = {};
        const refAt = item.refAt, valueAt = item.valueAt;
        shape(fields, o => {
          if (o.kind === "pad") {
            const c = local([o.x, o.y]);
            if (o.layer === "Bottom") bottom++; else if (o.layer === "Top") top++;
            const pad = {number: o.number, x: c[0], y: c[1], w: o.w, h: o.h, drill: o.drill, shape: o.shape, angle: r4(norm((o.rotation || 0) - angle)), layer: o.layer, ...(o.poly ? {poly: o.poly} : {}),
              ...(o.slotLength ? {slotLength:o.slotLength,slotAngle:o.slotAngle || 0}:{}),
              ...(o.maskExpansion!=null?{maskExpansion:o.maskExpansion}:{}),...(o.pasteExpansion!=null?{pasteExpansion:o.pasteExpansion}:{}),
              ...(o.plated === false ? {plated: false} : {}), ...(o.holeOnly === true ? {holeOnly: true} : {}), ...(o.tent ? {tent: o.tent} : {})};
            pads.push(pad);
            if (o.number && o.net) F().put(item.pinNets, o.number, o.net);
          } else if (o.kind === "label") {
            if (o.role === "P") { item.ref = o.text; label(o, "ref"); if (o.hidden) item.showRef = false; }
            else if (o.role === "N") { item.value = o.text; label(o, "value"); if (o.hidden) item.showValue = false; }
            else shapes.push({kind: "text", ...xy(local([o.x, o.y])), text: o.text, size: o.size, angle: r4(norm(o.angle - angle)), layer: o.layer, style: "silk", ...(o.width ? {width: o.width} : {}), ...(o.mirrored != null ? {mirrored: o.mirrored} : {})});
            if (o.layer === "Bottom silk" && o.role === "P") bottom++;
          } else if (o.kind === "circle") {
            const c = local(o.c);
            shapes.push({kind: "circle", x: c[0], y: c[1], r: r4(o.r), width: o.width, layer: o.layer, style: o.layer === "Silk" || o.layer === "Bottom silk" ? "silk" : "body"});
          } else if (o.kind === "via") doc.items.push({id: A.id(), ...o});
          else if (o.kind === "polygon") doc.items.push({id: A.id(), ...o});
          else if (o.points) {
            const style = /^Mechanical 1[34]$/.test(o.layer) ? "package" : o.layer === "Silk" || o.layer === "Bottom silk" ? "silk" : "body";
            shapes.push({kind: "path", ...placed(o, local), style, width: o.width || 0, ...(style === "package" ? {} : {layer: o.layer}), closed: !!o.closed, fill: !!o.fill, ...(o.keepout ? {keepout: true} : {})});
          }
        }, frame, info);
        if (child) {
          const target = pads[padStart] || shapes[shapeStart] || doc.items[itemStart] || (refAt !== item.refAt || valueAt !== item.valueAt ? item : null);
          if (target) used(child, target, boardApprox(fields, true, info.slotFallback));
          if (doc.items[itemStart]) child.produced(doc, itemStart);
          if (edges.length > edgeStart) outlineSource(outlineRecords, edges, edgeStart, child, fields[0] === "ARC" ? "Curved outline sampled into segments." : undefined);
        }
      });
      // Copper on one side alone says which side the part is on; through-hole parts only name it.
      if (bottom > top || bottom === top && f[7] === "2") item.layer = "Bottom";
      // EasyEDA shows a part's texts only where it holds them.
      item.boardLabels ||= [];
      if (f[BOARD_LOCK.LIB] === "1") item.locked = true;
      const params = stdParameters(p);
      if (Object.keys(params).length) item.parameters = params;
      item.ref ||= (p.pre || "U?").replace(/\?$/, "") + "?";
      if (!item.valueAt)item.value=p.value || "";
      item.link = "easyeda-" + item.ref;
      const fpName = p.package || "Footprint";
      const def = defs.add({id: A.id(), name: fpName, category: "EasyEDA footprints", prefix: item.ref.match(/^[A-Za-z]+/)?.[0] || "U", value: fpName,
        footprint: {name: fpName, pads, shapes}, sourceName: name, ...(item.layer === "Bottom" && {turnedOver: true})}, JSON.stringify([fpName, item.layer, pads, shapes]));
      item.def = def.id;
      parts.set(item.id, item);
      used(record, item);
      doc.items.push(item);
      record?.produced(doc, doc.items.length - 1);
    });
    finishOutline(doc, edges, outlineRecords, notes);
    const rule = data.DRCRULE?.Default;
    if (rule && typeof rule==="object")boardRules(doc,standardDimensions(rule),evidence);
    const configuredInner = [], given = new Map();
    for (const l of data.layers || []) {
      const parts = String(l).split("~"), n = +parts[0], native = stdLayer(n);
      if (isCopper(native)) given.set(native, {name: parts[1]});
      if (n >= 21 && n <= 52 && parts[5] !== "false") configuredInner.push(n - 20);
    }
    const layerCount = Math.min(30, Math.max(usedInnerMax(doc, defs.list), ...configuredInner, 0));
    if (layerCount || [...given.values()].some(l => l.name && !PLAIN_NAME.test(l.name))) doc.stackup = namedStack(layerCount, given);
    if (doc.items.some(i => i.kind === "polygon" && i.net)) doc.pcbDrawing = {annotations: {}, ...doc.pcbDrawing, sourceFill: "pour"};
    notes.add(ASSUMED);
    for (const n of WaffleFlexTransfer.importNotes(doc, defs.list, "EasyEDA")) notes.add(n);
    return doc;
  }
  const xy = p => ({x: p[0], y: p[1]});

  // ------------------------------------------------------------ Professional
  // A fill style: "SOLID", ["SOLID"], or one of a grid.
  const patterned = v => { const style = Array.isArray(v) ? v[0] : v; return typeof style === "string" && !!style && style !== "SOLID"; };
  const STRUCK = "Struck-out text is drawn without the line";
  const GROUPS = "Groups of objects are not kept", SHOWN = "Attributes shown on the board beside a part, other than its designator and value, are not drawn",
    KEY_SHOWN = "The word Designator shown beside a part's designator is not drawn";
  // Attributes the importer reads as the part's name, value, symbol and footprint.
  const PART_FIELDS = new Set(["Device", "Symbol", "Designator", "Value", "Name", "Footprint", "Footprint Name", "designator", "footprint"]);
  // A part's parameters: its device's name, description and attributes and, over them, its own.
  function attributesOf(item, at, device, attrRows) {
    if (device?.title) F().put(item.parameters ||= {}, "Device", String(device.title));
    for (const [key, value] of Object.entries({...device?.description && {Description: device.description}, ...device?.attributes, ...at})) {
      if (PART_FIELDS.has(key) || typeof value !== "string" && typeof value !== "number" || value === "") continue;
      F().put(item.parameters ||= {}, key, proText(value, at, device));
      used(attrRows?.get(key), item);
    }
    if (/^no$/i.test(item.parameters?.["Add into BOM"] || "")) item.excludeFromBOM = true;
    return /^no$/i.test(item.parameters?.["Convert to PCB"] || "");
  }
  const PRO_LAYER = {1: "Top", 2: "Bottom", 3: "Silk", 4: "Bottom silk", 5: "Top mask", 6: "Bottom mask", 7: "Top paste", 8: "Bottom paste",
    9: "Mechanical 13", 10: "Mechanical 14", 11: "Outline", 12: "Multi", 13: "Mechanical", 14: "Mechanical 16"};
  const proLayer = (id, names) => names.get(+id) || (+id >= 15 && +id <= 46 ? "Inner " + (+id - 14) : pick(PRO_LAYER, +id, null));
  function lines(text, evidence, member = "") {
    const result = [], input = String(text).split(/\r?\n/);
    for (let i = 0; i < input.length; i++) {
      const line = input[i].trim();
      if (!line) continue;
      let row;
      if (line[0] === "[") try { row = JSON.parse(line); } catch { /* incomplete line */ }
      const record = evidence && !/^(DOCTYPE|LINESTYLE|FONTSTYLE)$/.test(row?.[0]) && evidence.row(row?.[0], (member ? member + "#" : "") + "line " + (i + 1));
      if (Array.isArray(row)) { Object.assign(row,{line:i}); if (record) Object.assign(row, {fidelity: record}); result.push(row); }
      else if (record) record.omission = "Line is not a readable EasyEDA Pro JSON record.";
    }
    return result;
  }
  // Which column of a row says "locked", and the group column of a board row.
  const PRO_LOCK = {LINE: 10, ARC: 11, VIA: 12, PAD: 21, POLY: 7, FILL: 8, POUR: 11, REGION: 7, STRING: 17, FPC_FILL: 7, COMPONENT: 8};
  const SHEET_ROW_LOCK = {WIRE: 4, BUS: 4, TEXT: 7, POLY: 5, RECT: 10, CIRCLE: 6, ARC: 9, COMPONENT: 8};
  const STYLE_AT = {POLY: 4, CIRCLE: 5, ARC: 8, RECT: 9, TEXT: 6};
  const ANCHORS = ["top-left", "middle-left", "bottom-left", "top-center", "center", "bottom-center", "top-right", "middle-right", "bottom-right"];
  // The text columns a STRING (from 7) and a board ATTR (from 11) share: font, size, stroke, bold, italic, anchor, angle,
  // reverse, its margin and mirror.
  function proLetters(r, k, layer, minor) {
    const [, size, stroke, , italic, origin, angle, reverse, margin, mirror] = r.slice(k, k + 10), anchor = ANCHORS[origin - 1];
    return {size: r4(minor(size, 50) * MIL) || 1.27, angle: r4(norm(-minor(angle))), ...(minor(stroke) > 0 ? {width: r4(minor(stroke) * MIL)} : {}),
      ...(anchor && anchor !== "bottom-left" ? {justify: anchor} : {}), ...(on(italic) ? {italic: true} : {}),
      ...(on(reverse) ? {inverted: true, margin: r4(minor(margin) * MIL)} : {}), ...(mirror != null && on(mirror) !== /^Bottom/.test(layer) ? {mirrored: on(mirror)} : {})};
  }
  const proLettersApprox = (r, k) => r[k] && !/^default$/i.test(r[k]) || on(r[k + 3]) ? "The typeface and bold weight are not kept: the text is drawn in the stroke font." : undefined;
  const POUR = "First pour boundary imported without its pen width; native fill is regenerated.";
  // What a pad or via row says that the native one does not, as one reason.
  const given = v => v != null && v !== "" && !(Array.isArray(v) && !v.length);
  const reasons = list => list.filter(Boolean).join(" ") || undefined;
  const TWO_SIDES = "Independent mask or paste expansion on the two sides is not represented by the native scalar.";
  const UNUSED = "The inner layers its copper is left out of are not kept.";
  function proPadApprox(r, layerOf) {
    const current = Array.isArray(r[10]) && typeof r[10][0] === "string", shape = current ? r[10] : r[9];
    const hole = current ? r[9] : r.find((v, i) => i > 9 && Array.isArray(v) && /SLOT/i.test(String(v[0]))), l = layerOf(r[4]);
    const singleSide = !(Array.isArray(hole) && /ROUND|SLOT|CIRCLE|RECT/i.test(String(hole[0]))) && (l === "Top" || l === "Bottom");
    const basic = Array.isArray(shape) && /^(RECT|ELLIPSE|ROUND|CIRCLE|OVAL|POLY|POLYGON)$/i.test(shape[0]), [w, h] = shape?.slice?.(1).map(v => soft(v)) || [];
    return reasons([
      current && !singleSide && (r[17] !== r[18] || r[19] !== r[20]) && TWO_SIDES,
      Array.isArray(hole) && String(hole[0]).toUpperCase() === "RECT" && "Rectangular drill represented by an oblong slot.",
      (!basic || given(r[11]) && Array.isArray(r[11]) || /^(ELLIPSE|ROUND|CIRCLE)$/i.test(shape[0]) && h && w !== h) && "Pad stack represented by a native basic pad shape.",
      current && (r[12] || r[13]) && "The place of the hole off the pad's centre is not kept.",
      current && given(r[16]) && !/^(0|NORMAL|PAD)$/i.test(String(r[16])) && "The pad's use as a test point or fiducial is not kept.",
      current && given(r[22]) && "The pad's own connection to pours is not kept: the pour's applies.",
      current && given(r[26]) && UNUSED
    ]);
  }
  const proViaApprox = r => reasons([
    !(soft(r[7]) > 0 && soft(r[7]) < soft(r[8])) && "Missing or invalid drill replaced by half the via diameter.",
    r[4] && "The via rule " + JSON.stringify(String(r[4])) + " is not kept: the via goes through the whole board.",
    r[9] && !/^(0|1|NORMAL)$/i.test(String(r[9])) && "The via's use (a suture or test point) is not kept.",
    (r[10] ?? null) !== (r[11] ?? null) && TWO_SIDES, given(r[13]) && UNUSED]);
  // Pro path arrays: [x, y, "L", x, y, ..., "ARC", angle, x, y, "CIRCLE", cx, cy, r, "R", x, y, w, h, rot?, cornerRadius?].
  function proPath(a, map, depth = 0) {
    const out = [];
    if (!Array.isArray(a) || depth > 8) return out;
    if (Array.isArray(a[0])) { for (const sub of a) out.push(...proPath(sub, map, depth + 1)); return out; }
    let i = 0, line = null, cur = null;
    const isNum = v => typeof v === "number" ? Number.isFinite(v) : typeof v === "string" && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(v.trim());
    const n = () => {
      const v = a[i++], x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? +v : NaN;
      if (!Number.isFinite(x)) throw Error("Invalid EasyEDA path.");
      return x;
    };
    while (i < a.length) {
      const t = a[i];
      if (t === "CIRCLE") { i++; const c = [n(), n()], r = n(); out.push(G().circlePoints(c, r, chordIn(MIL)).map(map)); line = null; continue; }
      if (t === "R") {
        i++;
        const x = n(), y = n(), w = n(), h = n();
        const rot = i < a.length && isNum(a[i]) ? n() : 0;
        const rad = i < a.length && isNum(a[i]) ? n() : 0;
        const cr = Math.max(0, Math.min(rad, Math.abs(w) / 2, Math.abs(h) / 2));
        let pts;
        if (cr > 1e-6) {
          const tol = chordIn(MIL), x0 = x, x1 = x + w, y0 = y - h, y1 = y;
          const arc = (p, q, ang) => G().arcByAngle(p, q, ang, tol);
          pts = [
            ...arc([x0, y1 - cr], [x0 + cr, y1], -90),
            ...arc([x1 - cr, y1], [x1, y1 - cr], -90),
            ...arc([x1, y0 + cr], [x1 - cr, y0], -90),
            ...arc([x0 + cr, y0], [x0, y0 + cr], -90)
          ].filter((p, k, all) => !k || !A.same(p, all[k - 1]));
          pts.push(pts[0]);
        } else pts = [[x, y], [x + w, y], [x + w, y - h], [x, y - h], [x, y]];
        if (rot) {
          const cx = x + w / 2, cy = y - h / 2;
          pts = pts.map(([px, py]) => { const q = A.rotate([px - cx, py - cy], rot); return [cx + q[0], cy + q[1]]; });
        }
        out.push(pts.map(map)); line = null; continue;
      }
      if (t === "L") { i++; continue; }
      if (t === "ARC" || t === "CARC") {
        i++; const ang = n(), end = [n(), n()];
        if (cur) { const pts = G().arcByAngle(cur, end, ang, chordIn(MIL)); line.push(...pts.slice(1).map(map)); }
        cur = end; continue;
      }
      if (typeof t === "string") { i++; continue; }
      const p = [n(), n()];
      if (!line) { line = []; out.push(line); }
      line.push(map(p)); cur = p;
    }
    const lines = out.filter(l => l.length >= 2);
    F().spend(lines.reduce((n, l) => n + l.length, 0));
    return lines;
  }
  // The LAYER_PHYS rows as a layer stack, in mil from top to bottom (a V3 row gives its place, a V2 row has
  // it). null unless they name every copper layer in Waffle's order with a thickness, and what is between them.
  function proStack(rows, names, given) {
    // A panel can hold the table once for each of its boards.
    const once = new Set(), phys = rows.filter(r => r[0] === "LAYER_PHYS" && !once.has(JSON.stringify(r)) && once.add(JSON.stringify(r))).sort((a, b) => (a[7] ?? 0) - (b[7] ?? 0)).map(r => ({r, layer: proLayer(r[1], names), mm: r4(soft(r[3]) * MIL)}));
    const copper = phys.filter(p => isCopper(p.layer)), n = copper.length;
    if (n < 2 || copper.some((p, i) => !(p.mm > 0 && p.mm < 10) || p.layer !== (i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner " + i))) return null;
    const stack = {...namedStack(n - 2, given), source: "EasyEDA"}, dielectrics = stack.layers.filter(l => l.type === "Dielectric");
    const put = (l, {r, mm}) => {
      l.thickness = mm;
      if (typeof r[2] === "string" && r[2].trim() && l.type !== "Signal") l.material = r[2].trim();
      if (r[4] >= 1 && r[4] <= 20) l.dk = r[4];
      if (r[5] > 0 && r[5] <= 1) l.df = r[5];
    };
    stack.layers.filter(WaffleStackup.isCopper).forEach((l, i) => put(l, copper[i]));
    for (const [i, l] of dielectrics.entries()) {
      const between = phys.slice(phys.indexOf(copper[i]) + 1, phys.indexOf(copper[i + 1])).filter(p => p.mm > 0);
      if (between.length !== 1 || between[0].mm >= 10) return null;
      put(l, between[0]);
    }
    const masks = stack.layers.filter(l => l.type === "Solder Mask");
    for (const [i, side] of ["Top mask", "Bottom mask"].entries()) { const m = phys.find(p => p.layer === side && p.mm > 0); if (m) put(masks[i], m); }
    for (const r of rows) if (r[0] === "LAYER_PHYS") used(r.fidelity, null, "Thickness, material and dielectric constant kept in the layer stack.");
    return stack;
  }
  // A board's layer table: {names: id -> native layer, titles: id -> the file's name of a stiffener layer or one of
  // the designer's own, flexLayers: a stiffener layer is in use, activeInner: enabled inner copper indices, given: see
  // namedStack()}.
  function proLayers(rows) {
    const names = new Map(), titles = new Map(), activeInner = new Set(), given = new Map();
    let flexLayers = false;
    for (const r of rows) if (r[0] === "LAYER") {
      const id = +r[1], s = String(r[2] || r[3] || "").toUpperCase();
      const m = id >= 15 && id <= 46 && [s, id - 14];
      const l = s === "TOP" ? "Top" : s === "BOTTOM" ? "Bottom" : m ? "Inner " + +m[1] : /TOP_?SILK/.test(s) ? "Silk" : /BOT\w*_?SILK/.test(s) ? "Bottom silk" : /^(BOARD_?)?OUTLINE/.test(s) ? "Outline" : null;
      if (l) {
        names.set(id, l);
        if (m && (r[4] == null || (r[4] & 1))) activeInner.add(+m[1]);
        if (isCopper(l)) given.set(l, {name: String(r[3] || ""), plane: s === "PLANE"});
        used(r.fidelity, null, "Layer identity mapped to a native layer; source styling omitted.");
      }
      // The two stiffener layers and the designer's own; the flag's first bit is "in use".
      else if (/^(TOP|BOTTOM)_STIFFENER$|^CUSTOM$/.test(s)) {
        titles.set(id, String(r[3] || s));
        if (s !== "CUSTOM" && r[4] & 1) flexLayers = true;
        used(r.fidelity, null, "Kept as a drawing layer under its name when something is drawn on it; source styling omitted.");
      }
      else if (Object.hasOwn(PRO_LAYER, id)) used(r.fidelity, null, "Layer identity mapped to a native layer; source styling omitted.");
    }
    return {names, titles, flexLayers, activeInner, given};
  }
  function proBoard(name, rows, library, notes, defs, evidence) {
    const doc = A.sheet("pcb", F().stem(name));
    doc.sourceName = name; doc.sourceEncoding = "easyeda-pro";
    const mm = p => [r4(p[0] * MIL), r4(-p[1] * MIL)], rawMm = p => [p[0] * MIL, -p[1] * MIL], edges = [], minor = minorNum(notes);
    const outlineRecords = evidence && [], stiffeners = new Map();
    let {names, titles, flexLayers, activeInner, given} = proLayers(rows);
    const own = F().ownLayers(id => titles.get(id));
    const layerOf = id => proLayer(id, names) || (titles.has(+id) ? own.key(+id) : null);
    const flipLayer = l => { const m = A.pcbMirror.layer(l); return m !== l ? m : A.pcbMirror.mechanicalTwin({})(l); };
    const parts = new Map(), attrs = [], padNets = [], proRules = {};
    const addRegion = (r, mapFn, targetList) => {
      const rawLayers = Array.isArray(r[3]) ? r[3] : [r[3]];
      const pathArg = Array.isArray(r[6]) ? r[6] : Array.isArray(r[5]) ? r[5] : null;
      if (!pathArg) return;
      const shapes = proPath(pathArg, mapFn);
      for (const lid of rawLayers) {
        const l = layerOf(lid);
        for (const s of shapes) {
          if (s.length < 3) continue;
          if (isCopper(l)) targetList.push({id: A.id(), kind: "graphic", points: s, layer: l, width: 0, closed: true, fill: true, keepout: true});
          else if (l === "Multi" || l === "Keepout" || +lid === 12) targetList.push({id: A.id(), kind: "graphic", points: s, layer: "Keepout", width: 0, closed: true, fill: true});
        }
      }
    };
    for (const r of rows) F().guard(notes, () => {
      const t = r[0], first = doc.items.length, lock = on(r[PRO_LOCK[t]]);
      if (lock && ["LINE", "ARC", "POLY", "FILL"].includes(t) && layerOf(r[4]) === "Outline") notes.add(LOCKS);
      if (t === "LINE" || t === "ARC") {
        const l = layerOf(r[4]), a = [num(r[5]), num(r[6])], b = [num(r[7]), num(r[8])];
        if (l === "Outline") {
          if (t === "ARC") {
            const p = rawMm(a), q = rawMm(b), arc = G().arcFromChord(p, q, num(r[9]));
            if (arc) { const mid = (arc.start + arc.end) / 2 * Math.PI / 180; edges.push({kind: "arc", a: p, m: [arc.c[0] + arc.r * Math.cos(mid), arc.c[1] - arc.r * Math.sin(mid)], b: q}); }
            else edges.push({kind: "line", a: p, b: q});
          } else edges.push({kind: "line", a: rawMm(a), b: rawMm(b)});
          outlineRecords?.push(r.fidelity); return;
        }
        if (!l) return;
        const width = r4(minor(t === "ARC" ? r[10] : r[9]) * MIL);
        if (t === "ARC") {
          const arc = G().arcFromChord(rawMm(a), rawMm(b), num(r[9]));
          const geom = arc ? arcItemPoints(arc) : {points: G().arcByAngle(a, b, num(r[9]), chordIn(MIL)).map(mm)};
          doc.items.push({id: A.id(), kind: isCopper(l) ? "track" : "graphic", ...geom, layer: l, width, ...(isCopper(l) ? {net: String(r[3] || "")} : {})});
        } else {
          doc.items.push({id: A.id(), kind: isCopper(l) ? "track" : "graphic", points: [mm(a), mm(b)], layer: l, width, ...(isCopper(l) ? {net: String(r[3] || "")} : {})});
        }
      } else if (t === "STRING") {
        // (Text on the outline layer is a note on the drawing, not part of the board's edge.)
        const l = layerOf(r[3]), layer = l === "Outline" ? "Mechanical" : l;
        if (layer) { const p = mm([num(r[4]), num(r[5])]); doc.items.push({id:A.id(),kind:"label",x:p[0],y:p[1],layer,text:String(r[6] ?? ""),...proLetters(r,7,layer,minor)}); }
      } else if (t === "VIA") {
        const p = mm([num(r[5]), num(r[6])]), drill = r4(minor(r[7]) * MIL), d = r4(num(r[8]) * MIL);
        if (d > 0) doc.items.push({id: A.id(), kind: "via", x: p[0], y: p[1], diameter: d, drill: drill > 0 && drill < d ? drill : r4(d / 2), layer: "Multi", net: String(r[3] || ""), ...(Number.isFinite(r[10]) && r[10]===r[11]?{maskExpansion:r4(r[10]*MIL)}:{})});
      } else if (t === "POLY" || t === "FILL") {
        const l = layerOf(r[4]), shapes = proPath(t === "POLY" ? r[6] : r[7], mm);
        if (l === "Outline" || t === "FILL" && l === "Multi" && !r[3]) {
          const edgeStart = edges.length;
          for (const s of shapes) edges.push({kind: "path", points: s});
          outlineSource(outlineRecords, edges, edgeStart, r.fidelity, l === "Outline" ? "Path converted to native outline segments." : "Multi-layer cutout fill converted to board outline cutout.");
          return;
        }
        if (!l) return;
        const width = r4(minor(r[5]) * MIL);
        if (t === "FILL" && patterned(r[6])) notes.add(FILLS);
        if (t === "FILL") for (const area of regions(shapes, notes)) doc.items.push({id: A.id(), kind: "graphic", ...area, layer: l, width, closed: true, fill: true, ...(r[3] && isCopper(l) ? {net: String(r[3])} : {})});
        else for (const s of shapes) {
          const open = !A.same(s[0], s.at(-1));
          if (isCopper(l) && width > 0 && open) {
            doc.items.push({id: A.id(), kind: "track", points: s, layer: l, width, net: String(r[3] || "")});
          } else {
            doc.items.push({id: A.id(), kind: "graphic", points: s, layer: l, width, closed: !open, fill: false, ...(r[3] && isCopper(l) ? {net: String(r[3])} : {})});
          }
        }
      } else if (t === "REGION") {
        addRegion(r, mm, doc.items);
      } else if (t === "RULE") {
        if (!r[3]) { if (r.fidelity) r.fidelity.omission = "The rule is turned off in the file."; return; }
        const least = () => used(r.fidelity, null, "Only the smallest value of the rule is kept, for every object.");
        const ruleKind = String(r[1] ?? ""), payload = r[4];
        if (ruleKind === "1" && Array.isArray(payload) && Array.isArray(payload[1])) {
          const vals = payload[1].flat().filter(v => typeof v === "number" && v > 0);
          if (vals.length) { const g = r4(Math.min(...vals) * MIL); proRules.clearance = proRules.clearance > 0 ? Math.min(proRules.clearance, g) : g; least(); }
        } else if (ruleKind === "2") {
          const hc = Array.isArray(payload) ? payload[3] : payload && typeof payload === "object" ? payload.holeClearance : null;
          if (typeof hc === "number" && hc > 0) { const g = r4(hc * MIL); proRules.holeClearance = proRules.holeClearance > 0 ? Math.min(proRules.holeClearance, g) : g; least(); }
        } else if (ruleKind === "3" && Array.isArray(payload) && typeof payload[1] === "number" && payload[1] > 0) {
          const w = r4(payload[1] * MIL);
          proRules.trackWidth = proRules.trackWidth > 0 ? Math.min(proRules.trackWidth, w) : w; least();
        } else if (ruleKind === "4" || ruleKind === "5") {
          const drillMil = Array.isArray(payload) ? payload[1] : payload?.viaDrillMin ?? payload?.drillMin ?? payload?.minRadius;
          if (typeof drillMil === "number" && drillMil > 0) { const d = r4(drillMil * MIL); proRules.viaDrill = proRules.viaDrill > 0 ? Math.min(proRules.viaDrill, d) : d; least(); }
        }
      } else if (t === "FPC_FILL") {
        const l = layerOf(r[3]), shapes = l ? proPath(r[6], mm) : [];
        for (const s of shapes) doc.items.push({id: A.id(), kind: "graphic", points: s, layer: l, width: 0, closed: true, fill: true});
        const what = (r[4] || "Stiffener") + " " + r4(soft(r[5])) + " mm on " + titles.get(+r[3]);
        if (shapes.length) stiffeners.set(what, (stiffeners.get(what) || 0) + 1);
      } else if (t === "POUR") {
        const l = layerOf(r[4]), shapes = proPath(r[8], mm);
        if (!isCopper(l) || !shapes.length) return;
        const pts = shapes[0];
        if (A.same(pts[0], pts.at(-1))) pts.pop();
        if (pts.length >= 3) doc.items.push({id: A.id(), kind: "polygon", points: pts, closed: true, layer: l, net: String(r[3] || ""), name: String(r[6] || ""), pourIndex: minor(r[7], 0),
          connectStyle: "relief", viaConnectStyle: "direct", pourOverSameNet: true, removeDeadCopper: !on(r[10]), fillMode: "solid"});
        if (patterned(r[9])) notes.add(FILLS);
        notes.add("Pours import as unpoured polygon pours. Repour them before fabrication");
      } else if (t === "PAD") {
        const pad = proPad(r, mm, layerOf, minor);
        if (pad) doc.items.push({id: A.id(), kind: "pad", ...pad.pad, net: String(r[3] || "")});
      } else if (t === "COMPONENT") {
        const p = mm([num(r[4]), num(r[5])]), angle = r4(norm(-num(r[6])));
        const item = {id: A.id(), kind: "part", def: "", ref: "", value: "", x: p[0], y: p[1], angle, layer: layerOf(r[3]) === "Bottom" ? "Bottom" : "Top", link: "", pinNets: {}};
        if (on(r[8])) item.locked = true;
        parts.set(String(r[1]), {item, source: r, attrs: Object.assign(Object.create(null), r[7] && typeof r[7] === "object" ? r[7] : {})});
      } else if (t === "ATTR") attrs.push(r);
      // Like ATTR, pad nets name their component by id: read them once every component is known.
      else if (t === "PADNET" || t === "PAD_NET") padNets.push(r);
      if (r[2] && r[2] !== "0" && !["ATTR", "PADNET", "PAD_NET", "RULE", "NET", "LAYER", "LAYER_PHYS", "HEAD", "CANVAS", "DOCTYPE"].includes(t)) notes.add(GROUPS);
      if (lock) for (let i = first; i < doc.items.length; i++) doc.items[i].locked = true;
      if (doc.items.length === first+1 && ["LINE","ARC","VIA","PAD","POLY","FILL","POUR","STRING","FPC_FILL","REGION"].includes(t) && r.line != null) doc.items[first].sourceRecord = "easyeda/line/" + r.line;
      if (r.fidelity && doc.items[first]) {
        const reason = t === "ARC" && !doc.items[first].arc ? "Curved track sampled into segments." : t === "POUR" ? POUR : t === "STRING" ? proLettersApprox(r, 7) :
          t === "POLY" || t === "FILL" ? "Path geometry converted to native graphics." : t === "FPC_FILL" ? "Stiffener kept as a drawing; its material and thickness are in the notes." : t === "PAD" ? proPadApprox(r, layerOf) :
          t === "VIA" ? proViaApprox(r) : undefined;
        used(r.fidelity, doc.items[first], reason);
        r.fidelity.produced(doc, first);
      }
    });
    for (const r of padNets) {
      // PADNET: [.., componentId (3), padNumber, net]. EasyEDA Pro 2.x: ["PAD_NET", componentId, padNumber, net, padId].
      const k = r[0] === "PADNET" ? 3 : 1, part = parts.get(String(r[k]));
      if (part && F().put(part.item.pinNets, String(r[k + 1]), String(r[k + 2] || ""))) used(r.fidelity, part.item);
    }
    for (const a of attrs) {
      const part = parts.get(String(a[3]));
      if (part && typeof a[7] === "string") {
        part.attrs[a[7]] = a[8];
        if (a[7] === "Designator" || a[7] === "Value" || a[7] === "Name") (part.display ||= new Map()).set(a[7], a);
        if (a[10] && (a[9] || a[7] !== "Designator" && a[7] !== "Value" && a[7] !== "Name")) notes.add(a[7] === "Designator" ? KEY_SHOWN : SHOWN);
        if (a.fidelity) (part.attrRows ||= new Map()).set(a[7], a.fidelity);
      }
    }
    for (const {item, source, attrs: at, attrRows, display} of parts.values()) {
      item.ref = String(at.Designator || at.designator || "U?");
      const device = proDevice(library, at.Device);
      item.value = proText(at.Value ?? at.Name ?? device?.attributes?.Value ?? device?.attributes?.Name ?? device?.title ?? "", at, device);
      item.link = "easyeda-" + item.ref;
      for (const [key, a] of display || []) {
        const isRef = key === "Designator", layer = layerOf(a[4]);
        if (key === "Name" && at.Value != null) { if (a[10]) notes.add(SHOWN); continue; }
        if (a[10] != null) item[isRef ? "showRef" : "showValue"] = !!a[10];
        if (Number.isFinite(a[5]) && Number.isFinite(a[6])) {
          const q = mm([a[5], a[6]]), local = A.rotate([q[0] - item.x, q[1] - item.y], -item.angle);
          const spot = item[isRef ? "refAt" : "valueAt"] = [r4(local[0]), r4(local[1])];
          if (layer && a[12] != null) {
            const {angle, mirrored, ...look} = proLetters(a, 11, layer, minor);
            (a[10] ? item.boardLabels ||= [] : item.hiddenBoardLabels ||= []).push({field: isRef ? "ref" : "value", at: spot.slice(), angle: r4(norm(angle - item.angle)), layer, mirrored: A.pcbMirror.lettering({mirrored}, layer), ...look});
          }
        }
      }
      if (item.hiddenBoardLabels) item.boardLabels ||= [];
      attributesOf(item, at, device, attrRows);
      const fpKey = String(at.Footprint || at.footprint || device?.attributes?.Footprint || ""), fp = library.footprints.get(fpKey);
      const fpName = fp?.title || String(at["Footprint Name"] || fpKey || "Footprint");
      const pads = [], shapes = [], toLocal = q => [r4(q[0] * MIL), r4(-q[1] * MIL)];
      const toBoard = q => { const p = item.layer === "Bottom" ? [q[0], -q[1]] : q; return A.world(p, item); };
      if (fp) for (const r of fp.rows) F().guard(notes, () => {
        const firstPad = pads.length, firstShape = shapes.length;
        if (r[0] === "PAD") { const p = proPad(r, toLocal, layerOf, minor); if (p) pads.push(p.pad); }
        else if (r[0] === "LINE" || r[0] === "ARC") {
          const l = layerOf(r[4]), a = [num(r[5]), num(r[6])], b = [num(r[7]), num(r[8])];
          if (l === "Outline") {
            const pa = toBoard(rawMm(a)), pb = toBoard(rawMm(b));
            if (r[0] === "ARC") {
              const turn = item.layer === "Bottom" ? -1 : 1, arc = G().arcFromChord(pa, pb, turn * num(r[9]));
              if (arc) { const mid = (arc.start + arc.end) / 2 * Math.PI / 180; edges.push({kind: "arc", a: pa, m: [arc.c[0] + arc.r * Math.cos(mid), arc.c[1] - arc.r * Math.sin(mid)], b: pb}); }
              else edges.push({kind: "line", a: pa, b: pb});
            } else edges.push({kind: "line", a: pa, b: pb});
            outlineRecords?.push(r.fidelity);
            return;
          }
          if (!l) return;
          shapes.push({kind: "path", points: r[0] === "ARC" ? G().arcByAngle(a, b, num(r[9]), chordIn(MIL)).map(toLocal) : [toLocal(a), toLocal(b)], style: l === "Silk" || l === "Bottom silk" ? "silk" : "body", layer: l,
            width: r4(minor(r[0] === "ARC" ? r[10] : r[9]) * MIL), closed: false, fill: false});
        }
        else if (r[0] === "POLY" || r[0] === "FILL") {
          const layer = layerOf(r[4]), fill = r[0] === "FILL";
          if (layer === "Outline" || fill && layer === "Multi" && !r[3]) {
            const edgeStart = edges.length;
            for (const points of proPath(r[fill ? 7 : 6], q => toBoard(rawMm(q)))) edges.push({kind: "path", points});
            outlineSource(outlineRecords, edges, edgeStart, r.fidelity, "Footprint outline path converted to board outline.");
            return;
          }
          if (!layer) return;
          const width = r4(minor(r[5])*MIL);
          const paths = proPath(r[fill?7:6],toLocal);
          for (const area of fill ? regions(paths, notes) : paths.map(points => ({points}))) shapes.push({kind:"path",layer,...area,style:/silk/i.test(layer)?"silk":"body",width,closed:fill || A.same(area.points[0],area.points.at(-1)),fill});
        } else if (r[0] === "REGION") {
          const koShapes = [];
          addRegion(r, toLocal, koShapes);
          for (const s of koShapes) shapes.push({kind: "path", points: s.points, layer: s.layer, style: "body", width: 0, closed: true, fill: true, ...(s.keepout ? {keepout: true} : {})});
        } else if (r[0] === "FPC_FILL") {
          const rawId = +r[3], lid = item.layer === "Bottom" ? (rawId === 58 ? 59 : rawId === 59 ? 58 : rawId) : rawId;
          if (!titles.has(lid) && (lid === 58 || lid === 59)) titles.set(lid, lid === 58 ? "Top Stiffener Layer" : "Bottom Stiffener Layer");
          const layer = layerOf(lid), ptsList = layer ? proPath(r[6], toLocal) : [];
          for (const points of ptsList) shapes.push({kind: "path", layer, points, style: "body", width: 0, closed: true, fill: true});
          if (ptsList.length) { const what = (r[4] || "Stiffener") + " " + r4(soft(r[5])) + " mm on " + (titles.get(lid) || layer); stiffeners.set(what, (stiffeners.get(what) || 0) + 1); if (lid === 58 || lid === 59) flexLayers = true; }
        } else if (r[0] === "STRING") {
          const layer = layerOf(r[3]), p = toLocal([num(r[4]),num(r[5])]);
          if (layer) shapes.push({kind:"text",layer,x:p[0],y:p[1],text:String(r[6] ?? ""),...proLetters(r,7,layer,minor)});
        }
        if (r.fidelity) {
          const target = pads[firstPad] || shapes[firstShape];
          if (target) used(r.fidelity, target, r[0] === "ARC" ? "Footprint arc sampled into segments." : r[0] === "FPC_FILL" ? "Stiffener kept as a drawing; its material and thickness are in the notes." : r[0] === "PAD" ? proPadApprox(r, layerOf) : r[0] === "STRING" ? proLettersApprox(r, 7) : undefined);
        }
      });
      if (!fp) notes.add("Components whose footprint is not in the project file have no pads");
      if (!pads.length && !shapes.length) shapes.push({kind: "circle", x: 0, y: 0, r: .5, width: .1, layer: "Silk", style: "silk"});
      if (item.layer === "Bottom") {
        for (const p of pads) {
          p.y = -p.y; p.angle = r4(norm(-p.angle));
          if (p.slotAngle) p.slotAngle = -p.slotAngle;
          if (p.poly) p.poly = p.poly.map(q => [q[0], -q[1]]);
          if (p.layer) p.layer = flipLayer(p.layer);
        }
        for (const s of shapes) {
          if (s.points) Object.assign(s, placed(s, q => [q[0], -q[1]]));
          else s.y = -s.y;
          const mirrored = !A.pcbMirror.lettering(s);
          if (s.layer) s.layer = flipLayer(s.layer);
          // Letters turned over top to bottom are mirrored ones after half a turn.
          if (s.kind === "text") { s.angle = r4(norm(180 - (s.angle || 0))); if (s.mirrored != null || A.pcbMirror.lettering(s) !== mirrored) s.mirrored = mirrored; }
        }
      }
      const def = defs.add({id: A.id(), name: fpName, category: "EasyEDA footprints", prefix: item.ref.match(/^[A-Za-z]+/)?.[0] || "U", value: fpName,
        footprint: {name: fpName, pads, shapes}, sourceName: name}, JSON.stringify([fpName, item.layer, pads, shapes]));
      item.def = def.id;
      doc.items.push(item);
      if (source.fidelity) {
        source.fidelity.produced(doc, doc.items.length - 1);
        used(source.fidelity, item, !fp ? "Placed without its missing footprint; placeholder graphics substituted." : undefined);
        if (attrRows) {
          const fields = [at.Designator ? "Designator" : "designator", at.Value ? "Value" : "Name", at.Footprint ? "Footprint" : "footprint"];
          if (device) fields.push("Device");
          if (!fp?.title) fields.push("Footprint Name");
          for (const key of fields) if (at[key]) used(attrRows.get(key), item, "Attribute applied to the native component.");
        }
        used(fp?.header, def, "Library metadata supplied a footprint definition.");
        used(fp?.meta, def, "Footprint title and identity supplied by the project metadata.");
        if (device) used(library.deviceRecords?.get(String(at.Device)), item, "Selected device fields supplied the native component.");
      }
    }
    finishOutline(doc, edges, outlineRecords, notes);
    if (Object.keys(proRules).length) boardRules(doc, proRules, evidence);
    const stack = proStack(rows, names, given);
    if (stack) doc.stackup = stack; else {
      const innerCount = Math.min(30, Math.max(usedInnerMax(doc, defs.list), ...activeInner, 0));
      if (innerCount > 0 || [...given.values()].some(l => l.name && !PLAIN_NAME.test(l.name))) doc.stackup = namedStack(innerCount, given);
      notes.add(rows.some(r => r[0] === "LAYER_PHYS" && r[3] > 0) ? INCOMPLETE : ASSUMED);
    }
    if (doc.items.some(i => i.kind === "polygon" && i.net)) doc.pcbDrawing = {annotations: {}, ...doc.pcbDrawing, sourceFill: "pour"};
    own.name(doc);
    if (stiffeners.size) notes.add("Stiffeners of the file: " + [...stiffeners].map(([what, n]) => what + (n > 1 ? " (" + n + ")" : "")).join(", "));
    if (flexLayers) notes.add("The board uses EasyEDA's stiffener layers, as a flexible board does, but the file does not say that it is flex. If it is, turn on Flex for the stack in the Layer stack manager and check the materials of its layers");
    for (const n of WaffleFlexTransfer.importNotes(doc, defs.list, "EasyEDA")) notes.add(n);
    notes.add("EasyEDA Pro boards are read from the published line format; check layers and footprints");
    return doc;
  }
  // EasyEDA Pro 2.x (the published format): ["PAD", id, group, net, layer, number, x, y, rotation,
  // hole ([ROUND|SLOT, w, h] or null), [shape, w, h, ...], specialPads, ...]. Older or hand-written
  // files put the shape at index 9 with the hole after it; an empty index 10 tells them apart.
  // Position, size and a custom outline are required; rotation, hole, slot and corner radius are
  // minor (read through minor(), which defaults a malformed value with a note).
  function proPad(r, map, layerOf, minor) {
    const current = Array.isArray(r[10]) && r[10].length > 0 && typeof r[10][0] === "string";
    const s = current ? r[10] : Array.isArray(r[9]) ? r[9] : [], shape = String(s[0] || "RECT").toUpperCase();
    const rawX = num(r[6]), rawY = num(r[7]), c = map([rawX, rawY]), padAngle = r4(norm(-minor(r[8])));
    let custom = null;
    if (shape === "POLYGON") {
      // EasyEDA Pro V2/V3 POLYGON pad paths are in board/footprint coordinates centered on (r[6], r[7]) and rotated by r[8].
      const rawPts = proPath(s[1], q => [q[0] * MIL, -q[1] * MIL])[0];
      if (rawPts?.length >= 3) {
        const cx = rawX * MIL, cy = -rawY * MIL;
        const pts = rawPts.map(q => A.rotate([q[0] - cx, q[1] - cy], -padAngle).map(r6));
        if (pts.length > 3 && A.same(pts[0], pts.at(-1))) pts.pop();
        if (pts.length >= 3) custom = pts;
      }
    } else if (shape === "POLY") {
      const pts = proPath(s[1], q => [r4(q[0] * MIL), r4(-q[1] * MIL)])[0];
      if (pts?.length >= 3) custom = pts;
    }
    const box = custom?.length ? A.bounds(custom) : null;
    const w = box ? r4(box[2] - box[0]) : r4(num(s[1]) * MIL), h = box ? r4(box[3] - box[1]) : r4(num(s[2] ?? s[1]) * MIL);
    if (!(w > 0 && h > 0)) return null;
    const hole = current ? (Array.isArray(r[9]) && /ROUND|SLOT|CIRCLE|RECT/i.test(String(r[9][0])) ? r[9] : null) : r.find((v, i) => i > 9 && Array.isArray(v) && /ROUND|SLOT|CIRCLE/i.test(String(v[0])));
    const hw = hole ? minor(hole[1]) : 0, hh = hole ? minor(hole[2] ?? hole[1]) : 0, radius = minor(s[3]);
    const drill = hole ? r4(Math.min(hw, hh) * MIL) : 0, l = layerOf(r[4]);
    const padLayer = drill > 0 || l === "Multi" ? "Multi" : l || "Top";
    const maskRaw = !current ? null : padLayer === "Top" ? r[17] : padLayer === "Bottom" ? r[18] : r[17] === r[18] ? r[17] : null;
    const pasteRaw = !current ? null : padLayer === "Top" ? r[19] : padLayer === "Bottom" ? r[20] : r[19] === r[20] ? r[19] : null;
    return {pad: {number: String(r[5] ?? ""), x: c[0], y: c[1], w, h, drill, angle: padAngle, layer: padLayer,
      ...(Number.isFinite(maskRaw) ? {maskExpansion: r4(maskRaw * MIL)} : {}),
      ...(Number.isFinite(pasteRaw) ? {pasteExpansion: r4(pasteRaw * MIL)} : {}),
      ...(drill > 0 && hw!==hh ? {slotLength:r4(Math.max(hw,hh)*MIL),slotAngle:r4(norm((hh>hw?90:0)-minor(r[14])))} : {}),
      ...(current && r[15] === 0 ? {plated:false} : {}), ...(custom?{poly:custom}:{}), ...(shape === "RECT" && radius>0 ? {roundrectRadiusRatio:Math.min(.5,radius/Math.min(num(s[1]),num(s[2]))) } : {}),
      shape: custom?"custom":shape === "ELLIPSE" || shape === "ROUND" || shape === "CIRCLE" ? (w === h ? "round" : "oval") : shape === "OVAL" ? "oval" : radius > 0 ? "roundrect" : "rect"}};
  }
  // A row's style: LINESTYLE and FONTSTYLE rows by name, or the same columns given in place (V3).
  function proStyles(rows, notes) {
    const styles = new Map(rows.filter(r => r[0] === "FONTSTYLE" || r[0] === "LINESTYLE").map(r => [r[1], r]));
    const of = v => Array.isArray(v) ? v : styles.get(v);
    const pen = v => { const s = of(v); if (dashed(s?.[3])) notes.add(DASHED); return {fill: !!s?.[4] && s[4] !== "none", width: r4((soft(s?.[5], 1) || 1) * U)}; };
    const font = v => { const s = of(v); if (on(s?.[9])) notes.add(STRUCK); return {size: r4((soft(s?.[5], 7) || 7) * U), family: s?.[4], italic: s?.[6], bold: s?.[7], underline: s?.[8], baseline: s?.[10], align: s?.[11]}; };
    return {pen, font, styled: v => !!of(v)};
  }
  // The corners of a RECT row, turned about its middle.
  function proRect(r) {
    const [x1, y1, x2, y2] = [r[2], r[3], r[4], r[5]].map(v => num(v)), w = Math.abs(x2 - x1), h = Math.abs(y2 - y1), c = [(x1 + x2) / 2, (y1 + y2) / 2];
    return rectPath(-w / 2, -h / 2, w, h, soft(r[6]), soft(r[7])).map(p => A.rotate(p, soft(r[8]))).map(p => [p[0] + c[0], p[1] + c[1]]);
  }
  // The direction of a Pro net flag that is not turned: a ground points down and any other supply up.
  const flagBase = net => /gnd|ground/i.test(net) ? 3 : 1;
  function proSheet(name, rows, library, notes, defs, title) {
    const doc = A.sheet("schematic", title || F().stem(name));
    doc.sourceName = name; doc.sourceEncoding = "easyeda-pro"; doc.grid = 2.54;
    const mm = p => [r4(p[0] * U), r4(-p[1] * U)], comps = new Map(), wires = new Map(), attrs = [], minor = minorNum(notes);
    const styleOf = proStyles(rows, notes), offBoard = [];
    for (const r of rows) F().guard(notes, () => {
      if (r[0] === "WIRE" || r[0] === "BUS") {
        // Read every segment before adding any, so a malformed segment skips the whole record
        // (and its net) instead of leaving earlier segments on the sheet without the net.
        const ids = [];
        for (const seg of Array.isArray(r[2]) ? r[2] : []) { const p = []; for (let i = 0; i + 1 < seg.length; i += 2) p.push(mm([num(seg[i]), num(seg[i + 1])])); if (p.length >= 2) ids.push({id: A.id(), kind: r[0]==="BUS"?"bus":"wire", points: p, ...(styleOf.styled(r[3]) ? {width: styleOf.pen(r[3]).width} : {}), ...(on(r[4]) ? {locked: true} : {})}); }
        doc.items.push(...ids);
        wires.set(String(r[1]), ids);
        if (ids.length && r.fidelity) {
          used(r.fidelity, ids[0], ids.length > 1 ? "Wire split into separate native segments." : undefined);
          r.fidelity.produced(doc, doc.items.length - ids.length);
        }
      } else if (r[0] === "TEXT" || r[0] === "POLY" || r[0] === "RECT" || r[0] === "CIRCLE" || r[0] === "ARC") {
        let item;
        if (r[0]==="TEXT") {
          const p=mm([num(r[2]),num(r[3])]);
          const font=styleOf.font(r[6]);
          item={kind:"label",x:p[0],y:p[1],angle:r4(norm(-minor(r[4]))),text:String(r[5] ?? ""),size:font.size,...painted(textPaint(font))};
        } else {
          let points, closed=true;
          if (r[0]==="POLY") {
            points=[];for(let i=0;i+1<(r[2]?.length || 0);i+=2)points.push(mm([num(r[2][i]),num(r[2][i+1])]));
            closed=!!r[3];
          } else if (r[0]==="RECT") points=proRect(r).map(mm);
          else if (r[0]==="ARC") { points=proArc(r).map(mm); closed=false; }
          else points=G().circlePoints([num(r[2]),num(r[3])],num(r[4]),chordIn(U)).map(mm);
          if(points.length>=2) item={kind:"graphic",points,closed,...styleOf.pen(r[STYLE_AT[r[0]]])};
        }
        if(item){if(on(r[SHEET_ROW_LOCK[r[0]]]))item.locked=true;item.id=A.id();doc.items.push(item);used(r.fidelity,item,r[0]==="CIRCLE"?"Circle converted to editable vertices.":r[0]==="ARC"?"Arc sampled into segments.":undefined);r.fidelity?.produced(doc,doc.items.length-1);}
      } else if (r[0] === "COMPONENT") comps.set(String(r[1]), {r, attrs: Object.assign(Object.create(null), r[7] && typeof r[7] === "object" ? r[7] : {}), pos: mm([num(r[3]), num(r[4])]), turn: num(r[5])});
      else if (r[0] === "ATTR") attrs.push(r);
    });
    for (const a of attrs) F().guard(notes, () => {
      const key = String(a[3] ?? ""), value = a[4], parent = String(a[2] ?? "");
      if (comps.has(parent)) {
        const comp = comps.get(parent);
        comp.attrs[key] = value;
        if (a.fidelity) (comp.attrRows ||= new Map()).set(key, a.fidelity);
        if (key==="Designator" || key==="Value" || key==="Name" || a[6]) (comp.display ||= new Map()).set(key,a);
      } else if (wires.has(parent) && /^NET$/i.test(key) && value) {
        const native = wires.get(parent);
        for (const w of native) w.net = String(value);
        if (a[6] && Number.isFinite(a[7]) && Number.isFinite(a[8])) {
          const p=mm([a[7],a[8]]),font=styleOf.font(a[10]);doc.items.push({id:A.id(),kind:"netlabel",x:p[0],y:p[1],text:String(value),angle:r4(norm(-minor(a[9]))),...(styleOf.styled(a[10])?{size:font.size,...painted(textPaint(font))}:{})});
          a.fidelity?.produced(doc,doc.items.length-1);
        }
        if (native.length) used(a.fidelity, native[0]);
      }
    });
    for (const {r, attrs: at, attrRows, display, pos: p, turn} of comps.values()) {
      const mirror=!!r[6], angle=r4(norm((mirror?1:-1)*turn)), lock = on(r[8]) ? {locked: true} : {};
      // Pro 2.x names the symbol through the component's Device (project.json devices) or a Symbol
      // attribute; older files name it in the COMPONENT row ("<symbol>.<part>").
      const device = proDevice(library, at.Device);
      const symKey = String(at.Symbol || device?.attributes?.Symbol || String(r[2] || "").split(".")[0]);
      const sym = library.symbols.get(symKey) || library.symbols.get(String(r[2] || "").split(".")[0]);
      const netName = at["Global Net Name"] || at.Name || "";
      if (sym?.type === "frame") { if (r.fidelity) r.fidelity.omission = "Drawing frame omitted."; notes.add("Drawing frames omitted"); continue; }
      if (sym?.type === "netflag" || /^(gnd|vcc|power)/i.test(String(at["Symbol Type"] || ""))) {
        if (netName) { doc.items.push({id: A.id(), kind: "power", x: p[0], y: p[1], text: String(netName), style: flagBase(netName) === 3 ? "gnd" : "bar", direction: ((flagBase(netName) - Math.round(angle / 90)) % 4 + 4) % 4, ...lock});
          r.fidelity?.produced(doc, doc.items.length - 1);
          used(sym?.meta, doc.items.at(-1), "Symbol type mapped to a native net flag.");
          used(r.fidelity, doc.items.at(-1), "Net flag redrawn as a native power port."); used(attrRows?.get(at["Global Net Name"] ? "Global Net Name" : "Name"), doc.items.at(-1));
        }
        continue;
      }
      if (sym?.type === "netport") {
        if (netName) { doc.items.push({id: A.id(), kind: "offsheet", x: p[0], y: p[1], text: String(netName), angle, ...lock}); r.fidelity?.produced(doc, doc.items.length - 1); used(r.fidelity, doc.items.at(-1)); used(attrRows?.get(at["Global Net Name"] ? "Global Net Name" : "Name"), doc.items.at(-1)); }
        continue;
      }
      if (!sym) { if (r.fidelity) r.fidelity.omission = "Referenced library symbol is missing."; notes.add("Components whose symbol is not in the project file omitted"); continue; }
      const {geo, text} = proSymbol(sym, notes);
      if (sym.type === "short") {
        const points = geo.pins.map(q => A.world([q.x, q.y], {x: p[0], y: p[1], angle, mirror}).map(r4));
        if (points.length < 2) continue;
        doc.items.push({id: A.id(), kind: "wire", points, ...lock});
        r.fidelity?.produced(doc, doc.items.length - 1);
        used(sym.meta, doc.items.at(-1), "Symbol type mapped to a wire.");
        used(r.fidelity, doc.items.at(-1), "Short symbol redrawn as a wire that joins its nets.");
        continue;
      }
      const ref = String(at.Designator || "U?").replace(/\.\d+$/, ""), value = proText(at.Value ?? at.Name ?? device?.attributes?.Value ?? device?.attributes?.Name ?? device?.title ?? "", at, device);
      const fpName = String(at["Footprint Name"] || library.footprints.get(String(at.Footprint || device?.attributes?.Footprint || ""))?.title || "");
      const def = defs.add({id: A.id(), name: sym.title || symKey, category: "EasyEDA symbols", prefix: ref.replace(/[?\d]+$/, "") || "U", value, symbol: geo, ...drawing(text),
        footprintName: fpName, parameters: {}, sourceName: name}, JSON.stringify([symKey, fpName]));
      const item = /** @type {any} */ ({id: A.id(), kind: "part", def: def.id, ref, value, link: "easyeda-" + ref, pinNets: {}, x: p[0], y: p[1], angle, ...lock});
      if (mirror) item.mirror = true;
      for(const [key,a] of display || []) {
        const field=key==="Designator"?"ref":key===(at.Value!=null?"Value":"Name")?"value":"", font=styleOf.font(a[10]), turn=-minor(a[9]);
        let spot=null;
        if(Number.isFinite(a[7]) && Number.isFinite(a[8])) {
          const q=mm([a[7],a[8]]), local=A.rotate([q[0]-p[0],q[1]-p[1]],-angle);
          spot=[r4(mirror?-local[0]:local[0]),r4(local[1])];
        }
        if(a[5] && a[6] && field==="ref")notes.add(KEY_SHOWN);
        if(!field && a[6] && spot) {
          F().put(item.paramShow ||= {},key,true);
          F().put((item.schPaint ||= {}).parameters ||= {},key,{...textPaint(font,1),angle:r4(norm(turn-angle)),at:spot,text:proText(a[4],at,device),...(a[5]?{caption:key}:{})});
        }
        if(!field)continue;
        if(a[6]!=null)item[field==="ref"?"showRef":"showValue"]=!!a[6];
        if(spot)item[field+"At"]=spot;
        const caption=field==="value" && a[5] && a[6], paint=textPaint(font,turn) || (styleOf.styled(a[10]) || caption) && textPaint(font,1);
        if(paint)(item.schPaint ||= {})[field]={...paint,angle:r4(norm(turn-angle)),...(caption?{caption:key}:{})};
      }
      if (attributesOf(item, at, device, attrRows)) offBoard.push(ref);
      if (geo.parts > 1) item.unit = Math.max(1, Math.min(geo.parts, sym.units?.get(String(r[2])) || +(/(?:^|\.)(\d+)$/.exec(String(r[2] || ""))?.[1] || 1)));
      doc.items.push(item);
      if (r.fidelity) {
        r.fidelity.produced(doc, doc.items.length - 1);
        used(r.fidelity, item);
        used(sym.header, def, "Library metadata supplied a symbol definition.");
        used(sym.meta, def, "Symbol title and type supplied by the project metadata.");
        if (device) used(library.deviceRecords?.get(String(at.Device)), item, "Selected device fields supplied the native component.");
        if (attrRows) {
          const fields = ["Designator", at.Value ? "Value" : "Name", "Footprint Name"];
          if (device) fields.push("Device");
          if (at.Symbol && library.symbols.get(String(at.Symbol)) === sym) fields.push("Symbol");
          for (const key of fields) if (at[key]) used(attrRows.get(key), item, "Attribute applied to the native component.");
        }
      }
    }
    if (offBoard.length) notes.add(OFF_BOARD + offBoard.join(", "));
    notes.add("EasyEDA Pro schematics are read from the published line format; check symbols and net labels");
    return doc;
  }
  // ["ARC", id, start, a point on the arc, end, style] on a sheet or symbol.
  const proArc = r => G().arc3([num(r[2]), num(r[3])], [num(r[4]), num(r[5])], [num(r[6]), num(r[7])], chordIn(U));
  // A pin's type is its "Pin Type" attribute; older files number it in the PIN row.
  const PIN_TYPE = {IN: 0, BI: 1, OUT: 2, PASSIVE: 4, UNDEFINED: 4, POWER: 7};
  // The marks of a pin, as the file writes them.
  const PIN_SHAPE = {NONE: {}, CLOCK: {clock: true}, INVERTED: {inverted: true}, INVERTED_CLOCK: {clock: true, inverted: true}};
  const pinShape = r => String(r[9] || "NONE").trim().toUpperCase().replace(/[ -]/g, "_");
  const pinType = (at, code) => pick(PIN_TYPE, String(at["Pin Type"] || "").toUpperCase(), null) ?? pick(ELECTRIC, code, null);
  // A Pro symbol; ["PART", "<name>.<n>", ...] rows start gate n of a multi-part symbol.
  function proSymbol(sym, notes) {
    const map = p => [r4(p[0] * U), r4(-p[1] * U)], shapes = [], pins = [], text = [], pinAttrs = new Map(), minor = minorNum(notes);
    const partOf = v => { const m = /\.(\d+)$/.exec(String(v || "")); return m ? Math.min(64, +m[1]) : 0; };
    const parts = Math.max(1, ...sym.rows.filter(r => r[0] === "PART").map(r => partOf(r[1])));
    let part = 0;
    const attrSources = sym.reported ? new Map() : null, visible = new Set();
    for (const r of sym.rows) if (r[0] === "ATTR" && r[2]) { if (!pinAttrs.has(String(r[2]))) pinAttrs.set(String(r[2]), Object.create(null)); pinAttrs.get(String(r[2]))[String(r[3])] = r[4];
      if (r[6]) visible.add(String(r[2]) + "\u001f" + r[3]);
      if (attrSources && r.fidelity) attrSources.set(String(r[2]) + "\u001f" + r[3], r.fidelity);
    }
    const styleOf = proStyles(sym.rows, notes), pen = r => styleOf.pen(r[STYLE_AT[r[0]]]);
    const tag = () => parts > 1 && part > 0 ? {part} : {};
    for (const r of sym.rows) F().guard(notes, () => {
      if (r[0] === "PART") { part = partOf(r[1]); if (part) used(r.fidelity); return; }
      const n0 = shapes.length, p0 = pins.length, t0 = text.length;
      if (r[0] === "PIN") {
        // The connection point is required; the length and angle only draw the pin line.
        const c = [num(r[4]), num(r[5])], len = minor(r[6]), a = minor(r[7]) * Math.PI / 180, inner = [c[0] + len * Math.cos(a), c[1] + len * Math.sin(a)];
        const at = pinAttrs.get(String(r[1])) || {}, hot = map(c);
        const shows = (...keys) => keys.some(key => visible.has(String(r[1]) + "\u001f" + key));
        addPin({pins, shapes, text}, {x: hot[0], y: hot[1], number: String(at["Pin Number"] ?? at.NUMBER ?? ""), name: String(at["Pin Name"] ?? at.NAME ?? ""), hidden: r[2]===0, electrical: pinType(at, r[3]) ?? 4, ...PIN_SHAPE[pinShape(r)]},
          map(inner), [-Math.cos(a), Math.sin(a)], shows("Pin Name", "NAME"), shows("Pin Number", "NUMBER"));
      } else if (r[0] === "RECT") {
        shapes.push({kind: "path", style: "body", points: proRect(r).map(map), closed: true, ...pen(r)});
      } else if (r[0] === "TEXT") {
        const c = map([num(r[2]), num(r[3])]), font = styleOf.font(r[6]), turn = r4(norm(-minor(r[4]))), paint = textPaint(font);
        if (r[5]) shapes.push({kind: "text", style: "body", x: c[0], y: c[1], text: String(r[5]), size: font.size, ...(turn && {angle: turn}), ...(paint && {schPaint: {...paint, angle: turn}})});
      } else if (r[0] === "POLY") {
        const a = Array.isArray(r[2]) ? r[2] : [], p = [];
        for (let i = 0; i + 1 < a.length; i += 2) p.push(map([num(a[i]), num(a[i + 1])]));
        if (p.length >= 2) shapes.push({kind: "path", style: "body", points: p, closed: !!r[3], ...pen(r)});
      } else if (r[0] === "CIRCLE") { const c = map([num(r[2]), num(r[3])]); shapes.push({kind: "circle", style: "body", x: c[0], y: c[1], r: r4(num(r[4]) * U), ...pen(r)}); }
      else if (r[0] === "ARC") shapes.push({kind: "path", style: "body", points: proArc(r).map(map), closed: false, ...pen(r), fill: false});
      if (r.fidelity) {
        const target = pins[p0] || shapes[n0];
        if (target) used(r.fidelity, target, r[0] === "PIN" && pinType(pinAttrs.get(String(r[1])) || {}, r[3]) == null ? "Unspecified electrical pin type." : r[0] === "PIN" && !Object.hasOwn(PIN_SHAPE, pinShape(r)) ? "The pin's own shape is not kept." : r[0] === "ARC" ? "Arc sampled into segments." : undefined);
        if (pins[p0] && attrSources) for (const key of ["Pin Number", "NUMBER", "Pin Name", "NAME", "Pin Type"]) used(attrSources.get(String(r[1]) + "\u001f" + key), pins[p0]);
      }
      for (let i = n0; i < shapes.length; i++) Object.assign(shapes[i], tag());
      for (let i = p0; i < pins.length; i++) Object.assign(pins[i], tag());
      for (let i = t0; i < text.length; i++) Object.assign(text[i], tag());
    });
    return {geo: parts > 1 ? {shapes, pins, parts} : {shapes, pins}, text};
  }
  function proLibrary(files, io, evidence) {
    const symbols = new Map(), footprints = new Map();
    let meta = {};
    const pj = [...files.keys()].find(k => /(^|\/)project\.json$/i.test(k));
    if (pj) try { meta = JSON.parse(io.utf8(files.get(pj))); } catch { meta = {}; }
    const metaRecords = evidence && {symbols: new Map(), footprints: new Map(), devices: new Map()};
    if (metaRecords && pj) {
      for (const [field, values] of Object.entries(meta || {})) {
        const group = Object.hasOwn(metaRecords, field) && metaRecords[field];
        const locator = pj + "#$[" + JSON.stringify(field) + "]";
        if (!group || !values || typeof values !== "object") {
          const record = evidence.row("project field", locator);
          if (field === "pcbs" || field === "schematics") used(record, null, "The names of the boards and sheets are kept, in one project.");
          continue;
        }
        for (const key of Object.keys(values)) group.set(key, evidence.row("project " + field, locator + "[" + JSON.stringify(key) + "]"));
      }
    }
    for (const [k, bytes] of files) {
      const m = /(?:^|\/)(SYMBOL|FOOTPRINT)\/([^/]+)\.(esym|efoo)$/i.exec(k);
      if (!m) continue;
      const rows = lines(io.utf8(bytes), evidence, k), key = m[2], header = rows.find(r => r[0] === "HEAD"), head = header?.[1] || {};
      const info = pick((m[1].toUpperCase() === "SYMBOL" ? meta.symbols : meta.footprints), key, null) || {};
      const group = m[1].toUpperCase() === "SYMBOL" ? "symbols" : "footprints";
      const entry = {rows, title: info.title || head.title || key, type: proType(info.type ?? head.symbolType)};
      if (evidence) Object.assign(entry, {reported: true, header: (!info.title && head.title || info.type == null && head.symbolType != null) ? header?.fidelity : null,
        meta: info.title || info.type != null ? metaRecords[group].get(key) : null});
      (m[1].toUpperCase() === "SYMBOL" ? symbols : footprints).set(key, entry);
    }
    const devices = new Map();
    if (meta.devices && typeof meta.devices === "object") for (const [k, v] of Object.entries(meta.devices)) if (v && typeof v === "object") devices.set(k, v);
    return {symbols, footprints, devices, deviceRecords: metaRecords?.devices, pcbs:meta.pcbs, schematics:meta.schematics};
  }
  // Pro symbol types are numbers since 2.x: 2 component, 18 net flag (power/ground), 19 net port, 20 drawing frame,
  // 22 short symbol (joins the nets on its pins).
  const PRO_TYPE = {18: "netflag", 19: "netport", 20: "frame", 22: "short"};
  const proType = t => { const v = String(t ?? "").toLowerCase(); return pick(PRO_TYPE, v, v); };
  const proDevice = (library, id) => id != null && library.devices?.get(String(id)) || null;
  // Pro attribute values may be references to another attribute: "={Manufacturer Part}".
  function proText(v, at, device) {
    const m = /^=\{([^{}]+)\}$/.exec(String(v ?? "").trim());
    if (!m) return String(v ?? "");
    // The Device attribute holds the device's id; its text is the device's name.
    const ref = m[1] === "Device" && device?.title || (at?.[m[1]] ?? device?.attributes?.[m[1]]);
    return ref == null || /^=\{/.test(String(ref)) ? "" : String(ref);
  }

  function standardMetadata(data, scope, doc, evidence) {
    if (!evidence) return;
    for (const key of Object.keys(data)) {
      if (key === "shape" || key === "docType") continue;
      const at = scope + "[" + JSON.stringify(key) + "]";
      if (key === "head") {
        if (data.head && typeof data.head === "object") for (const field of Object.keys(data.head)) if (field !== "docType") evidence.row("header field", at + "[" + JSON.stringify(field) + "]");
      } else if (key === "layers" && Array.isArray(data.layers)) {
        data.layers.forEach((l, i) => {
          const record = evidence.row("layer settings", at + "[" + i + "]");
          if (doc.kind === "pcb" && stdLayer(String(l).split("~")[0])) used(record, null, "Layer identity mapped to a native layer; source styling omitted.");
        });
      } else if (key === "DRCRULE" && data[key] && typeof data[key] === "object") {
        const mapping = {clearance: "clearance", trackWidth: "trackWidth", viaHoleD: "viaDrill"};
        for (const [group, rules] of Object.entries(data[key])) {
          const groupAt = at + "[" + JSON.stringify(group) + "]";
          if (!rules || typeof rules !== "object") { evidence.row("design rule", groupAt); continue; }
          for (const [field, value] of Object.entries(rules)) {
            const record = evidence.row("design rule", groupAt + "[" + JSON.stringify(field) + "]");
            const mm = r4(soft(value, NaN) * U), native = field === "viaHoleDiameter" ? doc.rules?.list?.find(r => r.type === "viaStyle")?.diameterMin : pick(mapping, field, null) && doc.rules?.defaults?.[mapping[field]];
            if (group === "Default" && mm > 0 && native === mm) used(record);
          }
        }
      } else {
        const record = evidence.row("document field", at);
        if (key === "canvas" && doc.kind === "pcb") used(record, null, "Canvas origin used for coordinates; display settings omitted.");
        else if (key === "title" && data.title === doc.name) used(record, doc);
      }
    }
  }
  // ------------------------------------------------------------ entry
  // An edit compares against the geometry the user actually received. Persist the
  // bounded digest on the existing source reference, never a second design model.
  let recordEncoder;
  function fingerprint(item) {
    const canonical=v=>Array.isArray(v)?v.map(canonical):v && typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
    const {id,sourceRecord,...geometry}=item;
    recordEncoder ||= new TextEncoder();
    return WaffleSourceFile.sha256(recordEncoder.encode(JSON.stringify(canonical(geometry))));
  }
  function read(name, bytes, io) {
    const sink=io.fidelity, omissions=new Map(), capture=sink?.captureEasyEDA;
    const observer=capture?{...sink,add(kind,status,ref,reason,count=1){
      sink.add(kind,status,ref,reason,count);
      if(status!=="dropped")return;
      const scope=kind==="archive member"?"@archive":ref.object.includes(".shape[")?ref.object.split(".shape[")[0]:
        /#line \d+$/.test(ref.object)?ref.object.slice(0,ref.object.lastIndexOf("#line ")):
        /^line \d+$/.test(ref.object)?name:null;
      if(!scope)return;
      const key=JSON.stringify([scope,kind,reason]), old=omissions.get(key);
      if(old)old.count+=count;else omissions.set(key,{scope,kind,object:ref.object,reason,count});
    }}:sink;
    const evidence=observer && sourceEvidence(name,observer);
    const result=readDocument(name,bytes,io,evidence,"");
    evidence?.finish();
    if(capture){
      for(const d of result.documents)for(const i of d.items)if(i.sourceRecord)i.sourceRecord+="/"+fingerprint(i);
      capture([...omissions.values()]);
    }
    io.fidelity?.note?.("EasyEDA counts shapes and their nested records, project metadata entries, and Pro records by their original member and line. Format headers and individual style values have no separate rows.");
    return result;
  }
  // The sheets and boards of a V3 or V4 record log. An .eprj3 folder names a sheet or board by its file.
  function readLog(name, members, evidence, notes, defs, documents, sheetIds) {
    const log = WaffleEasyEDALog.documents(members, evidence), of = type => log.documents.filter(d => d.type === type);
    const entries = type => new Map(of(type).map(d => [d.uuid, {rows: d.rows, title: String(d.meta.title || d.uuid), type: proType(d.meta.docType),
      units: d.units, reported: !!evidence, meta: d.record}]));
    const library = {symbols: entries("SYMBOL"), footprints: entries("FOOTPRINT"), devices: new Map(of("DEVICE").map(d => [d.uuid, d.meta])),
      deviceRecords: new Map(of("DEVICE").map(d => [d.uuid, d.record]))};
    if (log.grouped) notes.add(GROUPS, log.grouped);
    const titled = d => !/\.(esch2|epcb2)$/i.test(name) && d.meta.title || F().stem(name);
    for (const d of of("PCB")) documents.push(Object.assign(proBoard(name, d.rows, library, notes, defs, evidence), {name: String(titled(d))}));
    for (const d of of("SCH_PAGE").sort((a, b) => soft(a.meta.zIndex) - soft(b.meta.zIndex))) { documents.push(proSheet(name, d.rows, library, notes, defs, String(titled(d)))); sheetIds.push(d.uuid); }
    if (!documents.length) notes.add("EasyEDA simulation pages, panels and libraries are not imported");
    if (log.unreadable) notes.add("Damaged EasyEDA records were skipped");
  }
  // Split embedded DOCTYPE FOOTPRINT/SYMBOL sections into a per-document library overlay ahead of PCB/SCH.
  function splitProSections(rows, baseLibrary) {
    const sections = []; let cur = null;
    for (const r of rows) {
      if (r[0] === "DOCTYPE") sections.push(cur = {type: String(r[1] || "").toUpperCase(), rows: [r]});
      else (cur || (sections.push(cur = {type: "", rows: []}), cur)).rows.push(r);
    }
    const footprints = new Map(baseLibrary.footprints), symbols = new Map(baseLibrary.symbols), mainRows = [];
    let mainType = "", overlaid = false;
    for (const sec of sections) {
      if (sec.type === "FOOTPRINT" || sec.type === "SYMBOL") {
        const header = sec.rows.find(r => r[0] === "HEAD"), head = header?.[1] || {}, target = sec.type === "FOOTPRINT" ? footprints : symbols;
        const entry = {rows: sec.rows, title: String(head.title || head.uuid || head.id || ""), type: proType(head.symbolType), reported: !!header?.fidelity, header: header?.fidelity || null};
        for (const k of [head.uuid, head.id]) if (k != null && String(k)) { target.set(String(k), entry); overlaid = true; }
      } else { if (!mainType && sec.type) mainType = sec.type; mainRows.push(...sec.rows); }
    }
    return {type: mainType, rows: mainRows, library: overlaid ? {...baseLibrary, footprints, symbols} : baseLibrary};
  }
  // Merge multi-unit EasyEDA Standard symbols spanning multiple sheets into one shared definition.
  function mergeStdMultiUnit(results) {
    const defById = new Map(), groups = new Map();
    for (const r of results) for (const d of r.library || []) defById.set(d.id, d);
    for (const r of results) for (const doc of r.documents || []) if (doc.kind === "schematic" && doc.sourceEncoding === "easyeda-standard")
      for (const item of doc.items || []) if (item.kind === "part" && item.unit >= 1) {
        const def = defById.get(item.def); if (!def?.symbol) continue;
        const k = item.ref + "\u001f" + (def.footprintName || ""); (groups.get(k) || groups.set(k, []).get(k)).push({item, def, owner: r});
      }
    for (const entries of groups.values()) {
      const maxUnit = Math.max(...entries.map(e => e.item.unit));
      if (new Set(entries.map(e => e.def.id)).size < 2 || maxUnit < 2) continue;
      const shapes = [], pins = [], text = [], seen = new Set();
      for (const e of entries.slice().sort((a, b) => a.item.unit - b.item.unit)) {
        const u = e.item.unit; if (seen.has(u)) continue; seen.add(u);
        for (const sh of e.def.symbol.shapes || []) if (!sh.part || sh.part === u) shapes.push({...sh, part: u});
        for (const pin of e.def.symbol.pins || []) if (!pin.part || pin.part === u) pins.push({...pin, part: u});
        for (const t of e.def.schDrawing?.pins || []) if (!t.part || t.part === u) text.push({...t, part: u});
      }
      const merged = {...entries[0].def, id: A.id(), symbol: {shapes, pins, parts: maxUnit}, ...drawing(text)};
      (entries[0].owner.library ||= []).push(merged); defById.set(merged.id, merged);
      for (const e of entries) e.item.def = merged.id;
    }
  }
  function link(results) {
    mergeStdMultiUnit(results);
    for (const r of results) if (r.easyedaProject) {
      const order = Object.entries(r.sheets || {}).sort(([, a], [, b]) => soft(a?.zIndex) - soft(b?.zIndex)), place = new Map(order.map(([uuid], i) => [uuid, i]));
      const places = results.flatMap(x => x.sheetIds || []).map(uuid => place.get(uuid)).filter(at => at != null);
      if (places.some((at, i) => i && at < places[i - 1])) r.notes.push("The sheets keep the order of the selected files. The project's own is " + order.map(([, s]) => String(s?.title)).join(", "));
    }
  }
  function readDocument(name, bytes, io, evidence, member, parsed) {
    const notes = F().notebook(), defs = F().definitions(), documents = [], sheetIds = [];
    const done = () => { const list = notes.list(); for (const d of documents) d.notes = list.slice(); const res = {documents, library: defs.list, notes: list, sheetIds}; mergeStdMultiUnit([res]); return res; };
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      const files = io.unzip(bytes), logs = [...files.keys()].filter(k => /\.epru$/i.test(k)).sort();
      if (logs.length) {
        readLog(name, logs.map(k => ({text: io.utf8(files.get(k)), member: k})), evidence, notes, defs, documents, sheetIds);
        if (evidence) for (const path of files.keys()) if (!logs.includes(path)) evidence.row("archive member", path);
        return done();
      }
      const library = proLibrary(files, io, evidence);
      const docs = [...files.keys()].filter(k => /\.(esch|epcb)$/i.test(k)).sort();
      for (const k of docs) {
        const rawRows = lines(io.utf8(files.get(k)), evidence, k);
        const {rows, library: docLib} = splitProSections(rawRows, library);
        if (/\.epcb$/i.test(k)) {
          const d = proBoard(F().stem(name) + ".epcb", rows, docLib, notes, defs, evidence);
          const title = pick(library.pcbs, F().stem(k), null);
          if (typeof title === "string" && title) d.name = title;
          documents.push(d);
        } else {
          const m = /(?:^|\/)SHEET\/([^/]+)\/(\d+)\.esch$/i.exec(k);
          const info = m && pick(library.schematics, m[1], null);
          const title = Array.isArray(info?.sheets) && info.sheets.find(s => String(s?.id) === m[2])?.name;
          documents.push(proSheet(F().stem(name) + ".esch", rows, docLib, notes, defs, typeof title === "string" && title || F().stem(name) + " " + (documents.filter(d => d.kind === "schematic").length + 1)));
        }
      }
      if (!docs.length) {
        const results=[];
        for (const [path,inner] of files) {
          if (!/\.json$/i.test(path) || /(?:^|\/)project\.json$/i.test(path)) { evidence?.row("archive member",path);continue; }
          // All source documents in a Standard project ZIP share the outer byte and geometry budget.
          if (inner[0]===0x50 && inner[1]===0x4b) throw F().fatal("This EasyEDA archive contains another archive ("+path+"). Nested archives are not opened; extract it first.");
          let data;
          try {data=JSON.parse(io.utf8(inner));} catch { /* optional non-design member */ }
          if (!Array.isArray(data?.schematics) && !["1","3"].includes(String(data?.head?.docType ?? data?.docType))) { evidence?.row("archive member",path);continue; }
          results.push(readDocument(F().baseName(path),inner,io,evidence,path,data));
        }
        if (results.length) { mergeStdMultiUnit(results); return {documents:results.flatMap(r=>r.documents),library:results.flatMap(r=>r.library),notes:[...new Set(results.flatMap(r=>r.notes))]}; }
        throw Error("The EasyEDA project archive contains no schematic or PCB documents.");
      }
      if (evidence) for (const path of files.keys()) {
        if (/\.(esch|epcb)$/i.test(path) || /(?:^|\/)(SYMBOL|FOOTPRINT)\/[^/]+\.(esym|efoo)$/i.test(path) || /(^|\/)project\.json$/i.test(path)) continue;
        evidence.row("archive member", path);
      }
      return done();
    }
    const rawText = parsed ? "" : io.utf8(bytes), text = rawText.trim();
    if (WaffleEasyEDALog.handles(text)) {
      readLog(name, [{text: rawText, member}], evidence, notes, defs, documents, sheetIds);
      return done();
    }
    if (text.startsWith("[")) {
      const rawRows = lines(rawText, evidence, member);
      if (!rawRows.length) throw Error("This is not an EasyEDA Pro document.");
      const {type, rows, library} = splitProSections(rawRows, {symbols: new Map(), footprints: new Map(), devices: new Map()});
      documents.push(type === "PCB" || /\.epcb$/i.test(name) ? proBoard(name, rows, library, notes, defs, evidence) : proSheet(name, rows, library, notes, defs));
      return done();
    }
    let data;
    try { data = parsed || JSON.parse(text); } catch { throw Error("This is not an EasyEDA file (invalid JSON)."); }
    // The index of an .eprj3 folder lists its sheets and boards, which are files of their own.
    if (/\.eprj3$/i.test(name)) return {documents, library: [], notes: [], easyedaProject: true, sheets: data?.profile?.sheets};
    const base = member ? member + "#$" : "$";
    function standard(data, scope, sheet, title) {
      const doc = sheet ? stdSheet(name, data, title, notes, defs, evidence, scope) : stdBoard(name, data, notes, defs, evidence, scope);
      if (!sheet && typeof (title || data.title) === "string" && (title || data.title)) doc.name = title || data.title;
      standardMetadata(data, scope, doc, evidence);
      documents.push(doc);
    }
    if (Array.isArray(data?.schematics)) {
      data.schematics.forEach((s, i) => {
        const d = typeof s.dataStr === "string" ? JSON.parse(s.dataStr) : s.dataStr || s;
        standard(d, evidence && base + ".schematics[" + i + "]" + (s.dataStr ? ".dataStr" : ""), true, s.title || F().stem(name) + " " + (i + 1));
      });
      if (Array.isArray(data.pcbs)) data.pcbs.forEach((p, i) => standard(typeof p.dataStr === "string" ? JSON.parse(p.dataStr) : p.dataStr || p,
        evidence && base + ".pcbs[" + i + "]" + (p.dataStr ? ".dataStr" : ""), false, p.title));
      if (evidence) for (const key of Object.keys(data)) if (key !== "schematics" && key !== "pcbs") evidence.row("project field", base + "[" + JSON.stringify(key) + "]");
      return done();
    }
    const docType = String(data?.head?.docType ?? data?.docType ?? "");
    if (docType === "1") standard(data, base, true, data.title || F().stem(name));
    else if (docType === "3") standard(data, base, false);
    else if (docType === "2" || docType === "4") throw Error("EasyEDA library documents are not imported. Open a schematic or PCB.");
    else throw Error("This JSON file is not an EasyEDA schematic or PCB document.");
    return done();
  }
  // The layer tables the other way, for the writers (export-easyeda-standard.js, export-easyeda-pro.js): a
  // Waffle layer is written as the first EasyEDA layer that reads back as it; inner layer n is inner + n.
  function writeLayers(table, inner, extra) {
    const byName = {...extra};
    for (const [id, name] of Object.entries(table)) byName[name] ??= +id;
    return name => { const m = /^Inner (\d+)$/.exec(name || ""); return byName[name] || (m && +m[1] >= 1 && +m[1] <= 32 ? inner + +m[1] : 0); };
  }
  const tables = {U, MIL, flagBase, partFields: PART_FIELDS, ownName: name => PLAIN_NAME.test(name || "") ? "" : name || "",
    locks: {sheet: SHEET_LOCK, board: BOARD_LOCK, proSheet: SHEET_ROW_LOCK, proBoard: PRO_LOCK}, pinShape: pin => Object.keys(PIN_SHAPE).find(k => !PIN_SHAPE[k].clock === !pin.clock && !PIN_SHAPE[k].inverted === !pin.inverted),
    standardLayer: writeLayers(STD_LAYERS, 20, {Outline: 10}), proLayer: writeLayers(PRO_LAYER, 14, {Outline: 11})};
  return {read, link, svgPath, fingerprint, standardDimensions, tables};
})();
