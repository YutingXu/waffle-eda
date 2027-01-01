"use strict";
// Census of EasyEDA designs for tests/e2e/census.cjs: Standard boards and sheets (.json), and Pro projects,
// sheets and boards as V2 rows (.epro, .esch, .epcb) and as the V3 and V4 record log (.epro2, .esch2, .epcb2).
//
// census() lists every object and every field of a source with readers of its own: the "~" fields of a Standard
// shape, the columns of a V2 row and the last state of each log record. A kind is "<document>/<record>":
// std-pcb/TRACK, std-sch/LIB/P (a pin of a placed part), pro-pcb/VIA, pro-footprint/PAD. The columns of a Standard
// shape and a V2 row are named after the published format, a V2 column as its V3 field, so both generations of Pro
// share one table of rules. A column the format does not name is listed by its number and fails until somebody maps
// it. An empty column sets nothing and is not listed.
//
// account() looks for each object and field in the imported model. Units are 0.01 inch on sheets and Standard
// boards and 0.001 inch on Pro boards. A Standard file has Y down, as Waffle; a V2 row has Y up, a V3 sheet down
// unless a record says "up". Board rotations are counter-clockwise, Waffle's clockwise. Standard stores the parts
// of a component where they stand, Pro in a library: those are placed here as EasyEDA places them, and looked for
// where the part's Waffle definition puts them. Lines, arcs and outlines are compared as curves.
const zlib = require("node:zlib");
const {references} = require("./census-report.cjs");
const {close, closeP, angleDiff, turn, placeWaffle, HELD, lost, outside, fmt, same, claim, outlineSegments, arcEnd, arcSweep, accountRows} = require("./census-shared.cjs");

const U = .254, MIL = .0254;
const num = v => { const x = typeof v === "number" ? v : parseFloat(v); return Number.isFinite(x) ? x : NaN; };
const set = v => v !== "" && v !== null && v !== undefined;
const utf8 = b => new TextDecoder("utf-8").decode(b).replace(/^﻿/, "");
const words = s => s.trim().split(/\s+/);

// ------------------------------------------------------------ bytes
function unzip(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), out = new Map();
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw Error("not a ZIP archive");
  for (let n = b.readUInt16LE(end + 10), p = b.readUInt32LE(end + 16); n > 0; n--) {
    const method = b.readUInt16LE(p + 10), size = b.readUInt32LE(p + 20), name = b.toString("utf8", p + 46, p + 46 + b.readUInt16LE(p + 28)), at = b.readUInt32LE(p + 42);
    const from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28), data = b.subarray(from, from + size);
    if (!name.endsWith("/")) out.set(name, method ? zlib.inflateRawSync(data) : data);
    p += 46 + b.readUInt16LE(p + 28) + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}

// ------------------------------------------------------------ Standard: the fields of a shape
const SHEET_STYLE = "strokeColor strokeWidth strokeStyle fillColor id locked", TEXT_SPOT = "visible x y rotation text anchor fontFamily fontSize color";
const STANDARD = {
  sch: {
    W: "points " + SHEET_STYLE, B: "points " + SHEET_STYLE, PL: "points " + SHEET_STYLE, PG: "points " + SHEET_STYLE, PT: "path " + SHEET_STYLE,
    A: "path helper " + SHEET_STYLE, R: "x y radiusX radiusY width height " + SHEET_STYLE, E: "x y radiusX radiusY " + SHEET_STYLE,
    J: "x y radius fillColor id locked", O: "x y id path strokeColor locked", BE: "rotation x1 y1 x2 y2 id locked",
    N: "x y rotation color text id anchor textX textY fontFamily fontSize locked",
    T: "mark x y rotation color fontFamily fontSize fontWeight fontStyle baseline textType text visible anchor id locked pinPart",
    I: "x y width height rotation href id locked",
    LIB: "x y parameters rotation importFlag id packageUuid symbolUuid locked boardId convertToPcb addToBom"
  },
  pcb: {
    TRACK: "strokeWidth layer net points id locked", ARC: "strokeWidth layer net path helper id locked", CIRCLE: "x y radius strokeWidth layer id locked net",
    RECT: "x y width height layer id locked strokeWidth fill transform net", TEXT: "mark x y strokeWidth rotation mirror layer net fontSize text path display id fontFamily locked pinPart",
    VIA: "x y diameter net holeRadius id locked", HOLE: "x y holeRadius id locked",
    PAD: "shape x y width height layer net number holeRadius points rotation id slotLength slotPoints plated locked pasteExpansion maskExpansion holeCenter",
    COPPERAREA: "strokeWidth layer net path clearance fillStyle id connection keepIslands fillData locked name order", SOLIDREGION: "layer net path type id teardrop targetPad targetTrack locked",
    DIMENSION: "layer path id locked", PROTRACTOR: "x y value", SVGNODE: "node",
    LIB: "x y parameters rotation importFlag id side footprintUuid updateTime locked"
  }
};
const FLAG = {P: ["display electric spiceNumber x y rotation id locked", "dot.x dot.y", "line.path line.color", ...["name", "number"].map(k => words(TEXT_SPOT).map(f => k + "." + f).join(" ")), "inverted.visible inverted.x inverted.y", "clock.visible clock.path"],
  F: ["type x y rotation id locked", "dot.x dot.y", "text color textX textY textRotation anchor visible fontFamily fontSize textType textId"]};
const CANVAS = words("viewWidth viewHeight background gridVisible gridColor gridSize canvasWidth canvasHeight gridStyle snapSize unit");
const STANDARD_CANVAS = {sch: [...CANVAS, "altSnap", "originX", "originY"], pcb: [...CANVAS, ...words("routingWidth routingAngle copperVisible altSnap originX originY routeConflict removeLoop")]};
const LAYER_ROW = words("id name color visible active config transparency type");
const named = (names, values, fields = {}) => { values.forEach((v, i) => { if (set(v)) fields[names[i] ?? "column " + i] = v; }); return fields; };
const pairList = text => { const n = String(text).trim().split(/[\s,]+/).map(Number), out = []; for (let i = 0; i + 1 < n.length; i += 2) out.push([n[i], n[i + 1]]); return out; };

function standardDocument(out, file, data, scope, title) {
  const type = String(data.head?.docType ?? data.docType) === "1" ? "sch" : "pcb", K = "std-" + type;
  const doc = {kind: type, edition: "std", file, title: title || data.title, data, entries: []};
  const add = (kind, at, fields, more = {}) => { const e = entry(out, doc, file, kind, at, fields, more); doc.entries.push(e); return e; };
  const at = key => scope + "[" + JSON.stringify(key) + "]", head = add(K, scope, {}, {fieldAt: {}});
  for (const [key, value] of Object.entries(data)) {
    if (["shape", "layers", "DRCRULE", "head", "canvas"].includes(key)) continue;
    head.fields[key] = value; head.fieldAt[key] = at(key);
  }
  for (const [k, v] of Object.entries(data.head || {})) if (set(v)) { head.fields["head." + k] = v; head.fieldAt["head." + k] = at("head") + "[" + JSON.stringify(k) + "]"; }
  if (data.canvas) add(K + "/canvas", at("canvas"), named(STANDARD_CANVAS[type], String(data.canvas).split("~").slice(1)));
  (data.layers || []).forEach((l, i) => add(K + "/layer", at("layers") + "[" + i + "]", named(LAYER_ROW, String(l).split("~"))));
  for (const [group, rules] of Object.entries(data.DRCRULE || {})) {
    const own = rules && typeof rules === "object", e = add(K + "/rule", at("DRCRULE") + "[" + JSON.stringify(group) + "]", own ? {...rules} : {value: rules}, {group, fieldAt: {}});
    if (own) for (const k of Object.keys(rules)) e.fieldAt[k] = e.at + "[" + JSON.stringify(k) + "]";
  }
  (data.shape || []).forEach((raw, i) => {
    const where = scope + ".shape[" + i + "]";
    if (typeof raw !== "string") { add(K + "/shape", where, {value: raw}); return; }
    const [head, ...subs] = raw.split("#@$"), owner = shape(head, K, where, null);
    subs.forEach((s, j) => shape(s, K + "/LIB", where + "#@$" + (j + 1), owner));
  });
  function shape(text, prefix, where, parent) {
    const tag = text.split("~")[0], kind = prefix + "/" + tag;
    // A pin and a net flag are made of parts; what follows a flag's text are the lines it draws.
    if (type === "sch" && Object.hasOwn(FLAG, tag)) {
      const fields = {}, parts = text.split("^^");
      FLAG[tag].forEach((names, i) => named(words(names), (parts[i] || "").split("~").slice(i ? 0 : 1), fields));
      const e = add(kind, where, fields, {parent});
      parts.slice(FLAG[tag].length).forEach(p => p && add(kind + "/drawing", where, {shape: p}, {parent: e}));
      return e;
    }
    const names = STANDARD[type][tag], values = tag === "SVGNODE" ? [text.slice(8)] : text.split("~").slice(1);
    const e = add(kind, where, names ? named(words(names), values) : {row: text}, {parent});
    if (kind === "std-pcb/LIB") e.fields.side ??= "0"; // no side is the same as 0
    if (tag === "LIB" && e.fields.parameters) {
      const p = e.fields.parameters.split("`"); delete e.fields.parameters; e.parameters = {};
      for (let i = 0; i + 1 < p.length; i += 2) { e.parameters[p[i]] = p[i + 1]; add(kind + "/parameter", where, {name: p[i], ...(p[i + 1] && {value: p[i + 1]})}, {parent: e}); }
    }
    return e;
  }
  return doc;
}

// ------------------------------------------------------------ Pro: rows and log records
// The columns of a V2 row, as the V3 record names them.
const TEXT_STYLE = "fontFamily fontSize strokeWidth bold italic origin angle reverse expansion mirror locked";
const COLUMNS = {
  sheet: {
    COMPONENT: "id partId x y rotation isMirror attrs locked", ATTR: "id parentId key value keyVisible valueVisible x y rotation style locked",
    WIRE: "id segments style locked", BUS: "id segments style locked", TEXT: "id x y rotation value style locked", POLY: "id points closed style locked",
    RECT: "id dotX1 dotY1 dotX2 dotY2 radiusX radiusY rotation style locked", CIRCLE: "id centerX centerY radius style locked", ARC: "id startX startY referX referY endX endY style locked",
    ELLIPSE: "id centerX centerY radiusX radiusY rotation style locked", BEZIER: "id points style locked", OBJ: "id objectType x y width height rotation isMirror content locked",
    PIN: "id display electric x y length rotation color pinShape numberStyle locked", PART: "id attrs",
    LINESTYLE: "id strokeColor strokeStyle fillColor strokeWidth fillStyle", FONTSTYLE: "id fillColor color fontFamily fontSize italic bold underline strikeout vAlign hAlign"
  },
  board: {
    LAYER: "layerId layerType layerName use activeColor activeTransparency inactiveColor inactiveTransparency", LAYER_PHYS: "layerId material thickness permittivity lossTangent isKeepIsland",
    CANVAS: "originX originY unit gridX gridY snapX snapY altSnapX altSnapY gridType multiGridType multiGridRatio", ACTIVE_LAYER: "layerId",
    LINE: "id groupId netName layerId startX startY endX endY width locked", ARC: "id groupId netName layerId startX startY endX endY angle width locked",
    VIA: "id groupId netName ruleName centerX centerY holeDiameter viaDiameter viaType topSolderExpansion bottomSolderExpansion locked unusedInnerLayers",
    PAD: "id groupId netName layerId num centerX centerY padAngle hole defaultPad specialPad padOffsetX padOffsetY relativeAngle plated padType topSolderExpansion bottomSolderExpansion topPasteExpansion bottomPasteExpansion locked connectMode spokeSpace spokeWidth spokeAngle unusedInnerLayers",
    POLY: "id groupId netName layerId width path locked", FILL: "id groupId netName layerId width fillStyle path locked", POUR: "id groupId netName layerId width name order path pourType keepIsland locked",
    REGION: "id groupId layerId width ruleType path locked name", STRING: "id groupId layerId x y text " + TEXT_STYLE, FPC_FILL: "id groupId layerId material thickness path locked",
    COMPONENT: "id groupId layerId x y angle attrs locked", ATTR: "id groupId parentId layerId x y key value keyVisible valueVisible " + TEXT_STYLE,
    PADNET: "id groupId componentId num padNet", PAD_NET: "componentId num padNet padId", NET: "netName netType specialColor retainRatline differentialName equalLengthGroup color",
    RULE: "ruleType ruleName enabled ruleContext", IMAGE: "id groupId layerId startX startY width height angle mirror path locked"
  }
};
const DOCUMENT = {SCH: "sheet", SCH_PAGE: "sheet", SYMBOL: "sheet", PCB: "board", FOOTPRINT: "board"}, PREFIX = {SCH: "pro-sch", SCH_PAGE: "pro-sch", SYMBOL: "pro-symbol", PCB: "pro-pcb", FOOTPRINT: "pro-footprint"};
const json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const proDocument = (type, file) => ({kind: type === "PCB" ? "pcb" : type.startsWith("SCH") ? "sch" : type.toLowerCase(), edition: "pro", type, file, entries: [], styles: new Map(), attrs: new Map()});
// A composite (an object of an id, a style by name) opens into its own fields.
function proEntry(out, doc, type, fields, at, more = {}) {
  const style = doc.styles.get(fields.style);
  if (fields.style && !style) fields["style without a row"] = fields.style;
  delete fields.style;
  if (style) { const {id, ...look} = style.fields; Object.assign(fields, look); }
  for (const key of ["hole", "defaultPad"]) if (Array.isArray(fields[key])) { const [kind, a, b, c] = fields[key], text = typeof a !== "number"; fields[key] = key === "hole" ? {holeType: kind, width: a, height: b} : text ? {padType: kind, path: a} : {padType: kind, width: a, height: b, radius: c}; }
  if (Array.isArray(fields.specialPad) && !fields.specialPad.length) delete fields.specialPad;
  for (const k of Object.keys(fields)) if (!set(fields[k])) delete fields[k];
  const e = entry(out, doc, doc.file, PREFIX[doc.type] + "/" + type, at, fields, {type, up: true, ...more});
  doc.entries.push(e);
  if (type === "LINESTYLE" || type === "FONTSTYLE") doc.styles.set(fields.id, e);
  if (type === "ATTR" && set(fields.parentId)) { const k = String(fields.parentId); if (!doc.attrs.has(k)) doc.attrs.set(k, {}); doc.attrs.get(k)[fields.key] = e; }
  return e;
}
function proRows(out, project, file, text, member, name) {
  let doc = null;
  const style = [], rest = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const row = json(line.trim()), at = (member ? member + "#" : "") + "line " + (i + 1);
    if (row?.[0] === "DOCTYPE") {
      doc = proDocument(row[1], file); project.documents.push(doc); doc.name = name;
      doc.entries.push(entry(out, doc, file, PREFIX[doc.type] + "/DOCTYPE", at, {version: row[2]}, {type: "DOCTYPE"}));
      return;
    }
    (Array.isArray(row) && /STYLE$/.test(row[0]) ? style : rest).push({doc, row, at, line});
  });
  // A sheet may name a style before it defines it.
  for (const {doc, row, at, line} of [...style, ...rest]) {
    if (!Array.isArray(row)) { entry(out, doc, file, PREFIX[doc.type] + "/line", at, {line}); continue; }
    const names = COLUMNS[DOCUMENT[doc.type]][row[0]];
    const fields = row[0] === "HEAD" ? {...row[1]} : names ? named(words(names), row.slice(1)) : {row: row.slice(1)};
  if (row[0] === "PAD") olderPad(fields, row);
    const e = proEntry(out, doc, row[0], fields, at);
    if (row[0] === "HEAD") { doc.head = e.fields; doc.title ??= row[1]?.title; }
  }
}
// A pad of the first format has its shape where the later one has its hole, and the hole after it.
function olderPad(fields, row) {
  if (Array.isArray(row[10]) && typeof row[10][0] === "string") return;
  for (const k of words(COLUMNS.board.PAD).slice(9)) delete fields[k];
  fields.defaultPad = row[9]; fields.hole = row.slice(10).find(v => Array.isArray(v) && /ROUND|SLOT|CIRCLE/i.test(v[0]));
}
function proLog(out, project, file, members) {
  const documents = new Map();
  for (const {text, member} of members) {
    let doc = null, client = "";
    text.split("\n").forEach((line, i) => {
      const [, h, d] = /^(\{.*?\})\|\|(.*?)\|?$/.exec(line.trim()) || [], head = h && json(h), data = d ? json(d) : null, at = (member ? member + "#" : "") + "line " + (i + 1);
      if (!head?.type || data === undefined) return;
      if (head.type === "DOCHEAD") { client = String(data.client ?? ""); doc = documents.get(data.uuid) || documents.set(data.uuid, {uuid: data.uuid, type: data.docType, records: new Map()}).get(data.uuid); return; }
      const id = String(head.id ?? head.type), old = doc.records.get(id);
      if (!old || head.ticket > old.ticket || head.ticket === old.ticket && client >= old.client) doc.records.set(id, {type: head.type, id, ticket: head.ticket, client, data, at});
    });
  }
  const live = [...documents.values()].filter(d => !d.records.get("DELETE_DOC")?.data?.isDelete);
  const has = type => live.some(d => d.type === type);
  for (const d of live.sort((a, b) => (a.records.get("META")?.data?.zIndex ?? 0) - (b.records.get("META")?.data?.zIndex ?? 0))) {
    const meta = d.records.get("META");
    if (d.type === "DEVICE") { projectItem(out, project, "device", d.uuid, meta.data, file, meta.at); continue; }
    if (!DOCUMENT[d.type]) { entry(out, null, file, "pro/" + d.type, meta?.at, {title: meta?.data?.title}); continue; }
    const doc = Object.assign(proDocument(d.type, file), {uuid: d.uuid, title: meta?.data?.title, log: true, meta: meta?.data || {}});
    // A sheet file carries its parts' footprints, a board file their symbols: nothing in it places them.
    doc.unplaced = d.type === "SYMBOL" && !has("SCH_PAGE") || d.type === "FOOTPRINT" && !has("PCB");
    project.documents.push(doc);
    for (const r of d.records.values()) {
      if (!r.data) continue;
      const key = json(r.id), keyed = Array.isArray(key) ? key.slice(1) : null, board = DOCUMENT[d.type] === "board";
      const fields = {...r.data, ...(r.type === "META" ? {} : keyed ? {LAYER: {layerId: keyed[0]}, LAYER_PHYS: {layerId: keyed[0]}, PAD_NET: {componentId: keyed[0], num: keyed[1], padId: keyed[2]}, RULE: {ruleType: keyed[0], ruleName: keyed[1]}}[r.type] || {key: r.id} : {id: r.id})};
      proEntry(out, doc, r.type, fields, r.at, {up: board || r.data.yAxisDirection === "up"});
    }
  }
}
function projectItem(out, project, kind, id, info, file, at) {
  const fields = {};
  for (const [k, v] of Object.entries(info || {})) if (k === "attributes") for (const [a, x] of Object.entries(v || {})) { if (set(x)) fields["attribute." + a] = x; } else if (set(v)) fields[k] = v;
  project[kind].set(String(id), {id: String(id), info, entry: entry(out, null, file, "project/" + kind, at, fields, {project, key: String(id)})});
}
function proArchive(out, file, files) {
  const project = {file, documents: [], device: new Map(), symbol: new Map(), footprint: new Map()};
  const logs = [...files.keys()].filter(k => /\.epru$/i.test(k)).sort(), text = k => utf8(files.get(k));
  if (logs.length) proLog(out, project, file, logs.map(member => ({member, text: text(member)})));
  const used = new Set(logs), index = [...files.keys()].find(k => /(^|\/)project\.json$/i.test(k));
  if (index && !logs.length) {
    used.add(index);
    for (const [key, values] of Object.entries(json(text(index)) || {})) {
      const kind = {devices: "device", symbols: "symbol", footprints: "footprint"}[key], at = index + "#$[" + JSON.stringify(key) + "]";
      if (!kind) { entry(out, null, file, "project/" + key, at, {value: values}, {project}); continue; }
      for (const [id, info] of Object.entries(values)) projectItem(out, project, kind, id, info, file, at + "[" + JSON.stringify(id) + "]");
    }
    project.index = json(text(index)) || {};
  }
  if (!logs.length) for (const k of [...files.keys()].sort()) if (/\.(esym|efoo|esch|epcb)$/i.test(k)) { used.add(k); proRows(out, project, file, text(k), k, k.split("/").pop().replace(/\.[^.]+$/, "")); }
  for (const k of files.keys()) if (!used.has(k)) entry(out, null, file, "archive/member", k, {name: k});
  return project;
}

