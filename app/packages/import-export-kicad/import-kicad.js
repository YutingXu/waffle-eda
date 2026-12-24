"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WaffleSchCurves) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/schematic-authoring/sch-curves.js"); else if (typeof require === "function") require("../schematic-authoring/sch-curves.js"); }
if (!globalThis.WaffleFlexTransfer) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/pcb-stackup/flex-transfer.js"); else if (typeof require === "function") require("../pcb-stackup/flex-transfer.js"); }
// KiCad 6–9 importer: .kicad_pcb boards, .kicad_sch sheets and .kicad_pro project
// settings, read from the publicly documented S-expression file format.
// Coordinates are millimetres with Y down in both programs, so points carry over
// unchanged. KiCad angles turn counter-clockwise on screen; Waffle's turn the other
// way, so every angle is negated (the inverse of kicad-export.js).
globalThis.WaffleKiCadImport = (() => {
  const A = Waffle, {all, one, val, num, xy, flag} = WaffleSexpr, KR = globalThis.WaffleKiCadRecords;
  const F = () => WaffleImportFormats, G = () => WaffleImportFormats.geom;
  const isL = Array.isArray;
  const P = p => G().P(p);
  function requiredPoint(tuple) {
    const axes = [tuple?.[1], tuple?.[2]].map(v => typeof v === "string" && v.trim() ? Number(v) : NaN);
    if (!axes.every(Number.isFinite)) throw Error("A KiCad point needs two numeric coordinates.");
    return axes;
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
  // A source lock, in each way KiCad writes one: bare word (KiCad 6-7), "(locked)" or "(locked yes)" (KiCad 8+).
  const lockedOf = KR.lockedOf, lockFields = KR.lockFields;
  // KiCad 6-7 write a text's lock as a bare word straight after the token, before the text (and an
  // fp_text's before its type): (gr_text locked "Six" (at ...)). Read once here, so the text stays the
  // text and every reader below sees (locked yes). A text that reads "locked" has no word after it.
  const LEADING_LOCK = {gr_text: n => typeof n[2] === "string", gr_text_box: n => typeof n[2] === "string",
    fp_text: n => ["reference", "value", "user"].includes(n[2])};
  function leadingLocks(node) {
    for (const k of node) {
      if (!isL(k)) continue;
      if (Object.hasOwn(LEADING_LOCK, k[0]) && k[1] === "locked" && LEADING_LOCK[k[0]](k)) { k.splice(1, 1); k.push(["locked", "yes"]); }
      if (k[0] === "footprint" || k[0] === "module") leadingLocks(k);
    }
  }
  const CHILD_LOCK = "Locks on objects inside footprints not kept";
  const childLock = "The source lock state is omitted: an object inside a footprint has no lock of its own.";
  // A drawing's dash style (dash, dot, dash_dot...): board and footprint graphics draw solid lines.
  const dashed = n => { const t = val(one(n, "stroke"), "type"); return typeof t === "string" && !["solid", "default"].includes(t); };
  const solidLine = "The dash style is drawn as a solid line.";
  const reasons = (...list) => list.filter(Boolean).join(" ") || undefined;
  const nameOf = id => String(id || "").split(":").pop();
  const linkOf = uuid => "kicad-" + uuid;
  // KiCad 6+ UUIDs and earlier board timestamps identify source objects across revisions.
  // Generated Waffle IDs still belong to the editable copy and avoid collisions on import.
  function sourceIdentity(node, path) {
    const id = String(val(node, "uuid") || val(node, "tstamp") || "");
    if (/^[0-9a-f-]{1,64}$/i.test(id) && /[1-9a-f]/i.test(id)) return {kicadSourceId: id.toLowerCase()};
    if (typeof path === "string" && /^\/[0-9a-f/-]{1,240}$/i.test(path) && /[1-9a-f]/i.test(path)) return {kicadSourceId: "path:" + path.toLowerCase()};
    return {};
  }
  // The newest file format this reader was written against: KiCad 10's sheets (its boards are 20260206).
  const NEWEST = 20260306;
  // Names the records of a file this importer does not know. A newer format alone says nothing about the result.
  function noteUnknown(t, known, version, notes) {
    const heads = [...new Set(t.filter(k => isL(k) && !known(k[0])).map(k => String(k[0]).slice(0, 48)))];
    if (heads.length) notes.add((version > NEWEST ? "This file was written by a newer KiCad (format " + version + ") than this importer knows. " : "") +
      "Records it does not recognise were skipped: " + heads.slice(0, 8).join(", ") + (heads.length > 8 ? " and " + (heads.length - 8) + " more" : "") + ".");
  }
  // KiCad refuses a file with a bare word between its records.
  function requireRecords(t) {
    const word = t.find((k, i) => i && !isL(k));
    if (word !== undefined) throw Error("The file is damaged: " + JSON.stringify(String(word).slice(0, 40)) + " stands between its records.");
  }

  // Source addresses are local to this read. Keep the original ID when present and the
  // S-expression sibling position even when two placements carry the same ID or name.
  function observations(sink, file) {
    if (!sink) return null;
    const refs = new WeakMap();
    function children(node, parent = "") {
      for (let i = 1; i < node.length; i++) {
        const child = node[i];
        if (!isL(child)) continue;
        const head = typeof child[0] === "string" ? child[0].slice(0, 48) : "record", id = val(child, "uuid") || val(child, "tstamp");
        const uuid = typeof id === "string" ? id : "";
        const label = uuid || (["footprint", "module", "pad", "symbol", "property"].includes(head) && typeof child[1] === "string" ? child[1] : "");
        refs.set(child, (parent ? parent + "/" : "") + head + (label ? " " + String(label).slice(0, 72) : "") + " #" + i);
      }
    }
    function address(node) { return typeof node === "string" ? node : refs.get(node) || (typeof node[0] === "string" ? node[0].slice(0, 48) : "record"); }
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
  const BOARD_META = new Set(["version", "generator", "generator_version", "host", "general", "layers", "setup", "net", "net_class", "footprint", "module", "embedded_fonts"]);
  const SHEET_META = new Set(["version", "generator", "generator_version", "uuid", "lib_symbols", "symbol_instances", "sheet_instances", "embedded_fonts"]);
  const FP_META = new Set(["version", "generator", "generator_version", "layer", "at", "uuid", "tstamp", "tedit", "path", "sheetname", "sheetfile",
    "property", "fp_text", "tags", "descr", "attr", "placed", "locked"]);
  const SCHEMATIC_KINDS = new Map(Object.entries({symbol: "part", wire: "wire", bus: "bus", junction: "junction", no_connect: "noerc", bus_entry: "busentry",
    label: "netlabel", global_label: "offsheet", hierarchical_label: "port", text: "label", text_box: "textframe", polyline: "graphic", rectangle: "graphic",
    circle: "graphic", arc: "graphic", bezier: "graphic", sheet: "sheetsymbol", image: "image", netclass_flag: "directive", directive_label: "directive",
    rule_area: "rule-area", table: "table", bus_alias: "bus-alias", paper: "page-setting", title_block: "title-block"}));
  const BOARD_KINDS = new Map(Object.entries({segment: "track", arc: "track", via: "via", gr_text: "label", zone: "polygon", dimension: "dimension",
    gr_text_box: "textframe", image: "image", target: "target", table: "table", group: "group", generated: "generated", paper: "page-setting", title_block: "title-block"}));
  const BOARD_GRAPHIC = /^gr_(line|rect|circle|arc|poly|curve)$/;
  const DIRECTIVE_HEADS = new Set(["netclass_flag", "directive_label"]);
  const malformed = "The source record has missing or invalid geometry.";
  const unsupported = "The KiCad reader does not translate this record.";
  const tessellated = "The curve is represented by straight segments.";
  const curved = n => /(?:^|_)(?:bezier|curve|arc)$/.test(n[0]) || !!one(one(n, "pts"), "arc");
  const PAD_FIELDS = new Set(["at", "size", "drill", "layers", "net", "uuid", "tstamp", "roundrect_rratio", "chamfer_ratio", "chamfer", "rect_delta", "options", "primitives",
    "solder_mask_margin", "solder_paste_margin", "solder_paste_margin_ratio", "solder_paste_ratio"]);
  function padReason(k, pad, issues) {
    if (issues?.length) return issues.join(". ");
    if (!Object.hasOwn(PAD_SHAPES, k[3])) return "The unknown pad shape uses a rectangle.";
    if ((k[3] === "roundrect" || k[3] === "chamfered_rect") && num(val(k, "roundrect_rratio"), 0) > 0 && pad.shape === "custom")
      return "The rounded corners use sampled geometry.";
    if (!["smd", "thru_hole", "np_thru_hole"].includes(k[2])) return "The pad type maps to a native surface pad.";
    if (k.some(n => isL(n) && !PAD_FIELDS.has(n[0]))) return "Additional padstack, fabrication or pin fields have no native pad property.";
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
    const out = [];
    for (const k of one(n, "pts") || []) {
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
  // A graphic primitive -> {points, closed, fill} or {circle:{c,r}} or null.
  function primitive(n) {
    const kind = String(n[0]).replace(/^(fp_|gr_)/, "");
    if (kind === "line") return {points: [requiredPoint(one(n, "start")), requiredPoint(one(n, "end"))], closed: false};
    if (kind === "rect") {
      const a = requiredPoint(one(n, "start")), b = requiredPoint(one(n, "end"));
      return {points: [a, [b[0], a[1]], b, [a[0], b[1]]], closed: true, fill: fillOn(n)};
    }
    if (kind === "circle") {
      const c = requiredPoint(one(n, "center")), e = requiredPoint(one(n, "end"));
      return {circle: {c, r: Math.hypot(e[0] - c[0], e[1] - c[1])}, fill: fillOn(n)};
    }
    if (kind === "arc") {
      const s = requiredPoint(one(n, "start")), mid = one(n, "mid"), e = requiredPoint(one(n, "end"));
      if (mid) {
        const m = requiredPoint(mid);
        return {points: G().arc3(s, m, e), closed: false, arc: {a: s, m, b: e}};
      }
      const angle = num(val(n, "angle"));
      if (!angle) return null;
      const r = Math.hypot(e[0] - s[0], e[1] - s[1]), a0 = Math.atan2(e[1] - s[1], e[0] - s[0]) * 180 / Math.PI;
      const points = G().arcPoints(s, r, a0, angle);
      // The board's angles are on screen (Y down) and clockwise for a positive angle; the native arc's are counter-clockwise.
      const exact = {kind: "arc", c: P(s), r, start: -a0, end: -(a0 + angle), ccw: angle < 0};
      return {points, closed: false, arc: {a: points[0], m: points[Math.floor(points.length / 2)], b: points.at(-1), exact}};
    }
    if (kind === "poly") { const p = pts(n); return p.length >= 2 ? {points: p, closed: p.length > 2, fill: fillOn(n)} : null; }
    if (kind === "curve" || kind === "bezier") { const p = pts(n); return p.length ? {points: bezier(p), closed: false} : null; }
    return null;
  }

  // ------------------------------------------------------------ boards
  const TECH = KR.TECH_FROM_KICAD;
  // Footprint field anchors are local to the placement. The saved board text
  // angle is absolute even for a rotated footprint.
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
  const textUnlocked = node => flag(node,"unlocked") || !!one(node,"at")?.includes("unlocked");
  function boardField(node, field, layers, partAngle) {
    const at=xy(node,"at"), layer=layers.layer(val(node,"layer"));
    if (!at || !layer) return null;
    const {size, justify, mirrored, ...rest} = textStyle(node), sourceAngle=num(one(node,"at")?.[3]);
    return {field, at:P(at), angle:norm(-sourceAngle-partAngle), layer, size, justify, mirrored, upright:!textUnlocked(node), ...rest};
  }
  // Board and footprint text keep the editor's stroke font; a TrueType face is kept by name.
  const shapeStyle = node => { const {strokeFont, size, ...rest} = /** @type {Record<string, any>} */ (textStyle(node)); return rest; };
  function layerTable(t) {
    const copper = [];
    for (const l of one(t, "layers") || []) if (isL(l) && /\.Cu$/.test(l[1])) copper.push(l);
    const names = copper.map(l => l[1]);
    const inner = names.filter(n => /^In\d+\.Cu$/.test(n)).sort((a, b) => parseInt(a.slice(2)) - parseInt(b.slice(2)));
    const map = new Map([["F.Cu", "Top"], ["B.Cu", "Bottom"]]);
    inner.forEach((n, i) => map.set(n, "Inner " + (i + 1)));
    const planes = new Set(copper.filter(l => l[2] === "power").map(l => map.get(l[1])));
    const key = name => KR.kicadLayerToWaffle(name, {edgeCuts: false, wildcards: false, copperMap: map}), read = new Map();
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
      const own = new Map((one(t, "layers") || []).filter(l => isL(l) && l[2] === "user" && l[3] && l[3] !== "hide" && key(l[3]) !== key(l[1])).map(l => [l[1], String(l[3])]));
      return Object.fromEntries([...used].filter(([k, from]) => /^(Mechanical|Drill drawing)/.test(k) && [...from].some(n => own.has(n)))
        .map(([k, from]) => [k, [...from].map(n => own.get(n) || n).join(" + ")]).filter(([k, name]) => name !== k));
    }
    // Text on a layer, which may show the layer's own name.
    const text = (written, on) => written.replaceAll("${LAYER}", () => (one(t, "layers") || []).find(l => isL(l) && l[1] === on && l[3] !== "hide")?.[3] || on);
    return {key, layer, text, used, drawingNames, copperNames: ["F.Cu", ...inner, "B.Cu"], planes};
  }
  const isCopper = KR.isWaffleCopperLayer;
  function stackupOf(t, L, notes) {
    const st = one(one(t, "setup"), "stackup");
    if (!st) return null;
    const layers = [];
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
      if (/silk/.test(type)) layers.push({type: "Overlay", name: side + " Overlay", material: "", thickness: 0});
      else if (/solder mask/.test(type) && /coverlay/i.test(material)) layers.push({type: "Coverlay", name: side + " Coverlay", material, thickness: thick > 0 && thick < 10 ? thick : .0125, ...extra});
      else if (/solder mask/.test(type)) layers.push({type: "Solder Mask", name: side + " Solder", material: material || "Solder Resist", thickness: thick > 0 && thick < 10 ? thick : .01, ...extra});
      else if (type === "copper") {
        const key = L.layer(name);
        if (!isCopper(key)) continue;
        layers.push({type: L.planes.has(key) ? "Plane" : "Signal", name: name, material: "Copper", thickness: thick > 0 && thick < 10 ? thick : .035, key});
      } else if (type === "core" || type === "prepreg") {
        [sheet, ...more].forEach((s, i) => layers.push({type: "Dielectric", name: name + (i ? " (" + (i + 1) + ")" : ""), material: s.material || "FR4", thickness: s.thick > 0 && s.thick < 10 ? s.thick : .1,
          dielectric: type === "prepreg" ? "Prepreg" : "Core", ...s.extra, ...(s.color ? {color: s.color.slice(0, 32)} : {})}));
      } else if (!/solder paste/.test(type)) notes.add("Stackup layer " + name + " (type " + (type || "not given") + (material ? ", material " + material : "") + ") was not imported.");
    }
    const copper = layers.filter(l => l.key);
    if (copper.length < 2) return null;
    return {version: 1, source: "KiCad", layers, drillPairs: []};
  }
  // The board's nets by Waffle name, as KiCad stores them ("/A{slash}B"): net classes and custom rules name those.
  // ownClasses: the boards that hold their net classes themselves (KiCad 5).
  const storedNets = new WeakMap(), ownClasses = new WeakSet();
  function netTable(t) {
    const byId = new Map(), stored = new Map();
    // Names are unescaped like label text. KiCad gives each unconnected pad its own
    // "unconnected-(U1-Pad3)" net; those pads have no net in Waffle, as in the schematic.
    const name = v => {
      const t = unescape(v);
      if (/^unconnected-\(/.test(t)) return "";
      if (!stored.has(t)) stored.set(t, String(v));
      return t;
    };
    for (const n of all(t, "net")) byId.set(String(n[1]), name(n[2] ?? ""));
    return Object.assign(n => {
      if (!n) return "";
      if (n.length >= 3) return name(n[2] ?? "");
      const v = n[1];
      if (v == null) return "";
      return byId.has(String(v)) ? byId.get(String(v)) : /^\d+$/.test(v) ? "" : name(v);
    }, {stored});
  }
  const PAD_SHAPES = KR.PAD_SHAPES_FROM_KICAD;
  const PAD_FILMS = new Map(Object.entries(KR.PAD_FILMS_FROM_KICAD));
  // KiCad's oval is a capsule, and so is Waffle's "oval" pad (pcb-appearance.js padShape: obround).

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
    const rules = restoreRuleOrigins(R.migrate(doc.rules), doc.rules?.list);
    for (const rule of rules.list) {
      if (!R.kit.allScope(rule.scope)) continue;
      if (!/^KiCad(Class|Board)-/.test(rule.id)) rule.origin ??= {kind: "default", key: rule.id};
      if (rule.type === "solderMask" && margins.mask !== undefined) rule.expansion = margins.mask;
      if (rule.type === "pasteMask" && margins.paste !== undefined) rule.expansion = margins.paste;
    }
    doc.rules = rules;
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
  // One rule per net class and value. KiCad takes each value of a net from the first of its classes that sets it: the
  // lowest priority number, then the name; a class without a priority counts as 0. members: the board's nets of each class.
  // limits: the board-wide minimums its file or project states, which raise every class.
  function setClassRules(doc, classes, members, audit, limits = {}) {
    const R = globalThis.WaffleRules, Q = globalThis.WaffleDesignQueryRecord, defaults = classes.Default;
    const set = R.migrate(F().rulesFrom(defaults, {})), named = ruleNames(set.list), notes = [];
    for (const rule of set.list) rule.origin = {kind: "default", key: rule.id};
    set.netClasses = members;
    const ranked = Object.keys(members).sort((a, b) => (classes[a].priority ?? 0) - (classes[b].priority ?? 0) || (a < b ? -1 : 1));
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

    // KiCad fills a zone at the larger of its own clearance and its net's.
    for (const zone of doc.items) if (zone.kind === "polygon" && zone.clearance != null)
      zone.clearance = Math.max(zone.clearance, held.has(zone.net) ? gaps.get(held.get(zone.net)[0]) : base.gap);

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

    const boardWide = set.list.filter(r => r.type !== "viaStyle").map(r => r === base || r === wide ? {...r, priority: 1e4} : r);
    const list = [...clearances, ...widths, ...vias, ...boardWide];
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
    const list = previous.list.filter(r => !["holeSize", "holeToHole", "annularRing", "diffPairsRouting"].includes(r.type) || !R.kit.allScope(r.scope)).map(r =>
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
  // text: the file, or an already parsed tree (library-import-kicad.js wraps a .kicad_mod footprint).
  function readBoard(name, text, sink, libraryFootprint = false, audit = observations(sink, name)) {
    const t = typeof text === "string" ? WaffleSexpr.parse(text) : text;
    leadingLocks(t);
    if (t[0] !== "kicad_pcb") throw Error("This is not a KiCad board (kicad_pcb).");
    requireRecords(t);
    audit?.children(t);
    const version = num(val(t, "version"), 0), notes = F().notebook(), defs = F().definitions();
    if (version && version < 20211014) notes.add("This board predates KiCad 6 (format " + version + "). It was read with the KiCad 6 rules; check the result.");
    noteUnknown(t, head => BOARD_META.has(head) || BOARD_KINDS.has(head) || BOARD_GRAPHIC.test(head), version, notes);
    const doc = A.sheet("pcb", F().stem(name));
    doc.sourceName = name;
    const L = layerTable(t), netOf = netTable(t), edges = [];
    storedNets.set(doc, netOf.stored);
    const maskWeb = num(val(one(t, "setup"), "solder_mask_min_width"), 0);
    if (maskWeb > 0) notes.add("The minimum solder mask web (" + maskWeb + " mm) was not imported. KiCad joins mask openings that are closer; Waffle plots each one");
    titleBlocks.set(doc, titleBlock(t));
    const edgeSources = audit && [], storedFills = audit && new WeakMap();
    const thickness = num(val(one(t, "general"), "thickness"), NaN);
    if (thickness > 0 && thickness < 20) doc.thickness = thickness;
    const stack = stackupOf(t, L, notes);
    if (stack) doc.stackup = stack;
    else if (doc.thickness) notes.add("The file gives the board thickness (" + thickness + " mm) but no layer stack, so the thickness of each layer is assumed. Set them in the Layer Stack Manager");
    const nets = new Set(), {margins, fields: marginFields} = setupMargins(t);
    function edge(prim, map = p => p) {
      if (!prim) return;
      if (prim.circle) edges.push({kind: "circle", c: map(prim.circle.c), r: prim.circle.r});
      else if (prim.arc) edges.push({kind: "arc", a: map(prim.arc.a), m: map(prim.arc.m), b: map(prim.arc.b)});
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
      const item = {id: A.id(), kind: "part", def: "", ref: "", value: "", x, y, angle, layer: side, link: "", pinNets: {}};
      if (lockedOf(fp, 2)) item.locked = true;
      const fpName = nameOf(fp[1]) || "Footprint", shapes = [], pads = [], fpMargins = localMargins(fp, version);
      const toLocal = p => A.rotate([p[0] - x, p[1] - y], -angle);
      const pathV = val(fp, "path");
      const identity = sourceIdentity(fp, pathV);
      Object.assign(item, identity);
      item.link = pathV ? linkOf(String(pathV).split("/").filter(Boolean).pop()) : identity.kicadSourceId ? "kicad-footprint-" + identity.kicadSourceId : A.id();
      if (pathV) item.kicadPath = String(pathV);
      const fields = F().dict();
      for (const p of all(fp, "property")) fields[p[1]] = p;
      for (const p of all(fp, "fp_text")) if (p[1] === "reference" || p[1] === "value") fields[p[1] === "reference" ? "Reference" : "Value"] = ["property", p[1], p[2], ...p.slice(3)];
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
      if (attrs.includes("exclude_from_bom")) item.excludeFromBOM = true;
      if (attrs.includes("board_only") && !Object.hasOwn(params, "Board only")) F().put(params, "Board only", "yes");
      if (Object.keys(params).length) item.parameters = params;
      function readFootprintItem(k, padNotes) {
        const head = k[0];
        if (head === "pad") {
          const pad = readPad(k, ka, padNotes, netOf, fpMargins, margins, version);
          if (!pad) return;
          pads.push(pad);
          if (pad.number && pad.net) F().put(item.pinNets, pad.number, pad.net);
          if (pad.net) nets.add(pad.net);
        } else if (/^fp_(line|rect|circle|arc|poly|curve)$/.test(head)) {
          const ln = val(k, "layer"), prim = primitive(k);
          if (!prim) return;
          if (ln === "Edge.Cuts") { edge(prim, p => A.world(p, item)); return; }
          const l = L.layer(ln);
          if (!l) { notes.add("Footprint graphics on unsupported layer " + ln + " omitted"); return; }
          const width = strokeWidth(k), style = /^Mechanical 1[34]$/.test(l) ? "package" : l === "Silk" || l === "Bottom silk" ? "silk" : "body";
          const layer = style === "package" ? {} : {layer: l};
          if (prim.circle) shapes.push({kind: "circle", x: r4(prim.circle.c[0]), y: r4(prim.circle.c[1]), r: r4(prim.circle.r), width, style, ...layer, ...(prim.fill ? {fill: true} : {})});
          else shapes.push({kind: "path", points: prim.points.map(P), ...drawnArc(prim.arc), style, width, ...layer, closed: !!prim.closed, fill: !!prim.fill,
            ...(prim.fill && prim.closed && width > 0 ? {strokeOutline:true} : {})});
        } else if (head === "fp_text" && k[1] === "user" || head === "property" && !["Reference", "Value"].includes(k[1]) && !hidden(k) && one(k, "at") && k[2]) {
          const ln = val(k, "layer"), l = L.layer(ln), p = xy(k, "at");
          if (!l || !p || hidden(k)) return;
          // KiCad 5 wrote a footprint's own fields as %R and %V; KiCad reads them as ${REFERENCE} and ${VALUE}.
          const original = ({"%R": "${REFERENCE}", "%V": "${VALUE}"})[k[2]] || String(k[2] || "");
          // Text that names the footprint's fields (${REFERENCE}, ${VALUE}, ${MPN}) stays as written and shows
          // the part's values as they change (Waffle.partText). textVariables fills in the others.
          const txt = original === "${REFERENCE}" ? ".Designator" : original === "${VALUE}" ? ".Comment" : L.text(original, ln);
          if (!txt) return;
          shapes.push({kind: "text", x: r4(p[0]), y: r4(p[1]), text: txt, size: textSize(k),
            angle: r4(norm(-num(one(k, "at")?.[3]) - angle)), layer: l, style: "silk", ...shapeStyle(k), ...(textUnlocked(k) ? {upright: false} : {})});
        } else if (head === "fp_text_box" || head === "dimension") notes.add("Footprint text boxes and dimensions omitted");
        else if (head === "model") notes.add("3D model references were not imported");
        else if (head === "zone") { readZone(k, doc, L, netOf, notes, storedFills); notes.add("Footprint-owned zones became board-level pours or keepouts; they do not move with their footprint"); }
      }
      for (const k of fp) {
        if (!isL(k)) continue;
        const padIndex = pads.length, shapeIndex = shapes.length, first = audit && doc.items.length, beforeEdge = audit && edges.length;
        let padIssues;
        F().guard(notes, () => readFootprintItem(k, audit && k[0] === "pad" ? {add: message => {
          (padIssues ||= []).push(message);
          notes.add(message);
        }} : notes));
        // A pad, drawing, text or field of the footprint keeps no lock (each record says so); a footprint zone
        // becomes a board item and keeps its own.
        const fieldNode = k[0] === "fp_text" || k[0] === "property";
        if ((pads.length > padIndex || shapes.length > shapeIndex || fieldNode) && lockedOf(k, k[0] === "pad" ? 2 : fieldNode ? 3 : 1)) notes.add(CHILD_LOCK);
        if (audit) {
          if (edges.length > beforeEdge) edgeSources.push(k);
          else if (k[0] === "pad") children.push({k, padIndex: pads.length > padIndex ? padIndex : -1, padIssues});
          else if (shapes.length > shapeIndex) children.push({k, shapeIndex});
          else if (k[0] === "zone") {
            observeZone(audit, k, doc, first, storedFills, true, libraryFootprint);
          } else if (k[0] === "model") {
            if (!libraryFootprint) audit.record("model3d", "dropped", k, null, "Board placements omit KiCad 3D model references.");
          } else if (/^fp_(line|rect|circle|arc|poly|curve|text_box)$/.test(k[0]) || k[0] === "dimension" || k[0] === "fp_text" && k[1] === "user") {
            audit.record(k[0] === "dimension" ? "dimension" : k[0].includes("text") ? "label" : "graphic", "dropped", k, null, "The footprint drawing has no supported geometry, text or layer.");
          } else if (k[0] === "fp_text" || k[0] === "property") {
            const field = k[0] === "property" ? k[1] : k[1] === "reference" ? "Reference" : k[1] === "value" ? "Value" : "";
            if (field === "Reference" || field === "Value") {
              const label=fieldLabels.get(field==="Reference"?"ref":"value");
              const reason=!label?"The field text is retained, but its placement or layer could not be read.":
                one(k,"render_cache")?"Field placement and font settings are retained. The source glyph cache is not imported.":
                label.font==="truetype"?"Field placement and font settings are retained. Glyph outlines depend on the available font.":
                !/^[\t\r\n -}]*$/.test(String(k[2])) || /[_^]\{/.test(String(k[2]))?
                  "Field placement is retained. Characters or formatted text outside the bundled KiCad stroke glyphs use Waffle’s stroke font.":null;
              const why=reasons(reason||"",lockedOf(k,3)?childLock:"");
              audit.record("component-field", why?"approximated":"kept", k, null, why);
            } else if (field && Object.hasOwn(params, field)) {
              const why = reasons(hidden(k) && one(k, "at") ? "The value is kept as a parameter; a hidden field's placement and font are not kept." : "", lockedOf(k, 3) ? childLock : "");
              audit.record("component-field", why ? "approximated" : "kept", k, null, why);
            }
            else audit.record("component-field", "dropped", k, null, "This field has no retained footprint parameter or artwork.");
          } else if (Object.hasOwn(fpMargins, MARGIN_KEY[k[0]] || "")) audit.record("footprint-setting", "kept", k, null);
          else if (!FP_META.has(k[0])) audit.record("footprint-setting", "dropped", k, null, unsupported);
        }
      }
      // The footprint's library identity ("Library:Name"), description and keywords, held as the KiCad
      // footprint library import holds them (library-import-kicad.js): source.entry, description, Keywords.
      const fpId = String(fp[1] ?? ""), descr = val(fp, "descr"), tags = val(fp, "tags");
      const about = libraryFootprint ? {} : {...(typeof descr === "string" && descr ? {description: descr} : {}),
        ...(typeof tags === "string" && tags.trim() ? {parameters: {Keywords: tags.trim()}} : {}),
        ...(fpId ? {source: {kind: "kicad-footprint", file: name, entry: fpId}} : {})};
      const def = {id: A.id(), name: fpName, category: "KiCad footprints", prefix: item.ref.match(/^[A-Za-z#]+/)?.[0] || "U",
        value: fpName, footprint: {name: fpName, pads, shapes}, sourceName: name, ...about};
      // Pad nets live on the placement; identical footprints share one definition.
      const geometry = {...def.footprint, pads: pads.map(p => { const c = {...p}; if (c.number) delete c.net; return c; })};
      const shared = defs.add({...def, footprint: geometry}, JSON.stringify([libraryFootprint ? fpName : fpId, about, geometry]));
      item.def = shared.id;
      doc.items.push(item);
      if (audit) {
        if (!libraryFootprint) {
          // What a placed footprint says that the model does not hold, named on its own record.
          const throughHole = pads.some(p => p.layer === "Multi" && p.plated !== false);
          const exemptions = ["allow_missing_courtyard", "allow_soldermask_bridges"].filter(a => attrs.includes(a));
          const why = reasons(
            attrs.includes("smd") && throughHole || attrs.includes("through_hole") && !throughHole ? "The footprint type (" + (throughHole ? "smd" : "through_hole") +
              ") is not kept: Waffle takes it from the pads." : "",
            attrs.includes("exclude_from_pos_files") && !attrs.includes("exclude_from_bom") ? "The exclusion from position files is not kept: the footprint is in the pick-and-place file." : "",
            exemptions.length ? "KiCad DRC exemptions are not kept (" + exemptions.join(", ") + ")." : "",
            flag(fp, "placed") ? "KiCad's placed mark is not kept." : "");
          audit.record("part", why ? "approximated" : "kept", fp, item, why);
          audit.produced("pcb", fp, [item], 0);
        }
        // A large board has several hundred thousand footprint drawings: those kept as they are share their footprint's address.
        const kept = {label: [], graphic: []};
        for (const child of children) {
          const {k} = child;
          if (k[0] === "pad") {
            const pad = shared.footprint.pads[child.padIndex];
            const reason = pad ? [padReason(k, pad, child.padIssues), lockedOf(k, 2) ? childLock : ""].filter(Boolean).join(" ") || undefined : child.padIssues?.join(". ") || malformed;
            audit.record("pad", !pad ? "dropped" : reason ? "approximated" : "kept", k, pad, reason);
            if (pad) {
              const extra = k.filter(n => isL(n) && !PAD_FIELDS.has(n[0]));
              if (extra.length) {
                audit.children(k, audit.address(k));
                for (const field of extra) audit.record("pad-field", "dropped", field, null, "This source field has no native pad property.");
              }
            }
          } else {
            const target = shared.footprint.shapes[child.shapeIndex];
            const reason = reasons(curved(k) && !target.arc ? tessellated : "", dashed(k) ? solidLine : "", lockedOf(k, k[0] === "fp_text" || k[0] === "property" ? 3 : 1) ? childLock : "");
            const kind = target.kind === "text" ? "label" : "graphic";
            if (reason) audit.record(kind, "approximated", k, target, reason);
            else kept[kind].push(target);
          }
        }
        for (const [kind, targets] of Object.entries(kept)) if (targets.length) audit.record(kind, "kept", fp, targets);
      }
    }

    // Board-level objects.
    function readBoardItem(k) {
      const head = k[0];
      if (head === "segment") {
        const l = L.layer(val(k, "layer")), net = netOf(one(k, "net"));
        if (!isCopper(l)) { notes.add("Tracks on non-copper layers omitted"); return; }
        const a = requiredPoint(one(k, "start")), b = requiredPoint(one(k, "end"));
        doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "track", points: [a, b], layer: l, width: sizeOf(k, "width", .25), net, ...lockFields(k)});
        if (net) nets.add(net);
      } else if (head === "arc") {
        const l = L.layer(val(k, "layer")), net = netOf(one(k, "net"));
        if (!isCopper(l)) return;
        const a = requiredPoint(one(k, "start")), m = requiredPoint(one(k, "mid")), b = requiredPoint(one(k, "end"));
        doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "track", ...trackArc(a, m, b), layer: l, width: sizeOf(k, "width", .25), net, ...lockFields(k)});
      } else if (head === "via") {
        const at = requiredPoint(one(k, "at")), ls = one(k, "layers"), net = netOf(one(k, "net"));
        const v = {id: A.id(), kind: "via", x: at[0], y: at[1], diameter: sizeOf(k, "size", .6), drill: sizeOf(k, "drill", .3), layer: "Multi", net};
        if (lockedOf(k)) v.locked = true;
        Object.assign(v, sourceIdentity(k));
        const a = L.layer(ls?.[1]), b = L.layer(ls?.[2]);
        if ((k.includes("blind") || k.includes("micro")) && isCopper(a) && isCopper(b) && !(a === "Top" && b === "Bottom")) { v.fromLayer = a; v.toLayer = b; }
        if (k.includes("micro")) notes.add("Micro vias import as blind vias");
        doc.items.push(v);
      } else if (BOARD_GRAPHIC.test(head)) {
        const ln = val(k, "layer"), prim = primitive(k);
        if (!prim) return;
        if (ln === "Edge.Cuts") { edge(prim); if (lockedOf(k)) notes.add("Locks on board outline drawings not kept: the board shape has no lock"); return; }
        const l = L.layer(ln);
        if (!l) { notes.add("Board graphics on unsupported layer " + ln + " omitted"); return; }
        const width = strokeWidth(k), net = netOf(one(k, "net"));
        const points = prim.circle ? G().circlePoints(prim.circle.c, prim.circle.r) : prim.points.map(P);
        const closed = !!prim.closed || !!prim.circle;
        if (isCopper(l) && !prim.fill && !closed) doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "track", points, ...drawnArc(prim.arc), layer: l, width: width || .2, net, ...lockFields(k)});
        else doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "graphic", points: closed && !A.same(points[0], points.at(-1)) ? [...points, points[0]] : points, ...drawnArc(prim.arc),
          layer: l, width, closed, fill: !!prim.fill, ...(prim.fill && closed && width > 0 ? {strokeOutline:true} : {}), ...(net ? {net} : {}), ...lockFields(k)});
      } else if (head === "gr_text") {
        const l = L.layer(val(k, "layer")), p = xy(k, "at");
        if (!l || !p) return;
        // A knockout text is cut out of a filled box (pcb-text.js inverted).
        doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "label", x: p[0], y: p[1], text: L.text(String(k[1]), val(k, "layer")), angle: -num(one(k, "at")?.[3]) || 0, size: textSize(k), layer: l,
          ...shapeStyle(k), ...(one(k, "layer")?.includes("knockout") ? {inverted: true} : {}), ...lockFields(k, 2)});
      } else if (head === "zone") readZone(k, doc, L, netOf, notes, storedFills);
      else if (["dimension", "gr_text_box", "image", "target", "table", "group", "generated"].includes(head)) notes.add("Board " + head.replace(/^gr_/, "") + " objects omitted");
    }
    for (const k of t) {
      if (!isL(k)) continue;
      const first = audit && doc.items.length, beforeEdge = audit && edges.length;
      F().guard(notes, () => readBoardItem(k));
      if (audit && !BOARD_META.has(k[0])) {
        const head = k[0], item = doc.items[first];
        if (edges.length > beforeEdge) edgeSources.push(k);
        else if (head === "zone") observeZone(audit, k, doc, first, storedFills, false, false);
        else {
          const kind = item?.kind || BOARD_KINDS.get(head) || (BOARD_GRAPHIC.test(head) ? "graphic" : "unknown");
          let reason;
          if (!item) reason = ["track", "via", "graphic", "label"].includes(kind) ? "The record lacks valid geometry or uses an unsupported layer." : unsupported;
          else reason = reasons((curved(k) || head === "gr_circle") && !item.arc ? tessellated : "",
            head === "via" && k.includes("micro") ? "The microvia becomes a blind or through via." : "",
            dashed(k) ? solidLine : "", head === "via" ? viaReason(k) : "");
          audit.record(kind, !item ? "dropped" : reason ? "approximated" : "kept", k, item, reason);
          audit.produced("pcb", k, doc.items, first);
        }
      }
    }
    const edgeOutcome = audit && ((index, status, reason) => {
      const source = edgeSources[index];
      if (source) audit.record("board-edge", libraryFootprint ? "dropped" : status, source, null,
        libraryFootprint ? "Footprint-library import omits board Edge.Cuts geometry." : reason);
    });
    for (const w of G().setOutline(doc, edges, edgeOutcome)) notes.add(w);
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
      setClassRules(doc, byName, members, audit, {minimumWidth: limit(num(val(one(t, "setup"), "trace_min"), NaN))}).forEach(notes.add);
      classRecords(doc, members);
      ownClasses.add(doc);
    }
    if (!libraryFootprint) {
      if (applyBoardExpansions(doc, margins)) boardExpansions.set(doc, margins);
      if (audit) observeBoardSettings(audit, t, L, doc, marginFields);
    }
    for (const [key, names] of L.used) if (names.size > 1) notes.add("Objects on " + [...names].sort().join(" and ") + " import on one layer, " + WaffleLayers.name(key));
    const knownPads = doc.items.filter(i => i.kind === "part").length;
    notes.add("Imported " + knownPads + " footprints, " + doc.items.filter(i => i.kind === "track").length + " tracks, " +
      doc.items.filter(i => i.kind === "via").length + " vias and " + doc.items.filter(i => i.kind === "polygon").length + " zones");
    if (doc.pcbDrawing?.pours?.length) doc.sourcePourSignature = WafflePCBPours.signature(doc, new Map(defs.list.map(d => [d.id, d])));
    const layerNames = L.drawingNames();
    if (Object.keys(layerNames).length) doc.layerNames = layerNames;
    if (!libraryFootprint) for (const n of WaffleFlexTransfer.importNotes(doc, defs.list, "KiCad")) notes.add(n);
    doc.notes = notes.list();
    return {documents: [doc], library: defs.list, notes: doc.notes.slice()};
  }
  // Via settings without a native via property, named on the via's record.
  function viaReason(k) {
    return reasons(
      flag(k, "remove_unused_layers") ? "Unused-layer pad removal is not kept: the via has a pad on every layer it spans" + (flag(k, "keep_end_layers") ? ", end layers included." : ".") : "",
      one(k, "zone_layer_connections") ? "Per-layer zone connections are not kept." : "",
      one(k, "teardrops") ? "The via's teardrop settings are not kept." : "",
      flag(k, "free") ? "KiCad's free-via mark is not kept." : "");
  }
  function observeBoardSettings(audit, t, L, doc, marginFields) {
    const nets = new Set();
    for (const item of doc.items) {
      if (item.net) nets.add(item.net);
      for (const net of Object.values(item.pinNets || {})) nets.add(net);
    }
    for (const n of all(t, "net")) {
      if (!n[2]) continue; // KiCad's mandatory empty net is a sentinel.
      const used = nets.has(unescape(n[2]));
      audit.record("net", used ? "kept" : "dropped", n, null, used ? undefined : "No imported object uses this net declaration.");
    }
    const table = one(t, "layers"), setup = one(t, "setup"), stack = one(setup, "stackup");
    if (table) {
      audit.children(table, "layers");
      for (const l of table.filter(isL)) {
        const mapped = L.key(l[1]) || l[1] === "Edge.Cuts";
        audit.record("layer", mapped ? "approximated" : "dropped", l, null, mapped ? "Objects use a native layer. Custom layer names are kept for drawing layers in use; display settings are omitted." +
          (l[2] === "mixed" ? " A mixed layer imports as a signal layer." : "") : "This KiCad layer has no native mapping.");
      }
    }
    if (setup) {
      audit.children(setup, "setup");
      for (const field of setup.filter(isL)) if (field !== stack) {
        const kept = marginFields.has(field);
        audit.record("board-setting", kept ? "kept" : "dropped", field, null, kept ? undefined : unsupported);
      }
    }
    if (stack) {
      audit.children(stack, "setup/stackup");
      for (const l of all(stack, "layer")) {
        const type = String(val(l, "type") || "").toLowerCase();
        const kept = !!doc.stackup && (/silk|solder mask/.test(type) || ["core", "prepreg"].includes(type) || type === "copper" && isCopper(L.key(l[1])));
        const colour = kept && one(l, "color") && !["core", "prepreg"].includes(type) ? "The layer colour is not kept." : undefined;
        audit.record("stackup-layer", kept ? colour ? "approximated" : "kept" : "dropped", l, null, kept ? colour : "This layer was omitted from the imported stackup.");
      }
      for (const field of stack.filter(isL)) if (field[0] !== "layer") audit.record("stackup-setting", "dropped", field, null, unsupported);
    }
    const classFields=new Set(["clearance","trace_width","via_dia","via_drill","add_net"]);
    for(const c of all(t,"net_class")){
      const extra=c.slice(3).find(field=>isL(field)&&!classFields.has(field[0]));
      audit.record("netclass",!className(c[1])?"dropped":extra?"approximated":"kept",c,null,
        !className(c[1])?"The net class name cannot be represented.":extra?"Unsupported net class field: "+extra[0]+".":undefined);
    }
  }
  function observeZone(audit, k, doc, first, storedFills, footprintOwned, libraryFootprint) {
    const item = doc.items[first], keepout = !!one(k, "keepout");
    const kind = keepout ? "keepout" : "polygon";
    const fill = one(k, "fill"), smoothing = val(fill, "smoothing"), hatchExtras = ["hatch_smoothing_level", "hatch_smoothing_value", "hatch_border_algorithm", "hatch_min_hole_area"]
      .filter(f => one(fill, f) && !(f !== "hatch_border_algorithm" && num(val(fill, f)) === 0));
    const reason = libraryFootprint ? "A library footprint cannot retain a board-level pour or keepout." :
      !item ? "The zone has no usable contour on a supported copper layer." : reasons(
        footprintOwned ? "The zone becomes a board object and no longer moves with the footprint." : "",
        keepout && val(one(k, "keepout"), "footprints") === "not_allowed" ? "The rule area's footprint restriction is not kept." : "",
        keepout && val(k, "name") ? "The rule area's name is not kept." : "",
        !keepout && one(fill, "hatch_orientation") && num(val(fill, "hatch_orientation")) !== item.hatchAngle ? "Hatch orientation is mapped to an available native angle." : "",
        !keepout && one(k, "connect_pads")?.[1] === "thru_hole_only" ? "Thermal reliefs on through-hole pads only are not kept: SMD pads get reliefs too." : "",
        !keepout && num(val(fill, "island_removal_mode"), 0) === 2 ? "The island area limit is not kept (island_area_min " + (val(fill, "island_area_min") ?? "unset") +
          " mm²): KiCad keeps unconnected islands above it, and the pour removes every unconnected island." : "",
        !keepout && typeof smoothing === "string" && smoothing !== "none" ? "Corner smoothing (" + smoothing + ") is not applied when the pour is refilled." : "",
        !keepout && hatchExtras.length ? "Hatch fill settings are not kept (" + hatchExtras.join(", ") + ")." : "",
        !keepout && one(one(k, "attr"), "teardrop") ? "A KiCad teardrop zone imports as an ordinary pour." : "",
        all(k, "polygon").length > 1 ? "Only the first source contour becomes the editable polygon." : "",
        curved(one(k, "polygon") || []) ? tessellated : "");
    audit.record(kind, !item || libraryFootprint ? "dropped" : reason ? "approximated" : "kept", k, libraryFootprint ? null : item, reason);
    if (!libraryFootprint) audit.produced("pcb", k, doc.items, first);
    audit.children(k, audit.address(k));
    for (const f of all(k, "filled_polygon")) {
      const target = !libraryFootprint && storedFills.get(f);
      const reason = !target ? "The stored fill has no usable ring on an imported polygon layer." : curved(f) ? tessellated : undefined;
      audit.record("pour-fill", !target ? "dropped" : reason ? "approximated" : "kept", f, target, reason);
    }
  }
  // KiCad's solder mask and paste margins resolve pad, then footprint, then board (setup). Before
  // KiCad 9 a local 0 means "inherit"; from KiCad 9 (format 20241229) a written local value overrides.
  const MARGINS = {mask: ["solder_mask_margin"], paste: ["solder_paste_margin"], ratio: ["solder_paste_margin_ratio", "solder_paste_ratio"]};
  const MARGIN_KEY = Object.assign(Object.create(null), ...Object.entries(MARGINS).flatMap(([key, names]) => names.map(n => ({[n]: key}))));
  function localMargins(node, version) {
    const out = {};
    for (const [key, names] of Object.entries(MARGINS)) for (const n of names) {
      const v = num(val(node, n), NaN);
      if (Math.abs(v) <= 100 && (v !== 0 || version >= 20241229)) { out[key] = v; break; }
    }
    return out;
  }
  function readPad(k, fpAngle, notes, netOf, fpMargins, boardMargins, version) {
    const number = String(k[1] ?? ""), type = k[2], shape = k[3], at = one(k, "at"), size = one(k, "size");
    if (!at || !size) return null;
    let w = num(size[1]), h = num(size[2], w);
    const layers = (one(k, "layers") || []).slice(1).map(String);
    const [x, y] = requiredPoint(at);
    const pad = {number, x, y, w, h, drill: 0, shape: Object.hasOwn(PAD_SHAPES, shape) ? PAD_SHAPES[shape] : "rect", angle: r4(norm(fpAngle - num(at[3])))};
    // Shapes Waffle draws natively stay native; the rest become exact custom outlines
    // (pad.poly, pad-local and unrotated) with w and h as their centred extents.
    const custom = poly => {
      const m = poly.reduce((e, q) => [Math.max(e[0], Math.abs(q[0])), Math.max(e[1], Math.abs(q[1]))], [0, 0]);
      pad.shape = "custom"; pad.poly = poly.map(P); pad.w = r4(2 * m[0]); pad.h = r4(2 * m[1]);
    };
    if (shape === "roundrect" || shape === "chamfered_rect") {
      const rr = num(val(k, "roundrect_rratio"), shape === "roundrect" ? .25 : 0), cr = shape === "chamfered_rect" ? num(val(k, "chamfer_ratio"), .2) : 0;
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
      // The anchor plus every primitive: one polygon primitive enclosing the anchor is
      // used as drawn; anything else becomes the convex hull of all of them.
      const round = val(one(k, "options"), "anchor") === "circle";
      const anchor = round ? G().circlePoints([0, 0], Math.min(w, h) / 2) : G().padOutline(w, h);
      const prims = (one(k, "primitives") || []).filter(isL), outlines = [];
      for (const p of prims) {
        const g = primitive(p);
        if (!g) continue;
        const pw = strokeWidth(p) / 2;
        if (g.circle) outlines.push(G().circlePoints(g.circle.c, g.circle.r + pw));
        else if (g.points?.length) outlines.push(pw > 0 && !g.closed ? g.points.flatMap(q => [[q[0] - pw, q[1] - pw], [q[0] + pw, q[1] + pw], [q[0] - pw, q[1] + pw], [q[0] + pw, q[1] - pw]]) : g.points);
      }
      if (outlines.length === 1 && prims.length === 1 && prims[0][0] === "gr_poly" && A.landWithin(round, w, h, outlines[0])) custom(outlines[0]);
      else if (outlines.length) { custom(G().hull([...anchor, ...outlines.flat()])); notes.add("Custom pads with several primitives import as the convex hull of their copper"); }
      else pad.shape = round ? "round" : "rect";
      // The anchor is the land at the pad origin that the primitives join. The outline already holds
      // its copper; its own shape and size are kept so that a save writes the same custom pad.
      if (pad.shape === "custom") pad.sourceAnchor = {shape: round ? "circle" : "rect", w, h};
    }
    const drill = one(k, "drill"), throughHole = type === "thru_hole" || type === "np_thru_hole";
    const copper = layers.some(l => /\.Cu$/.test(l));
    if (drill && (throughHole || copper)) {
      const oval = drill[1] === "oval", dx = num(oval ? drill[2] : drill[1]);
      const dy = oval && typeof drill[3] === "string" ? num(drill[3]) : dx;
      const width = Math.min(dx, dy), length = Math.max(dx, dy);
      if (width > 0 && length < 1e6) {
        pad.drill = width;
        // Drill sizes are along the pad's local axes. The pad rotation is applied separately.
        if (oval && length > width) {
          pad.slotLength = length;
          if (dy > dx) pad.slotAngle = 90;
        }
      } else if (throughHole) notes.add("A through-hole pad with invalid drill dimensions uses a generated drill");
      // KiCad stores the copper offset inside the drill record. The hole stays at the pad anchor.
      if (xy(drill, "offset")?.some(value => value !== 0)) notes.add("Pad copper offsets were ignored");
    }
    if (throughHole) {
      pad.layer = "Multi";
      if (!(pad.drill > 0)) pad.drill = r4(Math.min(w, h) / 2);
      if (type === "np_thru_hole") { pad.plated = false; pad.number = ""; }
      // A slot, and an unnumbered hole the writers would otherwise take for a mechanical one, say they are plated.
      else if (pad.slotLength || !pad.number) pad.plated = true;
    } else if (copper) {
      const cu = layers.find(l => /\.Cu$/.test(l) && !l.startsWith("*"));
      pad.layer = cu === "B.Cu" ? "Bottom" : /^In(\d+)\.Cu$/.test(cu || "") ? "Inner " + /\d+/.exec(cu)[0] : "Top";
      if (type === "connect") notes.add("Connector pads import as surface pads");
    } else {
      // A pad on a paste or mask film is an aperture with its own geometry and no net.
      const films = [...PAD_FILMS.keys()].filter(film => layers.includes(film) || layers.includes("*" + film.slice(1)));
      if (!films.length) { notes.add("Pads without copper, paste or mask layers were omitted"); return null; }
      if (films.length > 1) notes.add("Pads without copper on several paste or mask films import on one film");
      return {...pad, layer: PAD_FILMS.get(films[0]), number: ""};
    }
    const on = (side, film) => layers.includes("*." + film) || layers.includes((side === "top" ? "F." : "B.") + film);
    if (["Top", "Bottom", "Multi"].includes(pad.layer)) {
      const top = pad.layer !== "Bottom" && !on("top", "Mask");
      const bottom = pad.layer !== "Top" && !on("bottom", "Mask");
      if (top || bottom) pad.tent = {...(top ? {top: true} : {}), ...(bottom ? {bottom: true} : {})};
      if (!throughHole && !on(pad.layer === "Bottom" ? "bottom" : "top", "Paste")) {
        pad.noPaste = true;
        pad.pasteExpansion = G().r6(-Math.min(pad.w, pad.h) / 2);
      }
    }
    if (copper) {
      const own = localMargins(k, version);
      const pick = key => own[key] ?? fpMargins[key] ?? boardMargins[key];
      const mask = pick("mask"), paste = pick("paste"), ratio = pick("ratio");
      if (mask !== undefined) pad.maskExpansion = G().r6(mask);
      if (!pad.noPaste && (paste !== undefined || ratio !== undefined)) pad.pasteExpansion = G().r6((paste ?? 0) + (ratio ?? 0) * Math.min(w, h));
    }
    if (pad.drill > Math.min(pad.w, pad.h)) { pad.w = Math.max(pad.w, pad.drill); pad.h = Math.max(pad.h, pad.drill); }
    const net = netOf(one(k, "net"));
    if (net) pad.net = net;
    return pad;
  }
  // KiCad's rule-area restrictions as the editor's keep-out kinds (model.js keepoutBits).
  const KEEPOUT_KINDS = {vias: ["via"], tracks: ["track"], copperpour: ["copper"], pads: ["smdPad", "throughPad"]};
  function readZone(k, doc, L, netOf, notes, storedFills) {
    const outline = one(k, "polygon"), points = outline ? pts(outline).map(P) : [];
    if (points.length < 3) return;
    const layers = [val(k, "layer"), ...(one(k, "layers") || []).slice(1)].filter(Boolean)
      .flatMap(l => KR.expandLayerWildcard(l, L.copperNames));
    const net = unescape(val(k, "net_name") ?? "") || netOf(one(k, "net"));
    const keep = one(k, "keepout");
    if (keep) {
      // A rule area is an area: a filled keep-out on its one copper layer, or on the Keep-Out layer
      // (every copper layer) when it spans several, so a re-export writes it back as a rule area.
      // Several copper layers but not all of them: one keep-out on each. KiCad's restrictions are the
      // editor's keep-out mask (model.js keepoutBits); all five blocked is the unmasked keep-out.
      const cu = [...new Set(layers.map(L.layer).filter(isCopper))], every = L.copperNames.map(L.layer).every(l => cu.includes(l));
      const mask = Object.entries(KEEPOUT_KINDS).reduce((m, [name, kinds]) => val(keep, name) === "not_allowed" ? kinds.reduce((b, kind) => b | A.keepoutBits[kind], m) : m, 0);
      const area = {...sourceIdentity(k), kind: "graphic", points: [...points, points[0]], width: 0, closed: true, fill: true, ...(mask !== Object.values(A.keepoutBits).reduce((a, b) => a | b, 0) ? {keepoutRestrictions: mask} : {}), ...lockFields(k)};
      if (cu.length > 1 && every) doc.items.push({id: A.id(), ...area, layer: "Keepout"});
      else for (const l of cu) doc.items.push({id: A.id(), ...area, layer: l, keepout: true});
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
    const fills = all(k, "filled_polygon").map(f => ({layer: L.layer(val(f, "layer") ?? layers[0]), ring: pts(f).map(P), ...(storedFills ? {source: f} : {})})).filter(f => f.ring.length >= 3);
    for (const ln of layers) {
      const l = L.layer(ln);
      if (!isCopper(l)) continue;
      // KiCad fills higher priorities first; Waffle pours lower pour indices first.
      const item = {id: A.id(), kind: "polygon", points, closed: true, layer: l, net, name: String(val(k, "name") || ""),
        pourIndex: priority ? -priority : 0, connectStyle: style, viaConnectStyle: style === "none" ? "none" : "direct", pourOverSameNet: true,
        removeDeadCopper: islands !== 1, fillMode: hatch ? "hatched" : "solid"};
      Object.assign(item, sourceIdentity(k));
      if (lockedOf(k)) item.locked = true;
      if (clearance >= 0) item.clearance = clearance;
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
      const own = fills.filter(f => f.layer === l);
      if (own.length && globalThis.WafflePCBPours?.region) {
        const drawing = doc.pcbDrawing ||= {annotations: {}};
        (drawing.pours ||= []).push(...own.map(f => {
          const region = WafflePCBPours.region([f.ring], l, net, {polygon: item.id, links: []});
          storedFills?.set(f.source, region);
          return region;
        }));
        drawing.sourceFill = true;
      }
    }
    notes.add(fills.length ? "Zones import as polygon pours with their stored fill, which counts for connectivity until you repour" : "Zones import as unpoured polygon pours. Repour them before fabrication");
  }

  // ------------------------------------------------------------ schematics
  const ELECTRICAL = KR.PIN_ELECTRICAL_FROM_KICAD;
  const LABEL_IO = KR.LABEL_IO_FROM_KICAD;
  function globalShapeLoss(shape) {
    if (shape === "tri_state") return "Tri-state global labels use bidirectional off-sheet connectors.";
    if (shape === "passive") return "Passive global labels keep an unspecified direction and use the native untyped connector outline.";
    if (shape && !Object.hasOwn(LABEL_IO, shape)) return "An unknown global-label shape uses an unspecified off-sheet connector.";
  }
  // A library symbol as one Waffle definition with gates: KiCad unit u becomes part u
  // (unit 0, shared by every unit, becomes part 0) and De Morgan body style 2 becomes
  // alt:true art (style 1 alt:false, style 0 shared). Coordinates go to Waffle's Y-down
  // part frame (library symbols are drawn Y up). Hidden power-input pins are listed in
  // `implicit`: each names a global net.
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
      const properties = new Set(["symbol", "extends", "property", "power", "pin_names", "pin_numbers", "in_bom", "on_board", "exclude_from_sim", "embedded_fonts"]);
      for (const node of lib) if (isL(node) && !properties.has(node[0])) audit.record("symbol-setting", "dropped", node, null, unsupported);
    }
    const map = KR.symPointFromKiCad;
    const shapes = [], pins = [], implicit = [];
    const namesHidden = flag(one(lib, "pin_names"), "hide"), numbersHidden = flag(one(lib, "pin_numbers"), "hide"), offset = num(val(one(lib, "pin_names"), "offset"), .508);
    const sections = all(lib, "symbol").map(s => { const m = /_(\d+)_(\d+)$/.exec(s[1] || ""); return {s, unit: m ? +m[1] : 0, style: m ? +m[2] : 0}; });
    const parts = Math.max(1, ...sections.map(x => x.unit)), alternate = sections.some(x => x.style === 2);
    if (parts > 64) throw Error("A symbol declares more than 64 units.");
    if (audit) for (const {s} of sections) audit.children(s, audit.address(s));
    for (const {s: u, unit, style} of sections) for (const k of u) {
      if (!isL(k)) continue;
      const shapeIndex = audit && shapes.length;
      const tag = {...(parts > 1 && unit > 0 ? {part: unit} : {}), ...(alternate && style > 0 ? {alt: style === 2} : {})};
      const head = k[0], width = strokeWidth(k), fill = fillOn(k);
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
        const a = num(at[3]) / 10;
        shapes.push({kind: "text", ...pointXY(map([num(at[1]), num(at[2])])), text: plain(k[1]), size: textSize(k), style: "body", ...(a ? {angle: r4(-a)} : {}), ...tag});
      } else if (head === "pin") {
        const at = one(k, "at"), len = num(val(k, "length"), 2.54), ang = num(at?.[3]) * Math.PI / 180;
        const c = [num(at?.[1]), num(at?.[2])], body = [c[0] + len * Math.cos(ang), c[1] + len * Math.sin(ang)];
        const number = String(val(k, "number") ?? ""), pinName = unescape(val(k, "name") ?? ""), isHidden = flag(k, "hide");
        const hideName = namesHidden || hidden(one(k, "name")), hideNumber = numbersHidden || hidden(one(k, "number"));
        const [hx, hy] = map(c), inner = map(body);
        // Pins drawn in both De Morgan styles are one electrical pin: keep the normal one.
        if (tag.alt === true && sections.some(x => x.style === 1)) {
          audit?.record("pin", "dropped", k, null, "The normal-body pin represents both body styles. The alternate pin record is omitted.");
          continue;
        }
        const pinTag = parts > 1 && unit > 0 ? {part: unit} : {};
        const {electrical, kicadElectrical} = KR.kicadPinElectricalToWaffle(k[1]);
        const kicadPinStyle = KR.kicadPinStyleToWaffle(k[2]);
        pins.push({
          x: hx, y: hy, number, name: pinName === "~" ? "" : pinName, hidden: isHidden, electrical,
          ...(kicadElectrical && KR.PIN_ELECTRICAL_TO_KICAD[electrical] !== kicadElectrical ? {kicadElectrical} : {}),
          ...(kicadPinStyle !== "line" ? {kicadPinStyle} : {}),
          ...(hideName ? {hideName} : {}), ...(hideNumber ? {hideNumber} : {}),
          ...pinTag
        });
        if (audit) {
          const reason = !Object.hasOwn(ELECTRICAL, k[1]) || ["power_in", "power_out", "free", "no_connect"].includes(k[1]) || k[2] !== "line" ?
            "KiCad pin type or pin-end artwork is simplified in the native symbol." : undefined;
          audit.record("pin", reason ? "approximated" : "kept", k, pins.at(-1), reason);
        }
        if (isHidden) { if (k[1] === "power_in" && pinName && pinName !== "~") implicit.push({index: pins.length - 1, name: pinName}); continue; }
        if (len > 0) shapes.push({kind: "path", style: "body", points: [[hx, hy], inner], closed: false, fill: false, width: 0, ...pinTag});
        const dx = Math.sign(r4(inner[0] - hx));
        if (!hideName && pinName && pinName !== "~" && dx) {
          const shown = KR.stripOverbar(pinName), size = textSize(one(k, "name")), w = shown.length * size * .6, gap = offset > 0 ? offset : .4;
          shapes.push({kind: "text", x: r4(dx > 0 ? inner[0] + gap : inner[0] - gap - w), y: r4(inner[1] + size * .35), text: shown, size, style: "body", kicadPinName: true, ...pinTag});
        }
      }
      if (audit && head !== "pin") {
        const shape = shapes[shapeIndex], kind = head === "text" ? "label" : ["polyline", "bezier", "rectangle", "circle", "arc"].includes(head) ? "graphic" : "unknown";
        const reason = !shape ? kind === "unknown" ? unsupported : malformed : curved(k) && !shape.arc && !shape.bezier ? tessellated : undefined;
        audit.record(kind, !shape ? "dropped" : reason ? "approximated" : "kept", k, shape, reason);
      }
    }
    const symbol = {shapes, pins};
    if (parts > 1) symbol.parts = parts;
    if (alternate) symbol.alternate = true;
    return {symbol, implicit, parts};
  }
  const pointXY = p => ({x: p[0], y: p[1]});
  function libProps(lib) {
    const out = F().dict();
    for (const p of all(lib, "property")) out[p[1]] = String(p[2] ?? "");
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

  function readSheet(name, text, sink) {
    const t = WaffleSexpr.parse(text);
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
    const libs = new Map();
    for (const s of all(one(t, "lib_symbols"), "symbol")) libs.set(String(s[1]), s);
    const instances = new Map(), instanceList = [];
    for (const p of all(one(t, "symbol_instances"), "path")) {
      const uuid = String(p[1]).split("/").filter(Boolean).pop(), v = {reference: String(val(p, "reference") ?? ""), unit: num(val(p, "unit"), 1)};
      if (!instances.has(uuid)) instances.set(uuid, v);
      instanceList.push({path: String(p[1]), ...v});
    }
    const sheetUuid = String(val(t, "uuid") || ""), symbols = new Map();
    let multiUnit = false;
    function readSheetItem(k, loss) {
      const head = k[0];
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
        const unit = Math.max(1, Math.round(num(val(k, "unit"), 1))), style = num(val(k, "convert") ?? val(k, "body_style"), 1);
        const uuid = String(val(k, "uuid") || val(k, "tstamp") || A.id());
        const fields = F().dict();
        for (const p of all(k, "property")) fields[p[1]] = p;
        const lp = libProps(lib);
        let ref = String(fields.Reference?.[2] ?? lp.Reference ?? "U?");
        const instance = instances.get(uuid) || firstInstance(k, sheetUuid);
        if (instance?.reference) ref = instance.reference;
        const value = String(fields.Value?.[2] ?? lp.Value ?? "");
        const frame = {x, y, angle, ...(mirrored ? {mirror: true} : {})};
        if (one(lib, "power") || ref.startsWith("#PWR")) {
          const geo = symbolGeometry(lib), first = geo.symbol.pins[0];
          const pin = first ? A.world([first.x, first.y], frame) : [x, y];
          if (/^PWR_FLAG$/i.test(value) || ref.startsWith("#FLG")) { loss?.("power", "PWR_FLAG electrical markers are omitted."); notes.add("PWR_FLAG markers omitted"); return; }
          usedPower?.add(lib);
          loss?.("power", "The source symbol is drawn with a native power-port style.");
          const pstyle = powerStyle(libId, value), base = pstyle === "bar" ? 1 : 3;
          // Rotate the symbol's direction, then mirror it (x: up and down swap, y: left and right).
          const turned = ((base + Math.round(ka / 90)) % 4 + 4) % 4;
          doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "power", x: P(pin)[0], y: P(pin)[1], text: unescape(value), style: pstyle,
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
            symbol: geo.symbol, footprintName: nameOf(footprint), parameters: lp.Datasheet && lp.Datasheet !== "~" ? {DATASHEET: lp.Datasheet} : {}, sourceName: name}, key);
          symbols.set(key, entry = {def, implicit: geo.implicit, parts: geo.parts});
          if (observeLib) { seenLibs.add(lib); audit.record("symbol-definition", "kept", lib, def); }
        }
        const def = entry.def, parameters = {};
        for (const key of Object.keys(fields)) if (!["Reference", "Value", "Footprint"].includes(key) && fields[key][2]) F().put(parameters, key === "Datasheet" ? "DATASHEET" : key, String(fields[key][2]));
        const item = {id: A.id(), kind: "part", def: def.id, ref, value, link: linkOf(uuid), pinNets: {}, x, y, angle};
        Object.assign(item, sourceIdentity(k));
        // Every sheet path this symbol is placed under (a sheet used several times); link() maps them to channels.
        const paths = all(one(k, "instances"), "project").flatMap(project => all(project, "path").map(p => ({
          project: String(project[1]), path: String(p[1]), reference: String(val(p, "reference") ?? ""), unit: num(val(p, "unit"), 1)
        })));
        if (paths.length > 1) item.kicadPaths = paths;
        if (mirrored) item.mirror = true;
        if (entry.parts > 1) { item.unit = Math.min(unit, entry.parts); multiUnit = true; }
        if (style === 2 && def.symbol.alternate) item.alt = true;
        const local = p => { const q = A.rotate([p[0] - x, p[1] - y], -angle); return (mirrored ? [-q[0], q[1]] : q).map(r4); };
        if (fields.Reference) { const p = xy(fields.Reference, "at"); if (p) item.refAt = local(p); if (hidden(fields.Reference)) item.showRef = false; }
        if (fields.Value) { const p = xy(fields.Value, "at"); if (p) item.valueAt = local(p); item.showValue = !hidden(fields.Value); }
        if (Object.keys(parameters).length) item.parameters = parameters;
        if (flag(k, "dnp")) item.dnp = true;
        doc.items.push(item);
        // KiCad joins a hidden power-input pin to the global net of its name. A
        // zero-length named wire on the pin makes that connection explicit.
        for (const {index, name: net} of entry.implicit) {
          const pin = def.symbol.pins[index];
          if (pin.part > 0 && pin.part !== (item.unit || 1)) continue;
          const at = A.world([pin.x, pin.y], item).map(r4);
          doc.items.push({id: A.id(), kind: "wire", points: [at, at.slice()], net, implicitNet: true});
          notes.add("Hidden power pins joined their implicit global nets through zero-length named wires");
        }
      } else if (head === "wire" || head === "bus") {
        const p = pts(k).map(P);
        if (p.length >= 2) doc.items.push({id: A.id(), ...sourceIdentity(k), kind: head, points: p});
      } else if (head === "junction") { const p = xy(k, "at"); doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "junction", x: p[0], y: p[1]}); }
      else if (head === "no_connect") { const p = xy(k, "at"); doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "noerc", x: p[0], y: p[1]}); }
      else if (head === "bus_entry") {
        const p = xy(k, "at"), s = xy(k, "size") || [2.54, 2.54], size = Math.hypot(s[0], s[1]) / Math.SQRT2;
        if (size > 0) doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "busentry", x: p[0], y: p[1], size: r4(size), angle: r4(Math.atan2(s[1], s[0]) * 180 / Math.PI + 45)});
      } else if (head === "label" || head === "global_label" || head === "hierarchical_label") {
        const at = one(k, "at"), x = num(at?.[1]), y = num(at?.[2]), angle = r4(norm(-num(at?.[3]))), textV = unescape(k[1]);
        if (!textV) return;
        if (head === "label") doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "netlabel", x, y, text: textV, angle});
        else {
          const shape = val(k, "shape"), io = Object.hasOwn(LABEL_IO, shape) ? LABEL_IO[shape] : "unspecified";
          if (head === "global_label") {
            doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "offsheet", x, y, text: textV, angle, ...(io === "unspecified" ? {} : {io})});
            const loss = globalShapeLoss(shape);
            if (loss) notes.add(loss);
          } else doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "port", x, y, text: textV, io, angle});
        }
      } else if (head === "text") {
        const at = one(k, "at");
        if (!at || !k[1]) return;
        doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "label", x: num(at[1]), y: num(at[2]), text: plain(k[1]), angle: -num(at[3]) || 0, size: textSize(k)});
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
        if (p?.length >= 2) doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "graphic", points: p.map(P), ...exact, width: strokeWidth(k)});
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
        doc.items.push({id: A.id(), ...sourceIdentity(k), kind: "sheetsymbol", x: at[0], y: at[1], w: size[0], h: size[1], name: sheetName, sheet: "", ...(file ? {file} : {}), entries, kicadUuid: String(val(k, "uuid") || "")});
      } else if (head === "image") {
        const data=one(k,"data"),center=xy(k,"at"),scale=num(val(k,"scale"),1);
        const encoded=data?.slice(1).join("")||"";
        if(!center || !(scale>0) || !encoded || encoded.length>7999900 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)){
          notes.add("Unsupported embedded image data or dimensions.");return;
        }
        const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0)),meta=WaffleSexpr.pngInfo(bytes);
        if(!meta){notes.add("Unsupported embedded image encoding.");return;}
        const w=meta.width*25.4/meta.ppi*scale,h=meta.height*25.4/meta.ppi*scale;
        doc.items.push({id:A.id(),kind:"image",x:r4(center[0]-w/2),y:r4(center[1]-h/2),w:r4(w),h:r4(h),
          src:"data:image/png;base64,"+encoded,extent:[meta.width,meta.height],name:"KiCad image.png"});
      }
      else if (DIRECTIVE_HEADS.has(head)) directives.push(k);
      else if (head === "rule_area" || head === "table") notes.add("Rule areas and tables omitted");
    }
    const directives = [];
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
    if (multiUnit) notes.add("Multi-unit symbols import as one gated part; each placed unit is a gate (U1A, U1B)");
    // KiCad nets: local labels belong to their sheet, hierarchical labels meet sheet pins, global
    // labels and power symbols are global, i.e. Waffle's "hierarchical" net identifier scope
    // (import-link.js applies the hint to a new project). Bus groups ("UART{TX RX}") and vectors
    // expand to their members (sch-objects.js), and differently named buses drawn as one bus
    // alias their members (hierarchy.js), as in KiCad.
    doc.netScope = "hierarchical";
    const aliases = all(t, "bus_alias").map(a => [unescape(a[1]), (one(a, "members") || []).slice(1).map(unescape)]);
    if (aliases.length) notes.add("Bus aliases (" + aliases.length + ") " + (aliasReady() ? "are written out as their members in the bus names that use them" : "are not expanded: buses that use one connect only through their member labels"));
    doc.notes = notes.list();
    const result = {documents: [doc], library: defs.list, notes: doc.notes.slice()};
    if (instances.size) result.kicadInstances = instances;
    if (instanceList.length) result.kicadInstanceList = instanceList;
    if (aliases.length) result.kicadBusAliases = aliases;
    doc.kicadUuid = sheetUuid;
    return result;
  }
  // Net class directive labels (netclass_flag, directive_label) attach at their connection point to a
  // wire or a label. Their Netclass field becomes the netClass directive field (an exact net tag,
  // signals.js §7) on the wire or label there.
  function netClassDirectives(doc, list, defs, notes, audit) {
    const onWire = (p, i) => i.points.some((q, n) => n > 0 && A.nearSegment(p, i.points[n - 1], q) < .0001);
    const label = i => ["netlabel", "offsheet", "port"].includes(i.kind) && !globalThis.WaffleSchObjects?.isBus?.(i.text);
    for (const k of list) {
      const at = xy(k, "at"), p = at && P(at), fields = all(k, "property").map(f => [String(f[1] ?? ""), String(f[2] ?? "")]);
      const classes = fields.filter(([n, v]) => /^net ?class$/i.test(n) && v.trim()).flatMap(([, v]) => v.split(",").map(x => x.trim()).filter(Boolean));
      const other = fields.filter(([n, v]) => !/^net ?class$/i.test(n) && v.trim()).map(([n]) => n);
      const target = p && (doc.items.find(i => i.kind === "wire" && onWire(p, i)) || doc.items.find(i => label(i) && A.same([i.x, i.y], p)));
      let pin = "";
      if (p && !target) for (const i of doc.items) if (i.kind === "part" && !pin) pin = A.pins(i, defs.get(i.def), "schematic").filter(q => A.same(q.at, p)).map(q => (i.ref || "") + "-" + q.number)[0] || "";
      let reason = !classes.length ? "The directive label has no Netclass field." : !target ? (pin ? "The directive label touches pin " + pin + " only. Waffle keeps directives on a wire or label." : "No wire or label is under the directive label.") : "";
      if (!reason) {
        const have = String(target.netClass || "").split(",").map(x => x.trim()).filter(Boolean);
        target.netClass = [...new Set([...have, ...classes])].join(",");
        if (other.length) reason = "Fields " + other.slice(0, 4).join(", ") + " are not translated.";
      } else notes.add("Net class directive labels omitted: " + reason);
      audit?.record("directive", !target || !classes.length ? "dropped" : reason ? "approximated" : "kept", k, target && classes.length ? target : null, reason || undefined);
    }
  }
  function firstInstance(k, sheetUuid) {
    const paths = all(one(k, "instances"), "project").flatMap(p => all(p, "path"));
    if (!paths.length) return null;
    const own = paths.find(p => String(p[1]) === "/" + sheetUuid) || paths[0];
    return {reference: String(val(own, "reference") ?? ""), unit: num(val(own, "unit"), 1)};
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
    const variable = /\\?\$\{([^{}$]+)\}/g, unknown = new Set(), shapes = new Set();
    const has = text => typeof text === "string" && text.includes("${"), drawn = def => [def?.footprint, def?.symbol].flatMap(art => art?.shapes || []);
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
      for (const s of drawn(defs.get(i.def))) if (has(s.text) && !shapes.has(s)) {
        shapes.add(s);
        s.text = fill(s.text, i, {live: true});
      }
    }
    if (unknown.size) doc.notes.push("Text variables without a value stay as written: " + [...unknown].slice(0, 20).join(", ") + (unknown.size > 20 ? " and " + (unknown.size - 20) + " more" : "") + ".");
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
        priority: Number.isFinite(c.priority) ? c.priority : 0};
      for (const n of Array.isArray(c.nets) ? c.nets : []) project.assignments.push([String(n), c.name]);
    }
    if (ns.netclass_assignments && typeof ns.netclass_assignments === "object")
      for (const [n, c] of Object.entries(ns.netclass_assignments)) for (const name of [c].flat()) project.assignments.push([n, name]);
    for (const p of Array.isArray(ns.netclass_patterns) ? ns.netclass_patterns : [])
      if (p && typeof p.pattern === "string" && typeof p.netclass === "string") project.patterns.push(p);
    if (sink) projectReports.set(project, {audit: observations(sink, name), json: j, classes: new Set(), assignments: new Set(), patterns: new Set(), variables: new Set()});
    const notes = [];
    if (classes.length) notes.push(classes.length + " net class(es) read from the project settings");
    return {documents: [], library: [], notes, kicadProject: project};
  }
  // KiCad reads a net class pattern as a wildcard and as a regular expression over the whole name, with braces as
  // themselves. A plain name has no expression; one that could take unbounded time to match has `skipped`.
  function netPattern(text) {
    if (!/[\\^$.|?*+()[\]]/.test(text)) return {plain: true};
    const repeats = (text.match(/[*+]/g) || []).length;
    let expression;
    try { expression = new RegExp("^" + text.replace(/[{}]/g, "\\$&") + "$"); } catch { return {}; } // silent: probe. What is no expression is still a wildcard.
    return repeats > 2 || /\)[*+]|\(\?|\\[1-9k]/.test(text) ? {skipped: true} : {expression, repeats};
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
        const {plain, skipped, expression, repeats} = netPattern(p.pattern);
        let used = plain && join(p.pattern, p.netclass);
        if (!plain) for (const name of byName.keys()) {
          if (expression) cost.steps += (name.length + 1) ** repeats;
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
    const ruleFields=["clearance","track_width","via_diameter","via_drill"], knownFields=new Set(["name","nets",...ruleFields]);
    sourceClasses.forEach((c, i) => {
      const ref = "net_settings/classes/" + i;
      const hasRule=c&&ruleFields.some(k=>validRule(c[k]));
      const used=c&&last.get(c.name)===i&&classes.has(c.name)&&(hasRule||c.name!=="Default");
      const dropped=used&&Object.keys(c).filter(k=>!knownFields.has(k)||ruleFields.includes(k)&&!validRule(c[k]));
      const reason=!used?"No supported value from this class was used by the selected board." :
        dropped.length?"Net class settings omitted: "+dropped.join(", ")+".":undefined;
      audit.record("netclass", !used ? "dropped" : reason ? "approximated" : "kept", ref, null, reason);
      for (const [n, net] of (Array.isArray(c?.nets) ? c.nets : []).entries()) {
        const kept = used && assignments.has(net);
        audit.record("netclass-assignment", kept ? "kept" : "dropped", ref + "/nets/" + n, null, kept ? undefined : "No selected board net uses this assignment.");
      }
    });
    for (const net of Object.keys(object(settings.netclass_assignments))) {
      const used = assignments.has(net);
      audit.record("netclass-assignment", used ? "kept" : "dropped", "net_settings/netclass_assignments/" + net, null, used ? undefined : "No selected board net uses this assignment.");
    }
    if (Array.isArray(settings.netclass_patterns)) settings.netclass_patterns.forEach((p, i) => {
      const used = patterns.has(p);
      audit.record("netclass-pattern", used ? "approximated" : "dropped", "net_settings/netclass_patterns/" + i, null, used ?
        "The expression is applied to matching board nets at import time." : project.classes[p?.netclass] ? "The pattern matches no selected board net." : "The project has no such net class.");
    });
    for (const key of Object.keys(settings)) if (!["classes", "netclass_assignments", "netclass_patterns", "meta"].includes(key))
      audit.record("project-setting", "dropped", "net_settings/" + key, null, unsupported);
    for (const name of Object.keys(object(json?.text_variables)))
      audit.record("text-variable", variables.has(name) ? "kept" : "dropped", "text_variables/" + name, null, variables.has(name) ? undefined : "No selected sheet or board of this project uses this text variable.");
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
        audit.record("board-rule", !kept ? "dropped" : extra ? "approximated" : "kept", "board/design_settings/rules/" + rule, null, !kept ? "This KiCad project constraint has no imported native rule." :
          extra ? "KiCad leaves " + extra + " out of this check; Waffle includes them." : undefined);
      }
      else audit.record("board-setting", "dropped", "board/design_settings/" + key, null, unsupported);
    }
  }

  // KiCad applies later custom rules first. A condition translates when it is a list of terms joined
  // by &&, each about one side (A or B) and made of exact class, net and object-type tests; anything
  // else (geometry, wildcards, the Default class) is diagnosed at the constraint.
  // KiCad's Track type covers arc tracks. Its == ignores case (hasNetclass does not): spelled(kind, name)
  // gives the board's names for one. && beside || needs brackets here: KiCad's manual gives the two one
  // precedence, while KiCad 10 binds || first.
  const CONDITION_KINDS={via:'kind = "via"',track:'(kind = "track" or kind = "arc")',pad:'kind = "pad"',zone:'kind = "polygon"'};
  function conditionTerms(condition,spelled) {
    const tokens=condition.match(/'[^'\\]*'|\|\||&&|[!=]=|[!()]|[AB]\.\w+|\S/gi)||[];
    let at=0;
    const fail=()=>{throw Error("condition");}, take=t=>tokens[at]===t&&++at>0, need=t=>take(t)||fail();
    const text=()=>/^'.*'$/.test(tokens[at]??"")?tokens[at++].slice(1,-1):fail();
    function atom() {
      const field=/^([AB])\.(\w+)$/i.exec(tokens[at++]??"")||fail(), side=field[1].toUpperCase(), name=field[2].toLowerCase();
      let equal=true, value, exact=false;
      if(name==="hasnetclass"){need("(");value=text();need(")");exact=true;}
      else{equal=take("==")||!need("!=");value=text();}
      if(name==="type"){
        const kind=CONDITION_KINDS[value.toLowerCase()]??fail();
        return {side,query:(equal?"":"not ")+kind,via:equal&&kind===CONDITION_KINDS.via};
      }
      const kind=name==="netclass"||name==="hasnetclass"?"netclass":name==="netname"?"net":fail();
      // A wildcard, or a net name an object without a net would have to answer for, has no exact native test.
      if(!value||value!==value.trim()||value.length>(kind==="netclass"?128:512)||value==="__proto__"||
         kind==="netclass"&&/^default$/i.test(value)||/[*?]/.test(value)||!equal&&kind==="net")fail();
      const names=exact?[value]:spelled(kind,value)??fail();
      const tests=names.map(n=>globalThis.WaffleDesignQueryRecord.selector(kind,n).source.replace(/^object (where )?/,""));
      return {side,query:(equal?"":"not ")+(tests.length>1?"("+tests.join(" or ")+")":tests[0]),net:kind==="net",
        selector:equal&&names.length===1?{kind,value:names[0]}:null};
    }
    function unary() {
      if(take("(")){const inner=any();need(")");return inner;}
      if(!take("!"))return [atom()];
      // Before a comparison KiCad's ! negates the property alone, which is never the test it looks like.
      if(tokens[at]!=="("&&!/^[AB]\.hasNetclass$/i.test(tokens[at]??""))fail();
      const inner=joined(unary()," and ");
      return inner.net?fail():[{side:inner.side,query:"not ("+inner.query+")"}];
    }
    // Terms joined into one test. Both sides in one "or" or "not" cannot be split between two scopes.
    function joined(terms,word) {
      if(terms.length===1)return terms[0];
      if(terms.some(t=>t.side!==terms[0].side))fail();
      return {side:terms[0].side,net:terms.some(t=>t.net),query:"("+terms.map(t=>t.query).join(word)+")"};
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
    const side=name=>{
      const own=terms.filter(t=>t.side===name);
      if(!own.length)return {kind:"all"};
      if(own.length===1&&own[0].selector)return own[0].selector;
      const source="object where "+own.map(t=>t.query).join(" and ");
      return source.length<=Q.sourceLimit?Q.create(source):null;
    };
    const scope=side("A"),scope2=side("B"),rest=terms.filter(t=>!t.via);
    if(!scope||!scope2)return null;
    const single=scope2.kind==="all"&&(rest.length?rest.length===1&&rest[0].selector:{kind:"all"});
    return {scope,scope2,single:single||null,via:rest.length<terms.length};
  }
  function readCustomRules(name,text,sink) {
    const tree=WaffleSexpr.parse("(custom-rules\n"+text+"\n)",{comments:true});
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
  function applyCustomRules(board,source,project) {
    const {minimumDiameter,minimumWidth,holeClearance}=project?.limits??{}, objects=holeCells(holeClearance);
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
    const stored=storedNets.get(board), netName=n=>stored?.get(n)??n;
    for(const [kind,names] of board?[["netclass",Object.keys(project?.classes??{})],["net",boardNets(board)]]:[])
      for(const n of names){const key=(kind==="net"?netName(n):n).toLowerCase(), all=spellings[kind].get(key);if(all)all.push(n);else spellings[kind].set(key,[n]);}
    // A rule names a net as KiCad stores it. One the board lacks keeps its name, unless that is what Waffle calls another net.
    const spelled=(kind,name)=>spellings[kind].get(name.toLowerCase())??(kind==="netclass"?[name]:netName(name)===name?[unescape(name)]:null);
    function add(type,scope,fields,name){
      const same=known(type,scope,fields);
      if(same){
        // The repeated class rule takes the custom rule's place in the order, above the custom rules before it.
        if((type==="clearance"||type==="width")&&!raised.has(same.id)){raised.add(same.id);list.push({...same,priority:priority++});}
        return;
      }
      push(type,scope,fields,name);
    }
    function push(type,scope,fields,name){
      const id="KiCadConstraint-"+priority;
      list.push(makeRule(id,ruleName(name||"KiCad custom constraint "+priority),type,priority++,scope,fields));
    }
    // A width constraint without a preferred width keeps the one each class routes with.
    function addWidth(scope,{min,opt,max}){
      const floor=min??minimumWidth??0, fit=v=>v==null?null:Math.min(Math.max(v,floor),max??Infinity);
      const limits=preferred=>({min:floor,preferred:fit(preferred),max:max??null});
      const widths=set.list.filter(r=>r.type==="width");
      if(opt>0)add("width",scope,limits(opt));
      else if(scope.kind==="all"){
        // Each width rule moves here, once: a later custom rule already answers for one that moved.
        for(const r of widths)if(!raised.has(r.id)){raised.add(r.id);push("width",r.scope,limits(r.preferred));}
      }
      else{
        const net=scope.kind==="net"&&scope.value, answers=s=>s?.kind==="all"||s?.kind===scope.kind&&s.value===scope.value||
          net&&s?.kind==="netclass"&&set.netClasses?.[s.value]?.includes(net);
        const own=widths.find(r=>answers(Q.toSelector(r.scope)));
        add("width",scope,limits(own?.preferred));
      }
    }
    for(const entry of [...source?.entries||[]].reverse()){
      const audit=source.audit, sides=customScope(val(entry,"condition"),spelled), layer=one(entry,"layer"), severity=val(entry,"severity");
      const unsupportedScope=layer?"layer":severity&&severity!=="error"?"severity":!sides||all(entry,"condition").length>1?"condition":null;
      audit?.children(entry,audit.address(entry));
      for(const c of all(entry,"constraint")){
        let reason, approximation;
        const kind=c[1], isDiameter=kind==="via_diameter", isHole=kind==="hole_size", isGap=kind==="clearance", isWidth=kind==="track_width";
        if(!board)reason="No uniquely matching selected .kicad_pcb board.";
        else if(!isDiameter&&!isHole&&!isGap&&!isWidth)reason="Unsupported custom constraint: "+kind+".";
        else if(unsupportedScope||!isGap&&(!sides.single||isWidth&&sides.via))reason="Unsupported custom rule "+(unsupportedScope??"condition")+".";
        else if(list.length+set.list.length>=4998)reason="The native rule book limit was reached.";
        else{
          const lengths=F().dict();
          for(const f of c.slice(2)){
            const length=isL(f)&&f.length===2?R.units.parse(f[1]):NaN;
            if(!Number.isFinite(length)||length<0||length>1000||f[0]==="opt"&&length===0||!["min","opt","max"].includes(f[0])||Object.hasOwn(lengths,f[0])){
              reason="Unsupported or invalid "+kind+" range.";break;
            }
            if(length>0&&!/[a-z"]\s*$/i.test(f[1])){reason="KiCad does not apply a "+kind+" without a unit.";break;}
            lengths[f[0]]=length;
          }
          const {min,opt,max}=lengths;
          const floor=min??(isWidth?minimumWidth??0:isDiameter&&max!=null&&minimumDiameter>0?minimumDiameter:undefined);
          if(Object.keys(lengths).length===0||isGap&&min==null||max!=null&&floor!=null&&floor>max)reason="Invalid or conflicting "+kind+" bounds.";
          if(!reason){
            const scope=sides.single;
            if(isGap)add("clearance",sides.scope,{scope2:sides.scope2,gap:min,objects},String(entry[1]??"").trim().slice(0,120).trim());
            else if(isWidth)addWidth(scope,lengths);
            else if(isDiameter){
              if(floor!=null||max!=null)add("viaStyle",scope,{diameterMin:floor,diameterMax:max});
              if(opt>0)add("viaStyle",scope,{diameterPreferred:opt});
            }else{
              const holes=sides.via?Q.create(Q.fromSelector(scope).source.replace(/^object/,"via")):scope;
              if(min!=null||max!=null)add("holeSize",holes,{min:min??0,max:max??null});
              if(opt>0)add("viaStyle",scope,{holePreferred:opt});
              if(!sides.via&&max!=null)approximation="Native hole maximums use the minor diameter for slots.";
            }
          }
        }
        audit?.record("custom constraint",reason?"dropped":approximation?"approximated":"kept",c,null,reason??approximation);
        // A clearance left out can be an isolation distance: name it, not only its kind.
        if(reason)notes.add(isGap&&board?"Clearance rule "+JSON.stringify(String(entry[1]??""))+" ("+c.slice(2).filter(isL).map(f=>f.join(" ")).join(", ")+") was not imported: "+reason:reason);
      }
    }
    if(!board)return;
    board.notes.push(...notes.list());
    if(!list.length)return;
    const existing=set.list.filter(rule=>!raised.has(rule.id));
    for(const rule of existing)rule.priority+=priority;
    board.rules=restoreRuleOrigins(R.normalize({...set,list:[...list,...existing]}),[...list,...existing,...board.rules.list]);
  }

  // ------------------------------------------------------------ entry points
  function read(name, bytes, io) {
    const text = io.utf8(bytes), e = name.toLowerCase();
    if (e.endsWith(".kicad_pro")) return readProject(name, text, io.fidelity);
    if (e.endsWith(".kicad_dru")) return readCustomRules(name,text,io.fidelity);
    if (e.endsWith(".kicad_pcb") || /^\s*\(kicad_pcb/.test(text)) return readBoard(name, text, io.fidelity);
    return readSheet(name, text, io.fidelity);
  }
  function sheetGraph(docs) {
    const sch = docs.filter(d => d.kind === "schematic"), base = n => String(n || "").split(/[\\/]/).pop().toUpperCase();
    const byId = new Map(sch.map(d => [d.id, d])), byFile = new Map(), bySheet = new Map(), uses = new Map(), parents = new Map();
    for (const d of sch) {
      const name = base(d.sourceName);
      byFile.set(name, byFile.has(name) ? null : d);
    }
    for (const d of sch) for (const s of d.items) if (s.kind === "sheetsymbol") {
      const child = s.file && byFile.get(base(s.file));
      if (!s.sheet && child && child !== d) s.sheet = child.id;
      if (s.kicadUuid) bySheet.set(s.kicadUuid, bySheet.has(s.kicadUuid) ? null : {sym: s, doc: d});
      if (s.sheet) { uses.set(s.sheet, (uses.get(s.sheet) || 0) + 1); parents.set(s.sheet, d); }
    }
    return {sch, byId, bySheet, uses, parents};
  }

  // A child file can retain references for itself, other projects and old sheet placements.
  // In a single-placement hierarchy, only the complete root/sheet-symbol UUID path names
  // the selected instance. Repeated children keep their per-channel references below.
  function projectReferences(tree, projectName) {
    let roots = tree.sch.filter(d => d.kicadUuid && !tree.uses.has(d.id));
    if (roots.length > 1 && projectName) roots = roots.filter(d => F().stem(d.sourceName) === projectName);
    if (roots.length !== 1) return;
    const root = roots[0], queue = [root], paths = new Map([[root.id, "/" + root.kicadUuid]]);
    for (let n = 0; n < queue.length; n++) {
      const doc = queue[n], path = paths.get(doc.id);
      for (const item of doc.items) {
        if (item.kind === "part" && item.kicadPaths) {
          const matches = item.kicadPaths.filter(p => p.path === path && (!projectName || p.project === projectName));
          const first = matches[0];
          if (first?.reference && matches.every(p => p.reference === first.reference && p.unit === first.unit)) item.ref = first.reference;
        } else if (item.kind === "sheetsymbol" && tree.bySheet.get(item.kicadUuid)?.sym === item && tree.uses.get(item.sheet) === 1 && !paths.has(item.sheet)) {
          const child = tree.byId.get(item.sheet);
          if (child) { paths.set(child.id, path + "/" + item.kicadUuid); queue.push(child); }
        }
      }
    }
  }
  // Sheets used more than once (review finding 4). Every sheet symbol links to the one child
  // document, so Waffle's hierarchy instantiates it once per symbol: a multichannel design
  // (multichannel.js). Board footprints placed under a channel link to that channel's
  // instance (link@instanceId, sourceLink, channel), and each schematic part records the
  // reference KiCad gave it in every channel (instanceRefs, keyed by sheet-symbol id).
  function channels(docs, results, tree) {
    const {sch, bySheet, uses} = tree, roots = new Set(sch.filter(d => !uses.has(d.id)).map(d => d.kicadUuid).filter(Boolean));
    if (![...uses.values()].some(n => n > 1)) return;
    // A KiCad sheet path (sheet uuids below the root) -> {id, scope} of Waffle's instance.
    function instance(uuids) {
      let id = null, scope = "";
      for (const u of uuids) {
        const e = bySheet.get(u);
        if (!e) return null;
        id = (id ?? e.doc.id) + "/" + e.sym.id;
        if ((uses.get(e.sym.sheet) || 0) > 1) scope = id;
      }
      return id && scope ? {id, scope, sym: bySheet.get(uuids.at(-1)).sym} : null;
    }
    const sheetPath = path => { const segs = String(path).split("/").filter(Boolean); return roots.has(segs[0]) ? segs.slice(1) : segs; };
    const v6 = results.flatMap(r => r.kicadInstanceList || []);
    let channelParts = 0;
    for (const d of sch) {
      if (!((uses.get(d.id) || 0) > 1)) continue;
      for (const part of d.items.filter(i => i.kind === "part")) {
        const uuid = String(part.link).replace(/^kicad-/, ""), refs = {};
        const paths = part.kicadPaths || v6.filter(v => String(v.path).split("/").pop() === uuid).map(v => ({...v, path: String(v.path).split("/").slice(0, -1).join("/")}));
        for (const p of paths) { const inst = instance(sheetPath(p.path)); if (inst && p.reference) F().put(refs, inst.sym.id, p.reference); }
        if (Object.keys(refs).length) { part.instanceRefs = refs; channelParts++; }
      }
    }
    let linked = 0;
    for (const board of docs.filter(d => d.kind === "pcb")) for (const part of board.items.filter(i => i.kind === "part" && i.kicadPath)) {
      const inst = instance(String(part.kicadPath).split("/").filter(Boolean).slice(0, -1));
      if (!inst) continue;
      part.sourceLink = part.link; part.link = part.link + "@" + inst.id; part.channel = inst.scope; linked++;
    }
    const files = sch.filter(d => (uses.get(d.id) || 0) > 1).map(d => d.sourceName + " (" + uses.get(d.id) + " times)");
    const note = "Sheets used more than once import as channels (multichannel): " + files.join(", ") + ". " + channelParts + " part(s) keep KiCad's per-channel references in instanceRefs; " +
      linked + " footprint(s) link to their channel. Waffle names channel parts with the project's channel naming.";
    for (const d of docs) d.notes.push(note);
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
      if(result.kicadRules){
        const sources=customByName.get(key)??[];
        sources.push(result);
        customByName.set(key,sources);
      }
    }
    // KiCad 6 keeps every sheet's references in the root sheet's symbol_instances.
    const refs = new Map();
    for (const r of results) for (const [uuid, v] of r.kicadInstances || []) refs.set(uuid, v);
    const schParts = docs.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part"));
    for (const p of schParts) {
      const v = refs.get(String(p.link).replace(/^kicad-/, ""));
      if (v?.reference && (/\?/.test(p.ref) || !p.ref)) p.ref = v.reference;
    }
    const tree = sheetGraph(docs), projects = results.flatMap(r => r.kicadProject || []);
    // KiCad reads the project file that has the root sheet's name.
    function projectOf(sheet) {
      const above = new Set();
      while (sheet && !above.has(sheet)) { above.add(sheet); sheet = tree.parents.get(sheet.id) || sheet; }
      return projects.find(p => p.name === F().stem(sheet.sourceName)) || (projects.length === 1 ? project : null);
    }
    projectReferences(tree, project?.name);
    const defs = new Map(results.flatMap(r => r.library || []).map(def => [def.id, def]));
    const byName = parts => new Map(parts.map(part => [part.ref, part])), sheetParts = byName(schParts);
    for (const sheet of tree.sch) textVariables(sheet, sheetParts, defs, projectOf(sheet));
    expandAliases(docs, results);
    for (const doc of tree.sch) {
      const links = sheetLinks.get(doc);
      if (!links) continue;
      for (const {item, audit, ref} of links) audit.record("sheet-link", item.sheet ? "kept" : "dropped", ref, null,
        item.sheet ? undefined : "The selected files contain no unique child sheet matching the source reference.");
      sheetLinks.delete(doc);
    }
    for (const doc of tree.sch) {
      const missing = [...new Set(doc.items.filter(i => i.kind === "sheetsymbol" && i.file && !i.sheet).map(i => i.file))];
      if (missing.length) doc.notes.push("Sheets opened without their file: " + missing.slice(0, 20).join(", ") + (missing.length > 20 ? " and " + (missing.length - 20) + " more" : "") + ". Select it with the project to read what it holds.");
    }
    // Units of one multi-unit symbol share the link of their footprint.
    const boardLinks = new Set(docs.filter(d => d.kind === "pcb").flatMap(d => d.items.filter(i => i.kind === "part").map(i => i.link)));
    const byRef = new Map();
    for (const p of schParts) { if (!byRef.has(p.ref)) byRef.set(p.ref, []); byRef.get(p.ref).push(p); }
    for (const [ref, group] of byRef) {
      if (group.length < 2 || /\?/.test(ref) || ref.startsWith("#")) continue;
      if (group.some(p => !p.unit) || new Set(group.map(p => p.unit)).size !== group.length) continue;
      const shared = group.find(p => boardLinks.has(p.link))?.link || group[0].link;
      for (const p of group) p.link = shared;
    }
    const pours = globalThis.WafflePCBPours;
    const verifiedFills = [];
    // The board parser signs the source fill before the selected rule files are linked.
    function checkFillBeforeRules(board) {
      if (!pours || !board.sourcePourSignature || board.pcbDrawing?.sourceFill !== true) return;
      if (board.sourcePourSignature === pours.signature(board, defs)) verifiedFills.push(board);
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
    const named = project ? boards.filter(board => F().stem(board.sourceName) === project.name) : [];
    const key = stamp(results.findIndex(r => r.kicadProject === project)), beside = named.filter(board => boardsByName.get(key) === board);
    const projectBoards = beside.length ? beside : named;
    for (const board of boards) {
      checkFillBeforeRules(board);
      if (!projectBoards.includes(board)) {
        if (!ownClasses.has(board)) board.notes.push("Net classes and board limits were not read: KiCad keeps them in " + F().stem(board.sourceName) + ".kicad_pro, which was not selected" +
          (project ? ". " + project.name + ".kicad_pro is another board's." : "."));
      } else {
        const members = classMembers(board, project, evidence);
        board.notes.push(...setClassRules(board, project.classes, members, evidence, project.limits));
        classRecords(board, members);
        board.notes.push("Net classes became design rules: defaults from the Default class and " + Object.keys(members).length + " net class(es).");
        // KiCad fills zones the board's copper-to-edge clearance away from Edge.Cuts; Waffle's pour
        // reads that gap from the polygon (boardClearance), as for Altium's Board Outline Clearance.
        const {edgeClearance} = project.limits;
        if (edgeClearance > 0) for (const zone of board.items) if (zone.kind === "polygon" && !(zone.boardClearance > 0)) zone.boardClearance = edgeClearance;
      }
      const own = projectBoards.includes(board) ? project : null;
      textVariables(board, byName(board.items.filter(i => i.kind === "part")), defs, own);
      boardLimits(board, own);
      if (customFor.has(board)) applyCustomRules(board, customFor.get(board), own);
    }
    for (const board of verifiedFills) board.sourcePourSignature = pours.signature(board, defs);
    for (const r of results) if (r.kicadProject) finishProjectReport(r.kicadProject, r.kicadProject === project && projectBoards.length > 0 && projectBoards, defs);
    channels(docs, results, tree);
    for (const r of results) { delete r.kicadInstances; delete r.kicadInstanceList; }
    // What linking had to say belongs to the file it said it about.
    for (const r of results) for (const d of r.documents || []) if (docs.includes(d)) r.notes = [...new Set([...r.notes, ...d.notes])];
    // A footprint keeps its KiCad sheet path (provenance), so a save without the schematic still links it to its symbol.
    for (const d of docs) { delete d.kicadUuid; for (const i of d.items) { delete i.kicadPaths; if (d.kind !== "pcb") delete i.kicadPath; delete i.kicadUuid; } }
  }
  return {read, link, readBoard, readSheet, readProject, sourceClassDefaults:doc=>F().sourceClassDefaults(doc), symbolGeometry, libProps, plain, observations, pendingObservations};
})();
