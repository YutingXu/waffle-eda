"use strict";
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Eagle 6–9 importer: XML .sch schematics and .brd boards, read from the
// publicly documented eagle.dtd. Eagle works in millimetres with Y up and
// counter-clockwise angles; Waffle is Y down with clockwise angles, so a point
// (x, y) becomes (x, -y) and an angle a becomes -a. A rotation "MR90" mirrors
// about the Y axis before rotating; mirrored board elements sit on the bottom.
globalThis.WaffleEagleImport = (() => {
  const A = Waffle, F = () => WaffleImportFormats, G = () => WaffleImportFormats.geom;
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0, r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const n360 = a => ((a % 360) + 360) % 360;
  const norm = a => { const v = n360(a); return v > 180 ? v - 360 : v; };

  // ------------------------------------------------------------ XML
  const ENT = {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'"};
  const decode = s => s.indexOf("&") < 0 ? s : s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === "#" ? codePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : Object.hasOwn(ENT, e) ? ENT[e] : m);
  const codePoint = c => Number.isInteger(c) && (c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff)) ? String.fromCodePoint(c) : "\ufffd";
  // Only the five predefined entities and character references are expanded: DTD entity
  // declarations are skipped, so nested-entity expansion ("billion laughs") cannot happen.
  const MAX_DEPTH = 256, MAX_ELEMENTS = 8e6;
  // A source element can supply several placements. Collect its outcome once, even
  // for unused library records, and leave file data out of the editable model.
  const containers = new Set("eagle drawing schematic settings layers libraries library packages symbols devicesets gates devices connects technologies parts sheets instances plain nets segments busses elements signals classes designrules mfgpreviewcolors".split(" "));
  const PLACEHOLDERS = new Set(["NAME", "VALUE", "PART", "GATE"]);
  const objectKinds = new Set("board sheet part instance symbol pin gate device deviceset connect package element wire text frame rectangle circle polygon vertex junction label net signal bus segment pinref contactref attribute param class clearance smd pad hole via dimension layer grid setting description technology mfgpreviewcolor".split(" "));
  function sourceEvidence(file, sink) {
    const records = [];
    const ref = el => ({file, object: "<" + el.name.slice(0, 96) + "> at character " + el.sourceOffset});
    return {
      see(el, start) {
        if (containers.has(el.name)) return;
        el.sourceOffset = start;
        if (!objectKinds.has(el.name)) {
          sink.add("Other Eagle element", "dropped", ref(el), "Unsupported Eagle element <" + el.name.slice(0, 96) + ">.");
          return;
        }
        records.push(el);
      },
      use(el, item, reason) {
        if (el?.sourceOffset == null) return;
        el.represented = true;
        if (item && !el.target) el.target = item;
        // Several properties of one element can each be approximated; the report names every one.
        if (reason && !el.approximation?.includes(reason)) el.approximation = el.approximation ? el.approximation + " " + reason : reason;
      },
      drop(el, reason) { if (el) el.omission = reason; },
      produced(el, doc, first) {
        if (!sink.produced) return;
        const source = ref(el);
        for (let i = first; i < doc.items.length; i++) sink.produced(doc.kind, source, doc.items[i]);
      },
      finish() {
        for (const el of records) {
          const kind = el.name.slice(0, 96), source = ref(el);
          const status = el.approximation ? "approximated" : el.represented ? "kept" : "dropped";
          const reason = el.approximation || (el.represented ? undefined : el.omission || "No native representation was produced for this Eagle element.");
          if (el.target && sink.track) sink.track(kind, status, source, el.target, reason);
          else sink.add(kind, status, source, reason);
        }
      }
    };
  }
  function graphicApprox(el) {
    const reasons = [];
    if (num(el.attrs.curve) || el.name === "polygon" && el.children.some(v => num(v.attrs.curve))) reasons.push("Curves were converted to line segments.");
    else if (el.name === "frame") reasons.push("Only the rectangular drawing frame was imported.");
    if (el.attrs.style && el.attrs.style !== "continuous") reasons.push(REASON.style);
    if (el.attrs.cap === "flat") reasons.push(REASON.cap);
    return reasons.join(" ") || undefined;
  }
  // The bytes of an XML file as text, in the encoding its declaration names (EAGLE writes UTF-8). A UTF-8
  // byte order mark wins over the declaration. The encodings read are this list's (labels to their WHATWG
  // names, as TextDecoder reports them); any other, or one the runtime's decoder does not decode as named,
  // is refused rather than read as the wrong characters.
  const XML_ENCODINGS = {"utf-8": "utf-8", utf8: "utf-8", "us-ascii": "windows-1252", ascii: "windows-1252", "iso-8859-1": "windows-1252",
    latin1: "windows-1252", "windows-1252": "windows-1252", cp1252: "windows-1252", "utf-16": "utf-16le", "utf-16le": "utf-16le", "utf-16be": "utf-16be",
    "iso-8859-2": "iso-8859-2", "iso-8859-15": "iso-8859-15", "windows-1250": "windows-1250", "windows-1251": "windows-1251"};
  function decodeXML(bytes) {
    if (typeof bytes === "string") return bytes.replace(/^\uFEFF/, "");
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const head = Array.from(bytes.subarray(0, 256), b => String.fromCharCode(b)).join("");
    const declared = !bom && /^\s*<\?xml\s[^>]*?\bencoding\s*=\s*["']([A-Za-z0-9._:-]{1,40})["']/.exec(head)?.[1];
    const name = declared ? XML_ENCODINGS[declared.toLowerCase()] : "utf-8";
    let decoder;
    try { decoder = name && new TextDecoder(name); } catch { decoder = null; /* silent: probe (the runtime does not decode it) */ }
    if (!decoder || decoder.encoding !== name) throw Error("The XML declaration names an encoding that cannot be read: " + declared + ".");
    return decoder.decode(bytes).replace(/^\uFEFF/, "");
  }
  function parseXML(text, evidence) {
    const root = {name: "#root", attrs: Object.create(null), children: [], text: ""}, stack = [root], n = text.length;
    let count = 0;
    const attr = /\s*([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
    let i = 0;
    while (i < n) {
      const lt = text.indexOf("<", i);
      const top = stack[stack.length - 1];
      if (lt < 0) break;
      if (lt > i) { const t = text.slice(i, lt); if (/\S/.test(t)) top.text += decode(t); }
      if (text.startsWith("<!--", lt)) { const e = text.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
      if (text.startsWith("<![CDATA[", lt)) { const e = text.indexOf("]]>", lt); top.text += text.slice(lt + 9, e < 0 ? n : e); i = e < 0 ? n : e + 3; continue; }
      if (text[lt + 1] === "?") { const e = text.indexOf("?>", lt); i = e < 0 ? n : e + 2; continue; }
      if (text[lt + 1] === "!") {
        let depth = 0, j = lt + 2;
        for (; j < n; j++) { const c = text[j]; if (c === "[") depth++; else if (c === "]") depth--; else if (c === ">" && depth <= 0) break; }
        i = j + 1; continue;
      }
      if (text[lt + 1] === "/") {
        const e = text.indexOf(">", lt);
        if (e < 0) throw Error("Malformed XML: the file is truncated.");
        const name = text.slice(lt + 2, e).trim();
        if (stack.length < 2 || stack[stack.length - 1].name !== name) throw Error("Malformed XML: unexpected </" + name + ">.");
        stack.pop(); i = e + 1; continue;
      }
      let j = lt + 1;
      while (j < n && !/[\s/>]/.test(text[j])) j++;
      const el = {name: text.slice(lt + 1, j), attrs: Object.create(null), children: [], text: ""};
      if (++count > MAX_ELEMENTS) throw Error("The XML file has too many elements.");
      attr.lastIndex = j;
      for (let m; (m = attr.exec(text));) { el.attrs[m[1]] = decode(m[2] ?? m[3]); j = attr.lastIndex; }
      while (j < n && /\s/.test(text[j])) j++;
      top.children.push(el);
      evidence?.see(el, lt);
      if (text[j] === "/" && text[j + 1] === ">") i = j + 2;
      else if (text[j] === ">") { if (stack.length > MAX_DEPTH) throw Error("The XML nests elements too deeply."); stack.push(el); i = j + 1; }
      else throw Error("Malformed XML near character " + j + ".");
    }
    if (stack.length !== 1) throw Error("Malformed XML: the file is truncated.");
    return root;
  }
  const kids = (el, name) => el ? el.children.filter(c => c.name === name) : [];
  const kid = (el, name) => el?.children.find(c => c.name === name);
  const path = (el, ...names) => names.reduce((e, n) => kid(e, n), el);
  // Attribute values: a unit suffix converts to millimetres, so "32mil" drills and "1in" radii
  // read like the "8mil" design rules. Anything else keeps parseFloat's leading-number reading.
  const num = (v, d = 0) => { const mm = length(v); if (Number.isFinite(mm)) return mm; const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
  // "8mil", "0.2mm", "0.01in" -> mm; bare numbers are millimetres.
  const length = v => { const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mil|in|mic)?\s*$/i.exec(String(v ?? "")); if (!m) return NaN; return +m[1] * ({mil: .0254, in: 25.4, mic: .001}[(m[2] || "mm").toLowerCase()] || 1); };
  const dimension = (v, fallback = 0) => { const mm = length(v); return Number.isFinite(mm) ? mm : fallback; };
  const rotOf = r => { const s = String(r || "R0"); return {mirror: /M/.test(s), spin: /S/.test(s), angle: num(s.replace(/[^\d.-]/g, ""), 0)}; };
  const yesno = v => v === "yes";
  const flip = (x, y) => [r4(+x), r4(-y)];
  // Eagle <rectangle x1 y1 x2 y2 rot="..."> rotates its four corners about its centre in Y-up coordinates.
  function rectCorners(a) {
    const x1 = num(a.x1), y1 = num(a.y1), x2 = num(a.x2), y2 = num(a.y2), deg = rotOf(a.rot).angle;
    const pts = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
    if (!deg) return pts;
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rad = deg * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    return pts.map(([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
  }
  // Eagle circle: radius 0 with a width is a dot of that diameter (pin-1 markers); width 0 is filled.
  function circleSize(a, defaultWidth) {
    const r = num(a.radius, 1), width = num(a.width, defaultWidth);
    if (!(r > 0) && width > 0) return {r: r6(width / 2), width: 0, fill: true};
    return {r, width, ...(width === 0 ? {fill: true} : {})};
  }

  // Eagle text: size is the character height, ratio the vector font's stroke as a percentage of
  // it (8 when absent), align one of nine anchors (bottom-left when absent) and distance the line
  // gap as a percentage of the size (50 when absent). Only the vector font has a stroke ratio; Waffle
  // draws every text in its stroke font. Eagle turns a text past 90 degrees to read upright unless
  // its rotation carries the spin flag, as Waffle's upright text does.
  const ALIGN = new Set(["bottom-left", "bottom-center", "bottom-right", "center-left", "center", "center-right", "top-left", "top-center", "top-right"]);
  const REASON = {
    font: "Proportional and fixed Eagle fonts are drawn in the vector font.",
    style: "Dashed and dotted Eagle line styles are drawn solid.",
    cap: "Flat Eagle line ends are drawn round."
  };
  const vectorAlways = root => kids(path(root, "eagle", "drawing", "settings"), "setting").some(s => s.attrs.alwaysvectorfont === "yes");
  const isVector = (a, always) => always || a.font === "vector";
  function textStyle(a, always, defaultSize) {
    const rot = rotOf(a.rot), out = {upright: !rot.spin, mirrored: rot.mirror};
    if (isVector(a, always)) out.width = r4(num(a.size, defaultSize) * num(a.ratio, 8) / 100);
    if (ALIGN.has(a.align) && a.align !== "bottom-left") out.justify = a.align.replace(/^center-/, "middle-");
    if (a.distance != null) out.lineSpacing = r4(1 + num(a.distance, 50) / 100);
    return out;
  }
  const fontApprox = (a, always) => isVector(a, always) ? undefined : REASON.font;
  // A board text's Waffle angle. Eagle turns a text and then mirrors it, as it places an element;
  // Waffle reflects a mirrored text's glyphs before turning it, so a mirrored text turns the other way.
  const boardTextAngle = r => r4(norm(r.mirror ? r.angle : -r.angle));

  function wireCoordinates(a) {
    const coords = [a.x1, a.y1, a.x2, a.y2].map(value => value?.trim() ? length(value) : NaN);
    return coords.every(Number.isFinite) ? coords : null;
  }
  // Wire with optional curve -> points in Waffle axes.
  function wirePoints(a, mapping = p => flip(p[0], p[1])) {
    const coords = wireCoordinates(a);
    if (!coords) throw Error("Invalid Eagle wire coordinates.");
    const [x1, y1, x2, y2] = coords, p1 = [x1, y1], p2 = [x2, y2], curve = num(a.curve);
    const pts = curve ? G().arcByAngle(p1, p2, curve) : [p1, p2];
    F().spend(pts.length);
    return pts.map(mapping);
  }
  // A drawn wire: a curved one keeps the circular arc of its chord and curve (model.js pathArc, as the
  // saved project holds it: fileArc), placed by `mapping` and sampled once through its exact middle. The
  // middle is not rounded to the file grid: on a small arc that moves the centre and the sweep written back.
  // mapping flips EAGLE's Y-up axes, and X too for a mirrored package, which turns the arc the other way.
  function drawnPath(a, mapping = p => flip(p[0], p[1])) {
    const coords = wireCoordinates(a);
    if (!coords) throw Error("Invalid Eagle wire coordinates.");
    const [x1, y1, x2, y2] = coords, curve = num(a.curve), [p, q] = [[x1, y1], [x2, y2]].map(mapping);
    if (!curve) return {points: [p, q]};
    const o = mapping([0, 0]), u = mapping([1, 0]), v = mapping([0, 1]), turn = (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]) < 0 ? 1 : -1;
    const arc = G().arcFromChord(p, q, turn * curve);
    if (!arc) return {points: [p, q]};
    const mid = (arc.start + arc.end) / 2 * Math.PI / 180, m = [arc.c[0] + arc.r * Math.cos(mid), arc.c[1] - arc.r * Math.sin(mid)];
    return {points: G().arc3(p, m, q), arc: A.fileArc(arc)};
  }
  // A copper wire as a track: a curved one keeps its circular arc (model.js, the Board Shape
  // convention: degrees counter-clockwise on screen, which are Eagle's own), with the polyline
  // projection that polygon-only tools read. Eagle's curve turns counter-clockwise from x1, y1.
  function trackPath(a) {
    const coords = wireCoordinates(a);
    if (!coords) throw Error("Invalid Eagle wire coordinates.");
    const [x1, y1, x2, y2] = coords, arc = G().arcFromChord([x1, -y1], [x2, -y2], num(a.curve));
    if (!arc) return {points: wirePoints(a)};
    const points = A.arcProjection(arc);
    F().spend(points.length);
    points[0] = [x1, -y1 + 0]; points[points.length - 1] = [x2, -y2 + 0];
    return {points, arc: A.fileArc(arc)};
  }
  // A Dimension-layer wire as a board edge: true arcs stay arcs with an exact analytical midpoint
  // (avoiding r4 midpoint rounding, which shifts small-radius centres and sweeps across round-trips).
  function edgeOf(a, mapping = p => [p[0], -p[1]]) {
    const coords = wireCoordinates(a);
    if (!coords) throw Error("Invalid Eagle wire coordinates.");
    const [x1, y1, x2, y2] = coords, curve = num(a.curve), p = mapping([x1, y1]), q = mapping([x2, y2]);
    if (!curve) return {kind: "line", a: p, b: q};
    const o = mapping([0, 0]), u = mapping([1, 0]), v = mapping([0, 1]), turn = (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]) < 0 ? 1 : -1;
    const arc = G().arcFromChord(p, q, turn * curve);
    if (!arc) return {kind: "line", a: p, b: q};
    const mid = (arc.start + arc.end) / 2 * Math.PI / 180;
    return {kind: "arc", a: p, m: [arc.c[0] + arc.r * Math.cos(mid), arc.c[1] - arc.r * Math.sin(mid)], b: q};
  }
  function polygonPoints(el, mapping = p => flip(p[0], p[1])) {
    const v = kids(el, "vertex"), out = [];
    for (let i = 0; i < v.length; i++) {
      const a = [num(v[i].attrs.x), num(v[i].attrs.y)], b = [num(v[(i + 1) % v.length].attrs.x), num(v[(i + 1) % v.length].attrs.y)], c = num(v[i].attrs.curve);
      const seg = c ? G().arcByAngle(a, b, c) : [a, b];
      out.push(...seg.slice(0, -1));
    }
    F().spend(out.length);
    return out.map(mapping);
  }
  // export-eagle.js writes pins every gate shares to a pin-only power gate (addlevel request)
  // placed exactly on another gate of the same part. Such a gate imports as shared pins, not as a
  // gate of its own: per device set, every instance of it must sit on another gate of its part.
  function sharedPowerGates(sheets, parts, lib) {
    const candidates = new Map();
    for (const sheet of sheets) {
      const instances = kids(kid(sheet, "instances"), "instance"), pose = i => [i.attrs.part, num(i.attrs.x), num(i.attrs.y), i.attrs.rot || "R0"].join("\u001f");
      const gatesAt = new Map();
      for (const i of instances) {
        if (!gatesAt.has(pose(i))) gatesAt.set(pose(i), new Set());
        gatesAt.get(pose(i)).add(i.attrs.gate);
      }
      for (const i of instances) {
        const part = parts.get(i.attrs.part)?.attrs, library = part && lib(part.library, part.library_urn), set = library?.devicesets.get(part.deviceset);
        const gateList = kids(kid(set, "gates"), "gate"), gate = gateList.find(g => g.attrs.name === i.attrs.gate);
        const sym = gate && library.symbols.get(gate.attrs.symbol);
        if (gate?.attrs.addlevel !== "request" || gateList.length < 3 || !sym?.children.length || !sym.children.every(c => c.name === "pin")) continue;
        if (!candidates.has(set)) candidates.set(set, new Map());
        const onGate = [...gatesAt.get(pose(i))].some(name => name !== i.attrs.gate), seen = candidates.get(set);
        seen.set(gate.attrs.name, (seen.get(gate.attrs.name) ?? true) && onGate);
      }
    }
    const shared = new Map();
    for (const [set, seen] of candidates) if (seen.size === 1 && [...seen.values()][0]) shared.set(set, [...seen.keys()][0]);
    return shared;
  }
  function libraries(drawingEl) {
    const libs = new Map();
    for (const lib of kids(path(drawingEl, "libraries"), "library")) {
      const key = lib.attrs.name + "\u001f" + (lib.attrs.urn || "");
      const entry = {packages: new Map(), symbols: new Map(), devicesets: new Map()};
      for (const p of kids(kid(lib, "packages"), "package")) entry.packages.set(p.attrs.name, p);
      for (const s of kids(kid(lib, "symbols"), "symbol")) entry.symbols.set(s.attrs.name, s);
      for (const d of kids(kid(lib, "devicesets"), "deviceset")) entry.devicesets.set(d.attrs.name, d);
      libs.set(key, entry);
      if (!libs.has(lib.attrs.name + "\u001f")) libs.set(lib.attrs.name + "\u001f", entry);
    }
    return (name, urn) => libs.get(name + "\u001f" + (urn || "")) || libs.get(name + "\u001f");
  }

  // Normally closed solder jumpers (SparkFun JUMPER-*_NC_TRACE, Adafruit SOLDERJUMPER_CLOSED…):
  // package copper on a copper layer (a trace, rectangle, polygon or bridge pad) that joins two
  // or more of the pads in `real`. Returns the joined pad groups (they import as net ties) and
  // the bridge pads that join them. Only jumper-like packages count, so a connector or sensor
  // whose pads share copper on purpose is not a tie.
  const JUMPER = /JUMP|SOLDER.?J|^SJ|BRIDGE|NET.?TIE|CLOSED|[_-]NC\b|NC_TRACE/i;
  // `pins` (schematic): pad lists of one pin each; a tie must join pads of two or more pins.
  function copperTies(pkg, real, names = [], pins = null) {
    const out = Object.assign([], {bridgePads: new Set()});
    if (!pkg || ![pkg.attrs.name, ...names].some(n => JUMPER.test(n || ""))) return out;
    const copper = e => e.attrs.layer === "1" || e.attrs.layer === "16", pads = [], bridges = [], box = pts => {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    };
    for (const e of pkg.children) {
      const a = e.attrs;
      if (e.name === "smd" && copper(e) || e.name === "pad") {
        const turned = Math.round(rotOf(a.rot).angle / 90) % 2 !== 0, w = e.name === "pad" ? num(a.diameter, num(a.drill, .8) * 1.6) : dimension(turned ? a.dy : a.dx), h = e.name === "pad" ? w : dimension(turned ? a.dx : a.dy);
        const b = [num(a.x) - w / 2, num(a.y) - h / 2, num(a.x) + w / 2, num(a.y) + h / 2];
        if (real.has(a.name)) pads.push({name: a.name, b}); else bridges.push(Object.assign(b, {pad: a.name}));
      } else if (copper(e) && e.name === "rectangle") bridges.push(box(rectCorners(a)));
      else if (copper(e) && e.name === "wire") {
        const coords = wireCoordinates(a);
        if (!coords) continue;
        const [x1, y1, x2, y2] = coords, r = dimension(a.width) / 2, b = box([[x1, y1], [x2, y2]]);
        bridges.push([b[0] - r, b[1] - r, b[2] + r, b[3] + r]);
      }
      else if (copper(e) && e.name === "polygon") { const v = kids(e, "vertex").map(q => [num(q.attrs.x), num(q.attrs.y)]); if (v.length > 2) { const r = num(a.width) / 2, b = box(v); bridges.push([b[0] - r, b[1] - r, b[2] + r, b[3] + r]); } }
    }
    const meet = (a, b) => a[0] <= b[2] + 1e-3 && b[0] <= a[2] + 1e-3 && a[1] <= b[3] + 1e-3 && b[1] <= a[3] + 1e-3;
    // Pads and bridges are nodes; a bridge joins what it overlaps (a trace may be two touching halves).
    const boxes = [...pads.map(p => p.b), ...bridges], up = boxes.map((_, n) => n), root = n => { while (up[n] !== n) n = up[n] = up[up[n]]; return n; };
    for (let x = 0; x < boxes.length; x++) for (let y = Math.max(x + 1, pads.length); y < boxes.length; y++) if (meet(boxes[x], boxes[y])) up[root(y)] = root(x);
    bridges.forEach((b, n) => { if (b.pad && pads.filter((_, k) => root(k) === root(pads.length + n)).length > 1) out.bridgePads.add(b.pad); });
    const groups = new Map(), pinOf = n => pins ? pins.findIndex(l => l.includes(n)) : n;
    pads.forEach((p, n) => { const r = root(n); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(p.name); });
    out.push(...[...groups.values()].filter(g => new Set(g.map(pinOf)).size > 1));
    return out;
  }

  // Library identity: the managed library a package, symbol or device set came from.
  function libraryNotes(host, notes) {
    const own = host.name === "library" && [host, ...["packages", "packages3d", "symbols", "devicesets"].flatMap(k => kid(host, k)?.children || [])];
    if (own ? own.some(e => e.name === "package3d" || ["urn", "library_version", "locally_modified"].some(k => e.attrs[k])) : kids(kid(host, "libraries"), "library").length)
      notes.add("Eagle library names, URNs, versions, local-modification flags and 3D package links are not kept; each definition holds its own copy of the package or symbol");
  }

  // ------------------------------------------------------------ schematics
  const DIRECTION = {in: 0, io: 1, out: 2, oc: 3, pas: 4, hiz: 5, nc: 4, pwr: 7, sup: 7};
  const PIN_LENGTH = {point: 0, short: 2.54, middle: 5.08, long: 7.62};
  const SHEET_LAYERS = new Set([91, 92, 94, 95, 96, 97, 98]);
  const pinLabel = s => String(s || "").replace(/@.*$/, "");
  const REASON_SCH = {
    swap: "Pin swap levels are not kept.",
    field: "The part's name and value text style (size, layer, ratio, alignment, rotation) is not kept.",
    ratio: "Text stroke ratio is not kept.", align: "Text alignment is not kept.", rot: "Text rotation is not kept.",
    guide: "Guide-layer text (not printed by Eagle) imports as ordinary sheet text.",
    xref: "Cross-reference labels import as plain net labels.",
    netClass: "Schematic net classes are not kept.",
    addlevel: "Gate add levels (must, can, request, always) are not kept.", gateSwap: "Gate swap levels are not kept.",
    route: "route=any (any one of the pads may carry the connection) is not kept.",
    constant: "constant=yes (a part may not change this attribute's value) is not kept.",
    place: "A library definition holds no text for a part's name and value. The position and style of this text are not kept.",
    uservalue: "The device set's user-value flag (each part must be given its own value) is not kept."
  };
  // The name of a device: in the name of its set, ? is the place of the device's name and * of the technology's.
  // Without them the device's name follows the set's, and the technology comes last.
  const deviceName = (set, device, tech) => (set.includes("?") ? set : set + "?").replace(/[?*]/g, c => c === "?" ? device : tech) + (tech && !set.includes("*") ? " " + tech : "");
  const SYMBOL_NAMES = "Eagle symbol names are not kept; each definition is named after its device";
  const GATE_OFFSETS = "Eagle gate offsets (where a gate is placed when its device is added) are not kept";
  const constant = at => yesno(at.attrs.constant) ? REASON_SCH.constant : undefined;
  const gateReason = g => [g.attrs.addlevel && g.attrs.addlevel !== "next" ? REASON_SCH.addlevel : undefined, g.attrs.swaplevel && g.attrs.swaplevel !== "0" ? REASON_SCH.gateSwap : undefined].filter(Boolean).join(" ") || undefined;
  // Approximations of a schematic text's style: Waffle's schematic text has a size and an angle.
  function schTextApprox(a, always, angleKept) {
    const out = [fontApprox(a, always)];
    if (a.ratio != null && isVector(a, always) && num(a.ratio) !== 8) out.push(REASON_SCH.ratio);
    if (a.align && a.align !== "bottom-left") out.push(REASON_SCH.align);
    if (!angleKept && rotOf(a.rot).angle) out.push(REASON_SCH.rot);
    return out.filter(Boolean).join(" ") || undefined;
  }
  // Pin function: dot is an inversion bubble, clk a clock wedge (drawn by Waffle.pinArt).
  const PIN_FUNCTION = {dot: {inverted: true}, clk: {clock: true}, dotclk: {inverted: true, clock: true}};
  // The name Eagle prints beside a horizontal pin whose name shows, drawn as symbol text at the body end
  // `inner` of the pin. The exporter matches it to leave it to EAGLE.
  function pinNameText(pin, inner) {
    const dx = Math.sign(r4(inner[0] - pin.x)), size = 1.778 * .8, w = String(pin.name).length * size * .6;
    return !pin.hideName && pin.name && dx ? {kind: "text", x: r4(dx > 0 ? inner[0] + .6 : inner[0] - .6 - w), y: r4(inner[1] + size * .35), text: pin.name, size, style: "body", pinNameText: true} : null;
  }
  function symbolGeometry(sym, mirror, pinNumber, notes, morePads = () => [], evidence, always = false) {
    const mx = mirror ? -1 : 1, map = p => [r4(mx * p[0]), r4(-p[1])], shapes = [], pins = [], fields = {};
    for (const e of sym.children) {
      const a = e.attrs, width = num(a.width, .254), shapeStart = shapes.length, pinStart = pins.length;
      if (e.name === "wire") F().guard(notes, () =>
        shapes.push({kind: "path", style: "body", points: wirePoints(a, map), closed: false, fill: false, width}));
      else if (e.name === "rectangle") {
        const c = rectCorners(a);
        shapes.push({kind: "path", style: "body", points: [...c, c[0]].map(map), closed: true, fill: true, width: 0});
      } else if (e.name === "circle") shapes.push({kind: "circle", style: "body", x: map([num(a.x), num(a.y)])[0], y: map([num(a.x), num(a.y)])[1], ...circleSize(a, .254)});
      else if (e.name === "polygon") { const p = polygonPoints(e, map); if (p.length >= 3) shapes.push({kind: "path", style: "body", points: [...p, p[0]], closed: true, fill: true, width}); }
      else if (e.name === "text") {
        const t = e.text.trim(), p = map([num(a.x), num(a.y)]);
        if (/^>NAME$/i.test(t)) fields.ref = p;
        else if (/^>VALUE$/i.test(t)) fields.value = p;
        else if (t && !t.startsWith(">")) shapes.push({kind: "text", x: p[0], y: p[1], text: t, size: num(a.size, 1.778), style: "body"});
      } else if (e.name === "pin") {
        const c = [num(a.x), num(a.y)], r = rotOf(a.rot).angle * Math.PI / 180, len = Object.hasOwn(PIN_LENGTH, a.length || "long") ? PIN_LENGTH[a.length || "long"] : 7.62;
        const body = [c[0] + len * Math.cos(r), c[1] + len * Math.sin(r)], hot = map(c), inner = map(body);
        const number = pinNumber(a.name), name = pinLabel(a.name), vis = a.visible || "both", fn = Object.hasOwn(PIN_FUNCTION, a.function) ? PIN_FUNCTION[a.function] : {};
        // The pin points from the body to its connection point: its orientation and length are the
        // symbol editor's (library-panel.js), and its line, bubble and wedge are the shared pin art.
        const dir = [Math.round(Math.cos(r)) * mx, -Math.round(Math.sin(r))].map(v => -v + 0), orientation = dir[0] < 0 ? "left" : dir[0] > 0 ? "right" : dir[1] < 0 ? "up" : "down";
        // visible: which of the pin name and the pad number Eagle shows; nc is a pin left unconnected on purpose.
        pins.push({x: hot[0], y: hot[1], number, name, hidden: false, electrical: Object.hasOwn(DIRECTION, a.direction || "io") ? DIRECTION[a.direction || "io"] : 1, orientation, length: len,
          ...(vis === "off" || vis === "pad") && {hideName: true}, ...(vis === "off" || vis === "pin") && {hideNumber: true}, ...a.direction === "nc" && {noConnect: true}, ...fn});
        // A pin that connects several pads (connect pad="10 33") gets a stacked pin per extra pad.
        for (const pad of morePads(a.name)) pins.push({...pins.at(-1), number: pad});
        if (len > 0) shapes.push(...A.pinArt(pins[pinStart], dir, len));
        const label = pinNameText(pins[pinStart], inner);
        if (label) shapes.push(label);
      } else if (e.name === "frame") {
        const x1 = num(a.x1), y1 = num(a.y1), x2 = num(a.x2), y2 = num(a.y2);
        shapes.push({kind: "path", style: "body", points: [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]].map(map), closed: true, fill: false, width: .254});
      }
      if (evidence) {
        const target = pins[pinStart] || shapes[shapeStart];
        const reasons = [graphicApprox(e), e.name === "pin" && a.swaplevel && a.swaplevel !== "0" ? REASON_SCH.swap : undefined, e.name === "text" && target ? schTextApprox(a, always, false) : undefined];
        if (target) evidence.use(e, target, reasons.filter(Boolean).join(" ") || undefined);
        else if (e.name === "text" && /^>(NAME|VALUE)$/i.test(e.text.trim())) evidence.use(e, null, a.size != null || a.ratio != null || a.align || a.rot || !isVector(a, always) ? REASON_SCH.field : undefined);
        if (e.name === "polygon" && target) for (const v of kids(e, "vertex")) evidence.use(v, target, num(v.attrs.curve) ? "Curve sampled into polygon vertices." : undefined);
      }
    }
    if (!pins.length && !shapes.length) notes.add("Empty symbols omitted");
    return {shapes, pins, fields};
  }
  function readSchematic(name, root, evidence) {
    const notes = F().notebook(), defs = F().definitions(), drawing = path(root, "eagle", "drawing"), sch = kid(drawing, "schematic");
    if (!sch) throw Error("This Eagle file contains no schematic.");
    const lib = libraries(sch), parts = new Map(), always = vectorAlways(root);
    for (const p of kids(kid(sch, "parts"), "part")) parts.set(p.attrs.name, p);
    libraryNotes(sch, notes);
    if (sch.attrs.xreflabel != null || sch.attrs.xrefpart != null) notes.add("Eagle cross-reference label and part formats (xreflabel, xrefpart) are not kept");
    if (kids(kid(sch, "libraries"), "library").some(l => kids(kid(l, "symbols"), "symbol").length)) notes.add(SYMBOL_NAMES);
    const gates = kids(kid(sch, "libraries"), "library").flatMap(l => kids(kid(l, "devicesets"), "deviceset").flatMap(d => kids(kid(d, "gates"), "gate")));
    if (gates.some(g => num(g.attrs.x) || num(g.attrs.y))) notes.add(GATE_OFFSETS);
    const sheets = kids(kid(sch, "sheets"), "sheet"), documents = [], base = F().stem(name);
    // The net each pin reference sits on, on any sheet: supply parts take the name of their net.
    const pinNet = new Map();
    for (const s of sheets) for (const net of kids(kid(s, "nets"), "net")) for (const seg of kids(net, "segment"))
      for (const pr of kids(seg, "pinref")) pinNet.set(pr.attrs.part + "\u001f" + pr.attrs.gate + "\u001f" + pr.attrs.pin, net.attrs.name);
    const gateDefs = new Map(), sharedGates = sharedPowerGates(sheets, parts, lib);
    // Eagle joins a power pin (direction pwr) that no net references to the net named after the pin
    // (GND@1 and GND@2 both join GND), shown or not; a pin wired to a net keeps that net. As the KiCad
    // importer does for hidden power inputs, a zero-length named wire on the pin makes the join explicit.
    // gate names the gate whose pins symPins are; frame is the placed item they are drawn on.
    const implicit = [], placedGates = new Map(), powerPins = new Set(), sheetContacts = new Map(), wireSource = new Map();
    const powerJoins = (doc, inst, gate, symPins, frame) => {
      for (const pin of symPins) if (pin.attrs.direction === "pwr" && !pinNet.has(inst.attrs.part + "\u001f" + gate + "\u001f" + pin.attrs.name))
        implicit.push({doc, inst, pin: pin.attrs.name, at: A.world([num(pin.attrs.x), -num(pin.attrs.y)], frame).map(r4), net: pinLabel(pin.attrs.name)});
    };
    sheets.forEach((sheet, index) => {
      const doc = A.sheet("schematic", sheets.length > 1 ? base + " " + (index + 1) : base);
      doc.sourceName = name; doc.grid = 2.54;
      evidence?.use(sheet, doc);
      const pinAt = new Map(), supplied = new Set(), contacts = [];
      sheetContacts.set(doc, contacts);
      for (const inst of kids(kid(sheet, "instances"), "instance")) F().guard(notes, () => {
        const a = inst.attrs, sourcePart = parts.get(a.part), part = sourcePart?.attrs;
        if (!part) { evidence?.drop(inst, "The instance refers to a missing part."); notes.add("Instances of unknown parts omitted"); return; }
        const library = lib(part.library, part.library_urn), set = library?.devicesets.get(part.deviceset);
        const gate = kids(kid(set, "gates"), "gate").find(g => g.attrs.name === a.gate), sym = library?.symbols.get(gate?.attrs.symbol);
        if (!sym) { evidence?.drop(inst, "The referenced library symbol is missing."); notes.add("Instances whose library symbol is missing omitted"); return; }
        if (!placedGates.has(a.part)) placedGates.set(a.part, new Set());
        placedGates.get(a.part).add(a.gate);
        const device = kids(kid(set, "devices"), "device").find(d => (d.attrs.name || "") === (part.device || ""));
        const padLists = new Map(kids(kid(device, "connects"), "connect").map(c => [c.attrs.gate + "\u001f" + c.attrs.pin, String(c.attrs.pad || "").trim().split(/\s+/).filter(Boolean)]));
        const connects = new Map([...padLists].map(([k, v]) => [k, v[0] || ""]));
        // Eagle turns an instance by θ and then mirrors it (MR90 = rotate 90°, then mirror X).
        // Waffle mirrors local X and then rotates, so a mirrored instance turns the other way.
        const rot = rotOf(a.rot), x = num(a.x), y = -num(a.y), angle = r4(norm(rot.mirror ? rot.angle : -rot.angle));
        const symPins = kids(sym, "pin"), sharedGate = sharedGates.get(set);
        if (a.gate === sharedGate) {
          // The power gate sits on another gate of its part: its pins are that gate's shared pins.
          const at = {x: r4(x), y: r4(y), angle, ...(rot.mirror ? {mirror: true} : {})};
          for (const pin of symPins) pinAt.set(a.part + "\u001f" + a.gate + "\u001f" + pin.attrs.name, A.world([num(pin.attrs.x), -num(pin.attrs.y)], at).map(r4));
          for (const pin of symPins) if (pin.attrs.direction === "pwr") powerPins.add(a.part + "\u001f" + a.gate + "\u001f" + pin.attrs.name);
          powerJoins(doc, inst, a.gate, symPins, at);
          evidence?.use(inst, null, "The power gate is placed on another gate of its part, so its pins import as pins every gate shares.");
          return;
        }
        const supply = !device?.attrs.package && symPins.length > 0 && symPins.every(p => p.attrs.direction === "sup");
        if (supply) {
          const pin = symPins[0], net = pinNet.get(a.part + "\u001f" + a.gate + "\u001f" + pin.attrs.name) || pinLabel(pin.attrs.name);
          const local = [(rot.mirror ? -1 : 1) * num(pin.attrs.x), -num(pin.attrs.y)], at = A.world(local, {x, y, angle}).map(r4);
          const style = /gnd|vss|ground/i.test(net) ? "gnd" : /earth|chassis/i.test(net) ? "earth" : "bar";
          // A supply pin points from its connection towards the symbol body.
          const base = pin.attrs.length === "point" ? (style === "bar" ? 1 : 3) : ((Math.round(rotOf(pin.attrs.rot).angle / 90) % 4) + 4) % 4;
          // Rotate the pin direction by θ, then mirror X (right and left swap).
          const turned = ((base + Math.round(rot.angle / 90)) % 4 + 4) % 4;
          doc.items.push({id: A.id(), kind: "power", x: at[0], y: at[1], text: net, style, direction: rot.mirror ? (6 - turned) % 4 : turned});
          if (evidence) {
            evidence.produced(inst, doc, doc.items.length - 1);
            for (const record of [inst, sourcePart, sym, gate, set, device, pin]) evidence.use(record, doc.items.at(-1), "Supply symbol represented by a native power port.");
          }
          supplied.add(a.part + "\u001f" + a.gate);
          return;
        }
        // One definition per device: each gate's symbol becomes gate n (part n), drawn
        // in the gate's own frame; the placed instance names its gate with item.unit.
        // A shared power gate (sharedPowerGates) is no gate of its own: its pins belong to every gate.
        const allGates = kids(kid(set, "gates"), "gate"), gateList = allGates.filter(g => g.attrs.name !== sharedGate);
        const gates = gateList.length, unit = Math.max(1, gateList.findIndex(g => g.attrs.name === a.gate) + 1);
        const ref = a.part, fullName = deviceName(part.deviceset, part.device || "", part.technology || ""), value = part.value ?? (yesno(set.attrs.uservalue) ? "" : fullName);
        // The chosen technology's attributes are the device's parameters; the part's own attribute
        // rows set or override values for this placement. NAME, VALUE, PART and GATE are placeholders.
        const technology = kids(kid(device, "technologies"), "technology").find(t => (t.attrs.name || "") === (part.technology || ""));
        const attributes = node => Object.fromEntries(kids(node, "attribute").filter(at => at.attrs.name && at.attrs.value != null && !PLACEHOLDERS.has(at.attrs.name.toUpperCase())).map(at => [at.attrs.name, at.attrs.value]));
        const deviceParameters = attributes(technology), partParameters = attributes(sourcePart);
        for (const k of Object.keys(partParameters)) if (deviceParameters[k] === partParameters[k]) delete partParameters[k];
        const key = JSON.stringify([part.library, part.library_urn || "", part.deviceset, part.device || "", device?.attrs.package || "", part.technology || ""]);
        let entry = gateDefs.get(key);
        if (!entry) {
          const symbol = {shapes: [], pins: []}, fields = [];
          const connectSources = evidence && new Map(kids(kid(device, "connects"), "connect").map(c => [c.attrs.gate + "\u001f" + c.attrs.pin, c]));
          allGates.forEach(g => {
            const gs = library.symbols.get(g.attrs.symbol), shared = g.attrs.name === sharedGate, i = gateList.indexOf(g);
            if (!gs) return;
            const pinNumber = n => {
              const key = g.attrs.name + "\u001f" + n, number = connects.get(key);
              if (number && connectSources) evidence.use(connectSources.get(key), null, connectSources.get(key).attrs.route === "any" ? REASON_SCH.route : undefined);
              return number || pinLabel(n);
            };
            const geo = symbolGeometry(gs, false, pinNumber, notes, n => (padLists.get(g.attrs.name + "\u001f" + n) || []).slice(1), evidence, always), tag = gates > 1 && !shared ? {part: i + 1} : {};
            for (const sh of geo.shapes) symbol.shapes.push(Object.assign(sh, tag));
            for (const pin of geo.pins) symbol.pins.push(Object.assign(pin, tag));
            evidence?.use(g, null, shared ? "The power gate's pins are shared by every gate." : gateReason(g));
            evidence?.use(gs);
            if (!shared) fields[i + 1] = geo.fields;
          });
          if (gates > 1) symbol.parts = gates;
          // Two technologies of one device are two definitions, and their names tell them apart.
          const def = defs.add({id: A.id(), name: fullName, category: "Eagle symbols",
            prefix: set.attrs.prefix || ref.replace(/\d+$/, "") || "U", value, symbol, footprintName: device?.attrs.package || "", parameters: deviceParameters, sourceName: name}, key);
          const ties = copperTies(library.packages.get(device?.attrs.package), new Set([...padLists.values()].flat()), [part.deviceset], [...padLists.values()]);
          if (ties.length && !symbol.netTie) { symbol.netTie = true; symbol.netTieGroups = ties.map(g => g.slice()); notes.add("Normally closed solder jumpers import as net ties"); }
          gateDefs.set(key, entry = {def, fields});
        }
        const item = {id: A.id(), kind: "part", def: entry.def.id, ref, value, link: "eagle-" + ref, pinNets: {}, x: r4(x), y: r4(y), angle};
        if (Object.keys(partParameters).length) item.parameters = partParameters;
        if (rot.mirror) item.mirror = true;
        for (const pin of symPins) pinAt.set(a.part + "\u001f" + a.gate + "\u001f" + pin.attrs.name, A.world([num(pin.attrs.x), -num(pin.attrs.y)], item).map(r4));
        for (const pin of symPins) if (pin.attrs.direction === "pwr") powerPins.add(a.part + "\u001f" + a.gate + "\u001f" + pin.attrs.name);
        powerJoins(doc, inst, a.gate, symPins, item);
        // Shared pins are on every gate, so each gate joins them, as the KiCad importer does on every unit.
        const sharedSym = sharedGate && library.symbols.get(allGates.find(g => g.attrs.name === sharedGate)?.attrs.symbol);
        if (sharedSym) powerJoins(doc, inst, sharedGate, kids(sharedSym, "pin"), item);
        if (gates > 1) item.unit = unit;
        const f = entry.fields[gates > 1 ? unit : 1] || {};
        if (f.ref) item.refAt = f.ref;
        if (f.value) item.valueAt = f.value;
        for (const at of kids(inst, "attribute")) {
          const q = A.rotate([num(at.attrs.x) - x, -num(at.attrs.y) - y], -angle), local = (rot.mirror ? [-q[0], q[1]] : q).map(r4);
          if (at.attrs.name === "NAME") { item.refAt = local; if (at.attrs.display === "off") item.showRef = false; }
          if (at.attrs.name === "VALUE") { item.valueAt = local; if (at.attrs.display === "off") item.showValue = false; }
        }
        // EAGLE shows a part's name and value only through its symbol's >NAME and >VALUE texts or its
        // smashed attributes: a gate with neither shows none (a drawing frame has no name).
        if (!item.refAt) item.showRef = false;
        if (!item.valueAt) item.showValue = false;
        doc.items.push(item);
        if (evidence) {
          evidence.produced(inst, doc, doc.items.length - 1);
          for (const record of [inst, sourcePart, gate, set, device, technology]) if (record) evidence.use(record, item, record === set && yesno(set.attrs.uservalue) ? REASON_SCH.uservalue : undefined);
          for (const at of [...kids(technology, "attribute"), ...kids(sourcePart, "attribute")]) evidence.use(at, item, constant(at));
          const styled = t => ["size", "layer", "ratio", "font", "rot", "align"].some(k => t[k] != null);
          for (const at of kids(inst, "attribute")) if (at.attrs.name === "NAME" || at.attrs.name === "VALUE") evidence.use(at, item, styled(at.attrs) ? REASON_SCH.field : undefined);
        }
      });
      // The net each pin is on in the file: the one whose segment names it, the one a power pin on no
      // segment joins, or none (a name no net has).
      for (const [k, at] of pinAt) contacts.push({at, net: pinNet.get(k) ?? (powerPins.has(k) ? pinLabel(k.split("\u001f")[2]) : "\u0000" + k), pin: true});
      for (const net of kids(kid(sheet, "nets"), "net")) {
        const netName = net.attrs.name || "";
        for (const seg of kids(net, "segment")) {
          const wires = [], sourceWires = kids(seg, "wire"), first = doc.items.length;
          if (evidence) for (const pr of kids(seg, "pinref")) {
            const key = pr.attrs.part + "\u001f" + pr.attrs.gate;
            if (pinAt.has(key + "\u001f" + pr.attrs.pin) || supplied.has(key)) evidence.use(pr, null, "Pin membership is represented by named nets and native connectivity.");
          }
          for (const w of sourceWires) F().guard(notes, () => {
            const points = wirePoints(w.attrs);
            wires.push(points);
            doc.items.push({id: A.id(), kind: "wire", points, ...(netName ? {net: netName} : {}), ...num(w.attrs.width) > 0 && {width: num(w.attrs.width)}});
            evidence?.use(w, doc.items.at(-1), graphicApprox(w));
            evidence?.produced(w, doc, doc.items.length - 1);
            wireSource.set(doc.items.at(-1), w);
          });
          // Pins that touch pins (no wire) still name their net: a zero-length named wire on the
          // first pin makes the name explicit, as Eagle's netlist and the board's signal have it.
          if (!sourceWires.length && netName && !kids(seg, "pinref").some(pr => supplied.has(pr.attrs.part + "\u001f" + pr.attrs.gate))) {
            const at = kids(seg, "pinref").map(pr => pinAt.get(pr.attrs.part + "\u001f" + pr.attrs.gate + "\u001f" + pr.attrs.pin)).find(Boolean);
            if (at) { doc.items.push({id: A.id(), kind: "wire", points: [at, at.slice()], net: netName}); evidence?.produced(seg, doc, doc.items.length - 1); notes.add("Nets joined pin to pin got zero-length named wires on the pins"); }
          }
          for (const j of kids(seg, "junction")) {
            doc.items.push({id: A.id(), kind: "junction", x: r4(num(j.attrs.x)), y: r4(-num(j.attrs.y))});
            contacts.push({at: [doc.items.at(-1).x, doc.items.at(-1).y], net: netName});
            evidence?.use(j, doc.items.at(-1));
            evidence?.produced(j, doc, doc.items.length - 1);
          }
          for (const l of kids(seg, "label")) {
            // A label names its segment; place it on the nearest wire.
            const p = [num(l.attrs.x), -num(l.attrs.y)];
            let best = p, d = Infinity;
            for (const w of wires) for (let k = 1; k < w.length; k++) {
              const q = WaffleGeometry.projectPointOnSegment(p, w[k - 1], w[k]), dd = Math.hypot(q[0] - p[0], q[1] - p[1]);
              if (dd < d) { d = dd; best = q; }
            }
            const rot = rotOf(l.attrs.rot);
            doc.items.push({id: A.id(), kind: "netlabel", x: r4(best[0]), y: r4(best[1]), text: netName, angle: r4(norm(-rot.angle)), size: num(l.attrs.size, 1.778)});
            evidence?.produced(l, doc, doc.items.length - 1);
            evidence?.use(l, doc.items.at(-1), [Number.isFinite(d) && d > 1e-4 ? "Label moved onto the nearest wire." : undefined, yesno(l.attrs.xref) ? REASON_SCH.xref : undefined,
              schTextApprox(l.attrs, always, true)].filter(Boolean).join(" ") || undefined);
          }
          if (doc.items.length > first) { evidence?.use(seg); evidence?.use(net, null, net.attrs.class && net.attrs.class !== "0" ? REASON_SCH.netClass : undefined); }
        }
      }
      for (const bus of kids(kid(sheet, "busses"), "bus")) for (const seg of kids(bus, "segment")) for (const w of kids(seg, "wire")) F().guard(notes, () => {
        doc.items.push({id: A.id(), kind: "bus", points: wirePoints(w.attrs), ...num(w.attrs.width) > 0 && {width: num(w.attrs.width)}});
        evidence?.use(w, doc.items.at(-1), graphicApprox(w));
        evidence?.produced(w, doc, doc.items.length - 1);
        evidence?.use(seg); evidence?.use(bus, null, "Bus geometry imported without its Eagle member declaration.");
      });
      for (const e of kid(sheet, "plain")?.children || []) {
        const a = e.attrs, first = doc.items.length;
        if (e.name === "wire") F().guard(notes, () =>
          doc.items.push({id: A.id(), kind: "graphic", points: wirePoints(a), width: num(a.width, .1524)}));
        else if (e.name === "text" && e.text.trim()) doc.items.push({id: A.id(), kind: "label", x: r4(num(a.x)), y: r4(-num(a.y)), text: e.text.trim(), angle: r4(norm(-rotOf(a.rot).angle)), size: num(a.size, 1.778)});
        else if (e.name === "frame" || e.name === "rectangle") {
          const c = e.name === "rectangle" ? rectCorners(a) : [[num(a.x1), num(a.y1)], [num(a.x2), num(a.y1)], [num(a.x2), num(a.y2)], [num(a.x1), num(a.y2)]];
          doc.items.push({id: A.id(), kind: "graphic", points: [...c, c[0]].map(p => flip(...p)), width: .254, closed: true, fill: e.name === "rectangle"});
        } else if (e.name === "circle") doc.items.push({id: A.id(), kind: "graphic", points: G().circlePoints([num(a.x), -num(a.y)], num(a.radius, 1)), width: num(a.width, .254)});
        else if (e.name === "polygon") { const p = polygonPoints(e); if (p.length >= 3) doc.items.push({id: A.id(), kind: "graphic", points: [...p, p[0]], width: num(a.width, .254), closed: true, fill: true}); }
        if (evidence && doc.items[first]) {
          evidence.produced(e, doc, first);
          const reasons = [e.name === "circle" ? "Circle sampled into a path." : graphicApprox(e), e.name === "text" ? schTextApprox(a, always, true) : undefined, e.name === "text" && +a.layer === 98 ? REASON_SCH.guide : undefined];
          evidence.use(e, doc.items[first], reasons.filter(Boolean).join(" ") || undefined);
          if (e.name === "polygon") for (const v of kids(e, "vertex")) evidence.use(v, doc.items[first]);
        }
      }
      doc.notes = notes.list();
      documents.push(doc);
    });
    for (const doc of documents) keepApart(doc, sheetContacts.get(doc), wireSource, evidence, notes);
    // The join takes the spelling of a net or supply that already has the name (Eagle ignores
    // case), so it is the same net on every sheet.
    const spelled = new Map();
    for (const n of [...sheets.flatMap(s => kids(kid(s, "nets"), "net").map(net => net.attrs.name || "")), ...documents.flatMap(d => d.items.filter(i => i.kind === "power").map(i => i.text))])
      if (n && !spelled.has(n.toUpperCase())) spelled.set(n.toUpperCase(), n);
    // Eagle connects by pin reference, not by where things lie, so a wire (or supply) of another net can
    // touch an unwired power pin without joining it. Here that contact would join the two nets, so such a pin
    // gets no join and the report names it. Shared pins are handled once per place: a power gate sits
    // on a gate of its part, and both name the same pins there.
    const named = new Map(), seen = new Set();
    const touched = (doc, at) => {
      if (!named.has(doc)) named.set(doc, doc.items.flatMap(i => i.kind === "wire" && i.net && i.points.length > 1 ? i.points.slice(1).map((b, k) => [i.points[k], b, i.net]) :
        i.kind === "power" ? [[[i.x, i.y], [i.x, i.y], i.text]] : []));
      return named.get(doc).filter(([a, b]) => A.nearSegment(at, a, b) < 1e-4).map(([,, n]) => n);
    };
    for (const {doc, inst, pin, at, net: label} of implicit) {
      if (!label) continue;
      const upper = label.toUpperCase();
      const net = spelled.get(upper) ?? (spelled.set(upper, label), label);
      const place = doc.id + "\u001f" + A.pointKey(at) + "\u001f" + upper;
      if (seen.has(place)) continue;
      seen.add(place);
      const hits = touched(doc, at), other = hits.find(n => n.toUpperCase() !== upper);
      if (other) {
        evidence?.use(inst, null, "Power pin " + pin + " is on no net, so Eagle joins it to " + net + ", but net " + other + " touches it there; the join would merge the two nets, so it is left out; review the connection.");
        notes.add("Unwired power pins that another net touches are not joined; the import report lists them for review");
        continue;
      }
      if (hits.length) continue;
      doc.items.push({id: A.id(), kind: "wire", points: [at, at.slice()], net, implicitNet: true});
      named.get(doc).push([at, at, net]);
      evidence?.produced(inst, doc, doc.items.length - 1);
      notes.add("Unwired power pins joined the nets named after them through zero-length named wires");
    }
    // A gate that is not placed (a power gate with add level request) has no pins on any sheet, so
    // the joins Eagle makes for its power pins have nothing to sit on. The report names them.
    // A shared power gate is joined on every placed gate of its part (above).
    for (const [ref, gatesPlaced] of placedGates) {
      const sourcePart = parts.get(ref), part = sourcePart.attrs, library = lib(part.library, part.library_urn), set = library?.devicesets.get(part.deviceset);
      for (const g of kids(kid(set, "gates"), "gate")) {
        if (gatesPlaced.has(g.attrs.name) || g.attrs.name === sharedGates.get(set)) continue;
        const power = kids(library.symbols.get(g.attrs.symbol), "pin").filter(p => p.attrs.direction === "pwr").map(p => p.attrs.name);
        if (!power.length) continue;
        evidence?.use(sourcePart, null, "Gate " + g.attrs.name + (g.attrs.addlevel ? " (add level " + g.attrs.addlevel + ")" : "") + " is not placed; Eagle joins its power pins " +
          power.join(", ") + " to the nets named after them, and the schematic does not show those connections; review them.");
        notes.add("Power pins of gates that are not placed have no schematic connection; the import report lists them for review");
      }
    }
    if (sheets.length > 1) notes.add("Each Eagle sheet became a schematic document. Nets join across sheets by name");
    const list = notes.list();
    for (const d of documents) d.notes = list.slice();
    return {documents, library: defs.list, notes: list};
  }
  // Eagle connects by net segment: a pin is on the net whose segment names it, and a wire joins only its own
  // segment. Waffle joins whatever lies on a wire. So where another net's pin, wire end, junction or tag lies
  // on a wire, the wire is cut open around it, and where two nets' wires overlap, the later wire loses the
  // overlap. Both pieces keep the net's name, which joins them as it joins any two wires of one name; a pin of
  // the net left off its wire gets a zero-length named wire. Nets compare without case, as Eagle's do.
  const APART = .254, TOUCH = 1e-4;
  function keepApart(doc, contacts, sources, evidence, notes) {
    const same = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();
    const isWire = i => i.kind === "wire" && i.net && i.points.length > 1;
    const own = new Set(); // pins of their own net on a wire that is cut
    let cut = false;
    for (let pass = 0; pass < 8; pass++) {
      const wires = doc.items.filter(isWire);
      const nodes = [...contacts, ...doc.items.flatMap(i => i.kind === "power" || i.kind === "netlabel" ? [{at: [i.x, i.y], net: i.text}] : []),
        ...wires.flatMap(w => w.points.map((at, k) => ({at, net: w.net, wire: w, k})))];
      const nodeGrid = WaffleSpatial.create(nodes, n => [n.at[0], n.at[1], n.at[0], n.at[1]], 2.54);
      let changed = false;
      const near = (a, b) => nodeGrid.query([Math.min(a[0], b[0]) - TOUCH, Math.min(a[1], b[1]) - TOUCH, Math.max(a[0], b[0]) + TOUCH, Math.max(a[1], b[1]) + TOUCH]);
      // Spans of each wire's length to remove, and what touched it there.
      const order = new Map(doc.items.map((i, k) => [i, k])), spans = new Map(), lengthAt = (w, k) => {
        let l = 0;
        for (let j = 1; j <= k; j++) l += Math.hypot(w.points[j][0] - w.points[j - 1][0], w.points[j][1] - w.points[j - 1][1]);
        return l;
      };
      const remove = (w, from, to, other) => {
        if (!spans.has(w)) spans.set(w, {cuts: [], others: new Set()});
        spans.get(w).cuts.push([from - APART, to + APART]);
        spans.get(w).others.add(String(other).startsWith("\u0000") ? "a pin on no net" : "net " + other);
      };
      for (const w of wires) {
        let at = 0;
        for (let k = 1; k < w.points.length; k++) {
          const a = w.points[k - 1], b = w.points[k], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const t = p => at + (L ? ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / L : 0);
          for (const n of near(a, b)) {
            if (n.wire === w || same(n.net, w.net) || A.nearSegment(n.at, a, b) >= TOUCH) continue;
            // A run of another net's wire along this one: the later of the two wires gives it up.
            const run = n.wire ? [n.k - 1, n.k + 1].filter(j => n.wire.points[j] && A.nearSegment(n.wire.points[j], a, b) < TOUCH && !A.same(n.wire.points[j], n.at)) : [];
            if (!run.length) remove(w, t(n.at), t(n.at), n.net);
            else for (const j of run) {
              if (order.get(n.wire) < order.get(w)) remove(w, Math.min(t(n.at), t(n.wire.points[j])), Math.max(t(n.at), t(n.wire.points[j])), n.net);
              else remove(n.wire, lengthAt(n.wire, Math.min(n.k, j)), lengthAt(n.wire, Math.max(n.k, j)), w.net);
            }
          }
          at += L;
        }
      }
      const removed = new Set();
      for (const [w, {cuts, others}] of spans) {
        for (let k = 1; k < w.points.length; k++) for (const n of near(w.points[k - 1], w.points[k]))
          if (n.pin && same(n.net, w.net) && A.nearSegment(n.at, w.points[k - 1], w.points[k]) < TOUCH) own.add(n);
        const pieces = WaffleGeometry.cutOpen(w.points, cuts).map(piece => piece.map(p => p.map(r4))), src = sources.get(w);
        const reason = "Cut open where " + [...others].join(", ") + " touches it: Eagle keeps them apart, and Waffle joins what touches a wire.";
        changed = cut = true;
        evidence?.use(src, w, reason);
        delete w.arc;
        if (!pieces.length) { removed.add(w); continue; }
        w.points = pieces[0];
        for (const points of pieces.slice(1)) {
          doc.items.push({id: A.id(), kind: "wire", points, net: w.net, ...(w.width ? {width: w.width} : {})});
          if (src) { evidence?.produced(src, doc, doc.items.length - 1); evidence?.use(src, doc.items.at(-1), reason); }
        }
      }
      if (removed.size) doc.items = doc.items.filter(i => !removed.has(i));
      if (!changed) break;
    }
    if (!cut) return;
    notes.add("Wires that another net touched without an Eagle connection were cut open there, so the nets stay apart as in Eagle");
    if (!own.size) return;
    const liveSegs = [];
    for (const w of doc.items) if (isWire(w)) {
      const net = String(w.net).toUpperCase();
      for (let k = 1; k < w.points.length; k++) liveSegs.push({net, a: w.points[k - 1], b: w.points[k]});
    }
    let liveCount = liveSegs.length;
    const liveGrid = WaffleSpatial.create(liveSegs, s => [Math.min(s.a[0], s.b[0]), Math.min(s.a[1], s.b[1]), Math.max(s.a[0], s.b[0]), Math.max(s.a[1], s.b[1])], 2.54);
    for (const c of own) {
      const net = String(c.net).toUpperCase(), [x, y] = c.at;
      if (!liveGrid.query([x - TOUCH, y - TOUCH, x + TOUCH, y + TOUCH]).some(s => s.net === net && A.nearSegment(c.at, s.a, s.b) < TOUCH)) {
        doc.items.push({id: A.id(), kind: "wire", points: [c.at, c.at.slice()], net: c.net});
        liveGrid.insert({net, a: c.at, b: c.at}, liveCount++);
      }
    }
  }

  // ------------------------------------------------------------ boards
  const TECH = {21: "Silk", 22: "Bottom silk", 25: "Silk", 26: "Bottom silk", 27: "Mechanical 13", 28: "Mechanical 14", 29: "Top mask", 30: "Bottom mask",
    31: "Top paste", 32: "Bottom paste", 35: "Mechanical 17", 36: "Mechanical 18", 39: "Mechanical 15", 40: "Mechanical 16",
    41: "Keepout", 42: "Keepout", 43: "Keepout", 47: "Mechanical", 48: "Mechanical", 49: "Mechanical", 51: "Mechanical 13", 52: "Mechanical 14"};
  const SWAP = {1: 16, 16: 1, 21: 22, 22: 21, 25: 26, 26: 25, 27: 28, 28: 27, 29: 30, 30: 29, 31: 32, 32: 31, 35: 36, 36: 35, 39: 40, 40: 39, 41: 42, 42: 41, 51: 52, 52: 51};
  const isCopper = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || "");
  // Restrict layers: tRestrict and bRestrict keep copper off one side, vRestrict keeps vias off
  // the board. They are keep-out areas, as KiCad and Altium keep-outs import.
  const KEEPOUT = {41: {layer: "Top", keepout: true}, 42: {layer: "Bottom", keepout: true}, 43: {layer: "Keepout", keepoutRestrictions: 1}};
  const REASON_BOARD = {
    thermals: "Solid pour connections (thermals=no) are not kept; pours connect the pad with thermal reliefs.",
    pen: "The pour's pen width is not applied: the pour ends at the vertex path, where Eagle's copper reaches half the pen width beyond it.",
    route: "Partial routing (route=any) and route tags are not kept.",
    shape: "Square and octagonal via lands are written as the via's simple-stack shape.",
    classClearance: "The class clearance applies between the class's nets and every object, not only between the classes it names."
  };
  // Pour settings of an Eagle polygon (polygon-pour.js fields).
  // Per eagle.dtd, omitted rank defaults to 1 (range 1..6). An isolated signal polygon (no pads,
  // vias or copper wires on its signal) or plain copper polygon keeps its copper when orphans is omitted.
  function pourSettings(a, isolated = false, boardClearance = 0) {
    const iso = length(a.isolate), out = {pourIndex: num(a.rank, 1), connectStyle: a.thermals === "no" ? "direct" : "relief", viaConnectStyle: "direct", pourOverSameNet: true,
      removeDeadCopper: isolated && a.orphans !== "no" ? false : a.orphans !== "yes", fillMode: a.pour === "hatch" ? "hatched" : "solid"};
    if (iso > 0) out.clearance = iso;
    if (boardClearance > 0) out.boardClearance = r6(boardClearance);
    if (out.fillMode === "hatched") { const w = num(a.width, .254), sp = length(a.spacing); out.hatchWidth = w; out.hatchPitch = Math.max(w * 1.5, sp > 0 ? sp : 1.27); out.hatchAngle = 90; }
    return out;
  }
  const defaultLayerOf = n => n === 1 ? "Top" : n === 16 ? "Bottom" : n >= 2 && n <= 15 ? "Inner " + (n - 1) : Object.hasOwn(TECH, n) ? TECH[n] : null;
  function packageFootprint(pkg, options = {}) {
    const mirror = !!options.mirror, spin = !!options.spin, mx = mirror ? -1 : 1;
    const rawMap = p => [mx * p[0], -p[1]], map = p => [r4(mx * p[0]), r4(-p[1])], map6 = p => [r6(mx * p[0]), r6(-p[1])];
    const baseLayer = options.layerOf || defaultLayerOf;
    const L = n => baseLayer(mirror && Object.hasOwn(SWAP, n) ? SWAP[n] : n);
    const ring = options.ring || ((drill, k) => Math.min(.508, Math.max(k.startsWith("Via") ? .2032 : .254, drill * .25)));
    const ratio = options.ratio || ((k, d) => d);
    const padAngle = r => r4(norm(mirror ? r : -r));
    const textAngle = t => padAngle(t.mirror ? -t.angle : t.angle);
    const vector = !!options.vector, item = options.item, labels = options.labels, edges = options.edges, outlineRecords = options.outlineRecords, millingSlots = options.millingSlots, world = options.world;
    const notes = options.notes, evidence = options.evidence, thermalSources = options.thermalSources;
    const pads = [], shapes = [];
    const label = (field, at, t, layer, angle, mirrored) => {
      if (!layer) return null;
      const style = textStyle(t, vector, 1.27);
      return {field, at, angle, size: num(t.size, 1.27), layer, ...style, mirrored, upright: style.upright && !spin};
    };
    for (const e of pkg.children) {
      const p = e.attrs, padStart = pads.length, shapeStart = shapes.length;
      if (e.name === "smd") {
        const c = map([num(p.x), num(p.y)]), round = num(p.roundness), w = dimension(p.dx), h = dimension(p.dy), layer = L(+p.layer || 1);
        /** @type {Record<string, any>} */
        const pad = {number: p.name, x: c[0], y: c[1], w, h, drill: 0, layer,
          shape: round >= 100 ? (Math.abs(w - h) < 1e-6 ? "round" : "oval") : round > 0 ? "roundrect" : "rect", angle: padAngle(rotOf(p.rot).angle)};
        // Eagle's roundness is the corner radius as a percentage of half the shorter side.
        if (round > 0 && round < 100) pad.roundrectRadiusRatio = r4(round / 200);
        // stop="no": no solder-mask opening (the pad is tented); cream="no": no paste; thermals="no": solid pour connect.
        if (p.stop === "no") pad.tent = {[layer === "Bottom" ? "bottom" : "top"]: true};
        if (p.cream === "no") pad.noPaste = true;
        if (p.thermals === "no") pad.thermals = false;
        pads.push(pad);
      } else if (e.name === "pad") {
        const px = num(p.x), py = num(p.y), c = map([px, py]), drill = num(p.drill, .8), d = num(p.diameter, 0);
        // Eagle's restring sets each land from the drill; a larger library diameter wins.
        const land = k => r4(Math.max(d, drill + 2 * ring(drill, k))), top = land("PadTop"), mid = land("PadInner"), bottom = land("PadBottom");
        const firstShape = p.first === "yes" ? ({1: "round", 2: "octagon", 3: "square"})[Math.round(ratio("psFirst", 0))] : null;
        if (firstShape) options.useRule?.("psFirst", "Applied to first-pad shape; the rule itself was not retained.");
        const shape = firstShape || p.shape || "round", long = shape === "long" || shape === "offset";
        // A long or offset pad is longer than wide by the elongation design rule (100 % by default).
        // An offset pad extends in one direction along the pad's rotated X axis by (w - h) / 2 while its drill stays at (x, y).
        const grow = long ? 1 + ratio(shape === "long" ? "psElongationLong" : "psElongationOffset", 100) / 100 : 1;
        const aRad = rotOf(p.rot).angle * Math.PI / 180, ca = Math.cos(aRad), sa = Math.sin(aRad);
        const row = v => {
          const w = r4(v * grow);
          if (shape !== "offset") return {w, h: v};
          const shift = (w - v) / 2, at = map([px + shift * ca, py + shift * sa]);
          return {w, h: v, x: at[0], y: at[1]};
        };
        const topRow = row(top);
        /** @type {Record<string, any>} */
        const pad = {number: p.name, x: c[0], y: c[1], w: topRow.w, h: topRow.h, drill, layer: "Multi",
          shape: shape === "square" ? "rect" : shape === "octagon" ? "octagon" : long ? "oval" : "round", angle: padAngle(rotOf(p.rot).angle)};
        if (shape === "offset" || mid !== top || bottom !== top) { pad.stackMode = "tmb"; pad.padStack = {Top: topRow, Mid: row(mid), Bottom: row(bottom)}; }
        if (p.stop === "no") pad.tent = {top: true, bottom: true};
        if (p.thermals === "no") pad.thermals = false;
        pads.push(pad);
      } else if (e.name === "hole") {
        const c = map([num(p.x), num(p.y)]), drill = num(p.drill, 1);
        pads.push({number: "", x: c[0], y: c[1], w: drill, h: drill, drill, layer: "Multi", shape: "round", plated: false, angle: 0});
      } else if (e.name === "wire" || e.name === "circle" || e.name === "rectangle" || e.name === "polygon") {
        const ln = +p.layer, l = L(ln);
        if (ln === 20 || ln === 46) {
          if (edges && world) {
            if (e.name === "wire") {
              const edge = F().guard(notes, () => edgeOf(p, q => world(rawMap(q))));
              if (!edge) continue;
              const edgeIndex = edges.length;
              edges.push(edge);
              outlineRecords?.push(e);
              if (ln === 46 && dimension(p.width, 0) > 0) millingSlots?.set(edgeIndex, {record: e, edge, width: dimension(p.width, 0)});
            } else if (e.name === "circle") {
              edges.push({kind: "circle", c: world(rawMap([num(p.x), num(p.y)])), r: num(p.radius)});
              outlineRecords?.push(e);
            } else if (e.name === "rectangle") {
              const c = rectCorners(p).map(q => world(rawMap(q)));
              edges.push({kind: "path", points: [...c, c[0]]});
              outlineRecords?.push(e);
            } else {
              const q = polygonPoints(e, pt => world(rawMap(pt)));
              if (q.length >= 3) { edges.push({kind: "path", points: [...q, q[0]]}); outlineRecords?.push(e); }
            }
          }
          if (!world) evidence?.drop(e, "A library package holds no board edges or milling.");
          continue;
        }
        if (!l) { notes?.add?.("Package graphics on unsupported Eagle layer " + ln + " omitted"); continue; }
        const keep = KEEPOUT[mirror && Object.hasOwn(SWAP, ln) ? SWAP[ln] : ln];
        const style = /^Mechanical 1[34]$/.test(l) ? "package" : l === "Silk" || l === "Bottom silk" ? "silk" : "body", layer = keep ? {...keep} : style === "package" ? {} : {layer: l};
        if (e.name === "wire") F().guard(notes, () =>
          shapes.push({kind: "path", ...drawnPath(p, map), style, width: dimension(p.width, .127), ...layer, closed: false, fill: false}));
        else if (e.name === "circle") { const c = map([num(p.x), num(p.y)]); shapes.push({kind: "circle", x: c[0], y: c[1], ...circleSize(p, .127), style, ...layer}); }
        else if (e.name === "rectangle") {
          const c = rectCorners(p);
          shapes.push({kind: "path", points: [...c, c[0]].map(rotOf(p.rot).angle ? map6 : map), style, width: 0, ...layer, closed: true, fill: true});
        } else {
          const q = polygonPoints(e, map), w = num(p.width, .127);
          if (q.length >= 3) shapes.push({kind: "path", points: [...q, q[0]], style, width: w, ...(w > 0 ? {strokeOutline: true} : {}), ...layer, closed: true, fill: true});
        }
      } else if (e.name === "text") {
        const t = e.text.trim(), c = map([num(p.x), num(p.y)]), turn = rotOf(p.rot), field = /^>NAME$/i.test(t) ? "ref" : /^>VALUE$/i.test(t) ? "value" : null;
        if (field) {
          if (item && labels) {
            const placed = label(field, c, p, L(+p.layer), textAngle(turn), turn.mirror !== mirror);
            if (placed) { item[field + "At"] = c; labels.set(field, placed); }
          }
        } else if (t && L(+p.layer)) shapes.push({kind: "text", x: c[0], y: c[1], text: t, size: num(p.size, 1.27), angle: textAngle(turn), layer: L(+p.layer), style: "silk",
          ...textStyle(p, vector, 1.27), mirrored: turn.mirror !== mirror});
      }
      if (evidence) {
        const target = pads[padStart] || shapes[shapeStart];
        if (target) {
          const deferThermals = (e.name === "smd" || e.name === "pad") && p.thermals === "no";
          if (deferThermals && thermalSources) thermalSources.push({el: e, pad: target, part: item});
          const reasons = [graphicApprox(target.arc ? {...e, attrs: {...e.attrs, curve: undefined}} : e),
            deferThermals && !thermalSources ? REASON_BOARD.thermals : undefined, e.name === "text" ? fontApprox(p, vector) : undefined];
          evidence.use(e, target, reasons.filter(Boolean).join(" ") || undefined);
          if (e.name === "polygon") for (const v of kids(e, "vertex")) evidence.use(v, target);
        } else if (e.name === "text" && /^>(NAME|VALUE)$/i.test(e.text.trim())) evidence.use(e, item, item ? fontApprox(p, vector) : REASON_SCH.place);
      }
    }
    const ties = copperTies(pkg, options.contacts || new Set(pads.map(p => p.number).filter(Boolean)));
    for (const n of ties.bridgePads) {
      const k = pads.findIndex(q => q.number === n && !q.drill);
      if (k < 0) continue;
      const q = pads.splice(k, 1)[0], c = [[-q.w / 2, -q.h / 2], [q.w / 2, -q.h / 2], [q.w / 2, q.h / 2], [-q.w / 2, q.h / 2]].map(v => A.rotate(v, q.angle || 0)).map(v => [r4(v[0] + q.x), r4(v[1] + q.y)]);
      shapes.push({kind: "path", points: [...c, c[0]], style: "body", width: 0, layer: q.layer, closed: true, fill: true});
    }
    return {footprint: {name: pkg.attrs.name, pads, shapes}, pads, shapes, ties, label};
  }
  // The build-up of the design rules: mtCopper and mtIsolate give each copper layer's thickness and the
  // isolation below it by EAGLE layer number, and layerSetup joins two layers with "*" (a core) or "+" (a
  // prepreg). null when the rules leave a thickness of these copper layers out.
  function stackOf(dr, copper) {
    const list = key => String(dr[key] || "").trim().split(/\s+/).map(length), cu = list("mtCopper"), iso = list("mtIsolate"), ok = v => v > 0 && v < 10;
    const setup = /** @type {string[]} */ (String(dr.layerSetup || "").replace(/\[\d+:|:\d+\]/g, "").match(/\d+|[*+]/g) || []);
    if (!copper.every((n, i) => setup.includes(String(n)) && ok(cu[n - 1]) && (i === copper.length - 1 || ok(iso[n - 1])))) return null;
    const stack = {...WaffleStackup.build(copper.map(() => "Signal")), source: "Eagle"}, gaps = stack.layers.filter(l => l.type === "Dielectric");
    stack.layers.filter(WaffleStackup.isCopper).forEach((l, i) => { l.thickness = cu[copper[i] - 1]; });
    gaps.forEach((l, i) => Object.assign(l, WaffleStackup.blank(setup[setup.indexOf(String(copper[i])) + 1] === "+" ? "Prepreg" : "Core", l.name), {thickness: iso[copper[i] - 1]}));
    return stack;
  }
  function singleLayerStackOf(dr, copperNum, outline) {
    const list = key => String(dr[key] || "").trim().split(/\s+/).map(length), cu = list("mtCopper"), iso = list("mtIsolate"), ok = v => v > 0 && v < 10;
    const cuThick = cu[copperNum - 1]; if (!ok(cuThick)) return null;
    const dielThick = ok(iso[copperNum === 1 ? 0 : 14]) ? iso[copperNum === 1 ? 0 : 14] : (iso.find(ok) ?? 1.5), oneKey = copperNum === 1 ? "Top" : "Bottom";
    const mask = side => ({type: "Solder Mask", name: side + " Solder", material: "Solder Resist", thickness: .01});
    const cuLayer = {type: "Signal", name: oneKey, material: "Copper", thickness: cuThick, key: oneKey}, core = {type: "Dielectric", name: "dielectric 1", material: "FR4", thickness: dielThick, dielectric: "Core"};
    const subLayers = oneKey === "Bottom" ? [core, cuLayer, mask("Bottom")] : [mask("Top"), cuLayer, core];
    const mkCu = k => k === oneKey ? {...cuLayer} : {type: "Signal", name: k, material: "Copper", thickness: cuThick, key: k};
    return {version: 1, source: "Eagle", layers: [mask("Top"), mkCu("Top"), {...core}, mkCu("Bottom"), mask("Bottom")], drillPairs: [],
      substacks: [{id: "one", name: "1-layer", flex: false, layers: subLayers}], ...(outline?.length >= 3 ? {regions: [{id: "board", name: "Board", stack: "one", points: outline.map(p => [p[0], p[1]])}]} : {})};
  }
  function millingSlotContour(BS, edge, width) {
    const r = width / 2; if (!(r > 1e-4)) return null;
    if (edge.kind === "line") {
      const a = edge.a, b = edge.b, dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
      if (len <= 1e-4) return [BS.arc(a, r, 0, 0, true)];
      const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
      const p1 = [a[0] + nx * r, a[1] + ny * r], p2 = [b[0] + nx * r, b[1] + ny * r], p3 = [b[0] - nx * r, b[1] - ny * r], p4 = [a[0] - nx * r, a[1] - ny * r];
      return [BS.line(p1, p2), BS.arcThrough(p2, [b[0] + ux * r, b[1] + uy * r], p3), BS.line(p3, p4), BS.arcThrough(p4, [a[0] - ux * r, a[1] - uy * r], p1)].filter(Boolean);
    }
    if (edge.kind === "arc") {
      const seg = BS.arcThrough(edge.a, edge.m, edge.b); if (!seg) return null;
      if (seg.r <= r + 1e-4) return [BS.arc(seg.c, seg.r + r, 0, 0, true)];
      const D2R = Math.PI / 180, at = (rad, deg) => [seg.c[0] + rad * Math.cos(deg * D2R), seg.c[1] - rad * Math.sin(deg * D2R)], sgn = seg.ccw ? 1 : -1;
      const rOut = seg.r + r, rIn = seg.r - r, midAng = seg.start + BS.sweep(seg) / 2;
      const oA = at(rOut, seg.start), oM = at(rOut, midAng), oB = at(rOut, seg.end), iB = at(rIn, seg.end), iM = at(rIn, midAng), iA = at(rIn, seg.start);
      const capB = [edge.b[0] - sgn * Math.sin(seg.end * D2R) * r, edge.b[1] - sgn * Math.cos(seg.end * D2R) * r];
      const capA = [edge.a[0] + sgn * Math.sin(seg.start * D2R) * r, edge.a[1] + sgn * Math.cos(seg.start * D2R) * r];
      return [BS.arcThrough(oA, oM, oB), BS.arcThrough(oB, capB, iB), BS.arcThrough(iB, iM, iA), BS.arcThrough(iA, capA, oA)].filter(Boolean);
    }
    return null;
  }
  function readBoard(name, root, evidence) {
    const notes = F().notebook(), defs = F().definitions(), drawing = path(root, "eagle", "drawing"), brd = kid(drawing, "board");
    if (!brd) throw Error("This Eagle file contains no board.");
    const doc = A.sheet("pcb", F().stem(name));
    doc.sourceName = name;
    const lib = libraries(brd), edges = [], outlineRecords = evidence && [], millingSlots = new Map(), thermalSources = evidence && [], vector = vectorAlways(root);
    evidence?.use(brd, doc);
    // Design rules: clearances, widths, drills and annular rings.
    const dr = F().dict(), ruleSources = evidence && new Map();
    for (const p of kids(kid(brd, "designrules"), "param")) {
      dr[p.attrs.name] = p.attrs.value;
      ruleSources?.set(p.attrs.name, p);
    }
    const rule = (k, d) => { const v = length(dr[k]); return Number.isFinite(v) ? v : d; };
    const ratio = (k, d) => { const v = parseFloat(dr[k]); return Number.isFinite(v) ? v : d; };
    const ring = (drill, k) => {
      if (ruleSources) for (const prefix of ["rv", "rlMin", "rlMax"]) {
        const key = prefix + k;
        if (Number.isFinite(prefix === "rv" ? ratio(key, NaN) : rule(key, NaN))) evidence.use(ruleSources.get(key), null, "Applied to a pad or via diameter; the rule itself was not retained.");
      }
      // Defaults when the board names no rule: 25 %, at least 10 mil for pads and 8 mil for vias, at most
      // 20 mil. Not verified against Eagle itself; the 8 mil via minimum is what the vendored boards set.
      return Math.min(rule("rlMax" + k, .508), Math.max(rule("rlMin" + k, k.startsWith("Via") ? .2032 : .254), drill * ratio("rv" + k, .25)));
    };
    // Inner copper layers keep their stack order (including inner layers used only inside placed packages).
    const used = new Set();
    const note = l => { if (l >= 2 && l <= 15) used.add(l); };
    for (const l of String(dr.layerSetup || "").match(/\d+/g) || []) note(+l);
    for (const e of [...kids(kid(brd, "plain"), "wire"), ...kids(kid(brd, "plain"), "polygon"), ...kids(kid(brd, "signals"), "signal").flatMap(s => [...kids(s, "wire"), ...kids(s, "polygon")])]) note(+e.attrs.layer);
    for (const v of kids(kid(brd, "signals"), "signal").flatMap(s => kids(s, "via"))) for (const l of String(v.attrs.extent || "1-16").split("-")) note(+l);
    for (const el of kids(kid(brd, "elements"), "element")) {
      const pkg = lib(el.attrs.library, el.attrs.library_urn)?.packages.get(el.attrs.package);
      for (const ch of pkg?.children || []) if (ch.name === "smd" || ch.name === "wire" || ch.name === "polygon" || ch.name === "rectangle" || ch.name === "circle") note(+ch.attrs.layer);
    }
    const inner = [...used].sort((a, b) => a - b);
    // The designer's own layers are 100 and up.
    const own = F().ownLayers(n => kids(kid(drawing, "layers"), "layer").find(l => +l.attrs.number === n)?.attrs.name || "Eagle layer " + n);
    const layerOf = n => n === 1 ? "Top" : n === 16 ? "Bottom" : n >= 2 && n <= 15 ? (inner.indexOf(n) >= 0 ? "Inner " + (inner.indexOf(n) + 1) : null) : Object.hasOwn(TECH, n) ? TECH[n] : n >= 100 ? own.key(n) : null;
    const edgeGap = rule("mdCopperDimension", NaN), viaStopLimit = rule("mlViaStopLimit", 0);
    // Pads that carry a signal, per element (a closed jumper's bridge pad carries none).
    const contacts = new Map();
    for (const s of kids(kid(brd, "signals"), "signal")) for (const c of kids(s, "contactref")) {
      if (!contacts.has(c.attrs.element)) contacts.set(c.attrs.element, new Set());
      contacts.get(c.attrs.element).add(c.attrs.pad);
    }
    // Footprints.
    for (const el of kids(kid(brd, "elements"), "element")) F().guard(notes, () => {
      const a = el.attrs, library = lib(a.library, a.library_urn), pkg = library?.packages.get(a.package);
      if (!pkg) { evidence?.drop(el, "The placed footprint refers to a missing package."); notes.add("Elements whose package is missing omitted"); return; }
      // Eagle rotates an element by θ, then mirrors it to the bottom (see the schematic note).
      const rot = rotOf(a.rot), angle = r4(norm(rot.mirror ? rot.angle : -rot.angle)), x = r4(num(a.x)), y = r4(-num(a.y));
      const ref = String(a.name || "U?");
      const item = {id: A.id(), kind: "part", def: "", ref, value: a.value || "", x, y, angle, layer: rot.mirror ? "Bottom" : "Top", link: "eagle-" + ref, pinNets: {}};
      // A locked element is a locked part: the editor's lock (Waffle.locks), as Altium imports it.
      if (yesno(a.locked)) item.locked = true;
      if (a.populate === "no") item.dnp = true;
      const labels = new Map(), smashed = [];
      const {pads, shapes, ties, label} = packageFootprint(pkg, {
        mirror: rot.mirror, spin: rot.spin, layerOf, ring, ratio, vector, notes, evidence, thermalSources,
        useRule: (key, reason) => { if (evidence && ruleSources?.has(key)) evidence.use(ruleSources.get(key), null, reason); },
        contacts: contacts.get(a.name) || new Set(), item, labels, edges, outlineRecords, millingSlots, world: pt => A.world(pt, item)
      });
      // A smashed element's NAME and VALUE attributes hold the label's own place, layer and style
      // (absolute, not mirrored with the element). Multiple smashed attributes of the same field
      // (e.g. silkscreen + assembly VALUE) are all retained.
      const baseLabels = new Map(labels), replaced = new Set();
      for (const at of kids(el, "attribute")) {
        const field = at.attrs.name === "NAME" ? "ref" : at.attrs.name === "VALUE" ? "value" : null, t = at.attrs;
        if (!field || t.x == null) continue;
        const local = A.rotate([num(t.x) - x, -num(t.y) - y], -angle).map(r4), turn = rotOf(t.rot), base = baseLabels.get(field);
        const placed = label(field, local, {...base && {size: base.size}, ...t}, t.layer != null ? layerOf(+t.layer) : base?.layer, r4(norm(boardTextAngle(turn) - angle)), turn.mirror);
        // The smashed attribute replaces the package's placeholder text; on a layer Waffle has no
        // counterpart for, that attribute produces no label.
        if (!replaced.has(field)) { labels.delete(field); delete item[field + "At"]; replaced.add(field); }
        if (!placed) { evidence?.drop(at, "The part label is on an EAGLE layer with no Waffle counterpart."); notes.add("Part labels on unsupported Eagle layers omitted"); continue; }
        if (!item[field + "At"] || t.display !== "off" && !smashed.some(s => s.field === field && !s.hidden)) item[field + "At"] = local;
        smashed.push({field, row: placed, hidden: t.display === "off"});
        evidence?.use(at, item, [fontApprox(t, vector), t.display === "both" || t.display === "name" ? "Attribute display " + JSON.stringify(t.display) + " shows the value only." : undefined].filter(Boolean).join(" ") || undefined);
      }
      for (const field of replaced) {
        const key = field === "ref" ? "showRef" : "showValue", rows = smashed.filter(s => s.field === field);
        if (rows.length && rows.every(s => s.hidden)) item[key] = false;
        else delete item[key];
      }
      for (const [field, row] of labels) {
        const hidden = item[field === "ref" ? "showRef" : "showValue"] === false;
        (hidden ? item.hiddenBoardLabels ||= [] : item.boardLabels ||= []).push(row);
      }
      for (const {row, hidden} of smashed) (hidden ? item.hiddenBoardLabels ||= [] : item.boardLabels ||= []).push(row);
      // EAGLE draws an element's name and value only where its package texts or smashed attributes put
      // them: an element with neither shows no label, not a default one.
      item.boardLabels ||= [];
      const def = defs.add({id: A.id(), name: a.package, category: "Eagle footprints", prefix: (ref.match(/^[A-Za-z]+/) || ["U"])[0], value: String(a.package || "Package"),
        footprint: {name: a.package, pads, shapes}, sourceName: name, turnedOver: !!rot.mirror}, JSON.stringify([a.package, rot.mirror, pads, shapes]));
      if (ties.length && !def.footprint.netTie) { def.footprint.netTie = true; def.footprint.netTieGroups = ties.map(g => g.slice()); notes.add("Normally closed solder jumpers import as net ties"); }
      item.def = def.id;
      doc.items.push(item);
      evidence?.use(el, item); evidence?.use(pkg, def);
      evidence?.produced(el, doc, doc.items.length - 1);
      if (evidence && ties.bridgePads.size) for (const child of pkg.children) if (child.name === "smd" && ties.bridgePads.has(child.attrs.name)) evidence.use(child, null, "Bridge pad replaced by native net-tie copper.");
    });
    const parts = new Map(doc.items.filter(i => i.kind === "part").map(i => [i.ref, i]));
    const defsById = new Map(defs.list.map(d => [d.id, d]));
    // Net classes: width, drill and same-class clearance.
    const classes = new Map(), classSources = evidence && new Map();
    for (const c of kids(kid(brd, "classes"), "class")) {
      const same = kids(c, "clearance").find(k => k.attrs.class === c.attrs.number);
      classSources?.set(c.attrs.number, c);
      classes.set(c.attrs.number, {trackWidth: length(c.attrs.width), viaDrill: length(c.attrs.drill), clearance: length(same?.attrs.value)});
    }
    const overrides = {};
    // Signals: copper, vias, pours and pad nets.
    for (const s of kids(kid(brd, "signals"), "signal")) {
      const net = s.attrs.name || "";
      const cls = classes.get(s.attrs.class || "0");
      if (cls && s.attrs.class && s.attrs.class !== "0") overrides[net] = cls;
      const first = doc.items.length;
      let hasCopperHost = false;
      for (const c of kids(s, "contactref")) {
        const p = parts.get(c.attrs.element);
        if (p && F().put(p.pinNets, c.attrs.pad, net)) { hasCopperHost = true; evidence?.use(c, p, c.attrs.route === "any" || c.attrs.routetag ? REASON_BOARD.route : undefined); evidence?.use(s); }
      }
      for (const w of kids(s, "wire")) F().guard(notes, () => {
        const l = layerOf(+w.attrs.layer);
        if (+w.attrs.layer === 19) { evidence?.drop(w, "Unrouted airwire omitted."); return; }
        if (!isCopper(l)) { evidence?.drop(w, "Signal wire is on a non-copper layer."); notes.add("Signal wires on non-copper layers omitted"); return; }
        hasCopperHost = true;
        const track = trackPath(w.attrs);
        doc.items.push({id: A.id(), kind: "track", ...track, layer: l, width: dimension(w.attrs.width, .254), net});
        evidence?.use(w, doc.items.at(-1), track.arc ? graphicApprox({...w, attrs: {...w.attrs, curve: undefined}}) : graphicApprox(w));
        evidence?.produced(w, doc, doc.items.length - 1);
        if (num(w.attrs.curve) && !track.arc) notes.add("Curved tracks were converted to short straight segments");
      });
      for (const v of kids(s, "via")) {
        const drill = num(v.attrs.drill, .3), d = num(v.attrs.diameter, 0);
        const rawSpan = String(v.attrs.extent || "1-16").split("-").map(Number);
        if (rawSpan.length >= 2 && Number.isFinite(rawSpan[0]) && Number.isFinite(rawSpan[1]) && rawSpan[0] === rawSpan[1]) {
          evidence?.drop(v, "Via extent spans only a single layer.");
          notes.add("Zero-span vias omitted");
          continue;
        }
        const from = Number.isFinite(rawSpan[0]) && Number.isFinite(rawSpan[1]) ? Math.min(rawSpan[0], rawSpan[1]) : 1;
        const to = Number.isFinite(rawSpan[0]) && Number.isFinite(rawSpan[1]) ? Math.max(rawSpan[0], rawSpan[1]) : 16;
        hasCopperHost = true;
        // Restring sets the outer and the inner lands from the drill; a larger diameter wins.
        const outer = r4(Math.max(d, drill + 2 * ring(drill, "ViaOuter"))), mid = r4(Math.max(d, drill + 2 * ring(drill, "ViaInner")));
        const via = {id: A.id(), kind: "via", x: r4(num(v.attrs.x)), y: r4(-num(v.attrs.y)), diameter: outer, drill, layer: "Multi", net};
        if (!(from === 1 && to === 16) && layerOf(from) && layerOf(to)) { via.fromLayer = layerOf(from); via.toLayer = layerOf(to); }
        const shape = v.attrs.shape === "square" ? "rect" : v.attrs.shape === "octagon" ? "octagon" : null;
        if (mid !== outer) {
          // A Top-Middle-Bottom via stack (viastack.js); the diameter is the largest land it has.
          const span = inner.filter(l => l > from && l < to).length > 0, row = diameter => ({diameter, ...shape && {shape}});
          via.stackMode = "tmb"; via.padStack = {Top: row(outer), Mid: row(mid), Bottom: row(outer)};
          if (span) via.diameter = Math.max(outer, mid);
        }
        if (shape) via.shape = shape;
        // Eagle opens solder mask on vias with alwaysstop="yes" OR drill > mlViaStopLimit (default 0).
        const openMask = yesno(v.attrs.alwaysstop) || drill > viaStopLimit + 1e-9;
        via.tent = openMask ? {top: false, bottom: false} : {top: true, bottom: true};
        doc.items.push(via);
        evidence?.produced(v, doc, doc.items.length - 1);
        evidence?.use(v, via, !(from === 1 && to === 16) && !via.fromLayer ? "Unmapped via span replaced by a through via." : undefined);
      }
      for (const p of kids(s, "polygon")) {
        const l = layerOf(+p.attrs.layer), points = polygonPoints(p).map(G().P);
        if (!isCopper(l) || points.length < 3) continue;
        if (p.attrs.pour === "cutout") {
          doc.items.push({id: A.id(), kind: "polygon", points, closed: true, layer: l, net: "", cutout: true, width: 0});
          const item = doc.items.at(-1);
          if (evidence) {
            evidence.produced(p, doc, doc.items.length - 1);
            evidence.use(p, item);
            for (const v of kids(p, "vertex")) evidence.use(v, item, num(v.attrs.curve) ? "Curved polygon edge was sampled." : undefined);
          }
          continue;
        }
        const item = {id: A.id(), kind: "polygon", points, closed: true, layer: l, net, ...pourSettings(p.attrs, !hasCopperHost, edgeGap > 0 ? edgeGap : 0)};
        doc.items.push(item);
        if (evidence) {
          evidence.produced(p, doc, doc.items.length - 1);
          evidence.use(p, item, "Pour boundary imported; native fill is regenerated." + (num(p.attrs.width) > 0 && item.fillMode !== "hatched" ? " " + REASON_BOARD.pen : ""));
          for (const v of kids(p, "vertex")) evidence.use(v, item, num(v.attrs.curve) ? "Curved polygon edge was sampled." : undefined);
        }
        notes.add("Signal polygons import as polygon pours. Eagle files store no fill, so Waffle pours them when the board is first opened, as Eagle's Ratsnest does");
      }
      if (doc.items.length > first) evidence?.use(s);
    }
    // Plain objects: outline, holes, text and graphics.
    for (const e of kid(brd, "plain")?.children || []) F().guard(notes, () => {
      const p = e.attrs, ln = +p.layer, l = layerOf(ln), first = doc.items.length;
      if ((ln === 20 || ln === 46) && e.name === "wire") {
        const edge = edgeOf(p), edgeIndex = edges.length;
        edges.push(edge);
        outlineRecords?.push(e);
        if (ln === 46 && dimension(p.width, 0) > 0) millingSlots.set(edgeIndex, {record: e, edge, width: dimension(p.width, 0)});
        return;
      }
      if ((ln === 20 || ln === 46) && e.name === "circle") { edges.push({kind: "circle", c: [num(p.x), -num(p.y)], r: num(p.radius)}); outlineRecords?.push(e); return; }
      if ((ln === 20 || ln === 46) && e.name === "rectangle") { const c = rectCorners(p).map(q => [q[0], -q[1]]); edges.push({kind: "path", points: [...c, c[0]]}); outlineRecords?.push(e); return; }
      if ((ln === 20 || ln === 46) && e.name === "polygon") { const q = polygonPoints(e, pt => [pt[0], -pt[1]]); if (q.length >= 3) { edges.push({kind: "path", points: [...q, q[0]]}); outlineRecords?.push(e); } return; }
      if (e.name === "hole") { const d = num(p.drill, 1); doc.items.push({id: A.id(), kind: "pad", number: "", x: r4(num(p.x)), y: r4(-num(p.y)), w: d, h: d, drill: d, shape: "round", layer: "Multi", plated: false}); evidence?.use(e, doc.items.at(-1)); evidence?.produced(e, doc, first); return; }
      if (e.name === "text") {
        if (l && e.text.trim()) doc.items.push({id: A.id(), kind: "label", x: r4(num(p.x)), y: r4(-num(p.y)), text: e.text.trim(), angle: boardTextAngle(rotOf(p.rot)), size: num(p.size, 1.27), layer: l, ...textStyle(p, vector, 1.27)});
        if (doc.items[first]) { evidence?.use(e, doc.items[first], fontApprox(p, vector)); evidence?.produced(e, doc, first); }
        return;
      }
      if (!l) { if (["wire", "circle", "rectangle", "polygon"].includes(e.name)) notes.add("Board graphics on unsupported Eagle layer " + ln + " omitted"); else if (e.name === "dimension") notes.add("Dimensions omitted"); return; }
      if (e.name === "wire") doc.items.push({id: A.id(), kind: isCopper(l) ? "track" : "graphic", ...isCopper(l) ? trackPath(p) : drawnPath(p), layer: l, width: dimension(p.width, .254), ...(isCopper(l) ? {net: ""} : {})});
      else if (e.name === "circle") {
        const cs = circleSize(p, .254);
        const tol = cs.r > 0 ? Math.min(.005, cs.r * .05) : .005;
        doc.items.push({id: A.id(), kind: "graphic", points: G().circlePoints([num(p.x), -num(p.y)], cs.r, tol), layer: l, width: cs.width, closed: true, ...(cs.fill ? {fill: true} : {})});
      } else if (e.name === "rectangle") {
        const c = rectCorners(p), mapRect = rotOf(p.rot).angle ? q => [r6(q[0]), r6(-q[1])] : q => flip(...q);
        doc.items.push({id: A.id(), kind: "graphic", points: [...c, c[0]].map(mapRect), layer: l, width: 0, closed: true, fill: true});
      } else if (e.name === "polygon") {
        const q = polygonPoints(e);
        if (q.length < 3) return;
        // pour="cutout" cuts a hole in the pours on its layer (a polygon cutout, as Altium's imports).
        if (isCopper(l) && p.pour === "cutout") doc.items.push({id: A.id(), kind: "polygon", points: q, closed: true, layer: l, net: "", cutout: true, width: 0});
        else if (isCopper(l)) doc.items.push({id: A.id(), kind: "polygon", points: q, closed: true, layer: l, net: "", ...pourSettings(p, true, edgeGap > 0 ? edgeGap : 0)});
        else { const w = num(p.width, .254); doc.items.push({id: A.id(), kind: "graphic", points: [...q, q[0]], layer: l, width: w, ...(w > 0 ? {strokeOutline: true} : {}), closed: true, fill: true}); }
      }
      const keep = KEEPOUT[ln], made = doc.items[first];
      if (keep && made?.kind === "graphic") { delete made.keepout; Object.assign(made, keep); }
      if (evidence && doc.items[first]) {
        evidence.produced(e, doc, first);
        const pen = e.name === "polygon" && doc.items[first].kind === "polygon" && num(p.width) > 0 && p.pour !== "hatch" ? REASON_BOARD.pen : undefined;
        const approx = doc.items[first].arc ? graphicApprox({...e, attrs: {...e.attrs, curve: undefined}}) : graphicApprox(e);
        evidence.use(e, doc.items[first], [e.name === "circle" ? "Circle sampled into a path." : approx, pen].filter(Boolean).join(" ") || undefined);
        if (e.name === "polygon") for (const v of kids(e, "vertex")) evidence.use(v, doc.items[first]);
      }
    });
    // Per-pad thermals="no": apply direct connectOverrides on same-net copper pours so WafflePolygonPour honours them.
    const appliedThermalPads = new Set();
    for (const pour of doc.items) {
      if (pour.kind !== "polygon" || pour.cutout || !pour.net || pour.connectStyle === "direct") continue;
      for (const part of parts.values()) {
        const fpPads = A.placedFootprint(defsById, part, doc)?.pads || [];
        const byNum = new Map();
        fpPads.forEach((pad, idx) => {
          const padNet = part.pinNets?.[pad.number];
          if (padNet !== pour.net || pad.layer !== "Multi" && pad.layer !== pour.layer) return;
          const k = pad.number ? part.id + ":" + pad.number : part.id + ":#" + idx;
          if (!byNum.has(k)) byNum.set(k, []);
          byNum.get(k).push({place: part.id + ":#" + idx, direct: pad.thermals === false, pad});
        });
        for (const [key, list] of byNum) {
          const alike = list.every(x => x.direct === list[0].direct);
          for (const x of alike ? list.slice(0, 1) : list) if (x.direct) {
            (pour.connectOverrides ||= {})[alike ? key : x.place] = "direct";
            for (const row of alike ? list : [x]) appliedThermalPads.add(row.pad);
          }
        }
      }
    }
    if (evidence && thermalSources) for (const {el: padEl, pad} of thermalSources) if (!appliedThermalPads.has(pad)) evidence.use(padEl, pad, REASON_BOARD.thermals);
    const droppedMilling = [], warnings = G().setOutline(doc, edges, (evidence || millingSlots.size) && ((index, status, reason) => {
      if (status === "dropped" && millingSlots.has(index)) { droppedMilling.push({index, reason}); return; }
      if (!evidence) return;
      const record = outlineRecords[index];
      if (status === "dropped") evidence.drop(record, reason); else evidence.use(record, null, reason);
    }));
    if (droppedMilling.length) {
      const BS = globalThis.WaffleBoardShape, slotCutouts = [];
      for (const {index, reason} of droppedMilling) {
        const slot = millingSlots.get(index), contour = BS && doc.boardShape ? millingSlotContour(BS, slot.edge, slot.width) : null;
        const probe = slot.edge.kind === "arc" ? slot.edge.m : [(slot.edge.a[0] + slot.edge.b[0]) / 2, (slot.edge.a[1] + slot.edge.b[1]) / 2];
        if (contour?.length && BS.contains(doc.boardShape, probe)) { slotCutouts.push(contour); evidence?.use(slot.record, null, "Open milling stroke converted to a closed board cutout."); }
        else evidence?.drop(slot.record, reason);
      }
      if (slotCutouts.length) doc.boardShape = BS.normalize({version: 1, contour: doc.boardShape.contour, cutouts: [...(doc.boardShape.cutouts || []), ...slotCutouts], source: doc.boardShape.source});
    }
    // Restore exact parsed Eagle line endpoints when arc-centre quantization in setOutline shifted them by <= 2 nm.
    if (doc.boardShape && edges.some(e => e.kind === "arc")) {
      const BS = globalThis.WaffleBoardShape, rawPts = [];
      for (const e of edges) if (e.kind === "line" || e.kind === "arc") rawPts.push([r6(e.a[0]), r6(e.a[1])], [r6(e.b[0]), r6(e.b[1])]); else if (e.kind === "path") for (const q of e.points) rawPts.push([r6(q[0]), r6(q[1])]);
      const snap = p => { let best = p, bd = 2.5e-6; for (const q of rawPts) { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d < bd) { bd = d; best = q; } } return best; };
      let snapped = false;
      for (const ring of [doc.boardShape.contour, ...(doc.boardShape.cutouts || [])]) for (const seg of ring) if (seg.kind === "line") {
        const a = snap(seg.a), b = snap(seg.b); if (a !== seg.a || b !== seg.b) { seg.a = a; seg.b = b; snapped = true; }
      }
      if (snapped && BS) doc.outline = BS.flatten(doc.boardShape).outline.map(G().P);
    }
    for (const w of warnings) notes.add(w);
    const def = classes.get("0") || {};
    // Eagle checks a clearance per object pair (wire-wire, wire-pad, smd-via, …); Waffle has one
    // board clearance, so take the smallest so that a clean Eagle board stays clean.
    const gaps = ["mdWireWire", "mdWirePad", "mdWireVia", "mdPadPad", "mdPadVia", "mdViaVia", "mdSmdPad", "mdSmdVia", "mdSmdSmd"].map(k => rule(k, NaN)).filter(v => v > 0);
    if (new Set(gaps).size > 1) notes.add("Eagle's per-object clearances import as one board clearance, the smallest (" + r4(Math.min(...gaps)) + " mm)");
    doc.rules = F().rulesFrom({clearance: gaps.length ? Math.min(...gaps) : NaN, trackWidth: def.trackWidth > 0 ? def.trackWidth : rule("msWidth", NaN), viaDrill: def.viaDrill > 0 ? def.viaDrill : rule("msDrill", NaN)}, overrides);
    // Net classes other than class 0 (Eagle's default class, which the board defaults hold) by name.
    const classNames = new Map(kids(kid(brd, "classes"), "class").map(c => [c.attrs.number, String(c.attrs.name || "").trim()])), members = {};
    for (const s of kids(kid(brd, "signals"), "signal")) {
      const cls = s.attrs.class || "0", className = classNames.get(cls), net = s.attrs.name || "";
      if (cls === "0" || !className || className === "__proto__" || !net || (members[className] ||= []).includes(net)) continue;
      members[className].push(net);
    }
    if (Object.keys(members).length) Object.assign(doc.rules, {netClasses: members});
    // Board-edge / NPTH clearance (mdCopperDimension) and solder/paste mask expansion rules.
    const stopMin = rule("mlMinStopFrame", NaN), stopMax = rule("mlMaxStopFrame", NaN), stopExp = Number.isFinite(stopMin) ? stopMin : stopMax === 0 ? 0 : NaN;
    const creamMin = rule("mlMinCreamFrame", NaN), creamExp = Number.isFinite(creamMin) ? creamMin : NaN;
    const R = globalThis.WaffleRules;
    if (R && (edgeGap > 0 || Number.isFinite(stopExp) || Number.isFinite(creamExp))) {
      const migrated = R.migrate(doc.rules);
      if (Object.keys(members).length) migrated.netClasses = members;
      if (edgeGap > 0) {
        let edgeRule = migrated.list.find(r => r.type === "boardOutlineClearance" && R.kit.allScope(r.scope));
        if (edgeRule) { edgeRule.gap = r6(edgeGap); edgeRule.origin = {kind: "import", tool: "Eagle"}; }
        else migrated.list.push({id: "Eagle-boardOutlineClearance", name: "Board Outline Clearance", type: "boardOutlineClearance", priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, enabled: true, gap: r6(edgeGap), origin: {kind: "import", tool: "Eagle"}});
        const holeObjs = Object.fromEntries(R.clearanceKinds.filter(k => k.key !== "hole").map(k => [R.clearanceKey(k.key, "hole"), r6(edgeGap)]));
        for (const r of migrated.list) if (r.type === "clearance") {
          r.objects = {...r.objects, ...Object.fromEntries(Object.entries(holeObjs).map(([k, v]) => [k, r6(Math.max(v, r.gap || 0))]))};
        }
      }
      if (Number.isFinite(stopExp)) {
        const maskRule = migrated.list.find(r => r.type === "solderMask" && R.kit.allScope(r.scope));
        if (maskRule) { maskRule.expansion = r6(stopExp); maskRule.origin = {kind: "import", tool: "Eagle"}; }
      }
      if (Number.isFinite(creamExp)) {
        const pasteRule = migrated.list.find(r => r.type === "pasteMask" && R.kit.allScope(r.scope));
        if (pasteRule) { pasteRule.expansion = r6(-creamExp); pasteRule.origin = {kind: "import", tool: "Eagle"}; }
      }
      doc.rules = migrated;
    }
    if (evidence) {
      for (const [key, p] of ruleSources) {
        if (/^md(WireWire|WirePad|WireVia|PadPad|PadVia|ViaVia|SmdPad|SmdVia|SmdSmd)$/.test(key) && rule(key, NaN) > 0) evidence.use(p, null, "Pair-specific rules contribute to one native clearance.");
        if ((key === "msWidth" && !(def.trackWidth > 0) || key === "msDrill" && !(def.viaDrill > 0)) && rule(key, NaN) > 0 && rule(key, NaN) <= 1000) evidence.use(p);
        if (key === "mdCopperDimension" && edgeGap > 0) evidence.use(p);
        if (key === "mlViaStopLimit" && Number.isFinite(rule(key, NaN))) evidence.use(p, null, "Applied to via solder-mask tenting; the rule itself was not retained.");
        if (key === "mlMinStopFrame" && Number.isFinite(stopMin)) evidence.use(p);
        if (key === "mlMinCreamFrame" && Number.isFinite(creamMin)) evidence.use(p);
      }
      const converted = new Set(Object.keys(doc.rules.nets || {}).map(net => overrides[net]));
      for (const [id, c] of classSources) {
        const cls = classes.get(id);
        if (id === "0" && (def.trackWidth > 0 || def.viaDrill > 0) || converted.has(cls)) {
          evidence.use(c, null, "Supported class widths, drill sizes and clearances mapped to native defaults or net overrides.");
          const clearance = kids(c, "clearance").find(v => v.attrs.class === id);
          if (id !== "0" && clearance && cls.clearance > 0) evidence.use(clearance, null, REASON_BOARD.classClearance);
        }
      }
    }
    libraryNotes(brd, notes);
    const ruleSet = kid(brd, "designrules")?.attrs.name;
    if (ruleSet) notes.add("The Eagle design rule set name " + JSON.stringify(ruleSet.slice(0, 80)) + " is not kept");
    const layers = String(dr.layerSetup || "");
    const setupNums = [...new Set((layers.replace(/\[\d+:|:\d+\]/g, "").match(/\d+/g) || []).map(Number).filter(n => n >= 1 && n <= 16))];
    const stack = stackOf(dr, [1, ...inner, 16]);
    const singleStack = !stack && setupNums.length === 1 && !inner.length && (setupNums[0] === 1 || setupNums[0] === 16) ? singleLayerStackOf(dr, setupNums[0], doc.outline) : null;
    // The colours of the board preview, 0xAARRGGBB (EAGLE 9). The stack has a place for those of the mask and the print.
    const preview = kids(kid(brd, "mfgpreviewcolors"), "mfgpreviewcolor"), painted = {};
    for (const el of preview) {
      const what = {soldermaskcolor: "mask", silkscreencolor: "silk"}[el.attrs.name], color = /^0x[0-9a-f]{2}([0-9a-f]{6})$/i.exec(el.attrs.color || "")?.[1].toLowerCase();
      if (what && color && (stack || singleStack)) { painted[what] = {Top: "#" + color, Bottom: "#" + color}; evidence?.use(el, null, what === "mask" && !/^0xff/i.test(el.attrs.color) ? "The colour is kept without its opacity." : undefined); }
      else evidence?.drop(el, what && !color ? "The colour could not be read." : what ? "The board has no layer stack for this colour." : "Waffle has no setting for this preview colour.");
    }
    if (stack || singleStack) WaffleStackup.paint(stack || singleStack, painted);
    if (stack) {
      doc.stackup = stack;
      notes.add("Eagle layer setup " + layers + " imported as " + (2 + inner.length) + " copper layers with the copper and isolation thicknesses of the design rules. Eagle files name no dielectric material, so FR-4 is assumed; set it in the Layer stack manager");
      if (evidence) for (const key of ["mtCopper", "mtIsolate"]) evidence.use(ruleSources.get(key), null, "The thicknesses of the copper layers in use are kept in the layer stack.");
    } else if (singleStack) {
      doc.stackup = singleStack;
      notes.add("Eagle single-layer setup " + layers + " imported as a 1-layer substack with the copper and isolation thicknesses of the design rules. Eagle files name no dielectric material, so FR-4 is assumed; set it in the Layer stack manager");
      if (evidence) for (const key of ["mtCopper", "mtIsolate"]) evidence.use(ruleSources.get(key), null, "The thicknesses of the copper layers in use are kept in the layer stack.");
    } else if (setupNums.length === 1 && !inner.length) {
      notes.add("Eagle single-layer setup " + layers + " imported as a 2-layer board; set the stack thicknesses in Layer stack manager");
    } else if (layers) notes.add("Eagle layer setup " + layers + " imported as " + (2 + inner.length) + " copper layers; set the stack thicknesses in Layer stack manager");
    own.name(doc);
    for (const n of WaffleFlexTransfer.importNotes(doc, defs.list, "Eagle")) notes.add(n);
    // Pour the signal polygons on first inspection (WafflePolygonPour.adopt), so they count for connectivity.
    if (doc.items.some(i => i.kind === "polygon" && i.net)) doc.pcbDrawing = {annotations: {}, ...doc.pcbDrawing, sourceFill: "pour"};
    doc.notes = notes.list();
    return {documents: [doc], library: defs.list, notes: doc.notes.slice()};
  }

  function readLibraryRoot(name, bytes, root, options = {}, evidence) {
    const notes = F().notebook(), defs = F().definitions(), lbr = path(root, "eagle", "drawing", "library");
    if (!lbr) throw Error("This Eagle file contains no library.");
    const vector = vectorAlways(root);
    libraryNotes(lbr, notes);
    const sha256 = options.sha256 || (bytes instanceof Uint8Array ? globalThis.WaffleSourceFile?.sha256?.(bytes) : null) || null;
    const sourceOf = entry => ({kind: "eagle-lbr", file: name, ...(sha256 ? {sha256} : {}), entry: String(entry || "")});
    const packages = new Map(kids(kid(lbr, "packages"), "package").map(p => [p.attrs.name, p]));
    const symbols = new Map(kids(kid(lbr, "symbols"), "symbol").map(s => [s.attrs.name, s]));
    const fpCache = new Map(), usedPackages = new Set();
    const footprintFor = pkgName => {
      if (!pkgName || !packages.has(pkgName)) return null;
      if (!fpCache.has(pkgName)) fpCache.set(pkgName, packageFootprint(packages.get(pkgName), {vector, notes, evidence}));
      return fpCache.get(pkgName);
    };
    const symbolNodes = new Set(), rawFamilies = [], outOwner = {library: defs.list};
    // A library's symbol says where a part's name and value go, which a definition has no place for.
    const librarySymbol = (gs, pinNumber) => {
      symbolNodes.add(gs);
      const geo = symbolGeometry(gs, false, pinNumber, notes, () => [], evidence, vector);
      if (evidence) for (const e of gs.children) {
        if (e.name === "text" && /^>(NAME|VALUE)$/i.test(e.text.trim())) evidence.use(e, null, REASON_SCH.place);
        if (e.name === "pin" && e.attrs.direction === "sup") evidence.use(e, null, "A supply symbol in a library imports as a component with a power pin.");
      }
      return geo;
    };
    for (const set of kids(kid(lbr, "devicesets"), "deviceset")) F().guard(notes, () => {
      const dsName = set.attrs.name || "Device", prefix = set.attrs.prefix || "U";
      const desc = kid(set, "description")?.text?.trim() || "";
      const gateList = kids(kid(set, "gates"), "gate"), gates = gateList.length;
      if (!gates) return;
      const devList = kids(kid(set, "devices"), "device");
      const devices = devList.length ? devList : [{attrs: {name: "", package: ""}, children: []}];
      const familyEntries = [];
      for (const device of devices) {
        const pkgName = device.attrs.package || "", devSuffix = device.attrs.name || "";
        const fp = footprintFor(pkgName);
        if (pkgName && !fp) notes.add("Missing package " + pkgName + " referenced by " + dsName);
        if (fp) usedPackages.add(pkgName);
        const pkgNode = pkgName ? packages.get(pkgName) : null;
        const padLists = new Map(kids(kid(device, "connects"), "connect").map(c => [c.attrs.gate + "\u001f" + c.attrs.pin, String(c.attrs.pad || "").trim().split(/\s+/).filter(Boolean)]));
        const symbol = {shapes: [], pins: []}, pinMap = Object.create(null);
        let hasPinMap = false;
        const connectSources = evidence && new Map(kids(kid(device, "connects"), "connect").map(c => [c.attrs.gate + "\u001f" + c.attrs.pin, c]));
        gateList.forEach((g, i) => {
          const gs = symbols.get(g.attrs.symbol);
          if (!gs) { notes.add("Missing symbol " + g.attrs.symbol + " referenced by " + dsName); return; }
          const pinNumber = n => {
            const k = g.attrs.name + "\u001f" + n, pads = padLists.get(k);
            if (connectSources && pads) evidence.use(connectSources.get(k), null, connectSources.get(k).attrs.route === "any" ? REASON_SCH.route : undefined);
            const num = (pads && pads[0]) || pinLabel(n);
            if (pads && (pads.length !== 1 || pads[0] !== num)) { pinMap[num] = pads; hasPinMap = true; }
            return num;
          };
          if (num(g.attrs.x) || num(g.attrs.y)) notes.add(GATE_OFFSETS);
          const geo = librarySymbol(gs, pinNumber), tag = gates > 1 ? {part: i + 1} : {};
          for (const sh of geo.shapes) symbol.shapes.push(Object.assign(sh, tag));
          for (const pin of geo.pins) symbol.pins.push(Object.assign(pin, tag));
          evidence?.use(g, null, gateReason(g));
          evidence?.use(gs);
        });
        if (!symbol.pins.length && !symbol.shapes.length) return;
        if (gates > 1) symbol.parts = gates;
        const ties = copperTies(pkgNode, new Set([...padLists.values()].flat()), [dsName], [...padLists.values()]);
        if (ties.length && !symbol.netTie) { symbol.netTie = true; symbol.netTieGroups = ties.map(g => g.slice()); notes.add("Normally closed solder jumpers import as net ties"); }
        const techNodes = kids(kid(device, "technologies"), "technology");
        const techs = techNodes.length ? techNodes : [null];
        for (const techNode of techs) {
          const tech = techNode?.attrs.name || "";
          const defName = deviceName(dsName, devSuffix, tech);
          const parameters = techNode ? Object.fromEntries(kids(techNode, "attribute").filter(at => at.attrs.name && at.attrs.value != null && !PLACEHOLDERS.has(at.attrs.name.toUpperCase())).map(at => [at.attrs.name, at.attrs.value])) : {};
          const value = parameters.VALUE ?? parameters.Value ?? (yesno(set.attrs.uservalue) ? "" : defName);
          const src = {...sourceOf(defName), ...(pkgName && fp ? {footprint: sourceOf(pkgName)} : {})};
          const footprint = fp ? JSON.parse(JSON.stringify(fp.footprint)) : null, packageDescription = kid(pkgNode, "description");
          if (footprint && packageDescription?.text.trim()) footprint.description = packageDescription.text.trim();
          if (footprint && fp.ties.length && !footprint.netTie) { footprint.netTie = true; footprint.netTieGroups = fp.ties.map(g => g.slice()); }
          const defObj = {id: A.id(), name: defName, description: desc, category: footprint ? "Imported components" : "Imported symbols",
            prefix, value, symbol: JSON.parse(JSON.stringify(symbol)), footprintName: pkgName, ...(footprint ? {footprint} : {}),
            ...(hasPinMap ? {pinMap: Object.assign({}, pinMap)} : {}), parameters, sourceName: name, state: "draft", source: src};
          const key = JSON.stringify([dsName, devSuffix, tech, pkgName, symbol, hasPinMap ? pinMap : null, parameters]);
          const def = defs.add(defObj, key);
          if (evidence) {
            evidence.use(set, def, yesno(set.attrs.uservalue) ? REASON_SCH.uservalue : undefined);
            for (const record of [device, techNode, pkgNode, kid(set, "description"), packageDescription]) if (record) evidence.use(record, def);
            for (const at of kids(techNode, "attribute")) if (Object.hasOwn(parameters, at.attrs.name)) evidence.use(at, def, constant(at));
          }
          const partLabel = deviceName(dsName, pkgName ? "" : devSuffix, tech);
          familyEntries.push({defId: def.id, part: partLabel});
        }
      }
      if (familyEntries.length > 1) {
        if (globalThis.WaffleComponentFamilies?.create) WaffleComponentFamilies.create(outOwner, dsName, familyEntries);
        else rawFamilies.push({id: A.id(), name: dsName, members: familyEntries});
      }
    });
    for (const [pkgName] of packages) {
      if (usedPackages.has(pkgName)) continue;
      const fp = footprintFor(pkgName);
      if (!fp) continue;
      const footprint = JSON.parse(JSON.stringify(fp.footprint));
      if (fp.ties.length && !footprint.netTie) { footprint.netTie = true; footprint.netTieGroups = fp.ties.map(g => g.slice()); }
      const def = defs.add({id: A.id(), name: pkgName, description: kid(packages.get(pkgName), "description")?.text?.trim() || "",
        category: "Imported footprints", prefix: "U", value: pkgName, footprint, sourceName: name, state: "draft", source: sourceOf(pkgName)}, JSON.stringify(["pkg", pkgName, footprint]));
      for (const record of [packages.get(pkgName), kid(packages.get(pkgName), "description")]) if (record) evidence?.use(record, def);
    }
    if (symbolNodes.size) notes.add(SYMBOL_NAMES);
    // A symbol that no device set uses is a definition of its own, as a package is.
    for (const [symbolName, gs] of symbols) if (!symbolNodes.has(gs)) F().guard(notes, () => {
      const {shapes, pins} = librarySymbol(gs, pinLabel), description = kid(gs, "description");
      if (!pins.length && !shapes.length) return;
      const def = defs.add({id: A.id(), name: symbolName, description: description?.text.trim() || "", category: "Imported symbols", prefix: "U", value: symbolName,
        symbol: {shapes, pins}, footprintName: "", sourceName: name, state: "draft", source: sourceOf(symbolName)}, JSON.stringify(["sym", symbolName, shapes, pins]));
      for (const record of [gs, description]) if (record) evidence?.use(record, def);
    });
    const families = outOwner.componentFamilies || rawFamilies;
    return {documents: [], library: defs.list, ...(families.length ? {componentFamilies: families} : {}), notes: notes.list()};
  }
  function readLibrary(name, bytes, options = {}) {
    const evidence = options.fidelity && sourceEvidence(name, options.fidelity);
    const root = parseXML(decodeXML(bytes), evidence), eagle = kid(root, "eagle");
    if (!eagle) throw Error("This is not an Eagle XML file.");
    const result = readLibraryRoot(name, bytes, root, options, evidence);
    evidence?.finish();
    return result;
  }
  function read(name, bytes, io) {
    const evidence = io.fidelity && sourceEvidence(name, io.fidelity);
    const root = parseXML(decodeXML(bytes), evidence), eagle = kid(root, "eagle");
    if (!eagle) throw Error("This is not an Eagle XML file.");
    const drawing = kid(eagle, "drawing");
    if (kid(drawing, "board") || kid(drawing, "schematic") || kid(drawing, "library")) {
      const result = kid(drawing, "board") ? readBoard(name, root, evidence)
        : kid(drawing, "schematic") ? readSchematic(name, root, evidence)
        : readLibraryRoot(name, bytes, root, io, evidence);
      evidence?.finish();
      io.fidelity?.note?.("Eagle counts source elements once across placements. XML grouping elements and individual attribute values have no separate rows.");
      return result;
    }
    throw Error("This Eagle file contains neither a schematic, a board nor a library.");
  }
  return {read, readLibrary, parseXML, decodeXML, length, layers: {TECH, SWAP}, pins: {LENGTH: PIN_LENGTH, FUNCTION: PIN_FUNCTION, nameText: pinNameText}};
})();