function entry(out, doc, file, kind, at, fields, more = {}) {
  const e = {kind, id: file + ": " + at + (fields.id ? " " + fields.id : ""), fields};
  Object.defineProperties(e, Object.fromEntries(Object.entries({doc, file, at, fieldAt: {}, ...more}).map(([k, value]) => [k, {value, writable: true}])));
  out.push(e);
  return e;
}
function census(files) {
  const out = [], documents = [], folder = {file: "", documents: [], device: new Map(), symbol: new Map(), footprint: new Map()};
  for (const {name, bytes} of files) {
    if (/\.eprj3$/i.test(name)) { 
      const {profile = {}, ...head} = json(utf8(bytes)) || {};
      entry(out, null, name, "index", "$", head);
      for (const [group, list] of Object.entries(profile)) for (const [id, info] of Object.entries(list || {})) entry(out, null, name, "index/" + group, "$.profile." + group + "." + id, {...info}, {siblings: Object.values(list)});
      continue;
    }
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) { const p = proArchive(out, name, unzip(bytes)); documents.push(...p.documents.map(d => Object.assign(d, {project: p}))); continue; }
    const text = utf8(bytes).trim();
    if (/^\{[^\n]*\}\|\|/.test(text)) { const p = {...folder, file: name, documents: []}; proLog(out, p, name, [{text: utf8(bytes)}]); documents.push(...p.documents.map(d => Object.assign(d, {project: p}))); continue; }
    if (text[0] === "[") { const p = {...folder, file: name, documents: []}; proRows(out, p, name, utf8(bytes), "", name.replace(/\.[^.]+$/, "")); documents.push(...p.documents.map(d => Object.assign(d, {project: p}))); continue; }
    const data = JSON.parse(text);
    if (!Array.isArray(data.schematics)) { documents.push(standardDocument(out, name, data, "$")); continue; }
    for (const [list, type] of [[data.schematics, "schematics"], [data.pcbs || [], "pcbs"]]) list.forEach((s, i) => {
      const d = typeof s.dataStr === "string" ? JSON.parse(s.dataStr) : s.dataStr || s;
      documents.push(standardDocument(out, name, d, "$." + type + "[" + i + "]" + (s.dataStr ? ".dataStr" : ""), s.title));
    });
    for (const [key, value] of Object.entries(data)) if (key !== "schematics" && key !== "pcbs" && set(value)) entry(out, null, name, "std-project", "$[" + JSON.stringify(key) + "]", {[key]: value});
  }
  Object.defineProperty(out, "documents", {value: documents});
  return out;
}

// ------------------------------------------------------------ curves, sampled every degree
const DEG = Math.PI / 180, CURVE = .012;
function sweep(c, rx, ry, phi, from, by) {
  const n = Math.max(2, Math.ceil(Math.abs(by) / DEG));
  return Array.from({length: n + 1}, (_, i) => { const t = from + by * i / n, q = turn([rx * Math.cos(t), ry * Math.sin(t)], phi); return [c[0] + q[0], c[1] + q[1]]; });
}
// The arc of `angle` degrees from a to b, counter-clockwise in the axes of the points.
function chordArc(a, b, angle) {
  const h = angle * DEG / 2, m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], d = [b[0] - a[0], b[1] - a[1]];
  if (!(Math.abs(Math.sin(h)) > 1e-9)) return [a, b];
  const k = 1 / (2 * Math.tan(h)), c = [m[0] - d[1] * k, m[1] + d[0] * k];
  return sweep(c, Math.hypot(a[0] - c[0], a[1] - c[1]), Math.hypot(a[0] - c[0], a[1] - c[1]), 0, Math.atan2(a[1] - c[1], a[0] - c[0]), 2 * h);
}
// The arc from a to c through b.
function arcThrough(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return [a, c];
  const s = p => p[0] ** 2 + p[1] ** 2, o = [(s(a) * (b[1] - c[1]) + s(b) * (c[1] - a[1]) + s(c) * (a[1] - b[1])) / d, (s(a) * (c[0] - b[0]) + s(b) * (a[0] - c[0]) + s(c) * (b[0] - a[0])) / d];
  const at = p => Math.atan2(p[1] - o[1], p[0] - o[0]), ccw = (from, to) => ((to - from) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI), whole = ccw(at(a), at(c)), r = Math.hypot(a[0] - o[0], a[1] - o[1]);
  return sweep(o, r, r, 0, at(a), ccw(at(a), at(b)) < whole ? whole : whole - 2 * Math.PI);
}
const ellipse = (c, rx, ry, phi = 0) => sweep(c, rx, ry, phi, 0, 2 * Math.PI);
// An SVG path (M L H V A C Q Z) as one list of points for each of its lines.
function svgRings(text) {
  const rings = [], t = String(text).match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || [];
  let i = 0, op = "", p = [0, 0], ring = null;
  const n = () => +t[i++], pt = rel => { const x = n(), y = n(); return rel ? [p[0] + x, p[1] + y] : [x, y]; }, to = q => { ring.push(q); p = q; };
  while (i < t.length) {
    if (/[a-zA-Z]/.test(t[i])) op = t[i++];
    const rel = op === op.toLowerCase();
    switch (op.toUpperCase()) {
      case "M": p = pt(rel); ring = [p]; rings.push(ring); op = rel ? "l" : "L"; break;
      case "L": to(pt(rel)); break;
      case "H": to([(rel ? p[0] : 0) + n(), p[1]]); break;
      case "V": to([p[0], (rel ? p[1] : 0) + n()]); break;
      case "Z": to(ring[0]); op = ""; break; // (a number after it is no command)
      case "C": case "Q": {
        const a = p, c = op.toUpperCase() === "C" ? [pt(rel), pt(rel), pt(rel)] : [pt(rel), pt(rel)], all = [a, ...c];
        for (let k = 1; k <= 48; k++) { let q = all; while (q.length > 1) q = q.slice(1).map((b, j) => [q[j][0] + (b[0] - q[j][0]) * k / 48, q[j][1] + (b[1] - q[j][1]) * k / 48]); ring.push(q[0]); }
        p = c.at(-1); break;
      }
      case "A": {
        // W3C SVG, implementation notes: from end points to a centre.
        let rx = Math.abs(n()), ry = Math.abs(n()); const phi = n(), large = n(), cw = n(), a = p, b = pt(rel), [x, y] = turn([(a[0] - b[0]) / 2, (a[1] - b[1]) / 2], -phi);
        const grow = Math.sqrt(Math.max(1, x * x / rx / rx + y * y / ry / ry)); rx *= grow; ry *= grow;
        const q = (large === cw ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry) / (rx * rx * y * y + ry * ry * x * x) - 1)), c = [q * rx * y / ry, -q * ry * x / rx], o = turn(c, phi);
        const from = Math.atan2((y - c[1]) / ry, (x - c[0]) / rx), end = Math.atan2((-y - c[1]) / ry, (-x - c[0]) / rx), by = ((end - from) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
        ring.push(...sweep([o[0] + (a[0] + b[0]) / 2, o[1] + (a[1] + b[1]) / 2], rx, ry, phi, from, cw ? by : by - 2 * Math.PI).slice(1)); p = b; break;
      }
      default: throw Error("path command " + op);
    }
  }
  return rings;
}
const roundRect = (x, y, w, h, rx, ry) => {
  rx ||= ry || 0; ry ||= rx;
  const corner = (cx, cy, from) => rx ? sweep([cx, cy], rx, ry, 0, from * DEG, 90 * DEG) : [[cx, cy]];
  const ring = [...corner(x + rx, y + ry, 180), ...corner(x + w - rx, y + ry, 270), ...corner(x + w - rx, y + h - ry, 0), ...corner(x + rx, y + h - ry, 90)];
  return [...ring, ring[0]];
};
// A Pro path: [x, y, "L", x, y…, "ARC", degrees, x, y, "CIRCLE", cx, cy, r, "R", x, y, w, h, rotation, radius], or a list of them.
function proRings(path) {
  if (Array.isArray(path?.[0])) return path.flatMap(proRings);
  const rings = [], a = path || []; let ring = null, i = 0;
  while (i < a.length) {
    const op = a[i];
    if (op === "CIRCLE") { rings.push(ellipse([a[i + 1], a[i + 2]], a[i + 3], a[i + 3])); i += 4; }
    else if (op === "R") {
      const [x, y, w, h, angle = 0, r = 0] = a.slice(i + 1, i + 7), c = [x + w / 2, y - h / 2];
      rings.push(roundRect(-w / 2, -h / 2, w, h, r, r).map(p => turn(p, angle)).map(p => [p[0] + c[0], p[1] + c[1]])); i += 7;
    } else if (op === "ARC" || op === "CARC") { ring.push(...chordArc(ring.at(-1), [a[i + 2], a[i + 3]], a[i + 1]).slice(1)); i += 4; }
    else if (typeof op === "string") i++;
    else { if (!ring) rings.push(ring = []); ring.push([op, a[i + 1]]); i += 2; }
  }
  return rings;
}
const toLine = (p, a, b) => { const d = [b[0] - a[0], b[1] - a[1]], l = d[0] ** 2 + d[1] ** 2, t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l)) : 0; return Math.hypot(p[0] - a[0] - t * d[0], p[1] - a[1] - t * d[1]); };
const onCurve = (p, line) => { for (let i = 1; i < line.length; i++) if (toLine(p, line[i - 1], line[i]) <= CURVE) return true; return false; };
const loop = (pts, closed) => closed && pts.length > 2 && !closeP(pts[0], pts.at(-1), 1e-9) ? [...pts, pts[0]] : pts;
const sameCurve = (a, b) => a.every(p => onCurve(p, b)) && b.every(p => onCurve(p, a));
const contour = edges => edges.flatMap(s => s.kind === "line" ? [s.a, s.b] : sweep(s.c, s.r, -s.r, 0, s.start * DEG, arcSweep(s) * DEG));
const inRing = (p, ring) => { let odd = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) if (ring[i][1] > p[1] !== ring[j][1] > p[1] && p[0] < (ring[j][0] - ring[i][0]) * (p[1] - ring[i][1]) / (ring[j][1] - ring[i][1]) + ring[i][0]) odd = !odd; return odd; };

