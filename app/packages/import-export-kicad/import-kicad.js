"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WaffleKiCadCopper) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/import-export-kicad/kicad-copper.js"); else if (typeof require === "function") require("./kicad-copper.js"); }
if (!globalThis.WaffleSchCurves) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/schematic-authoring/sch-curves.js"); else if (typeof require === "function") require("../schematic-authoring/sch-curves.js"); }
if (!globalThis.WaffleFlexTransfer) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/pcb-stackup/flex-transfer.js"); else if (typeof require === "function") require("../pcb-stackup/flex-transfer.js"); }
// KiCad 6 to 10 importer: .kicad_pcb boards, .kicad_sch sheets and .kicad_pro project
// settings, read from the publicly documented S-expression file format.
// Coordinates are millimetres with Y down in both programs, so points carry over
// unchanged. KiCad angles turn counter-clockwise on screen; Waffle's turn the other
// way, so every angle is negated (the inverse of kicad-export.js).
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");

globalThis.WaffleKiCadImport = (() => {
  const A = Waffle, {all, one, val, num, xy, flag} = WaffleSexpr, KR = globalThis.WaffleKiCadRecords;
  const F = () => WaffleImportFormats, G = () => WaffleImportFormats.geom;
  const isL = Array.isArray;
  const P = p => G().P(p);
  const axis = v => {
    if (typeof v !== "string" || !v.length) return NaN;
    const c = v.charCodeAt(0);
    return (c > 32 && c < 127 || v.trim().length > 0) ? Number(v) : NaN;
  };
  function requiredPoint(tuple) {
    const x = axis(tuple?.[1]), y = axis(tuple?.[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error("A KiCad point needs two numeric coordinates.");
    return [x, y];
  }
  // A stated size must be a length; one the file leaves out has KiCad's default.
  function sizeOf(node, head, fallback) {
    const text = val(node, head);
    if (text === undefined) return fallback;
    const size = Number(text);
    if (!(size >= 0 && size < Infinity)) throw Error("A KiCad " + head + " needs a length.");
    return size;
  }
  const n360 = KR.n360, norm = KR.normAngle, r4 = KR.r4;
  const strokeWidth = KR.strokeWidth, fillOn = KR.fillOn, textSize = KR.textSize, hidden = KR.hidden;
  // KiCad 7+ escapes characters in names and label text ({slash}, {colon}, …) via WaffleKiCadRecords.
  const unescape = KR.unescapeString, plain = KR.plain;
  // The names and texts a record begins with: a word there that reads "locked" or "unlocked" is no mark.
  const NAMES = {__proto__: null, footprint: 1, module: 1, pad: 1, gr_text: 1, gr_text_box: 1, fp_text_box: 1, fp_text: 2, property: 2};
  const marksFrom = node => 1 + (NAMES[node[0]] ?? 0), marked = (node, word) => node.includes(word, marksFrom(node)) || (l => !!l && (l.length === 1 || l[1] === "yes"))(one(node, word));
  // A source lock, in each way KiCad writes one: bare word (KiCad 6-7), "(locked)" or "(locked yes)" (KiCad 8+).
  const lockedOf = node => KR.lockedOf(node, marksFrom(node)), lockFields = node => lockedOf(node) ? {locked: true} : {};
  // KiCad 6-7 write a text's lock as a bare word straight after the token, before the text (and an
  // fp_text's before its type): (gr_text locked "Six" (at ...)). Read once here, so the text stays the
  // text and every reader below sees (locked yes). A text that reads "locked" has no word after it.
  const LEADING_LOCK = {__proto__: null, gr_text: n => typeof n[2] === "string", gr_text_box: n => typeof n[2] === "string",
    fp_text: n => ["reference", "value", "user"].includes(n[2])};
  function leadingLocks(node) {
    for (const k of node) {
      if (!isL(k)) continue;
      if (k[1] === "locked" && LEADING_LOCK[k[0]]?.(k)) { k.splice(1, 1); k.push(["locked", "yes"]); }
      if (k[0] === "footprint" || k[0] === "module") leadingLocks(k);
    }
  }
  const CHILD_LOCK = "Locks on objects inside footprints not kept";
  const childLock = "The source lock state is omitted: an object inside a footprint has no lock of its own.";
  // Board and footprint drawings have solid lines and no hatched fill.
  const dashed = n => { const t = val(one(n, "stroke"), "type"); return typeof t === "string" && !["solid", "default"].includes(t); };
  const reasons = (...list) => list.filter(Boolean).join(" ") || undefined;
  const styleLoss = n => reasons(dashed(n) ? "The dash style is drawn as a solid line." : "", /hatch/.test(val(n, "fill")) ? "The hatched fill is left out: only the outline is drawn." : "");
  // A symbol's graphics have a width, and a fill in the colour of the symbol's body.
  const inkLoss = n => reasons(styleLoss(n), num(one(one(n, "stroke"), "color")?.[4]) > 0 && "The line's own colour is not kept.",
    strokeWidth(n) < 0 && fillOn(n) && "KiCad draws the fill without a line. A line of the default width is drawn.",
    ["outline", "color"].includes(KR.fillType(n)) && "The fill is drawn in the colour of the symbol's body, not in the line's or its own.");
  // A note's list of names, each once.
  const named = (names, most = 20) => { const list = [...new Set(names)]; return list.slice(0, most).join(", ") + (list.length > most ? " and " + (list.length - most) + " more" : ""); };
  const listAt = (map, key) => map.get(key) ?? map.set(key, []).get(key);
  const partsOf = doc => doc.items.filter(i => i.kind === "part");
  const nameOf = id => String(id || "").split(":").pop();
  const linkOf = uuid => "kicad-" + uuid;
  // KiCad 6+ UUIDs and earlier board timestamps identify source objects across revisions.
  // Generated Waffle IDs still belong to the editable copy and avoid collisions on import.
  const isRawSource = v => typeof v === "string" || (ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]");
  function sourceIdFrom(raw, validLower = false) {
    if (!raw) return "";
    if (validLower) return raw;
    return /^[0-9a-f-]{1,64}$/i.test(raw) && /[1-9a-f]/i.test(raw) ? raw.toLowerCase() : "";
  }
  function sourceIdentity(node, path) {
    const id = sourceIdFrom(String(val(node, "uuid") || val(node, "tstamp") || ""));
    if (id) return {kicadSourceId: id};
    if (typeof path === "string" && /^\/[0-9a-f/-]{1,240}$/i.test(path) && /[1-9a-f]/i.test(path)) return {kicadSourceId: "path:" + path.toLowerCase()};
    return {};
  }
  // The newest file format this reader was written against: KiCad 10's sheets (its boards are 20260206).
  const NEWEST = 20260306;
  // Names the records of a file this importer does not know. A newer format alone says nothing about the result.
  function noteUnknown(t, known, version, notes) {
    const heads = t.filter(k => isL(k) && !known(k[0])).map(k => String(k[0]).slice(0, 48));
    if (heads.length) notes.add((version > NEWEST ? "This file was written by a newer KiCad (format " + version + ") than this importer knows. " : "") +
      "Records it does not recognise were skipped: " + named(heads, 8) + ".");
  }
  // KiCad refuses a file with a bare word between its records.
  function requireRecords(t) {
    const word = t.find((k, i) => i && !isL(k) && !k?._kRun);
    if (word !== undefined) throw Error("The file is damaged: " + JSON.stringify(String(word).slice(0, 40)) + " stands between its records.");
  }

  // Source addresses are local to this read. Keep the original ID when present and the
  // S-expression sibling position even when two placements carry the same ID or name.
  function observations(sink, file) {
    if (!sink) return null;
    const places = new WeakMap();
    function children(node, parent = "") {
      let sib = 1;
      for (let i = 1; i < node.length; i++) {
        const c = node[i];
        if (c && c._kRun) { sib += c.count; continue; }
        if (isL(c)) places.set(c, {parent, i: sib});
        sib++;
      }
    }
    // Put together when asked for: a large board has several hundred thousand drawings that nothing asks about.
    function address(node) {
      if (typeof node === "string") return node;
      const place = places.get(node), head = typeof node[0] === "string" ? node[0].slice(0, 48) : "record";
      if (!place) return head;
      const id = val(node, "uuid") || val(node, "tstamp");
      const label = id && typeof id === "string" ? id : ["footprint", "module", "pad", "symbol", "property"].includes(head) && typeof node[1] === "string" ? node[1] : "";
      return (place.parent && place.parent + "/") + head + (label && " " + label.slice(0, 72)) + " #" + place.i;
    }
    function record(kind, status, node, target, reason) {
      const source = {file, object: address(node)};
      if (target && sink.track) sink.track(kind, status, source, target, reason);
      else sink.add(kind, status, source, reason, isL(target) ? target.length : 1);
    }
    function produced(domain, node, items, first) {
      if (!sink.produced) return;
      const source = {file, object: address(node)};
      for (let i = first; i < items.length; i++) sink.produced(domain, source, items[i]);
    }
    return {children, address, record, produced, sink, note: message => sink.note?.(message)};
  }
  // A record that is kept, kept with a loss, or dropped.
  const outcome = (audit, kind, node, target, loss, dropped) => audit.record(kind, dropped ? "dropped" : loss ? "approximated" : "kept", node, dropped ? null : target, dropped || loss || undefined);
  // Nested records may have been decoded before their whole definition is rejected, or
  // before library pairing chooses its actual footprint. Commit their outcomes together.
  function pendingObservations(audit) {
    if (!audit) return null;
    const rows = [];
    return {...audit, record: (kind, status, node, target, reason) => rows.push({kind, status, node: audit.address(node), target, reason}),
      finish(status, reason) {
        for (const row of rows) {
          const override = row.status !== "dropped" && status && status !== "kept";
          audit.record(row.kind, override ? status : row.status, row.node, override ? null : row.target, override ? reason : row.reason);
        }
        rows.length = 0;
      }};
  }
  const BOARD_META = new Set(["version", "generator", "generator_version", "host", "general", "layers", "setup", "net", "net_class", "footprint", "module", "embedded_fonts", "property"]);
  const SHEET_META = new Set(["version", "generator", "generator_version", "uuid", "lib_symbols", "symbol_instances", "sheet_instances", "embedded_fonts"]);
  const FP_META = new Set(["version", "generator", "generator_version", "layer", "at", "uuid", "tstamp", "tedit", "path", "sheetname", "sheetfile",
    "property", "fp_text", "tags", "descr", "attr", "placed", "locked", "net_tie_pad_groups"]);
  const FP_FIELDS = {__proto__: null, reference: "Reference", value: "Value"};
  const SCHEMATIC_KINDS = new Map(Object.entries({symbol: "part", wire: "wire", bus: "bus", junction: "junction", no_connect: "noerc", bus_entry: "busentry",
    label: "netlabel", global_label: "offsheet", hierarchical_label: "port", text: "label", text_box: "textframe", polyline: "graphic", rectangle: "graphic",
    circle: "graphic", arc: "graphic", bezier: "graphic", sheet: "sheetsymbol", image: "image", netclass_flag: "directive", directive_label: "directive",
    rule_area: "rule-area", table: "table", bus_alias: "bus-alias", paper: "page-setting", title_block: "title-block"}));
  const BOARD_KINDS = new Map(Object.entries({segment: "track", arc: "track", via: "via", gr_text: "label", zone: "polygon", dimension: "dimension",
    gr_text_box: "textframe", image: "image", target: "target", table: "table", group: "group", generated: "generated", paper: "page-setting", title_block: "title-block"}));
  const BOARD_GRAPHIC = /^gr_(line|rect|circle|arc|poly|curve)$/, FOOTPRINT_GRAPHIC = /^fp_(line|rect|circle|arc|poly|curve)$/;
  const DIRECTIVE_HEADS = new Set(["netclass_flag", "directive_label"]);
  const malformed = "The source record has missing or invalid geometry.";
  const unsupported = "The KiCad reader does not translate this record.";
  const tessellated = "The curve is represented by straight segments.";
  const roughOpening = "The mask opening is larger than its negative margin makes it.";
  const curved = n => /(?:^|_)(?:bezier|curve|arc)$/.test(n[0]) || !!one(one(n, "pts"), "arc");
  const PAD_FIELDS = new Set(["at", "size", "drill", "layers", "net", "uuid", "tstamp", "roundrect_rratio", "chamfer_ratio", "chamfer", "rect_delta", "options", "primitives",
    "solder_mask_margin", "solder_paste_margin", "solder_paste_margin_ratio", "solder_paste_ratio", "zone_connect", "clearance", "padstack", "backdrill", "tertiary_drill",
    "remove_unused_layers", "keep_end_layers", "zone_layer_connections",
    "thermal_bridge_width", "thermal_gap", "thermal_bridge_angle", "die_length",
    // The symbol's pin name and type, which KiCad copies to the pad.
    "pinfunction", "pintype"]);
  const UNUSED_LANDS = new Set(["remove_unused_layers", "keep_end_layers", "zone_layer_connections"]);
  const THERMAL_FIELDS = new Set(["thermal_bridge_width", "thermal_gap", "thermal_bridge_angle"]);
  const PLACED_ONLY = new Set();
  const unreadFields = (k, library) => k.filter(n => isL(n) && (!PAD_FIELDS.has(n[0]) || library && PLACED_ONLY.has(n[0])) && !(UNUSED_LANDS.has(n[0]) && !marked(k, "remove_unused_layers")));
  function padReason(k, pad, issues, library) {
    if (issues?.length) return issues.join(". ");
    if (!Object.hasOwn(PAD_SHAPES, k[3])) return "The unknown pad shape uses a rectangle.";
    if ((k[3] === "roundrect" || k[3] === "chamfered_rect") && num(val(k, "roundrect_rratio"), 0) > 0 && pad.shape === "custom")
      return "The rounded corners use sampled geometry.";
    if (!["smd", "thru_hole", "np_thru_hole"].includes(k[2])) return "The pad type maps to a native surface pad.";
    if (unreadFields(k, library).length) return "Some pad fields have no native property: " + unreadFields(k, library).map(n => n[0]).join(", ") + ".";
    if (!library && k.some(n => isL(n) && THERMAL_FIELDS.has(n[0])))
      return "Per-pad thermal relief overrides are preserved for KiCad round-trip only and are not applied by Waffle pours.";
    if (k[3] === "custom" && pad.shape !== "custom") return "The source copper primitives were reduced to the pad anchor.";
    if ((k[2] === "thru_hole" || k[2] === "np_thru_hole") && !one(k, "drill")) return "A through-hole pad without a size uses a generated drill.";
  }
  const ioApprox = type => type === "tri_state" || type === "passive" || type && !Object.hasOwn(LABEL_IO, type);

  // A KiCad arc track (start, mid, end) as a native circular path: the arc itself (model.js, the
  // Board Shape convention: degrees counter-clockwise on screen) and the polyline projection that
  // polygon-only tools read. Collinear points are a straight track.
  function trackArc(a, m, b) {
    const arc = G().arcFrom3(a, m, b);
    if (!arc) return {points: [P(a), P(b)]};
    const points = A.arcProjection(arc);
    F().spend(points.length);
    points[0] = P(a);
    points[points.length - 1] = P(b);
    return {points, arc: A.fileArc(arc)};
  }
  // A drawn arc keeps the importer's sampled points and gains the exact arc they follow (model.js pathArc),
  // as the saved project holds it (model.js fileArc).
  // An arc given by its centre and angle (KiCad 5) brings the exact arc; three points are fitted.
  const drawnArc = through => {
    const arc = through && (through.exact || G().arcFrom3(through.a, through.m, through.b));
    return arc ? {arc: A.fileArc(arc)} : {};
  };
  // A symbol arc as the symbol editor holds it (sch-curves.js arc): screen degrees, clockwise from start to end.
  function symbolArc(points, g) {
    if (!g) return {points};
    const f = A.fileArc(g), start = -(f.ccw ? f.end : f.start);
    return {points, arc: {x: f.c[0], y: f.c[1], r: f.r, start, end: start + Math.abs(A.arcSweep(f))}};
  }
  // ------------------------------------------------------------ shared geometry
  // A cubic Bézier as 16 even steps beside its control points relative to the first, sampled by
  // the schematic curve owner so the points always match the curve it recovers (sch-curves.js).
  const bezier = c => c.length === 4 ? WaffleSchCurves.bezierPoints(c, 16) : c;
  function bezierPath(c) {
    if (c.length !== 4) return {points: c};
    return {points: bezier(c).map(P), bezier: {controlPoints: c.map(q => P([q[0] - c[0][0], q[1] - c[0][1]]))}};
  }
  // (pts (xy x y) ... (arc (start) (mid) (end))) -> points.
  function pts(n) {
    const p = one(n, "pts");
    if (!p) return [];
    if (p[1] instanceof Float64Array) {
      const f = p[1], m = f.length >> 1, out = new Array(m);
      F().spend(m);
      for (let i = 0; i < m; i++) out[i] = [f[2 * i], f[2 * i + 1]];
      return out;
    }
    const out = [];
    for (let i = 1; i < p.length; i++) {
      const k = p[i];
      if (!isL(k)) continue;
      if (k[0] === "xy") out.push(requiredPoint(k));
      else if (k[0] === "arc") {
        const a = G().arc3(xy(k, "start"), xy(k, "mid"), xy(k, "end"));
        if (out.length && A.same(out.at(-1), a[0])) a.shift();
        out.push(...a);
      }
    }
    F().spend(out.length);
    return out;
  }
  function ptsP(n) {
    const p = one(n, "pts");
    if (p && p[1] instanceof Float64Array) {
      const f = p[1], m = f.length >> 1, out = new Array(m), r6 = G().r6;
      F().spend(m);
      for (let i = 0; i < m; i++) out[i] = [r6(f[2 * i]), r6(f[2 * i + 1])];
      return out;
    }
    return pts(n).map(P);
  }
  // A rectangle with rounded corners (KiCad 10): its exact edges, and the points they follow.
  function roundedRect(a, b, radius) {
    const [x0, x1] = [a[0], b[0]].sort((p, q) => p - q), [y0, y1] = [a[1], b[1]].sort((p, q) => p - q);
    const r = Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2), k = r * (1 - Math.SQRT1_2);
    const line = (a, b) => ({kind: "line", a, b}), arc = (a, m, b) => ({kind: "arc", a, m, b});
    const edges = [line([x0 + r, y0], [x1 - r, y0]), arc([x1 - r, y0], [x1 - k, y0 + k], [x1, y0 + r]),
      line([x1, y0 + r], [x1, y1 - r]), arc([x1, y1 - r], [x1 - k, y1 - k], [x1 - r, y1]),
      line([x1 - r, y1], [x0 + r, y1]), arc([x0 + r, y1], [x0 + k, y1 - k], [x0, y1 - r]),
      line([x0, y1 - r], [x0, y0 + r]), arc([x0, y0 + r], [x0 + k, y0 + k], [x0 + r, y0])].filter(e => !A.same(e.a, e.b));
    return {edges, points: edges.flatMap(e => e.kind === "line" ? [e.a] : G().arc3(e.a, e.m, e.b).slice(0, -1))};
  }
  // A graphic primitive -> {points, closed, fill, edges?} or {circle:{c,r}} or null.
  // Before KiCad 6 a polygon, and a shape without a line, were filled unsaid.
  function primitive(n) {
    const kind = String(n[0]).replace(/^(fp_|gr_)/, ""), fill = one(n, "fill") ? fillOn(n) : kind === "poly" || !(strokeWidth(n) > 0);
    if (kind === "line") return {points: [requiredPoint(one(n, "start")), requiredPoint(one(n, "end"))], closed: false};
    if (kind === "rect") {
      const a = requiredPoint(one(n, "start")), b = requiredPoint(one(n, "end")), r = num(val(n, "radius"), 0);
      return {...(r > 0 ? roundedRect(a, b, r) : {points: [a, [b[0], a[1]], b, [a[0], b[1]]]}), closed: true, fill};
    }
    if (kind === "circle") {
      const c = requiredPoint(one(n, "center")), e = requiredPoint(one(n, "end"));
      const r = Math.hypot(e[0] - c[0], e[1] - c[1]);
      if (r === 0) { const w = strokeWidth(n); return w > 0 ? {circle: {c, r: w / 2}, fill: true, dot: true} : null; }
      return {circle: {c, r}, fill};
    }
    if (kind === "arc") {
      const s = requiredPoint(one(n, "start")), mid = one(n, "mid"), e = requiredPoint(one(n, "end"));
      if (mid) {
        const m = requiredPoint(mid);
        return {points: G().arc3(s, m, e), closed: false, arc: {a: s, m, b: e}};
      }
      const angle = num(val(n, "angle"));
      if (!angle) return null;
      const r = Math.hypot(e[0] - s[0], e[1] - s[1]);
      if (Math.abs(angle) >= 359.999 && r > 0) return {circle: {c: s, r}, fill: false};
      const a0 = Math.atan2(e[1] - s[1], e[0] - s[0]) * 180 / Math.PI;
      const points = G().arcPoints(s, r, a0, angle);
      // The board's angles are on screen (Y down) and clockwise for a positive angle; the native arc's are counter-clockwise.
      const exact = {kind: "arc", c: P(s), r, start: -a0, end: -(a0 + angle), ccw: angle < 0};
      return {points, closed: false, arc: {a: points[0], m: points[Math.floor(points.length / 2)], b: points.at(-1), exact}};
    }
    if (kind === "poly") { const p = pts(n); return p.length >= 2 ? {points: p, closed: p.length > 2, fill} : null; }
    if (kind === "curve" || kind === "bezier") { const p = pts(n); return p.length ? {...bezierPath(p), closed: false} : null; }
    return null;
  }

  // ------------------------------------------------------------ boards
  // A text's effects as PCB text fields (pcb-text.js): height, font width, stroke width, anchor, mirror and font.
  function textStyle(node) {
    const effects=one(node,"effects"), font=one(effects,"font"), size=one(font,"size"), justify=one(effects,"justify");
    const dimension=(token,fallback)=>{
      const value=num(token);
      return value>0 && value<10000 ? value : fallback;
    };
    const height=dimension(size?.[1],1.27), fontWidth=dimension(size?.[2],height);
    const width=dimension(val(font,"thickness"),0);
    const horizontal=justify?.includes("left")?"left":justify?.includes("right")?"right":"center";
    const vertical=justify?.includes("top")?"top":justify?.includes("bottom")?"bottom":"middle";
    const family=val(font,"face"), spacing=num(val(font,"line_spacing"));
    return {
      size:height, justify:vertical==="middle"&&horizontal==="center"?"center":vertical+"-"+horizontal, mirrored:!!justify?.includes("mirror"),
      ...(fontWidth!==height?{fontWidth}:{}), ...(width?{width}:{}),
      ...(typeof family==="string" && family && family!=="KiCad Font"?{font:"truetype",family}:{strokeFont:"kicad"}),
      ...(flag(font,"italic")?{italic:true}:{}), ...(flag(font,"bold")?{bold:true}:{}),
      ...(spacing>0&&spacing<100?{lineSpacing:spacing*5/3}:{})
    };
  }
  const textUnlocked = node => marked(node,"unlocked") || !!one(node,"at")?.includes("unlocked");
  // Footprint field anchors are local to the placement. The saved board text
  // angle is absolute even for a rotated footprint.
  function boardField(node, field, layers, partAngle) {
    const at=xy(node,"at"), layer=layers.layer(val(node,"layer"));
    if (!at || !layer) return null;
    const {size, justify, mirrored, ...rest} = textStyle(node), sourceAngle=num(one(node,"at")?.[3]);
    return {field, at:P(at), angle:norm(-sourceAngle-partAngle), layer, size, justify, mirrored, upright:!textUnlocked(node), ...rest, ...knockout(node)};
  }
  // Board and footprint text keep the editor's stroke font; a TrueType face is kept by name.
  const shapeStyle = node => { const {strokeFont, size, ...rest} = /** @type {Record<string, any>} */ (textStyle(node)); return rest; };
  // A knockout text is cut out of a filled box (pcb-text.js inverted).
  const knockout = node => one(node, "layer")?.includes("knockout") ? {inverted: true} : {};
  function layerTable(t) {
    const table = (one(t, "layers") || []).filter(isL);
    const inner = table.map(l => l[1]).filter(n => /^In\d+\.Cu$/.test(n)).sort((a, b) => parseInt(a.slice(2)) - parseInt(b.slice(2)));
    const declaredCu = table.map(l => l[1]).filter(n => KR.isKiCadCopperLayer(n));
    const copperNames = declaredCu.length
      ? [...(declaredCu.includes("F.Cu") ? ["F.Cu"] : []), ...inner, ...(declaredCu.includes("B.Cu") ? ["B.Cu"] : [])]
      : ["F.Cu", ...inner, "B.Cu"];
    const map = new Map([["F.Cu", "Top"], ["B.Cu", "Bottom"]]);
    inner.forEach((n, i) => map.set(n, "Inner " + (i + 1)));
    const planes = new Set(table.filter(l => l[2] === "power" && /\.Cu$/.test(l[1])).map(l => map.get(l[1])));
    const key = name => KR.kicadLayerToWaffle(name, {copperMap: map}), read = new Map();
    // The layers whose objects land on each key: two of them can share one (Dwgs.User and Eco1.User).
    const used = new Map();
    const layer = name => {
      let k = read.get(name);
      if (k === undefined) { read.set(name, k = key(name)); if (k) used.set(k, (used.get(k) || new Set()).add(name)); }
      return k;
    };
    // The designer's names of the drawing layers, by native layer: {key: name}. Where the board reads several
    // KiCad layers onto one native layer, all of them are named. ("hide" is an older file's hidden mark.)
    function drawingNames() {
      const own = new Map(table.filter(l => l[2] === "user" && l[3] && l[3] !== "hide" && key(l[3]) !== key(l[1])).map(l => [l[1], String(l[3])]));
      return Object.fromEntries([...used].filter(([k, from]) => /^(Mechanical|Drill drawing)/.test(k) && [...from].some(n => own.has(n)))
        .map(([k, from]) => [k, [...from].map(n => own.get(n) || n).join(" + ")]).filter(([k, name]) => name !== k));
    }
    // The zone fills kept as artwork on each layer.
    const artwork = new Map();
    // The pours, and whether each has reliefs on through-hole pads only (joinPads).
    const pours = new Map();
    // Text on a layer, which may show the layer's own name.
    const text = (written, on) => written.replaceAll("${LAYER}", () => table.find(l => l[1] === on && l[3] !== "hide")?.[3] || on);
    return {key, layer, text, used, artwork, pours, drawingNames, copperNames, planes};
  }
  const isCopper = KR.isWaffleCopperLayer;
  // Wraps a 1-copper-layer stackup in Waffle's settled single-sided representation: a 2-layer master stack
  // with a 1-layer substack ("one") whose region covers the board outline (attached once outline is read).
  function singleLayerStackup(layers, flex) {
    const cu = layers.find(l => l.key), oneKey = cu.key, otherKey = oneKey === "Top" ? "Bottom" : "Top";
    const core = layers.find(l => l.type === "Dielectric") || {type: "Dielectric", name: "dielectric 1", material: flex ? "Polyimide" : "FR4", thickness: flex ? .05 : 1.5, dielectric: "Core"};
    const mask = side => ({type: "Solder Mask", name: side + " Solder", material: "Solder Resist", thickness: .01});
    const topCu = oneKey === "Top" ? {...cu} : {type: "Signal", name: "F.Cu", material: "Copper", thickness: cu.thickness, key: "Top"};
    const botCu = oneKey === "Bottom" ? {...cu} : {type: "Signal", name: "B.Cu", material: "Copper", thickness: cu.thickness, key: "Bottom"};
    return {version: 1, source: "KiCad", layers: [mask("Top"), topCu, {...core}, botCu, mask("Bottom")], drillPairs: [],
      substacks: [{id: "one", name: flex ? "1-layer flex" : "1-layer", flex: !!flex, layers}]};
  }
  // The stackup KiCad gives a board without a saved one: copper and mask at their default thickness, and the
  // rest of the board thickness shared equally by the dielectrics. Two signal layers do without; on more, a
  // layer that nothing is on would be lost (WaffleStackup derives the copper from the objects).
  function defaultStackup(L, thickness) {
    const names = L.copperNames, thick = thickness > 0 ? thickness : 1.6;
    if (names.length === 1) {
      const name = names[0], key = L.key(name), coreT = Math.max(.025, G().r6(thick - .02 - .035));
      const cu = {type: L.planes.has(key) ? "Plane" : "Signal", name, material: "Copper", thickness: .035, key};
      const core = {type: "Dielectric", name: "dielectric 1", material: "FR4", thickness: coreT, dielectric: "Core"};
      const layers = key === "Bottom"
        ? [core, cu, {type: "Solder Mask", name: "Bottom Solder", material: "Solder Resist", thickness: .01}]
        : [{type: "Solder Mask", name: "Top Solder", material: "Solder Resist", thickness: .01}, cu, core];
      return singleLayerStackup(layers, false);
    }
    const gaps = names.length - 1, dielectric = G().r6((thick - .02 - .035 * names.length) / gaps);
    if (!(dielectric > 0) || names.length === 2 && !L.planes.size) return null;
    const mask = side => ({type: "Solder Mask", name: side + " Solder", material: "Solder Resist", thickness: .01});
    const layers = names.flatMap((name, i) => [
      {type: L.planes.has(L.key(name)) ? "Plane" : "Signal", name, material: "Copper", thickness: .035, key: L.key(name)},
      ...(i < gaps ? [{type: "Dielectric", name: "dielectric " + (i + 1), material: "FR4", thickness: dielectric, dielectric: gaps === 1 || i % 2 ? "Core" : "Prepreg"}] : [])]);
    return {version: 1, source: "KiCad", layers: [mask("Top"), ...layers, mask("Bottom")], drillPairs: []};
  }
  const platingOf = stackup => { const name = String(val(stackup, "copper_finish") || ""); return name === "None" ? "" : name.slice(0, 80); };
  function stackupOf(t, L, notes) {
    const st = one(one(t, "setup"), "stackup");
    if (!st) return null;
    const layers = [], usual = (thickness, fallback) => thickness > 0 && thickness < 10 ? thickness : fallback;
    for (const l of all(st, "layer")) {
      const name = l[1], type = String(val(l, "type") || "").toLowerCase();
      // A dielectric of several sheets lists them one after the other, with "addsublayer" between them.
      const cuts = [0, ...l.flatMap((v, i) => v === "addsublayer" ? [i] : []), l.length];
      const [sheet, ...more] = cuts.slice(1).map((end, i) => {
        const part = l.slice(cuts[i], end), dk = num(val(part, "epsilon_r"), NaN), df = num(val(part, "loss_tangent"), NaN);
        return {thick: num(val(part, "thickness"), 0), material: String(val(part, "material") || ""), color: String(val(part, "color") || ""),
          extra: {...(dk >= 1 && dk <= 20 ? {dk} : {}), ...(df >= 0 && df <= 1 ? {df} : {})}};
      });
      const {thick, material, extra} = sheet, side = /^B/.test(name) ? "Bottom" : "Top";
      const color = /silk|solder mask/.test(type) && WaffleStackupMaterials.namedColor(sheet.color, /silk/.test(type));
      if (/silk/.test(type)) layers.push({type: "Overlay", name: side + " Overlay", material: /^not specified$/i.test(material) ? "" : material, thickness: 0, ...(color && {color})});
      else if (/solder mask/.test(type) && /coverlay/i.test(material)) layers.push({type: "Coverlay", name: side + " Coverlay", material, thickness: usual(thick, .0125), ...extra});
      else if (/solder mask/.test(type)) layers.push({type: "Solder Mask", name: side + " Solder", material: material || "Solder Resist", thickness: usual(thick, .01), ...extra, ...(color && {color})});
      else if (type === "copper") {
        const key = L.layer(name);
        if (!isCopper(key)) continue;
        layers.push({type: L.planes.has(key) ? "Plane" : "Signal", name, material: "Copper", thickness: usual(thick, .035), key});
      } else if (type === "core" || type === "prepreg") {
        [sheet, ...more].forEach((s, i) => layers.push({type: "Dielectric", name: name + (i ? " (" + (i + 1) + ")" : ""), material: s.material || "FR4", thickness: usual(s.thick, .1),
          dielectric: type === "prepreg" ? "Prepreg" : "Core", ...s.extra, ...(s.color ? {color: s.color.slice(0, 32)} : {})}));
      } else if (!/solder paste/.test(type)) notes.add("Stackup layer " + name + " (type " + (type || "not given") + (material ? ", material " + material : "") + ") was not imported.");
    }
    const copper = layers.filter(l => l.key);
    if (copper.length < 1) return null;
    WaffleStackup.paint({layers}, {plating: platingOf(st)});
    if (copper.length === 1) {
      const flex = layers.some(l => l.type === "Coverlay" || l.type === "Dielectric" && /polyimide|kapton/i.test(l.material + " " + (l.color || "")));
      // The stack of the whole board shows them too.
      const of = type => Object.fromEntries(layers.filter(l => l.type === type && l.color).map(l => [l.name.split(" ")[0], l.color]));
      return WaffleStackup.paint(singleLayerStackup(layers, flex), {mask: of("Solder Mask"), silk: of("Overlay"), plating: platingOf(st)});
    }
    return {version: 1, source: "KiCad", layers, drillPairs: []};
  }
  // The board's nets by Waffle name, as KiCad stores them ("/A{slash}B"): net classes and custom rules name those.
  // ownClasses: the boards that hold their net classes themselves (KiCad 5).
  const storedNets = new WeakMap(), ownClasses = new WeakSet();
  function netTable(t, notes) {
    const byId = new Map(), stored = new Map(), routedIds = new Set(), routedNames = new Set(), padIdCount = new Map(), padNameCount = new Map();
    const pools = t._kPools, L = pools?.layout;
    const bump = (map, k) => { if (k != null && k !== "") map.set(k, (map.get(k) || 0) + 1); };
    const markRoutedPair = (a, b) => {
      if (a != null) {
        routedIds.add(a);
        if (b == null && !/^\d+$/.test(a)) routedNames.add(a);
      }
      if (b) routedNames.add(b);
    };
    const markRouted = node => {
      const n = one(node, "net");
      if (n) markRoutedPair(n[1] != null ? String(n[1]) : null, n.length >= 3 ? String(n[2] ?? "") : null);
      const nn = val(node, "net_name");
      if (nn) routedNames.add(String(nn));
    };
    for (const k of t) {
      if (!isL(k)) {
        if (pools && k?._kRun && (k._kRun === "segment" || k._kRun === "via")) {
          const isSeg = k._kRun === "segment", u = isSeg ? pools.segsU32 : pools.viasU32, stride = isSeg ? L.segU32 : L.viaU32, off = isSeg ? 2 : 3, strs = pools.strs, none = L.none;
          let prevA = none, prevB = none;
          for (let idx = k.start, end = k.start + k.count; idx < end; idx++) {
            const uo = idx * stride, na = u[uo + off], nb = u[uo + off + 1];
            if (na === none || (na === prevA && nb === prevB)) continue;
            prevA = na; prevB = nb;
            markRoutedPair(strs[na], nb === none ? null : strs[nb]);
          }
        }
        continue;
      }
      const head = k[0];
      if (head === "segment" || head === "arc" || head === "via" || head === "zone" && !one(k, "keepout") || BOARD_GRAPHIC.test(head) && one(k, "net")) {
        markRouted(k);
      } else if (head === "footprint" || head === "module") {
        for (const c of k) {
          if (!isL(c)) continue;
          if (c[0] === "pad") {
            const n = one(c, "net");
            if (n?.[1] != null) {
              bump(padIdCount, String(n[1]));
              if (n.length === 2 && !/^\d+$/.test(String(n[1]))) bump(padNameCount, String(n[1]));
            }
            if (n?.length >= 3 && n[2]) bump(padNameCount, String(n[2]));
          } else if (c[0] === "zone" && !one(c, "keepout")) markRouted(c);
        }
      }
    }
    let written;
    const isWritten = name => {
      if (!written) {
        written = new Set([...all(t, "net"), ...t.filter(isL).flatMap(k => [one(k, "net"), ...all(k, "pad").map(pad => one(pad, "net"))])]
          .map(n => String(n?.at(-1))));
        if (pools) {
          const strs = pools.strs, none = L.none;
          for (const [u, stride, off] of [[pools.segsU32, L.segU32, 2], [pools.viasU32, L.viaU32, 3]]) if (u) {
            for (let o = 0; o < u.length; o += stride) {
              const na = u[o + off], nb = u[o + off + 1];
              if (na !== none) written.add(strs[nb !== none ? nb : na]);
            }
          }
        }
      }
      return written.has(name);
    };
    // Names are unescaped like label text. KiCad gives isolated single pads an
    // "unconnected-(U1-Pad3)" net; strip only truly single-pad unrouted nets so routed fanouts
    // and multi-pin unconnected-(...) nets keep distinct net identity and DRC clearance checks.
    const keepUnconnected = (id, own) => (id != null && (routedIds.has(id) || (padIdCount.get(id) || 0) > 1)) ||
      routedNames.has(own) || (padNameCount.get(own) || 0) > 1;
    const name = (v, id = null) => {
      const own = String(v);
      let net = unescape(v);
      if (/^unconnected-\(/.test(net) && !keepUnconnected(id, own)) return "";
      // Two nets can differ in an escape alone, "/A{slash}B" and "/A/B": the escaped one keeps its stored name.
      if (net !== own && (stored.has(net) ? stored.get(net) !== own : isWritten(net))) {
        notes.add("Net " + JSON.stringify(own) + " keeps its name as KiCad stores it: " + JSON.stringify(net) + " is another net");
        net = own;
      }
      if (!stored.has(net)) stored.set(net, own);
      return net;
    };
    for (const n of all(t, "net")) byId.set(String(n[1]), name(n[2] ?? "", String(n[1])));
    const pair = (a, b) => {
      if (b != null) return name(b, a);
      if (a == null) return "";
      // Digits are a number only in a file with a net table; KiCad 10 writes names alone.
      return byId.has(a) ? byId.get(a) : byId.size && /^\d+$/.test(a) ? "" : name(a, a);
    };
    return Object.assign(n => !n ? "" : n.length >= 3 ? pair(n[1] != null ? String(n[1]) : null, n[2] ?? "") : pair(n[1] != null ? String(n[1]) : null, null), {stored, pair});
  }
  const PAD_SHAPES = KR.PAD_SHAPES_FROM_KICAD;
  const PAD_FILMS = new Map(Object.entries(KR.PAD_FILMS_FROM_KICAD));
  const BOARD_MARGINS = {mask: "pad_to_mask_clearance", paste: "pad_to_paste_clearance", ratio: "pad_to_paste_clearance_ratio"};
  const boardExpansions = new WeakMap();
  function setupMargins(t) {
    const setup = one(t, "setup"), margins = {}, fields = new Set();
    for (const [key, name] of Object.entries(BOARD_MARGINS)) {
      const source = one(setup, name), value = num(source?.[1], NaN);
      if (Math.abs(value) <= 100) { margins[key] = value; fields.add(source); }
    }
    return {margins, fields};
  }
  function restoreRuleOrigins(set, previous = []) {
    const origins = new Map(previous.filter(rule => rule.origin).map(rule => [rule.id, rule.origin]));
    for (const rule of set.list) if (origins.has(rule.id)) rule.origin = origins.get(rule.id);
    return set;
  }
  function applyBoardExpansions(doc, margins) {
    const R = globalThis.WaffleRules;
    if (!R || (margins?.mask === undefined && margins?.paste === undefined)) return false;
    const rules = restoreRuleOrigins(R.migrate(doc.rules), doc.rules?.list), omitted = [];
    for (const rule of rules.list) {
      if (!R.kit.allScope(rule.scope)) continue;
      if (!/^KiCad(Class|Board)-/.test(rule.id)) rule.origin ??= {kind: "default", key: rule.id};
      if (rule.type === "solderMask" && margins.mask !== undefined) {
        rule.expansion = margins.mask;
        if (margins.explicitMask === false) omitted.push(rule);
      }
      if (rule.type === "pasteMask" && margins.paste !== undefined) {
        rule.expansion = margins.paste;
        if (margins.explicitPaste === false) omitted.push(rule);
      }
    }
    doc.rules = rules;
    if (omitted.length) F().importerRules(doc, omitted.map(({origin, ...rest}) => rest));
    return true;
  }
  const dimension = n => typeof n === "number" && n > 0 && n <= 1000 ? F().geom.r6(n) : null;
  const makeRule = (id, name, type, priority, scope, values) => ({id, name, type, priority, scope, scope2: {kind: "all"}, enabled: true, ...values});
  const limit = n => typeof n === "number" && n >= 0 && n <= 1000 ? F().geom.r6(n) : null;
  // KiCad's board-wide hole clearance: the Hole cells of every clearance rule. A net class or custom
  // clearance never reaches a bare hole, so the rule's own gap does not apply there.
  function holeCells(gap) {
    if (gap == null) return null;
    const {clearanceKinds, clearanceKey} = globalThis.WaffleRules;
    return Object.fromEntries(clearanceKinds.filter(k => k.key !== "hole").map(k => [clearanceKey(k.key, "hole"), gap]));
  }
  // The rule book needs one name per rule, whatever its case; KiCad does not.
  function ruleNames(rules) {
    const taken = new Set(rules.map(r => (r.name ?? "").toLowerCase()));
    return base => {
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = base + " (" + n + ")";
      taken.add(name.toLowerCase());
      return name;
    };
  }
  // Waffle's class names are unique whatever their case; KiCad's are not. members: the board's nets of each class.
  // Returns the classes by Waffle name; `members` changes to those names, and the board keeps them by KiCad's (storedClasses).
  const storedClasses = new WeakMap();
  function distinctClasses(board, classes, members, note) {
    const unique = ruleNames([]), names = new Map(), own = F().dict();
    for (const name of Object.keys(classes)) {
      const taken = Object.hasOwn(members, name) ? unique(name) : name, nets = members[name];
      own[taken] = classes[name];
      if (taken === name) continue;
      names.set(name, taken);
      delete members[name];
      members[taken] = nets;
      note("Net class " + JSON.stringify(name) + " is named " + JSON.stringify(taken) + ": another class has its name in other letter case");
    }
    storedClasses.set(board, names);
    return own;
  }
  // One rule per net class and value. KiCad takes each value of a net from the first of its classes that sets it: the
  // lowest priority number, then the name; a class without a priority comes before 0. members: the board's nets of each class.
  // limits: the board-wide minimums its file or project states, which raise every class.
  function setClassRules(doc, classes, members, audit, limits = {}) {
    const R = globalThis.WaffleRules, Q = globalThis.WaffleDesignQueryRecord, defaults = classes.Default;
    const set = R.migrate(F().rulesFrom(defaults, {})), named = ruleNames(set.list), notes = [];
    for (const rule of set.list) rule.origin = {kind: "default", key: rule.id};
    set.netClasses = members;
    const ranked = Object.keys(members).sort((a, b) => (classes[a].priority ?? -1) - (classes[b].priority ?? -1) || (a < b ? -1 : 1));
    const own = name => Q.selector("netclass", name);
    const classRules = (type, label, names, fields) => names.map((name, i) =>
      makeRule("KiCadClass-" + type + "-" + (i + 1), named((label + "_" + name).slice(0, 120).trim()), type, i + 1, own(name), fields(name)));

    // KiCad holds two nets to the larger of their clearances. The larger gaps come first; the classes below Default
    // hold among themselves, above the board-wide rule. A net of several classes answers to the first of them.
    const objects = holeCells(limits.holeClearance), floor = limits.minimumClearance ?? 0;
    const base = set.list.find(r => r.type === "clearance");
    base.gap = Math.max(limit(defaults?.clearance) ?? base.gap, floor);
    const gaps = new Map(ranked.map(name => [name, limit(classes[name].clearance)]).filter(([, gap]) => gap != null).map(([name, gap]) => [name, Math.max(gap, floor)]));
    const smallerFirst = new Map(), held = new Map();
    for (const name of gaps.keys()) for (const net of members[name]) {
      const before = held.get(net);
      if (!before) { held.set(net, [name]); continue; }
      for (const other of before) if (gaps.get(other) < gaps.get(name)) (smallerFirst.get(name) ?? smallerFirst.set(name, new Set()).get(name)).add(other);
      before.push(name);
    }
    const within = name => own(name).source.replace(/^object /, "");
    const scope = source => source.length <= Q.sourceLimit ? Q.create(source) : null;
    const descending = [...gaps.keys()].sort((a, b) => gaps.get(b) - gaps.get(a)), below = descending.filter(name => gaps.get(name) < base.gap);
    const clearances = classRules("clearance", "Clearance", descending, name => ({gap: gaps.get(name)})).filter((rule, i) => {
      const name = descending[i], except = smallerFirst.get(name), peers = below.slice(below.indexOf(name));
      if (except) rule.scope = scope("object where " + within(name) + [...except].map(other => " and not " + within(other)).join(""));
      if (rule.gap < base.gap) rule.scope2 = peers.length === 1 ? own(name) : scope("object where " + peers.map(within).join(" or "));
      if (rule.scope && rule.scope2 !== null) return true;
      notes.push("The clearance of net class " + JSON.stringify(name) + " (" + rule.gap + " mm) was not imported: it meets too many other classes.");
      return false;
    });

    // A class track width is the width new tracks get, which KiCad's DRC never checks: the preferred value.
    // The minimum is the board's own. Without a source width the board-wide rule keeps the importer's default.
    const least = limits.minimumWidth ?? 0, track = width => ({min: least, preferred: Math.max(width, least)});
    const wide = set.list.find(r => r.type === "width");
    if (dimension(defaults?.trackWidth)) Object.assign(wide, track(dimension(defaults.trackWidth)));
    else if (limits.minimumWidth != null) wide.min = least;
    const widths = classRules("width", "Width", ranked.filter(name => dimension(classes[name].trackWidth)), name => track(dimension(classes[name].trackWidth)));

    // Via sizes, each value on its own: a via takes the first rule that states it.
    const viaFields = c => ({diameterPreferred: dimension(c?.viaDiameter), holePreferred: dimension(c?.viaDrill)});
    const sized = c => Object.values(viaFields(c)).some(v => v != null);
    const vias = classRules("viaStyle", "RoutingVias", ranked.filter(name => sized(classes[name])), name => viaFields(classes[name]));
    if (sized(defaults)) vias.push(makeRule("KiCadClass-viaStyle", named("RoutingVias (Default)"), "viaStyle", vias.length + 1, {kind: "all"}, viaFields(defaults)));

    const dpWidth = c => dimension(c?.diffPairWidth), dpGap = c => dimension(c?.diffPairGap);
    const dpFields = c => {
      const wp = dpWidth(c), gp = dpGap(c);
      return {widthMin: wp != null ? Math.min(least, wp) : least, widthPreferred: wp, widthMax: null, gapMin: 0, gapPreferred: gp, gapMax: 1000, maxUncoupled: null};
    };
    const hasDp = c => dpWidth(c) != null || dpGap(c) != null;
    const diffPairs = classRules("diffPairsRouting", "DiffPairs", ranked.filter(name => hasDp(classes[name])), name => dpFields(classes[name]));
    if (hasDp(defaults)) diffPairs.push(makeRule("KiCadClass-diffPairsRouting", named("DiffPairs (Default)"), "diffPairsRouting", diffPairs.length + 1, {kind: "all"}, dpFields(defaults)));

    const boardWide = set.list.filter(r => r.type !== "viaStyle" && !(hasDp(defaults) && r.type === "diffPairsRouting" && R.kit.allScope(r.scope))).map(r => r === base || r === wide ? {...r, priority: 1e4} : r);
    const list = [...clearances, ...widths, ...vias, ...diffPairs, ...boardWide];
    if (objects) for (const rule of list) if (rule.type === "clearance") rule.objects = {...objects};
    F().setClassRules(doc, defaults, {}, audit, restoreRuleOrigins(R.normalize({...set, list}), list));
    applyBoardExpansions(doc, boardExpansions.get(doc));
    return notes;
  }
  // The board-wide limits KiCad checks, in place of Waffle's stock ones: only those the project states. KiCad measures
  // silkscreen to silkscreen, but to a mask opening it only finds an overlap.
  const SILK_CONTACT = .001;
  function boardLimits(board, project) {
    const R = globalThis.WaffleRules, previous = R.migrate(board.rules), limits = project?.limits ?? {};
    const origins = board.rules?.list ?? previous.list.map(r => ({id: r.id, origin: {kind: "default", key: r.id}}));
    const list = previous.list.filter(r => !["holeSize", "holeToHole", "annularRing", "diffPairsRouting"].includes(r.type) || !R.kit.allScope(r.scope) || r.id === "KiCadClass-diffPairsRouting").map(r =>
      r.type === "silkToMask" ? {...r, gap: SILK_CONTACT} : r.type === "silkToSilk" ? {...r, gap: Math.max(limits.silkClearance ?? 0, SILK_CONTACT)} : r);
    const add = (type, name, fields) => {
      if (Object.values(fields).some(v => v > 0)) list.push(makeRule("KiCadBoard-" + type, name, type, 1e4, {kind: "all"}, fields));
    };
    add("holeSize", "KiCad board hole minimum", {min: limits.minimumHole ?? 0, max: null});
    add("holeToHole", "KiCad board hole to hole", {gap: limits.holeToHole ?? 0});
    add("annularRing", "KiCad board annular ring", {min: limits.annularRing ?? 0});
    add("boardOutlineClearance", "KiCad board edge clearance", {gap: limits.edgeClearance ?? 0});
    add("viaStyle", "KiCad board via diameter minimum", {diameterMin: limits.minimumDiameter ?? 0});
    const rules = R.normalize({...previous, list});
    F().importerRules(board, rules.list.filter(r => r.type === "silkToMask" || r.type === "silkToSilk" && !limits.silkClearance));
    board.rules = restoreRuleOrigins(rules, origins);
  }
  const className = s => typeof s === "string" && s.length <= 128 && !!s && s === s.trim() && s !== "__proto__";
  // The layer a routed or drawn object is on, and the solder mask opening KiCad 9 and later write beside a
  // copper one, (layers "F.Cu" "F.Mask"): the object grown by its own margin, else the board's.
  function drawnOn(k, layers, boardMargins) {
    const names = one(k, "layers") || one(k, "layer") || [], copper = names.find(n => /\.Cu$/.test(n));
    const film = copper && names.find(n => /\.Mask$/.test(n)), name = copper ?? names.find((n, i) => i && n !== "knockout");
    return {name, layer: layers.layer(name), ...(film ? {opening: {layer: layers.layer(film), margin: num(val(k, "solder_mask_margin"), boardMargins.mask ?? 0)}} : {})};
  }
  // A stroked copper object holds its opening (pcb-appearance.js traceOpenings). A filled one, or a footprint's
  // circle, has it as the same shape on the mask layer, inset where the margin takes more than its stroke.
  // rough is told where offsetPoly has no exact inset: a very sharp corner, or a shape with a part too thin to
  // inset, which opens as a whole.
  function openMask(item, opening, rough) {
    if (!opening) return [item];
    if (!item.fill && item.points && item.width > 0) return [{...item, maskExpansion: opening.margin}];
    const {net, id, strokeOutline, ...shape} = item, width = r4((item.width || 0) + 2 * opening.margin);
    const opened = more => [item, {...(id ? {id: A.id()} : {}), ...shape, layer: opening.layer, width: Math.max(0, width), ...more}];
    if (width >= 0) return opened(item.fill && item.points && width > 0 ? {strokeOutline: true} : {});
    if (!item.fill) return [item];
    if (!item.points) return item.r + width / 2 > 0 ? opened({r: r4(item.r + width / 2)}) : [item];
    const ends = A.same(item.points[0], item.points.at(-1)), ring = ends ? item.points.slice(0, -1) : item.points;
    const inner = WaffleLandContours.offsetPoly(ring, width / 2);
    if (!inner) return [item];
    let turned = false, off = 0;
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length, [x, y] = ring[i], dx = ring[j][0] - x, dy = ring[j][1] - y, length = Math.hypot(dx, dy);
      if (!length) continue;
      // An edge that turned round has gone from the inset, and its neighbours meet elsewhere.
      if ((inner[j][0] - inner[i][0]) * dx + (inner[j][1] - inner[i][1]) * dy < 0) turned = true;
      for (const p of [inner[i], inner[j]]) off = Math.max(off, Math.abs(Math.abs((p[0] - x) * dy - (p[1] - y) * dx) / length + width / 2));
    }
    if (turned || off > 1e-3) rough();
    return opened(turned ? {} : {points: (ends ? [...inner, inner[0]] : inner).map(P)});
  }
  // A per-side via setting as {top, bottom}: KiCad 10 writes (tenting (front yes) (back no)), KiCad 9 the
  // sides that have it, (tenting front) or (tenting none). A side it leaves out follows the board's.
  function viaSides(node, board = {}) {
    const side = name => {
      if (!node) return undefined;
      const own = one(node, name);
      return own ? {yes: true, no: false}[own[1]] : node.some(isL) ? undefined : node.includes(name);
    };
    return {top: side("front") ?? board.top, bottom: side("back") ?? board.bottom};
  }
  // Via protection: tenting, and covering, plugging, filling and capping as the IPC-4761 type they make.
  const sidesOf = s => s.top && s.bottom ? "both" : s.top ? "top" : s.bottom ? "bottom" : "";
  function viaProtection(node, board) {
    const state = name => ({yes: true, no: false})[val(node, name)] ?? board?.[name] ?? false;
    return {tenting: viaSides(one(node, "tenting"), board?.tenting), covering: viaSides(one(node, "covering"), board?.covering),
      plugging: viaSides(one(node, "plugging"), board?.plugging), filling: state("filling"), capping: state("capping")};
  }
  const VIA_PROTECTION = new Set(["tenting", "covering", "plugging", "filling", "capping"]);
  // Boards before KiCad 9 opened every via with a plot setting, which KiCad reads as the board's tenting.
  function boardViaProtection(t) {
    const setup = one(t, "setup"), open = ["true", "yes"].includes(val(one(setup, "pcbplotparams"), "viasonmask"));
    return viaProtection(setup, open ? {tenting: {top: false, bottom: false}} : undefined);
  }
  function applyViaProtection(via, node, board) {
    const {tenting, covering, plugging, filling, capping} = viaProtection(node, board), cover = sidesOf(covering), plug = sidesOf(plugging);
    const type = filling ? capping ? "VII" : cover ? "VI" : "V" : plug ? cover ? "IV" : "III" : cover ? "II" : "";
    // Waffle tents a via unless told otherwise; a protected via is open unless its tenting says so.
    const tent = Object.fromEntries(Object.entries(tenting).map(([side, on]) => [side, type ? on !== false : on]).filter(([, on]) => on !== undefined));
    if (Object.keys(tent).length) via.tent = tent;
    if (!type) return capping ? "A capped via that is not filled has no IPC-4761 type: the cap is not kept." : "";
    via.ipc4761 = type;
    if (!["V", "VII"].includes(type)) via.ipcSides = type === "III" ? plug : cover;
    return reasons(
      plug && (filling || cover && plug !== cover) || type === "VII" && cover ? "The via's covering, plugging, filling and capping import as IPC-4761 type " + type + ", the nearest one." : "",
      ["II", "IV", "VI"].includes(type) && ["top", "bottom"].some(s => covering[s] && tent[s] === false) ? "A covered via closes the solder mask on that side." : "");
  }
  // KiCad names the last layer a back-drill cuts; Waffle the first one that stays connected.
  function backdrillOf(node, layers) {
    const specs = {};
    for (const drill of [one(node, "backdrill"), one(node, "tertiary_drill")]) {
      const [from, to] = (one(drill, "layers") || []).slice(1), names = layers.copperNames, diameter = num(val(drill, "size"), 0);
      const side = from === "F.Cu" ? "top" : from === "B.Cu" ? "bottom" : "", stop = names[names.indexOf(to) + (side === "top" ? 1 : -1)];
      if (side && stop && names.includes(to) && diameter > 0) specs[side] = {toLayer: layers.key(stop), diameter};
    }
    const sides = Object.keys(specs);
    return !sides.length ? null : sides.length > 1 ? specs : {from: sides[0], ...specs[sides[0]]};
  }
  // The lands of a pad stack by KiCad copper layer: read(node, base) makes each from the layer's own record.
  // "front_inner_back" names F.Cu (the pad itself), Inner and B.Cu; "custom" names each layer.
  function padStackOf(node, layers, base, read) {
    const stack = one(node, "padstack"), mode = val(stack, "mode");
    if (!stack || !["front_inner_back", "custom"].includes(mode)) return null;
    const own = new Map(all(stack, "layer").map(l => [l[1], l]));
    return new Map(layers.copperNames.map(name => {
      const record = own.get(name) || (mode === "front_inner_back" && /^In/.test(name) ? own.get("Inner") : null);
      return [name, record ? read(record, base) : base];
    }));
  }
  const EMPTY_VIA_NODE = Object.freeze(["via"]);
  const fpShapeStyle = (l, pkgLayer) => l === pkgLayer ? "package" : l === "Silk" || l === "Bottom silk" ? "silk" : "body";
  const fastRecordAddr = (head, rawUuid, sibIdx) => head + (rawUuid ? " " + rawUuid.slice(0, 72) : "") + " #" + sibIdx;
  function touchFastFpLayers(run, pools, L) {
    const u = pools.fpLinesU32, strs = pools.strs;
    let last = -1;
    for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
      const id = u[idx];
      if (id !== last) { last = id; L.layer(strs[id]); }
    }
  }
  function materializeFpEntries(entries, pools, side, L) {
    if (!pools) return entries;
    let hasRun = false;
    for (let i = 0; i < entries.length; i++) if (entries[i]._fpRun) { hasRun = true; break; }
    if (!hasRun) return entries;
    const f = pools.fpLinesF64, u = pools.fpLinesU32, strs = pools.strs, stride = pools.layout.fpLineF64, r6 = G().r6;
    const pkgLayer = side === "Bottom" ? "Mechanical 14" : "Mechanical 13";
    const out = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e._fpRun) { out.push(e); continue; }
      const run = e._fpRun;
      for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
        const l = L.layer(strs[u[idx]]);
        if (!l) continue;
        const style = fpShapeStyle(l, pkgLayer), o = idx * stride;
        const ps = [[r6(f[o]), r6(f[o + 1])], [r6(f[o + 2]), r6(f[o + 3])]], width = f[o + 4];
        out.push(style === "package"
          ? {kind: "path", points: ps, style, width, closed: false, fill: false}
          : {kind: "path", points: ps, style, width, layer: l, closed: false, fill: false});
      }
    }
    return out;
  }
  function readFastSegments(run, pools, L, netOf, doc, audit) {
    const f = pools.segsF64, u = pools.segsU32, strs = pools.strs, ly = pools.layout, items = doc.items;
    const fStride = ly.segF64, uStride = ly.segU32, none = ly.none, fLock = ly.locked, fUuid = ly.validUuid;
    let lastLid = none, lastLayer = null, lastNa = none, lastNb = none, lastNet = "";
    for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
      const fo = idx * fStride, uo = idx * uStride;
      const lid = u[uo + 1], na = u[uo + 2], nb = u[uo + 3], uid = u[uo + 4], fl = u[uo + 5];
      if (lid !== lastLid) { lastLid = lid; lastLayer = L.layer(strs[lid]); }
      if (na !== lastNa || nb !== lastNb) { lastNa = na; lastNb = nb; lastNet = na === none ? "" : netOf.pair(strs[na], nb === none ? null : strs[nb]); }
      const rawUuid = uid === none ? "" : strs[uid], srcId = sourceIdFrom(rawUuid, (fl & fUuid) !== 0);
      /** @type {Record<string, any>} */
      const item = {id: A.id()};
      if (srcId) item.kicadSourceId = srcId;
      item.kind = "track";
      item.points = [[f[fo], f[fo + 1]], [f[fo + 2], f[fo + 3]]];
      item.layer = lastLayer;
      item.width = f[fo + 4];
      item.net = lastNet;
      if (fl & fLock) item.locked = true;
      const first = items.length;
      items.push(item);
      if (audit) {
        const addr = fastRecordAddr("segment", rawUuid, u[uo]);
        audit.record("track", "kept", addr, item);
        audit.produced("pcb", addr, items, first);
      }
    }
  }
  function readFastVias(run, pools, L, netOf, viaDefaults, doc, audit) {
    const f = pools.viasF64, u = pools.viasU32, strs = pools.strs, ly = pools.layout, items = doc.items;
    const fStride = ly.viaF64, uStride = ly.viaU32, none = ly.none, fLock = ly.locked, fMicro = ly.micro, fUuid = ly.validUuid;
    let lastNa = none, lastNb = none, lastNet = "";
    for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
      const fo = idx * fStride, uo = idx * uStride;
      const laId = u[uo + 1], lbId = u[uo + 2], na = u[uo + 3], nb = u[uo + 4], uid = u[uo + 5], fl = u[uo + 6];
      if (na !== lastNa || nb !== lastNb) { lastNa = na; lastNb = nb; lastNet = na === none ? "" : netOf.pair(strs[na], nb === none ? null : strs[nb]); }
      const rawUuid = uid === none ? "" : strs[uid], srcId = sourceIdFrom(rawUuid, (fl & fUuid) !== 0);
      /** @type {Record<string, any>} */
      const v = {id: A.id(), kind: "via", x: f[fo], y: f[fo + 1], diameter: f[fo + 2], drill: f[fo + 3], layer: "Multi", net: lastNet};
      if (fl & fLock) v.locked = true;
      if (srcId) v.kicadSourceId = srcId;
      const a = laId === none ? null : L.layer(strs[laId]), b = lbId === none ? null : L.layer(strs[lbId]);
      const through = (a === "Top" || b === "Top") && (a === "Bottom" || b === "Bottom");
      if (isCopper(a) && isCopper(b) && !through) { v.fromLayer = a; v.toLayer = b; }
      if (fl & fMicro) v.microvia = true;
      const loss = applyViaProtection(v, EMPTY_VIA_NODE, viaDefaults);
      const first = items.length;
      items.push(v);
      if (audit) {
        const addr = fastRecordAddr("via", rawUuid, u[uo]);
        outcome(audit, "via", addr, v, loss);
        audit.produced("pcb", addr, items, first);
      }
    }
  }
  const FP_HASH_BUF = new Int32Array(7);
  function hashFpEntries(entries, shapeTotal, pools) {
    const fnv = WaffleGeometry.fnv1a, f = pools?.fpLinesF64, stride = pools?.layout.fpLineF64 || 5, r6 = G().r6, b = FP_HASH_BUF;
    let h = fnv([shapeTotal]);
    for (let i = 0; i < entries.length; i++) {
      const s = entries[i];
      if (s._fpRun) {
        const run = s._fpRun;
        b[0] = 1; b[2] = 2;
        for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
          const o = idx * stride;
          b[1] = f[o + 4] * 1e4 | 0;
          b[3] = r6(f[o]) * 1e4 | 0; b[4] = r6(f[o + 1]) * 1e4 | 0;
          b[5] = r6(f[o + 2]) * 1e4 | 0; b[6] = r6(f[o + 3]) * 1e4 | 0;
          h = fnv(b, h);
        }
        continue;
      }
      const k = s.kind === "path" ? 1 : s.kind === "circle" ? 2 : 3;
      if (k === 1 && s.points) {
        const ps = s.points;
        if (ps.length === 2) {
          b[0] = 1; b[1] = s.width * 1e4 | 0; b[2] = 2;
          b[3] = ps[0][0] * 1e4 | 0; b[4] = ps[0][1] * 1e4 | 0;
          b[5] = ps[1][0] * 1e4 | 0; b[6] = ps[1][1] * 1e4 | 0;
          h = fnv(b, h);
        } else {
          h = fnv([1, s.width * 1e4 | 0, ps.length], h);
          for (let j = 0; j < ps.length; j++) h = fnv([ps[j][0] * 1e4 | 0, ps[j][1] * 1e4 | 0], h);
        }
      } else h = fnv([k, s.width * 1e4 | 0], h);
    }
    return h;
  }
  function sameFpEntries(existing, entries, shapeTotal, pools, side, L) {
    if (existing.length !== shapeTotal) return false;
    const f = pools?.fpLinesF64, u = pools?.fpLinesU32, strs = pools?.strs, stride = pools?.layout.fpLineF64 || 5, r6 = G().r6;
    const pkgLayer = side === "Bottom" ? "Mechanical 14" : "Mechanical 13";
    let si = 0, lastLid = -1, lastLayer, lastStyle;
    for (let i = 0; i < entries.length; i++) {
      const y = entries[i];
      if (y._fpRun) {
        const run = y._fpRun;
        for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
          const lid = u[idx];
          if (lid !== lastLid) {
            lastLid = lid;
            const l = L.layer(strs[lid]);
            lastStyle = fpShapeStyle(l, pkgLayer);
            lastLayer = lastStyle === "package" ? undefined : l;
          }
          const x = existing[si++], o = idx * stride;
          if (!x || x.kind !== "path" || x.style !== lastStyle || x.layer !== lastLayer || x.width !== f[o + 4] ||
              x.closed !== false || x.fill !== false || x.strokeOutline || x.arc || x.bezier ||
              x.maskExpansion !== undefined || x.net !== undefined || x.keepout || x.cutout ||
              !x.points || x.points.length !== 2 ||
              x.points[0][0] !== r6(f[o]) || x.points[0][1] !== r6(f[o + 1]) ||
              x.points[1][0] !== r6(f[o + 2]) || x.points[1][1] !== r6(f[o + 3])) return false;
        }
        continue;
      }
      const x = existing[si++];
      if (x === y) continue;
      if (!x || x.kind !== y.kind || x.style !== y.style || x.layer !== y.layer || x.width !== y.width ||
          x.closed !== y.closed || x.fill !== y.fill) return false;
      if (x.kind === "path" && !x.arc && !y.arc && !x.bezier && !y.bezier && !x.strokeOutline && !y.strokeOutline &&
          x.maskExpansion === y.maskExpansion && x.net === y.net && !x.keepout && !y.keepout && !x.cutout && !y.cutout) {
        const px = x.points, py = y.points;
        if (!px || !py || px.length !== py.length) return false;
        for (let j = 0; j < px.length; j++) if (px[j][0] !== py[j][0] || px[j][1] !== py[j][1]) return false;
      } else if (JSON.stringify(x) !== JSON.stringify(y)) return false;
    }
    return si === existing.length;
  }
  function footprintDefinitions() {
    const byBucket = new Map(), list = [];
    return {
      list,
      add(def, idKey, about, footprint, shapeEntries, shapeTotal, pools, side, L) {
        const {shapes, ...meta} = footprint;
        const entries = shapeEntries ?? shapes, total = shapeEntries ? shapeTotal : shapes.length;
        const bucketKey = JSON.stringify([idKey, about, meta]) + "\0" + total + "\0" + hashFpEntries(entries, total, pools);
        let bucket = byBucket.get(bucketKey);
        if (bucket) {
          for (let i = 0; i < bucket.length; i++) if (sameFpEntries(bucket[i].footprint.shapes, entries, total, pools, side, L)) return bucket[i];
          if (shapeEntries) footprint.shapes = materializeFpEntries(shapeEntries, pools, side, L);
          bucket.push(def);
        } else {
          if (shapeEntries) footprint.shapes = materializeFpEntries(shapeEntries, pools, side, L);
          byBucket.set(bucketKey, [def]);
        }
        list.push(def);
        return def;
      }
    };
  }
  // text: the file (string or Uint8Array), or an already parsed tree (library-import-kicad.js wraps a .kicad_mod footprint).
  function readBoard(name, text, sink, libraryFootprint = false, audit = observations(sink, name)) {
    const t = isRawSource(text) ? WaffleSexpr.parse(text, {pts: true, pcb: true}) : text;
    const pools = t._kPools;
    leadingLocks(t);
    if (t[0] !== "kicad_pcb") throw Error("This is not a KiCad board (kicad_pcb).");
    requireRecords(t);
    audit?.children(t);
    const version = num(val(t, "version"), 0), notes = F().notebook(), defs = footprintDefinitions();
    if (version && version < 20211014) notes.add("This board predates KiCad 6 (format " + version + "). It was read with the KiCad 6 rules; check the result.");
    noteUnknown(t, head => BOARD_META.has(head) || BOARD_KINDS.has(head) || BOARD_GRAPHIC.test(head), version, notes);
    // The drawings whose mask opening is not exactly their shape inset by their margin.
    const roughOpenings = new Set();
    const doc = A.sheet("pcb", F().stem(name));
    doc.sourceName = name;
    if (!libraryFootprint) doc.layerConvention = "kicad";
    const L = layerTable(t), netOf = netTable(t, notes), edges = [];
    storedNets.set(doc, netOf.stored);
    const maskWeb = num(val(one(t, "setup"), "solder_mask_min_width"), 0);
    if (maskWeb > 0) notes.add("The minimum solder mask web (" + maskWeb + " mm) was not imported. KiCad joins mask openings that are closer; Waffle plots each one");
    titleBlocks.set(doc, titleBlock(t));
    const edgeSources = audit && [], storedFills = audit && new WeakMap();
    const thickness = num(val(one(t, "general"), "thickness"), NaN);
    if (thickness > 0 && thickness < 20) doc.thickness = thickness;
    const saved = stackupOf(t, L, notes), stack = saved || !libraryFootprint && defaultStackup(L, doc.thickness);
    if (stack) doc.stackup = stack;
    if (!saved && doc.thickness) notes.add("The file gives the board thickness (" + thickness + " mm) but no layer stack, so the thickness of each layer is assumed. Set them in the Layer stack manager");
    const {margins, fields: marginFields} = setupMargins(t), viaDefaults = boardViaProtection(t);
    // The pads of each net, as joinPads reads them, and the clearances of each part's pads (padClearanceRules).
    const padsOf = new Map(), clearances = new Map(), zoneConnect = node => { const v = val(node, "zone_connect"); return v == null ? undefined : num(v); };
    // Vias and placed footprints that request remove_unused_layers wait until board copper and zones are read.
    const unusedVias = [], deferredFootprints = [], pendingFootprints = new Map();
    const zoneLayersOf = node => {
      const zlc = one(node, "zone_layer_connections");
      return zlc ? new Set(zlc.slice(1).flatMap(l => KR.expandLayerWildcard(String(l), L.copperNames)).map(L.key).filter(isCopper)) : null;
    };
    function commitFootprint({fp, item, fpName, fpId, about, footprint, attrs, children, pads, shapeEntries, shapeTotal, side}) {
      const shared = defs.add({id: A.id(), name: fpName, category: "KiCad footprints", prefix: item.ref.match(/^[A-Za-z#]+/)?.[0] || "U",
        value: fpName, footprint, layerConvention: "kicad", sourceName: name, ...about}, libraryFootprint ? fpName : fpId, about, footprint, shapeEntries, shapeTotal, pools, side, L);
      item.def = shared.id;
      if (audit) {
        // What a footprint says that the model does not hold, named on its own record.
        const throughHole = pads.some(p => p.layer === "Multi" && p.plated !== false);
        const exemptions = ["allow_missing_courtyard", "allow_soldermask_bridges"].filter(a => attrs.includes(a));
        const why = reasons(
          attrs.includes("smd") && throughHole || attrs.includes("through_hole") && !throughHole ? "The footprint type (" + (throughHole ? "smd" : "through_hole") +
            ") is not kept: Waffle takes it from the pads." : "",
          attrs.includes("exclude_from_pos_files") && !attrs.includes("exclude_from_bom") ? "The exclusion from position files is not kept: the footprint is in the pick-and-place file." : "",
          libraryFootprint && item.dnp ? "The do-not-populate mark of a library footprint is not kept." : "",
          exemptions.length ? "KiCad DRC exemptions are not kept (" + exemptions.join(", ") + ")." : "",
          marked(fp, "placed") ? "KiCad's placed mark is not kept." : "");
        if (libraryFootprint) { if (why) audit.record("footprint-setting", "approximated", fp, null, why); }
        else {
          outcome(audit, "part", fp, item, why);
          audit.produced("pcb", fp, [item], 0);
        }
        // A large board has several hundred thousand footprint drawings: those kept as they are share their footprint's address.
        const kept = {label: [], graphic: []};
        for (const child of children) {
          if (child.fastShapeCount) {
            for (let i = child.fastShapeStart, end = i + child.fastShapeCount; i < end; i++) kept.graphic.push(shared.footprint.shapes[i]);
            continue;
          }
          const {k} = child;
          if (k[0] === "pad") {
            const pad = shared.footprint.pads[child.padIndex];
            outcome(audit, "pad", k, pad, pad && reasons(padReason(k, pad, child.padIssues, libraryFootprint), lockedOf(k) && childLock), !pad && (child.padIssues?.join(". ") || malformed));
            if (pad) {
              const extra = unreadFields(k, libraryFootprint);
              if (extra.length) {
                audit.children(k, audit.address(k));
                for (const field of extra) audit.record("pad-field", "dropped", field, null, "This source field has no native pad property.");
              }
            }
          } else {
            const target = shared.footprint.shapes[child.shapeIndex];
            const reason = reasons(curved(k) && !target.arc && !target.bezier ? tessellated : "", styleLoss(k), roughOpenings.has(k) ? roughOpening : "", lockedOf(k) ? childLock : "");
            const kind = target.kind === "text" ? "label" : "graphic";
            if (reason) audit.record(kind, "approximated", k, target, reason);
            else kept[kind].push(target);
          }
        }
        for (const [kind, targets] of Object.entries(kept)) if (targets.length) audit.record(kind, "kept", fp, targets);
      }
      if (!libraryFootprint) fp.length = 1; // Read: most of a large board's tree.
    }
    function edge(prim, map = p => p) {
      if (!prim) return;
      if (prim.circle) edges.push({kind: "circle", c: map(prim.circle.c), r: prim.circle.r});
      else if (prim.arc) edges.push({kind: "arc", a: map(prim.arc.a), m: map(prim.arc.m), b: map(prim.arc.b)});
      else if (prim.edges) edges.push(...prim.edges.map(e => ({...e, a: map(e.a), b: map(e.b), ...(e.m ? {m: map(e.m)} : {})})));
      else if (prim.closed) { const p = prim.points.map(map); edges.push({kind: "path", points: [...p, p[0]]}); }
      else edges.push({kind: "path", points: prim.points.map(map)});
    }

    // Footprints (KiCad 6+ "footprint"; "module" in older files written by KiCad 6 converters).
    for (const fp of [...all(t, "footprint"), ...all(t, "module")]) {
      audit?.children(fp, audit.address(fp));
      const children = audit && [];
      const at = one(fp, "at"), position = at ? F().guard(notes, () => requiredPoint(at)) : [0, 0];
      if (!position) {
        if (!libraryFootprint) audit?.record("part", "dropped", fp, null, malformed);
        continue;
      }
      const [x, y] = position, ka = num(at?.[3]);
      // KiCad's -90 and 270 are one turn: read in [-180, 180) as KiCad writes it, a board written back
      // reads the same (a turn added or taken off is rounded back to the source's digits).
      const turned = ka > 180 ? +(ka - 360).toFixed(9) : ka < -180 ? +(ka + 360).toFixed(9) : ka;
      const side = val(fp, "layer") === "B.Cu" ? "Bottom" : "Top", angle = -turned || 0;
      const pathV = val(fp, "path"), identity = sourceIdentity(fp, pathV);
      /** @type {Record<string, any> & {x: number, y: number}} */
      const item = {id: A.id(), kind: "part", def: "", ref: "", value: "", x, y, angle, layer: side, link: "", pinNets: {}, ...lockFields(fp), ...identity};
      const fpName = nameOf(fp[1]) || "Footprint", shapes = [], pads = [], unusedPads = [], fpMargins = localMargins(fp, version), fpConnect = zoneConnect(fp), ownClearances = F().dict();
      let shapeTotal = 0;
      const toLocal = p => A.rotate([p[0] - x, p[1] - y], -angle);
      item.link = pathV ? linkOf(String(pathV).split("/").filter(Boolean).pop()) : identity.kicadSourceId ? "kicad-footprint-" + identity.kicadSourceId : A.id();
      if (pathV) item.kicadPath = String(pathV);
      const fields = F().dict();
      for (const p of all(fp, "property")) fields[p[1]] = p;
      for (const p of all(fp, "fp_text")) if (FP_FIELDS[p[1]]) fields[FP_FIELDS[p[1]]] = ["property", ...p.slice(1)];
      const refN = fields.Reference, valN = fields.Value;
      item.ref = String(refN?.[2] ?? "");
      item.value = String(valN?.[2] ?? "");
      const sourceFields = [["ref",refN],["value",valN]], fieldLabels = new Map();
      for (const [field,node] of sourceFields) {
        if (!node) continue;
        const isHidden=hidden(node);
        if (isHidden) item[field==="ref"?"showRef":"showValue"]=false;
        const at=xy(node,"at");
        if (at) item[field==="ref"?"refAt":"valueAt"]=P(at);
        const label=boardField(node,field,L,angle);
        if (!label) continue;
        fieldLabels.set(field,label);
        item.boardLabels ||= [];
        if (isHidden) (item.hiddenBoardLabels ||= []).push(label);
        else item.boardLabels.push(label);
      }
      const params = {};
      for (const [k, p] of Object.entries(fields)) if (!["Reference", "Value", "Footprint", "Datasheet", "Description"].includes(k) && typeof p[2] === "string" && p[2]) F().put(params, k, p[2]);
      // Footprint attributes the model holds: do not populate, out of the BOM, and "Board only" (not in
      // the schematic) as the KiCad footprint library import keeps it (library-import-kicad.js).
      const attrs = (one(fp, "attr") || []).slice(1).map(String);
      if (attrs.includes("dnp")) item.dnp = true;
      if (attrs.includes("exclude_from_bom") || attrs.includes("virtual")) item.excludeFromBOM = true; // KiCad 5's "virtual"
      if (attrs.includes("board_only") && !Object.hasOwn(params, "Board only")) F().put(params, "Board only", "yes");
      if (Object.keys(params).length) item.parameters = params;
      function readFootprintItem(k, padNotes) {
        const head = k[0];
        if (head === "pad") {
          const start = pads.length, read = readPad(k, ka, padNotes, netOf, fpMargins, margins, version, L, libraryFootprint), [{number, net} = {}] = read, connect = zoneConnect(k);
          if (!libraryFootprint && k[2] === "thru_hole" && read.length && flag(k, "remove_unused_layers")) {
            unusedPads.push({padIndex: start, keepEnd: flag(k, "keep_end_layers"), zoneLayers: zoneLayersOf(k)});
          }
          for (const [i, pad] of read.entries()) if (pad.net) {
            listAt(padsOf, pad.net).push({part: item, index: pads.length + i, number: pad.number, layer: pad.layer, drilled: k[2] === "thru_hole", own: connect !== undefined, connect: connect ?? fpConnect});
          }
          const clearance = localMargins(k, version).clearance ?? fpMargins.clearance ?? 0;
          for (const pad of read) if (pad.layer === "Multi" || isCopper(pad.layer)) ownClearances[pad.number] = (ownClearances[pad.number] ?? clearance) === clearance ? clearance : NaN;
          pads.push(...read);
          // A placed pad's net is its number's.
          if (number && net && (item.pinNets[number] ?? net) !== net) padNotes.add("Pads of one number on different nets take the last pad's net (" + (item.ref || fpName) + " pad " + number + ")");
          if (number && net) F().put(item.pinNets, number, net);
        } else if (FOOTPRINT_GRAPHIC.test(head)) {
          const {name: ln, layer: l, opening} = drawnOn(k, L, margins), prim = primitive(k);
          if (!prim) return;
          if (ln === "Edge.Cuts") { edge(prim, p => A.world(p, item)); return; }
          if (!l) { notes.add("Footprint graphics on unsupported layer " + ln + " omitted"); return; }
          const width = prim.dot ? 0 : strokeWidth(k), style = fpShapeStyle(l, side === "Bottom" ? "Mechanical 14" : "Mechanical 13");
          const layer = style === "package" ? {} : {layer: l};
          shapes.push(...openMask(prim.circle ? {kind: "circle", x: r4(prim.circle.c[0]), y: r4(prim.circle.c[1]), r: r4(prim.circle.r), width, style, ...layer, ...(prim.fill ? {fill: true} : {})} :
            {kind: "path", points: prim.points.map(P), ...drawnArc(prim.arc), ...("bezier" in prim && prim.bezier ? {bezier: prim.bezier} : {}), style, width, ...layer, closed: !!prim.closed, fill: !!prim.fill,
            ...(prim.fill && prim.closed && width > 0 ? {strokeOutline:true} : {})}, opening, () => roughOpenings.add(k)));
        } else if (head === "fp_text" && k[1] === "user" || head === "property" && !["Reference", "Value"].includes(k[1])) {
          const ln = val(k, "layer"), l = L.layer(ln), p = xy(k, "at");
          if (!l || !p || hidden(k)) return;
          // KiCad 5 wrote a footprint's own fields as %R and %V; KiCad reads them as ${REFERENCE} and ${VALUE}.
          const original = ({"%R": "${REFERENCE}", "%V": "${VALUE}"})[k[2]] || String(k[2] || "");
          // Text that names the footprint's fields (${REFERENCE}, ${VALUE}, ${MPN}) stays as written and shows
          // the part's values as they change (Waffle.partText). textVariables fills in the others.
          const txt = original === "${REFERENCE}" ? ".Designator" : original === "${VALUE}" ? ".Comment" : L.text(original, ln);
          if (!txt) return;
          shapes.push({kind: "text", x: r4(p[0]), y: r4(p[1]), text: txt, size: textSize(k),
            angle: r4(norm(-num(one(k, "at")?.[3]) - angle)), layer: l, style: "silk", ...shapeStyle(k), ...knockout(k), ...(textUnlocked(k) ? {upright: false} : {})});
        } else if (head === "fp_text_box" || head === "dimension") notes.add("Footprint text boxes and dimensions omitted");
        else if (head === "zone") { readZone(k, doc, L, netOf, notes, storedFills, libraryFootprint); notes.add("Footprint-owned zones became board-level pours or keepouts; they do not move with their footprint"); }
      }
      const models = KR.readModels(all(fp, "model"));
      for (const k of fp) {
        if (!isL(k)) {
          if (pools && k?._kRun === "fp_line") {
            touchFastFpLayers(k, pools, L);
            shapes.push({_fpRun: k});
            if (children) children.push({fastShapeStart: shapeTotal, fastShapeCount: k.count});
            shapeTotal += k.count;
          }
          continue;
        }
        const padIndex = pads.length, beforeEntries = shapes.length, shapeIndex = shapeTotal, first = audit && doc.items.length, beforeEdge = audit && edges.length;
        let padIssues;
        F().guard(notes, () => readFootprintItem(k, audit && k[0] === "pad" ? {add: message => {
          (padIssues ||= []).push(message);
          notes.add(message);
        }} : notes));
        const addedShapes = shapes.length - beforeEntries;
        shapeTotal += addedShapes;
        // A pad, drawing, text or field of the footprint keeps no lock (each record says so); a footprint zone
        // becomes a board item and keeps its own.
        const fieldNode = k[0] === "fp_text" || k[0] === "property";
        if ((pads.length > padIndex || addedShapes > 0 || fieldNode) && lockedOf(k)) notes.add(CHILD_LOCK);
        if (audit) {
          if (edges.length > beforeEdge) edgeSources.push(...Array(edges.length - beforeEdge).fill(k));
          else if (k[0] === "pad") children.push({k, padIndex: pads.length > padIndex ? padIndex : -1, padIssues});
          else if (addedShapes > 0) children.push({k, shapeIndex});
          else if (k[0] === "zone") {
            // A library footprint keeps its rule areas as its own keep-outs (library-import-kicad.js), not its copper zones.
            observeZone(audit, k, doc, first, storedFills, !libraryFootprint, libraryFootprint && !one(k, "keepout"));
          } else if (k[0] === "model") {
            for (const {node, model, reason} of models.rows) if (node === k) audit.record("model3d", !model ? "dropped" : reason ? "approximated" : "kept", k, model, reason);
          } else if (FOOTPRINT_GRAPHIC.test(k[0]) || k[0] === "fp_text_box" || k[0] === "dimension" || k[0] === "fp_text" && k[1] === "user") {
            audit.record(k[0] === "dimension" ? "dimension" : k[0].includes("text") ? "label" : "graphic", "dropped", k, null, "The footprint drawing has no supported geometry, text or layer.");
          } else if (k[0] === "fp_text" || k[0] === "property") {
            const field = k[0] === "property" ? k[1] : FP_FIELDS[k[1]];
            if (field === "Reference" || field === "Value") {
              const label=fieldLabels.get(field==="Reference"?"ref":"value");
              const reason=libraryFootprint?"A library footprint holds no designator or value text. Its position, layer, font and visibility are not kept.":!label?"The field text is retained, but its placement or layer could not be read.":
                one(k,"render_cache")?"Field placement and font settings are retained. The source glyph cache is not imported.":
                label.font==="truetype"?"Field placement and font settings are retained. Glyph outlines depend on the available font.":
                !/^[\t\r\n -}]*$/.test(String(k[2])) || /[_^]\{/.test(String(k[2]))?
                  "Field placement is retained. Characters or formatted text outside the bundled KiCad stroke glyphs use Waffle’s stroke font.":null;
              outcome(audit, "component-field", k, null, reasons(reason, lockedOf(k) && childLock));
            } else if (field && Object.hasOwn(params, field)) {
              outcome(audit, "component-field", k, null, reasons(hidden(k) && one(k, "at") && "The value is kept as a parameter; a hidden field's placement and font are not kept.", lockedOf(k) && childLock));
            }
            else audit.record("component-field", "dropped", k, null, "This field has no retained footprint parameter or artwork.");
          } else if ((Object.hasOwn(fpMargins, MARGIN_KEY[k[0]] || "") || k[0] === "zone_connect") && !(libraryFootprint && PLACED_ONLY.has(k[0]))) audit.record("footprint-setting", "kept", k, null);
          else if (!FP_META.has(k[0])) audit.record("footprint-setting", "dropped", k, null, unsupported);
        }
      }
      // The footprint's library identity ("Library:Name"), description and keywords, held as the KiCad
      // footprint library import holds them (library-import-kicad.js): source.entry, description, Keywords.
      const fpId = String(fp[1] ?? ""), descr = val(fp, "descr"), tags = val(fp, "tags");
      // Unwrap Waffle's synthetic standalone-pad wrapper footprints (Waffle:BoardPad / ATR_PAD*) back into free board pads,
      // unless a per-pad clearance override needs the wrapper designator scope.
      if (!libraryFootprint && fpId === "Waffle:BoardPad" && /^ATR_PAD\d+$/.test(item.ref) && attrs.includes("exclude_from_bom") && attrs.includes("exclude_from_pos_files") &&
          !shapeTotal && !models.kept.model3d && !models.kept.bodyModels && pads.length === 1 && all(fp, "pad").length === 1 &&
          !Object.values(ownClearances).some(gap => gap !== 0)) {
        const [p0] = pads, [wx, wy] = A.world([p0.x, p0.y], item), wAngle = norm((p0.angle || 0) + (item.angle || 0));
        const rows = p0.padStack && Object.fromEntries(Object.entries(p0.padStack).map(([lk, row]) => {
          const [rx, ry] = row && row.x != null && row.y != null ? A.world([row.x, row.y], item) : [wx, wy];
          return [lk, row ? {...row, x: rx, y: ry} : row];
        }));
        const freePad = {id: A.id(), ...identity, ...lockFields(fp), ...p0, kind: "pad", x: wx, y: wy, angle: wAngle, ...(rows ? {padStack: rows} : {})};
        if (freePad.net) for (const entry of padsOf.get(freePad.net) || []) if (entry.part === item) { entry.part = null; entry.pad = freePad; }
        doc.items.push(freePad);
        if (unusedPads.length) deferredFootprints.push({item: null, footprint: {pads: [freePad]}, unusedPads});
        if (audit) { outcome(audit, "pad", fp, freePad); audit.produced("pcb", fp, [freePad], 0); }
        fp.length = 1;
        continue;
      }
      const about = libraryFootprint ? {} : {...(typeof descr === "string" && descr ? {description: descr} : {}),
        ...(typeof tags === "string" && tags.trim() ? {parameters: {Keywords: tags.trim()}} : {}),
        ...(fpId ? {source: {kind: "kicad-footprint", file: name, entry: fpId}} : {})};
      // Pad nets live on the placement; identical footprints share one definition.
      const deferred = unusedPads.length > 0;
      const footprint = {name: fpName, pads: pads.map(p => { const {net, ...own} = p; return p.number ? own : p; }),
        shapes: deferred ? materializeFpEntries(shapes, pools, side, L) : shapes, ...netTieOf(fp), ...models.kept,
        ...(libraryFootprint && fpMargins.clearance !== undefined ? {clearance: fpMargins.clearance} : {}),
        ...(libraryFootprint && fpConnect !== undefined ? {zoneConnect: fpConnect} : {})};
      doc.items.push(item);
      if (Object.values(ownClearances).some(gap => gap !== 0)) clearances.set(item, ownClearances);
      const entry = {fp, item, fpName, fpId, about, footprint, attrs, children, pads, unusedPads, shapeEntries: deferred ? null : shapes, shapeTotal, side};
      if (deferred) { deferredFootprints.push(entry); pendingFootprints.set(item, footprint); }
      else commitFootprint(entry);
    }

    // Board-level objects.
    function readBoardItem(k) {
      const head = k[0];
      if (head === "segment" || head === "arc") {
        const {layer: l, opening} = drawnOn(k, L, margins), net = netOf(one(k, "net"));
        if (!isCopper(l)) { notes.add("Tracks on non-copper layers omitted"); return; }
        const a = requiredPoint(one(k, "start")), b = requiredPoint(one(k, "end")), path = head === "arc" ? trackArc(a, requiredPoint(one(k, "mid")), b) : {points: [a, b]};
        doc.items.push(...openMask({id: A.id(), ...sourceIdentity(k), kind: "track", ...path, layer: l, width: sizeOf(k, "width", .25), net, ...lockFields(k)}, opening));
      } else if (head === "via") {
        const at = requiredPoint(one(k, "at")), ls = one(k, "layers"), net = netOf(one(k, "net"));
        /** @type {Record<string, any>} */
        const v = {id: A.id(), kind: "via", x: at[0], y: at[1], diameter: sizeOf(k, "size", .6), drill: sizeOf(k, "drill", .3), layer: "Multi", net, ...lockFields(k), ...sourceIdentity(k)};
        const a = L.layer(ls?.[1]), b = L.layer(ls?.[2]);
        const through = [a, b].includes("Top") && [a, b].includes("Bottom");
        if (isCopper(a) && isCopper(b) && !through) { v.fromLayer = a; v.toLayer = b; }
        if (k.includes("micro")) v.microvia = true;
        const lands = padStackOf(k, L, v.diameter, (l, size) => num(val(l, "size"), size));
        if (lands) {
          v.stackMode = "full";
          v.padStack = Object.fromEntries([...lands].map(([name, diameter]) => [L.key(name), {diameter}]).filter(([key]) => WaffleLayers.onLayer("Multi", key, v)));
          v.diameter = Math.max(...Object.values(v.padStack).map(row => row.diameter));
        }
        const drilled = backdrillOf(k, L);
        if (drilled) v.backdrill = drilled;
        if (flag(k, "remove_unused_layers")) unusedVias.push({via: v, keepEnd: flag(k, "keep_end_layers"), zoneLayers: zoneLayersOf(k)});
        doc.items.push(v);
        return applyViaProtection(v, k, viaDefaults);
      } else if (BOARD_GRAPHIC.test(head)) {
        const {name: ln, layer: l, opening} = drawnOn(k, L, margins), prim = primitive(k);
        if (!prim) return;
        if (ln === "Edge.Cuts") { edge(prim); if (lockedOf(k)) notes.add("Locks on board outline drawings not kept: the board shape has no lock"); return; }
        if (!l) { notes.add("Board graphics on unsupported layer " + ln + " omitted"); return; }
        const width = strokeWidth(k), net = netOf(one(k, "net"));
        const points = prim.circle ? G().circlePoints(prim.circle.c, prim.circle.r) : prim.points.map(P);
        const closed = !!prim.closed || !!prim.circle;
        doc.items.push(...openMask(isCopper(l) && !prim.fill && !closed ? {id: A.id(), ...sourceIdentity(k), kind: "track", points, ...drawnArc(prim.arc), layer: l, width: width || .2, net, ...lockFields(k)} :
          {id: A.id(), ...sourceIdentity(k), kind: "graphic", points: closed && !A.same(points[0], points.at(-1)) ? [...points, points[0]] : points, ...drawnArc(prim.arc), ...("bezier" in prim && prim.bezier ? {bezier: prim.bezier} : {}),
          layer: l, width, closed, fill: !!prim.fill, ...(prim.fill && closed && width > 0 ? {strokeOutline:true} : {}), ...(net ? {net} : {}), ...(isCopper(l) && prim.fill && net ? {kicadNetGraphic: true} : {}), ...lockFields(k)}, opening, () => roughOpenings.add(k)));
      } else if (head === "gr_text") {
        const l = L.layer(val(k, "layer")), p = xy(k, "at");
        if (!l || !p) return;
        doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "label", x: p[0], y: p[1], text: L.text(String(k[1]), val(k, "layer")), angle: norm(-num(one(k, "at")?.[3])) || 0, size: textSize(k), layer: l,
          ...shapeStyle(k), ...knockout(k), ...lockFields(k)});
      } else if (head === "zone") readZone(k, doc, L, netOf, notes, storedFills);
      else if (["dimension", "gr_text_box", "image", "target", "table", "group", "generated"].includes(head)) notes.add("Board " + head.replace(/^gr_/, "") + " objects omitted");
    }
    for (const k of t) {
      if (!isL(k)) {
        if (pools && k?._kRun === "segment") readFastSegments(k, pools, L, netOf, doc, audit);
        else if (pools && k?._kRun === "via") readFastVias(k, pools, L, netOf, viaDefaults, doc, audit);
        continue;
      }
      const first = audit && doc.items.length, beforeEdge = audit && edges.length;
      const loss = F().guard(notes, () => readBoardItem(k));
      if (audit && !BOARD_META.has(k[0])) {
        const head = k[0], item = doc.items[first];
        if (edges.length > beforeEdge) edgeSources.push(...Array(edges.length - beforeEdge).fill(k));
        else if (head === "zone") observeZone(audit, k, doc, first, storedFills, false, false);
        else {
          const kind = item?.kind || BOARD_KINDS.get(head) || (BOARD_GRAPHIC.test(head) ? "graphic" : "unknown");
          outcome(audit, kind, k, item, item && reasons((curved(k) || head === "gr_circle") && !item.arc && !item.bezier && tessellated, styleLoss(k), roughOpenings.has(k) && roughOpening, head === "via" && viaReason(k), loss),
            !item && (["track", "via", "graphic", "label"].includes(kind) ? "The record lacks valid geometry or uses an unsupported layer." : unsupported));
          audit.produced("pcb", k, doc.items, first);
        }
      }
    }
    // A drawing of several edges has one outcome: the worst of its edges'.
    const outcomes = new Map(), worse = ["kept", "approximated", "dropped"];
    const edgeOutcome = audit && ((index, status, reason) => {
      const source = edgeSources[index], known = outcomes.get(source);
      if (source && !(known && worse.indexOf(known.status) >= worse.indexOf(status))) outcomes.set(source, {status, reason});
    });
    for (const w of G().setOutline(doc, edges, edgeOutcome)) notes.add(w);
    if (doc.stackup?.substacks?.length === 1 && doc.stackup.substacks[0].id === "one" && !doc.stackup.regions?.length && doc.outline?.length >= 3) {
      doc.stackup.regions = [{id: "board", name: "Board", stack: "one", points: doc.outline.map(p => [p[0], p[1]])}];
    }
    for (const [source, {status, reason}] of outcomes) audit.record("board-edge", libraryFootprint ? "dropped" : status, source, null,
      libraryFootprint ? "Footprint-library import omits board Edge.Cuts geometry." : reason);
    // Net classes in KiCad 5-style boards (KiCad 6+ keep them in the .kicad_pro).
    const classes = all(t, "net_class");
    if (classes.length) {
      const byName = F().dict(), members = F().dict();
      for (const c of classes) {
        if (!className(c[1])) continue;
        byName[c[1]] = {clearance: num(val(c, "clearance"), NaN), trackWidth: num(val(c, "trace_width"), NaN),
          viaDiameter: num(val(c, "via_dia"), NaN), viaDrill: num(val(c, "via_drill"), NaN)};
        const nets = all(c, "add_net").map(a => String(a[1] ?? "").trim()).filter(net => net && net.length <= 512);
        if (c[1] !== "Default" && nets.length) members[c[1]] = [...new Set(nets)];
      }
      setClassRules(doc, distinctClasses(doc, byName, members, notes.add), members, audit, {minimumWidth: limit(num(val(one(t, "setup"), "trace_min"), NaN))}).forEach(notes.add);
      classRecords(doc, members);
      ownClasses.add(doc);
    }
    if (!libraryFootprint) {
      const effective = {mask: margins.mask ?? 0, paste: margins.paste ?? 0, explicitMask: margins.mask !== undefined, explicitPaste: margins.paste !== undefined};
      if (applyBoardExpansions(doc, effective)) boardExpansions.set(doc, effective);
      if (audit) observeBoardSettings(audit, t, L, doc, marginFields);
    }
    const films = [...L.artwork.values()].reduce((a, b) => a + b, 0);
    if (films) notes.add(films + (films === 1 ? " stored zone fill" : " stored zone fills") + " on non-copper layers imported as artwork (" +
      [...L.artwork].map(([key, n]) => WaffleLayers.name(key) + " " + n).join(", ") + ")");
    for (const [key, names] of L.used) if (names.size > 1) notes.add("Objects on " + [...names].sort().join(" and ") + " import on one layer, " + WaffleLayers.name(key));
    const counted = (n, noun) => n + " " + noun + (n === 1 ? "" : "s"), items = kind => counted(doc.items.filter(i => i.kind === kind).length, kind === "polygon" ? "zone" : kind);
    notes.add("Imported " + counted(partsOf(doc).length, "footprint") + ", " + items("track") + ", " + items("via") + " and " + items("polygon"));
    joinPads(L.pours, padsOf, notes);
    if (unusedVias.length || deferredFootprints.length) {
      removeUnusedLayers(doc, L, defs, pendingFootprints, unusedVias, deferredFootprints);
      for (const entry of deferredFootprints) if (entry.item) commitFootprint(entry);
    }
    padClearances.set(doc, clearances);
    // The project the board joins signs its stored fill, over the rules it gives it (pcb-pours.js keepSigned).
    if (doc.pcbDrawing?.pours?.length) { doc.sourcePourSignature = "0".repeat(16); objectsRead.set(doc, objectCount(doc, defs.list)); }
    else if (doc.pcbDrawing?.sourceEmptyPours) delete doc.pcbDrawing.sourceEmptyPours;
    const layerNames = L.drawingNames();
    if (Object.keys(layerNames).length) doc.layerNames = layerNames;
    if (!libraryFootprint) for (const n of WaffleFlexTransfer.importNotes(doc, defs.list, "KiCad")) notes.add(n);
    doc.notes = notes.list();
    return {documents: [doc], library: defs.list, notes: doc.notes.slice()};
  }
  // Via settings without a native via property, named on the via's record.
  function viaReason(k) {
    return reasons(
      one(k, "front_post_machining") || one(k, "back_post_machining") ? "Counterbores and countersinks are not kept." : "",
      one(k, "teardrops") ? "The via's teardrop settings are not kept." : "",
      flag(k, "free") ? "KiCad's free-via mark is not kept." : "");
  }
  // Remove unused copper lands on vias and through-hole pads that set remove_unused_layers.
  function removeUnusedLayers(doc, L, defs, pendingFootprints, unusedVias, deferredFootprints) {
    const copperLayers = L.copperNames.map(L.key), RL = globalThis.WaffleResolvedLand;
    const defsById = new Map(defs.list.map(d => [d.id, d]));
    const removable = new Map(), padEnds = new Set([copperLayers[0], copperLayers.at(-1)]);
    for (const {via, keepEnd, zoneLayers} of unusedVias) {
      const span = copperLayers.filter(l => WaffleLayers.onLayer("Multi", l, via));
      if (span.length >= 2) removable.set(via, {keepEnd, zoneLayers, ends: new Set([span[0], span.at(-1)])});
    }
    for (const {footprint, unusedPads} of deferredFootprints) for (const {padIndex, keepEnd, zoneLayers} of unusedPads) {
      if (footprint.pads[padIndex]) removable.set(footprint.pads[padIndex], {keepEnd, zoneLayers, ends: padEnds});
    }
    const idx = WaffleKiCadCopper.indexBoard(doc, {
      copperLayers,
      regions: doc.pcbDrawing?.pours || [],
      footprintOf: part => pendingFootprints.get(part) || A.placedFootprint(defsById, part, doc),
      viaDiameter: (p, layer) => p.padStack?.[layer]?.diameter ?? p.diameter ?? 0,
      isFixed: (p, layer) => { const rem = removable.get(p); return !rem || rem.keepEnd && rem.ends.has(layer) || !!rem.zoneLayers?.has(layer); }
    });
    const viaRow = (via, span, layer) => via.stackMode === "full" ? via.padStack?.[layer] :
      via.stackMode === "tmb" ? via.padStack?.[layer === span[0] ? "Top" : layer === span.at(-1) ? "Bottom" : "Mid"] : null;
    for (const {via, keepEnd, zoneLayers} of unusedVias) {
      const span = copperLayers.filter(l => WaffleLayers.onLayer("Multi", l, via));
      if (span.length < 2) continue;
      const ends = new Set([span[0], span.at(-1)]), net = via.net || "", at = [via.x, via.y], kept = new Set();
      for (const layer of span) {
        if (keepEnd && ends.has(layer) || zoneLayers?.has(layer)) { kept.add(layer); continue; }
        const r = Math.max(viaRow(via, span, layer)?.diameter ?? via.diameter ?? 0, via.drill || 0) / 2;
        if (idx.queryCopper(layer, net, [at], r, via.id, at, null) || zoneLayers === null && idx.queryZone(layer, net, [at], r, z => z.viaConnectStyle !== "none")) kept.add(layer);
      }
      if (kept.size === span.length) continue;
      const rows = Object.fromEntries(span.map(layer => [layer, kept.has(layer) ? {...(viaRow(via, span, layer) || {diameter: via.diameter})} : {diameter: 0}]));
      via.stackMode = "full";
      via.padStack = rows;
      const maxD = Math.max(0, ...Object.values(rows).map(r => r.diameter || 0));
      if (maxD > 0) via.diameter = maxD;
    }
    const padRow = (pad, layer) => pad.stackMode === "full" ? pad.padStack?.[layer] :
      pad.stackMode === "tmb" ? pad.padStack?.[layer === "Top" ? "Top" : layer === "Bottom" ? "Bottom" : "Mid"] : null;
    const ends = new Set([copperLayers[0], copperLayers.at(-1)]);
    for (const {item, footprint, unusedPads} of deferredFootprints) {
      for (const {padIndex, keepEnd, zoneLayers} of unusedPads) {
        const pad = footprint.pads[padIndex];
        if (!pad) continue;
        const net = item ? ((pad.number && Object.hasOwn(item.pinNets, pad.number) ? item.pinNets[pad.number] : pad.net) || "") : (pad.net || "");
        const padAt = item ? A.world([pad.x, pad.y], item) : [pad.x, pad.y], ownerId = item ? item.id : pad.id, partId = item ? item.id : null;
        const drillCore = RL.padDrillCore(pad, item), drillR = (pad.drill || 0) / 2, kept = new Set();
        const allowsZone = z => ((item ? (z.connectOverrides?.[item.id + ":#" + padIndex] ?? (pad.number ? z.connectOverrides?.[item.id + ":" + pad.number] : undefined)) : z.connectOverrides?.[pad.id]) ?? z.connectStyle) !== "none";
        for (const layer of copperLayers) {
          if (keepEnd && ends.has(layer) || zoneLayers?.has(layer)) { kept.add(layer); continue; }
          const land = RL.geometry(pad, layer, copperLayers);
          const place = land ? RL.place(land, item) : null;
          const {core, r} = land ? RL.core(land, place.at, place.angle, place.mirror) : {core: drillCore, r: drillR};
          const offset = !!land && (Math.abs((land.x ?? pad.x) - pad.x) > 1e-6 || Math.abs((land.y ?? pad.y) - pad.y) > 1e-6);
          if (idx.queryCopper(layer, net, core, r, ownerId, padAt, partId) || offset && drillR > 0 && idx.queryCopper(layer, net, drillCore, drillR, ownerId, padAt, partId) ||
              zoneLayers === null && (idx.queryZone(layer, net, core, r, allowsZone) || offset && drillR > 0 && idx.queryZone(layer, net, drillCore, drillR, allowsZone))) kept.add(layer);
        }
        if (kept.size === copperLayers.length) continue;
        const rows = Object.fromEntries(copperLayers.map(layer => [layer, kept.has(layer) ? {...(padRow(pad, layer) || {w: pad.w, h: pad.h})} : {w: 0, h: 0}]));
        pad.stackMode = "full";
        pad.padStack = rows;
      }
    }
  }
  function observeBoardSettings(audit, t, L, doc, marginFields) {
    const nets = boardNets(doc);
    for (const n of all(t, "net")) {
      if (!n[2]) continue; // KiCad's mandatory empty net is a sentinel.
      outcome(audit, "net", n, null, "", !nets.has(unescape(n[2])) && "No imported object uses this net declaration.");
    }
    const table = one(t, "layers"), setup = one(t, "setup"), stack = one(setup, "stackup");
    if (table) {
      audit.children(table, "layers");
      for (const l of table.filter(isL)) {
        outcome(audit, "layer", l, null, "Objects use a native layer. Custom layer names are kept for drawing layers in use; display settings are omitted." +
          (l[2] === "mixed" ? " A mixed layer imports as a signal layer." : ""), !L.key(l[1]) && l[1] !== "Edge.Cuts" && "This KiCad layer has no native mapping.");
      }
    }
    if (setup) {
      audit.children(setup, "setup");
      for (const field of setup.filter(isL)) if (field !== stack) {
        const vias = field[0] === "pcbplotparams" && one(field, "viasonmask");
        outcome(audit, "board-setting", field, null, vias && "Only the via mask opening is used; the other plot settings are omitted.", !vias && !marginFields.has(field) && !VIA_PROTECTION.has(field[0]) && unsupported);
      }
    }
    if (stack) {
      audit.children(stack, "setup/stackup");
      for (const l of all(stack, "layer")) {
        const type = String(val(l, "type") || "").toLowerCase();
        const kept = !!doc.stackup && (/silk|solder mask/.test(type) || ["core", "prepreg"].includes(type) || type === "copper" && isCopper(L.key(l[1])));
        const color = ["core", "prepreg"].includes(type) ? "" : String(val(l, "color") || ""), read = !/coverlay/i.test(val(l, "material") || "") && WaffleStackupMaterials.namedColor(color, /silk/.test(type));
        outcome(audit, "stackup-layer", l, null, !read && color && !/^not specified$/i.test(color) ? "The layer colour is not kept." : /^#.{6}(?!ff$)..$/i.test(color) && "The layer colour's opacity is not kept.", !kept && "This layer was omitted from the imported stackup.");
      }
      if (one(stack, "copper_finish")) outcome(audit, "stackup-setting", one(stack, "copper_finish"), null, "", !doc.stackup && unsupported);
      for (const field of stack.filter(isL)) if (!["layer", "copper_finish"].includes(field[0])) audit.record("stackup-setting", "dropped", field, null, unsupported);
    }
    const classFields=new Set(["clearance","trace_width","via_dia","via_drill","add_net"]);
    for(const c of all(t,"net_class")){
      const extra=c.slice(3).find(field=>isL(field)&&!classFields.has(field[0]));
      outcome(audit,"netclass",c,null,extra&&"Unsupported net class field: "+extra[0]+".",!className(c[1])&&"The net class name cannot be represented.");
    }
  }
  function observeZone(audit, k, doc, first, storedFills, footprintOwned, libraryFootprint) {
    const item = doc.items[first], keepout = !!one(k, "keepout"), placement = one(k, "placement");
    const kind = keepout ? "keepout" : "polygon";
    const fill = one(k, "fill"), smoothing = val(fill, "smoothing"), hatchExtras = ["hatch_smoothing_level", "hatch_smoothing_value", "hatch_border_algorithm", "hatch_min_hole_area"]
      .filter(f => one(fill, f) && !(f !== "hatch_border_algorithm" && num(val(fill, f)) === 0));
    const dropped = libraryFootprint ? "A library footprint cannot retain a board-level pour or keepout." :
      !item && "The zone has no usable contour on a copper layer, or no stored fill on another.", loss = !dropped && reasons(
        footprintOwned ? "The zone becomes a board object and no longer moves with the footprint." : "",
        keepout && val(one(k, "keepout"), "footprints") === "not_allowed" ? "The rule area's footprint restriction is not kept." : "",
        keepout && val(k, "name") ? "The rule area's name is not kept." : "",
        !keepout && item.kind === "polygon" && one(fill, "hatch_orientation") && num(val(fill, "hatch_orientation")) !== item.hatchAngle ? "Hatch orientation is mapped to an available native angle." : "",
        !keepout && num(val(fill, "island_removal_mode"), 0) === 2 ? "The island area limit is not kept (island_area_min " + (val(fill, "island_area_min") ?? "unset") +
          " mm²): KiCad keeps unconnected islands above it, and the pour removes every unconnected island." : "",
        !keepout && typeof smoothing === "string" && smoothing !== "none" ? "Corner smoothing (" + smoothing + ") is not applied when the pour is refilled." : "",
        !keepout && hatchExtras.length ? "Hatch fill settings are not kept (" + hatchExtras.join(", ") + ")." : "",
        !keepout && one(one(k, "attr"), "teardrop") ? "A KiCad teardrop zone imports as an ordinary pour." : "",
        !keepout && item.kind === "graphic" ? "A zone off copper imports as filled artwork, its stored fill: it does not refill." : "",
        placement && flag(placement, "enabled") ? "The rule area's placement link is not kept (" + placement.filter(n => isL(n) && n[0] !== "enabled").map(n => n[0] + " " + n[1]).join(", ") + ")." : "",
        curved(one(k, "polygon") || []) ? tessellated : "");
    outcome(audit, kind, k, item, loss, dropped);
    if (!libraryFootprint) audit.produced("pcb", k, doc.items, first);
    audit.children(k, audit.address(k));
    for (const f of all(k, "filled_polygon")) {
      const target = !libraryFootprint && storedFills.get(f);
      outcome(audit, "pour-fill", f, target, curved(f) && tessellated, !target && "The stored fill has no usable ring on an imported polygon layer.");
    }
  }
  // The number of copper/outline/keepout objects read on each board with a stored fill (non-copper
  // F.Fab/F.SilkS shapes do not affect pours, so scrubbing one never stales stored copper).
  const objectsRead = new WeakMap();
  const affectsCopper = o => !o ? false : o.kind === "part" || o.kind === "pad" || o.kind === "via" || o.kind === "track" || o.kind === "polygon" ||
    o.keepout === true || o.cutout === true || isCopper(o.layer) || /^keep-?out/i.test(o.layer || "");
  const objectCount = (doc, library) => library.reduce((n, {footprint: g}) =>
    n + (g?.pads.length ?? 0) + (g?.shapes?.filter(affectsCopper).length ?? 0),
    doc.items.filter(affectsCopper).length + (doc.outline?.length ?? 0));
  // KiCad's solder mask and paste margins resolve pad, then footprint, then board (setup), and a clearance of
  // its own pad, then footprint. Before KiCad 9 a local 0 means "inherit"; from KiCad 9 (format 20241229) a
  // written local value overrides.
  const MARGINS = {clearance: ["clearance"], mask: ["solder_mask_margin"], paste: ["solder_paste_margin"], ratio: ["solder_paste_margin_ratio", "solder_paste_ratio"]};
  const MARGIN_KEY = Object.assign(Object.create(null), ...Object.entries(MARGINS).flatMap(([key, names]) => names.map(n => ({[n]: key}))));
  function localMargins(node, version) {
    const out = {};
    for (const [key, names] of Object.entries(MARGINS)) for (const n of names) {
      const v = num(val(node, n), NaN);
      if (Math.abs(v) <= 100 && (v !== 0 || version >= 20241229)) { out[key] = v; break; }
    }
    return out;
  }
  const polygonEngine = () => {
    if (!globalThis.WafflePolygonPour && typeof require === "function") require("../pcb-pours/polygon-pour.js");
    return WafflePolygonPour;
  };
  // Drawn shapes as the copper they make together: the outline of each separate piece.
  function fuse(shapes) {
    const curves = WaffleGeometryCurves, tolerance = .002, rings = [];
    const add = (edges, hole) => {
      const ring = curves.project(edges, tolerance, {closed: true}).slice(0, -1);
      F().spend(ring.length);
      rings.push(G().area(ring) < 0 === hole ? ring : ring.reverse());
    };
    for (const shape of shapes) curves.artworkInk(shape, shape.width, ink => {
      for (const area of ink.kind === "region" ? ink.islands : curves.strokePieces(ink, tolerance)) {
        add(area.outer, false);
        for (const hole of area.holes) add(hole, true);
      }
    });
    return polygonEngine().boolean([rings], ([winding]) => winding !== 0, 1e6).map(({outline, holes}) => cutHoles(outline, holes));
  }
  // Rings with others cut out of them, as one outline for each separate piece.
  const areaOf = (rings, cutouts) => polygonEngine().boolean([rings, cutouts], ([ring, cutout]) => ring !== 0 && cutout === 0, 1e6)
    .map(({outline, holes}) => cutHoles(outline, holes).map(P));
  // An outline with its holes joined to it by a cut, as KiCad and Gerber regions draw one.
  function cutHoles(outline, holes) {
    if (!holes.length) return outline;
    const edges = ring => ring.map((a, i) => ({kind: "line", a, b: ring[(i + 1) % ring.length]}));
    return WaffleBoardShapeSources.cutInContours(edges(outline), holes.map(edges))?.map(e => e.a) ?? outline;
  }
  // A custom pad's primitive as a drawn shape.
  function padPrimitive(n) {
    const prim = primitive(n), width = strokeWidth(n);
    if (!prim) return null;
    return prim.circle ? {kind: "circle", x: prim.circle.c[0], y: prim.circle.c[1], r: prim.circle.r, width, fill: prim.fill} :
      {kind: "path", points: prim.points, ...drawnArc(prim.arc), closed: prim.closed, width, fill: !!prim.closed && prim.fill, strokeOutline: true};
  }
  // The pad numbers a footprint's own copper joins (net-ties.js), written (net_tie_pad_groups "1, 2" "3, 4").
  function netTieOf(fp) {
    const groups = (one(fp, "net_tie_pad_groups") || []).slice(1).map(g => String(g).split(",").map(n => n.trim()).filter(Boolean)).filter(g => g.length > 1);
    return groups.length ? {netTie: true, netTieGroups: groups} : {};
  }
  // The land a pad record, or one layer of its pad stack, draws: size, shape and outline about its own centre.
  // rest: the copper of a custom pad that does not touch its anchor.
  function landOf(k, shape, w, h) {
    const pad = {w, h, shape: Object.hasOwn(PAD_SHAPES, shape) ? PAD_SHAPES[shape] : "rect"};
    // Shapes Waffle draws natively stay native; the rest become exact custom outlines
    // (pad.poly, pad-local and unrotated) with w and h as their centred extents.
    const custom = poly => {
      const m = poly.reduce((e, q) => [Math.max(e[0], Math.abs(q[0])), Math.max(e[1], Math.abs(q[1]))], [0, 0]);
      pad.shape = "custom"; pad.poly = poly.map(P); pad.w = r4(2 * m[0]); pad.h = r4(2 * m[1]);
    };
    if (shape === "roundrect" || shape === "chamfered_rect") {
      const rr = num(val(k, "roundrect_rratio"), shape === "roundrect" ? .25 : 0), cr = num(val(k, "chamfer_ratio"), 0);
      const names = {top_left: "tl", top_right: "tr", bottom_right: "br", bottom_left: "bl"};
      const corners = (one(k, "chamfer") || []).slice(1).filter(c => Object.hasOwn(names, c)).map(c => names[c]);
      // KiCad's corner ratio is Waffle's roundrectRadiusRatio: radius over the short side, at most one half.
      if (!(cr > 0 && corners.length) && rr > 0) { pad.shape = "roundrect"; pad.roundrectRadiusRatio = G().r6(Math.min(.5, rr)); }
      else if (!(cr > 0 && corners.length)) pad.shape = "rect";
      else custom(G().padOutline(w, h, rr * Math.min(w, h), cr * Math.min(w, h), corners));
    } else if (shape === "trapezoid") {
      const d = xy(k, "rect_delta") || [0, 0], dx = d[0] / 2, dy = d[1] / 2, x = w / 2, y = h / 2;
      if (dx || dy) custom([[-x - dy, y + dx], [x + dy, y - dx], [x - dy, -y + dx], [-x + dy, -y - dx]]);
      else pad.shape = "rect";
    } else if (shape === "custom") {
      // The anchor and every primitive, fused. One polygon without a line that encloses the anchor is used as drawn.
      const round = val(one(k, "options"), "anchor") === "circle", shapes = (one(k, "primitives") || []).filter(isL).map(padPrimitive).filter(Boolean);
      const [only] = shapes;
      if (shapes.length === 1 && only.kind === "path" && only.fill && !only.width && A.landWithin(round, w, h, only.points)) custom(only.points);
      else if (shapes.length) {
        const anchor = round ? {kind: "circle", x: 0, y: 0, r: Math.min(w, h) / 2, fill: true} : {kind: "path", points: G().padOutline(w, h), closed: true, fill: true};
        const pieces = fuse([anchor, ...shapes]), main = pieces.findIndex(piece => WaffleGeometry.inRing([0, 0], piece));
        custom(pieces[Math.max(0, main)]);
        pad.rest = pieces.filter((_, i) => i !== Math.max(0, main));
      } else pad.shape = round ? "round" : "rect";
      // The anchor is the land at the pad origin that the primitives join. The outline already holds
      // its copper; its own shape and size are kept so that a save writes the same custom pad.
      if (pad.shape === "custom") pad.sourceAnchor = {shape: round ? "circle" : "rect", w, h};
    }
    return pad;
  }
  // The pad as the pads it needs: one per copper layer of a surface pad, another for each separate piece of a
  // custom one, and apertures of their own (a pad on a mask or paste layer) for the openings its margins cannot give.
  function readPad(k, fpAngle, notes, netOf, fpMargins, boardMargins, version, table, libraryFootprint = false) {
    const type = k[2], shape = k[3], at = one(k, "at"), size = one(k, "size");
    if (!at || !size) return [];
    const w = num(size[1]), h = num(size[2], w), layers = (one(k, "layers") || []).slice(1).flatMap(l => KR.expandLayerWildcard(String(l), table.copperNames));
    const [x, y] = requiredPoint(at), angle = r4(norm(fpAngle - num(at[3])));
    const {rest = [], ...land} = /** @type {Record<string, any>} */ (landOf(k, shape, w, h));
    if (land.shape === "custom" && val(one(k, "options"), "clearance") === "convexhull" && Math.abs(G().area(G().hull(land.poly))) - Math.abs(G().area(land.poly)) > 1e-4)
      notes.add("Polygon pours keep clear of a custom pad's own outline, not of its convex hull");
    const drill = one(k, "drill"), throughHole = type === "thru_hole" || type === "np_thru_hole", unplated = type === "np_thru_hole";
    // KiCad puts copper on every layer of a plated hole, whichever its pad names.
    const names = layers.filter(l => /\.Cu$/.test(l)), copper = names.length > 0 || type === "thru_hole";
    const films = [...PAD_FILMS.keys()].filter(film => layers.includes(film)), hole = {drill: 0};
    if (drill && (throughHole || copper)) {
      const oval = drill[1] === "oval", dx = num(oval ? drill[2] : drill[1]);
      const dy = oval && typeof drill[3] === "string" ? num(drill[3]) : dx;
      const width = Math.min(dx, dy), length = Math.max(dx, dy);
      if (width > 0 && length < 1e6) {
        hole.drill = width;
        // Drill sizes are along the pad's local axes. The pad rotation is applied separately.
        if (oval && length > width) {
          hole.slotLength = length;
          if (dy > dx) hole.slotAngle = 90;
        }
      } else if (throughHole) notes.add("A through-hole pad with invalid drill dimensions uses a generated drill");
    }
    if (throughHole && !(hole.drill > 0)) hole.drill = r4(Math.min(w, h) / 2);
    const across = hole.slotAngle ? [hole.drill, hole.slotLength] : [hole.slotLength || hole.drill, hole.drill];
    // KiCad stores the copper offset inside the drill record, turned with the pad. The hole stays at the pad's place.
    const centre = node => {
      const offset = xy(node, "offset"), [dx, dy] = offset ? A.rotate(offset, angle) : [0, 0];
      return offset ? {x: G().r6(x + dx), y: G().r6(y + dy)} : {x, y};
    };
    const placed = /** @type {Record<string, any>} */ ({...land, ...centre(drill)});
    const own = localMargins(k, version), margin = key => own[key] ?? fpMargins[key] ?? boardMargins[key];
    const tbw = num(val(k, "thermal_bridge_width"), NaN), tg = num(val(k, "thermal_gap"), NaN), tba = num(val(k, "thermal_bridge_angle"), NaN), dl = num(val(k, "die_length"), NaN);
    const zcRaw = val(k, "zone_connect"), zc = zcRaw == null ? undefined : num(zcRaw, NaN);
    const zlcNode = one(k, "zone_layer_connections"), zlcList = zlcNode && zlcNode.length > 1 ? zlcNode.slice(1).map(String) : null;
    const padProps = {
      ...(tbw > 0 && tbw < 1000 ? {thermalBridgeWidth: G().r6(tbw)} : {}),
      ...(tg > 0 && tg < 1000 ? {thermalGap: G().r6(tg)} : {}),
      ...(Number.isFinite(tba) && Math.abs(tba) <= 360 ? {thermalBridgeAngle: G().r6(tba)} : {}),
      ...(dl > 0 && dl < 10000 ? {dieLength: G().r6(dl)} : {}),
      ...(libraryFootprint && own.clearance !== undefined ? {clearance: G().r6(own.clearance)} : {}),
      ...(libraryFootprint && Number.isInteger(zc) && zc >= 0 && zc <= 3 ? {zoneConnect: zc} : {}),
      ...(libraryFootprint && flag(k, "remove_unused_layers") ? {removeUnusedLayers: true, ...(flag(k, "keep_end_layers") ? {keepEndLayers: true} : {}), ...(zlcList ? {zoneLayerConnections: zlcList} : {})} : {})
    };
    const paste = margin("paste"), ratio = margin("ratio") ?? 0;
    // The paste ratio is of each side. A shape KiCad offsets all round takes it of one: a custom pad of its anchor's short side.
    const offsets = shape === "custom" || shape === "trapezoid", uneven = ratio !== 0 && !offsets && w !== h;
    const grow = side => (paste ?? 0) + ratio * side, even = grow(shape === "trapezoid" ? w : Math.min(w, h));
    // The pieces of a custom pad away from its anchor are pads of the same number about their own centres.
    const pieces = pad => rest.map(outline => {
      const box = A.bounds(outline), c = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], [dx, dy] = A.rotate(c, angle);
      const {sourceAnchor, slotLength, slotAngle, padStack, stackMode, ...same} = pad;
      return {...same, x: r4(pad.x + dx), y: r4(pad.y + dy), w: r4(box[2] - box[0]), h: r4(box[3] - box[1]), drill: 0, poly: outline.map(q => P([q[0] - c[0], q[1] - c[1]]))};
    });
    const aperture = (film, land = placed) => { const pad = {...land, number: "", drill: 0, angle, layer: PAD_FILMS.get(film)}; return [pad, ...pieces(pad)]; };
    const pasted = film => {
      const size = [w, h].map(side => G().r6(side + 2 * (uneven ? grow(side) : even)));
      if (offsets && even) notes.add("Paste margins of drilled custom pads were not applied");
      return size.every(side => side > 0) ? aperture(film, offsets ? placed : {...landOf(k, shape, ...size), ...centre(drill)}) : [];
    };
    // Without copper each film is an aperture with its own geometry, no margin and no net, beside a bare hole.
    if (!copper) {
      const apertures = films.flatMap(film => aperture(film));
      if (!throughHole) {
        if (!films.length) notes.add("Pads without copper, paste or mask layers were omitted");
        return apertures;
      }
      const bare = {number: "", x, y, w: across[0], h: across[1], ...hole, shape: "round", angle, layer: "Multi", plated: false};
      // An opening the hole's own shape, grown evenly, is the hole's mask margin; a mask-only (!copper) NPTH pad in
      // KiCad does not inherit board pad_to_mask_clearance. KiCad <9 writes 1 nm for explicit 0 against non-zero board clearance.
      const ownMask = own.mask === 1e-6 && version < 20241229 && Math.abs(boardMargins.mask ?? 0) > 1e-9 && Math.abs(w - bare.w) < 1e-6 && Math.abs(h - bare.h) < 1e-6
        ? 0 : (own.mask ?? 0);
      const ring = G().r6((w - bare.w) / 2 + ownMask), opened = side => layers.includes(side + ".Mask"), simple = ["round", "oval"].includes(land.shape) && !xy(drill, "offset") && Math.abs(h - bare.h - 2 * ((w - bare.w) / 2)) < 1e-6;
      const tent = {...(!simple || !opened("F") ? {top: true} : {}), ...(!simple || !opened("B") ? {bottom: true} : {})};
      return [{...bare, ...padProps, ...(simple ? {maskExpansion: ring} : {}), ...(Object.keys(tent).length ? {tent} : {})},
        ...apertures.filter(p => !(simple && / mask$/.test(p.layer)))];
    }
    const net = unplated ? "" : netOf(one(k, "net")), common = {angle, ...(net ? {net} : {}), ...padProps}, mask = margin("mask");
    const tented = {...(layers.includes("F.Mask") ? {} : {top: true}), ...(layers.includes("B.Mask") ? {} : {bottom: true})};
    const margins = mask === undefined ? {} : {maskExpansion: G().r6(mask)};
    if (throughHole) {
      /** @type {Record<string, any>} */
      const pad = {number: unplated ? "" : String(k[1] ?? ""), ...land, x, y, ...hole, ...common, ...margins, layer: "Multi", ...(Object.keys(tented).length ? {tent: tented} : {})};
      if (unplated) pad.plated = false;
      // A slot, and an unnumbered hole the writers would otherwise take for a mechanical one, say they are plated.
      else if (pad.slotLength || !pad.number) pad.plated = true;
      // A land of its own on some layer, or off the hole, is a pad stack row (pcb-appearance.js padStackRow).
      const lands = padStackOf(k, table, placed, (l, base) => {
        const size = one(l, "size"), width = num(size?.[1], w), {rest, sourceAnchor, ...own} = landOf(l, val(l, "shape") ?? shape, width, num(size?.[2], width));
        if (rest?.length) notes.add("Separate copper pieces of a custom pad stack layer were left out");
        return {...own, ...centre(l)};
      });
      // An unplated hole has copper past the hole alone, on the layers its pad names. On the others its land is the hole.
      const plots = !unplated || shape === "custom" || w > across[0] + 1e-6 || h > across[1] + 1e-6;
      // A bare unplated hole with size smaller than its drill has no copper land: normalize to the drill size and fold the inset into maskExpansion so re-export converges on cycle 1.
      if (unplated && !plots && !lands && ["round", "oval"].includes(land.shape) && !xy(drill, "offset") &&
          (w < across[0] - 1e-6 || h < across[1] - 1e-6) && Math.abs((w - across[0]) - (h - across[1])) < 1e-6) {
        pad.w = across[0]; pad.h = across[1]; pad.shape = "round";
        pad.maskExpansion = G().r6((w - across[0]) / 2 + (mask ?? 0));
      }
      const bare = unplated && plots && table.copperNames.some(name => !names.includes(name)) &&
        {shape: "round", w: across[0], h: across[1], x, y};
      if (lands || bare || placed.x !== x || placed.y !== y) {
        const {sourceAnchor, ...row} = placed;
        pad.stackMode = lands || bare ? "full" : "tmb";
        pad.padStack = lands || bare ? Object.fromEntries(table.copperNames.map(name => [table.key(name), {...(bare && !names.includes(name) ? bare : lands?.get(name) || row)}])) :
          {Top: row, Mid: {...row}, Bottom: {...row}};
      }
      // KiCad plots a land that is no wider than its hole too.
      if (plots && pad.drill >= Math.min(pad.w, pad.h) - 1e-6) pad.plotLand = true;
      const drilled = backdrillOf(k, table);
      if (drilled) pad.backdrill = drilled;
      const flat = pieces({...pad, ...placed}).map(p => ({...p, noPaste: true, pasteExpansion: G().r6(-Math.min(p.w, p.h) / 2)}));
      // The pad's mask opening on a side where its copper is the hole alone.
      const opened = film => {
        const m = mask ?? 0, size = [w + 2 * m, h + 2 * m];
        if (!bare || names.includes(film[0] + ".Cu") || !(Math.min(...size) > 0)) return [];
        return aperture(film, placed.poly ? {...placed, w: size[0], h: size[1], poly: WaffleLandContours.offsetPoly(placed.poly, m) || placed.poly} : {...landOf(k, shape, ...size), ...centre(drill)});
      };
      return [pad, ...(unplated ? names : table.copperNames).flatMap(name => flat.map(p => ({...p, layer: table.key(name)}))),
        ...films.filter(film => /Mask$/.test(film)).flatMap(opened),
        ...films.filter(film => /Paste$/.test(film)).flatMap(pasted)];
    }
    if (type === "connect") notes.add("Connector pads import as surface pads");
    return names.flatMap(name => {
      const side = name === "F.Cu" ? "F" : name === "B.Cu" ? "B" : "", film = side + ".Paste", opened = side && layers.includes(side + ".Mask"), layer = table.key(name) || "Top";
      /** @type {Record<string, any>} */
      const pad = {number: String(k[1] ?? ""), ...placed, ...hole, ...common, ...margins, layer, ...(side && !opened ? {tent: {[side === "F" ? "top" : "bottom"]: true}} : {})};
      const flat = side && layers.includes(film);
      // No paste: a stencil opening shrunk to nothing, for readers that know the margin alone.
      if (side && (!flat || uneven)) Object.assign(pad, {noPaste: true, pasteExpansion: G().r6(-Math.min(pad.w, pad.h) / 2)});
      else if (paste !== undefined || ratio) pad.pasteExpansion = G().r6(even);
      return [pad, ...pieces(pad), ...(flat && uneven ? pasted(film) : [])];
    });
  }
  // KiCad's rule-area restrictions as the editor's keep-out kinds (model.js keepoutBits).
  const KEEPOUT_KINDS = {vias: ["via"], tracks: ["track"], copperpour: ["copper"], pads: ["smdPad", "throughPad"]};
  function readZone(k, doc, L, netOf, notes, storedFills, libraryFootprint = false) {
    const [outline, ...cutouts] = all(k, "polygon").map(p => ptsP(p)).filter(p => p.length >= 3);
    if (!outline) return;
    // The outlines after the first are cut out of it, for this zone alone. A cutout across the edge can divide it.
    const outlines = cutouts.length ? areaOf([outline], cutouts) : [outline];
    const named = [val(k, "layer"), ...(one(k, "layers") || []).slice(1)].filter(Boolean), layers = named
      .flatMap(l => KR.expandLayerWildcard(l, L.copperNames));
    const net = unescape(val(k, "net_name") ?? "") || netOf(one(k, "net"));
    const keep = one(k, "keepout");
    if (keep) {
      // A rule area is an area: a filled keep-out on its one copper layer, or on the Keep-Out layer
      // (every copper layer) when it spans several, so a re-export writes it back as a rule area.
      // Several copper layers but not all of them: one keep-out on each. KiCad's restrictions are the
      // editor's keep-out mask (model.js keepoutBits); all five blocked is the unmasked keep-out.
      const cu = [...new Set(layers.map(L.layer).filter(isCopper))], 
        // A library footprint has no board to say which layers are all: KiCad has 32.
        every = libraryFootprint ? named.includes("*.Cu") || new Set(named.filter(KR.isKiCadCopperLayer)).size >= 32 : L.copperNames.map(L.layer).every(l => cu.includes(l));
      const mask = Object.entries(KEEPOUT_KINDS).reduce((m, [name, kinds]) => val(keep, name) === "not_allowed" ? kinds.reduce((b, kind) => b | A.keepoutBits[kind], m) : m, 0);
      const area = {...sourceIdentity(k), kind: "graphic", width: 0, closed: true, fill: true, ...(mask !== Object.values(A.keepoutBits).reduce((a, b) => a | b, 0) ? {keepoutRestrictions: mask} : {}), ...lockFields(k)};
      for (const ring of outlines) {
        const points = [...ring, ring[0]];
        if (cu.length > 1 && every) doc.items.push({id: A.id(), ...area, points, layer: "Keepout"});
        else for (const l of cu) doc.items.push({id: A.id(), ...area, points, layer: l, keepout: true});
      }
      notes.add("Rule areas (keepouts) import as keep-out areas");
      return;
    }
    const connect = one(k, "connect_pads"), fill = one(k, "fill"), hatch = val(fill, "mode") === "hatch";
    const style = connect?.[1] === "yes" ? "direct" : connect?.[1] === "no" ? "none" : "relief";
    const clearance = num(val(connect, "clearance"), NaN), priority = num(val(k, "priority"), 0);
    // Islands below an area limit (mode 2) are not the pour's island area threshold, which removes connected
    // copper too: the pour removes every unconnected island, and the import reports the limit (observeZone).
    const islands = num(val(fill, "island_removal_mode") ?? val(k, "island_removal_mode"), 0);
    // Stored fill (filled_polygon, one fractured ring each; a single-layer zone
    // of KiCad 5 omits the layer): kept as the zone's current copper, linked
    // to the copper it touches when the board is first inspected
    // (WafflePolygonPour.adopt). Refilling (Repour) regenerates it.
    const fills = all(k, "filled_polygon").map(f => ({layer: L.layer(val(f, "layer") ?? layers[0]), ring: ptsP(f), ...(storedFills ? {source: f} : {})})).filter(f => f.ring.length >= 3);
    const fillsByLayer = new Map();
    for (const f of fills) listAt(fillsByLayer, f.layer).push(f);
    const outlineBoxes = outlines.length > 1 ? outlines.map(A.bounds) : null;
    for (const ln of layers) {
      const l = L.layer(ln), layerFills = fillsByLayer.get(l) || [];
      for (let oi = 0; oi < outlines.length; oi++) {
        const points = outlines[oi], box = outlineBoxes?.[oi];
        const own = !outlineBoxes ? layerFills : !box ? [] : layerFills.filter(f => {
          const q = f.ring[0];
          return q[0] >= box[0] && q[0] <= box[2] && q[1] >= box[1] && q[1] <= box[3] && WaffleGeometry.inRing(q, points);
        });
      if (!isCopper(l)) {
        // No pour refills on a silkscreen, mask or drawing layer: the zone's stored fill is the artwork.
        for (const {ring, source} of own) {
          const art = {...sourceIdentity(k), id: A.id(), kind: "graphic", points: [...ring, ring[0]], closed: true, fill: true, width: 0, layer: l, ...lockFields(k)};
          doc.items.push(art);
          storedFills?.set(source, art);
        }
        if (own.length) L.artwork.set(l, (L.artwork.get(l) || 0) + own.length);
        else notes.add("Zones on " + ln + " without a stored fill were omitted. Fill them in KiCad to keep them");
        continue;
      }
      // KiCad fills higher priorities first; Waffle pours lower pour indices first.
      /** @type {Record<string, any>} */
      const item = {id: A.id(), kind: "polygon", points, closed: true, layer: l, net, name: String(val(k, "name") || ""),
        pourIndex: priority ? -priority : 0, connectStyle: style, viaConnectStyle: "direct", pourOverSameNet: true,
        removeDeadCopper: islands !== 1, fillMode: hatch ? "hatched" : "solid", ...sourceIdentity(k), ...lockFields(k),
        // KiCad fills at the larger of the zone's clearance and the rules'.
        ...(clearance >= 0 ? {clearance, clearanceMode: "minimum"} : {})};
      // KiCad's fill shrinks the copper by half the zone's minimum width and grows it back, so nothing
      // narrower survives and convex corners round to that radius: Remove Necks at that width.
      const minWidth = num(val(k, "min_thickness"), NaN);
      if (minWidth > 0) item.neckWidth = minWidth;
      const gap = num(val(fill, "thermal_gap"), NaN), bridge = num(val(fill, "thermal_bridge_width"), NaN);
      if (gap > 0) item.reliefAirGap = gap;
      if (bridge > 0) item.reliefConductorWidth = bridge;
      if (hatch) {
        const hw = num(val(fill, "hatch_thickness"), .15), hg = num(val(fill, "hatch_gap"), .5), ho = num(val(fill, "hatch_orientation"), 0);
        item.hatchWidth = hw > 0 ? hw : .15; item.hatchPitch = Math.max(item.hatchWidth * 1.01, (hg > 0 ? hg : .5) + item.hatchWidth);
        item.hatchAngle = [0, 45, 90].reduce((b, a) => Math.abs(n360(ho) % 180 - a) < Math.abs(n360(ho) % 180 - b) ? a : b, 45);
      }
      doc.items.push(item);
      L.pours.set(item, connect?.[1] === "thru_hole_only");
      if (own.length && globalThis.WafflePCBPours?.region) {
        const drawing = doc.pcbDrawing ||= {annotations: {}};
        (drawing.pours ||= []).push(...own.map(f => {
          const region = WafflePCBPours.region([f.ring], l, net, {polygon: item.id, source: "kicad", links: []});
          storedFills?.set(f.source, region);
          return region;
        }));
        drawing.sourceFill = true;
      } else if (fill?.[1] === "yes") {
        // KiCad filled this zone and produced 0 copper islands: remember it so adoptStored signs it
        // alongside zones with stored fills instead of leaving it stale and cascading a layer repour.
        const drawing = doc.pcbDrawing ||= {annotations: {}};
        (drawing.sourceEmptyPours ||= []).push(item.id);
      }
      }
    }
    if (layers.some(l => isCopper(L.layer(l)))) notes.add(fills.length ? "Zones import as polygon pours with their stored fill, which counts for connectivity until you repour" : "Zones import as unpoured polygon pours. Repour them before fabrication");
  }

  // How KiCad joins a pad to the zones of its net: by the pad's own zone_connect, else its footprint's, else
  // the zone's setting. Each pour names the pads that join in another way than its own (connectOverrides).
  const ZONE_CONNECT = ["none", "relief", "direct"], DRILLED_ONLY = 3;
  function joinPads(pours, padsOf, notes) {
    const without = [], pourLayersByNet = new Map();
    for (const pour of pours.keys()) {
      let layers = pourLayersByNet.get(pour.net);
      if (!layers) pourLayersByNet.set(pour.net, layers = new Set());
      layers.add(pour.layer);
    }
    for (const [net, pads] of padsOf) {
      const layers = pourLayersByNet.get(net);
      for (const p of pads)
        if (p.own && (!layers || (p.layer !== "Multi" && !layers.has(p.layer)))) without.push(p.part ? (p.part.ref || "?") + " pad " + (p.number || "without a number") : "free pad " + (p.number || p.pad?.id || "?"));
    }
    if (without.length) notes.add("Pad zone connections without a zone of the pad's net are not kept (" + named(without, 8) + ")");
    for (const [pour, drilledOnly] of pours) {
      const pads = (padsOf.get(pour.net) || []).filter(p => p.layer === "Multi" || p.layer === pour.layer);
      if (!drilledOnly && pads.every(p => p.connect === undefined)) continue;
      const byKey = new Map(), overrides = {};
      for (const p of pads) {
        const connect = p.connect ?? (drilledOnly ? DRILLED_ONLY : undefined);
        const key = p.part ? p.part.id + ":" + (p.number || "#" + p.index) : p.pad.id;
        const style = connect === DRILLED_ONLY ? p.drilled ? "relief" : "direct" : ZONE_CONNECT[connect] ?? pour.connectStyle;
        listAt(byKey, key).push({place: p.part ? p.part.id + ":#" + p.index : p.pad.id, style});
      }
      for (const [key, joins] of byKey) {
        // Pads of one number that join in different ways are named by their place in the footprint.
        const alike = joins.every(j => j.style === joins[0].style);
        for (const {place, style} of alike ? joins.slice(0, 1) : joins) if (style !== pour.connectStyle) overrides[alike ? key : place] = style;
      }
      if (Object.keys(overrides).length) pour.connectOverrides = overrides;
    }
  }

  // ------------------------------------------------------------ schematics
  const ELECTRICAL = KR.PIN_ELECTRICAL_FROM_KICAD;
  const LABEL_IO = KR.LABEL_IO_FROM_KICAD;
  function globalShapeLoss(shape) {
    if (shape === "tri_state") return "Tri-state global labels use bidirectional off-sheet connectors.";
    if (shape === "passive") return "Passive global labels keep an unspecified direction and use the native untyped connector outline.";
    if (shape && !Object.hasOwn(LABEL_IO, shape)) return "An unknown global-label shape uses an unspecified off-sheet connector.";
  }
  // The pin numbers a KiCad 10 number stands for: pins stacked at one point are written as one pin with a
  // list, "[1-3,5]" or "[A1-A3,C1]". KiCad takes anything it can't read as a list for an ordinary number.
  function pinNumbers(number) {
    if (!/^\[.*\]$/.test(number)) return [number];
    const out = new Set();
    for (const entry of number.slice(1, -1).split(",").filter(Boolean)) {
      if (!entry.includes("-")) { out.add(entry); continue; }
      const [a, b, ...rest] = entry.split("-").map(end => /^(.*?)(\d{1,9})$/.exec(end));
      if (!a || !b || rest.length || a[1] !== b[1] || +a[2] > +b[2] || +b[2] - +a[2] >= 10000) return [number];
      for (let n = +a[2]; n <= +b[2]; n++) out.add(a[1] + n);
    }
    return out.size && out.size <= 10000 ? [...out] : [number];
  }
  // A field, text or drawing marked private belongs to KiCad's symbol editor: (property private "Name" "Value" ...).
  const isPrivate = n => n[1] === "private" && !(n[0] === "text" && isL(n[2])) && !(n[0] === "property" && isL(n[3]));
  const propertyOf = n => isPrivate(n) ? n.slice(2, 4) : n.slice(1, 3);
  // A library symbol as one Waffle definition with gates: KiCad unit u becomes part u (unit 0, shared
  // by every unit, becomes part 0) and body style s becomes display mode s-1 (style 0 shared; two
  // styles are alt:false and alt:true). Coordinates go to Waffle's Y-down part frame (library symbols
  // are drawn Y up). -> {symbol, schDrawing? (the pin names and numbers KiCad shows), parts}
  function symbolGeometry(lib, audit) {
    if (!audit) return readSymbolGeometry(lib);
    const pending = pendingObservations(audit);
    let result;
    try { result = readSymbolGeometry(lib, pending); }
    catch (error) {
      pending.finish("dropped", "The containing symbol geometry could not be read.");
      throw error;
    }
    pending.finish();
    return result;
  }
  function readSymbolGeometry(lib, audit) {
    if (audit) {
      audit.children(lib, audit.address(lib));
      const properties = new Set(["symbol", "extends", "property", "power", "pin_names", "pin_numbers", "in_bom", "on_board", "exclude_from_sim", "embedded_fonts", "body_styles"]);
      for (const node of lib) if (isL(node) && !properties.has(node[0])) audit.record("symbol-setting", "dropped", node, null, unsupported);
    }
    const map = KR.symPointFromKiCad;
    const shapes = [], drawnPins = [];
    const pinNamesNode = one(lib, "pin_names"), pinNamesOffset = num(val(pinNamesNode, "offset"), NaN);
    const namesHidden = flag(pinNamesNode, "hide"), numbersHidden = flag(one(lib, "pin_numbers"), "hide");
    const sections = all(lib, "symbol").map(s => { const m = /_(\d+)_(\d+)$/.exec(s[1] || ""); return {s, unit: m ? +m[1] : 0, style: m ? +m[2] : 0}; });
    const parts = Math.max(1, ...sections.map(x => x.unit)), styles = Math.max(1, ...sections.map(x => x.style));
    if (parts > 64) throw Error("A symbol declares more than 64 units.");
    if (styles > 64) throw Error("A symbol declares more than 64 body styles.");
    const styleNames = (one(lib, "body_styles") || []).slice(1).filter(n => typeof n === "string" && n !== "demorgan");
    if (audit) for (const {s} of sections) audit.children(s, audit.address(s));
    const observePin = ({k, pins}) => {
      if (!audit) return;
      const pin = pins[0];
      const reason = reasons(!Object.hasOwn(ELECTRICAL, k[1]) || ["power_in", "power_out", "free", "no_connect"].includes(k[1]) || pin.kicadPinStyle ?
        "KiCad pin type or pin-end artwork is simplified in the native symbol." : "", pin.alternates ? "Alternate functions keep their names, not their pin types." : "");
      audit.record("pin", reason ? "approximated" : "kept", k, pin, reason);
    };
    for (const {s: u, unit, style} of sections) for (const k of u) {
      if (!isL(k)) continue;
      const shapeIndex = audit && shapes.length;
      const tag = {...(parts > 1 && unit > 0 ? {part: unit} : {}), ...(styles > 1 && style > 0 ? {...(style <= 2 ? {alt: style === 2} : {}), ...(styles > 2 ? {displayMode: style - 1} : {})} : {})};
      const head = k[0], fill = fillOn(k), width = Math.max(0, strokeWidth(k)), boxText = head === "text_box" && plain(k[1]); // below 0 KiCad draws the fill alone
      if (strokeWidth(k) < 0 && !fill && !boxText) { audit?.record(head === "text_box" ? "label" : "graphic", "dropped", k, null, "KiCad draws nothing for a shape without a line, a fill and a text."); continue; }
      if (isPrivate(k)) { audit?.record(head === "text" ? "label" : "graphic", "dropped", k, null, "KiCad shows private artwork only in its symbol editor."); continue; }
      if (head === "polyline" || head === "bezier") {
        const p = head === "bezier" ? bezierPath(pts(k).map(map)) : {points: pts(k).map(map)};
        if (p.points.length >= 2) shapes.push({kind: "path", style: "body", ...p, closed: false, fill, width, ...tag});
      } else if (head === "rectangle") {
        const a = xy(k, "start"), b = xy(k, "end");
        if (a && b) shapes.push({kind: "path", style: "body", points: [a, [b[0], a[1]], b, [a[0], b[1]], a].map(map), closed: true, fill, width, ...tag});
      } else if (head === "circle") {
        const c = xy(k, "center");
        if (c) shapes.push({kind: "circle", style: "body", ...pointXY(map(c)), r: num(val(k, "radius"), 1), width, ...(fill ? {fill: true} : {}), ...tag});
      } else if (head === "arc") {
        const through = [xy(k, "start"), xy(k, "mid"), xy(k, "end")];
        let drawn = null;
        if (through.every(Boolean)) {
          const [a, m, b] = through.map(map);
          drawn = symbolArc(G().arc3(a, m, b), G().arcFrom3(a, m, b));
        } else {
          // The radius form (KiCad 5): the exact centre and counter-clockwise angles, Y up.
          const rad = one(k, "radius"), c = xy(rad, "at"), r = num(val(rad, "length")), ang = one(rad, "angles");
          if (c && r && ang) {
            const a0 = num(ang[1]), sweep = ((num(ang[2]) - a0) % 360 + 360) % 360 || 360, at = map(c);
            drawn = symbolArc(G().arcPoints(at, r, -a0, -sweep), {kind: "arc", c: at, r, start: a0, end: a0 + sweep, ccw: true});
          }
        }
        if (drawn) shapes.push({kind: "path", style: "body", ...drawn, closed: false, fill, width, ...tag});
      } else if (head === "text") {
        const at = one(k, "at");
        if (!at || hidden(k)) { audit?.record("label", "dropped", k, null, "Hidden or unpositioned symbol text is omitted."); continue; }
        const a = num(at[3]) / 10, size = textSize(k), justify = one(one(k, "effects"), "justify") || [];
        const [dx, dy] = A.rotate([0, size * KR.textBaseline(justify)], -a);
        const p = map([num(at[1]), num(at[2])]), align = justify.includes("left") ? "left" : justify.includes("right") ? "right" : "center";
        shapes.push({kind: "text", x: r4(p[0] + dx), y: r4(p[1] + dy), text: plain(k[1]), size, style: "body", align, ...(a ? {angle: r4(-a)} : {}), ...tag});
      } else if (head === "text_box") {
        const at = one(k, "at"), sz = xy(k, "size");
        if (!at || !sz || hidden(k)) { audit?.record("label", "dropped", k, null, "Hidden or unpositioned symbol text box is omitted."); continue; }
        const p0 = [num(at[1]), num(at[2])], p1 = [p0[0] + sz[0], p0[1] + sz[1]], a = num(at[3]); // in degrees, unlike a symbol text
        if (strokeWidth(k) >= 0 || fill) shapes.push({kind: "path", style: "body", points: [p0, [p1[0], p0[1]], p1, [p0[0], p1[1]], p0].map(map), closed: true, fill, width, ...tag});
        if (boxText) {
          const size = textSize(k), justify = one(one(k, "effects"), "justify") || [];
          const align = justify.includes("left") ? "left" : justify.includes("right") ? "right" : "center";
          // (margins left top right bottom), inside the box; Y is up here.
          const [left, top, right, bottom] = [1, 2, 3, 4].map(i => num(one(k, "margins")?.[i]));
          const sides = {left: Math.min(p0[0], p1[0]) + left, right: Math.max(p0[0], p1[0]) - right, top: Math.max(p0[1], p1[1]) - top, bottom: Math.min(p0[1], p1[1]) + bottom};
          const middle = {x: (sides.left + sides.right) / 2, y: (sides.top + sides.bottom) / 2}, stands = justify.includes("top") ? "top" : justify.includes("bottom") ? "bottom" : "";
          // Text turned a quarter counter-clockwise starts at the bottom of the box, with its top at the left side.
          const [cx, cy] = a % 180 ? [sides[{top: "left", bottom: "right"}[stands]] ?? middle.x, sides[{left: "bottom", right: "top"}[align]] ?? middle.y] : [sides[align] ?? middle.x, sides[stands] ?? middle.y];
          const [dx, dy] = A.rotate([0, size * KR.textBaseline(justify)], -a), p = map([cx, cy]);
          shapes.push({kind: "text", x: r4(p[0] + dx), y: r4(p[1] + dy), text: boxText, size, style: "body", align, ...(a ? {angle: r4(-a)} : {}), ...tag});
        }
      } else if (head === "pin") {
        const at = one(k, "at"), len = num(val(k, "length"), 2.54), ang = num(at?.[3]) * Math.PI / 180;
        const c = [num(at?.[1]), num(at?.[2])], body = [c[0] + len * Math.cos(ang), c[1] + len * Math.sin(ang)];
        const number = String(val(k, "number") ?? ""), pinName = unescape(val(k, "name") ?? ""), name = pinName === "~" ? "" : pinName, isHidden = flag(k, "hide");
        const hideName = namesHidden || hidden(one(k, "name")), hideNumber = numbersHidden || hidden(one(k, "number"));
        const altRecords = all(k, "alternate").map(x => ({name: unescape(x[1] ?? ""), electrical: typeof x[2] === "string" ? x[2] : "unspecified", style: typeof x[3] === "string" ? x[3] : "line"})).filter(a => a.name);
        const [hx, hy] = map(c), inner = map(body), alternates = [...new Set(altRecords.map(a => a.name))];
        const {electrical, kicadElectrical} = KR.kicadPinElectricalToWaffle(k[1]);
        const direction = map([-Math.cos(ang), -Math.sin(ang)]).map(v => Math.round(v) + 0), kicadPinStyle = KR.kicadPinStyleToWaffle(k[2]);
        const pinOrientation = Object.keys(A.PIN_DIR).find(key => A.same(A.PIN_DIR[key], direction));
        // A bubble and a clock wedge are the shared pin art (Waffle.pinArt), as the Symbol Editor draws them.
        const marks = /^(inverted)?_?(clock)?$/.exec(kicadPinStyle);
        const pins = pinNumbers(number).map(number => ({
          x: hx, y: hy, number, name, hidden: isHidden, electrical,
          ...(kicadElectrical && KR.PIN_ELECTRICAL_TO_KICAD[electrical] !== kicadElectrical ? {kicadElectrical} : {}),
          ...(marks ? {...(marks[1] ? {inverted: true} : {}), ...(marks[2] ? {clock: true} : {}), length: len, orientation: pinOrientation}
            : {...(kicadPinStyle !== "line" ? {kicadPinStyle} : {}), ...(!(len > 0) && pinOrientation ? {orientation: pinOrientation} : {})}),
          ...(hideName ? {hideName} : {}), ...(hideNumber ? {hideNumber} : {}),
          ...(alternates.length ? {alternates, kicadAlternates: altRecords} : {}),
          ...tag
        }));
        const shown = {name: hideName ? "" : overlined(name), number: hideNumber ? "" : pins.length > 1 ? stackLabel(number, pins) : number};
        const drawn = {k, unit, style, pins,
          lead: isHidden || !(len > 0) ? null : marks ? A.pinArt(pins[0], direction, len, tag) : [{kind: "path", style: "body", points: [[hx, hy], inner], closed: false, fill: false, width: 0, ...tag}],
          text: !isHidden && (shown.name || shown.number) && [{start: inner, end: [hx, hy], direction, ...shown, ...tag}]};
        drawnPins.push(drawn);
        if (style <= 1) observePin(drawn);
      }
      if (audit && head !== "pin") {
        const shape = shapes[shapeIndex], kind = head === "text" || head === "text_box" ? "label" : ["polyline", "bezier", "rectangle", "circle", "arc"].includes(head) ? "graphic" : "unknown";
        const reason = !shape ? kind === "unknown" ? unsupported : malformed : reasons(curved(k) && !shape.arc && !shape.bezier && tessellated, head === "text_box" && "The text of the box is not wrapped to its width.",
          head === "rectangle" && num(val(k, "radius")) > 0 && "The rounded corners of the rectangle are drawn square.", inkLoss(k));
        audit.record(kind, !shape ? "dropped" : reason ? "approximated" : "kept", k, shape, reason);
      }
    }
    if (styles > 1) { shareStylePins(drawnPins, styles); for (const d of drawnPins) if (d.style > 1) observePin(d); }
    const text = [];
    for (const d of drawnPins) {
      shapes.push(...d.lead || []);
      text.push(...d.text || []);
    }
    // Canonical pin order across shared (style 0) and style-specific sub-symbols so multi-body-style
    // symbols keep stable pin ordering across KiCad export -> re-import -> re-export.
    const orderedPins = styles > 1
      ? drawnPins.filter(d => !d.shared).sort((a, b) => (a.unit - b.unit) || ((A.itemDisplayMode(a.pins[0]) == null ? 0 : A.itemDisplayMode(a.pins[0]) + 1) - (A.itemDisplayMode(b.pins[0]) == null ? 0 : A.itemDisplayMode(b.pins[0]) + 1))).flatMap(d => d.pins)
      : drawnPins.flatMap(d => d.shared ? [] : d.pins);
    const symbol = {shapes, pins: orderedPins};
    if (Number.isFinite(pinNamesOffset) && pinNamesOffset >= 0 && pinNamesOffset <= 100) symbol.pinNamesOffset = pinNamesOffset;
    if (parts > 1) symbol.parts = parts;
    if (styles > 1) symbol.alternate = true;
    if (styles > 2 || styles > 1 && styleNames.length) symbol.displayModes = Array.from({length: styles}, (_, i) => styleNames[i] || (i ? "Body style " + (i + 1) : "Normal"));
    return {symbol, ...(text.length ? {schDrawing: {pins: text}} : {}), parts};
  }
  // KiCad's overbar, ~{RST}, as the sheet painter's per-character bars (sch-appearance.js): R\S\T\.
  const overlined = name => name.replace(/~\{([^}]*)\}/g, (_, s) => s.replace(/./gu, "$&\\"));
  // Stacked pins show their numbers as KiCad does, without the brackets; a list too long to draw shows its ends.
  const stackLabel = (number, pins) => number.length <= 18 ? number.slice(1, -1) : pins[0].number + "…" + pins.at(-1).number;
  // A pin at the same place in every body style is one pin of all of them, as the Altium reader has it. Its
  // line or text stays with each style where they differ. Any other pin belongs to its own style.
  function shareStylePins(drawnPins, styles) {
    const groups = new Map();
    for (const d of [...drawnPins].sort((a, b) => a.style - b.style)) if (d.style > 0) {
      const p = d.pins[0], key = JSON.stringify([d.unit, p.x, p.y, d.pins.map(q => q.number), p.name, p.electrical, p.hidden, p.inverted, p.clock, p.kicadPinStyle]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(d);
    }
    const untag = x => { delete x.alt; delete x.displayMode; };
    const drawing = list => JSON.stringify(list?.map(x => [x.points, x.x, x.y, x.start, x.name, x.number]));
    for (const [first, ...others] of groups.values()) {
      if (others.length !== styles - 1 || new Set([first, ...others].map(d => d.style)).size !== styles) continue;
      first.pins.forEach(untag);
      for (const part of ["lead", "text"]) if (first[part] && others.every(d => drawing(d[part]) === drawing(first[part]))) {
        first[part].forEach(untag);
        for (const d of others) d[part] = null;
      }
      for (const d of others) { d.shared = true; d.pins = first.pins; }
    }
  }
  const pointXY = p => ({x: p[0], y: p[1]});
  function libProps(lib) {
    const out = F().dict();
    for (const p of all(lib, "property")) { const [key, value] = propertyOf(p); out[key] = String(value ?? ""); }
    return out;
  }
  function powerStyle(name, value) {
    const s = (name + " " + value).toLowerCase();
    if (/earth|chassis/.test(s)) return "earth";
    if (/gnd|vss|ground|^0v|\b0v\b/.test(s)) return "gnd";
    return "bar";
  }

  // KiCad paper coordinates start at the top left. Keep named sheets editable and retain
  // the physical dimensions for formats outside the template catalogue.
  function readPaper(doc, paper, notes) {
    if (!paper) return;
    const name = String(paper[1]), portrait = paper.includes("portrait");
    const size = /^[ABCDE]$/.test(name) ? "ANSI " + name : /^A[0-4]$/.test(name) ? name :
      ({USLetter:"Letter", USLegal:"Legal", USLedger:"Tabloid"})[name];
    if (size) { doc.sheet = {size, orientation: portrait ? "portrait" : "landscape"}; return; }
    let w, h;
    if (name === "User") {
      w = Number(paper[2]); h = Number(paper[3]);
      if (![w,h].every(v => Number.isFinite(v) && v > 0)) { notes.add("Invalid custom paper dimensions."); return; }
      // Eeschema clamps custom page dimensions between one and 120 inches.
      const clamp = v => Math.max(25.4, Math.min(3048,v));
      if (clamp(w) !== w || clamp(h) !== h) notes.add("Custom paper dimensions were limited to KiCad’s schematic paper range.");
      w = clamp(w); h = clamp(h);
    } else if (name === "A5") { w = 210; h = 148; }
    else if (name === "GERBER") { w = h = 812.8; }
    else { notes.add("Unrecognised schematic paper " + name + "."); return; }
    if (portrait && w > h) [w,h] = [h,w];
    doc.schDrawing = {width:w, height:h, grid:2.54, border:true, zones:false, frame:[]};
  }

  // The fields of a library symbol that the import leaves out, each reported once. A part has the fields KiCad copied to its symbol.
  function lostLibraryFields(audit, seen, lib, parts, fields) {
    for (const p of all(lib, "property")) {
      const reason = seen.has(p) ? "" : p[1] === "ki_locked" ? parts > 1 && WaffleKiCadRecords.UNIT_LOCK
        : String(p[2] ?? "").trim() && !fields[p[1]] && !isPrivate(p) && !/^(Reference|Value|Footprint|Datasheet|Description|ki_.*)$/.test(p[1]) && "A placed symbol does not have this field of its library symbol.";
      if (reason) { seen.add(p); audit.record("component-field", "dropped", p, null, reason); }
    }
  }

  function readSheet(name, text, sink) {
    const t = isRawSource(text) ? WaffleSexpr.parse(text, {pts: true}) : text;
    if (t[0] !== "kicad_sch") throw Error("This is not a KiCad schematic (kicad_sch).");
    requireRecords(t);
    const audit = observations(sink, name);
    audit?.children(t);
    const seenLibs = audit && new Set(), usedPower = audit && new Set();
    const libNodes = one(t, "lib_symbols");
    if (audit && libNodes) audit.children(libNodes, "lib_symbols");
    const version = num(val(t, "version"), 0), notes = F().notebook(), defs = F().definitions();
    if (version && version < 20211123) notes.add("This sheet predates KiCad 6 (format " + version + "). It was read with the KiCad 6 rules; check the result.");
    noteUnknown(t, head => SHEET_META.has(head) || SCHEMATIC_KINDS.has(head), version, notes);
    const doc = A.sheet("schematic", F().stem(name));
    doc.sourceName = name;
    titleBlocks.set(doc, titleBlock(t));
    const paper=one(t,"paper"), paperNotes=[];
    readPaper(doc,paper,{add:msg=>{notes.add(msg);paperNotes.push(msg);}});
    const hasPaper = !!(doc.sheet?.size || doc.schDrawing);
    if (hasPaper) doc.sheetOrigin = "top-left";
    if (paper) audit?.record("page-setting", hasPaper ? (paperNotes.length ? "approximated" : "kept") : "dropped",paper,null,paperNotes.join(" ") || undefined);
    const libs = new Map(all(libNodes, "symbol").map(s => [String(s[1]), s])), instances = new Map();
    for (const p of all(one(t, "symbol_instances"), "path")) {
      const path = String(p[1]), cut = path.lastIndexOf("/"), uuid = path.slice(cut + 1);
      if (!instances.has(uuid)) instances.set(uuid, []);
      instances.get(uuid).push({below: path.slice(0, cut), reference: String(val(p, "reference") ?? ""), unit: num(val(p, "unit"), 1)});
    }
    const sheetUuid = String(val(t, "uuid") || ""), symbols = new Map(), powerPins = new Map();
    let multiUnit = false;
    function readSheetItem(k, loss) {
      const head = k[0], add = (kind, fields) => doc.items.push({id: A.id(), ...sourceIdentity(k), kind, ...fields});
      if (head === "symbol") {
        const libId = String(val(k, "lib_name") ?? val(k, "lib_id") ?? ""), lib = libs.get(libId) || libs.get(String(val(k, "lib_id")));
        if (!lib) { loss?.("part", "The placed symbol has no embedded library geometry."); notes.add("Symbols without embedded library geometry omitted"); return; }
        const at = one(k, "at"), x = num(at?.[1]), y = num(at?.[2]), ka = num(at?.[3]);
        // KiCad turns a symbol by its angle and then mirrors it on screen ("mirror x" flips Y,
        // "mirror y" flips X): rotate-then-mirror, the order eeschema's SetOrientation composes.
        // Waffle mirrors local X and then rotates, so a mirrored symbol turns the other way:
        // flipX∘R(-a) = R(a)∘flipX, and flipY = R(180)∘flipX. Checked against real designs whose
        // board pad nets fix the pin order of two-pin parts at 90°/270° with a mirror.
        const mirror = val(k, "mirror"), my = mirror === "x" ? -1 : 1;
        const angle = r4(norm(mirror === "x" ? ka + 180 : mirror === "y" ? ka : -ka)), mirrored = mirror === "x" || mirror === "y";
        const style = num(val(k, "convert") ?? val(k, "body_style"), 1);
        const uuid = String(val(k, "uuid") || val(k, "tstamp") || A.id());
        const fields = F().dict();
        for (const p of all(k, "property")) fields[p[1]] = p;
        const lp = libProps(lib);
        let ref = String(fields.Reference?.[2] ?? lp.Reference ?? "U?");
        const paths = instancePaths(k);
        const instance = instances.get(uuid)?.[0] || paths.find(p => p.path === "/" + sheetUuid) || paths[0];
        if (instance?.reference) ref = instance.reference;
        const value = String(fields.Value?.[2] ?? lp.Value ?? "");
        const frame = {x, y, angle, ...(mirrored ? {mirror: true} : {})};
        if (one(lib, "power") || ref.startsWith("#PWR")) {
          if (!powerPins.has(lib)) powerPins.set(lib, symbolGeometry(lib).symbol.pins[0]);
          const first = powerPins.get(lib);
          const pin = first ? A.world([first.x, first.y], frame) : [x, y];
          // The Value names the net since KiCad 8's format; before it, and without the power flag, a hidden pin does.
          const scope = one(lib, "power"), pinNet = first && A.implicitPowerNet(first), net = pinNet && (!scope || version < 20230221) ? pinNet : value;
          if (/^PWR_FLAG$/i.test(value) || ref.startsWith("#FLG")) { loss?.("power", "PWR_FLAG electrical markers are omitted."); notes.add("PWR_FLAG markers omitted"); return; }
          usedPower?.add(lib);
          if (scope?.[1] === "local") {
            const reason = "Local power symbols import as net labels, which stay on their sheet as KiCad's do";
            loss?.("power", reason + "."); notes.add(reason);
            add("netlabel", {x: P(pin)[0], y: P(pin)[1], text: unescape(net), angle: 0});
            return;
          }
          loss?.("power", "The source symbol is drawn with a native power-port style.");
          const pstyle = powerStyle(libId, value), base = pstyle === "bar" ? 1 : 3;
          // Rotate the symbol's direction, then mirror it (x: up and down swap, y: left and right).
          const turned = ((base + Math.round(ka / 90)) % 4 + 4) % 4;
          add("power", {x: P(pin)[0], y: P(pin)[1], text: unescape(net), style: pstyle,
            direction: my < 0 ? (4 - turned) % 4 : mirror === "y" ? (6 - turned) % 4 : turned, showName: !hidden(fields.Value || [])});
          return;
        }
        const footprint = String(fields.Footprint?.[2] ?? lp.Footprint ?? "");
        const key = JSON.stringify([libId, nameOf(footprint)]);
        let entry = symbols.get(key);
        if (!entry) {
          const observeLib = audit && !seenLibs.has(lib) ? audit : null;
          const geo = symbolGeometry(lib, observeLib), libName = nameOf(String(val(k, "lib_id") || libId));
          const def = defs.add({id: A.id(), name: libName, description: lp.Description || lp.ki_description || "",
            category: "KiCad symbols", prefix: (lp.Reference || ref).replace(/[?\d]+$/, "") || "U", value: lp.Value || value,
            symbol: geo.symbol, ...(geo.schDrawing ? {schDrawing: geo.schDrawing} : {}), footprintName: nameOf(footprint), parameters: KR.symbolParameters(lp), sourceName: name}, key);
          symbols.set(key, entry = {def, parts: geo.parts});
          if (observeLib) {
            seenLibs.add(lib); audit.record("symbol-definition", "kept", lib, def);
          }
        }
        if (audit) lostLibraryFields(audit, seenLibs, lib, entry.parts, fields);
        const def = entry.def, parameters = {};
        for (const key of Object.keys(fields)) if (!["Reference", "Value", "Footprint"].includes(key) && fields[key][2]) F().put(parameters, key === "Datasheet" ? "DATASHEET" : key, String(fields[key][2]));
        const item = {id: A.id(), kind: "part", def: def.id, ref, value, link: linkOf(uuid), pinNets: {}, x, y, angle};
        Object.assign(item, sourceIdentity(k), {kicadUuid: uuid});
        if (paths.length) item.kicadPaths = paths;
        if (mirrored) item.mirror = true;
        if (entry.parts > 1) { item.unit = clampUnit(instance?.unit ?? num(val(k, "unit"), 1), entry.parts); multiUnit = true; }
        if (style > 1 && style <= A.displayModesOf(def.symbol).length) Object.assign(item, style === 2 ? {alt: true} : {displayMode: style - 1});
        const local = p => { const q = A.rotate([p[0] - x, p[1] - y], -angle); return (mirrored ? [-q[0], q[1]] : q).map(r4); };
        if (fields.Reference) { const p = xy(fields.Reference, "at"); if (p) item.refAt = local(p); if (hidden(fields.Reference)) item.showRef = false; }
        if (fields.Value) { const p = xy(fields.Value, "at"); if (p) item.valueAt = local(p); item.showValue = !hidden(fields.Value); }
        if (Object.keys(parameters).length) item.parameters = parameters;
        applyFlags(item, item.kicadExclusions = exclusions(k));
        for (const p of all(k, "pin")) if (val(p, "alternate")) alternates.push(ref + " pin " + p[1] + " (" + val(p, "alternate") + ")");
        const wires = hiddenPowerWires(item, def);
        doc.items.push(item, ...wires);
        if (wires.length) notes.add("Hidden power pins joined their implicit global nets through zero-length named wires");
      } else if (head === "wire" || head === "bus") {
        const p = pts(k).map(P);
        if (p.length >= 2) add(head, {points: p});
      } else if (head === "junction" || head === "no_connect") add(SCHEMATIC_KINDS.get(head), pointXY(xy(k, "at")));
      else if (head === "bus_entry") {
        const p = xy(k, "at"), s = xy(k, "size") || [2.54, 2.54], size = Math.hypot(s[0], s[1]) / Math.SQRT2;
        if (size > 0) add("busentry", {x: p[0], y: p[1], size: r4(size), angle: r4(Math.atan2(s[1], s[0]) * 180 / Math.PI + 45)});
      } else if (head === "label" || head === "global_label" || head === "hierarchical_label") {
        const at = one(k, "at"), x = num(at?.[1]), y = num(at?.[2]), angle = r4(norm(-num(at?.[3]))), textV = unescape(k[1]);
        if (!textV) return;
        const classes = netClassFields(k), bus = !!globalThis.WaffleSchObjects?.isBus?.(textV), netClass = classes.length && !bus ? {netClass: classes.join(",")} : {};
        if (classes.length && bus) notes.add("Net classes set on bus labels are not kept (" + textV + ": " + classes.join(", ") + ")");
        if (head === "label") add("netlabel", {x, y, text: textV, angle, ...netClass});
        else {
          const shape = val(k, "shape"), io = Object.hasOwn(LABEL_IO, shape) ? LABEL_IO[shape] : "unspecified";
          if (head === "global_label") {
            add("offsheet", {x, y, text: textV, angle, ...(io === "unspecified" ? {} : {io}), ...netClass});
            const loss = globalShapeLoss(shape);
            if (loss) notes.add(loss);
          } else add("port", {x, y, text: textV, io, angle, ...netClass});
        }
      } else if (head === "text") {
        const at = one(k, "at");
        if (!at || !k[1]) return;
        add("label", {x: num(at[1]), y: num(at[2]), text: plain(k[1]), angle: -num(at[3]) || 0, size: textSize(k)});
      } else if (head === "text_box") {
        const at = xy(k, "at") || xy(k, "start"), size = xy(k, "size");
        if (at && size && size[0] > 0 && size[1] > 0) doc.items.push({id: A.id(), kind: "textframe", x: at[0], y: at[1], w: size[0], h: size[1], text: plain(k[1])});
      } else if (["polyline", "rectangle", "circle", "arc", "bezier"].includes(head)) {
        let p, exact = {};
        if (head === "polyline") p = pts(k);
        else if (head === "bezier") ({points: p, ...exact} = bezierPath(pts(k)));
        else if (head === "rectangle") { const a = xy(k, "start"), b = xy(k, "end"); p = [a, [b[0], a[1]], b, [a[0], b[1]], a]; }
        else if (head === "circle") p = G().circlePoints(xy(k, "center"), num(val(k, "radius"), 1));
        else { const through = {a: xy(k, "start"), m: xy(k, "mid"), b: xy(k, "end")}; p = G().arc3(through.a, through.m, through.b); exact = drawnArc(through); }
        if (p?.length >= 2) add("graphic", {points: p.map(P), ...exact, width: strokeWidth(k)});
      } else if (head === "sheet") {
        const at = xy(k, "at"), size = xy(k, "size");
        if (!at || !size) return;
        const props = F().dict();
        for (const p of all(k, "property")) props[p[1]] = String(p[2] ?? "");
        const sheetName = props.Sheetname ?? props["Sheet name"] ?? "Sheet", file = props.Sheetfile ?? props["Sheet file"] ?? "";
        const entries = [];
        audit?.children(k, audit.address(k));
        for (const p of all(k, "pin")) {
          const q = xy(p, "at"), e = 0.01;
          if (!q) { audit?.record("sheet-entry", "dropped", p, null, malformed); continue; }
          const side = Math.abs(q[0] - at[0]) < e ? "left" : Math.abs(q[0] - at[0] - size[0]) < e ? "right" : Math.abs(q[1] - at[1]) < e ? "top" : "bottom";
          entries.push({id: A.id(), name: unescape(p[1]), side, offset: r4(side === "left" || side === "right" ? q[1] - at[1] : q[0] - at[0]), io: Object.hasOwn(LABEL_IO, p[2]) ? LABEL_IO[p[2]] : "unspecified"});
          if (audit) {
            const reason = ioApprox(p[2]) ? "The source I/O type is mapped to a native direction." : undefined;
            audit.record("sheet-entry", reason ? "approximated" : "kept", p, entries.at(-1), reason);
          }
        }
        add("sheetsymbol", {x: at[0], y: at[1], w: size[0], h: size[1], name: sheetName, sheet: "", ...(file ? {file} : {}), entries, kicadUuid: String(val(k, "uuid") || ""), kicadExclusions: exclusions(k), kicadPaths: instancePaths(k)});
      } else if (head === "image") {
        const data=one(k,"data"),center=xy(k,"at"),scale=num(val(k,"scale"),1);
        const encoded=data?.slice(1).join("")||"";
        if(!center || !(scale>0) || !encoded || encoded.length>7999900 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)){
          notes.add("Unsupported embedded image data or dimensions.");return;
        }
        const bytes=F().base64(encoded),meta=WaffleSexpr.pngInfo(bytes);
        if(!meta){notes.add("Unsupported embedded image encoding.");return;}
        const w=meta.width*25.4/meta.ppi*scale,h=meta.height*25.4/meta.ppi*scale;
        doc.items.push({id:A.id(),kind:"image",x:r4(center[0]-w/2),y:r4(center[1]-h/2),w:r4(w),h:r4(h),
          src:"data:image/png;base64,"+encoded,extent:[meta.width,meta.height],name:"KiCad image.png"});
      }
      else if (DIRECTIVE_HEADS.has(head)) directives.push(k);
      else if (head === "rule_area" || head === "table") notes.add("Rule areas and tables omitted");
    }
    const directives = [], alternates = [];
    for (const k of t) {
      if (!isL(k)) continue;
      const first = audit && doc.items.length;
      let reason, kind;
      F().guard(notes, () => readSheetItem(k, audit && ((k, message) => { kind = k; reason = message; })));
      if (audit && k[0]!=="paper" && !SHEET_META.has(k[0]) && !DIRECTIVE_HEADS.has(k[0])) {
        const item = doc.items[first], head = k[0];
        kind ||= item?.kind || SCHEMATIC_KINDS.get(head) || "unknown";
        if (!reason && item) {
          if (curved(k) && !item.arc && !item.bezier || head === "circle") reason = tessellated;
          else if (head === "global_label") reason = globalShapeLoss(val(k, "shape"));
          else if (head === "hierarchical_label" && ioApprox(val(k, "shape"))) reason = "The source label's electrical shape is simplified.";
          else if (head === "symbol" && doc.items.length > first + 1) reason = "Hidden power pins use generated named wires to retain their connectivity.";
        } else if (!reason) {
          reason = head === "bus_alias" ? aliasReason : ["part", "wire", "bus", "busentry", "sheetsymbol", "junction", "graphic", "label", "netlabel"].includes(kind) ? malformed : unsupported;
        }
        audit.record(kind, !item && head !== "bus_alias" ? "dropped" : reason ? "approximated" : "kept", k, item, reason);
        // KiCad works out the pages a global label is on (INTERSHEET_REFS) itself.
        if (["label", "global_label", "hierarchical_label"].includes(head)) {
          audit.children(k, audit.address(k));
          for (const f of all(k, "property")) if (!CLASS_FIELD.test(f[1]) && f[2] !== "${INTERSHEET_REFS}" && String(f[2] ?? "").trim())
            audit.record("component-field", "dropped", f, null, "A label keeps its net class and no other field.");
        }
        if (item?.kind === "sheetsymbol" && item.file) {
          let links = sheetLinks.get(doc);
          if (!links) sheetLinks.set(doc, links = []);
          links.push({item, audit, ref: audit.address(k)});
        }
        audit.produced("schematic", k, doc.items, first);
      }
    }
    if (directives.length) F().guard(notes, () => netClassDirectives(doc, directives, new Map(defs.list.map(d => [d.id, d])), notes, audit));
    if (audit) for (const lib of all(libNodes, "symbol")) if (!seenLibs.has(lib)) {
      const power = usedPower.has(lib);
      audit.record("symbol-definition", power ? "approximated" : "dropped", lib, null,
        power ? "The embedded artwork was replaced by native power ports." : "No imported placement used this embedded definition.");
    }
    F().guard(notes, () => openContacts(doc, new Map(defs.list.map(d => [d.id, d])), notes));
    if (alternates.length) notes.add("Alternate pin functions chosen in KiCad are not kept; these pins show their main function: " + named(alternates));
    if (multiUnit) notes.add("Multi-unit symbols import as one gated part; each placed unit is a gate (U1A, U1B)");
    // KiCad nets: local labels belong to their sheet, hierarchical labels meet sheet pins, global
    // labels and power symbols are global, i.e. Waffle's "hierarchical" net identifier scope
    // (import-link.js applies the hint to a new project). Bus groups ("UART{TX RX}") and vectors
    // expand to their members (sch-objects.js), and differently named buses drawn as one bus
    // alias their members (hierarchy.js), as in KiCad.
    doc.netScope = "hierarchical";
    doc.netNaming = "kicad";
    const aliases = all(t, "bus_alias").map(a => [unescape(a[1]), (one(a, "members") || []).slice(1).map(unescape)]);
    if (aliases.length) notes.add("Bus aliases (" + aliases.length + ") " + (aliasReady() ? "are written out as their members in the bus names that use them" : "are not expanded: buses that use one connect only through their member labels"));
    doc.notes = notes.list();
    const result = {documents: [doc], library: defs.list, notes: doc.notes.slice()};
    if (instances.size) result.kicadInstances = instances;
    if (aliases.length) result.kicadBusAliases = aliases;
    doc.kicadUuid = sheetUuid;
    return result;
  }
  // KiCad joins a pin or a wire end to the middle of a wire only at a junction or a label. Waffle joins them
  // where they touch, so each such place is named.
  function openContacts(doc, defs, notes) {
    const wires = doc.items.filter(i => i.kind === "wire" && !i.implicitNet), points = new Map(), names = new Map(), open = new Set();
    const add = (p, name) => { const k = A.pointKey(p); points.set(k, p); names.set(k, name); };
    for (const w of wires) for (const p of [w.points[0], w.points.at(-1)]) add(p, "a wire end");
    for (const i of doc.items) {
      if (i.kind === "part") for (const pin of A.pins(i, defs.get(i.def), "schematic")) add(pin.at, i.ref + " pin " + pin.number);
      else if (i.kind === "power") add([i.x, i.y], "power symbol " + i.text);
    }
    for (const i of doc.items) {
      if (["junction", "netlabel", "port", "offsheet"].includes(i.kind)) points.delete(A.pointKey([i.x, i.y]));
      else if (i.kind === "sheetsymbol") for (const e of i.entries) points.delete(A.pointKey(globalThis.WaffleSchObjects.entryPoint(i, e)));
    }
    globalThis.WaffleHierarchy.joinSegments(points, wires.map(w => [w, w]), .00011, (w, k) => { if (!w.points.some(p => A.pointKey(p) === k)) open.add(k); });
    if (open.size) notes.add("KiCad leaves these open because the wire they touch has no junction there; Waffle connects them. Check: " +
      named([...open].map(k => names.get(k) + " at " + points.get(k).map(r4).join(", ") + " mm")));
  }
  // Net class directive labels (netclass_flag, directive_label) attach at their connection point to a
  // wire or a label. Their Netclass field becomes the netClass directive field (an exact net tag,
  // signals.js §7) on the wire or label there.
  const CLASS_FIELD = /^net ?class$/i;
  const netClassFields = k => all(k, "property").filter(f => CLASS_FIELD.test(f[1])).flatMap(f => String(f[2] ?? "").split(",")).map(x => x.trim()).filter(Boolean);
  function netClassDirectives(doc, list, defs, notes, audit) {
    if (!list.length) return;
    const TOL = .0001;
    const label = i => ["netlabel", "offsheet", "port"].includes(i.kind) && !globalThis.WaffleSchObjects?.isBus?.(i.text);
    const wireSegs = [], labelsByKey = new Map();
    for (const i of doc.items) {
      if (i.kind === "wire") {
        for (let n = 1; n < i.points.length; n++) wireSegs.push({w: i, a: i.points[n - 1], b: i.points[n]});
      } else if (label(i)) {
        const pk = A.pointKey([i.x, i.y]);
        if (!labelsByKey.has(pk)) labelsByKey.set(pk, i);
      }
    }
    const wireGrid = WaffleSpatial.create(wireSegs, s => [Math.min(s.a[0], s.b[0]), Math.min(s.a[1], s.b[1]), Math.max(s.a[0], s.b[0]), Math.max(s.a[1], s.b[1])]);
    const wireAt = p => Number.isFinite(p[0]) && Number.isFinite(p[1])
      ? wireGrid.query([p[0] - TOL, p[1] - TOL, p[0] + TOL, p[1] + TOL]).find(s => A.nearSegment(p, s.a, s.b) < TOL)?.w || null : null;
    let pinByKey = null;
    const pinAt = p => {
      if (!pinByKey) {
        pinByKey = new Map();
        for (const i of doc.items) if (i.kind === "part") {
          for (const q of A.pins(i, defs.get(i.def), "schematic")) {
            const pk = A.pointKey(q.at);
            if (!pinByKey.has(pk)) pinByKey.set(pk, (i.ref || "") + "-" + q.number);
          }
        }
      }
      return pinByKey.get(A.pointKey(p)) || "";
    };
    for (const k of list) {
      const at = xy(k, "at"), p = at && P(at), classes = netClassFields(k);
      const other = all(k, "property").filter(f => !CLASS_FIELD.test(f[1]) && String(f[2] ?? "").trim()).map(f => f[1]);
      const target = p && (wireAt(p) || labelsByKey.get(A.pointKey(p)));
      const pin = p && !target ? pinAt(p) : "";
      let reason = !classes.length ? "The directive label has no Netclass field." : !target ? (pin ? "The directive label touches pin " + pin + " only. Waffle keeps directives on a wire or label." : "No wire or label is under the directive label.") : "";
      if (!reason) {
        const have = String(target.netClass || "").split(",").map(x => x.trim()).filter(Boolean);
        target.netClass = [...new Set([...have, ...classes])].join(",");
        if (other.length) reason = "Fields " + other.slice(0, 4).join(", ") + " are not translated.";
      } else notes.add("Net class directive labels omitted: " + reason);
      audit?.record("directive", !target || !classes.length ? "dropped" : reason ? "approximated" : "kept", k, target && classes.length ? target : null, reason || undefined);
    }
  }
  const clampUnit = (unit, parts) => Math.min(Math.max(1, Math.round(unit)), parts);
  // Every sheet path a symbol or sheet is placed under, with its reference, unit and design variants there (placeSheets).
  const instancePaths = k => all(one(k, "instances"), "project").flatMap(project => all(project, "path").map(p => ({
    project: String(project[1]), path: String(p[1]), reference: String(val(p, "reference") ?? ""), unit: num(val(p, "unit"), 1), variants: all(p, "variant")
  })));
  // What a placed symbol or sheet is left out of. A sheet's exclusions apply to every part below it.
  const exclusions = k => ({dnp: flag(k, "dnp"), bom: val(k, "in_bom") === "no", board: val(k, "on_board") === "no", simulation: flag(k, "exclude_from_sim")});
  // The board and simulation exclusions have no field in Waffle; placeSheets names the parts.
  function applyFlags(part, out) {
    if (out.dnp) part.dnp = true;
    if (out.bom) part.excludeFromBOM = true;
  }
  // KiCad joins a hidden power-input pin to the global net of its name. A zero-length named wire on the
  // pin makes that connection explicit.
  function hiddenPowerWires(part, def) {
    if (!def.symbol.pins.some(pin => A.implicitPowerNet(pin))) return [];
    const wires = new Map();
    for (const pin of A.pins(part, def, "schematic")) {
      const net = A.implicitPowerNet(pin), at = net && pin.at.map(r4);
      // Pins stacked at one point need one wire.
      if (net) wires.set(A.pointKey(at) + "/" + net, {id: A.id(), kind: "wire", points: [at, at.slice()], net, implicitNet: true});
    }
    return [...wires.values()];
  }

  // KiCad net classes by name (the rules above only keep their limits per net): class records in the
  // form signals.js and rules.js read (doc.sourceClasses; altium-rules.js classes()), so the classes
  // become tags and rules can scope to them.
  function classRecords(doc, members) {
    const clean = s => String(s).replace(/[|\r\n]/g, " ");
    const lines = Object.keys(members).sort().map(c => ["RECORD=Class", "NAME=" + clean(c), "KIND=0", "SUPERCLASS=FALSE", ...[...new Set(members[c])].sort().map((m, i) => "M" + i + "=" + clean(m))].join("|"));
    if (lines.length) doc.sourceClasses = lines;
    else delete doc.sourceClasses;
  }

  // ------------------------------------------------------------ text variables
  // KiCad's names for the title block of a sheet or board.
  const titleBlocks = new WeakMap();
  function titleBlock(t) {
    const block = one(t, "title_block"), named = {TITLE: "title", ISSUE_DATE: "date", REVISION: "rev", COMPANY: "company"};
    return new Map([...Object.entries(named).map(([name, field]) => [name, val(block, field)]),
      ...all(block, "comment").map(c => ["COMMENT" + c[1], c[2]])].filter(([, value]) => typeof value === "string" && value));
  }
  // KiCad shows ${NAME} as the part's field, the title block's or the project's text of that name, and ${R1:NAME} as the
  // field of another part. Waffle's text and net names hold the value itself; what a footprint or symbol says about its own
  // part stays a variable. parts: those that ${R1:NAME} can mean.
  function textVariables(doc, parts, defs, project) {
    const projectText = new Map(project ? [...Object.entries(project.variables), ["PROJECTNAME", project.name]] : []), used = projectReports.get(project)?.variables;
    const sources = [titleBlocks.get(doc) || new Map(), projectText, new Map([["FILENAME", doc.sourceName.split(/[\\/]/).pop()]])];
    const variable = /\\?\$\{([^{}$]+)\}/g, unknown = new Set(), drawings = new Set();
    const has = text => typeof text === "string" && text.includes("${");
    // Each definition's artwork is filled once, for the first part that has it.
    const drawn = def => !def || drawings.has(def) ? [] : (drawings.add(def), [def.footprint, def.symbol].flatMap(art => art?.shapes || []));
    const field = (part, name) => { const token = "${" + name + "}", text = part && A.partText(token, part); return text === token ? null : text; };
    function fill(text, part, {missing = unknown, live = false} = {}) {
      if (!has(text)) return text;
      let left = 200;
      const expand = (text, seen) => text.replace(variable, (token, name) => {
        if (token[0] === "\\") return token.slice(1);
        if (live && !seen.length && field(part, name) != null) return token;
        const [, ref, other] = /^([^:]+):(.+)$/.exec(name) || [];
        const values = [field(part, name), ref ? field(parts.get(ref), other) : null, ...sources.map(source => source.get(name))];
        const from = left-- > 0 ? values.findIndex((value, n) => value != null && !seen.includes(n + name)) : -1;
        if (from < 0) { missing.add(token); return token; }
        if (sources[from - 2] === projectText) used?.add(name);
        return expand(values[from], [...seen, from + name]);
      });
      const filled = expand(text, []);
      if (filled) return filled;
      missing.add(text);
      return text;
    }
    for (const i of doc.items) {
      if (has(i.text)) i.text = fill(i.text);
      if (i.kind === "sheetsymbol") {
        i.name = fill(i.name);
        for (const e of i.entries) e.name = fill(e.name);
      }
      if (i.kind !== "part") continue;
      // Fields also hold paths (${KIPRJMOD}), which are not text to show.
      for (const [key, text] of Object.entries(i.parameters || {})) if (has(text)) i.parameters[key] = fill(text, i, {missing: new Set()});
      i.value = fill(i.value, i);
      for (const s of drawn(defs.get(i.def))) if (has(s.text) && !drawings.has(s)) {
        drawings.add(s);
        s.text = fill(s.text, i, {live: true});
      }
    }
    if (unknown.size) doc.notes.push("Text variables without a value stay as written: " + named(unknown) + ".");
  }

  // ------------------------------------------------------------ projects
  // Cross-file outcomes exist only until the selected project has been linked.
  const projectReports = new WeakMap(), sheetLinks = new WeakMap();
  const BOARD_LIMITS = {min_clearance: "minimumClearance", min_track_width: "minimumWidth", min_hole_clearance: "holeClearance",
    min_via_diameter: "minimumDiameter", min_through_hole_diameter: "minimumHole", min_hole_to_hole: "holeToHole",
    min_via_annular_width: "annularRing", min_copper_edge_clearance: "edgeClearance", min_silk_clearance: "silkClearance"};
  function readProject(name, text, sink) {
    let j;
    try { j = JSON.parse(text); } catch { throw Error(/^<{7}(?: |$)/m.test(text) ? WaffleSexpr.CONFLICT : "The project file is not valid JSON."); }
    const ns = j?.net_settings || {}, classes = Array.isArray(ns.classes) ? ns.classes : [];
    const limits = j?.board?.design_settings?.rules;
    // assignments: [net, class] as KiCad stores the net, from every place a project keeps them.
    const project = {name: F().stem(name), classes: F().dict(), assignments: [], patterns: [],
      variables: Object.fromEntries(Object.entries(j?.text_variables || {}).filter(([, value]) => typeof value === "string")),
      limits: Object.fromEntries(Object.entries(BOARD_LIMITS).map(([key, field]) => [field, limit(limits?.[key])]))};
    const size = v => typeof v === "number" ? v : NaN;
    for (const c of classes) {
      if (!className(c?.name)) continue;
      project.classes[c.name] = {clearance: size(c.clearance), trackWidth: size(c.track_width), viaDiameter: size(c.via_diameter), viaDrill: size(c.via_drill),
        diffPairWidth: size(c.diff_pair_width), diffPairGap: size(c.diff_pair_gap), priority: Number.isFinite(c.priority) ? c.priority : -1};
      for (const n of Array.isArray(c.nets) ? c.nets : []) project.assignments.push([String(n), c.name]);
    }
    if (ns.netclass_assignments && typeof ns.netclass_assignments === "object")
      for (const [n, c] of Object.entries(ns.netclass_assignments)) for (const name of [c].flat()) project.assignments.push([n, name]);
    for (const p of Array.isArray(ns.netclass_patterns) ? ns.netclass_patterns : [])
      if (p && typeof p.pattern === "string" && typeof p.netclass === "string") project.patterns.push(p);
    if (sink) projectReports.set(project, {audit: observations(sink, name), json: j, classes: new Set(), assignments: new Set(), patterns: new Set(), variables: new Set()});
    const notes = [];
    if (classes.length) notes.push(classes.length + (classes.length === 1 ? " net class" : " net classes") + " read from the project settings");
    return {documents: [], library: [], notes, kicadProject: project};
  }
  // KiCad reads a net class pattern as a wildcard and as a regular expression over the whole name, with braces as
  // themselves. A plain name has no expression; one that could take unbounded time to match has `skipped`.
  function netPattern(text) {
    if (!/[\\^$.|?*+()[\]]/.test(text)) return {plain: true};
    if (text.length > 512) return {skipped: true};
    let expression;
    try { expression = new RegExp("^" + text.replace(/[{}]/g, "\\$&") + "$"); } catch { return {}; } // silent: probe. What is no expression is still a wildcard.
    if (text.length > 256) return {skipped: true};
    let repeats = 0, optionals = 0, topAlts = 1, altGroups = 0, branchProduct = 1, inClass = false;
    const groupBranches = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\") {
        if (!inClass && /[1-9k]/.test(text[i + 1] || "")) return {skipped: true};
        i++;
        continue;
      }
      if (inClass) { if (ch === "]") inClass = false; continue; }
      if (ch === "[") { inClass = true; continue; }
      if (ch === "(") {
        if (text[i + 1] === "?") return {skipped: true};
        groupBranches.push(1);
        continue;
      }
      if (ch === ")") {
        const g = groupBranches.pop() || 1;
        if (g > 1) { altGroups++; branchProduct = Math.min(1e9, branchProduct * g); }
        if (/[*+?]/.test(text[i + 1] || "")) return {skipped: true};
        continue;
      }
      if (ch === "|") {
        if (groupBranches.length) groupBranches[groupBranches.length - 1]++;
        else topAlts++;
        continue;
      }
      if (ch === "*" || ch === "+") repeats++;
      else if (ch === "?") optionals++;
    }
    if (repeats > 2 || optionals > 4 || altGroups > 3 || branchProduct > 64 || topAlts > 32) return {skipped: true};
    return {expression, repeats, branches: (1 << optionals) * topAlts * branchProduct};
  }
  // The board's nets of each class. A net is in every class that an assignment or a pattern gives it; both name the net
  // as KiCad stores it.
  function classMembers(board, project, evidence) {
    const members = F().dict(), stored = storedNets.get(board), cost = {steps: 0, max: 5e7};
    const byName = new Map([...boardNets(board)].map(net => [stored?.get(net) ?? net, net]));
    const join = (name, cls) => {
      if (!byName.has(name) || cls === "Default" || !project.classes[cls]) return false;
      (members[cls] ||= new Set()).add(byName.get(name));
      return true;
    };
    for (const [name, cls] of project.assignments) if (join(name, cls)) evidence?.assignments.add(name);
    try {
      for (const p of project.patterns) {
        const {plain, skipped, expression, repeats, branches = 1} = netPattern(p.pattern);
        let used = plain && join(p.pattern, p.netclass);
        if (!plain) for (const name of byName.keys()) {
          if (expression) {
            cost.steps += (name.length + 1) ** repeats * branches;
            if (cost.steps > cost.max) throw F().fatal("Net class patterns are too costly to match (over " + cost.max.toLocaleString("en") + " steps).");
          }
          if (F().wildcard(p.pattern, name, cost) || expression?.test(name)) used = join(name, p.netclass) || used;
        }
        if (used) evidence?.patterns.add(p);
        else if (skipped) board.notes.push("Net class pattern " + JSON.stringify(p.pattern.slice(0, 120)) + " is an expression Waffle does not match; its nets are not in " + p.netclass + ".");
      }
    } catch (error) {
      if (!error.fatal) throw error;
      board.notes.push(error.message + " The remaining patterns are not applied.");
    }
    for (const name of Object.keys(members)) { members[name] = [...members[name]]; evidence?.classes.add(name); }
    return members;
  }

  function finishProjectReport(project, selectedBoards, defs) {
    const evidence = projectReports.get(project);
    if (!evidence) return;
    projectReports.delete(project);
    const {audit, json, classes, assignments, patterns, variables} = evidence;
    const object = v => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
    const settings = object(json?.net_settings), sourceClasses = Array.isArray(settings.classes) ? settings.classes : [];
    const last = new Map(sourceClasses.map((c, i) => [c?.name, i]));
    const validRule = v => dimension(+v)!=null;
    const assignment = (ref, used) => outcome(audit, "netclass-assignment", ref, null, "", !used && "No selected board net uses this assignment.");
    const ruleFields=["clearance","track_width","via_diameter","via_drill","diff_pair_width","diff_pair_gap"], knownFields=new Set(["name","nets",...ruleFields]);
    sourceClasses.forEach((c, i) => {
      const ref = "net_settings/classes/" + i;
      const hasRule=c&&ruleFields.some(k=>validRule(c[k]));
      const used=c&&last.get(c.name)===i&&classes.has(c.name)&&(hasRule||c.name!=="Default");
      const dropped=used&&Object.keys(c).filter(k=>!knownFields.has(k)||ruleFields.includes(k)&&!validRule(c[k]));
      outcome(audit, "netclass", ref, null, used && dropped.length && "Net class settings omitted: " + dropped.join(", ") + ".", !used && "No supported value from this class was used by the selected board.");
      for (const [n, net] of (Array.isArray(c?.nets) ? c.nets : []).entries()) assignment(ref + "/nets/" + n, used && assignments.has(net));
    });
    for (const net of Object.keys(object(settings.netclass_assignments))) assignment("net_settings/netclass_assignments/" + net, assignments.has(net));
    if (Array.isArray(settings.netclass_patterns)) settings.netclass_patterns.forEach((p, i) => {
      outcome(audit, "netclass-pattern", "net_settings/netclass_patterns/" + i, null, "The expression is applied to matching board nets at import time.",
        !patterns.has(p) && (project.classes[p?.netclass] ? "The pattern matches no selected board net." : "The project has no such net class."));
    });
    for (const key of Object.keys(settings)) if (!["classes", "netclass_assignments", "netclass_patterns", "meta"].includes(key))
      audit.record("project-setting", "dropped", "net_settings/" + key, null, unsupported);
    for (const name of Object.keys(object(json?.text_variables)))
      outcome(audit, "text-variable", "text_variables/" + name, null, "", !variables.has(name) && "No selected sheet or board of this project uses this text variable.");
    for (const key of Object.keys(object(json))) if (!["net_settings", "meta", "board", "text_variables"].includes(key))
      audit.record("project-setting", "dropped", key, null, unsupported);
    const board = object(json?.board);
    for (const key of Object.keys(board)) if (key !== "design_settings") audit.record("board-setting", "dropped", "board/" + key, null, unsupported);
    for (const [key, v] of Object.entries(object(board.design_settings))) {
      if (key === "meta") continue;
      if(key==="rules"&&v&&typeof v==="object")for(const [rule,value] of Object.entries(object(v))){
        const kept = selectedBoards && project.limits[BOARD_LIMITS[rule]] != null;
        const holes = kept && value > 0 && ["min_through_hole_diameter", "min_hole_to_hole"].includes(rule);
        const extra = holes && [selectedBoards.some(d => d.items.some(i => i.kind === "via" && i.fromLayer)) && "micro vias",
          rule === "min_hole_to_hole" && selectedBoards.some(d => d.items.some(i => i.kind === "part" && A.placedFootprint(defs, i, d)?.pads.some(pad => pad.slotLength))) && "slots"].filter(Boolean).join(" and ");
        outcome(audit, "board-rule", "board/design_settings/rules/" + rule, null, extra && "KiCad leaves " + extra + " out of this check; Waffle includes them.", !kept && "This KiCad project constraint has no imported native rule.");
      }
      else audit.record("board-setting", "dropped", "board/design_settings/" + key, null, unsupported);
    }
  }

  // KiCad applies later custom rules first. A condition translates when it is a list of terms joined
  // by &&, each about one side (A or B) and made of exact class, net, footprint, pad number and
  // object-type tests; anything else (geometry, wildcards, the Default class) is diagnosed at the constraint.
  // KiCad's Track type covers arc tracks. Its == ignores case (hasNetclass does not): spelled(kind, name, exact)
  // gives the board's names for one. && beside || needs brackets here: KiCad's manual gives the two one
  // precedence, while KiCad 10 binds || first.
  const CONDITION_KINDS={__proto__:null,via:"via",track:"",pad:"pad",zone:"polygon"};
  const PAD_CONDITIONS={__proto__:null,memberoffootprint:"component.designator",pad_number:"pin.number"};
  function conditionTerms(condition,spelled) {
    const tokens=condition.match(/'[^'\\]*'|\|\||&&|[!=]=|[!()]|[AB]\.\w+|\S/gi)||[];
    let at=0, depth=0;
    const fail=()=>{throw Error("condition");}, take=t=>tokens[at]===t&&++at>0, need=t=>take(t)||fail();
    const text=()=>/^'.*'$/.test(tokens[at]??"")?tokens[at++].slice(1,-1):fail();
    function atom() {
      const field=/^([AB])\.(\w+)$/i.exec(tokens[at++]??"")||fail(), side=field[1].toUpperCase(), name=field[2].toLowerCase();
      const exact=name==="hasnetclass";
      let equal=true, value;
      if(exact||name==="memberoffootprint"){need("(");value=text();need(")");}
      else{equal=take("==")||!need("!=");value=text();}
      if(name==="type"){
        const kind=CONDITION_KINDS[value.toLowerCase()]??fail();
        return {side,query:(equal?"":"not ")+(kind?'kind = "'+kind+'"':'(kind = "track" or kind = "arc")'),kind:equal&&kind};
      }
      const Q=globalThis.WaffleDesignQueryRecord, kind=name==="netclass"||exact?"netclass":name==="netname"?"net":null, own=PAD_CONDITIONS[name];
      // A wildcard, or a name an object without a net, footprint or number would have to answer for, has no exact native test.
      if(!kind&&!own||!value&&name!=="pad_number"||value!==value.trim()||value.length>(kind==="netclass"?128:512)||value==="__proto__"||
         kind==="netclass"&&/^default$/i.test(value)||/[*?]/.test(value)||!equal&&kind!=="netclass")fail();
      if(own)return {side,query:own+" = "+Q.quote(value),some:true};
      const names=spelled(kind,value,exact)??fail();
      const tests=names.map(n=>Q.selector(kind,n).source.replace(/^object (where )?/,""));
      return {side,query:(equal?"":"not ")+(tests.length>1?"("+tests.join(" or ")+")":tests[0]),some:kind==="net",
        selector:equal&&names.length===1?{kind,value:names[0]}:null};
    }
    function unary() {
      if(++depth>64)fail();
      try{
        if(take("(")){const inner=any();need(")");return inner;}
        if(!take("!"))return [atom()];
        // Before a comparison KiCad's ! negates the property alone, which is never the test it looks like.
        if(tokens[at]!=="("&&!/^[AB]\.hasNetclass$/i.test(tokens[at]??""))fail();
        const inner=joined(unary()," and ");
        return inner.some?fail():[{side:inner.side,query:"not ("+inner.query+")"}];
      }finally{depth--;}
    }
    // Terms joined into one test. Both sides in one "or" or "not" cannot be split between two scopes.
    function joined(terms,word) {
      if(terms.length===1)return terms[0];
      if(terms.some(t=>t.side!==terms[0].side))fail();
      const alone=terms.map(t=>t.query).join(word);
      return {side:terms[0].side,some:terms.some(t=>t.some),alone,query:"("+alone+")"};
    }
    function any() {
      const operands=[unary()], word=tokens[at];
      while((word==="&&"||word==="||")&&take(word))operands.push(unary());
      if(tokens[at]==="&&"||tokens[at]==="||")fail();
      return word==="||"?[joined(operands.map(terms=>joined(terms," and "))," or ")]:operands.flat();
    }
    try{const terms=any();return at===tokens.length?terms:null;}catch(e){if(e.message!=="condition")throw e;return null;}
  }
  // {scope, scope2, via}: the two sides of a pair rule, and the first side without its own
  // "is a via" test as routing sizes and holes take it (null: not one class, net or board-wide).
  function customScope(condition,spelled) {
    if(condition!=null&&typeof condition!=="string")return null;
    const terms=condition==null?[]:conditionTerms(condition,spelled);
    if(!terms)return null;
    const Q=globalThis.WaffleDesignQueryRecord;
    const buildSide=own=>{
      if(!own.length)return {kind:"all"};
      if(own.length===1&&own[0].selector)return own[0].selector;
      // One object type heads the query, as in Waffle's own ("pad where ..."): a rule saved and read again is the same.
      const kinds=own.filter(t=>t.kind),head=kinds.length===1?kinds[0]:null,rest=own.filter(t=>t!==head);
      const tests=rest.length===1?rest[0].alone??rest[0].query:rest.map(t=>t.query).join(" and "),source=(head?.kind??"object")+(tests&&" where "+tests);
      return source.length<=Q.sourceLimit?Q.create(source):null;
    };
    const scope=buildSide(terms.filter(t=>t.side==="A")),scope2=buildSide(terms.filter(t=>t.side==="B")),rest=terms.filter(t=>t.kind!=="via");
    if(!scope||!scope2)return null;
    const single=scope2.kind==="all"?buildSide(rest):null;
    return {scope,scope2,single:single||null,via:rest.length<terms.length};
  }
  // The rule Waffle writes below one with a smaller clearance: a zone keeps its own, which the zone itself says here.
  function zoneKeepsOwn(entry) {
    const own=/\(\(A\.Type == 'Zone' && A\.Clearance == ([\d.]+mm)\) \|\| \(B\.Type == 'Zone' && B\.Clearance == \1\)\)$/.exec(val(entry,"condition")??"")?.[1];
    return !!own&&all(entry,"constraint").every(c=>/^(hole_)?clearance$/.test(c[1])&&c.length===3&&c[2][0]==="min"&&c[2][1]===own);
  }
  function readCustomRules(name,text,sink) {
    const tree=WaffleSexpr.parse("(custom-rules\n"+text+"\n)");
    if(val(tree,"version")!=="1")throw Error("Choose a KiCad version 1 custom rules file.");
    const audit=observations(sink,name), entries=all(tree,"rule");
    audit?.children(tree);
    return {documents:[],library:[],notes:[],kicadRules:{entries,audit}};
  }
  function boardNets(board) {
    const nets = new Set();
    for (const i of board.items) { if (i.net) nets.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) nets.add(n); }
    return nets;
  }
  // Translates a KiCad .kicad_dru (layer ...) clause into Waffle copper layer keys ([] = all copper, null = unsupported).
  function druLayers(layerNode, boardCopperLayers) {
    if (!layerNode) return null;
    const raw = String(layerNode[1] ?? "").trim();
    if (!raw) return null;
    if (raw === "*" || raw === "*.Cu") return [];
    if (raw === "outer") { const f = boardCopperLayers.filter(l => l === "Top" || l === "Bottom"); return f.length ? f : null; }
    if (raw === "inner") { const f = boardCopperLayers.filter(l => /^Inner \d+$/.test(l)); return f.length ? f : null; }
    const mapped = KR.kicadLayerToWaffle(raw);
    return isCopper(mapped) ? [mapped] : null;
  }
  function scopeWithLayers(Q, base, layerKeys) {
    if (!layerKeys || !layerKeys.length) return base;
    if (base?.kind === "all" || Q.isAll(base)) {
      if (layerKeys.length === 1) return Q.selector("layer", layerKeys[0]);
      const src = "object where " + layerKeys.map(l => "on layer " + Q.quote(l)).join(" or ");
      if (src.length > Q.sourceLimit) return null;
      const P = globalThis.WaffleDesignQueryParser;
      return P && !P.parse(src)?.ok ? null : Q.create(src);
    }
    const lp = layerKeys.length === 1 ? "on layer " + Q.quote(layerKeys[0]) : "(" + layerKeys.map(l => "on layer " + Q.quote(l)).join(" or ") + ")";
    const src = (base?.source ?? Q.fromSelector(base).source).trim(), wm = /^(\w+)\s+where\s+([\s\S]+)$/.exec(src), im = !wm && /^(\w+)\s+([\s\S]+)$/.exec(src);
    const combined = wm ? wm[1] + " where (" + wm[2] + ") and " + lp : im ? im[1] + " where (" + im[2] + ") and " + lp : /^\w+$/.test(src) ? src + " where " + lp : null;
    if (!combined || combined.length > Q.sourceLimit) return null;
    const P = globalThis.WaffleDesignQueryParser;
    return P && !P.parse(combined)?.ok ? null : Q.create(combined);
  }
  // Extract the netclass name only when a compound query positively constrains a single netclass (never through not/or).
  function positiveSingleClass(scope) {
    if (!scope || scope.bindings?.length || typeof scope.source !== "string") return null;
    const q = globalThis.WaffleDesignQueryParser?.parse(scope.source);
    if (!q?.ok || !q.ast) return null;
    const flat = n => n.type === "and" ? n.args.flatMap(flat) : [n];
    const names = [...new Set(flat(q.ast).filter(p => p.type === "relation" && p.family === "netclass").map(p => p.name))];
    return names.length === 1 ? names[0] : null;
  }
  // Find an existing rule matching a selector or positive single-class query scope, falling back to the board-wide rule.
  function findRuleForScope(set, Q, scope, type) {
    const sel = scope?.kind ? scope : Q.toSelector(scope);
    const cls = sel?.kind === "netclass" ? sel.value : positiveSingleClass(scope);
    const net = sel?.kind === "net" && sel.value;
    const specific = s => sel && s?.kind === sel.kind && s.value === sel.value ||
      cls && s?.kind === "netclass" && s.value === cls ||
      net && s?.kind === "netclass" && set.netClasses?.[s.value]?.includes(net);
    const rulesOfType = set.list.filter(r => r.type === type);
    return rulesOfType.find(r => specific(Q.toSelector(r.scope))) || rulesOfType.find(r => Q.toSelector(r.scope)?.kind === "all");
  }
  function parseDruRange(c, R, kind) {
    const lengths = F().dict();
    for (const f of c.slice(2)) {
      const length = isL(f) && f.length === 2 ? R.units.parse(f[1]) : NaN;
      if (!Number.isFinite(length) || length < 0 || length > 1000 || f[0] === "opt" && length === 0 || !["min", "opt", "max"].includes(f[0]) || Object.hasOwn(lengths, f[0])) {
        return {reason: "Unsupported or invalid " + kind + " range."};
      }
      if (length > 0 && !/[a-z"]\s*$/i.test(f[1])) return {reason: "KiCad does not apply a " + kind + " without a unit."};
      lengths[f[0]] = length;
    }
    return {lengths};
  }
  function diffPairFields(entryWidth, dpGap, dpUncoupled, fallbackPref, minimumWidth) {
    let wMin, wPref, wMax;
    if (entryWidth) {
      wMin = entryWidth.min ?? minimumWidth ?? 0;
      wMax = entryWidth.max ?? null;
      const rawPref = entryWidth.opt ?? (entryWidth.min != null && entryWidth.max != null && entryWidth.min === entryWidth.max ? entryWidth.min : fallbackPref);
      wPref = rawPref != null ? Math.min(Math.max(rawPref, wMin), wMax ?? Infinity) : null;
    } else {
      wPref = fallbackPref;
      wMin = wPref != null ? Math.min(minimumWidth ?? 0, wPref) : (minimumWidth ?? 0);
      wMax = null;
    }
    const gapMin = dpGap?.min ?? 0, gapMax = dpGap?.max ?? 1000;
    const gapPreferred = dpGap ? (dpGap.opt != null ? Math.min(Math.max(dpGap.opt, gapMin), gapMax) : (dpGap.min != null ? dpGap.min : null)) : null;
    return {widthMin: wMin, widthPreferred: wPref, widthMax: wMax, gapMin, gapPreferred, gapMax, maxUncoupled: dpUncoupled ?? null};
  }
  function applyCustomRules(board,source,project) {
    const {minimumDiameter,minimumWidth,minimumHole,holeClearance}=project?.limits??{}, objects=holeCells(holeClearance);
    const R=globalThis.WaffleRules, set=board&&R.migrate(board.rules), list=[], notes=F().notebook();
    let priority=1;
    // A constraint the project file already sets (a net class's via sizes, the board's via minimum) is
    // read once: a rules file KiCad or Waffle wrote may repeat it, and reading it twice grew the rule book.
    const Q=globalThis.WaffleDesignQueryRecord, where=s=>s?.source??Q.fromSelector(s).source;
    const stated=set?.list??[];
    const known=(type,scope,fields)=>stated.find(r=>r.type===type&&where(r.scope)===where(scope)&&Object.entries(fields).every(([k,v])=>
      v==null||(k==="scope2"?where(r[k])===where(v):k==="objects"||r[k]===v)));
    const raised=new Set(), ruleName=ruleNames(stated);
    const spellings={netclass:new Map(),net:new Map()};
    const stored=storedNets.get(board), netName=n=>stored?.get(n)??n, classNamed=n=>storedClasses.get(board)?.get(n)??n;
    for(const [kind,names] of board?[["netclass",Object.keys(project?.classes??{})],["net",boardNets(board)]]:[])
      for(const n of names){listAt(spellings[kind],(kind==="net"?netName(n):n).toLowerCase()).push(kind==="net"?n:classNamed(n));}
    // A rule names a net as KiCad stores it. One the board lacks keeps its name, unless that is what Waffle calls another net.
    const spelled=(kind,name,exact)=>exact?[classNamed(name)]:spellings[kind].get(name.toLowerCase())??(kind==="netclass"?[name]:netName(name)===name?[unescape(name)]:null);
    function add(type,scope,fields,name){
      const same=known(type,scope,fields);
      if(!same)return push(type,scope,fields,name);
      // The repeated class rule takes the custom rule's place in the order, above the custom rules before it.
      if((type==="clearance"||type==="width")&&!raised.has(same.id)){raised.add(same.id);return list[list.push({...same,priority:priority++})-1];}
    }
    function push(type,scope,fields,name){
      const id="KiCadConstraint-"+priority;
      return list[list.push(makeRule(id,ruleName(name||"KiCad custom constraint "+priority),type,priority++,scope,fields))-1];
    }
    const isAllScope=s=>s?.kind==="all"||Q.isAll(s);
    // A width constraint without a preferred width keeps the one each class routes with.
    function addWidth(scope,{min,opt,max},name){
      const floor=min??minimumWidth??0, fit=v=>v==null?null:Math.min(Math.max(v,floor),max??Infinity);
      const limits=preferred=>({min:floor,preferred:fit(preferred),max:max??null});
      const widths=set.list.filter(r=>r.type==="width");
      if(opt>0)add("width",scope,limits(opt),name);
      else if(isAllScope(scope)){
        // Each width rule moves here, once: a later custom rule already answers for one that moved.
        for(const r of widths)if(!raised.has(r.id)){raised.add(r.id);push("width",r.scope,limits(r.preferred),name);}
      }
      else add("width",scope,limits(findRuleForScope(set,Q,scope,"width")?.preferred),name);
    }
    const boardCopperLayers = board ? (globalThis.WaffleStackup?.copperLayers?.(board) || ["Top", "Bottom"]) : [];
    // A hole clearance alone in a rule counts for its pairs whichever rule says their clearance: it goes into the clearance
    // rules of its scope, or of every scope, but for those above it that set their own. A scope no rule has gets one with
    // the board's clearance.
    const alone=[], settled=new Map();
    function setHoles(){
      const pair=r=>[r.scope,r.scope2].map(where).sort().join("\n"), every=pair({scope:{kind:"all"},scope2:{kind:"all"}});
      const clearances=[...list,...set.list.filter(r=>!raised.has(r.id))].filter(r=>r.type==="clearance"), board=clearances.find(r=>pair(r)===every), others=clearances.length>1;
      for(const {sides,gap,above,name} of alone){
        const own=pair(sides), found=clearances.filter(r=>own===every||pair(r)===own);
        for(const r of found)if(!(settled.get(r)<=above)){r.objects={...r.objects,...holeCells(gap)};settled.set(r,-1);}
        if(found.length||!board)continue;
        const rule={...board,id:"KiCadHole-"+set.list.length,name:ruleName(name||"KiCad hole clearance"),...sides,priority:board.priority-.5,objects:{...board.objects,...holeCells(gap)}};
        const at=[set.list,list].find(l=>l.includes(board));
        at.splice(at.indexOf(board),0,rule);clearances.push(rule);settled.set(rule,-1);
        if(others)notes.add("Hole clearance rule "+JSON.stringify(rule.name)+" counts only where no other clearance rule holds.");
      }
    }
    for(const entry of [...source?.entries||[]].reverse()){
      if(zoneKeepsOwn(entry)){for(const c of all(entry,"constraint"))source.audit?.record("custom constraint","kept",c);continue;}
      const audit=source.audit, sides=customScope(val(entry,"condition"),spelled), layer=one(entry,"layer"), severity=val(entry,"severity");
      const layerKeys=layer?druLayers(layer,boardCopperLayers):[];
      const layerBad=!!layer&&!layerKeys;
      const unsupportedScope=layerBad?"layer":severity&&severity!=="error"?"severity":!sides||all(entry,"condition").length>1?"condition":null;
      const ruleTitle=String(entry[1]??"").trim().slice(0,120).trim();
      audit?.children(entry,audit.address(entry));
      let gapRule, holeGap, entryWidth, dpGap, dpUncoupled, dpScope;
      for(const c of all(entry,"constraint")){
        let reason, approximation;
        const kind=c[1], isDiameter=kind==="via_diameter", isHole=kind==="hole_size", isGap=kind==="clearance", isWidth=kind==="track_width";
        const isHoleGap=kind==="hole_clearance", isDiffGap=kind==="diff_pair_gap", isDiffUncoupled=kind==="diff_pair_uncoupled", isSkew=kind==="skew";
        if(!board)reason="No uniquely matching selected .kicad_pcb board.";
        else if(!isDiameter&&!isHole&&!isGap&&!isWidth&&!isHoleGap&&!isDiffGap&&!isDiffUncoupled&&!isSkew)reason="Unsupported custom constraint: "+kind+".";
        else if(unsupportedScope||!isGap&&!isHoleGap&&(!sides.single||(isWidth||isDiffGap||isDiffUncoupled||isSkew)&&sides.via))reason="Unsupported custom rule "+(unsupportedScope??"condition")+".";
        else if(list.length+set.list.length>=4998)reason="The native rule book limit was reached.";
        else{
          const parsed=parseDruRange(c,R,kind), lengths=parsed.lengths;
          reason=parsed.reason;
          const {min,opt,max}=lengths||{};
          const floor=min??(isWidth?minimumWidth??0:max==null?undefined:isHole?minimumHole??0:minimumDiameter>0?minimumDiameter:undefined);
          if(!reason&&(Object.keys(lengths).length===0||isHoleGap&&min==null||isGap&&min==null&&!(opt>0)||(isDiffUncoupled||isSkew)&&max==null||max!=null&&floor!=null&&floor>max))reason="Invalid or conflicting "+kind+" bounds.";
          if(!reason){
            const scope1=scopeWithLayers(Q,sides.scope,layerKeys), scope2=layerKeys.length?scopeWithLayers(Q,sides.scope2,layerKeys):sides.scope2;
            const single=sides.single?scopeWithLayers(Q,sides.single,layerKeys):null;
            if(!scope1||!scope2||(!isGap&&!isHoleGap&&!single))reason="Unsupported custom rule layer.";
            else if(isHoleGap)holeGap=Math.max(min,holeClearance??0);
            else if(isGap){
              const gapVal=min??opt;
              if(min==null)approximation="KiCad optimal clearance imported as minimum clearance.";
              gapRule=add("clearance",scope1,{scope2,gap:gapVal,objects},ruleTitle);
            }
            else if(isWidth){entryWidth=lengths;addWidth(single,lengths,ruleTitle);}
            else if(isDiffGap){dpGap=lengths;dpScope=single;}
            else if(isDiffUncoupled){dpUncoupled=max;dpScope=single;}
            else if(isSkew)add("matchedLengths",single,{tolerance:max},ruleTitle);
            else if(isDiameter){
              if(floor!=null||max!=null)add("viaStyle",single,{diameterMin:floor,diameterMax:max},ruleTitle);
              if(opt>0)add("viaStyle",single,{diameterPreferred:opt},ruleTitle);
            }else{
              const holes=sides.via?Q.create(where(single).replace(/^object\b/,"via")):single;
              if(floor!=null)add("holeSize",holes,{min:floor,max:max??null},ruleTitle);
              if(opt>0)add("viaStyle",single,{holePreferred:opt},ruleTitle);
              if(!sides.via&&max!=null)approximation="Native hole maximums use the minor diameter for slots.";
            }
          }
        }
        if(audit)outcome(audit,"custom constraint",c,null,approximation,reason);
        if(reason)notes.add(isGap&&board?"Clearance rule "+JSON.stringify(String(entry[1]??""))+" ("+c.slice(2).filter(isL).map(f=>f.join(" ")).join(", ")+") was not imported: "+reason:reason);
      }
      if(dpScope&&(dpGap||dpUncoupled!=null)){
        const fallbackPref=findRuleForScope(set,Q,dpScope,"diffPairsRouting")?.widthPreferred??findRuleForScope(set,Q,dpScope,"width")?.preferred??null;
        add("diffPairsRouting",dpScope,diffPairFields(entryWidth,dpGap,dpUncoupled,fallbackPref,minimumWidth),ruleTitle);
      }
      if(holeGap!=null&&gapRule){gapRule.objects=holeCells(holeGap);settled.set(gapRule,list.length);}
      else if(holeGap!=null)alone.push({sides:{scope:scopeWithLayers(Q,sides.scope,layerKeys)||sides.scope,scope2:layerKeys.length?scopeWithLayers(Q,sides.scope2,layerKeys)||sides.scope2:sides.scope2},gap:holeGap,above:list.length,name:ruleTitle});
    }
    if(!board)return;
    if(alone.length)setHoles();
    board.notes.push(...notes.list());
    // The pads' own rules, then the custom ones, before the board's others.
    const first=[...padClearanceRules(board,project?.limits,ruleName),...list];
    if(!first.length&&!alone.length)return;
    const rules=[...first.map((rule,i)=>({...rule,priority:i+1})),...set.list.filter(rule=>!raised.has(rule.id)).map(rule=>({...rule,priority:rule.priority+first.length}))];
    board.rules=restoreRuleOrigins(R.normalize({...set,list:rules}),[...rules,...board.rules.list]);
  }
  // A pad's clearance, or its footprint's, comes before every class and custom rule; of two such pads the larger
  // counts, and the board's minimum holds. A rule names pads by designator and number; parts whose pads of the same
  // numbers keep one clearance share it.
  const padClearances=new WeakMap();
  function padClearanceRules(board,limits={},ruleName) {
    const Q=globalThis.WaffleDesignQueryRecord, own=padClearances.get(board)??new Map(), scopes=new Map(), unclear=[], list=[];
    const twins=new Map(), same=part=>JSON.stringify(own.get(part));
    if(own.size)for(const part of partsOf(board)){const key=part.ref;twins.set(key,twins.has(key)&&twins.get(key)!==same(part)?null:same(part));}
    for(const [part,pads] of own){
      const gaps=Object.entries(pads), whole=gaps.every(([,gap])=>gap===gaps[0][1]), numbers=new Map();
      for(const [number,gap] of whole?gaps.slice(0,1):gaps){
        if(gap===0)continue;
        if(!part.ref||!twins.get(part.ref)||!(gap>0)){unclear.push((part.ref||"?")+(whole?"":" pad "+(number||"without a number")));continue;}
        const value=Math.max(gap,limits.minimumClearance??0);
        const pins=listAt(numbers,value);
        if(!whole)pins.push("pin.number = "+Q.quote(number));
      }
      for(const [value,pins] of numbers){
        const key=JSON.stringify(pins.sort()),byPins=scopes.get(value)??new Map(),group=byPins.get(key)??{pins,parts:new Set()};
        group.parts.add("component.designator = "+Q.quote(part.ref));
        scopes.set(value,byPins.set(key,group));
      }
    }
    if(unclear.length)board.notes.push("Clearances of single pads were not imported where a designator and pad number do not name the pad alone: "+named(unclear));
    // (A query holds 2,000 characters and 600 words.)
    const pack=(terms,most)=>terms.reduce((texts,term)=>{if(texts.length&&texts.at(-1).length+term.length<=most)texts.push(texts.pop()+" or "+term);else texts.push(term);return texts;},[]);
    const wrap=s=>s.includes(" or ")?"("+s+")":s;
    for(const [gap,byPins] of [...scopes].sort(([a],[b])=>b-a)){
      const terms=[...byPins.values()].flatMap(({pins,parts})=>pins.length?pack(pins,700).flatMap(some=>pack([...parts],700).map(these=>wrap(some)+" and "+wrap(these))):[...parts]);
      for(const text of pack(terms,1500))list.push(makeRule("KiCadPad-clearance-"+(list.length+1),ruleName("KiCad pad clearance "+gap+" mm"),"clearance",0,Q.create("pad where "+text),
        {gap,objects:holeCells(Math.max(gap,limits.holeClearance??0))}));
    }
    return list;
  }

  // ------------------------------------------------------------ entry points
  function read(name, bytes, io) {
    const e = name.toLowerCase();
    if (e.endsWith(".kicad_pro")) return readProject(name, io.utf8(bytes), io.fidelity);
    if (e.endsWith(".kicad_dru")) return readCustomRules(name,io.utf8(bytes),io.fidelity);
    // Only the parser holds the text.
    const parsed = () => WaffleSexpr.parse(bytes, {pts: true, pcb: true}), tree = parsed();
    return (e.endsWith(".kicad_pcb") || tree[0] === "kicad_pcb" ? readBoard : readSheet)(name, tree, io.fidelity);
  }
  // KiCad reads a Sheetfile from the folder of the sheet that names it. Only when the selection does not show the
  // folders does a file name that one selected sheet has name the child.
  function linkSheets(sheets, files) {
    const parts = path => String(path || "").toUpperCase().split(/[\\/]/).filter(s => s && s !== ".");
    const unique = key => {
      const found = new Map();
      for (const d of sheets) { const k = key(parts(files.get(d))); found.set(k, found.has(k) ? null : d); }
      return found;
    };
    const byPath = unique(p => p.join("/")), byName = unique(p => p.at(-1)), taken = new Set(), open = [];
    const folders = sheets.some(d => parts(files.get(d)).length > 1);
    for (const doc of sheets) for (const symbol of doc.items) if (symbol.kind === "sheetsymbol" && symbol.file) {
      const path = parts(files.get(doc)).slice(0, -1), file = parts(symbol.file);
      for (const step of file) if (step === "..") path.pop(); else path.push(step);
      const child = byPath.get(path.join("/")), named = folders ? undefined : byName.get(file.at(-1));
      if (child && child !== doc) { symbol.sheet = child.id; taken.add(child); }
      else if (named) open.push([doc, symbol, named]);
      else if (named === null) doc.notes.push("Sheet " + symbol.name + " is not linked: several selected files are named " + symbol.file.split(/[\\/]/).pop() + ". Open the project folder, so that the folders tell them apart.");
    }
    for (const [doc, symbol, child] of open) if (child !== doc && !taken.has(child)) symbol.sheet = child.id;
  }

  // Every placement of every sheet: a file that several sheet symbols name is placed once under each, also when
  // the sheet that holds the symbol is itself placed several times. id is Waffle's instance id (hierarchy.js),
  // path is KiCad's: the root sheet's uuid and the uuid of each sheet symbol down to the placement. It names
  // nothing when two symbols of one sheet share a uuid.
  function placements(sheets) {
    const byId = new Map(sheets.map(d => [d.id, d])), out = [];
    const symbols = new Map(sheets.map(d => [d, d.items.filter(i => i.kind === "sheetsymbol" && byId.has(i.sheet))]));
    const below = new Set([...symbols.values()].flat().map(s => s.sheet));
    function visit(doc, parent, symbol) {
      const place = {doc, parent, symbol, children: [], id: parent ? parent.id + "/" + symbol.id : doc.id,
        path: parent ? parent.path + "/" + (parent.doc.items.some(i => i !== symbol && i.kind === "sheetsymbol" && i.kicadUuid === symbol.kicadUuid) ? "?" : symbol.kicadUuid) : "/" + doc.kicadUuid};
      if (out.push(place) > 20000) throw Error("The sheets are placed more than 20,000 times.");
      for (const s of symbols.get(doc)) {
        let up = place;
        while (up && up.doc.id !== s.sheet) up = up.parent;
        if (!up) place.children.push(visit(byId.get(s.sheet), place, s));
      }
      return place;
    }
    for (const doc of sheets) if (!below.has(doc.id)) visit(doc);
    return out;
  }

  // -> (placement, part or sheet symbol) => KiCad's record for it there: {reference, unit, variants}, or undefined.
  function placementRecords(results, projectName) {
    // KiCad 6 keeps every placement in the root sheet's symbol_instances, without the root in the path.
    const listed = new Map(results.flatMap(r => [...r.kicadInstances || []]));
    const rootOf = place => place.parent ? rootOf(place.parent) : place;
    return (place, item) => {
      let found = item.kicadPaths?.filter(p => p.path === place.path) ||
        listed.get(item.kicadUuid)?.filter(p => rootOf(place).path + p.below === place.path) || [];
      // A renamed project still has the records under its old name.
      const own = found.filter(p => p.project === projectName);
      if (own.length) found = own;
      return found.every(p => p.reference === found[0].reference && p.unit === found[0].unit) ? found[0] : undefined;
    };
  }

  // Waffle keeps one reference per placement (instanceRefs). A sheet whose placements differ in a part's unit or
  // in what they exclude is copied, one sheet for each version, and each part takes its unit and exclusions.
  function splitSheets(results, docs, sheets, record) {
    const defs = new Map(results.flatMap(r => r.library || []).map(d => [d.id, d])), versions = new Map();
    function version(place, above) {
      const own = place.symbol?.kicadExclusions, out = own ? Object.fromEntries(Object.keys(own).map(k => [k, own[k] || !!above?.[k]])) : above;
      const children = place.children.map(child => version(child, out));
      const units = partsOf(place.doc).map(part => part.unit && clampUnit(record(place, part)?.unit ?? part.unit, A.unitCount(defs.get(part.def))));
      const key = JSON.stringify([out, units, children.map(c => [c.source.id, c.n])]);
      if (!versions.has(place.doc)) versions.set(place.doc, new Map());
      const known = versions.get(place.doc);
      if (!known.has(key)) known.set(key, {source: place.doc, doc: place.doc, n: known.size + 1, name: place.symbol?.name, out, units, children});
      return known.get(key);
    }
    for (const place of placements(sheets)) if (!place.parent) version(place);
    for (const [doc, known] of versions) {
      const list = [...known.values()];
      for (const v of list.slice(1)) {
        v.doc = copySheet(doc, v);
        results.find(r => r.documents?.includes(doc)).documents.push(v.doc);
        docs.push(v.doc); sheets.push(v.doc);
      }
      if (list.length > 1) doc.notes.push("KiCad places this sheet with different units or exclusions. Waffle keeps one sheet for each version: " + list.map(v => v.doc.name).join(", ") + ".");
    }
    for (const known of versions.values()) for (const v of known.values()) {
      for (const [n, part] of partsOf(v.doc).entries()) {
        if (part.unit !== v.units[n]) setUnit(v.doc, part, defs.get(part.def), v.units[n]);
        if (v.out) applyFlags(part, v.out);
      }
      const children = new Map(v.children.map(c => [c.source.id, []]));
      for (const c of v.children) children.get(c.source.id).push(c);
      for (const s of v.doc.items) if (s.kind === "sheetsymbol" && children.get(s.sheet)?.length) s.sheet = children.get(s.sheet).shift().doc.id;
    }
  }

  // Gives each part what KiCad keeps for each placement of its sheet.
  function placeSheets(results, docs, projectName) {
    const sheets = docs.filter(d => d.kind === "schematic"), record = placementRecords(results, projectName);
    splitSheets(results, docs, sheets, record);
    const places = placements(sheets), uses = new Map(), placed = new Map(), variants = variantTable(), left = {board: [], simulation: []};
    for (const {symbol} of places) if (symbol) uses.set(symbol, (uses.get(symbol) || 0) + 1);
    for (const place of places) {
      if (!placed.has(place.doc)) placed.set(place.doc, []);
      placed.get(place.doc).push(place);
    }
    let channelParts = 0;
    for (const [doc, list] of placed) for (const part of partsOf(doc)) {
      const refs = list.map(place => record(place, part)?.reference || "");
      if (refs.every(Boolean)) part.ref = refs[0];
      for (const [n, place] of list.entries()) {
        const ref = refs[n] || part.ref, levels = [{item: part, record: record(place, part)}];
        for (let up = place; up.parent; up = up.parent) levels.push({item: up.symbol, record: record(up.parent, up.symbol)});
        for (const k of Object.keys(left)) if (levels.some(({item}) => item.kicadExclusions?.[k])) left[k].push(ref);
        variants.add(ref, part, levels);
      }
      if (list.length < 2 || !refs.some(Boolean)) continue;
      channelParts++;
      part.instanceRefs = {};
      // The sheet symbol names the placement, unless the sheet that holds it is itself placed several times.
      for (const [n, {symbol, id}] of list.entries()) if (refs[n]) F().put(part.instanceRefs, uses.get(symbol) > 1 ? id : symbol.id, refs[n]);
    }
    // A sheet with no placement of its own (its parent was not selected) can still find its references.
    const listed = new Map(results.flatMap(r => [...r.kicadInstances || []]));
    for (const doc of sheets) for (const part of partsOf(doc)) if (!part.ref || part.ref.includes("?")) part.ref = listed.get(part.kicadUuid)?.[0].reference || part.ref;
    if (left.board.length) places[0].doc.notes.push("KiCad leaves these parts out of the board. Waffle has no such setting and treats them as ordinary parts: " + named(left.board) + ".");
    if (left.simulation.length) places[0].doc.notes.push("KiCad's \"exclude from simulation\" setting is not kept: " + named(left.simulation) + ".");
    const design = variants.list();
    if (design.length) results.find(r => r.documents?.includes(places[0].doc)).variants = design;
    if (variants.lost.length) places[0].doc.notes.push("Design variants keep a part's fitting, value and fields. Other changes are not kept: " + named(variants.lost) + ".");
    return {sheets, places, placed, channelParts};
  }
  // KiCad's design variants in the form of Altium's (import-link.js applyVariants).
  function variantTable() {
    const table = new Map(), lost = [], flags = {dnp: "dnp", bom: "in_bom", board: "on_board", simulation: "exclude_from_sim"};
    // levels: the part and the sheet symbols above it, each {item, record}. In a variant as without one, a part is
    // left out when one of them says so for itself.
    function add(ref, part, levels) {
      const variantsOf = ({record}, name) => (record?.variants || []).filter(v => String(val(v, "name") ?? "") === name);
      for (const name of new Set(levels.flatMap(({record}) => record?.variants || []).map(v => String(val(v, "name") ?? "")))) {
        if (!table.has(name)) table.set(name, {name, variations: [], paramVariations: []});
        const {variations, paramVariations} = table.get(name), fields = new Map(), left = {}, before = {};
        for (const [k, key] of Object.entries(flags)) {
          const own = levels.map(({item}) => !!item.kicadExclusions?.[k]);
          before[k] = own.some(Boolean);
          left[k] = levels.some((level, n) => { const v = variantsOf(level, name).findLast(v => one(v, key)); return v ? val(v, key) === (/^(in|on)_/.test(key) ? "no" : "yes") : own[n]; });
        }
        for (const v of variantsOf(levels[0], name)) for (const f of all(v, "field")) fields.set(String(val(f, "name") ?? ""), String(val(f, "value") ?? ""));
        if (fields.has("Footprint") || ["bom", "board", "simulation"].some(k => left[k] !== before[k])) lost.push(name + " " + ref);
        fields.delete("Footprint");
        const value = fields.get("Value");
        fields.delete("Value");
        if (left.dnp) { if (!before.dnp) variations.push({designator: ref, kind: 1}); continue; }
        if (value) variations.push({designator: ref, kind: 2, alternatePart: value});
        else if (before.dnp) variations.push({designator: ref, kind: 0});
        for (const [field, text] of fields) paramVariations.push({designator: ref, name: field === "Datasheet" ? "DATASHEET" : field, value: text});
      }
    }
    return {add, lost, list: () => [...table.values()]};
  }
  function copySheet(doc, version) {
    const copy = A.clone(doc);
    copy.id = A.id();
    titleBlocks.set(copy, titleBlocks.get(doc));
    copy.name = doc.name + " (" + version.name + ")";
    for (const item of copy.items) {
      item.id = A.id();
      for (const entry of item.entries || []) entry.id = A.id();
      if (item.kind === "part") item.link += "-" + version.n;
    }
    return copy;
  }
  function setUnit(doc, part, def, unit) {
    const old = new Set(hiddenPowerWires(part, def).map(w => A.pointKey(w.points[0])));
    doc.items = doc.items.filter(i => !i.implicitNet || !old.has(A.pointKey(i.points[0])));
    part.unit = unit;
    doc.items.push(...hiddenPowerWires(part, def));
  }

  // A sheet placed more than once is a multichannel design (multichannel.js). A board footprint links to the
  // placement of its symbol (link@instanceId, sourceLink, channel).
  function linkFootprints(docs, {places, placed, channelParts}) {
    const byPath = new Map(), symbols = new Map(), repeated = new Map([...placed].filter(([, list]) => list.length > 1));
    // The channel is the nearest sheet above that several sheet symbols name (multichannel.js decorate).
    const shared = new Set([...repeated].filter(([, list]) => new Set(list.map(p => p.symbol)).size > 1).map(([doc]) => doc));
    for (const place of places) {
      const path = place.path.split("/").slice(2).join("/");
      byPath.set(path, byPath.has(path) ? null : place);
    }
    for (const doc of placed.keys()) symbols.set(doc, new Map(partsOf(doc).map(p => [p.kicadUuid, p])));
    let linked = 0;
    for (const board of docs.filter(d => d.kind === "pcb")) for (const part of partsOf(board)) if (part.kicadPath) {
      const path = String(part.kicadPath).split("/").filter(Boolean), uuid = path.pop(), place = byPath.get(path.join("/"));
      const symbol = place && symbols.get(place.doc).get(uuid);
      if (symbol) part.link = symbol.link;
      if (!place || !repeated.has(place.doc)) continue;
      let channel = place;
      while (!shared.has(channel.doc)) channel = channel.parent;
      part.sourceLink = part.link; part.link += "@" + place.id; part.channel = channel.id; linked++;
    }
    if (repeated.size) places[0].doc.notes.push("Sheets used more than once import as channels (multichannel): " +
      [...repeated].map(([d, list]) => d.sourceName + " (" + list.length + " times)").join(", ") + ". " + channelParts + (channelParts === 1 ? " part keeps" : " parts keep") +
      " KiCad's per-channel references in instanceRefs; " + linked + (linked === 1 ? " footprint links to its" : " footprints link to their") + " channel. Waffle names channel parts with the project's channel naming.");
  }

  // Cross-file fixes once every file of a selection is read.
  // KiCad looks a bus alias up on every sheet of the project; Waffle has no alias, so a bus group that
  // names one (PHY{ULPI}) lists its members instead (PHY{DATA[0..7] CLK ~{RESET}}), connected as in KiCad.
  const aliasReady = () => !!globalThis.WaffleSchObjects?.busGroup;
  const aliasReason = "The alias is written out as its members in the bus names that use it.";
  function expandAliases(docs, results) {
    const aliases = new Map(results.flatMap(r => r.kicadBusAliases || [])), group = globalThis.WaffleSchObjects?.busGroup;
    for (const r of results) delete r.kicadBusAliases;
    if (!aliases.size || !group) return;
    const expand = text => {
      const g = group(text);
      if (!g || !g.members.some(m => aliases.has(m))) return text;
      return g.prefix + "{" + g.members.flatMap(m => aliases.get(m) || [m]).join(" ") + "}";
    };
    for (const doc of docs) if (doc.kind === "schematic") for (const i of doc.items) {
      if (i.kind === "sheetsymbol") for (const e of i.entries || []) e.name = expand(e.name);
      else if (["netlabel", "port", "offsheet"].includes(i.kind)) i.text = expand(i.text);
    }
  }
  function link(results, files = []) {
    const project = results.find(r => r.kicadProject)?.kicadProject;
    const evidence = project && projectReports.get(project);
    const docs = results.flatMap(r => (r.documents || []).filter(d => /\.kicad_(sch|pcb)$/i.test(d.sourceName || "")));
    const stamp=i=>(files[i]?.path??files[i]?.name??"").replace(/\.[^.]+$/,"");
    const boardsByName=new Map(), customByName=new Map();
    for(const [i,result] of results.entries()){
      const board=result.documents?.find(d=>d.kind==="pcb"&&docs.includes(d)), key=stamp(i);
      if(board&&key)boardsByName.set(key,boardsByName.has(key)?null:board);
      if(result.kicadRules)listAt(customByName,key).push(result);
    }
    linkSheets(docs.filter(d => d.kind === "schematic"), new Map(results.flatMap((r, i) => (r.documents || []).map(d => [d, files[i]?.path ?? files[i]?.name]))));
    const placed = placeSheets(results, docs, project?.name), schParts = placed.sheets.flatMap(partsOf);
    // KiCad reads the project file that has the root sheet's name.
    const projects = results.flatMap(r => r.kicadProject || []), above = new Map(placed.places.map(p => [p.doc, p.parent?.doc]));
    function projectOf(sheet) {
      while (above.get(sheet)) sheet = above.get(sheet);
      return projects.find(p => p.name === F().stem(sheet.sourceName)) || (projects.length === 1 ? project : null);
    }
    const defs = new Map(results.flatMap(r => r.library || []).map(def => [def.id, def]));
    const byName = parts => new Map(parts.map(part => [part.ref, part])), sheetParts = byName(schParts);
    for (const sheet of placed.sheets) textVariables(sheet, sheetParts, defs, projectOf(sheet));
    expandAliases(docs, results);
    for (const doc of placed.sheets) {
      const links = sheetLinks.get(doc);
      if (!links) continue;
      for (const {item, audit, ref} of links) audit.record("sheet-link", item.sheet ? "kept" : "dropped", ref, null,
        item.sheet ? undefined : "The selected files contain no unique child sheet matching the source reference.");
      sheetLinks.delete(doc);
    }
    for (const doc of placed.sheets) {
      const missing = [...new Set(doc.items.filter(i => i.kind === "sheetsymbol" && i.file && !i.sheet).map(i => i.file))];
      if (missing.length) doc.notes.push("Sheets opened without their file: " + named(missing) + ". Select it with the project to read what it holds.");
    }
    // Units of one multi-unit symbol share the link of their footprint.
    const boardLinks = new Set(docs.filter(d => d.kind === "pcb").flatMap(d => partsOf(d).map(i => i.link)));
    const byRef = new Map();
    for (const p of schParts) { if (!byRef.has(p.ref)) byRef.set(p.ref, []); byRef.get(p.ref).push(p); }
    for (const [ref, group] of byRef) {
      if (group.length < 2 || /\?/.test(ref) || ref.startsWith("#")) continue;
      if (group.some(p => !p.unit) || new Set(group.map(p => p.unit)).size !== group.length) continue;
      const shared = group.find(p => boardLinks.has(p.link))?.link || group[0].link;
      for (const p of group) p.link = shared;
    }
    if (project) {
      for (const d of docs) d.sourceProject = project.name;
      if (project.classes.Default) evidence?.classes.add("Default");
    }
    const boards = docs.filter(d => d.kind === "pcb"), customFor = new Map();
    for (const [key, sources] of customByName) {
      const board = sources.length === 1 ? boardsByName.get(key) : null;
      for (const source of sources) {
        if (board) customFor.set(board, source.kicadRules);
        else {
          applyCustomRules(null, source.kicadRules, project);
          source.notes.push("These custom design rules were not read: " + (sources.length > 1 ? "more than one rules file has this name." : "no selected board is named " + key.split(/[\\/]/).pop() + ".kicad_pcb."));
        }
        delete source.kicadRules;
      }
    }
    // KiCad reads the project file that has the board's name.
    const sameName = project ? boards.filter(board => F().stem(board.sourceName) === project.name) : [];
    const key = stamp(results.findIndex(r => r.kicadProject === project)), beside = sameName.filter(board => boardsByName.get(key) === board);
    const projectBoards = beside.length ? beside : sameName;
    for (const board of boards) {
      if (!projectBoards.includes(board)) {
        if (!ownClasses.has(board)) board.notes.push("Net classes and board limits were not read: KiCad keeps them in " + F().stem(board.sourceName) + ".kicad_pro, which was not selected" +
          (project ? ". " + project.name + ".kicad_pro is another board's." : "."));
      } else {
        const members = classMembers(board, project, evidence);
        const classes = distinctClasses(board, project.classes, members, note => board.notes.push(note));
        board.notes.push(...setClassRules(board, classes, members, evidence, project.limits));
        classRecords(board, members);
        board.notes.push("Net classes became design rules: defaults from the Default class and " + Object.keys(members).length + (Object.keys(members).length === 1 ? " net class." : " net classes."));
        // KiCad fills zones the board's copper-to-edge clearance away from Edge.Cuts; Waffle's pour
        // reads that gap from the polygon (boardClearance), as for Altium's Board Outline Clearance.
        const {edgeClearance} = project.limits;
        if (edgeClearance > 0) for (const zone of board.items) if (zone.kind === "polygon" && !(zone.boardClearance > 0)) zone.boardClearance = edgeClearance;
      }
      const own = projectBoards.includes(board) ? project : null;
      textVariables(board, byName(partsOf(board)), defs, own);
      boardLimits(board, own);
      applyCustomRules(board, customFor.get(board), own);
    }
    // A board that lost an invalid object since (sexpr.js scrub) is not the one its fill was made on: that fill reads stale.
    for (const r of results) for (const board of r.documents || [])
      if (objectsRead.has(board) && objectsRead.get(board) !== objectCount(board, r.library)) board.sourcePourSignature = "f".repeat(16);
    for (const r of results) if (r.kicadProject) finishProjectReport(r.kicadProject, r.kicadProject === project && projectBoards.length > 0 && projectBoards, defs);
    linkFootprints(docs, placed);
    for (const r of results) delete r.kicadInstances;
    // What linking had to say belongs to the file it said it about.
    for (const r of results) for (const d of r.documents || []) if (docs.includes(d)) r.notes = [...new Set([...r.notes, ...d.notes])];
    // A footprint keeps its KiCad sheet path (provenance), so a save without the schematic still links it to its symbol.
    for (const d of docs) { delete d.kicadUuid; for (const i of d.items) { delete i.kicadPaths; delete i.kicadExclusions; delete i.kicadUuid; } }
  }
  return {read, link, readBoard, readSheet, readProject, symbolGeometry, pinNumbers, propertyOf, plain, observations, pendingObservations};
})();
