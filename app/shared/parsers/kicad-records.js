"use strict";
// Shared bidirectional KiCad S-expression codec, schema tables and deterministic UUIDv5.
// Used by importers (import-kicad.js, library-import-kicad.js) and exporters
// (kicad-export.js, kicad-schematic.js, kicad-library-export.js) so string escaping,
// angle/coordinate transforms, layer tables, pad types/shapes, schematic pin electrical
// types/styles, S-expr builders and UUIDv5 stay mirrored in one place.
globalThis.WaffleKiCadRecords = (() => {
  const KICAD_MAX = 2147.483647; // 32-bit nanometre coordinate limit
  const enc = new TextEncoder();
  const isL = Array.isArray;
  const dict = obj => Object.freeze(Object.assign(Object.create(null), obj));

  // ---------------------------------------------------------------- numbers & S-expr formatting
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  function n(x) {
    if (!Number.isFinite(x) || Math.abs(x) > KICAD_MAX)
      throw Error("A coordinate or dimension exceeds KiCad's ±2147.483647 mm range.");
    return String(+x.toFixed(6));
  }
  // A line feed, carriage return and tab are written escaped, as KiCad's reader and sexpr.js read them
  // back; the other control characters become spaces.
  const q = s => '"' + String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\u0000-\u001f]/g, c => c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : " ") + '"';
  function atom(v) {
    if (typeof v === "number") return n(v);
    const s = String(v ?? "");
    return s && /^[^\s()"\\\x00-\x1f#]+$/.test(s) ? s : q(s);
  }
  function node(head, ...parts) {
    const flat = [];
    for (const p of parts) {
      if (p === null || p === undefined || p === false || p === "") continue;
      if (Array.isArray(p)) {
        for (const c of p) if (c !== null && c !== undefined && c !== false && c !== "") flat.push(String(c));
      } else flat.push(String(p));
    }
    return "(" + head + (flat.length ? " " + flat.join(" ") : "") + ")";
  }
  const point = p => n(p[0]) + " " + n(p[1]);
  const point4 = p => r4(p[0]) + " " + r4(p[1]);
  const xy = (p, opts) => "(xy " + (opts?.precision === 4 ? point4(p) : point(p)) + ")";
  const pts = (points, opts) => "(pts " + points.map(p => xy(p, opts)).join(" ") + ")";

  // ---------------------------------------------------------------- angles & coordinates
  const n360 = a => ((a % 360) + 360) % 360 + 0;
  const normAngle = a => { const v = n360(a); return (v > 180 ? v - 360 : v) + 0; };
  // KiCad angles turn counter-clockwise on screen; Waffle's turn clockwise.
  const kicadAngleToWaffle = a => normAngle(-(Number(a) || 0));
  const waffleAngleToKiCad = a => n360(-(Number(a) || 0));
  const waffleAngleToKiCadStr = a => globalThis.WaffleTranslatorPrecision?.angle(a) ?? n(waffleAngleToKiCad(a));
  // KiCad library symbols are Y-up; Waffle symbols are Y-down.
  const symPointFromKiCad = p => [r4(p[0]), r4(-p[1])];
  const symPointToKiCad = p => [r4(p[0]), r4(-p[1])];

  function at(p, a = 0, opts) {
    if (typeof opts === "string" || opts === undefined) {
      const exact = opts;
      return "(at " + point(p) + (a || (exact && exact !== "0") ? " " + (exact ?? waffleAngleToKiCadStr(a)) : "") + ")";
    }
    const coord = opts.precision === 4 ? point4(p) : point(p);
    const angStr = opts.exact != null ? opts.exact : opts.rawAngle ? (typeof a === "string" ? a : String(opts.precision === 4 ? r4(a) : n(a))) : waffleAngleToKiCadStr(a);
    const include = opts.alwaysAngle || (a !== 0 && angStr !== "0") || (opts.exact != null && opts.exact !== "0");
    return "(at " + coord + (include ? " " + angStr : "") + ")";
  }
  function stroke(width = 0, type = "default", opts) {
    const w = opts?.precision === 4 ? r4(width ?? 0) : n(width ?? 0);
    return "(stroke (width " + w + ") (type " + type + "))";
  }
  function fill(type = "none", opts) {
    if (opts?.color) return "(fill (color " + opts.color + "))";
    if (opts?.flat) return "(fill " + type + ")";
    return "(fill (type " + type + "))";
  }
  function effects(sizeOrOpts = 1.27, align = "", hide = false, style) {
    let size = 1.27, fontWidth, thickness, face, bold = false, italic = false, lineSpacing, justify = "", hidden = false, hideStyle = "bare", prec = 6;
    if (sizeOrOpts && typeof sizeOrOpts === "object") {
      size = sizeOrOpts.size ?? 1.27;
      fontWidth = sizeOrOpts.fontWidth;
      thickness = sizeOrOpts.thickness;
      face = sizeOrOpts.face;
      bold = !!sizeOrOpts.bold;
      italic = !!sizeOrOpts.italic;
      lineSpacing = sizeOrOpts.lineSpacing;
      justify = sizeOrOpts.justify || "";
      hidden = !!sizeOrOpts.hide;
      hideStyle = sizeOrOpts.hideStyle || "bare";
      prec = sizeOrOpts.precision ?? 6;
    } else {
      size = sizeOrOpts ?? 1.27;
      justify = align || "";
      hidden = !!hide;
      if (style) {
        fontWidth = style.fontWidth;
        thickness = style.width > 0 ? style.width : undefined;
        face = style.font === "truetype" && style.family ? style.family : undefined;
        bold = !!style.bold;
        italic = !!style.italic;
        lineSpacing = style.lineSpacing ? style.lineSpacing * 3 / 5 : undefined;
      }
    }
    const fmt = prec === 4 ? r4 : n;
    const faceStr = face ? " (face " + q(face) + ")" : "";
    const thickStr = thickness != null && thickness > 0 ? " (thickness " + fmt(thickness) + ")" : "";
    const spaceStr = lineSpacing != null && lineSpacing > 0 ? " (line_spacing " + fmt(lineSpacing) + ")" : "";
    const font = "(font" + faceStr + " (size " + fmt(size) + " " + fmt(fontWidth ?? size) + ")" + thickStr +
      (bold ? " bold" : "") + (italic ? " italic" : "") + spaceStr + ")";
    const hideStr = hidden ? (hideStyle === "yes" ? " (hide yes)" : " hide") : "";
    return "(effects " + font + (justify ? " (justify " + justify + ")" : "") + hideStr + ")";
  }
  function property(name, value, location, angleOrOpts = 0, size = 1.27, hide = false, align = "") {
    if (angleOrOpts && typeof angleOrOpts === "object") {
      const o = angleOrOpts;
      const loc = at(location, o.angle ?? 0, {alwaysAngle: true, rawAngle: o.rawAngle !== false, precision: o.precision ?? 4});
      const eff = effects({
        size: o.size ?? 1.27, fontWidth: o.fontWidth, thickness: o.thickness,
        face: o.face, bold: o.bold, italic: o.italic, lineSpacing: o.lineSpacing,
        justify: o.justify || "", hide: o.hideStyle === "prop" ? false : !!o.hide,
        hideStyle: o.hideStyle === "yes" ? "yes" : "bare", precision: o.precision ?? 4
      });
      return node("property", q(name), q(value ?? ""), loc,
        o.layer ? "(layer " + q(o.layer) + ")" : null,
        o.hide && o.hideStyle === "prop" ? "(hide yes)" : null,
        o.uuid ? uuid(o.uuid) : null,
        eff);
    }
    return "(property " + q(name) + " " + q(value ?? "") + " " +
      at(location, angleOrOpts, {alwaysAngle: true, rawAngle: true, precision: 4}) + " " +
      effects({size, justify: align, hide, precision: 4}) + ")";
  }
  const uuid = id => "(uuid " + id + ")";
  const tstamp = id => "(tstamp " + id + ")";
  const locked = (flag, opts) => !flag ? "" : opts?.version >= 8 ? "(locked yes)" : "locked";

  // ---------------------------------------------------------------- S-expr read helpers
  const oneOf = (nd, head) => isL(nd) ? nd.find(x => isL(x) && x[0] === head) : undefined;
  const valOf = (nd, head, i = 1) => oneOf(nd, head)?.[i];
  const numOf = (v, fallback = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : fallback; };
  const flagOf = (nd, word) => isL(nd) && (nd.includes(word) || (oneOf(nd, word)?.[1] === "yes"));
  // A source lock, in each way KiCad writes one: bare "locked" (KiCad 6-7), "(locked)", or "(locked yes)" (KiCad 8+).
  const lockedOf = (nd, from = 1) => isL(nd) && (nd.slice(from).includes("locked") || (l => !!l && (l.length === 1 || l[1] === "yes"))(oneOf(nd, "locked")));
  const lockFields = (nd, from = 1) => lockedOf(nd, from) ? {locked: true} : {};
  const strokeWidth = nd => numOf(valOf(nd, "width") ?? valOf(oneOf(nd, "stroke"), "width"), 0);
  function fillOn(nd) {
    const f = oneOf(nd, "fill");
    if (!f) return false;
    const t = isL(f[1]) ? f[1][1] : f[1];
    return ["solid", "yes", "background", "outline", "color"].includes(t) && t !== "none";
  }
  const textSize = nd => numOf(oneOf(oneOf(oneOf(nd, "effects"), "font"), "size")?.[1], 1.27);
  // A bare "hide" stands after the record's first list; before it "hide" is a name or a text.
  function hidden(nd) {
    const first = isL(nd) ? nd.findIndex(isL) : -1;
    return first > 0 && (nd.includes("hide", first) || valOf(nd, "hide") === "yes" || flagOf(oneOf(nd, "effects"), "hide"));
  }

  // ---------------------------------------------------------------- KiCad 7+ string escaping & overbar
  // KiCad 7+ escapes special characters as {token} in identifiers, net names, and label text.
  const ESCAPES = dict({
    dblquote: '"', quote: "'", lt: "<", gt: ">", backslash: "\\", slash: "/",
    bar: "|", comma: ",", colon: ":", space: " ", dollar: "$", tab: "\t", return: "\n", brace: "{"
  });
  const ESCAPE_CHARS = dict({
    '"': "{dblquote}", "'": "{quote}", "<": "{lt}", ">": "{gt}", "\\": "{backslash}", "/": "{slash}",
    "|": "{bar}", ",": "{comma}", ":": "{colon}", " ": "{space}", "$": "{dollar}", "\t": "{tab}", "\n": "{return}", "{": "{brace}"
  });
  const escapeString = s => String(s ?? "").replace(/["'<>\\/|,: $\t\n{]/g, ch => ESCAPE_CHARS[ch]);
  const unescapeString = s => String(s ?? "").replace(/\{(dblquote|quote|lt|gt|backslash|slash|bar|comma|colon|space|dollar|tab|return|brace)\}/g, (m, k) => ESCAPES[k]);
  const stripOverbar = s => String(s ?? "").replace(/~\{([^}]*)\}/g, "$1");
  const wrapOverbar = s => "~{" + String(s ?? "") + "}";
  const plain = s => stripOverbar(unescapeString(s));

  // ---------------------------------------------------------------- deterministic UUIDv5
  // Waffle namespace UUID: 2777f222-749b-4685-a1d8-4996d0fa5821.
  // Reused SHA-1 buffers for high-throughput deterministic export across board, schematic, and library writers.
  const UUID_NAMESPACE = Uint8Array.from([0x27, 0x77, 0xf2, 0x22, 0x74, 0x9b, 0x46, 0x85, 0xa1, 0xd8, 0x49, 0x96, 0xd0, 0xfa, 0x58, 0x21]);
  const W = new Int32Array(80);
  const HEX = Array.from({length: 256}, (_, i) => (i < 16 ? "0" : "") + i.toString(16));
  let block = new Uint8Array(128), blockView = new DataView(block.buffer);
  const byteHex = (v, s) => HEX[(v >>> s) & 255];
  function uid(name) {
    const text = enc.encode(String(name ?? "")), length = 16 + text.length, size = Math.ceil((length + 9) / 64) * 64;
    if (block.length < size) { block = new Uint8Array(size * 2); blockView = new DataView(block.buffer); }
    const input = block, view = blockView;
    input.fill(0, 0, size);
    input.set(UUID_NAMESPACE);
    input.set(text, 16);
    input[length] = 128;
    view.setUint32(size - 4, length * 8);
    let h0 = 0x67452301, h1 = 0xefcdab89 | 0, h2 = 0x98badcfe | 0, h3 = 0x10325476, h4 = 0xc3d2e1f0 | 0;
    const w = W;
    for (let p = 0; p < size; p += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getInt32(p + i * 4);
      for (let i = 16; i < 80; i++) { const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (x << 1) | (x >>> 31); }
      let a = h0, b = h1, c = h2, d = h3, e = h4, t = 0;
      for (let i = 0; i < 20; i++) { t = (((a << 5) | (a >>> 27)) + ((b & c) | (~b & d)) + e + 0x5a827999 + w[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      for (let i = 20; i < 40; i++) { t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0x6ed9eba1 + w[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      for (let i = 40; i < 60; i++) { t = (((a << 5) | (a >>> 27)) + ((b & c) | (b & d) | (c & d)) + e + 0x8f1bbcdc + w[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      for (let i = 60; i < 80; i++) { t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0xca62c1d6 + w[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }
    return byteHex(h0, 24) + byteHex(h0, 16) + byteHex(h0, 8) + byteHex(h0, 0) + "-" +
      byteHex(h1, 24) + byteHex(h1, 16) + "-" + HEX[((h1 >>> 8) & 15) | 80] + byteHex(h1, 0) + "-" +
      HEX[((h2 >>> 24) & 63) | 128] + byteHex(h2, 16) + "-" +
      byteHex(h2, 8) + byteHex(h2, 0) + byteHex(h3, 24) + byteHex(h3, 16) + byteHex(h3, 8) + byteHex(h3, 0);
  }

  // ---------------------------------------------------------------- bidirectional layer tables
  const TECH_LAYERS = Object.freeze([
    "B.Adhes", "F.Adhes", "B.Paste", "F.Paste", "B.SilkS", "F.SilkS", "B.Mask", "F.Mask",
    "Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User", "Edge.Cuts", "Margin",
    "B.CrtYd", "F.CrtYd", "B.Fab", "F.Fab",
    "User.1", "User.2", "User.3", "User.4", "User.5", "User.6", "User.7", "User.8", "User.9"
  ]);
  const TECH_FROM_KICAD = dict({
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
  });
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

  function kicadLayerToWaffle(name, {edgeCuts = true, wildcards = true, copperMap = null} = {}) {
    if (!name || typeof name !== "string") return null;
    if (copperMap?.has(name)) return copperMap.get(name);
    if (name === "F.Cu") return "Top";
    if (name === "B.Cu") return "Bottom";
    if (wildcards && (name === "*.Cu" || name === "F&B.Cu")) return "Multi";
    if (edgeCuts && name === "Edge.Cuts") return "Edge.Cuts";
    const inner = /^In(\d+)\.Cu$/.exec(name);
    if (inner) return "Inner " + inner[1];
    // User.2 to User.10 have the mechanical layer of their number. The next take the numbers no KiCad layer has.
    const user = +/^User\.(\d+)$/.exec(name)?.[1];
    if (user) return "Mechanical " + (user === 1 ? USER_1 : user <= 10 ? user : Math.min(USER_1 - 1, user + 9));
    return Object.hasOwn(TECH_FROM_KICAD, name) ? TECH_FROM_KICAD[name] : null;
  }
  function waffleLayerToKiCad(raw, {technical = true, wildcards = true} = {}) {
    if (!raw || typeof raw !== "string") return null;
    if (wildcards && raw === "Multi") return "*.Cu";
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

  // ---------------------------------------------------------------- bidirectional pad types & shapes
  const PAD_TYPES = Object.freeze(["smd", "thru_hole", "np_thru_hole", "connect"]);
  const PAD_TYPE_FROM_KICAD = dict({
    smd: Object.freeze({type: "smd", throughHole: false, plated: true}),
    thru_hole: Object.freeze({type: "thru_hole", throughHole: true, plated: true}),
    np_thru_hole: Object.freeze({type: "np_thru_hole", throughHole: true, plated: false}),
    connect: Object.freeze({type: "connect", throughHole: false, plated: true})
  });
  function kicadPadTypeToWaffle(type) {
    return Object.hasOwn(PAD_TYPE_FROM_KICAD, type) ? PAD_TYPE_FROM_KICAD[type] : PAD_TYPE_FROM_KICAD.smd;
  }
  function wafflePadTypeToKiCad(pad) {
    if (!pad) return "smd";
    const d = pad.drill || 0;
    if (d > 0) return pad.plated === false || pad.layer === "Mechanical" ? "np_thru_hole" : "thru_hole";
    return pad.kicadPadType === "connect" ? "connect" : "smd";
  }

  const PAD_SHAPES_FROM_KICAD = dict({
    circle: "round", rect: "rect", oval: "oval", roundrect: "roundrect",
    trapezoid: "rect", custom: "rect",
    chamfered_rect: "rect" // never KiCad's: Waffle's own files up to 0.8.7 name a chamfered roundrect so
  });
  const PAD_SHAPES_TO_KICAD = dict({
    round: "circle", circle: "circle",
    rect: "rect", rectangle: "rect",
    oval: "oval", obround: "oval",
    roundrect: "roundrect", rounded: "roundrect", roundedrect: "roundrect", roundedrectangle: "roundrect",
    custom: "custom", trapezoid: "trapezoid"
  });
  function kicadPadShapeToWaffle(shape, {preserveSpecial = false} = {}) {
    if (preserveSpecial && (shape === "custom" || shape === "trapezoid" || shape === "chamfered_rect")) return shape;
    return Object.hasOwn(PAD_SHAPES_FROM_KICAD, shape) ? PAD_SHAPES_FROM_KICAD[shape] : "rect";
  }
  function wafflePadShapeToKiCad(shape, w, h) {
    const s = String(shape || "round").toLowerCase();
    if ((s === "round" || s === "circle") && Number.isFinite(w) && Number.isFinite(h) && Math.abs(w - h) >= 1e-6) return "oval";
    return Object.hasOwn(PAD_SHAPES_TO_KICAD, s) ? PAD_SHAPES_TO_KICAD[s] : "rect";
  }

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
  const PIN_ELECTRICAL_TYPES = Object.freeze([
    "input", "output", "bidirectional", "tri_state", "passive", "free",
    "unspecified", "power_in", "power_out", "open_collector", "open_emitter", "no_connect"
  ]);
  const PIN_ELECTRICAL_FROM_KICAD = dict({
    input: 0, bidirectional: 1, output: 2, open_collector: 3, passive: 4, tri_state: 5, open_emitter: 6,
    power_in: 7, power_out: 7, unspecified: 4, free: 4, no_connect: 4
  });
  const PIN_ELECTRICAL_TO_KICAD = Object.freeze([
    "input", "bidirectional", "output", "open_collector", "passive", "tri_state", "open_emitter", "power_in"
  ]);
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
  function wafflePinElectricalToKiCad(pinOrCode, kicadHint) {
    let code = pinOrCode, hint = kicadHint;
    if (pinOrCode && typeof pinOrCode === "object") {
      code = pinOrCode.electrical;
      hint = hint ?? pinOrCode.kicadElectrical;
    }
    if (typeof hint === "string" && Object.hasOwn(PIN_ELECTRICAL_FROM_KICAD, hint)) {
      if (code == null || PIN_ELECTRICAL_FROM_KICAD[hint] === code) return hint;
    }
    if (typeof code === "string") {
      const s = code.trim();
      if (/^\d+$/.test(s)) return PIN_ELECTRICAL_TO_KICAD[Number(s)] || "unspecified";
      const mapped = PIN_ELECTRICAL_ALIASES[s.toLowerCase()];
      if (mapped) return mapped;
      return "unspecified";
    }
    if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code < PIN_ELECTRICAL_TO_KICAD.length) {
      return PIN_ELECTRICAL_TO_KICAD[code];
    }
    return "unspecified";
  }

  // All 9 KiCad schematic pin graphic styles.
  const PIN_GRAPHIC_STYLES = Object.freeze([
    "line", "inverted", "clock", "inverted_clock", "input_low",
    "clock_low", "output_low", "edge_clock_high", "non_logic"
  ]);
  const PIN_STYLE_SET = new Set(PIN_GRAPHIC_STYLES);
  function kicadPinStyleToWaffle(style) {
    return typeof style === "string" && PIN_STYLE_SET.has(style) ? style : "line";
  }
  function wafflePinStyleToKiCad(pinOrStyle) {
    if (typeof pinOrStyle === "string") return PIN_STYLE_SET.has(pinOrStyle) ? pinOrStyle : "line";
    if (!pinOrStyle || typeof pinOrStyle !== "object") return "line";
    const explicit = pinOrStyle.kicadPinStyle || pinOrStyle.pinStyle || pinOrStyle.shape;
    if (typeof explicit === "string" && PIN_STYLE_SET.has(explicit)) return explicit;
    if (pinOrStyle.clock && pinOrStyle.inverted) return "inverted_clock";
    if (pinOrStyle.clock) return "clock";
    if (pinOrStyle.inverted) return "inverted";
    return "line";
  }

  // Schematic global / hierarchical label shapes.
  const LABEL_IO_FROM_KICAD = dict({input: "input", output: "output", bidirectional: "bidirectional", tri_state: "bidirectional", passive: "unspecified"});
  const LABEL_IO_TO_KICAD = dict({input: "input", output: "output", bidirectional: "bidirectional", tri_state: "tri_state", passive: "passive", unspecified: "passive"});
  const kicadLabelShapeToWaffle = shape => Object.hasOwn(LABEL_IO_FROM_KICAD, shape) ? LABEL_IO_FROM_KICAD[shape] : "unspecified";
  const waffleLabelShapeToKiCad = io => Object.hasOwn(LABEL_IO_TO_KICAD, io) ? LABEL_IO_TO_KICAD[io] : "passive";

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
  // The key a writer derives an object's inner records' UUIDs from: "kicad/" and its UUID when it keeps
  // one (the same in every file read back), else its Waffle ID, which the writer qualifies with its document's.
  const keyOf = (item, repeated) => sourceUuid(item, repeated) ? "kicad/" + item.kicadSourceId : item.id;
  const sourceKey = key => String(key).startsWith("kicad/");
  // The UUID an object's own record keeps: its key when that is "kicad/" and a UUID, else null.
  const keyUuid = key => /^kicad\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key) ? key.slice(6) : null;
  // The middle point to write for an arc from a to b through m, given as written (round: a point to the
  // numbers written for it). A reader fits the arc through the three written points (WaffleImportFormats
  // arcFrom3, as import-kicad.js trackArc), and its middle, written again, can differ in the last digit.
  // The point written is one the next round trip finds again: the fitted middle that returns to itself,
  // or the least of the middles a round trip cycles through.
  function settledMid(a, m, b, round) {
    const from3 = globalThis.WaffleImportFormats?.geom?.arcFrom3, W = globalThis.Waffle, start = round(a), end = round(b);
    const key = p => p[0] + " " + p[1], seen = [];
    let mid = round(m);
    while (from3 && W?.arcPoint && seen.length < 8) {
      seen.push(key(mid));
      const g = from3(start, mid, end);
      if (!g) break;
      const next = round(W.arcPoint(g, g.start + W.arcSweep(g) / 2)), at = seen.indexOf(key(next));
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

  return Object.freeze({
    KICAD_MAX, UUID_NAMESPACE,
    r4, r6, n, q, quote: q, atom, node, point, point4, xy, pts, at, stroke, fill, effects, property, uuid, tstamp, locked,
    lockedOf, lockFields, strokeWidth, fillOn, textSize, hidden,
    ESCAPES, ESCAPE_CHARS, escapeString, unescapeString, stripOverbar, wrapOverbar, plain,
    n360, normAngle, kicadAngleToWaffle, waffleAngleToKiCad, waffleAngleToKiCadStr, symPointFromKiCad, symPointToKiCad,
    uid,
    TECH_LAYERS, TECH_FROM_KICAD, STANDARD_TO_KICAD, TECHNICAL_TO_KICAD, PAD_FILMS_FROM_KICAD,
    isWaffleCopperLayer, isKiCadCopperLayer, kicadLayerToWaffle, waffleLayerToKiCad, expandLayerWildcard,
    PAD_TYPES, PAD_TYPE_FROM_KICAD, kicadPadTypeToWaffle, wafflePadTypeToKiCad,
    PAD_SHAPES_FROM_KICAD, PAD_SHAPES_TO_KICAD, kicadPadShapeToWaffle, wafflePadShapeToKiCad,
    signedArea, parametricPad,
    PIN_ELECTRICAL_TYPES, PIN_ELECTRICAL_FROM_KICAD, PIN_ELECTRICAL_TO_KICAD, PIN_ELECTRICAL_ALIASES,
    kicadPinElectricalToWaffle, wafflePinElectricalToKiCad,
    PIN_GRAPHIC_STYLES, kicadPinStyleToWaffle, wafflePinStyleToKiCad,
    LABEL_IO_FROM_KICAD, LABEL_IO_TO_KICAD, kicadLabelShapeToWaffle, waffleLabelShapeToKiCad,
    nameFor, safeName, footprintId, sourceUuid, repeatedSources, symbolUuid, sheetSymbolUuid, sheetUuid, keyOf, sourceKey, keyUuid, settledMid, datasheetOf
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadRecords;