// ------------------------------------------------------------ the imported model
const LAYERS = {
  std: {1: "Top", 2: "Bottom", 3: "Silk", 4: "Bottom silk", 5: "Top paste", 6: "Bottom paste", 7: "Top mask", 8: "Bottom mask", 10: "Outline", 11: "Multi", 12: "Mechanical", 13: "Mechanical 13", 14: "Mechanical 14", 15: "Mechanical 16"},
  pro: {1: "Top", 2: "Bottom", 3: "Silk", 4: "Bottom silk", 5: "Top mask", 6: "Bottom mask", 7: "Top paste", 8: "Bottom paste", 9: "Mechanical 13", 10: "Mechanical 14", 11: "Outline", 12: "Multi", 13: "Mechanical", 14: "Mechanical 16"}
};
const isCopper = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || ""), isBottom = l => /^Bottom/.test(l || "");
const OTHER_SIDE = {Top: "Bottom", Silk: "Bottom silk", "Top mask": "Bottom mask", "Top paste": "Bottom paste", "Mechanical 13": "Mechanical 14"};
const flipLayer = l => OTHER_SIDE[l] || Object.keys(OTHER_SIDE).find(k => OTHER_SIDE[k] === l) || l;
function layerName(ctx, doc, id) {
  const first = doc.edition === "std" ? 20 : 14;
  if (LAYERS[doc.edition][id]) return LAYERS[doc.edition][id];
  if (+id > first && +id <= first + 32) return "Inner " + (+id - first);
  // A layer of the designer's own is a mechanical layer under its name.
  const title = doc.entries.find(e => e.type === "LAYER" && String(e.fields.layerId) === String(id))?.fields.layerName, names = ctx.docOf.get(boardOf(ctx, doc))?.layerNames || {};
  return Object.keys(names).find(k => names[k] === title) || null;
}
const boardOf = (ctx, doc) => doc.kind === "footprint" ? placement(ctx, doc)?.doc : doc;

function view(imported, files, entries) {
  const model = imported.model, docs = model.documents || [], report = new Map(), docOf = new Map(), documents = entries.documents;
  for (const row of imported.report?.kinds || []) for (const r of references(row)) report.set(r.file + "\0" + r.object, {status: r.status, reason: r.reason || ""});
  for (const [kind, name] of [["sch", "schematic"], ["pcb", "pcb"]]) { const mine = docs.filter(d => d.kind === name); documents.filter(d => d.kind === kind).forEach((d, i) => docOf.set(d, mine[i])); }
  return {model, docs, documents, docOf, report, defs: new Map(model.library.map(d => [d.id, d])), rules: model.rules?.list || [], notes: imported.report?.notes || [], // what the user reads, each note once
    claimed: new Set(), cache: new Map()};
}
const cached = (ctx, key, make) => { if (!ctx.cache.has(key)) ctx.cache.set(key, make()); return ctx.cache.get(key); };
// What the model draws: a document's own objects, or those of one placed part, where they stand. {type, o, pts | at, angle, part}
function stage(ctx, doc, part = null) {
  return cached(ctx, part || doc, () => {
    const out = [], put = (type, o, more) => out.push({type, o, part, ...more});
    if (!part) { for (const o of doc.items) if (o.kind !== "part") put(o.kind, o, {pts: o.points && loop(o.points, o.closed), at: [o.x, o.y], angle: o.angle || 0}); return out; }
    const def = ctx.defs.get(part.def), sheet = doc.kind === "schematic", place = p => placeWaffle(part, p), own = s => !s.part || s.part === (part.unit || 1);
    draw(put, (sheet ? def.symbol : def.footprint).shapes.filter(own), place, part.angle || 0);
    if (sheet) for (const o of def.symbol.pins.filter(own)) put("pin", o, {at: place([o.x, o.y]), text: (def.schDrawing?.pins || []).find(t => own(t) && closeP(t.end, [o.x, o.y]))});
    else for (const o of def.footprint.pads) put("pad", o, {at: place([o.x, o.y]), angle: (o.angle || 0) + (part.angle || 0), net: part.pinNets?.[o.number] || o.net || ""});
    for (const o of [...part.boardLabels || [], ...part.hiddenBoardLabels || []]) put("field", o, {at: place(o.at), angle: o.angle + (part.angle || 0)});
    return out;
  });
}
function draw(put, shapes, place, angle) {
  for (const o of shapes) put(o.kind, o, o.kind === "circle" ? {pts: ellipse(place([o.x, o.y]), o.r, o.r)} : o.kind === "path" ? {pts: loop(o.points, o.closed).map(place)} : {at: place([o.x, o.y]), angle: (o.angle || 0) + angle});
}
const symbolStage = (ctx, def) => cached(ctx, def, () => {
  const out = [], put = (type, o, more) => out.push({type, o, def, ...more});
  draw(put, def.symbol.shapes, p => p, 0);
  for (const o of def.symbol.pins) put("pin", o, {at: [o.x, o.y], text: (def.schDrawing?.pins || []).find(t => (t.part || 0) === (o.part || 0) && closeP(t.end, [o.x, o.y]))});
  return out;
});
const parts = doc => doc?.items.filter(i => i.kind === "part") || [];

// Pro: which library entry a component is made of. {device, symbol, footprint} are the source's own documents.
const attribute = (doc, e, key) => doc.attrs.get(e.fields.id)?.[key]?.fields.value ?? e.fields.attrs?.[key];
const deviceOf = (doc, e) => doc.project.device.get(String(attribute(doc, e, "Device")));
function library(doc, kind, key) {
  const mine = doc.project.documents.filter(d => d.kind === kind);
  return key != null && mine.find(d => [d.uuid, d.name, d.head?.uuid, d.head?.id].some(k => k != null && String(k) === String(key))) || null;
}
const madeOf = (ctx, doc, e, kind) => cached(ctx, kind + "\0" + e.id, () => {
  const device = deviceOf(doc, e)?.info.attributes || {}, title = kind === "symbol" ? "Symbol" : "Footprint";
  return library(doc, kind, attribute(doc, e, title)) || library(doc, kind, device[title]) || kind === "symbol" && library(doc, kind, String(e.fields.partId || "").split(".")[0]) || null;
});
// The component that shows a library document, and the part the model has for it.
function placement(ctx, doc, unit = 0) {
  return cached(ctx, doc.file + "\0" + doc.kind + "\0" + (doc.uuid || doc.name || doc.head?.uuid) + "\0" + unit, () => {
    for (const d of ctx.documents) if (d.project === doc.project && d.kind === (doc.kind === "symbol" ? "sch" : "pcb")) for (const e of d.entries)
      if (e.type === "COMPONENT" && madeOf(ctx, d, e, doc.kind) === doc && (!unit || unitOf(ctx, d, e) === unit)) { const item = partOf(ctx, d, e); if (item) return {doc: d, e, item}; }
    return null;
  });
}
const partRows = doc => doc.entries.filter(e => e.type === "PART");
function unitOf(ctx, doc, e) {
  const symbol = madeOf(ctx, doc, e, "symbol"), rows = symbol ? partRows(symbol) : [], i = rows.findIndex(r => r.fields.id === e.fields.partId);
  return rows.length < 2 ? 1 : i >= 0 && symbol.log ? i + 1 : +(/\.(\d+)$/.exec(e.fields.partId)?.[1] || 1);
}
// The unit a symbol's record belongs to: its partId (V3), or the last PART row above it (V2).
function unitAt(e) {
  const rows = partRows(e.doc);
  if (rows.length < 2) return 0;
  if (e.doc.log) return rows.findIndex(r => r.fields.id === (e.fields.partId ?? e.doc.entries.find(x => x.fields.id === e.fields.parentId)?.fields.partId)) + 1;
  const above = rows.filter(r => e.doc.entries.indexOf(r) < e.doc.entries.indexOf(e)).at(-1);
  return +(/\.(\d+)$/.exec(above?.fields.id)?.[1] || 0);
}
const partOf = (ctx, doc, e) => cached(ctx, "part\0" + e.id, () => {
  const at = point(doc, e, [num(e.fields.x), num(e.fields.y)]), ref = attribute(doc, e, "Designator");
  const here = parts(ctx.docOf.get(doc)).filter(i => closeP([i.x, i.y], at) && !ctx.claimed.has(i)), hit = here.find(i => i.ref === ref || ref && i.ref === String(ref).replace(/\.\d+$/, "")) || here[0];
  if (hit) ctx.claimed.add(hit);
  return hit || null;
});

// ------------------------------------------------------------ where the source puts things
const sheetLike = doc => doc.kind === "sch" || doc.kind === "symbol";
function point(doc, e, [x, y]) {
  if (doc.edition === "pro") { const s = sheetLike(doc) ? U : MIL; return [x * s, (e.up ? -1 : 1) * y * s]; }
  const canvas = doc.kind === "pcb" && doc.entries.find(c => c.kind === "std-pcb/canvas")?.fields;
  return [(x - (canvas ? num(canvas.originX) || 0 : 0)) * U, (y - (canvas ? num(canvas.originY) || 0 : 0)) * U];
}
const onBottom = (ctx, doc, e) => layerName(ctx, doc, e.fields.layerId) === "Bottom";
// A Pro footprint stands turned over top to bottom on the bottom side, then turned with its component.
function put(ctx, e, p) {
  if (e.doc.kind !== "footprint") return point(e.doc, e, p);
  const {doc, e: c} = placement(ctx, e.doc), q = turn([p[0], onBottom(ctx, doc, c) ? -p[1] : p[1]], num(c.fields.angle) || 0);
  return point(doc, c, [num(c.fields.x) + q[0], num(c.fields.y) + q[1]]);
}
// A counter-clockwise source angle on a board or in a Pro file, as Waffle's clockwise one.
function spin(ctx, e, angle) {
  if (e.doc.kind !== "footprint") return -angle;
  const {doc, e: c} = placement(ctx, e.doc);
  return -((onBottom(ctx, doc, c) ? -angle : angle) + (num(c.fields.angle) || 0));
}
const side = (ctx, e, layer) => { const pl = e.doc.kind === "footprint" && placement(ctx, e.doc); return pl && onBottom(ctx, pl.doc, pl.e) ? flipLayer(layer) : layer; };
// The model objects an entry can be: its document's, or those of the part it belongs to.
function pool(ctx, e) {
  const doc = e.doc, all = stage(ctx, ctx.docOf.get(boardOf(ctx, doc)) || {items: []});
  if (doc.kind === "symbol") { const unit = unitAt(e), pl = placement(ctx, doc, unit) || placement(ctx, doc), def = pl && ctx.defs.get(pl.item.def); return def ? symbolStage(ctx, def).filter(t => !unit || t.o.part === unit) : []; }
  if (doc.kind === "footprint") { const pl = placement(ctx, doc); return pl ? [...stage(ctx, ctx.docOf.get(pl.doc), pl.item), ...all] : []; }
  const part = e.parent && found(ctx, e.parent)?.o;
  return part?.kind === "part" ? [...stage(ctx, ctx.docOf.get(doc), part), ...all] : all;
}
// The rings a source shape draws, in its own units, and whether they close.
const flat = list => typeof list[0] === "number" ? pairList(list.join(" ")) : list.map(p => [p.x, p.y]);
const RINGS = {
  TRACK: f => [pairList(f.points)], W: f => [pairList(f.points)], B: f => [pairList(f.points)], PL: f => [pairList(f.points)], PG: f => [pairList(f.points)], PT: f => svgRings(f.path), A: f => svgRings(f.path),
  R: f => [roundRect(num(f.x), num(f.y), num(f.width), num(f.height), num(f.radiusX) || 0, num(f.radiusY) || 0)], E: f => [ellipse([num(f.x), num(f.y)], num(f.radiusX), num(f.radiusY) || num(f.radiusX))],
  SOLIDREGION: f => svgRings(f.path), COPPERAREA: f => svgRings(f.path), LINE: f => [[[f.startX, f.startY], [f.endX, f.endY]]], CARC: f => RINGS.ARC(f), POUR: f => proRings(f.path), FILL: f => proRings(f.path), REGION: f => proRings(f.path), FPC_FILL: f => proRings(f.path),
  ARC: f => f.path ? svgRings(f.path) : f.angle != null ? [chordArc([f.startX, f.startY], [f.endX, f.endY], f.angle)] : [arcThrough([f.startX, f.startY], [f.referX, f.referY], [f.endX, f.endY])],
  CIRCLE: f => [ellipse([num(f.x ?? f.centerX), num(f.y ?? f.centerY)], num(f.radius), num(f.radius))],
  ELLIPSE: (f, ccw) => [ellipse([f.centerX, f.centerY], f.radiusX, f.radiusY, ccw * (f.rotation || 0) * DEG)], POLY: f => f.path ? proRings(f.path) : [flat(f.points)], BUS: f => f.segments.map(flat), WIRE: f => f.segments.map(flat),
  RECT: (f, ccw) => { // ccw: 1, or -1 where Y points down
    if (f.dotX1 == null) return [roundRect(num(f.x), num(f.y), num(f.width), num(f.height))];
    const w = Math.abs(f.dotX2 - f.dotX1), h = Math.abs(f.dotY2 - f.dotY1), c = [(f.dotX1 + f.dotX2) / 2, (f.dotY1 + f.dotY2) / 2];
    return [roundRect(-w / 2, -h / 2, w, h, f.radiusX, f.radiusY).map(p => turn(p, ccw * (f.rotation || 0))).map(p => [p[0] + c[0], p[1] + c[1]])];
  }
};
const AREAS = ["SOLIDREGION", "COPPERAREA", "FILL", "POUR", "REGION", "FPC_FILL", "PG"];
const tagOf = e => e.kind.split("/").at(-1);
const layerOf = (ctx, e) => e.fields.layer != null || e.fields.layerId != null ? side(ctx, e, layerName(ctx, e.doc, e.fields.layer ?? e.fields.layerId)) : undefined;
// What the rule of an entry finds for it, looked for once. Anything may ask for it first: a device for its parts.
const target = (ctx, e) => cached(ctx, e, () => RULES[e.kind]?.find?.(e, ctx) || null);
const found = (ctx, e) => { const t = e && target(ctx, e); return t && !t.missing ? t : null; };
// A drawn shape: the model object with the same curve, on the same layer if there is one.
function drawn(e, ctx) {
  const tag = tagOf(e), layer = layerOf(ctx, e), rings = RINGS[tag](e.fields, e.up ? 1 : -1).filter(r => r.length > 1).map(r => loop(r, AREAS.includes(tag)).map(p => put(ctx, e, p)));
  const edge = layer === "Outline" || tag === "SOLIDREGION" && e.fields.type === "npth" || tag === "FILL" && layer === "Multi" && !e.fields.netName;
  if (edge) {
    const line = contourLines(ctx.docOf.get(boardOf(ctx, e.doc)));
    return rings.every(r => r.every(p => line.some(l => onCurve(p, l)))) ? {edge: true, o: {}} : {missing: "the board shape does not follow it"};
  }
  const list = pool(ctx, e).filter(t => t.pts);
  if (tag === "COPPERAREA" || tag === "POUR") rings.length = 1;
  if (AREAS.includes(tag) && rings.length > 1) {
    const on = filled(ctx, list.filter(t => t.o.layer === layer), rings);
    return on.missing ? filled(ctx, list, rings) : on;
  }
  const targets = [];
  for (const ring of rings) {
    const like = list.filter(t => !ctx.claimed.has(t.o) && sameCurve(t.o.regionShape ? regionRing(t) : t.pts, ring)), hit = like.find(t => t.o.layer === layer) || like[0];
    if (!hit) return {missing: "no object of the model has its shape"};
    ctx.claimed.add(hit.o); targets.push(hit);
  }
  const cut = targets.find(t => t.o.regionShape?.cutouts?.length);
  return cut ? {missing: "the model cuts holes in it"} : {...targets[0], all: targets};
}
// An area of several rings is filled by even-odd, a ring given twice counting once: the objects made of its lines must fill the same points, which are asked on both sides of every line.
function filled(ctx, list, given) {
  const rings = given.filter((r, i) => !given.slice(0, i).some(q => sameCurve(q, r))), odd = (p, all) => all.filter(r => inRing(p, r)).length % 2 === 1;
  const all = list.filter(t => !ctx.claimed.has(t.o) && t.pts.every(p => rings.some(r => onCurve(p, r)))), has = all.map(t => t.o.regionShape ? [regionRing(t), ...(t.o.regionShape.cutouts || []).map(c => regionRing(t, c))] : [t.pts]);
  if (!all.length) return {missing: "no object of the model follows its rings"};
  const spots = rings.flatMap(r => r.slice(1).flatMap((b, i) => { const a = r[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]); return !l ? [] : [.13, .38, .62, .87].flatMap(f => [.02, -.02].map(d => [a[0] + (b[0] - a[0]) * f - (b[1] - a[1]) / l * d, a[1] + (b[1] - a[1]) * f + (b[0] - a[0]) / l * d])); }));
  const wrong = spots.find(p => has.filter(own => odd(p, own)).length !== (odd(p, rings) ? 1 : 0));
  if (wrong) return {missing: "its copper differs at " + fmt(wrong)};
  for (const t of all) ctx.claimed.add(t.o);
  return {...all[0], all};
}
const regionRing = (t, c = t.o.regionShape.contour) => loop(contour(c), true).map(p => t.part ? placeWaffle(t.part, p) : p);
const contourLines = doc => [doc.boardShape?.contour, ...doc.boardShape?.cutouts || []].filter(Boolean).map(c => loop(contour(c), true));
const spotOf = (e, x = "x", y = "y") => [num(e.fields[x]), num(e.fields[y])];
// An object at a point: the one of the kind there that `like` prefers.
const standing = (types, like = () => true, x, y) => (e, ctx) => {
  const at = put(ctx, e, spotOf(e, x, y)), here = pool(ctx, e).filter(t => types.includes(t.type) && !ctx.claimed.has(t.o) && closeP(t.at, at)), hit = here.find(t => like(t, e, ctx)) || here[0];
  if (!hit) return {missing: "no " + types[0] + " at its place"};
  ctx.claimed.add(hit.o);
  return hit;
};

