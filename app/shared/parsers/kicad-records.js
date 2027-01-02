"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../geometry-graphics/geometry.js");
// The KiCad codec the importers (import-kicad.js, library-import-kicad.js) and the writers (kicad-export.js,
// kicad-footprint.js, kicad-schematic.js, kicad-library-export.js) share: records, string escapes, angles,
// layer names, parametric pads, pin types and styles, and the UUIDs of written objects.
if (!globalThis.WaffleUUID && typeof require === "function") require("../encoding-crypto/uuid-v7.js");
globalThis.WaffleKiCadRecords = (() => {
  const KICAD_MAX = 2147.483647; // 32-bit nanometre coordinate limit
  const enc = new TextEncoder();
  const isL = Array.isArray;
  const dict = obj => Object.freeze(Object.assign(Object.create(null), obj));

  // ---------------------------------------------------------------- numbers & S-expr formatting
  const r4 = v => !Number.isFinite(v) ? 0 : Math.abs(v) >= 1e12 ? Math.round(v) + 0 : Math.round(v * 1e4) / 1e4 + 0;
  function n(x) {
    if (!Number.isFinite(x) || Math.abs(x) > KICAD_MAX)
      throw Error("A coordinate or dimension exceeds KiCad's ±2147.483647 mm range.");
    return String(+x.toFixed(6));
  }
  // A line feed, carriage return and tab are written escaped, as KiCad's reader and sexpr.js read them
  // back; the other control characters become spaces.
  const q = s => '"' + String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\u0000-\u001f]/g, c => c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : " ") + '"';
  const point = p => n(p[0]) + " " + n(p[1]);
  const point4 = p => r4(p[0]) + " " + r4(p[1]);
  const pts = (points, opts) => "(pts " + points.map(p => "(xy " + (opts?.precision === 4 ? point4(p) : point(p)) + ")").join(" ") + ")";

  // ---------------------------------------------------------------- angles & coordinates
  const n360 = a => ((a % 360) + 360) % 360 + 0;
  // The turn added and taken off again costs the last digits of a decimal angle: 12 places give back the one in the file.
  const normAngle = a => { const v = n360(a); return +(v > 180 ? v - 360 : v).toFixed(12) + 0; };
  // KiCad angles turn counter-clockwise on screen; Waffle's turn clockwise.
  const waffleAngleToKiCadStr = a => WaffleGeometry.ccwAngle(a);
  // KiCad library symbols are Y-up; Waffle symbols are Y-down.
  const symPointFromKiCad = p => [r4(p[0]), r4(-p[1])];
  const symPointToKiCad = p => [r4(p[0]), r4(-p[1])];

  // A position and its angle. exact: the angle's text as a string. {precision: 4}: a schematic's or a library
  // symbol's, whose angle is always written and is already KiCad's.
  function at(p, a = 0, exact) {
    if (exact && typeof exact === "object") return "(at " + point4(p) + " " + (typeof a === "string" ? a : r4(a)) + ")";
    return "(at " + point(p) + (a || (exact && exact !== "0") ? " " + (exact ?? waffleAngleToKiCadStr(a)) : "") + ")";
  }
  function stroke(width = 0, type = "default", opts) {
    const w = opts?.precision === 4 ? r4(width ?? 0) : n(width ?? 0);
    return "(stroke (width " + w + ") (type " + type + "))";
  }
  const fill = type => "(fill (type " + type + "))";
  function effects({size = 1.27, fontWidth, thickness, face, bold, italic, lineSpacing, justify, hide, precision}) {
    const fmt = precision === 4 ? r4 : n;
    return "(effects (font" + (face ? " (face " + q(face) + ")" : "") + " (size " + fmt(size) + " " + fmt(fontWidth ?? size) + ")" +
      (thickness > 0 ? " (thickness " + fmt(thickness) + ")" : "") + (bold ? " bold" : "") + (italic ? " italic" : "") +
      (lineSpacing > 0 ? " (line_spacing " + fmt(lineSpacing) + ")" : "") + ")" + (justify ? " (justify " + justify + ")" : "") + (hide ? " hide" : "") + ")";
  }
  // A symbol's field, or with options a footprint's: {layer, size, thickness, hide, uuid}.
  function property(name, value, location, angleOrOpts = 0, size = 1.27, hide = false, align = "") {
    const o = typeof angleOrOpts === "object" ? angleOrOpts : null, head = "(property " + q(name) + " " + q(value) + " " + at(location, o ? 0 : angleOrOpts, {precision: 4});
    if (o) return head + " (layer " + q(o.layer) + ")" + (o.hide ? " (hide yes)" : "") + " " + uuid(o.uuid) + " " + effects({size: o.size, thickness: o.thickness, precision: 4}) + ")";
    return head + " " + effects({size, justify: align, hide, precision: 4}) + ")";
  }
  const uuid = id => "(uuid " + id + ")";
  const tstamp = id => "(tstamp " + id + ")";
  const locked = flag => flag ? "locked" : "";

  // ---------------------------------------------------------------- S-expr read helpers
  const oneOf = (nd, head) => isL(nd) ? nd.find(x => isL(x) && x[0] === head) : undefined;
  const valOf = (nd, head, i = 1) => oneOf(nd, head)?.[i];
  const numOf = (v, fallback = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : fallback; };
  const flagOf = (nd, word) => isL(nd) && (nd.includes(word) || (oneOf(nd, word)?.[1] === "yes"));
  // A source lock, in each way KiCad writes one: bare "locked" (KiCad 6-7), "(locked)", or "(locked yes)" (KiCad 8+).
  const lockedOf = (nd, from = 1) => isL(nd) && (nd.includes("locked", from) || (l => !!l && (l.length === 1 || l[1] === "yes"))(oneOf(nd, "locked")));
  const strokeWidth = nd => numOf(valOf(nd, "width") ?? valOf(oneOf(nd, "stroke"), "width"), 0);
  const fillType = nd => { const f = oneOf(nd, "fill"); return f && isL(f[1]) ? f[1][1] : f?.[1]; };
  function fillOn(nd) {
    return ["solid", "yes", "background", "outline", "color"].includes(fillType(nd));
  }
  const textSize = nd => numOf(oneOf(oneOf(oneOf(nd, "effects"), "font"), "size")?.[1], 1.27);
  // How far below a text's anchor KiCad stands its letters, in text heights (kicad-cli 10); Waffle's anchor is that line.
  const textBaseline = justify => justify.includes("bottom") ? -.127 : justify.includes("top") ? 1.043 : .458;
  // A bare "hide" stands after the record's first list; before it "hide" is a name or a text.
  function hidden(nd) {
    const first = isL(nd) ? nd.findIndex(isL) : -1;
    return first > 0 && (nd.includes("hide", first) || valOf(nd, "hide") === "yes" || flagOf(oneOf(nd, "effects"), "hide"));
  }

  // ---------------------------------------------------------------- KiCad 7+ string escapes & overbar
  // KiCad 7+ escapes special characters as {token} in identifiers, net names, and label text.
  const ESCAPES = dict({
    dblquote: '"', quote: "'", lt: "<", gt: ">", backslash: "\\", slash: "/",
    bar: "|", comma: ",", colon: ":", space: " ", dollar: "$", tab: "\t", return: "\n", brace: "{"
  });
  const unescapeString = s => String(s ?? "").replace(/\{(dblquote|quote|lt|gt|backslash|slash|bar|comma|colon|space|dollar|tab|return|brace)\}/g, (m, k) => ESCAPES[k]);
  const stripOverbar = s => String(s ?? "").replace(/~\{([^}]*)\}/g, "$1");
  const plain = s => stripOverbar(unescapeString(s));
  // Glob (* and ?) match without regular expressions: O(n·m), no backtracking blow-up.
  // `cost` (optional {steps, max}) caps the total work of many matches.
  function wildcard(pattern, text, cost) {
    const p = String(pattern), t = String(text);
    let pi = 0, ti = 0, star = -1, mark = 0;
    while (ti < t.length) {
      if (cost && ++cost.steps > cost.max) throw Object.assign(Error("Net class patterns are too costly to match (over " + cost.max.toLocaleString("en") + " steps)."), {fatal: true});
      if (pi < p.length && (p[pi] === "?" || p[pi] === t[ti])) { pi++; ti++; }
      else if (pi < p.length && p[pi] === "*") { star = pi++; mark = ti; }
      else if (star >= 0) { pi = star + 1; ti = ++mark; }
      else return false;
    }
    while (pi < p.length && p[pi] === "*") {
      if (cost && ++cost.steps > cost.max) throw Object.assign(Error("Net class patterns are too costly to match (over " + cost.max.toLocaleString("en") + " steps)."), {fatal: true});
      pi++;
    }
    return pi === p.length;
  }

  // ---------------------------------------------------------------- deterministic UUIDv5 (owned by WaffleUUID.v5)
  const uid = name => globalThis.WaffleUUID.v5(name);

  // ---------------------------------------------------------------- bidirectional layer tables
  const TECH_LAYERS = Object.freeze([
    "B.Adhes", "F.Adhes", "B.Paste", "F.Paste", "B.SilkS", "F.SilkS", "B.Mask", "F.Mask",
    "Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User", "Edge.Cuts", "Margin",
    "B.CrtYd", "F.CrtYd", "B.Fab", "F.Fab",
    "User.1", "User.2", "User.3", "User.4", "User.5", "User.6", "User.7", "User.8", "User.9"
  ]);
  const TECH_FROM_KICAD = Object.freeze(dict({
    "F.SilkS": "Silk", "B.SilkS": "Bottom silk", "F.Silkscreen": "Silk", "B.Silkscreen": "Bottom silk",
    "F.Mask": "Top mask", "B.Mask": "Bottom mask", "F.Paste": "Top paste", "B.Paste": "Bottom paste",
    "Dwgs.User": "Mechanical", "User.Drawings": "Mechanical",
    "Cmts.User": "Drill drawing", "User.Comments": "Drill drawing",
    "Eco1.User": "Mechanical 11", "Eco2.User": "Mechanical 12",
    "User.Eco1": "Mechanical 11", "User.Eco2": "Mechanical 12",
    "F.Fab": "Mechanical 13", "B.Fab": "Mechanical 14",
    "F.Fabrication": "Mechanical 13", "B.Fabrication": "Mechanical 14",
    "F.CrtYd": "Mechanical 15", "B.CrtYd": "Mechanical 16",
    "F.Courtyard": "Mechanical 15", "B.Courtyard": "Mechanical 16",
    "F.Adhes": "Mechanical 17", "B.Adhes": "Mechanical 18",
    "F.Adhesive": "Mechanical 17", "B.Adhesive": "Mechanical 18",
    "Margin": "Mechanical 19", "User.Margin": "Mechanical 19"
  }));
  const STANDARD_TO_KICAD = dict({
    Top: "F.Cu", Bottom: "B.Cu",
    Silk: "F.SilkS", "Bottom silk": "B.SilkS",
    "Top paste": "F.Paste", "Bottom paste": "B.Paste",
    "Top mask": "F.Mask", "Bottom mask": "B.Mask",
    Mechanical: "Dwgs.User", "Drill guide": "Cmts.User", "Drill drawing": "Cmts.User",
    "Edge.Cuts": "Edge.Cuts"
  });
  const TECHNICAL_TO_KICAD = dict({
    "Mechanical 11": "Eco1.User", "Mechanical 12": "Eco2.User",
    "Mechanical 13": "F.Fab", "Mechanical 14": "B.Fab",
    "Mechanical 15": "F.CrtYd", "Mechanical 16": "B.CrtYd",
    "Mechanical 17": "F.Adhes", "Mechanical 18": "B.Adhes",
    "Mechanical 19": "Margin",
    Fab: "F.Fab", Assembly: "F.Fab", Courtyard: "F.CrtYd", Board: "Edge.Cuts"
  });
  // Mechanical 1 is the board outline's layer and is never plotted as artwork, so User.1 has this number.
  const USER_1 = 32;
  const PAD_FILMS_FROM_KICAD = dict({
    "F.Paste": "Top paste", "B.Paste": "Bottom paste",
    "F.Mask": "Top mask", "B.Mask": "Bottom mask"
  });
  const isWaffleCopperLayer = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || "");
  const isKiCadCopperLayer = l => typeof l === "string" && (l === "F.Cu" || l === "B.Cu" || /^In([1-9]|[12]\d|30)\.Cu$/.test(l));

  function kicadLayerToWaffle(name, {copperMap = null} = {}) {
    if (!name || typeof name !== "string") return null;
    if (copperMap?.has(name)) return copperMap.get(name);
    if (name === "F.Cu") return "Top";
    if (name === "B.Cu") return "Bottom";
    const inner = /^In(\d+)\.Cu$/.exec(name);
    if (inner) return "Inner " + inner[1];
    // User.2 to User.10 have the mechanical layer of their number. The next take the numbers no KiCad layer has.
    const user = +/^User\.(\d+)$/.exec(name)?.[1];
    if (user) return "Mechanical " + (user === 1 ? USER_1 : user <= 10 ? user : Math.min(USER_1 - 1, user + 9));
    return Object.hasOwn(TECH_FROM_KICAD, name) ? TECH_FROM_KICAD[name] : null;
  }
  function waffleLayerToKiCad(raw, {technical = true} = {}) {
    if (!raw || typeof raw !== "string") return null;
    if (technical && Object.hasOwn(TECHNICAL_TO_KICAD, raw)) return TECHNICAL_TO_KICAD[raw];
    if (Object.hasOwn(STANDARD_TO_KICAD, raw)) return STANDARD_TO_KICAD[raw];
    const cu = /^(?:inner|mid(?:\s*layer)?)\s*(\d+)$/i.exec(raw);
    if (cu && +cu[1] > 0 && +cu[1] <= 30) return "In" + (+cu[1]) + ".Cu";
    const ml = +/^mechanical\s*(\d+)$/i.exec(raw)?.[1];
    if (ml === USER_1) return "User.1";
    if (ml >= 2 && ml <= 10 || ml >= 20 && ml < USER_1) return "User." + (ml <= 10 ? ml : ml - 9);
    return null;
  }
  function expandLayerWildcard(name, copperNames = ["F.Cu", "B.Cu"]) {
    if (!name) return [];
    if (name === "*.Cu") return copperNames.slice();
    if (name === "F&B.Cu") return ["F.Cu", "B.Cu"];
    if (name === "*.Mask") return ["F.Mask", "B.Mask"];
    if (name === "*.Paste") return ["F.Paste", "B.Paste"];
    if (name === "*.SilkS" || name === "*.Silkscreen") return ["F.SilkS", "B.SilkS"];
    if (name === "*.Fab") return ["F.Fab", "B.Fab"];
    if (name === "*.CrtYd" || name === "*.Courtyard") return ["F.CrtYd", "B.CrtYd"];
    if (name === "*.Adhes" || name === "*.Adhesive") return ["F.Adhes", "B.Adhes"];
    return [name];
  }

  // ---------------------------------------------------------------- pad shapes
  const PAD_SHAPES_FROM_KICAD = dict({
    circle: "round", rect: "rect", oval: "oval", roundrect: "roundrect",
    trapezoid: "rect", custom: "rect",
    chamfered_rect: "rect" // never KiCad's: Waffle's own files up to 0.8.7 name a chamfered roundrect so
  });

  // Signed polygon area (Y-down positive = CW) and parametric pad recognition (trapezoid / chamfered roundrect / rect).
  function signedArea(r) {
    let s = 0;
    const len = r.length;
    for (let i = 0; i < len; i++) {
      const a = r[i], b = r[i + 1 === len ? 0 : i + 1];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s / 2;
  }
  function parametricPad(poly) {
    const E = 2e-6, eq = (a, b) => Math.abs(a - b) <= E;
    const X = Math.max(...poly.map(v => Math.abs(v[0]))), Y = Math.max(...poly.map(v => Math.abs(v[1])));
    if (!(X > E && Y > E)) return null;
    if (poly.length === 4) {
      const atQ = (sx, sy) => poly.filter(v => v[0] * sx > E && v[1] * sy > E);
      const c = [atQ(-1, 1), atQ(1, 1), atQ(1, -1), atQ(-1, -1)];
      if (c.every(v => v.length === 1)) {
        const [p0, p1, p2, p3] = c.map(v => v[0]);
        const x = (p1[0] + p2[0] - p0[0] - p3[0]) / 4, dy = (p1[0] - p2[0] - p0[0] + p3[0]) / 4;
        const y = (p0[1] + p1[1] - p2[1] - p3[1]) / 4, dx = (p0[1] - p1[1] + p2[1] - p3[1]) / 4;
        const fits = [[p0, -x - dy, y + dx], [p1, x + dy, y - dx], [p2, x - dy, -y + dx], [p3, -x + dy, -y - dx]].every(([v, a, b]) => eq(v[0], a) && eq(v[1], b));
        if (fits && eq(dx, 0) && eq(dy, 0)) return {shape: "rect", size: [2 * x, 2 * y], extra: ""};
        if (fits && (eq(dx, 0) || eq(dy, 0))) return {shape: "trapezoid", size: [2 * x, 2 * y], extra: " (rect_delta " + n(2 * dx) + " " + n(2 * dy) + ")"};
      }
      return null;
    }
    if (poly.length < 5 || poly.length > 8) return null;
    const has = (x, y) => poly.some(v => eq(v[0], x) && eq(v[1], y));
    const corners = [{name: "top_left", sx: -1, sy: -1}, {name: "top_right", sx: 1, sy: -1}, {name: "bottom_left", sx: -1, sy: 1}, {name: "bottom_right", sx: 1, sy: 1}];
    const cut = corners.filter(k => !has(k.sx * X, k.sy * Y));
    if (!cut.length || poly.length !== 4 + cut.length) return null;
    const {sx: fx, sy: fy} = cut[0], c = Y - Math.max(...poly.filter(v => eq(v[0], fx * X) && v[1] * fy > -E).map(v => v[1] * fy), -Infinity);
    if (!(c > E && c <= Math.min(X, Y) + E) || !cut.every(k => has(k.sx * X, k.sy * (Y - c)) && has(k.sx * (X - c), k.sy * Y)) ||
      !eq(Math.abs(signedArea(poly)), 4 * X * Y - cut.length * c * c / 2)) return null;
    return {shape: "roundrect", size: [2 * X, 2 * Y], extra: " (roundrect_rratio 0) (chamfer_ratio " + n(c / (2 * Math.min(X, Y))) + ") (chamfer " + cut.map(k => k.name).join(" ") + ")"};
  }

  // ---------------------------------------------------------------- schematic pin electrical types & styles
  // All 12 KiCad electrical types <-> Waffle numeric electrical codes (0..7).
  const PIN_ELECTRICAL_FROM_KICAD = dict({
    input: 0, bidirectional: 1, output: 2, open_collector: 3, passive: 4, tri_state: 5, open_emitter: 6,
    power_in: 7, power_out: 7, unspecified: 4, free: 4, no_connect: 4
  });
  const PIN_ELECTRICAL_TO_KICAD = Object.freeze([
    "input", "bidirectional", "output", "open_collector", "passive", "tri_state", "open_emitter", "power_in"
  ]);
  // A project written by hand or by a script can name the type in words.
  const PIN_ELECTRICAL_ALIASES = dict({
    input: "input", in: "input",
    output: "output", out: "output",
    bidirectional: "bidirectional", io: "bidirectional", "i/o": "bidirectional", bidi: "bidirectional", bidir: "bidirectional",
    tri_state: "tri_state", tristate: "tri_state", "tri-state": "tri_state", hiz: "tri_state", "hi-z": "tri_state",
    passive: "passive",
    free: "free",
    unspecified: "unspecified",
    power_in: "power_in", power: "power_in", pwr: "power_in",
    power_out: "power_out",
    open_collector: "open_collector", opencollector: "open_collector", "open collector": "open_collector", oc: "open_collector", open_drain: "open_collector",
    open_emitter: "open_emitter", openemitter: "open_emitter", "open emitter": "open_emitter", oe: "open_emitter", open_source: "open_emitter",
    no_connect: "no_connect", noconnect: "no_connect", nc: "no_connect"
  });
  function kicadPinElectricalToWaffle(type) {
    const known = typeof type === "string" && Object.hasOwn(PIN_ELECTRICAL_FROM_KICAD, type);
    return {
      electrical: known ? PIN_ELECTRICAL_FROM_KICAD[type] : 4,
      kicadElectrical: known ? type : null
    };
  }
  // KiCad's own type while it still says what the pin's code does, else the type of the code.
  function wafflePinElectricalToKiCad({electrical: code, kicadElectrical: own}) {
    if (typeof own === "string" && Object.hasOwn(PIN_ELECTRICAL_FROM_KICAD, own) && (code == null || PIN_ELECTRICAL_FROM_KICAD[own] === code)) return own;
    const word = String(code ?? "").trim().toLowerCase();
    return (/^\d+$/.test(word) ? PIN_ELECTRICAL_TO_KICAD[word] : PIN_ELECTRICAL_ALIASES[word]) || "unspecified";
  }

  // All 9 KiCad schematic pin graphic styles.
  const PIN_STYLES = new Set([
    "line", "inverted", "clock", "inverted_clock", "input_low",
    "clock_low", "output_low", "edge_clock_high", "non_logic"
  ]);
  function kicadPinStyleToWaffle(style) {
    return PIN_STYLES.has(style) ? style : "line";
  }
  function wafflePinStyleToKiCad(pin) {
    if (PIN_STYLES.has(pin.kicadPinStyle)) return pin.kicadPinStyle;
    return pin.clock ? pin.inverted ? "inverted_clock" : "clock" : pin.inverted ? "inverted" : "line";
  }

  // Schematic global / hierarchical label shapes.
  const LABEL_IO_FROM_KICAD = dict({input: "input", output: "output", bidirectional: "bidirectional", tri_state: "bidirectional", passive: "unspecified"});

  // ---------------------------------------------------------------- naming & metadata helpers
  function nameFor(s, ext = "") {
    return (String(s ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() || "Board") + ext;
  }
  function safeName(s, fallback = "Library") {
    const leaf = String(s ?? "").split(/[\\/]/).pop() || "";
    let clean = leaf.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/^[.\s]+|[.\s]+$/g, "");
    if (!clean || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) clean = clean ? "_" + clean : fallback;
    return clean;
  }
  const footprintId = name => "Waffle:" + String(name || "Footprint").replace(/[:/\\]|[\x00-\x1f]/g, "_");
  // An object read from KiCad keeps its UUID (import-kicad.js sourceIdentity) unless another object on
  // its document has the same one (repeated: repeatedSources of the document, made once per export);
  // other objects get one derived from their Waffle IDs. A schematic symbol's UUID is also the last step
  // of its footprint's path.
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const sourceUuid = (item, repeated) => typeof item?.kicadSourceId === "string" && UUID.test(item.kicadSourceId) &&
    !repeated?.has(item.kicadSourceId) ? item.kicadSourceId : null;
  function repeatedSources(doc) {
    const seen = new Set(), repeated = new Set();
    for (const item of doc?.items || []) { const id = sourceUuid(item); if (id) { if (seen.has(id)) repeated.add(id); seen.add(id); } }
    return repeated;
  }
  const symbolUuid = (doc, item, repeated) => sourceUuid(item, repeated) || uid(doc.id + "\u001f" + item.id + "/symbol");
  // A sheet symbol's UUID (the schematic writer's, and its child's instance paths'), and a sheet's own,
  // from its name: the same in a file read back.
  const sheetSymbolUuid = (doc, item, repeated) => sourceUuid(item, repeated) || uid(doc.id + "\u001f" + item.id);
  const sheetUuid = doc => uid(doc.name ? "sheet\u001f" + doc.name : doc.id + "/sheet");
  // The key a writer derives an object's inner records' UUIDs from: "kicad/" and its resolved own UUID
  // (from kicadSourceId when present and unique, or generated from doc.id + item.id + suffix when doc is
  // provided), so child UUIDs stay identical across export -> re-import -> re-export.
  const keyOf = (item, repeated, doc, suffix = "") => {
    const id = sourceUuid(item, repeated) || (doc && uid(doc.id + "\u001f" + item.id + suffix));
    return id ? "kicad/" + id : item.id;
  };
  const sourceKey = key => String(key).startsWith("kicad/");
  // The UUID an object's own record keeps: its key when that is "kicad/" and a UUID, else null.
  const keyUuid = key => /^kicad\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key) ? key.slice(6) : null;
  // The middle point to write for an arc from a to b through m, given as written (round: a point to the
  // numbers written for it). A reader fits the arc through the three written points (WaffleGeometry
  // arcFrom3 + fileArc, as import-kicad.js trackArc), and its middle, written again, can differ in the
  // last digit. Evaluates the 3x3 1-nm grid around round(m) to pick the fixed point minimizing geometric
  // drift against target (or m), falling back to the least point of the round-trip cycle.
  function settledMid(a, m, b, round, target = null) {
    const from3 = globalThis.WaffleGeometry?.arcFrom3, W = globalThis.Waffle, start = round(a), end = round(b);
    const key = p => p[0] + " " + p[1], base = round(m);
    if (!from3 || !W?.arcPoint || !W?.arcSweep) return base;
    const fit = p => { const g = from3(start, p, end); return g ? (W.fileArc ? W.fileArc(g) : g) : null; };
    const nextOf = g => round(W.arcPoint(g, g.start + W.arcSweep(g) / 2));
    const targetSweep = target ? W.arcSweep(target) : null;
    const errOf = (p, g) => {
      if (!target) return Math.hypot(p[0] - m[0], p[1] - m[1]);
      const sw = W.arcSweep(g);
      return Math.hypot(g.c[0] - target.c[0], g.c[1] - target.c[1]) + Math.abs(g.r - target.r) +
        Math.abs(sw - targetSweep) * Math.min(target.r, 100) * Math.PI / 180 + Math.hypot(p[0] - m[0], p[1] - m[1]) * 0.01;
    };
    // Fast path: base is already an exact fixed point matching target.
    const g0 = fit(base);
    if (g0 && key(nextOf(g0)) === key(base) && (!target || errOf(base, g0) < 1e-12)) return base;
    // Search the 3x3 1-nm neighborhood around base for a true fixed point with minimal error.
    let best = null, bestErr = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cand = round([base[0] + dx * 1e-6, base[1] + dy * 1e-6]);
        const g = fit(cand);
        if (!g || key(nextOf(g)) !== key(cand)) continue;
        const e = errOf(cand, g);
        if (e < bestErr - 1e-15 || Math.abs(e - bestErr) <= 1e-15 && best && (cand[0] < best[0] || cand[0] === best[0] && cand[1] < best[1])) {
          best = cand; bestErr = e;
        }
      }
    }
    if (best) return best;
    const seen = [];
    let mid = base;
    while (seen.length < 8) {
      seen.push(key(mid));
      const g = fit(mid);
      if (!g) break;
      const next = nextOf(g), at = seen.indexOf(key(next));
      if (at >= 0) return seen.slice(at).map(k => k.split(" ").map(Number)).sort((p, q) => p[0] - q[0] || p[1] - q[1])[0];
      mid = next;
    }
    return mid;
  }
  function datasheetOf(def) {
    for (const [k, v] of Object.entries(def?.parameters || {})) {
      if (/^data[\s_]*sheet(?:[\s_]*url)?$/i.test(k.trim()) && typeof v === "string" && v) return v;
    }
    return "";
  }

  // A symbol's datasheet, search words and footprint filters, as its definition's parameters hold them. props: its fields by name.
  // Why the import leaves out ki_locked, on a symbol with more than one unit.
  const UNIT_LOCK = "Waffle has no lock on the units of a symbol. It exchanges only units in a swap group, and KiCad will exchange these.";
  function symbolParameters(props) {
    const text = key => String(props[key] ?? "").trim(), datasheet = text("Datasheet");
    return Object.fromEntries([["DATASHEET", datasheet === "~" ? "" : datasheet], ["Keywords", text("ki_keywords")], ["Footprint filters", text("ki_fp_filters")]].filter(([, value]) => value));
  }
  // The search words and footprint filters among a definition's parameters, as KiCad's own fields. Waffle reads names in any case.
  const SEARCH_NAMES = Object.freeze({KEYWORDS: "ki_keywords", "FOOTPRINT FILTERS": "ki_fp_filters"});
  const searchFields = parameters => Object.entries(parameters || {}).filter(([key, value]) => value && Object.hasOwn(SEARCH_NAMES, key.toUpperCase())).map(([key, value]) => [SEARCH_NAMES[key.toUpperCase()], String(value)]);

  // ---------------------------------------------------------------- 3D models of a footprint
  // The (model ...) records of a footprint (board file, library file) -> {kept: {model3d, bodyModels}, rows}. The first is the
  // footprint's model3d, {file, link?, offset, rotation, scale?, hidden?}; the others are in model3d.more, each with its own pose, and name their
  // files in bodyModels by modelId. A STEP twin of a VRML file is preferred, as Waffle reads STEP. KiCad turns a model the
  // other way round (geometry.js affine3D.pose). rows: what became of each record, for the import report.
  function readModels(nodes) {
    const {one, num, flag} = globalThis.WaffleSexpr, rows = [], models = [], files = new Map();
    for (const node of nodes) {
      const name = typeof node[1] === "string" ? node[1].trim() : "";
      if (!name) { rows.push({node, model: null, reason: "There is no filename for the model."}); continue; }
      const bounded = (v, fallback) => Number.isFinite(v) && Math.abs(v) < 1e6 ? r4(v) : fallback;
      const xyz = (head, f = 1, fallback = 0) => { const k = one(one(node, head), "xyz"); return k ? [1, 2, 3].map(i => bounded(num(k[i], NaN) * f, fallback)) : null; };
      const scale = xyz("scale", 1, 1), model = {...modelPath(name), offset: xyz("offset", 1, 0) || xyz("at", 25.4, 0) || [0, 0, 0], rotation: xyz("rotate", -1, 0)?.map(v => v || 0) || [0, 0, 0], source: "kicad"};
      if (scale?.some(v => Math.abs(v - 1) > 1e-6)) model.scale = scale;
      if (flag(node, "hide")) model.hidden = true;
      models.push(model);
      const opacity = one(node, "opacity"), changed = [
        /^kicad-embed:/i.test(name) ? "The model file is stored inside the KiCad file, which Waffle does not read." : !model.link && !model.file.startsWith("${") && LOCAL.test(name) && /[\\/]/.test(name) && "Only the file name is kept of a path outside KiCad's model folders and the project.",
        /\.wrl$/i.test(name) && "The VRML reference points to a STEP file with the same basename.",
        opacity && num(opacity[1]) !== 1 && "The opacity of the model is not kept.",
        scale?.some(v => v < 0) && "KiCad mirrors the model with its negative scale. Waffle shows it at its own size in that direction."];
      rows.push({node, model, reason: changed.filter(Boolean).join(" ") || undefined});
    }
    const [first, ...others] = models;
    if (others.length) first.more = others.map(({file, link, source, ...pose}) => {
      const key = link || file;
      if (!files.has(key)) files.set(key, {id: "kicad-model-" + (files.size + 2), file, ...(link && {link})});
      return {modelId: files.get(key).id, ...pose};
    });
    return {kept: {...(first && {model3d: first}), ...(files.size && {bodyModels: [...files.values()]})}, rows};
  }
  // The file of a model: its name, and the way to it from a folder KiCad has a variable for (link). A path through KiCad's own
  // model folders is the name itself, which every Waffle keeps. A path without a variable is KiCad's from the project folder,
  // or from its model folders for a .3dshapes one. One on somebody's disk keeps only the name.
  const LOCAL = /^[\\/]|^~|:/;
  function modelPath(name) {
    const path = name.replace(/\\/g, "/").replace(/^:([A-Za-z_]\w*):\/?/, "${$1}/").replace(/^\$\((\w+)\)/, "${$1}").replace(/(?!^)\/{2,}/g, "/").replace(/\.wrl$/i, ".step"), file = path.split("/").at(-1);
    if (/^\$\{KICAD[0-9]*_3DMODEL_DIR\}\//i.test(path)) return {file: path};
    if (/^\$\{\w+\}\//.test(path)) return {file, link: path};
    if (LOCAL.test(path)) return {file};
    return {file, link: (/^[^/]+\.3dshapes\//i.test(path) ? "${KISYS3DMOD}/" : "${KIPRJMOD}/") + path.replace(/^(\.\/)+/, "")};
  }

  return Object.freeze({
    KICAD_MAX, readModels, modelPath,
    r4, n, q, point, point4, pts, at, stroke, fill, effects, property, uuid, tstamp, locked,
    lockedOf, strokeWidth, fillType, fillOn, textSize, textBaseline, hidden, unescapeString, plain, wildcard,
    n360, normAngle, symPointFromKiCad, symPointToKiCad,
    uid,
    TECH_LAYERS, TECH_FROM_KICAD, PAD_FILMS_FROM_KICAD,
    isWaffleCopperLayer, isKiCadCopperLayer, kicadLayerToWaffle, waffleLayerToKiCad, expandLayerWildcard,
    PAD_SHAPES_FROM_KICAD, signedArea, parametricPad,
    PIN_ELECTRICAL_FROM_KICAD, PIN_ELECTRICAL_TO_KICAD, kicadPinElectricalToWaffle, wafflePinElectricalToKiCad,
    kicadPinStyleToWaffle, wafflePinStyleToKiCad, LABEL_IO_FROM_KICAD,
    nameFor, safeName, footprintId, sourceUuid, repeatedSources, symbolUuid, sheetSymbolUuid, sheetUuid, keyOf, sourceKey, keyUuid, settledMid, datasheetOf, symbolParameters, UNIT_LOCK, searchFields, SEARCH_NAMES
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadRecords;
