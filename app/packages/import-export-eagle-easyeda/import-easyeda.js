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
// Professional edition: import-easyeda-pro.js.
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
globalThis.WaffleEasyEDAImport = (() => {
  const A = Waffle, F = () => WaffleImportFormats, G = () => WaffleImportFormats.geom;
  const U = .254, MIL = .0254;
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
  const WHOLE = "A filled region whose holes could not be cut out is filled whole, without its holes, near ";
  const CANCELLED = "The rings of a filled region leave no area between them, so the largest one is filled, near ";
  // The sides of a ring and its extent, whatever its first point, its direction and the points along a side. A finely
  // sampled curve has no corners, so rings of one key are the same ring only when their areas are, within `slack`.
  function ringKey(ring) {
    const points = ring.map(p => p.map(r4)).filter((p, i, a) => !A.same(p, a.at(i - 1))), next = (a, i) => a[(i + 1) % a.length];
    const off = ([x, y], a, b) => Math.abs((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) > 2e-4 * Math.hypot(b[0] - a[0], b[1] - a[1]) || A.same(a, b);
    const corners = points.filter((p, i) => off(p, points.at(i - 1), next(points, i))), reach = [0, 1].flatMap(k => [Math.min, Math.max].map(end => points.map(p => p[k]).reduce((a, b) => end(a, b))));
    return {key: [...corners.map((p, i) => [p.join(), next(corners, i).join()].sort().join(" ")).sort(), ...reach].join("|"), slack: 4e-4 * (reach[1] - reach[0] + reach[3] - reach[2])};
  }
  function regions(rings, notes) {
    const size = ring => Math.abs(G().area(ring)), alike = new Map();
    const list = rings.filter(ring => {
      const {key, slack} = ringKey(ring), same = alike.get(key) || [];
      alike.set(key, [...same, size(ring)]);
      return !same.some(area => Math.abs(area - size(ring)) <= slack);
    });
    if (list.length < 2) return list.map(points => ({points}));
    const edges = ring => ring.map((a, i) => ({kind: "line", a, b: ring[(i + 1) % ring.length]})), closed = ring => [...ring, ring[0]];
    const whole = (ring, why) => { notes.add(why + ring[0].map(r4).join(", ")); return {points: closed(ring)}; };
    const areas = WafflePolygonOverlay.boolean([list], ([winding]) => winding % 2 !== 0, 1e6).map(a => ({outline: a.outline.map(p => p.map(r6)), holes: a.holes.map(h => h.map(p => p.map(r6)))}));
    if (!areas.length) return [whole(list.reduce((a, b) => size(b) > size(a) ? b : a), CANCELLED)];
    return areas.map(({outline, holes}) => {
      if (!holes.length) return {points: closed(outline)};
      const cutouts = holes.map(edges), path = WaffleBoardShapeSources.cutInContours(edges(outline), cutouts);
      if (!path) return whole(outline, WHOLE);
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
    const {proBoard, proSheet, proLibrary, readLog, splitProSections, lines} = WaffleEasyEDAPro;
    const notes = F().notebook(), defs = F().definitions(), documents = [], sheetIds = [];
    const done = () => { const list = notes.list(); for (const d of documents) d.notes = list.slice(); const res = {documents, library: defs.list, notes: list, sheetIds}; mergeStdMultiUnit([res]); return res; };
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      const files = io.unzip(bytes), logs = [...files.keys()].filter(k => /\.epru$/i.test(k)).sort();
      if (logs.length) {
        readLog(name, logs.map(k => ({text: io.utf8(files.get(k)), member: k})), evidence, notes, defs, documents, sheetIds);
        if (evidence) for (const path of files.keys()) if (!logs.includes(path)) evidence.row("archive member", path);
        return done();
      }
      const library = proLibrary(files, io, evidence, notes);
      const docs = [...files.keys()].filter(k => /\.(esch|epcb)$/i.test(k)).sort();
      for (const k of docs) {
        const rawRows = lines(io.utf8(files.get(k)), evidence, notes, k);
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
          try {data=JSON.parse(io.utf8(inner));} catch { /* silent: probe. A member that is not a design is listed below. */ }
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
      const rawRows = lines(rawText, evidence, notes, member);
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
  const tables = {U, MIL, partFields: STANDARD_FIELDS, ownName: name => PLAIN_NAME.test(name || "") ? "" : name || "", locks: {sheet: SHEET_LOCK, board: BOARD_LOCK}, standardLayer: writeLayers(STD_LAYERS, 20, {Outline: 10})};
  const shared = {
    soft, num, norm, minorNum, on, used, outlineSource, finishOutline, textPaint, painted, regions, placed, pick, addPin, rectPath, isCopper, boardRules, namedStack,
    arcItemPoints, usedInnerMax, writeLayers, r4, r6, DASHED, dashed, OFF_BOARD, LOCKS, FILLS, PLAIN_NAME, ASSUMED, INCOMPLETE, ELECTRIC, drawing
  };
  return {read, link, svgPath, fingerprint, standardDimensions, tables, shared};
})();