// ------------------------------------------------------------ the fields
const ID = "an identifier inside the file; the links it makes are checked through what they join";
const COLOUR = "a screen colour; Waffle draws sheets in its own";
const CACHE = "a drawing EasyEDA derives from the other fields";
const LIBRARY_ID = "the entry's identifier in EasyEDA's online library";
const FACE = "EasyEDA's usual typeface, for which Waffle has its own";
const GRID = {lost: "the fill style", told: /grid fill or none/};
const USUAL = outside("the value that asks for nothing");
const ON = [1, "1", true], yes = v => ON.includes(v);
const near = (model, want, what, tol) => close(model, want, tol) ? HELD : lost(what + " is " + fmt(model) + ", source " + fmt(want));
const edgeOr = fn => (v, e, ctx, t) => t?.edge ? outside("the board's edge has no width, net or layer of its own") : fn(v, e, ctx, t);
const byShape = (v, e, ctx, t) => t && !t.missing ? HELD : lost("the shape is not in the model"); // drawn() and standing() compared it
// A check that only asks again what the finding of the object compared.
const placed = fn => Object.assign(fn, {placing: true});
placed(byShape);
const textPlace = placed((v, e, ctx, t) => t?.at && closeP(t.at, put(ctx, e, spotOf(e))) ? HELD : lost("place of the text"));
const unit = e => sheetLike(e.doc) || e.doc.edition === "std" ? U : MIL;
const locked = (v, e, ctx, t) => {
  if (e.parent || e.doc.kind === "footprint" || e.doc.kind === "symbol") return outside("the shapes of a part move with it");
  if (t?.edge) return yes(v) ? {lost: "the board shape has no lock", told: /Locks on board outline drawings not kept/} : USUAL;
  return !yes(v) ? t?.o?.locked ? lost("the model locks it") : HELD : (t?.all || [t]).every(x => x?.o?.locked) ? HELD : lost("the model does not lock it");
};
const layer = edgeOr((v, e, ctx, t) => {
  const want = layerOf(ctx, e), has = t?.o?.layer ?? (t?.o?.style === "package" ? t.part?.layer === "Bottom" ? "Mechanical 14" : "Mechanical 13" : undefined);
  return has === want ? HELD : lost("layer is " + fmt(has) + ", source " + fmt(want));
});
const net = edgeOr((v, e, ctx, t) => e.parent || e.doc.kind === "footprint" ? outside("a part's copper has the net of its pads") : !isCopper(layerOf(ctx, e)) && layerOf(ctx, e) !== undefined && layerOf(ctx, e) !== "Multi" ? outside("only copper has a net") : same(v, t?.o?.net, "net"));
const width = edgeOr((v, e, ctx, t) => near(t?.o?.width, num(v) * unit(e), "stroke width"));
const fill = (v, e, ctx, t) => !!t?.o?.fill === !/^none$/i.test(v) ? HELD : lost("fill is " + fmt(t?.o?.fill));
const dash = v => /^(0|none|solid)$/i.test(v) ? outside("Waffle draws every line solid") : lost("a dashed or dotted line");
const DRAW = {id: () => outside(ID), locked, layer, layerId: layer, net, netName: net, strokeWidth: width, width, strokeStyle: dash, fillColor: fill, fillStyle: fill, strokeColor: () => outside(COLOUR), helper: () => outside(CACHE), partId: byShape};
for (const k of ["points", "path", "x", "y", "x1", "y1", "x2", "y2", "radius", "radiusX", "radiusY", "height", "startX", "startY", "endX", "endY", "referX", "referY", "centerX", "centerY", "angle", "dotX1", "dotY1", "dotX2", "dotY2", "rotation", "segments"]) DRAW[k] = byShape;
// 0 is no group.
DRAW.groupId = v => v === 0 || v === "0" ? outside("not in a group") : lost("the group");
DRAW.zIndex = () => outside("drawing order");
const TOLD = {strokeStyle: /Dashed and dotted lines are drawn solid/, groupId: /Groups of objects are not kept/};
const RULES = {};
const rule = (kinds, spec) => { for (const k of kinds.split(" ")) RULES[k] = {...spec, told: {...TOLD, ...spec.told}}; };
const NO_STYLE = {"style without a row": () => outside("the file does not define the style it names"), yAxisDirection: byShape}; // point() turns the axis
const without = (keys, from = DRAW) => Object.fromEntries(Object.entries(from).filter(([k]) => !keys.includes(k)));

// Standard boards.
rule("std-pcb/TRACK std-pcb/ARC std-pcb/CIRCLE std-pcb/LIB/TRACK std-pcb/LIB/ARC std-pcb/LIB/CIRCLE", {find: drawn, fields: DRAW});
const solid = v => v === "none"; // with a stroke, an outline
rule("std-pcb/RECT std-pcb/LIB/RECT", {find: drawn, fields: {...DRAW, width: byShape, transform: byShape, fill: (v, e, ctx, t) => t?.edge ? outside("the board's edge") : !!t?.o?.fill !== (solid(v) && num(e.fields.strokeWidth) > 0) ? HELD : lost("fill is " + fmt(t?.o?.fill))}});
const REGION_TYPE = {solid: t => t.o.fill && !t.o.keepout && t.o.layer !== "Keepout", cutout: t => t.o.keepout || t.o.layer === "Keepout", npth: t => t.edge};
rule("std-pcb/SOLIDREGION std-pcb/LIB/SOLIDREGION", {find: drawn, fields: {...DRAW,
  type: (v, e, ctx, t) => t && REGION_TYPE[v]?.(t) ? HELD : lost("the region is not a " + v),
  layer: (v, e, ctx, t) => e.fields.type === "cutout" && +v === 11 ? t?.o?.layer === "Keepout" ? HELD : lost("keepout layer") : layer(v, e, ctx, t),
  teardrop: () => outside("which pad and track a teardrop joins; its copper is the region"), targetPad: () => outside("which pad and track a teardrop joins; its copper is the region"), targetTrack: () => outside("which pad and track a teardrop joins; its copper is the region")}});
const POUR_DEFAULTS = {"column 13": "1", "column 14": "1", "column 15": "0", "column 16": "yes"};
const UNDOCUMENTED = "a column EasyEDA writes the same in every copper area and its format does not describe";
rule("std-pcb/COPPERAREA std-pcb/LIB/COPPERAREA", {find: drawn, told: {strokeWidth: /without its pen width/}, fields: {...DRAW,
  ...Object.fromEntries(Object.entries(POUR_DEFAULTS).map(([k, usual]) => [k, v => v === usual ? outside(UNDOCUMENTED) : {unmapped: true}])),
  strokeWidth: () => lost("the pen width"), clearance: (v, e, ctx, t) => near(t?.o?.clearance, num(v) * U, "clearance"), fillStyle: (v, e, ctx, t) => v === "solid" ? same("solid", t?.o?.fillMode, "fill") : GRID,
  connection: (v, e, ctx, t) => same(v === "direct" ? "direct" : "relief", t?.o?.connectStyle, "connection"), keepIslands: (v, e, ctx, t) => same(v !== "yes", t?.o?.removeDeadCopper, "removeDeadCopper"),
  fillData: () => outside("the poured copper, which is poured again from the outline"), name: (v, e, ctx, t) => same(v, t?.o?.name, "name"), order: (v, e, ctx, t) => same(num(v), t?.o?.pourIndex, "pour order")}});
Object.assign(DRAW, NO_STYLE);
const PLAIN_ID = {...NO_STYLE, id: DRAW.id, locked, groupId: DRAW.groupId, zIndex: DRAW.zIndex};
rule("std-pcb/VIA std-pcb/LIB/VIA", {find: standing(["via"]), fields: {...PLAIN_ID, x: byShape, y: byShape, net: (v, e, ctx, t) => same(v, t?.o?.net, "net"),
  diameter: (v, e, ctx, t) => near(t?.o?.diameter, num(v) * U, "diameter"), holeRadius: (v, e, ctx, t) => near(t?.o?.drill, 2 * num(v) * U, "drill")}});
rule("std-pcb/HOLE std-pcb/LIB/HOLE", {find: standing(["pad"], t => t.o.holeOnly), fields: {...PLAIN_ID, x: byShape, y: byShape,
  holeRadius: (v, e, ctx, t) => t?.o?.holeOnly && t.o.plated === false ? near(t.o.drill, 2 * num(v) * U, "drill") : lost("not an unplated hole")}});

// Pads.
const SHAPES = {ELLIPSE: ["round"], ROUND: ["round", "oval"], CIRCLE: ["round"], RECT: ["rect", "roundrect"], OVAL: ["oval", "round"], POLYGON: ["custom"], POLY: ["custom"]};
const turnOf = (ctx, e, a) => spin(ctx, e, num(a) || 0);
const sameTurn = (t, want, square) => t && angleDiff(t.angle, want, square ? 90 : 180) < .01 ? HELD : lost("angle is " + fmt(t?.angle) + ", source " + fmt(want));
const round = t => t.o.shape === "round" && !t.o.slotLength;
const padPoly = (t, ring) => t?.o?.poly && sameCurve(loop(t.o.poly, true).map(p => { const q = turn(p, t.angle); return [q[0] + t.at[0], q[1] + t.at[1]]; }), loop(ring, true)) ? HELD : lost("the outline of the pad");
const slotEnds = t => { const d = turn([(t.o.slotLength - t.o.drill) / 2, 0], t.angle + (t.o.slotAngle || 0)); return [[t.at[0] + d[0], t.at[1] + d[1]], [t.at[0] - d[0], t.at[1] - d[1]]]; };
const PAD = {...PLAIN_ID, number: (v, e, ctx, t) => same(String(v), t?.o?.number, "number"), net: (v, e, ctx, t) => same(v, t?.net ?? t?.o?.net, "net")};
const expansion = key => (v, e, ctx, t) => near(t?.o?.[key], num(v) * unit(e), key);
const centre = "The place of the hole off the pad's centre is not kept";
rule("std-pcb/PAD std-pcb/LIB/PAD", {find: standing(["pad"], (t, e) => t.o.number === (e.fields.number || "") && !t.o.holeOnly), told: {holeCenter: /place of the hole off the pad's centre/, slotPoints: /slot axis follows the pad/, shape: /basic shape/}, fields: {...PAD, x: byShape, y: byShape,
  shape: (v, e, ctx, t) => v === "ELLIPSE" && e.fields.width !== e.fields.height ? lost("an elliptic pad") : SHAPES[v]?.includes(t?.o?.shape) ? HELD : lost("shape is " + fmt(t?.o?.shape)),
  width: (v, e, ctx, t) => t?.o?.poly ? outside("the outline says it") : near(t?.o?.w, num(v) * U, "width"), height: (v, e, ctx, t) => t?.o?.poly ? outside("the outline says it") : near(t?.o?.h, num(v) * U, "height"),
  layer: (v, e, ctx, t) => same(layerOf(ctx, e), t?.o?.layer, "layer"), holeRadius: (v, e, ctx, t) => +e.fields.layer === 11 ? near(t?.o?.drill, 2 * num(v) * U, "drill") : t?.o?.drill ? lost("a surface pad is drilled") : HELD,
  points: (v, e, ctx, t) => e.fields.shape === "POLYGON" ? padPoly(t, pairList(v).map(p => put(ctx, e, p))) : outside(CACHE),
  rotation: (v, e, ctx, t) => t?.o && round(t) ? outside("a round pad looks the same at every angle") : t?.o?.poly ? outside("the outline says it") : sameTurn(t, turnOf(ctx, e, v), e.fields.width === e.fields.height),
  slotLength: (v, e, ctx, t) => num(v) > 0 ? near(t?.o?.slotLength, num(v) * U, "slot length") : t?.o?.slotLength ? lost("a slot") : HELD,
  slotPoints: (v, e, ctx, t) => { if (!(num(e.fields.slotLength) > 0)) return outside("there is no slot"); const [a, b] = pairList(v).map(p => put(ctx, e, p)), [c, d] = t?.o?.slotLength ? slotEnds(t) : []; return c && (closeP(a, c, .01) && closeP(b, d, .01) || closeP(a, d, .01) && closeP(b, c, .01)) ? HELD : lost("the ends of the slot"); },
  plated: (v, e, ctx, t) => +e.fields.layer !== 11 ? outside("a surface pad has no hole to plate") : same(v !== "N", t?.o?.plated !== false, "plating"), pasteExpansion: expansion("pasteExpansion"), maskExpansion: expansion("maskExpansion"),
  holeCenter: (v, e) => { const [c] = pairList(v); return !(num(e.fields.holeRadius) > 0) || close(c[0], num(e.fields.x), .01) && close(c[1], num(e.fields.y), .01) ? HELD : lost(centre); }}});

// Board text. A part's designator (P) and name (N) are the part's own fields, with a row for their look.
const fieldName = e => ({P: "ref", N: "value"})[e.fields.mark] || ({Designator: "ref", Value: "value"})[e.fields.key];
const fieldRow = (ctx, e, part, name) => stage(ctx, ctx.docOf.get(e.doc), part).find(t => t.type === "field" && t.o.field === name);
function boardText(e, ctx) {
  const name = e.parent && fieldName(e), part = name && found(ctx, e.parent)?.o;
  if (!name) return standing(["text", "label"], t => t.o.text === e.fields.text)(e, ctx);
  const t = part && fieldRow(ctx, e, part, name);
  return t ? {...t, part, name} : {missing: "the part has no " + name + " text"};
}
const lettering = t => t?.o?.mirrored ?? isBottom(t?.o?.layer);
const letters = {size: (v, e, ctx, t) => near(t?.o?.size, num(v) * unit(e), "text size"), strokeWidth: (v, e, ctx, t) => num(v) > 0 ? near(t?.o?.width, num(v) * unit(e), "text stroke") : HELD};
const TYPEFACE = /typeface/;
rule("std-pcb/TEXT std-pcb/LIB/TEXT", {find: boardText, told: {fontFamily: TYPEFACE}, fields: {...PLAIN_ID, mark: byShape, x: textPlace, y: textPlace,
  strokeWidth: letters.strokeWidth, fontSize: letters.size, rotation: (v, e, ctx, t) => t && angleDiff(t.angle, num(v)) < .01 ? HELD : lost("angle is " + fmt(t?.angle)),
  mirror: (v, e, ctx, t) => same(isBottom(layerOf(ctx, e)) ? v !== "0" : yes(v), lettering(t), "mirrored"), layer, net: () => outside("text names no net"), path: () => outside(CACHE),
  text: (v, e, ctx, t) => same(v, t?.name ? t.part[t.name] : t?.o?.text, "text"), display: (v, e, ctx, t) => t?.name ? same(v !== "none", t.part[t.name === "ref" ? "showRef" : "showValue"] !== false, "shown") : v === "none" ? lost("hidden text") : USUAL,
  fontFamily: v => /^[01]$/.test(v) ? USUAL : lost("typeface"), pinPart: () => outside("which kind of library text it is; its mark says it")}});
const NO_MEANING = ["SVGNODE", "DIMENSION", "PROTRACTOR"].flatMap(t => ["std-pcb/" + t, "std-pcb/LIB/" + t]);
rule(NO_MEANING.join(" "), {find: () => null});

// Standard parts, on sheets and boards.
const placedPart = (e, ctx) => {
  const at = put(ctx, e, spotOf(e)), name = e.doc.entries.find(x => x.parent === e && x.fields.mark === "P")?.fields.text, here = parts(ctx.docOf.get(e.doc)).filter(i => !ctx.claimed.has(i) && closeP([i.x, i.y], at));
  const o = here.find(i => i.ref === name || i.ref === String(name).replace(/\.\d+$/, "")) || here[0];
  if (!o) return {missing: "no part at its place"};
  ctx.claimed.add(o);
  return {o};
};
rule("std-sch/LIB std-pcb/LIB", {find: placedPart, fields: {...PLAIN_ID, x: byShape, y: byShape,
  rotation: (v, e, ctx, t) => angleDiff(t?.o?.angle, e.doc.kind === "pcb" ? -num(v) : num(v)) < .01 ? HELD : lost("angle is " + fmt(t?.o?.angle)), importFlag: () => outside("which editor the library entry came from"),
  packageUuid: () => outside(LIBRARY_ID), symbolUuid: () => outside(LIBRARY_ID), footprintUuid: () => outside(LIBRARY_ID), boardId: () => outside(LIBRARY_ID), updateTime: () => outside("when the library entry was saved"),
  side: (v, e, ctx, t) => v === "0" ? same(padSide(e), t?.o?.layer, "side") : same({1: "Top", 2: "Bottom"}[v], t?.o?.layer, "side"),
  locked: (v, e, ctx, t) => same(yes(v), t?.o?.locked === true, "locked"), convertToPcb: (v, e, ctx, t) => v === "yes" ? USUAL : {lost: "the setting", told: new RegExp("EasyEDA keeps off the board .*[:,] " + t?.o?.ref + "(,|$)")}, addToBom: (v, e, ctx, t) => same(v === "no", !!t?.o?.excludeFromBOM, "left out of the BOM")}});
// The side of a part that names none: where most of its surface pads are, its designator being one more on the bottom silk.
const padSide = e => { const on = (type, layer) => e.doc.entries.filter(x => x.parent === e && x.kind === "std-pcb/LIB/" + type && x.fields.layer === layer && (type === "PAD" || x.fields.mark === "P")).length; return on("PAD", "2") + on("TEXT", "4") > on("PAD", "1") ? "Bottom" : "Top"; };
const defOf = (ctx, o) => ctx.defs.get(o?.def);
const PARAMETERS = {
  package: (v, ctx, o, sheet) => sheet ? defOf(ctx, o)?.footprintName : defOf(ctx, o)?.footprint?.name, pre: (v, ctx, o) => v.startsWith(defOf(ctx, o)?.prefix) ? v : defOf(ctx, o)?.prefix,
  value: (v, ctx, o) => o.value, Value: (v, ctx, o) => o.value, spiceSymbolName: (v, ctx, o) => defOf(ctx, o)?.name
};
const PARAMETER_OUTSIDE = {nameAlias: "the caption EasyEDA shows before the value", Contributor: "who drew the library entry", spicePre: "the simulator's letter for the part"};
rule("std-sch/LIB/parameter std-pcb/LIB/parameter", {
  find: (e, ctx) => { const o = found(ctx, e.parent)?.o; return o ? {o} : null; },
  fields: {name: byShape, value: (v, e, ctx, t) => {
    const key = e.fields.name, given = e.parent.parameters, sheet = e.doc.kind === "sch";
    if (PARAMETER_OUTSIDE[key]) return outside(PARAMETER_OUTSIDE[key]);
    if (!sheet && key === "spiceSymbolName") return outside("the symbol of the part, which is on its sheet");
    if (key === "name" && !given.spiceSymbolName) return same(v, sheet ? defOf(ctx, t?.o)?.name : t?.o?.parameters?.name, "the symbol's name");
    // The N text is what EasyEDA shows as the value; the parameter is its library default.
    if (/^value$/i.test(key) && e.doc.entries.some(x => x.parent === e.parent && x.fields.mark === "N")) return outside("the part's shown value replaces it");
    return same(v, PARAMETERS[key] ? PARAMETERS[key](v, ctx, t?.o, sheet) : t?.o?.parameters?.[key], "parameter " + key);
  }}});

// Sheets, both editions.
rule("std-sch/PL std-sch/PG std-sch/PT std-sch/A std-sch/R std-sch/E std-sch/LIB/PL std-sch/LIB/PG std-sch/LIB/PT std-sch/LIB/A std-sch/LIB/R std-sch/LIB/E pro-sch/POLY pro-sch/RECT pro-sch/CIRCLE pro-sch/ARC pro-symbol/POLY pro-symbol/RECT pro-symbol/CIRCLE pro-symbol/ARC pro-sch/ELLIPSE pro-symbol/ELLIPSE", {find: drawn, fields: {...DRAW, width: byShape,
  closed: (v, e, ctx, t) => !!t?.o?.closed === yes(v) ? HELD : lost("closed"),
  fillColor: (v, e, ctx, t) => ["PL", "A", "ARC"].includes(tagOf(e)) ? outside("a line has no area to fill") : e.fields.fillStyle && /^none$/i.test(e.fields.fillStyle) ? outside("the fill is off") : fill(v, e, ctx, t)}});
rule("std-sch/W std-sch/B", {find: drawn, fields: {...DRAW, fillColor: () => outside("a wire has no area to fill")}});
rule("std-sch/J", {find: standing(["junction"]), fields: {...PLAIN_ID, x: byShape, y: byShape, radius: () => outside("the size of the dot on the screen"), fillColor: () => outside(COLOUR)}});
rule("std-sch/O", {find: standing(["noerc"]), fields: {...PLAIN_ID, x: byShape, y: byShape, path: () => outside(CACHE), strokeColor: () => outside(COLOUR)}});
rule("std-sch/BE", {find: (e, ctx) => {
  const a = put(ctx, e, spotOf(e, "x1", "y1")), b = put(ctx, e, spotOf(e, "x2", "y2")), hit = pool(ctx, e).find(t => t.type === "busentry" && !ctx.claimed.has(t.o) && closeP(t.at, a) && closeP(placeWaffle(t.o, [t.o.size, -t.o.size]), b));
  return hit ? (ctx.claimed.add(hit.o), hit) : {missing: "no bus entry between its points"};
}, fields: {...PLAIN_ID, x1: byShape, y1: byShape, x2: byShape, y2: byShape, rotation: () => outside("the two points say it")}});
// Text on sheets: points of 0.35 mm in Standard, 0.01 inch in Pro.
const ALIGN = {start: "left", middle: "center", end: "right", 0: "left", 1: "center", 2: "right"}, BASE = {0: "top", 1: "middle", 2: "bottom"};
const paintOf = t => t?.paint ?? t?.o?.schPaint;
const sizeOf = (e, v) => e.doc.edition === "std" ? parseFloat(v) * .35 : num(v) * U;
const INK = {color: () => outside(COLOUR), fillColor: () => outside(COLOUR), fontFamily: (v, e, ctx, t) => /^(arial|default)$/i.test(v) ? outside(FACE) : same(v, paintOf(t)?.family, "typeface"),
  fontSize: (v, e, ctx, t) => near(paintOf(t)?.size ?? t?.size ?? t?.o?.size, sizeOf(e, v), "text size"),
  anchor: (v, e, ctx, t) => same(ALIGN[v], paintOf(t)?.align ?? t?.o?.align ?? "left", "anchor"), hAlign: (v, e, ctx, t) => same(ALIGN[v], paintOf(t)?.align ?? "left", "anchor"), vAlign: (v, e, ctx, t) => same(BASE[v], paintOf(t)?.baseline ?? "bottom", "baseline"),
  bold: (v, e, ctx, t) => same(yes(v), !!paintOf(t)?.bold, "bold"), italic: (v, e, ctx, t) => same(yes(v), !!paintOf(t)?.italic, "italic"), underline: (v, e, ctx, t) => same(yes(v), !!paintOf(t)?.underline, "underline"), strikeout: v => yes(v) ? lost("strikeout") : USUAL,
  fontWeight: (v, e, ctx, t) => same(/^(bold|bolder|[6-9]00)$/.test(v), !!paintOf(t)?.bold, "bold"), fontStyle: (v, e, ctx, t) => same(/^(italic|oblique)$/.test(v), !!paintOf(t)?.italic, "italic")};
const INK_TOLD = {strikeout: /Struck-out text is drawn without the line/};
// A part's designator and value: {paint, angle} as they are drawn.
function sheetField(ctx, part, name) {
  const at = part[name + "At"], paint = part.schPaint?.[name];
  return {o: {}, part, name, at: at && placeWaffle(part, at), paint, angle: paint ? paint.angle + (part.angle || 0) : 0, text: part[name]};
}
rule("std-sch/T std-sch/LIB/T", {find: (e, ctx) => {
  if (e.fields.visible === "0" && !fieldName(e)) return null;
  const name = e.parent && fieldName(e), part = found(ctx, e.parent)?.o;
  return name && part ? sheetField(ctx, part, name) : standing(["label", "text"], t => t.o.text === e.fields.text)(e, ctx);
}, told: INK_TOLD, fields: {...PLAIN_ID, ...INK, mark: byShape, x: textPlace, y: textPlace,
  rotation: (v, e, ctx, t) => t && angleDiff(t.angle, num(v)) < .01 ? HELD : lost("angle is " + fmt(t?.angle)), baseline: (v, e, ctx, t) => same({middle: "middle", central: "middle", hanging: "top", "text-before-edge": "top", "text-top": "top"}[v] || "bottom", paintOf(t)?.baseline ?? "bottom", "baseline"), textType: () => outside("which kind of text it is; its mark says it"), pinPart: () => outside("which kind of text it is; its mark says it"),
  text: (v, e, ctx, t) => same(t?.name === "ref" && t.part.unit ? v.replace(/\.\d+$/, "") : v, t?.name ? t.text : t?.o?.text, "text"), visible: (v, e, ctx, t) => t?.name ? same(v !== "0", t.part[t.name === "ref" ? "showRef" : "showValue"] !== false, "shown") : v === "0" ? lost("hidden text") : USUAL}});
const TEXT_PLACE = "where the name is written; Waffle writes it at the point it names";
rule("std-sch/N", {find: standing(["netlabel"], (t, e) => t.o.text === e.fields.text), fields: {...PLAIN_ID, ...INK, x: byShape, y: byShape, rotation: (v, e, ctx, t) => angleDiff(t?.angle, num(v)) < .01 ? HELD : lost("angle"), text: (v, e, ctx, t) => same(v, t?.o?.text, "text"), textX: () => outside(TEXT_PLACE), textY: () => outside(TEXT_PLACE)}});
const POWER = {part_netLabel_netPort: "offsheet"}, FLAG_TEXT = "the lettering of the flag, which Waffle draws in its own symbol";
// Which way a flag points: a ground down, a supply up, and both turned with it (0 right, 1 up, 2 left, 3 down).
rule("std-sch/F", {find: standing(["power", "offsheet"], (t, e) => t.o.text === e.fields.text, "dot.x", "dot.y"), fields: {...PLAIN_ID, x: () => outside("the connection point says it"), y: () => outside("the connection point says it"), "dot.x": byShape, "dot.y": byShape,
  type: (v, e, ctx, t) => POWER[v] ? same(POWER[v], t?.type, "flag") : t?.type === "power" && /gnd|ground/i.test(v) === /gnd|earth/.test(t.o.style) ? HELD : lost("flag style is " + fmt(t?.o?.style)),
  rotation: (v, e, ctx, t) => t?.type === "power" ? same((((/gnd|ground/i.test(e.fields.type) ? 3 : 1) - num(v) / 90) % 4 + 4) % 4, t.o.direction, "direction") : angleDiff(t?.angle, num(v)) < .01 ? HELD : lost("angle"),
  text: (v, e, ctx, t) => same(v, t?.o?.text, "text"), visible: (v, e, ctx, t) => t?.type === "power" ? same(v !== "0", t.o.showName !== false, "shown") : v === "0" ? {lost: "a hidden name", told: /Hidden names of net ports/} : USUAL,
  color: () => outside(COLOUR), ...Object.fromEntries(["textX", "textY", "textRotation", "anchor", "fontFamily", "fontSize", "textType"].map(k => [k, () => outside(FLAG_TEXT)])), textId: () => outside(ID)}});
rule("std-sch/F/drawing std-sch/LIB/F/drawing", {outsideKind: "the lines of the flag, which Waffle draws in its own symbol"});
rule("std-sch/I std-sch/AR std-sch/PI std-sch/LIB/I std-sch/LIB/AR std-sch/LIB/PI", {find: () => null});

// Pins.
const ELECTRIC = {0: 4, 1: 0, 2: 2, 3: 1, 4: 7}, PIN_TEXT = "the lettering of the pin, which Waffle places along it";
const shows = (t, key) => !!t?.text?.[key];
const pinFields = {"dot.x": byShape, "dot.y": byShape, electric: (v, e, ctx, t) => same(ELECTRIC[v] ?? 4, t?.o?.electrical, "electrical type")};
rule("std-sch/LIB/P", {find: (e, ctx) => {
  const at = put(ctx, e, set(e.fields["dot.x"]) ? spotOf(e, "dot.x", "dot.y") : spotOf(e)), here = pool(ctx, e).filter(t => t.type === "pin" && !ctx.claimed.has(t) && closeP(t.at, at)), hit = here.find(t => t.o.number === e.fields["number.text"]) || here[0];
  return hit ? (ctx.claimed.add(hit), hit) : {missing: "no pin at its place"};
}, fields: {...PLAIN_ID, ...pinFields, display: (v, e, ctx, t) => same(v === "0", !!t?.o?.hidden, "hidden"), spiceNumber: () => outside("the order of the pins in a simulation"), x: () => outside("the connection point says it"), y: () => outside("the connection point says it"),
  rotation: () => outside("the line of the pin says it"), "line.path": (v, e, ctx, t) => { const [line] = svgRings(v), a = put(ctx, e, line.at(-1)); return closeP(a, put(ctx, e, line[0])) || pool(ctx, e).some(x => x.pts && onCurve(a, x.pts)) ? HELD : lost("the line of the pin"); }, "line.color": () => outside(COLOUR),
  ...Object.fromEntries(["name", "number"].flatMap(k => [[k + ".text", (v, e, ctx, t) => same(v, t?.o?.[k], "pin " + k)], [k + ".visible", (v, e, ctx, t) => set(e.fields[k + ".text"]) ? same(v === "1", shows(t, k), "shown") : outside("there is nothing to show")],
    [k + ".color", () => outside(COLOUR)], ...["x", "y", "rotation", "anchor", "fontFamily", "fontSize"].map(f => [k + "." + f, () => outside(PIN_TEXT)])])),
  "inverted.visible": (v, e, ctx, t) => same(v === "1", !!t?.o?.inverted, "inverted"), "inverted.x": () => outside(CACHE), "inverted.y": () => outside(CACHE), "clock.visible": (v, e, ctx, t) => same(v === "1", !!t?.o?.clock, "clock"), "clock.path": () => outside(CACHE)}});

// ------------------------------------------------------------ Pro: a part and its attributes
const TYPES = {18: "power", 19: "offsheet", 20: "frame", 22: "wire"}, NAMED = {netflag: "power", netport: "offsheet", frame: "frame", short: "wire"};
const symbolType = (doc, symbol) => { const t = symbol?.meta?.docType ?? doc.project.symbol.get(symbol?.name)?.info?.type ?? symbol?.head?.symbolType; return TYPES[t] || NAMED[t] || "part"; };
// An attribute of a component, or else of its device. "={Key}" is the value of another.
function attributeText(doc, component, value) {
  const key = /^=\{([^{}]+)\}$/.exec(String(value ?? "").trim())?.[1], device = deviceOf(doc, component)?.info;
  if (!key) return String(value ?? "");
  const text = key === "Device" && device?.title || (attribute(doc, component, key) ?? device?.attributes?.[key]);
  return text == null || /^=\{/.test(String(text)) ? "" : String(text);
}
const nameless = s => String(s).replace(/\.\d+$/, "");
// Does part `o` of `component` hold the attribute?
function heldAttribute(ctx, doc, component, key, value, o) {
  const text = attributeText(doc, component, value), own = k => set(attribute(doc, component, k)), device = deviceOf(doc, component)?.info;
  switch (key) {
    case "Designator": return same(doc.kind === "sch" ? nameless(value) : String(value), o?.ref, "designator");
    case "Value": return same(text, o?.value, "value");
    case "Name": return own("Value") || device?.attributes?.Value && !own("Name") ? outside("the part's value is its Value") : same(text, o?.value, "value");
    case "Symbol": return madeOf(ctx, doc, component, "symbol") || doc.kind === "pcb" ? outside(ID) : lost("the symbol is not in the file");
    case "Footprint": return doc.kind === "sch" ? library(doc, "footprint", value) ? same(titleOf(library(doc, "footprint", value)), defOf(ctx, o)?.footprintName, "footprint") : outside(ID) : madeOf(ctx, doc, component, "footprint") ? outside(ID) : lost("the footprint is not in the file");
    case "Footprint Name": return same(String(value), doc.kind === "sch" ? defOf(ctx, o)?.footprintName : defOf(ctx, o)?.footprint?.name, "footprint");
    case "Device": return device ? outside(ID) : lost("the device is not in the file");
    case "Add into BOM": if (/^no$/i.test(text) !== !!o?.excludeFromBOM) return lost("whether the part is in the BOM"); // and it is a parameter
    default: return same(text, o?.parameters?.[key], "parameter " + key);
  }
}
const titleOf = doc => doc.project[doc.kind]?.get(doc.name)?.info?.title || doc.title || doc.head?.title || doc.name || doc.uuid;
const FLAG_KEY = ["Global Net Name", "Name"];
function placedComponent(e, ctx) {
  const doc = e.doc, symbol = doc.kind === "sch" && madeOf(ctx, doc, e, "symbol"), type = symbol ? symbolType(doc, symbol) : "part";
  if (type === "part") { const o = partOf(ctx, doc, e); return o ? {o, type} : {missing: "no part at its place"}; }
  if (type === "frame") return null;
  if (type === "wire") {
    const ends = symbol.entries.filter(p => p.type === "PIN").map(p => { const q = turn([num(p.fields.x) * (e.fields.isMirror ? -1 : 1), num(p.fields.y)], num(e.fields.rotation) || 0); return point(doc, e, [num(e.fields.x) + q[0], num(e.fields.y) + q[1]]); });
    const hit = pool(ctx, e).find(t => t.type === "wire" && !ctx.claimed.has(t.o) && sameCurve(t.pts, ends));
    return hit ? (ctx.claimed.add(hit.o), {...hit, type}) : {missing: "no wire joins its pins"};
  }
  const name = FLAG_KEY.map(k => attribute(doc, e, k)).find(set), t = standing([type], x => x.o.text === name)(e, ctx);
  return t.missing ? t : {...t, name};
}
const groundLike = text => /gnd|ground/i.test(text);
const component = {...PLAIN_ID, x: byShape, y: byShape,
  partId: (v, e, ctx, t) => t?.type !== "part" ? outside(ID) : same(unitOf(ctx, e.doc, e), t.o.unit || 1, "unit"),
  attrs: (v, e, ctx, t) => { for (const [k, x] of Object.entries(v)) { const r = set(x) && heldAttribute(ctx, e.doc, e, k, x, t?.o); if (r?.lost) return r; } return HELD; }};
rule("pro-sch/COMPONENT", {find: placedComponent, fields: {...component,
  rotation: (v, e, ctx, t) => {
    const want = (e.fields.isMirror ? 1 : -1) * v;
    if (t?.type === "wire") return HELD; // placedComponent() turned its pins
    return t?.type === "power" ? same((((groundLike(t.name) ? 3 : 1) - want / 90) % 4 + 4) % 4, t.o.direction, "direction") : angleDiff(t?.o?.angle, want) < .01 ? HELD : lost("angle is " + fmt(t?.o?.angle));
  },
  isMirror: (v, e, ctx, t) => t?.type === "part" ? same(yes(v), !!t.o.mirror, "mirror") : t?.type === "wire" ? byShape(v, e, ctx, t) : outside("Waffle draws the flag in its own symbol")}});
rule("pro-pcb/COMPONENT", {find: placedComponent, fields: {...component, angle: (v, e, ctx, t) => angleDiff(t?.o?.angle, -v) < .01 ? HELD : lost("angle is " + fmt(t?.o?.angle)),
  layerId: (v, e, ctx, t) => same(layerName(ctx, e.doc, v), t?.o?.layer, "side")}});

// ATTR: a field of a part, the net of a wire, or the name, number or type of a pin.
const PIN_KEY = {"Pin Name": "name", NAME: "name", "Pin Number": "number", NUMBER: "number", "Pin Type": "electrical"}, PIN_TYPE = {IN: 0, BI: 1, OUT: 2, PASSIVE: 4, UNDEFINED: 4, POWER: 7};
const ownerOf = e => cached(e.ctx, "owner\0" + e.id, () => e.doc.entries.find(x => String(x.fields.id) === String(e.fields.parentId) && x !== e) || null);
function attributeTarget(e, ctx) {
  e.ctx ??= ctx;
  const {doc, fields: {key, value}} = e, owner = ownerOf(e);
  if (doc.kind === "symbol" || doc.kind === "footprint") {
    if (owner?.type === "PIN") { const t = found(ctx, owner); return PIN_KEY[key] && t ? {...t, pin: PIN_KEY[key]} : null; }
    return null;
  }
  const t = owner && found(ctx, owner);
  if (!t) return null;
  if (owner.type !== "COMPONENT") return /^NET$/i.test(key) ? {...(t.all ? t : {all: [t]}), ...labelAt(e, ctx), net: true} : null;
  if (t.type !== "part") return FLAG_KEY.includes(key) && t.o.text === String(value) ? {...t, flag: true} : null;
  const name = key === "Designator" ? "ref" : key === (set(attribute(doc, owner, "Value")) ? "Value" : "Name") ? "value" : "", paint = t.o.schPaint?.parameters?.[key];
  const more = doc.kind === "pcb" ? name && (fieldRow(ctx, e, t.o, name) || t.o[name + "At"] && {at: placeWaffle(t.o, t.o[name + "At"])}) : t.o.paramShow?.[key] && paint ? {at: placeWaffle(t.o, paint.at), paint, angle: paint.angle + (t.o.angle || 0), text: paint.text, shown: true, caption: paint.caption}
    : name && {...sheetField(ctx, t.o, name), shown: t.o[name === "ref" ? "showRef" : "showValue"] !== false, caption: t.o.schPaint?.[name]?.caption};
  const shown = doc.kind === "pcb" && name ? {shown: t.o[name === "ref" ? "showRef" : "showValue"] !== false} : {};
  return {shown: false, ...(more || {}), ...shown, o: t.o, row: more?.o, name, component: owner};
}
function labelAt(e, ctx) {
  if (!yes(e.fields.valueVisible) || !set(e.fields.x)) return {shown: false};
  const at = put(ctx, e, spotOf(e)), hit = pool(ctx, e).find(t => t.type === "netlabel" && !ctx.claimed.has(t.o) && t.o.text === String(e.fields.value) && closeP(t.at, at));
  if (hit) ctx.claimed.add(hit.o);
  return hit ? {shown: true, at: hit.at, angle: hit.angle, paint: hit.o.schPaint, size: hit.o.size, label: hit} : {shown: false};
}
const SHOWN = /Attributes shown on the board/, KEY = /The word Designator shown/;
// The look of an attribute matters where it is shown, and for a designator or value where it has a place.
const HIDDEN = "the attribute is not shown", look = fn => (v, e, ctx, t) => t?.pin ? outside(PIN_TEXT) : t?.flag ? outside(FLAG_TEXT) : !yes(e.fields.valueVisible) && !(t?.name && set(e.fields.x)) ? outside(HIDDEN) : t && e.doc.kind === "pcb" && !t.name ? {lost: "the text", told: SHOWN} : t ? fn(v, e, ctx, t) : lost("the attribute");
const looks = fields => Object.fromEntries(Object.entries(fields).map(([k, fn]) => [k, look(fn)]));
const atSpot = (v, e, ctx, t) => t.at && closeP(t.at, put(ctx, e, spotOf(e))) ? HELD : lost("place of the text");
const attributeFields = {id: DRAW.id, parentId: byShape, groupId: DRAW.groupId, zIndex: DRAW.zIndex, partId: () => outside(ID),
  locked: () => outside("the texts of a part move with it"), key: byShape, // the value was looked for under it
  value: (v, e, ctx, t) => {
    if (t?.pin === "electrical") return same(PIN_TYPE[String(v).toUpperCase()] ?? 4, t.o.electrical, "pin type");
    if (t?.pin) return same(String(v), t.o[t.pin], "pin " + t.pin);
    if (t?.net) return t.all.every(x => x.o.net === String(v)) ? HELD : lost("net is " + fmt(t.all[0]?.o.net));
    // What is drawn beside the part is the text of this attribute.
    if (t && !t.flag && t.shown && !t.name && t.text !== undefined && t.text !== attributeText(e.doc, t.component, v)) return lost("the text drawn is " + fmt(t.text));
    return t?.flag ? HELD : t ? heldAttribute(ctx, e.doc, t.component, e.fields.key, v, t.o) : lost("the attribute");
  },
  valueVisible: (v, e, ctx, t) => t?.pin ? t.pin === "electrical" ? outside("the type of a pin is shown by its symbol") : t.o.hidden ? outside("the pin itself is not shown") : same(yes(v), shows(t, t.pin), "shown") : t?.flag ? outside(FLAG_TEXT) : !t ? lost("the attribute") : e.doc.kind === "pcb" && !t.name && yes(v) ? {lost: "the text", told: SHOWN} : same(yes(v), !!t.shown, "shown"),
  keyVisible: look((v, e, ctx, t) => !yes(e.fields.valueVisible) ? outside(HIDDEN) : t.net ? yes(v) ? lost("the name beside it") : USUAL : yes(v) && e.fields.key === "Designator" ? {lost: "the name beside it", told: KEY} : e.doc.kind === "pcb" ? yes(v) ? {lost: "the name beside it", told: SHOWN} : USUAL : same(yes(v) ? e.fields.key : undefined, t.caption, "the name beside it")),
  x: look(atSpot), y: look(atSpot), rotation: look((v, e, ctx, t) => angleDiff(t.angle, -v) < .01 ? HELD : lost("angle is " + fmt(t.angle)))};
const ATTRIBUTE_TOLD = {fontFamily: TYPEFACE, bold: TYPEFACE};
rule("pro-sch/ATTR pro-symbol/ATTR pro-footprint/ATTR", {find: attributeTarget, told: {...INK_TOLD, ...ATTRIBUTE_TOLD}, fields: {...attributeFields, ...looks(INK)}});

// Board text, of a STRING and a shown ATTR.
const ANCHOR = ["top-left", "middle-left", "bottom-left", "top-center", "center", "bottom-center", "top-right", "middle-right", "bottom-right"];
const label = t => t?.row ?? t?.o;
const LETTER = {
  fontFamily: v => /^default$/i.test(v) ? USUAL : lost("typeface"), bold: v => yes(v) ? lost("bold") : USUAL,
  fontSize: (v, e, ctx, t) => near(label(t)?.size, num(v) * MIL, "text size"), strokeWidth: (v, e, ctx, t) => num(v) > 0 ? near(label(t)?.width, num(v) * MIL, "text stroke") : HELD,
  italic: (v, e, ctx, t) => same(yes(v), !!label(t)?.italic, "italic"), origin: (v, e, ctx, t) => same(ANCHOR[v - 1] || "bottom-left", label(t)?.justify || "bottom-left", "anchor"),
  // (Letters turned over with their footprint, top to bottom, are mirrored ones after half a turn.)
  angle: (v, e, ctx, t) => t && angleDiff(t.angle, turnOf(ctx, e, v) + (e.doc.kind === "footprint" && bottomPart(ctx, e) ? 180 : 0)) < .01 ? HELD : lost("angle is " + fmt(t?.angle)),
  reverse: (v, e, ctx, t) => same(yes(v), !!label(t)?.inverted, "inverted"), expansion: (v, e, ctx, t) => yes(e.fields.reverse) ? near(label(t)?.margin, num(v) * MIL, "margin") : outside("the text is not reversed"),
  mirror: (v, e, ctx, t) => same(yes(v) !== (e.doc.kind === "footprint" && bottomPart(ctx, e)), lettering({o: label(t)}), "mirrored")
};
const bottomPart = (ctx, e) => { const pl = placement(ctx, e.doc); return !!pl && onBottom(ctx, pl.doc, pl.e); };
const textLayer = (v, e, ctx, t) => { if (t?.component && !set(e.fields.fontSize)) return outside("the file gives the text no look"); const want = layerOf(ctx, e); return same(want === "Outline" ? "Mechanical" : want, label(t)?.layer, "layer"); };
rule("pro-pcb/ATTR", {find: attributeTarget, told: ATTRIBUTE_TOLD, fields: {...attributeFields, ...looks({...LETTER, layerId: textLayer})}});
rule("pro-pcb/STRING pro-footprint/STRING", {find: standing(["label", "text"], (t, e) => t.o.text === e.fields.text), told: {fontFamily: TYPEFACE, bold: TYPEFACE}, fields: {...PLAIN_ID, ...LETTER, x: byShape, y: byShape, layerId: textLayer, text: (v, e, ctx, t) => same(v, t?.o?.text, "text")}});

// Pro drawings on sheets and boards.
rule("pro-sch/TEXT pro-symbol/TEXT", {find: standing(["label", "text"], (t, e) => t.o.text === e.fields.value), told: INK_TOLD, fields: {...PLAIN_ID, ...INK, partId: byShape, x: byShape, y: byShape, value: (v, e, ctx, t) => same(v, t?.o?.text, "text"),
  rotation: (v, e, ctx, t) => t && angleDiff(t.angle + (t.def && t.o.angle == null ? t.o.schPaint?.angle || 0 : 0), -v) < .01 ? HELD : lost("angle is " + fmt(t?.angle))}});
rule("pro-sch/WIRE pro-sch/BUS", {find: (e, ctx) => e.doc.log ? wireOfLines(e, ctx) : drawn(e, ctx), fields: {...DRAW, fillColor: () => outside("a wire has no area to fill")}});
// A V3 wire is a record that LINE records name, one a segment: they are looked for where wires and buses run.
function wireOfLines(e, ctx) {
  const all = e.doc.entries.filter(x => x.type === "LINE" && x.fields.lineGroup === e.fields.id).map(l => drawnSegment(l, ctx)).filter(t => !t.missing);
  return all.length ? {...all[0], all} : {missing: "none of its lines"};
}
function drawnSegment(e, ctx) {
  const ends = RINGS.LINE(e.fields)[0].map(p => point(e.doc, e, p)), kind = e.doc.entries.find(x => x.fields.id === e.fields.lineGroup)?.type === "BUS" ? "bus" : "wire", hit = pool(ctx, e).find(t => t.type === kind && ends.every(p => onCurve(p, t.pts)));
  return hit ? hit : {missing: "no " + kind + " along it"};
}
rule("pro-sch/LINE", {find: drawnSegment, fields: {...DRAW, lineGroup: byShape, fillColor: () => outside("a wire has no area to fill"), fillStyle: () => outside("a wire has no area to fill")}});
rule("pro-symbol/PART", {find: (e, ctx) => { const unit = Math.max(1, partRows(e.doc).indexOf(e) + 1), pl = placement(ctx, e.doc), def = pl && ctx.defs.get(pl.item.def); return def && (def.symbol.parts || 1) >= unit ? {o: def} : null; },
  fields: {id: () => outside(ID), zIndex: DRAW.zIndex, BBOX: () => outside(CACHE), bBox: () => outside(CACHE), attrs: () => outside(CACHE), title: () => outside("the name of a unit, which Waffle numbers")}});
rule("pro-symbol/PIN", {find: (e, ctx) => {
  const at = put(ctx, e, spotOf(e)), here = pool(ctx, e).filter(t => t.type === "pin" && !ctx.claimed.has(t.o) && closeP(t.at, at)), number = ["Pin Number", "NUMBER"].map(k => attribute(e.doc, e, k)).find(set), hit = here.find(t => t.o.number === String(number)) || here[0];
  return hit ? (ctx.claimed.add(hit.o), hit) : {missing: "no pin at its place"};
}, told: {pinShape: /pin's own shape/}, fields: {...PLAIN_ID, partId: byShape, x: byShape, y: byShape, display: (v, e, ctx, t) => same(!yes(v), !!t?.o?.hidden, "hidden"),
  electric: (v, e, ctx, t) => set(attribute(e.doc, e, "Pin Type")) ? outside("the Pin Type attribute says it") : same(ELECTRIC[v] ?? 4, t?.o?.electrical, "electrical type"),
  length: (v, e, ctx, t) => pinLine(ctx, e), rotation: (v, e, ctx, t) => pinLine(ctx, e), color: () => outside(COLOUR), pinShape: (v, e, ctx, t) => { const s = String(v).toUpperCase(), known = /^(0|NONE|CLOCK|INVERTED|INVERTED[ _]CLOCK)$/.test(s); return known && /CLOCK/.test(s) === !!t?.o?.clock && /INVERTED/.test(s) === !!t?.o?.inverted ? HELD : lost("the pin's shape"); }, numberStyle: () => outside(PIN_TEXT)}});
function pinLine(ctx, e) {
  const len = num(e.fields.length) || 0, a = (num(e.fields.rotation) || 0) * DEG, up = e.up ? 1 : -1, end = [num(e.fields.x) + len * Math.cos(a), num(e.fields.y) + up * len * Math.sin(a)];
  return !len || pool(ctx, e).some(t => t.pts && onCurve(put(ctx, e, end), t.pts)) ? HELD : lost("the line of the pin");
}
const boardShapes = "LINE ARC CARC POLY".split(" ").flatMap(k => ["pro-pcb/" + k, "pro-footprint/" + k]).join(" ");
rule(boardShapes, {find: drawn, fields: DRAW});
const patternOf = v => v === true || v === "SOLID" || v === 1 || v === "1" || Array.isArray(v) && (!v.length || v[0] === "SOLID") || !!v && typeof v === "object" && patternOf(v.fillStyle ?? "SOLID");
rule("pro-pcb/FILL pro-footprint/FILL", {find: drawn, fields: {...DRAW, fillStyle: (v, e, ctx, t) => patternOf(v) ? t?.edge ? outside("the board's edge") : same(true, !!t?.o?.fill, "fill") : GRID}});
rule("pro-pcb/POUR pro-footprint/POUR", {find: drawn, told: {width: /without its pen width/}, fields: {...DRAW, width: () => lost("the pen width"), name: (v, e, ctx, t) => same(v, t?.o?.name, "name"), order: (v, e, ctx, t) => same(num(v), t?.o?.pourIndex, "pour order"),
  pourType: (v, e, ctx, t) => patternOf(v) ? same("solid", t?.o?.fillMode, "fill") : GRID, keepIsland: (v, e, ctx, t) => same(!yes(v), t?.o?.removeDeadCopper, "removeDeadCopper")}});
rule("pro-pcb/FPC_FILL pro-footprint/FPC_FILL", {find: drawn, told: {material: /material and thickness are in the notes/, thickness: /material and thickness are in the notes/}, fields: {...DRAW, material: () => lost("material"), thickness: () => lost("thickness")}});
rule("pro-pcb/VIA pro-footprint/VIA", {find: standing(["via"], () => true, "centerX", "centerY"), told: {ruleName: /via rule/, viaType: /The via's use/, unusedInnerLayers: /inner layers its copper/, topSolderExpansion: /two sides/, bottomSolderExpansion: /two sides/}, fields: {...PLAIN_ID, netName: PAD.net, centerX: byShape, centerY: byShape,
  ruleName: () => lost("the via rule"), viaType: v => /^(0|1|NORMAL)$/i.test(v) ? USUAL : lost("the via's use"), unusedInnerLayers: v => v.length ? lost("its unused inner layers") : USUAL,
  holeDiameter: (v, e, ctx, t) => near(t?.o?.drill, num(v) * MIL, "drill"), viaDiameter: (v, e, ctx, t) => near(t?.o?.diameter, num(v) * MIL, "diameter"), topSolderExpansion: expansion("maskExpansion"), bottomSolderExpansion: expansion("maskExpansion")}});
const drilled = e => num(e.fields.hole?.width) > 0, wide = h => Math.max(num(h.width), num(h.height ?? h.width)), narrow = h => Math.min(num(h.width), num(h.height ?? h.width));
const slotAxis = (e, ctx, t) => angleDiff(t?.angle + (t?.o?.slotAngle || 0), turnOf(ctx, e, (num(e.fields.hole.height) > num(e.fields.hole.width) ? 90 : 0) + (num(e.fields.padAngle) || 0) + (num(e.fields.relativeAngle) || 0)), 180) < .01 ? HELD : lost("the axis of the slot");
const sided = (key, at) => (v, e, ctx, t) => { const l = layerName(ctx, e.doc, e.fields.layerId); return !drilled(e) && (l === "Top" || l === "Bottom") && l !== at ? outside("the pad is on the other side") : near(t?.o?.[key], num(v) * MIL, key); };
const SIDES = /two sides/, OWN = /own connection to pours/, STACK = /basic pad shape/;
rule("pro-pcb/PAD pro-footprint/PAD", {find: standing(["pad"], (t, e) => t.o.number === String(e.fields.num ?? ""), "centerX", "centerY"),
  told: {hole: /Rectangular drill/, defaultPad: STACK, specialPad: STACK, padOffsetX: /off the pad's centre/, padOffsetY: /off the pad's centre/, padType: /test point or fiducial/, connectMode: OWN, spokeSpace: OWN, spokeWidth: OWN, spokeAngle: OWN, unusedInnerLayers: /inner layers its copper/,
    topSolderExpansion: SIDES, bottomSolderExpansion: SIDES, topPasteExpansion: SIDES, bottomPasteExpansion: SIDES},
  fields: {...PLAIN_ID, netName: PAD.net, num: (v, e, ctx, t) => same(String(v), t?.o?.number, "number"), centerX: byShape, centerY: byShape,
    layerId: (v, e, ctx, t) => same(drilled(e) ? "Multi" : layerOf(ctx, e), t?.o?.layer, "layer"),
    padAngle: (v, e, ctx, t) => t?.o && round(t) ? outside("a round pad looks the same at every angle") : t?.o?.poly ? outside("the outline says it") : sameTurn(t, turnOf(ctx, e, v), t?.o?.w === t?.o?.h),
    hole: (v, e, ctx, t) => !drilled(e) ? t?.o?.drill ? lost("the model drills it") : HELD : /RECT/i.test(v.holeType) ? lost("a rectangular hole") : !close(t?.o?.drill, narrow(v) * MIL) ? lost("drill is " + fmt(t?.o?.drill)) : wide(v) === narrow(v) ? t.o.slotLength ? lost("a slot") : HELD :
      !close(t.o.slotLength, wide(v) * MIL) ? lost("slot length is " + fmt(t.o.slotLength)) : slotAxis(e, ctx, t),
    defaultPad: (v, e, ctx, t) => {
      const shape = String(v.padType).toUpperCase(), h = v.height ?? v.width, r = num(v.radius) || 0;
      if (shape === "POLYGON" || shape === "POLY") { const ring = proRings(v.path)[0]; return padPoly(t, shape === "POLYGON" ? ring.map(p => put(ctx, e, p)) : ring.map(p => put(ctx, e, [num(e.fields.centerX) + turn(p, num(e.fields.padAngle) || 0)[0], num(e.fields.centerY) + turn(p, num(e.fields.padAngle) || 0)[1]]))); }
      const like = shape === "RECT" ? [r ? "roundrect" : "rect"] : shape === "OVAL" || v.width !== h ? ["oval"] : ["round"];
      if (/^(ELLIPSE|ROUND|CIRCLE)$/.test(shape) && v.width !== h) return lost("an elliptic pad");
      if (!close(t?.o?.w, num(v.width) * MIL) || !close(t.o.h, num(h) * MIL)) return lost("size is " + fmt([t?.o?.w, t?.o?.h]));
      return !like.includes(t.o.shape) ? lost("shape is " + t.o.shape) : shape === "RECT" && r ? near(t.o.roundrectRadiusRatio, Math.min(.5, r / Math.min(num(v.width), num(h))), "corner radius") : HELD;
    },
    specialPad: () => lost("another shape on some layers"), padOffsetX: v => num(v) ? lost("the offset of the hole") : USUAL, padOffsetY: v => num(v) ? lost("the offset of the hole") : USUAL,
    relativeAngle: (v, e, ctx, t) => wide(e.fields.hole || {}) > narrow(e.fields.hole || {}) ? slotAxis(e, ctx, t) : outside("there is no slot"),
    plated: (v, e, ctx, t) => drilled(e) ? same(yes(v), t?.o?.plated !== false, "plating") : outside("a surface pad has no hole to plate"), padType: v => /^(0|NORMAL|PAD)$/i.test(v) ? USUAL : lost("the pad's use"),
    topSolderExpansion: sided("maskExpansion", "Top"), bottomSolderExpansion: sided("maskExpansion", "Bottom"), topPasteExpansion: sided("pasteExpansion", "Top"), bottomPasteExpansion: sided("pasteExpansion", "Bottom"),
    connectMode: () => lost("its connection to pours"), spokeSpace: () => lost("its connection to pours"), spokeWidth: () => lost("its connection to pours"), spokeAngle: () => lost("its connection to pours"), unusedInnerLayers: v => v.length ? lost("its unused inner layers") : USUAL}});
const KEEP = l => l === "Multi" ? "Keepout" : l;
rule("pro-pcb/REGION pro-footprint/REGION", {find: drawn, told: {ruleType: /rules of the area/, name: /rules of the area/}, fields: {...DRAW, width: () => outside("the pen of an area's outline"),
  layerId: (v, e, ctx, t) => same(KEEP(layerOf(ctx, e)), t?.o?.layer, "layer"), ruleType: (v, e, ctx, t) => t?.o?.keepout || t?.o?.layer === "Keepout" ? HELD : lost("not a keepout"), name: () => lost("name")}});
// The net of a pad.
rule("pro-pcb/PADNET pro-pcb/PAD_NET", {find: (e, ctx) => { const c = e.doc.entries.find(x => x.type === "COMPONENT" && String(x.fields.id) === String(e.fields.componentId)), t = c && found(ctx, c); return t ? {o: t.o} : null; },
  fields: {id: DRAW.id, groupId: DRAW.groupId, componentId: byShape, padId: () => outside(ID), reuseBlock: () => outside(ID), num: (v, e, ctx, t) => t && Object.hasOwn(t.o.pinNets, String(v)) ? HELD : lost("the pad has no net"), padNet: (v, e, ctx, t) => same(String(v), t?.o?.pinNets?.[String(e.fields.num)], "net")}});

// ------------------------------------------------------------ documents, layers, rules
const EDITOR = "how the editor shows the document", SAVED = "who saved the file, when and with what";
const sheetOf = (e, ctx) => { const o = ctx.docOf.get(e.doc); return o ? {o} : null; };
rule("std-sch std-pcb", {find: sheetOf});
rule("std-sch/canvas std-pcb/canvas pro-pcb/CANVAS pro-footprint/CANVAS pro-sch/CANVAS pro-symbol/CANVAS", {outsideKind: EDITOR});
rule("archive/member project/index", {find: () => null});

const NAMES = "the file says it again in its own name";
rule("index", {find: (e, ctx) => ctx.docs.length ? {o: {}} : null, fields: {name: () => outside("the name of the folder"), format: () => outside("which of its formats EasyEDA saved"), boards: v => v.length ? {unmapped: true} : USUAL}});
const indexed = kind => (e, ctx) => { const o = ctx.docs.find(d => d.kind === kind && d.name === e.fields.title); return o ? {o} : {missing: "no " + kind + " of its name"}; };
const LINKS = {uuid: () => outside(ID), board: () => outside(ID), schematic_uuid: () => outside(ID), title: byShape, name: byShape};
rule("index/sheets", {find: indexed("schematic"), told: {zIndex: /The sheets keep the order of the selected files/}, fields: {...LINKS, zIndex: (v, e, ctx) => {
  const at = s => ctx.docs.findIndex(d => d.kind === "schematic" && d.name === s.title);
  return e.siblings.every(s => at(s) < 0 || Math.sign(s.zIndex - v) === Math.sign(at(s) - at(e.fields))) ? HELD : lost("the order of the sheets");
}}});
rule("index/pcbs", {find: indexed("pcb"), fields: {...LINKS, zIndex: () => outside("the order of the tabs")}});
rule("index/boards index/schematics index/panels", {outsideKind: "a folder of the project, which groups sheets and a board that Waffle holds together"});

for (const k of ["pro-sch", "pro-symbol"]) rule(k + "/LINESTYLE " + k + "/FONTSTYLE", {outsideKind: "a style, which is checked on each object that names it"});
// project.json names the boards, and the sheets of each schematic.
rule("project/pcbs project/schematics", {find: (e, ctx) => ctx.docs.length ? {o: {}} : null, fields: {value: (v, e, ctx) => {
  const names = Object.values(v).flatMap(x => x?.sheets ? x.sheets.map(s => s.name) : x?.title || x), gone = names.find(n => !ctx.docs.some(d => d.name === n));
  return gone === undefined ? HELD : lost("no document is called " + fmt(gone));
}}});

// Standard layers and rules.
const LAYER_LOOK = {color: () => outside(COLOUR), visible: () => outside(EDITOR), active: () => outside(EDITOR), transparency: () => outside(EDITOR)};
const PLAIN_NAME = /^((top|bottom) ?(layer)?|inner ?\d+)$/i;
const stackLayer = (ctx, doc, name) => ctx.docOf.get(boardOf(ctx, doc))?.stackup?.layers.find(l => l.key === name);
const layerTitle = (ctx, doc, name, title) => !isCopper(name) ? outside("Waffle has its own names for the layers every board has") : PLAIN_NAME.test(title) ? HELD : same(title, stackLayer(ctx, doc, name)?.name, "layer name");
const LISTED = "whether the editor lists the layer", LAYER_ID = "its objects say which layer of Waffle it is";
// A layer the board has: an inner one that the file lists in use has to be in the stack.
function nativeLayer(e, ctx) {
  const f = e.fields, name = layerName(ctx, e.doc, f.id ?? f.layerId), inUse = e.doc.edition === "std" ? f.config !== "false" : f.use & 1 || f.use === true;
  return !name ? null : /^Inner/.test(name) && inUse && !stackLayer(ctx, e.doc, name) ? {missing: "the layer is not in the stack"} : {o: {}, name};
}
rule("std-pcb/layer", {find: nativeLayer, fields: {...LAYER_LOOK, id: () => outside(LAYER_ID), name: (v, e, ctx, t) => t ? layerTitle(ctx, e.doc, t.name, v) : lost("the layer"), type: () => outside(EDITOR),
  config: placed((v, e, ctx, t) => t?.missing ? lost(t.missing) : !/^Inner/.test(t?.name) || v === "false" ? outside(LISTED) : HELD)}});
const RULE_OF = {trackWidth: "trackWidth", clearance: "clearance", viaHoleD: "viaDrill", viaHoleDiameter: "viaDiameter"};
rule("std-pcb/rule", {find: sheetOf, fields: {...Object.fromEntries(Object.entries(RULE_OF).map(([k, own]) => [k, (v, e, ctx) => e.group === "Default" ? near(leastRule(ctx, own), num(v) * U, own) : lost("a rule of " + e.group)])), value: () => lost("the setting")}});
const RULE_TYPE = {trackWidth: ["width", "min"], clearance: ["clearance", "gap"], viaDrill: ["viaStyle", "holeMin"], viaDiameter: ["viaStyle", "diameterMin"]};
// The rule that covers the whole board.
const leastRule = (ctx, name) => ctx.rules.find(r => r.type === RULE_TYPE[name][0])?.[RULE_TYPE[name][1]];
// A document's own fields: its name, and what only the file has.
const HEADER = Object.fromEntries(words("docType editorVersion newgId version importFlag uuid puuid hasIdFlag client createTime updateTime").map(k => [k, () => outside(SAVED)]));
const docTitle = (v, e, ctx) => ctx.docOf.get(e.doc)?.name === v ? HELD : lost("the document is called " + fmt(ctx.docOf.get(e.doc)?.name));
RULES["std-pcb"].fields = RULES["std-sch"].fields = {title: docTitle, ...Object.fromEntries(Object.entries(HEADER).flatMap(([k, fn]) => [[k, fn], ["head." + k, fn]])), "head.x": () => outside(EDITOR), "head.y": () => outside(EDITOR), BBox: () => outside(CACHE), objects: () => outside(EDITOR), preference: () => outside(EDITOR), netColors: () => outside(COLOUR), colors: () => outside(COLOUR)};
RULES["std-sch"].fields["head.c_para"] = RULES["std-pcb"].fields["head.c_para"] = () => lost("the parameters");

// Pro headers, layers, stack and rules.
rule("pro-sch/DOCTYPE pro-pcb/DOCTYPE pro-symbol/DOCTYPE pro-footprint/DOCTYPE", {outsideKind: "which format the file is written in"});
for (const k of ["pro-sch", "pro-pcb", "pro-symbol", "pro-footprint"]) rule([k + "/HEAD", k + "/META"].join(" "), {find: k === "pro-sch" || k === "pro-pcb" ? sheetOf : libraryDef,
  fields: {...HEADER, title: k === "pro-sch" || k === "pro-pcb" ? docTitle : libraryTitle, symbolType: libraryType, docType: libraryType, board: () => outside(ID), schematic: () => outside(ID), zIndex: () => outside("the order of the tabs"), x: () => outside(EDITOR), y: () => outside(EDITOR), originX: () => outside(EDITOR), originY: () => outside(EDITOR)}});
function libraryDef(e, ctx) { const pl = placement(ctx, e.doc); return pl ? {o: defOf(ctx, pl.item), pl} : null; }
const inOwnSymbol = (ctx, doc) => doc.kind === "symbol" && ["power", "offsheet", "wire"].includes(symbolType(doc, doc)) && typesPlaced(ctx, doc);
function libraryTitle(v, e, ctx, t) { return inOwnSymbol(ctx, e.doc) ? outside("the name of a flag or short symbol, which Waffle draws in its own way") : !t ? lost("the library entry") : same(v, e.doc.kind === "footprint" ? t.o.footprint?.name : t.o.name, "name"); }
// The type says what placedComponent() looked for.
function libraryType(v, e, ctx, t) { return e.type === "HEAD" && e.doc.project.symbol.get(e.doc.name)?.info?.type === v ? outside("project.json says it too") : e.doc.kind === "sch" || e.doc.kind === "pcb" ? outside(SAVED) : t || typesPlaced(ctx, e.doc) ? HELD : lost("a symbol of type " + v); }
const typesPlaced = (ctx, symbol) => ctx.documents.some(d => d.kind === "sch" && d.entries.some(c => c.type === "COMPONENT" && found(ctx, c) && madeOf(ctx, d, c, "symbol") === symbol));
rule("pro-pcb/LAYER pro-footprint/LAYER", {find: nativeLayer, fields: {layerId: () => outside(LAYER_ID), layerType: (v, e, ctx, t) => /^(PLANE|SIGNAL)$/.test(v) ? same(v === "PLANE" ? "Plane" : "Signal", stackLayer(ctx, e.doc, t?.name)?.type, "layer type") : t ? outside(LAYER_ID) : lost("the layer"), layerName: (v, e, ctx, t) => !t ? lost("the layer") : /^Mechanical (?!1[346]$)\d/.test(t.name) ? same(v, ctx.docOf.get(boardOf(ctx, e.doc))?.layerNames?.[t.name], "layer name") : layerTitle(ctx, e.doc, t.name, v),
  use: placed((v, e, ctx, t) => t?.missing ? lost(t.missing) : !/^Inner/.test(t?.name) || !(v & 1) && v !== true ? outside(LISTED) : HELD), ...Object.fromEntries(words("activeColor activeTransparency inactiveColor inactiveTransparency transparency zIndex").map(k => [k, () => outside(COLOUR)]))}});
// A rule's values in mil, whatever unit it names: {what, all}.
function ruleValues(f) {
  const c = f.ruleContext, v = Array.isArray(c) ? c : [], open = l => (l || []).filter(x => x?.isOpen !== false).flatMap(x => x.content || []).flat(), positive = list => list.filter(x => typeof x === "number" && x > 0);
  switch (String(f.ruleType)) {
    case "1": return {what: "clearance", all: positive(v[1]?.flat?.() || [])};
    case "SAFE": return {what: "clearance", all: positive(open(c.safeSpacing))};
    case "2": case "OTHER": return {what: "hole clearance", all: positive([v[3] ?? c.holeClearance])};
    case "3": return {what: "trackWidth", all: positive([v[1]]), more: v.slice(2)};
    case "TRACK": return {what: "trackWidth", all: positive(c.track ? c.track.isOpen === false ? [] : (c.track.content || []).map(x => x.stroMin) : [c.stroMin ?? c.minWidth])};
    case "4": case "5": case "VIA": case "RADIUS": return {what: "viaDrill", all: positive([v[1] ?? c.viaDrillMin ?? c.drillMin ?? c.minRadius])};
  }
  return {all: []};
}
const ruleOff = e => e.fields.enabled === undefined && !e.doc.log || e.fields.enabled === 0 || e.fields.enabled === false || /^(DISABLED|CLOSE|OFF)$/i.test(e.fields.ruleState || "");
const SMALLEST = /Only the smallest value of the rule/;
rule("pro-pcb/RULE pro-footprint/RULE", {find: (e, ctx) => {
  const {what, all} = ruleValues(e.fields);
  if (ruleOff(e) || !all.length) return null;
  // The least value of its kind is the board's.
  const least = Math.min(...e.doc.entries.filter(x => x.type === "RULE" && !ruleOff(x)).map(x => ruleValues(x.fields)).filter(x => x.what === what).flatMap(x => x.all)) * MIL;
  const model = what === "hole clearance" ? ctx.rules.find(r => r.type === "clearance")?.objects?.["hole-track"] ?? holeGap(ctx) : leastRule(ctx, what);
  return close(model, least) ? {o: {}} : {missing: what + " is " + fmt(model) + ", source " + fmt(least)};
}, told: {ruleName: SMALLEST, ruleContext: SMALLEST}, fields: {ruleType: byShape, ruleName: () => lost("its name"), ruleContext: () => lost("its other values"), enabled: (v, e, ctx, t) => t ? outside("a rule that is on is compared by its values") : lost("the rule"), ruleState: (v, e, ctx, t) => t ? outside("a rule that is on is compared by its values") : lost("the rule")}});
const holeGap = ctx => { const o = ctx.rules.find(r => r.type === "clearance")?.objects || {}, all = Object.entries(o).filter(([k]) => /hole/.test(k)).map(([, v]) => v); return all.length ? Math.min(...all) : undefined; };
// The layer stack: a copper layer under its key, a dielectric between two, a mask on its side.
rule("pro-pcb/LAYER_PHYS pro-footprint/LAYER_PHYS", {find: (e, ctx) => {
  const layers = ctx.docOf.get(e.doc)?.stackup?.layers || [], name = layerName(ctx, e.doc, e.fields.layerId), thick = num(e.fields.thickness) * MIL;
  const masks = layers.filter(l => l.type === "Solder Mask"), o = isCopper(name) ? layers.find(l => l.key === name) : name === "Top mask" ? masks[0] : name === "Bottom mask" ? masks[1] : name ? null : layers.find(l => l.type === "Dielectric" && !ctx.claimed.has(l) && close(l.thickness, thick));
  return o ? (ctx.claimed.add(o), {o, copper: isCopper(name)}) : null;
}, fields: {layerId: byShape, zIndex: byShape, thickness: (v, e, ctx, t) => near(t?.o?.thickness, num(v) * MIL, "thickness"), material: (v, e, ctx, t) => t?.copper ? outside("copper") : same(v, t?.o?.material, "material"),
  permittivity: (v, e, ctx, t) => t?.copper ? outside("copper") : near(t?.o?.dk, num(v), "dielectric constant"), lossTangent: (v, e, ctx, t) => !num(v) ? outside("0 is not a value") : t?.copper ? outside("copper") : near(t?.o?.df, num(v), "loss tangent"), isKeepIsland: v => yes(v) ? lost("keep islands") : USUAL}});
rule("pro-pcb/NET pro-footprint/NET std-project std-pcb/shape std-sch/shape", {find: () => null});

// Library entries of a Pro project, by the parts they are used for.
const users = (e, ctx) => ctx.documents.filter(d => d.project === e.project).flatMap(d => d.entries.filter(c => c.type === "COMPONENT" && String(attribute(d, c, "Device")) === e.key).map(c => ({doc: d, c, t: found(ctx, c)}))).filter(u => u.t?.type === "part");
const everywhere = (t, test) => { for (const u of t?.users || []) { const r = test(u); if (r.lost) return r; } return t ? HELD : lost("the device"); };
const ABOUT = "about the library entry, not the part", DEVICE = {title: (v, e, ctx, t) => everywhere(t, u => same(String(v), u.t.o.parameters?.Device, "device")),
  description: (v, e, ctx, t) => everywhere(t, u => set(attribute(u.doc, u.c, "Description")) || e.fields["attribute.Description"] ? HELD : same(v, u.t.o.parameters?.Description, "description"))};
rule("project/device", {find: (e, ctx) => { const list = users(e, ctx); return list.length ? {o: {}, users: list} : null; }, fields: DEVICE});
const fieldsOf = (spec, name) => Object.hasOwn(spec, name) ? spec[name] : undefined;
RULES["project/device"].fields = new Proxy(DEVICE, {get: (own, name) => fieldsOf(own, name) || (String(name).startsWith("attribute.") ? (v, e, ctx, t) => {
  const key = name.slice(10);
  return everywhere(t, u => set(attribute(u.doc, u.c, key)) ? outside("its part says it") : heldAttribute(ctx, u.doc, u.c, key, v, u.t.o));
} : undefined)});
const LIBRARY = Object.fromEntries(words("uuid source version docType desc description tags display_title custom_tags creator modifier owner createTime updateTime hasImage std zIndex").map(k => [k, () => outside(ABOUT)]));
Object.assign(DEVICE, {...LIBRARY, ...DEVICE});
const metadata = kind => (e, ctx) => { const doc = e.project.documents.find(d => d.kind === kind && d.name === e.key), pl = doc && placement(ctx, doc); return pl ? {o: defOf(ctx, pl.item), doc} : doc && typesPlaced(ctx, doc) ? {o: null, doc} : null; };
const entryTitle = (v, e, ctx, t) => t ? libraryTitle(v, {doc: t.doc}, ctx, t) : lost("the library entry");
rule("project/symbol", {find: metadata("symbol"), fields: {...LIBRARY, title: entryTitle, type: (v, e, ctx, t) => t ? HELD : lost("the library entry")}}); // placedComponent() looked for what the type says
rule("project/footprint", {find: metadata("footprint"), fields: {...LIBRARY, title: entryTitle, type: () => outside(ABOUT)}});

const OUTSIDE = {};
function account(entries, imported, files) {
  const ctx = view(imported, files, entries);
  const status = (file, at) => ctx.report.get(file + "\0" + at);
  // A note speaks for as many objects as it counts ("… (3)"), or for those it names.
  const spoken = new Map();
  const speaks = (e, note) => {
    if (/(^| — )(Parts that EasyEDA keeps off|The sheets keep the order)/.test(note)) return true;
    const own = spoken.get(note) || spoken.set(note, new Set()).get(note), room = +(/ \((\d+)\)$/.exec(note)?.[1] || 1);
    return own.has(e) || own.size < room && !!own.add(e);
  };
  return accountRows(entries, ctx, {rules: Object.fromEntries(Object.entries(RULES).map(([k, spec]) => [k, {...spec, find: spec.find && ((e, c) => target(c, e))}])), outside: OUTSIDE, notesOf: () => ctx.notes, speaks, parentReportOf: e => e.parent && status(e.parent.file, e.parent.at),
    reportOf: (e, field) => status(e.file, e.fieldAt[field] ?? e.at),
    outsideOf: e => e.doc?.unplaced ? "a library entry that no sheet or board of the file places" : e.doc && !/HEAD|META/.test(e.type) && inOwnSymbol(ctx, e.doc) ? "Waffle draws a flag in its own symbol, and a short symbol as the wire between its pins" : null});
}

const FIXTURES = [
  {id: "easyeda-demo", files: ["tests/fixtures/import/demo-easyeda-pcb.json", "tests/fixtures/import/demo-easyeda-sch.json"]},
  {id: "easyeda-pro-demo", files: ["tests/fixtures/import/demo-easyeda.epro"]},
  {id: "easyeda-pro-folder", files: ["tests/fixtures/import/eprj3/Demo.eprj3", "tests/fixtures/import/eprj3/pcb/Main board.epcb2", "tests/fixtures/import/eprj3/sch/Main/Amplifier.esch2", "tests/fixtures/import/eprj3/sch/Main/Input.esch2"]},
  {id: "easyeda-census", files: ["tests/fixtures/census/easyeda/census-pcb.json", "tests/fixtures/census/easyeda/census-sch.json"]},
  {id: "easyeda-pro-census", files: ["tests/fixtures/census/easyeda/census.epro"]},
  {id: "easyeda-pro-log-census", files: ["tests/fixtures/census/easyeda/census.epro2"]},
  {id: "easyeda-paths", files: ["tests/fixtures/import/review/easyeda-svg-z-pcb.json"]}
];

// Is this a field that says where the object is, which is how it was found?
const placing = (kind, field) => !!RULES[kind]?.fields?.[field]?.placing;

module.exports = {FIXTURES, census, account, placing};
