"use strict";
// Census of KiCad boards (.kicad_pcb) and their project settings (.kicad_pro): see census.cjs.
//
// census() lists every object and every field the files hold, read with the oracle's
// s-expression parser (kicad-oracle.cjs), which shares no code with app/packages/import-export-kicad/import-kicad.js.
// Nothing here requires or calls app code. An object is a list token (footprint, pad, segment,
// zone...); its kind is the token path ("footprint/pad", "zone/filled_polygon",
// "setup/stackup/layer"). Its fields are its positional atoms (a pad's number, type and shape)
// and its child lists, nested lists flattened with dots ("fill.thermal_gap", "effects.font.size").
// A .kicad_pro is JSON: every object is an entry ("kicad_pro/net_settings/classes"), its scalar
// and list members are fields.
//
// account() looks each one up in the imported model. KiCad and Waffle are both millimetres with
// Y down; KiCad angles turn counter-clockwise on screen and Waffle's the other way, so they are
// negated. Every field is held (the model has it and the value matches), reported (the Import
// Report or an import note says it was approximated or dropped), outside (the OUTSIDE reasons
// below) or lost. A field is held only where this file has a check for it: a field with no check
// cannot pass by default.
//
// Report lookup uses the Import Report's source addresses (import report rows name a record by
// "<token> <uuid> #<position>" below its parent), computed here from the file itself. A dropped
// record reports everything below it. An approximated record reports a field only when its reason
// names that field (a written REASON pattern below, or the field's own name in the reason text).
const {parse, circle, unescape} = require("./kicad-oracle.cjs");
const {references} = require("./census-report.cjs");

const FIXTURES = [
  {id:"kicad-demo", files:["tests/fixtures/import/demo.kicad_pcb", "tests/fixtures/import/demo.kicad_pro"]},
  {id:"kicad-census", files:["tests/fixtures/census/kicad/census.kicad_pcb", "tests/fixtures/census/kicad/census.kicad_pro"]},
  {id:"kicad-two-layer", files:["tests/fixtures/census/kicad/two-layer.kicad_pcb"]},
  {id:"kicad-lib-footprints", files:["R_0603_Test", "SOIC-8_Test", "SOT-223_Test", "TestPad_Test"].map(n => "tests/fixtures/kicad/Lab_Package.pretty/" + n + ".kicad_mod")
    .concat("tests/fixtures/kicad/Legacy.pretty/DIP-4_Legacy.kicad_mod")},
  {id:"kicad-lib-pair", files:["tests/fixtures/kicad/Lab_Amp.kicad_sym", "tests/fixtures/kicad/Lab_Package.pretty/SOIC-8_Test.kicad_mod"]},
  {id:"kicad-lib-census", files:["QFN-8_Custom", "NetTie_2", "Curves", "Old_Module"].map(n => "tests/fixtures/census/kicad/Census_Lib.pretty/" + n + ".kicad_mod")}
];

// ------------------------------------------------------------------ census

const isL = Array.isArray;
const text = bytes => new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
// Positional atoms by kind; any further bare word is a flag (KiCad 6–7 "locked", "hide").
const POSITIONAL = {
  footprint:["name"], "footprint/pad":["number", "type", "shape"],
  "footprint/property":["name", "value"], "footprint/fp_text":["type", "text"], "footprint/fp_text_box":["text"], "footprint/model":["path"],
  "footprint/group":["name"], gr_text:["text"], gr_text_box:["text"], group:["name"], net:["number", "name"], net_class:["name", "description"],
  "layers/layer":["ordinal", "name", "type", "user_name"], "setup/stackup/layer":["name"], target:["shape"], paper:["size", "width", "height"]
};
// KiCad 5 called a footprint a module.
const withModules = table => { for (const k of Object.keys(table)) if (/^footprint\b/.test(k)) table[k.replace("footprint", "module")] ??= table[k]; return table; };
withModules(POSITIONAL);
// A text's bare "locked" comes straight after its token, before the text (an fp_text's before its type):
// (gr_text locked "Six" (at ...)). A text that reads "locked" has nothing after it.
const LEADING_LOCK = {gr_text:a => a.length > 1, gr_text_box:a => a.length > 1, "footprint/fp_text":a => ["reference", "value", "user"].includes(a[1])};
withModules(LEADING_LOCK);
// Child tokens that are objects of their own (everything else is a field of its parent).
const OBJECTS = {
  footprint:new Set(["property", "fp_text", "fp_text_box", "fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly", "fp_curve", "pad", "zone",
    "model", "group", "dimension", "image", "table"]),
  zone:new Set(["polygon", "filled_polygon", "filled_segments"]),
  setup:new Set(["stackup", "pcbplotparams"]),
  "setup/stackup":new Set(["layer"])
};
OBJECTS["footprint/zone"] = OBJECTS.zone;
withModules(OBJECTS);
const HEADER = new Set(["version", "generator", "generator_version", "host"]);
// Lists kept whole as one field value: point lists and custom-pad primitive drawings.
const LEAF = new Set(["pts", "primitives", "data"]);
const raw = n => isL(n) ? n.map(raw) : n;

// Import Report addresses: "<token> <uuid or name> #<position in the parent list>".
function address(prefix, node, i) {
  const head = typeof node[0] === "string" ? node[0].slice(0, 48) : "record";
  const id = (node.find(c => isL(c) && (c[0] === "uuid" || c[0] === "tstamp")) || [])[1];
  const label = typeof id === "string" ? id : ["footprint", "module", "pad", "symbol", "property"].includes(head) && typeof node[1] === "string" ? node[1] : "";
  return (prefix ? prefix + "/" : "") + head + (label ? " " + String(label).slice(0, 72) : "") + " #" + i;
}

function flatten(fields, addr, name, node, at, kind) {
  const atoms = node.slice(1).filter(c => !isL(c)), lists = node.slice(1).filter(isL);
  const put = (key, value) => { let k = key, n = 2; while (Object.hasOwn(fields, k)) k = key + "#" + n++; fields[k] = value; if (at) addr[k] = at; };
  if (kind === "title_block" && name === "comment") return put("comment." + atoms[0], atoms[1]);
  if (LEAF.has(name.split(".").pop())) return put(name, raw(node.slice(1)));
  if (name === "attr" && /^(footprint|module)$/.test(kind)) { for (const a of atoms) put("attr." + a, true); }
  else if (name === "layer" && atoms.length > 1) { put("layer", atoms[0]); for (const a of atoms.slice(1)) put("layer." + a, true); }
  else if (!lists.length) put(name, atoms.length === 0 ? true : atoms.length === 1 ? atoms[0] : atoms);
  else if (atoms.length) put(name, atoms.length === 1 ? atoms[0] : atoms);
  for (const l of lists) {
    const sub = name + "." + l[0];
    flatten(fields, addr, sub, l, at, kind);
  }
}

// A .kicad_mod is one footprint; its entries are those of a footprint on a board, with library set.
function boardEntries(file, root, library = false) {
  const out = [];
  const head = {kind:"kicad_pcb", id:"header", fields:{}};
  Object.defineProperties(head, {file:{value:file}, address:{value:null}, ancestors:{value:[]}, addr:{value:{}}, node:{value:root}});
  if (!library) out.push(head);
  function walk(node, kind, i, prefix, parent) {
    // A layer-table row has no token: (0 "F.Cu" signal) starts with its ordinal.
    const addr = {}, fields = {}, pos = POSITIONAL[kind] || [];
    let atoms = (kind === "layers/layer" ? node : node.slice(1)).filter(c => !isL(c));
    if (LEADING_LOCK[kind] && atoms[0] === "locked" && LEADING_LOCK[kind](atoms)) { fields.locked = true; atoms = atoms.slice(1); }
    const own = library && !parent ? "footprint" : address(prefix, node, i);
    atoms.forEach((a, k) => {
      if (k < pos.length) fields[pos[k]] = a;
      else if (kind === "via" && (a === "blind" || a === "micro" || a === "through")) fields.type = a;
      else fields[/^[a-z_]+$/.test(a) ? a : "atom" + k] = /^[a-z_]+$/.test(a) ? true : a;
    });
    const e = {kind, id:"", fields};
    const childPrefix = kind === "setup" || kind === "layers" || kind === "setup/stackup" ? kind : own;
    Object.defineProperties(e, {file:{value:file}, address:{value:own}, addr:{value:addr}, node:{value:node}, parent:{value:parent}, library:{value:library},
      ancestors:{value:parent ? [...parent.ancestors, parent.address].filter(Boolean) : []}});
    out.push(e);
    const subs = kind === "layers" ? null : OBJECTS[kind];
    node.forEach((c, k) => {
      if (k === 0 || !isL(c)) return;
      if (kind === "layers") walk(c, "layers/layer", k, "layers", e);
      else if (subs && subs.has(c[0])) walk(c, kind + "/" + c[0], k, childPrefix, e);
      else flatten(fields, addr, String(c[0]), c, address(childPrefix, c, k), kind);
    });
    e.id = entryId(e, i);
    return e;
  }
  if (library) { walk(root, root[0], 0, "", null); return out; }
  root.forEach((c, i) => {
    if (i === 0 || !isL(c)) return;
    if (HEADER.has(c[0])) { head.fields[c[0]] = c[1]; head.addr[c[0]] = address("", c, i); return; }
    walk(c, String(c[0]), i, "", null);
  });
  return out;
}
function entryId(e, i) {
  const f = e.fields, uuid = f.uuid || f.tstamp;
  if (/^(footprint|module)$/.test(e.kind)) {
    const ref = e.node.find(c => isL(c) && (c[0] === "property" && c[1] === "Reference" || c[0] === "fp_text" && (c[1] === "reference" || c[1] === "locked" && c[2] === "reference")));
    return ref ? String(ref[ref[1] === "locked" ? 3 : 2]) : uuid || "#" + i;
  }
  const owner = e.parent && e.parent.id && e.parent.kind !== "setup" && e.parent.kind !== "setup/stackup" ? e.parent.id + "/" : "";
  if (/\/pad$/.test(e.kind)) return owner + "pad " + (f.number || "#" + i);
  if (/\/property$/.test(e.kind)) return owner + f.name;
  if (e.kind === "net") return f.name || "net 0";
  if (e.kind === "layers/layer" || e.kind === "setup/stackup/layer") return f.name;
  return owner + (uuid || e.kind.split("/").pop() + " #" + i);
}

function projectEntries(file, json) {
  const out = [];
  function walk(value, path, kind, parent) {
    const fields = {}, addr = {};
    const e = {kind, id:path || "project", fields};
    Object.defineProperties(e, {file:{value:file}, address:{value:path || null}, addr:{value:addr}, node:{value:value}, parent:{value:parent},
      ancestors:{value:path ? path.split("/").slice(0, -1).map((_, k, a) => a.slice(0, k + 1).join("/")) : []}});
    out.push(e);
    for (const [key, v] of Object.entries(value)) {
      const p = (path ? path + "/" : "") + key;
      if (v && typeof v === "object" && !Array.isArray(v)) walk(v, p, kind + "/" + key, e);
      else if (Array.isArray(v) && v.some(x => x && typeof x === "object" && !Array.isArray(x)))
        v.forEach((x, k) => walk(x, p + "/" + k, kind + "/" + key, e));
      else { fields[key] = v; addr[key] = p; }
    }
  }
  walk(json, "", "kicad_pro", null);
  return out;
}

function census(files) {
  const out = [];
  for (const f of files) {
    const name = f.name.toLowerCase();
    if (name.endsWith(".kicad_pcb")) {
      const root = parse(text(f.bytes));
      if (root[0] !== "kicad_pcb") throw Error(f.name + " is not a KiCad board");
      out.push(...boardEntries(f.name, root));
    } else if (name.endsWith(".kicad_mod")) out.push(...boardEntries(f.name, parse(text(f.bytes)), true));
    else if (name.endsWith(".kicad_pro")) out.push(...projectEntries(f.name, JSON.parse(text(f.bytes))));
  }
  return out;
}

// ------------------------------------------------------------------ the imported model

const N = v => Number(Array.isArray(v) ? v[0] : v);
const near = (a, b, tol = 1e-3) => Number.isFinite(+a) && Number.isFinite(+b) && Math.abs(a - b) <= tol;
const same = (p, q, tol = 1e-3) => !!p && !!q && near(p[0], q[0], tol) && near(p[1], q[1], tol);
const angle = (a, b) => { const d = (((a - b) % 360) + 540) % 360 - 180; return Math.abs(d) < 1e-3; };
const xy = v => Array.isArray(v) ? [+v[0], +v[1]] : null;
const yes = v => v === true || v === "yes";
// The corners of an outline, with the ends of its arcs. An arc's middle point is on the drawn line.
const pointsOf = pts => (pts || []).filter(isL).flatMap(p => p[0] === "xy" ? [xy(p.slice(1))] : p[0] === "arc" ? ["start", "end"].map(k => arcPoint(p, k)) : []);
const arcPoint = (arc, key) => xy(arc.find(c => isL(c) && c[0] === key).slice(1));
const middlesOf = pts => (pts || []).filter(p => isL(p) && p[0] === "arc").map(p => arcPoint(p, "mid"));
const copperName = l => l === "F.Cu" ? "Top" : l === "B.Cu" ? "Bottom" : /^In(\d+)\.Cu$/.test(l || "") ? "Inner " + /\d+/.exec(l)[0] : null;
// A footprint-local point placed on the board (KiCad's counter-clockwise angle, Y down).
function place(p, at) {
  const a = (+at[2] || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return [+at[0] + p[0] * c + p[1] * s, +at[1] - p[0] * s + p[1] * c];
}
const onSegment = (p, s) => {
  if (s.kind === "line") {
    const [ax, ay] = s.a, [bx, by] = s.b, l2 = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - ax) * (bx - ax) + (p[1] - ay) * (by - ay)) / l2)) : 0;
    return Math.hypot(p[0] - ax - t * (bx - ax), p[1] - ay - t * (by - ay)) < 2e-3;
  }
  return s.kind === "arc" && Math.abs(Math.hypot(p[0] - s.c[0], p[1] - s.c[1]) - s.r) < 2e-3;
};

function context(entries, imported) {
  const model = imported.model, report = imported.report, prov = imported.provenance || {};
  const pcb = model.documents.filter(d => d.kind === "pcb");
  const byId = new Map(pcb.flatMap(d => d.items.map(i => [i.id, i])));
  const source = new Map();
  for (const f of prov.fields || []) if (f.type === "item" && f.values?.kicadSourceId && byId.has(f.id)) source.set(f.values.kicadSourceId, byId.get(f.id));
  const docSource = new Map((prov.fields || []).filter(f => f.type === "document").map(f => [f.id, f.values || {}]));
  // Source fields the model keeps beside an object (provenance): a part's sheet path, a definition's library entry.
  const itemSource = new Map((prov.fields || []).filter(f => f.type === "item").map(f => [f.id, f.values || {}]));
  const libSource = new Map((prov.fields || []).filter(f => f.type === "library").map(f => [f.id, f.values || {}]));
  const refs = new Map();
  for (const k of report.kinds || []) for (const r of references(k)) {
    // A library footprint is the whole file, so its name and place in the board it is read as are left out.
    const key = r.file + "\0" + (/\.kicad_mod$/i.test(r.file) ? String(r.object).replace(/^(?:footprint|module) [^]*?(?: #\d+)?(?=\/[a-z_0-9]+(?: [^/]*)? #\d+|$)/, "footprint") : r.object);
    if (!refs.has(key)) refs.set(key, []);
    refs.get(key).push({...r, kind:k.kind});
  }
  const notes = new Map();
  for (const n of [...(model.importNotes || [])]) {
    const m = /^(.+?) — (.*)$/.exec(n);
    if (m) (notes.get(m[1]) || notes.set(m[1], []).get(m[1])).push(m[2]);
  }
  for (const d of pcb) (notes.get(d.sourceName) || notes.set(d.sourceName, []).get(d.sourceName)).push(...(d.notes || []));
  const nets = new Map();
  for (const e of entries) if (e.kind === "net") nets.set(e.file + "\0" + e.fields.number, unescape(e.fields.name ?? ""));
  return {model, pcb, source, refs, notes, nets, docSource, itemSource, libSource, defs:new Map(model.library.map(d => [d.id, d])), used:new Set(), usedIn:new Map(),
    doc:file => pcb.find(d => d.sourceName === file) || pcb[0] || {items:[]}, entries, layers:new Map()};
}
const netName = (ctx, e, v) => {
  if (v == null) return "";
  if (Array.isArray(v)) return unescape(v[1] ?? "");
  return ctx.nets.get(e.file + "\0" + v) ?? (e.library && +v === 0 ? "" : unescape(v));
};
const boardNet = n => /^unconnected-\(/.test(n) ? "" : n;
// The record each graphic, label and zone landed in has no source identity: match its geometry
// once and claim it, so two source objects cannot both find one model object.
// Parts of one footprint share its definition, so an object of a definition is claimed once for each part.
function claim(ctx, list, test, part) {
  if (part && !ctx.usedIn.has(part)) ctx.usedIn.set(part, new Set());
  const used = part ? ctx.usedIn.get(part) : ctx.used, hit = list.find(x => !used.has(x) && test(x));
  if (hit) used.add(hit);
  return hit || null;
}
const footprintOf = e => { let p = e.parent; while (p && !/^(footprint|module)$/.test(p.kind)) p = p.parent; return p; };

// ------------------------------------------------------------------ what each field must become

// Each kind: locate(e, ctx) -> the model object or null; fields: name -> {held(v, t, e, ctx),
// outside: reason, reason: pattern an approximated parent record must match, note: pattern an
// import note must match}. "a.*" covers every field below a. layer(e, t) returns the [scope,
// Waffle layer] that names the source layer in the model, checked for one-to-one use board-wide.
const ID = "Identity token: links this record across file revisions; it carries no design value.";
const HATCH = "Display style of the zone outline in the editor (edge or full hatching of the outline), not the copper fill.";
const EDGE_STROKE = "The board edge is the centre line of the Edge.Cuts drawing; its drawing width, dash style and fill do not change the board shape.";
const FORMAT = "File-format bookkeeping: the format revision and the program that wrote the file.";
const SHEET_CACHE = "Copy of the schematic sheet name and file; KiCad rewrites it from the schematic on every board update.";
const ISLAND = "Marker the fill computation writes on its own output (this ring is an island); it is rebuilt with the fill.";
const LEGACY_TD = "Format-conversion marker saying whether teardrops in this file are legacy track shapes; it holds no design value.";
// Waffle keep-outs block via, track, copper (pour), SMD pad and through pad objects (a 5-bit
// mask; no mask blocks all five). KiCad's footprint restriction has no Waffle counterpart.
const KEEPOUT = {vias:[1], tracks:[2], copperpour:[4], pads:[8, 16]};
function keepoutHeld(t, what, v) {
  if (t.kind === "graphic" && what === "footprints") return v === "allowed";  // a Waffle keep-out never restricts placement
  if (t.kind !== "graphic" || !KEEPOUT[what]) return false;
  const blocks = bit => t.keepoutRestrictions == null || !!(t.keepoutRestrictions & bit);
  return KEEPOUT[what].every(bit => blocks(bit) === (v === "not_allowed"));
}

const at = (pos, ang) => ({held:(v, t, e) => {
  const p = xy(v);
  return same(p, pos(t, e)) && (ang === undefined || angle(ang(t, e), -(+v[2] || 0) + (ang.base ? ang.base(t, e) : 0)));
}});
const num = get => ({held:(v, t, e, ctx) => near(get(t, e, ctx), N(v))});
const eq = get => ({held:(v, t, e, ctx) => get(t, e, ctx) === v});
const flagHeld = get => ({held:(v, t, e, ctx) => !!get(t, e, ctx) === yes(v)});
// Two source layers that land on one layer are told apart no more, which an import note says by their names.
const JOINED = e => e.fields.layer && RegExp("^Objects on (?:.* and )?" + String(e.fields.layer).replace(/\W/g, "\\$&") + "(?: and .*)? import on one layer, ");
const layerField = {held:(v, t, e, ctx) => layerOk(ctx, e, t, v), note:JOINED};
const uuid = {outside:ID};
// A free object, a zone and a footprint hold their lock in the editor's own field. An object inside a
// footprint (pad, drawing, text, field) and a board-outline drawing have no lock in Waffle: an unlocked one
// has nothing to keep. A locked child is reported on its own Import Report record; a locked outline
// drawing by the import note.
const locked = {held:(v, t) => !!t?.locked === yes(v)};
const CHILD_LOCK = {held:v => !yes(v), reason:/an object inside a footprint has no lock of its own/i};
const EDGE_LOCK = /^Locks on board outline drawings not kept\b/;

// A technical layer is held when no other source layer lands on the same model layer, so the
// model can still tell them apart (one source layer may use several, as F.Fab does).
function layerOk(ctx, e, t, v) {
  const w = layerOf(e, t);
  if (w == null) return false;
  if (w === "package") return v === (ctx.target.get(footprintOf(e)).layer === "Bottom" ? "B.Fab" : "F.Fab");
  const cu = copperName(v);
  if (cu) return w === cu;
  if (!ctx.layers.get(v)?.has(w)) return false;
  for (const [k, s] of ctx.layers) if (k !== v && s.has(w)) return false;
  return true;
}
// Footprint drawings on the fabrication layer of the part's side become the package outline, which has no layer and is on that side.
const layerOf = (e, t) => !t ? null : /^(footprint|module)\//.test(e.kind) && !/\/zone/.test(e.kind) ? t.layer || t.style : t.layer;

// An arc's first, middle and last point. KiCad 5 wrote its centre ("start"), first point ("end") and angle, clockwise on screen.
function arcPoints(f) {
  if (f.angle === undefined) return [xy(f.start), xy(f.mid), xy(f.end)];
  const c = xy(f.start), p = xy(f.end), d = [p[0] - c[0], p[1] - c[1]];
  return [0, .5, 1].map(k => turned(d, k * +f.angle)).map(q => [c[0] + q[0], c[1] + q[1]]);
}
// On the drawn line, within what its straight pieces leave of a curve.
const nearLine = (points, p, tol = .02) => points.some((b, i) => {
  if (!i) return false;
  const a = points[i - 1], d = [b[0] - a[0], b[1] - a[1]], l2 = d[0] ** 2 + d[1] ** 2, u = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - u * d[0], p[1] - a[1] - u * d[1]) <= tol;
});
// Board graphics: the record the importer wrote for one drawing, by geometry.
function graphicTest(e, list) {
  const f = e.fields, g = e.kind.split("/").pop().replace(/^(fp|gr)_/, "");
  const P = t => t.points || [];
  if (g === "line") return t => P(t).length === 2 && same(P(t)[0], xy(f.start)) && same(P(t)[1], xy(f.end));
  if (g === "rect") { const a = xy(f.start), b = xy(f.end); return t => t.closed && [a, [b[0], a[1]], b, [a[0], b[1]]].every(c => P(t).some(p => same(p, c))); }
  if (g === "circle") {
    const c = xy(f.center), r = Math.hypot(xy(f.end)[0] - c[0], xy(f.end)[1] - c[1]);
    // A circle without a radius is a dot as wide as its line.
    if (!r) { const w = +N(f["stroke.width"] ?? f.width ?? 0); return t => t.kind === "circle" && same([t.x, t.y], c) && near(t.r, w / 2) && !!t.fill; }
    return t => t.kind === "circle" ? same([t.x, t.y], c) && near(t.r, r) : P(t).length > 8 && P(t).every(p => near(Math.hypot(p[0] - c[0], p[1] - c[1]), r, 2e-3));
  }
  if (g === "arc") { const [a, m, b] = arcPoints(f); return t => P(t).length > 2 && (same(P(t)[0], a) && same(P(t).at(-1), b) || f.angle !== undefined && same(P(t)[0], b) && same(P(t).at(-1), a)) && nearLine(P(t), m); }
  if (g === "poly") { const pts = pointsOf(f.pts), mid = middlesOf(f.pts); return t => P(t).length >= pts.length && pts.every((p, k) => mid.length ? P(t).some(q => same(q, p)) : same(P(t)[k], p)) && mid.every(m => nearLine(P(t), m)); }
  if (g === "curve") { const pts = pointsOf(f.pts); return t => P(t).length > 4 && same(P(t)[0], pts[0]) && same(P(t).at(-1), pts.at(-1)); }
  return () => false;
}
function edgeHeld(e, ctx, map = p => p) {
  const shape = ctx.doc(e.file).boardShape;
  if (!shape) return null;
  const segs = [...shape.contour, ...(shape.cutouts || []).flat()], f = e.fields, g = e.kind.split("/").pop().replace(/^(fp|gr)_/, "");
  let pts;
  if (g === "line") pts = [xy(f.start), xy(f.end)];
  else if (g === "rect") { const a = xy(f.start), b = xy(f.end); pts = [a, [b[0], a[1]], b, [a[0], b[1]]]; }
  else if (g === "circle") { const c = xy(f.center), r = Math.hypot(xy(f.end)[0] - c[0], xy(f.end)[1] - c[1]); pts = [0, 1, 2, 3].map(k => [c[0] + r * Math.cos(k * Math.PI / 2), c[1] + r * Math.sin(k * Math.PI / 2)]); }
  else if (g === "arc") pts = [xy(f.start), xy(f.mid), xy(f.end)];
  else if (g === "poly" || g === "curve") pts = [...pointsOf(f.pts), ...middlesOf(f.pts)];
  return pts && pts.every(p => segs.some(s => onSegment(map(p), s))) ? shape : null;
}

const dot = e => /_circle$/.test(e.kind) && same(xy(e.fields.center), xy(e.fields.end), 1e-9);
const lineWidth = (v, t, e) => near(dot(e) ? 2 * t.r : t.width, N(v));
const GRAPHIC = {
  locate(e, ctx) {
    if (e.fields.layer === "Edge.Cuts") return edgeHeld(e, ctx);
    const d = ctx.doc(e.file);
    return claim(ctx, d.items.filter(i => i.kind === "graphic" || i.kind === "track"), graphicTest(e));
  },
  fields:{
    start:{held:(v, t) => !!t}, end:{held:(v, t) => !!t}, mid:{held:(v, t) => !!t}, angle:{held:(v, t) => !!t}, center:{held:(v, t) => !!t}, pts:{held:(v, t) => !!t},
    layer:{held:(v, t, e, ctx) => v === "Edge.Cuts" ? !!t?.contour : layerOk(ctx, e, t, v), note:JOINED},
    "stroke.width":{held:(v, t, e) => e.fields.layer !== "Edge.Cuts" && lineWidth(v, t, e), outside:e => e.fields.layer === "Edge.Cuts" && EDGE_STROKE},
    "stroke.type":{held:(v, t, e) => (v === "solid" || v === "default") && !t.dash && !t.lineStyle, outside:e => e.fields.layer === "Edge.Cuts" && EDGE_STROKE, reason:/dash style is drawn as a solid line/i},
    fill:{held:(v, t, e) => e.fields.layer !== "Edge.Cuts" && !!t.fill === (v === "solid" || v === "yes" || dot(e)), outside:e => e.fields.layer === "Edge.Cuts" && EDGE_STROKE},
    width:{held:lineWidth},
    net:{held:(v, t, e, ctx) => (t.net || "") === boardNet(netName(ctx, e, v))},
    locked:{held:(v, t, e) => e.fields.layer !== "Edge.Cuts" && locked.held(v, t), note:EDGE_LOCK}, uuid
  }
};
const FP_GRAPHIC = {
  locate(e, ctx) {
    const fp = footprintOf(e), part = fp && ctx.target.get(fp);
    if (!part) return null;
    if (e.fields.layer === "Edge.Cuts") return edgeHeld(e, ctx, p => place(p, fp.fields.at));
    const def = ctx.defs.get(part.def);
    return claim(ctx, def?.footprint?.shapes || [], graphicTest(e), part);
  },
  fields:{...GRAPHIC.fields,
    layer:{held:(v, t, e, ctx) => v === "Edge.Cuts" ? !!t?.contour : layerOk(ctx, e, t, v), note:JOINED},
    locked:{...CHILD_LOCK, note:e => e.fields.layer === "Edge.Cuts" ? EDGE_LOCK : null}}
};

// Footprint text and fields (Reference, Value and user fields), by placement.
const TEXT = {
  "effects.font.size":{held:(v, t) => near(t.size, +v[0]) && (+v[1] === +v[0] || near(t.fontWidth, +v[1]))},
  "effects.font.thickness":{held:(v, t) => near(t.width, N(v))},
  "effects.font.bold":flagHeld(t => t.bold), "effects.font.italic":flagHeld(t => t.italic),
  "effects.font":{held:(v, t) => [].concat(v).every(flag => /^(bold|italic)$/.test(flag) && t[flag] === true)},
  "effects.font.face":{held:(v, t) => v === "KiCad Font" ? !t.family : t.family === v},
  "effects.justify":{held:(v, t) => {
    const j = [].concat(v), h = j.includes("left") ? "left" : j.includes("right") ? "right" : "center", vv = j.includes("top") ? "top" : j.includes("bottom") ? "bottom" : "middle";
    return t.justify === (vv === "middle" && h === "center" ? "center" : vv + "-" + h) && !!t.mirrored === j.includes("mirror");
  }},
  "effects.hide":{held:(v, t) => t.hidden === yes(v)}, hide:{held:(v, t) => t.hidden === yes(v)},
  unlocked:{held:(v, t) => t.upright === !yes(v)},
  layer:layerField, uuid:{outside:ID}, "render_cache*":{outside:"The outlines of the text's letters, which KiCad draws again from the text and its font."}
};
function fieldLabel(e, ctx) {
  const fp = footprintOf(e), part = fp && ctx.target.get(fp);
  if (!part) return null;
  const f = e.fields, name = e.kind.endsWith("/property") ? f.name : f.type === "reference" ? "Reference" : f.type === "value" ? "Value" : null;
  const ka = +fp.fields.at?.[2] || 0, p = xy(f.at);
  if (name === "Reference" || name === "Value") {
    const field = name === "Reference" ? "ref" : "value";
    const hidden = yes(f.hide) || f["effects.hide"] === true;
    const label = [...(part.boardLabels || []), ...(part.hiddenBoardLabels || [])].find(l => l.field === field);
    return {kind:"field", part, name, value:name === "Reference" ? part.ref : part.value, label, shown:name === "Reference" ? part.showRef !== false : part.showValue !== false,
      ...(label || {}), hidden:!(name === "Reference" ? part.showRef !== false : part.showValue !== false), at:label?.at, ka, hiddenSource:hidden};
  }
  const def = ctx.defs.get(part.def), txt = String(f.value ?? f.text ?? "");
  const want = txt === "${REFERENCE}" || txt === "%R" ? ".Designator" : txt === "${VALUE}" || txt === "%V" ? ".Comment" : txt.replace(/\$\{REFERENCE\}/g, part.ref);
  const shape = p && claim(ctx, (def?.footprint?.shapes || []).filter(s => s.kind === "text"), s => s.text === want && same([s.x, s.y], p), part);
  const param = e.kind.endsWith("/property") ? part.parameters?.[name] : undefined;
  if (!shape && param === undefined) return null;
  return {kind:"text", part, name, param, shape, ...(shape || {}), at:shape ? [shape.x, shape.y] : null, hidden:!shape, ka};
}
// KiCad puts the placed symbol's designator and value in place of a library footprint's own text, whose place is on its record.
const PLACEHOLDER = "KiCad writes REF** and the footprint's name here; the placed symbol's designator and value replace them.";
const placeholder = e => e.library && (/^(Reference|Value)$/.test(e.fields.name) || /^(reference|value)$/.test(e.fields.type)) && PLACEHOLDER;
const FIELD_TEXT = {
  locate:fieldLabel,
  fields:{...TEXT,
    name:{held:(v, t) => t.kind === "field" || t.param !== undefined},
    value:{outside:placeholder, held:(v, t) => t.kind === "field" ? t.value === v : t.param === v},
    text:{outside:placeholder, held:(v, t) => !!t.shape},
    type:{held:(v, t) => !!t},
    at:{held:(v, t) => same(t.at, xy(v)) && angle(t.angle, (t.ka || 0) - (+v[2] || 0))},
    hide:{held:(v, t) => t.hidden === yes(v)},
    "effects.font.size":{held:(v, t) => near(t.size, +v[0]) && (+v[1] === +v[0] || near(t.fontWidth, +v[1]))},
    locked:CHILD_LOCK
  }
};
// A hidden user field keeps its value as a part parameter; its placement and font are reported on its record.
for (const name of ["at", "layer", "hide", "effects.hide", "unlocked", "effects.font", "effects.font.size", "effects.font.thickness", "effects.font.bold", "effects.font.italic", "effects.font.face", "effects.justify"])
  FIELD_TEXT.fields[name] = {...FIELD_TEXT.fields[name], reason:/hidden field's placement and font are not kept|no designator or value text/i};

const PIN_COPY = "KiCad copies the symbol pin's name and type to the pad.";
// Pads: the footprint definition's pad at the same local position and number. The hole stays at the pad's
// place and drill.offset moves the land, which is where a pad without a hole is.
const padsOf = (e, ctx) => ctx.defs.get(ctx.target.get(footprintOf(e))?.def)?.footprint?.pads || [];
const padAngle = e => (+footprintOf(e).fields.at?.[2] || 0) - (+e.fields.at?.[2] || 0);
const turned = ([x, y], deg) => { const a = deg * Math.PI / 180; return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]; };
const landAt = e => { const p = xy(e.fields.at), d = turned(xy(e.fields["drill.offset"]) || [0, 0], padAngle(e)); return [p[0] + d[0], p[1] + d[1]]; };
const drilledPad = e => /thru_hole$/.test(e.fields.type);
const padCopper = e => e.fields.type === "thru_hole" || [].concat(e.fields.layers).some(l => /\.Cu$/.test(l));
const PAD_FILM = {"F.Paste":"Top paste", "B.Paste":"Bottom paste", "F.Mask":"Top mask", "B.Mask":"Bottom mask"};
const filmsOf = (e, kind) => Object.keys(PAD_FILM).filter(l => l.endsWith(kind) && [l, "*" + l.slice(1)].some(x => [].concat(e.fields.layers).includes(x)));
function padTarget(e, ctx) {
  const number = e.fields.type === "np_thru_hole" || !padCopper(e) ? "" : e.fields.number ?? "", p = drilledPad(e) ? xy(e.fields.at) : landAt(e);
  const [w, h] = sizeOf(e), part = ctx.target.get(footprintOf(e));
  const here = q => same([q.x, q.y], p) && (q.number ?? "") === number && (padCopper(e) || drilledPad(e)) === !/ (mask|paste)$/.test(q.layer);
  // Pads of one number can share a centre: the one of this size first.
  return claim(ctx, padsOf(e, ctx), q => here(q) && near(q.w, w) && near(q.h, h), part) || claim(ctx, padsOf(e, ctx), here, part);
}
// The opening of a pad's own on a film, not one the file has as a pad of its own.
const openingOf = (e, ctx, film) => padsOf(e, ctx).find(q => q.layer === PAD_FILM[film] && same([q.x, q.y], landAt(e)) &&
  (q === ctx.target.get(e) || !ctx.usedIn.get(ctx.target.get(footprintOf(e)))?.has(q)));
const sizeOf = e => (e.fields.size || []).map(Number);
const margin = (e, own, fpKey, boardKey, ctx) => {
  const fp = footprintOf(e), pick = (o, k) => o && o[k] !== undefined && (+N(o[k]) !== 0 || versionOf(e, ctx) >= 20241229) ? +N(o[k]) : undefined;
  const setup = ctx.entries.find(x => x.kind === "setup" && x.file === e.file);
  for (const k of [].concat(own)) { const v = pick(e.fields, k); if (v !== undefined) return v; }
  for (const k of [].concat(fpKey)) { const v = pick(fp?.fields, k); if (v !== undefined) return v; }
  const b = setup?.fields[boardKey];
  return b === undefined ? undefined : +N(b);
};
const versionOf = (e, ctx) => +(ctx.entries.find(x => x.kind === "kicad_pcb" && x.file === e.file)?.fields.version || 0);
// Paste grows each side by the margin and by its share of that side; a custom pad's grows all round, by a share of its
// anchor's short side, and a trapezoid's by one of its width. Growth that is not the same all round, and paste on a drilled pad, is an opening of its own.
function pasteHeld(t, e, ctx) {
  const films = filmsOf(e, "Paste"), [w, h] = sizeOf(e);
  if (!films.length || !padCopper(e)) return true;
  const paste = margin(e, "solder_paste_margin", "solder_paste_margin", "pad_to_paste_clearance", ctx);
  const ratio = margin(e, ["solder_paste_margin_ratio", "solder_paste_ratio"], ["solder_paste_margin_ratio", "solder_paste_ratio"], "pad_to_paste_clearance_ratio", ctx);
  const grown = side => (paste ?? 0) + (ratio ?? 0) * side, whole = {custom:Math.min(w, h), trapezoid:w}[e.fields.shape];
  if (!drilledPad(e) && !t.noPaste) return near(t.pasteExpansion ?? 0, grown(whole ?? w), 1e-5) && (whole !== undefined || near(grown(w), grown(h), 1e-5));
  return films.every(film => { const own = openingOf(e, ctx, film); return !!own && near(own.w, w + 2 * grown(w)) && near(own.h, h + 2 * grown(h)); });
}
const corners = (w, h) => ({top_left:[-w / 2, -h / 2], top_right:[w / 2, -h / 2], bottom_right:[w / 2, h / 2], bottom_left:[-w / 2, h / 2]});
const chamfered = e => +N(e.fields.chamfer_ratio ?? 0) > 0 && [].concat(e.fields.chamfer || []).some(c => c !== true);
function chamferHeld(t, e) {
  const [w, h] = sizeOf(e), c = N(e.fields.chamfer_ratio ?? 0) * Math.min(w, h), r = N(e.fields.roundrect_rratio ?? 0.25) * Math.min(w, h), cut = [].concat(e.fields.chamfer || []);
  if (t.shape !== "custom" || !t.poly) return false;
  for (const [name, [x, y]] of Object.entries(corners(w, h))) {
    const sx = -Math.sign(x), sy = -Math.sign(y), hit = q => t.poly.some(p => same(p, q, 1e-4));
    if (cut.includes(name) ? !(hit([x + sx * c, y]) && hit([x, y + sy * c])) : !(hit([x + sx * r, y]) && hit([x, y + sy * r]))) return false;
  }
  return true;
}
function trapezoidHeld(t, e) {
  const [w, h] = sizeOf(e), d = (e.fields.rect_delta || [0, 0]).map(Number), dx = d[0] / 2, dy = d[1] / 2;
  // The documented trapezoid: rect_delta widens one pair of opposite edges and narrows the other.
  const want = [[-w / 2 - dy, h / 2 + dx], [w / 2 + dy, h / 2 - dx], [w / 2 - dy, -h / 2 + dx], [-w / 2 + dy, -h / 2 - dx]];
  if (!dx && !dy) return t.shape === "rect" && near(t.w, w) && near(t.h, h);
  return t.shape === "custom" && t.poly?.length === 4 && want.every(q => t.poly.some(p => same(p, q, 1e-4)));
}
function padLayersHeld(v, t, e, ctx) {
  const cu = [].concat(v).filter(l => /\.Cu$/.test(l)), mask = filmsOf(e, "Mask"), paste = filmsOf(e, "Paste");
  const opened = side => mask.includes(side + ".Mask"), open = side => !t.tent?.[side === "F" ? "top" : "bottom"];
  // Without copper every film the pad names has an opening; a hole can open the mask with its own margin.
  if (!padCopper(e)) return mask.every(l => openingOf(e, ctx, l) || t.layer === "Multi" && open(l[0]) && near(t.w + 2 * t.maskExpansion, sizeOf(e)[0])) && paste.every(l => openingOf(e, ctx, l));
  if (drilledPad(e)) return t.layer === "Multi" && open("F") === opened("F") && open("B") === opened("B") && paste.every(l => openingOf(e, ctx, l));
  // A surface pad on several copper layers is a pad on each.
  return cu.every(l => {
    const pad = padsOf(e, ctx).find(q => q.layer === copperName(l) && q.number === t.number && same([q.x, q.y], [t.x, t.y]) && near(q.w, t.w) && near(q.h, t.h)), side = l[0];
    if (!pad || !"FB".includes(side)) return !!pad;
    return !pad.tent?.[side === "F" ? "top" : "bottom"] === opened(side) && (!pad.noPaste || !!openingOf(e, ctx, side + ".Paste")) === paste.includes(side + ".Paste");
  });
}
// A custom pad's copper: every corner of its primitives is in the outline, or in another piece of the same pad number.
function primitivesHeld(v, t, e, ctx) {
  const pieces = padsOf(e, ctx).filter(q => q.shape === "custom" && q.number === t.number && q.layer === t.layer), a = padAngle(e);
  const inside = (p, poly, tol) => poly.some((q, i) => {
    const r = poly[(i + 1) % poly.length], d = [r[0] - q[0], r[1] - q[1]], n = d[0] * d[0] + d[1] * d[1], u = n ? Math.max(0, Math.min(1, ((p[0] - q[0]) * d[0] + (p[1] - q[1]) * d[1]) / n)) : 0;
    return Math.hypot(p[0] - q[0] - u * d[0], p[1] - q[1] - u * d[1]) < tol;
  }) || poly.reduce((odd, q, i) => { const r = poly[(i + 1) % poly.length]; return (q[1] > p[1]) !== (r[1] > p[1]) && p[0] < (r[0] - q[0]) * (p[1] - q[1]) / (r[1] - q[1]) + q[0] ? !odd : odd; }, false);
  return pieces.length > 0 && v.filter(isL).every(p => {
    const get = n => p.find(c => isL(c) && c[0] === n)?.slice(1), at = n => get(n)?.map(Number), c = at("center"), end = at("end"), start = at("start");
    const points = c && end ? [end, [2 * c[0] - end[0], 2 * c[1] - end[1]]] : [...pointsOf(get("pts")), ...(start ? [start, end] : [])];
    const held = (q, tol) => pieces.some(piece => { const [x, y] = turned(q, a); return inside(turned([x + t.x - piece.x, y + t.y - piece.y], -a), piece.poly, tol); });
    return points.length > 0 && points.every(q => held(q, 2e-3)) && middlesOf(get("pts")).every(q => held(q, .02));
  });
}
// How a pad joins the pours of its net on its layers: zone_connect 0, 1 and 2, or 3 for reliefs on through-hole pads alone.
const joinStyle = (e, code) => +code === 3 ? e.fields.type === "thru_hole" ? "relief" : "direct" : ["none", "relief", "direct"][code];
function joinsOf(e, ctx) {
  const pad = ctx.target.get(e), id = ctx.target.get(footprintOf(e))?.id + ":", net = boardNet(netName(ctx, e, e.fields.net));
  if (!pad || !net) return [];
  return ctx.doc(e.file).items.filter(i => i.kind === "polygon" && i.net === net && (pad.layer === "Multi" || pad.layer === i.layer))
    .map(pour => ({pour, style:pour.connectOverrides?.[id + "#" + padsOf(e, ctx).indexOf(pad)] ?? pour.connectOverrides?.[id + pad.number] ?? pour.connectStyle}));
}
const joinedBy = (code, pads, ctx) => { const all = pads.flatMap(e => joinsOf(e, ctx).map(j => j.style === joinStyle(e, code))); return all.length > 0 && all.every(Boolean); };
// A clearance of its own is a rule for the pad, or for its whole footprint, no smaller than the board's minimum.
function clearanceHeld(v, pads, ctx) {
  const least = +(ctx.entries.find(x => x.kind === "kicad_pro/board/design_settings/rules")?.fields.min_clearance ?? 0);
  return +N(v) === 0 || pads.length > 0 && pads.every(e => {
    const is = {"component.designator":ctx.target.get(footprintOf(e))?.ref, "pin.number":e.fields.type === "np_thru_hole" ? "" : e.fields.number};
    const names = node => node.args ? node.args[node.type === "or" ? "some" : "every"](names) : node.op === "=" && node.value === is[node.field];
    return rule(ctx, "clearance", r => near(r.gap, Math.max(+N(v), least)) && /^pad where /.test(r.scope.source) && names(WaffleDesignQueryParser.parse(r.scope.source).ast));
  });
}
function spanLayers(e, ctx) {
  const all = ctx.entries.filter(x => x.kind === "layers/layer" && x.file === e.file && /\.Cu$/.test(x.fields.name))
    .sort((a, b) => +a.fields.ordinal - +b.fields.ordinal).map(x => copperName(x.fields.name));
  if (e.kind !== "via") return all;
  const ends = [].concat(e.fields.layers || []).map(copperName).map(l => all.indexOf(l)).filter(i => i >= 0);
  if (ends.length < 2) return all;
  return all.slice(Math.min(...ends), Math.max(...ends) + 1);
}
function landSize(t, layer) {
  const row = t.stackMode === "full" ? t.padStack?.[layer] : t.stackMode === "tmb" ? t.padStack?.[layer === "Top" ? "Top" : layer === "Bottom" ? "Bottom" : "Mid"] : null;
  return t.kind === "via" ? (row?.diameter ?? t.diameter ?? 0) : Math.min(row?.w ?? t.w ?? 0, row?.h ?? t.h ?? 0);
}
const unusedHeld = (v, t, e, ctx) => {
  const span = spanLayers(e, ctx);
  if (!yes(v)) return span.every(l => landSize(t, l) > 0);
  return span.length <= 2 && yes(e.fields.keep_end_layers) || t.stackMode === "full" && span.some(l => landSize(t, l) === 0);
};
const keepEndsHeld = (v, t, e, ctx) => {
  if (!yes(e.fields.remove_unused_layers)) return true;
  const span = spanLayers(e, ctx);
  return !yes(v) || span.length >= 2 && landSize(t, span[0]) > 0 && landSize(t, span.at(-1)) > 0;
};
const zoneLayersHeld = (v, t, e, ctx) => {
  const span = new Set(spanLayers(e, ctx)), layers = [].concat(v).map(copperName).filter(l => l && span.has(l));
  return layers.length > 0 && layers.every(l => landSize(t, l) > 0);
};
const noCopper = e => !padCopper(e) && "A pad without copper joins no zone.";
const PAD = {
  locate:padTarget,
  fields:{
    number:{held:(v, t, e) => (t.number ?? "") === (e.fields.type === "np_thru_hole" ? "" : v), outside:e => e.fields.type === "np_thru_hole" && e.fields.number === "" && NP_NUMBER},
    type:{held:(v, t, e) => !padCopper(e) && v === "smd" ? !t.number : v === "smd" ? t.layer !== "Multi" : v === "thru_hole" ? t.layer === "Multi" && t.plated !== false : v === "np_thru_hole" ? t.plated === false : false, reason:/connector pads import as surface pads/i},
    shape:{held:(v, t, e) => {
      const [w, h] = sizeOf(e);
      if (v === "circle") return t.shape === "round";
      if (v === "rect") return t.shape === "rect";
      if (v === "oval") return t.shape === "oval" || !padCopper(e) && drilledPad(e) && t.slotLength > 0;  // both are a capsule: a rectangle with its short sides rounded
      if (chamfered(e)) return chamferHeld(t, e);
      if (v === "roundrect") return t.shape === "roundrect" || +N(e.fields.roundrect_rratio ?? 0.25) === 0 && t.shape === "rect";
      if (v === "trapezoid") return trapezoidHeld(t, e);
      if (v === "custom") return t.shape === "custom";
      return false;
    }, reason:/capsule/i},
    at:{held:(v, t, e) => same([t.x, t.y], drilledPad(e) ? xy(v) : landAt(e)) && angle(t.angle ?? 0, padAngle(e))},
    size:{held:(v, t, e) => {
      const [w, h] = v.map(Number), s = e.fields.shape;
      if (s === "trapezoid") return trapezoidHeld(t, e);
      if (s === "custom") return t.shape === "custom";
      if (chamfered(e)) return chamferHeld(t, e);
      const drill = t.drill || 0;
      // A hole without copper has no land: its size is the mask opening.
      if (!padCopper(e) && drilledPad(e)) return near(t.w + 2 * (t.maskExpansion || 0), w) && near(t.h + 2 * (t.maskExpansion || 0), h);
      return near(t.w, Math.max(w, drill > Math.min(w, h) ? drill : 0)) && near(t.h, Math.max(h, drill > Math.min(w, h) ? drill : 0));
    }},
    drill:{held:(v, t) => {
      const a = [].concat(v), oval = a[0] === "oval", dx = +(oval ? a[1] : a[0]), dy = oval && a[2] !== undefined ? +a[2] : dx;
      return near(t.drill, Math.min(dx, dy)) && (Math.max(dx, dy) > Math.min(dx, dy) ? near(t.slotLength, Math.max(dx, dy)) && !!t.slotAngle === dy > dx : !t.slotLength);
    }},
    "drill.offset":{held:(v, t, e) => {
      const lands = t.padStack ? Object.values(t.padStack) : [t];
      return lands.every(land => same([land.x ?? t.x, land.y ?? t.y], landAt(e)));
    }},
    layers:{held:padLayersHeld},
    // A library footprint has no copper layers of its own: its pad keeps the setting for the board it is placed on.
    remove_unused_layers:{held:(v, t, e, ctx) => e.library ? !!t.removeUnusedLayers === yes(v) : unusedHeld(v, t, e, ctx)},
    keep_end_layers:{held:(v, t, e, ctx) => e.library ? !!t.keepEndLayers === (yes(v) && yes(e.fields.remove_unused_layers)) : keepEndsHeld(v, t, e, ctx)},
    zone_layer_connections:{held:(v, t, e, ctx) => e.library ? JSON.stringify(t.zoneLayerConnections) === JSON.stringify([].concat(v)) : zoneLayersHeld(v, t, e, ctx)},
    pinfunction:{outside:PIN_COPY}, pintype:{outside:PIN_COPY},
    net:{held:(v, t, e, ctx) => {
      const part = ctx.target.get(footprintOf(e)), n = boardNet(netName(ctx, e, v));
      return (part?.pinNets?.[e.fields.number] ?? "") === n || !e.fields.number && !n;
    }},
    roundrect_rratio:{held:(v, t, e) => chamfered(e) ? chamferHeld(t, e) : +v === 0 ? !t.roundrectRadiusRatio : near(t.roundrectRadiusRatio, Math.min(0.5, +v), 1e-6)},
    chamfer_ratio:{held:(v, t, e) => !chamfered(e) || chamferHeld(t, e)}, chamfer:{held:(v, t, e) => !chamfered(e) || chamferHeld(t, e)},
    rect_delta:{held:(v, t, e) => trapezoidHeld(t, e)},
    "options.anchor":{held:(v, t) => t.shape === "custom"},
    // A custom pad's clearance follows its stored outline: KiCad's "outline", and its "convexhull" when that outline is convex.
    "options.clearance":{held:(v, t) => t.shape === "custom" && (v === "outline" || v === "convexhull" && convex(t.poly)), reason:/not of its convex hull/i},
    primitives:{held:primitivesHeld},
    zone_connect:{held:(v, t, e, ctx) => e.library ? t.zoneConnect === +v : joinedBy(v, [e], ctx), outside:e => noCopper(e) || !e.library && !boardNet([].concat(e.fields.net ?? "").at(-1)) && "A pad without a net joins no zone.",
      note:e => new RegExp("zone connections without a zone of the pad's net are not kept.* pad " + e.fields.number + "[,) ]", "i")},
    clearance:{held:(v, t, e, ctx) => e.library ? near(t.clearance, N(v)) : clearanceHeld(v, [e], ctx), note:/Clearances of single pads were not imported/i},
    solder_mask_margin:{held:(v, t) => near(t.maskExpansion, N(v), 1e-6)},
    solder_paste_margin:{held:(v, t, e, ctx) => pasteHeld(t, e, ctx)},
    solder_paste_margin_ratio:{held:(v, t, e, ctx) => pasteHeld(t, e, ctx)},
    solder_paste_ratio:{held:(v, t, e, ctx) => pasteHeld(t, e, ctx)},
    die_length:{held:(v, t) => near(t.dieLength, N(v), 1e-6)},
    thermal_bridge_width:{outside:noCopper, held:(v, t) => near(t.thermalBridgeWidth, N(v), 1e-6)},
    thermal_gap:{outside:noCopper, held:(v, t) => near(t.thermalGap, N(v), 1e-6)},
    thermal_bridge_angle:{outside:noCopper, held:(v, t) => near(t.thermalBridgeAngle, N(v), 1e-6)},
    locked:CHILD_LOCK,
    uuid:{outside:ID}
  }
};
const NP_NUMBER = "A non-plated hole has no pad number; KiCad writes an empty one.";
function convex(poly) {
  if (!poly || poly.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const [a, b, c] = [poly[i], poly[(i + 1) % poly.length], poly[(i + 2) % poly.length]];
    const z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(z) < 1e-9) continue;
    if (sign && Math.sign(z) !== sign) return false;
    sign = Math.sign(z);
  }
  return true;
}

// Zones: one polygon pour (or keep-out area) per copper layer, by outline.
function zoneTargets(e, ctx) {
  const outline = ctx.entries.find(x => x.parent === e && /\/polygon$/.test(x.kind));
  const pts = pointsOf(outline?.fields.pts);
  if (!pts.length) return null;
  const items = e.library ? ctx.target.get(e.parent)?.areas || [] : ctx.doc(e.file).items, match = t => (t.points || []).length >= pts.length && pts.every(p => t.points.some(q => same(q, p)));
  const keep = e.fields["keepout.tracks"] !== undefined || Object.keys(e.fields).some(k => k.startsWith("keepout"));
  // Areas of one outline each have the layers they name.
  const twin = ctx.entries.some(x => x !== outline && x.kind === outline.kind && x.parent.parent === e.parent && JSON.stringify(x.fields.pts) === JSON.stringify(outline.fields.pts));
  const copper = zoneCopper(e, ctx), on = i => !twin || (i.layer === "Keepout" ? allCopper(e, ctx).every(l => copper.includes(l)) : copper.includes(i.layer));
  const list = items.filter(i => keep ? i.kind === "graphic" && (i.keepout || i.layer === "Keepout") : i.kind === "polygon").filter(i => !ctx.used.has(i) && match(i) && on(i));
  for (const t of list) ctx.used.add(t);
  return list.length ? list : null;
}
const every = test => (v, ts, e, ctx) => ts.every(t => test(v, t, e, ctx));
const zoneLayers = e => [].concat(e.fields.layers ?? e.fields.layer ?? []);
function zoneCopper(e, ctx) {
  const layers = [...new Set(zoneLayers(e).flatMap(l => l === "*.Cu" ? allCopper(e, ctx) : l === "F&B.Cu" ? ["Top", "Bottom"] : copperName(l) || []))];
  return e.library && layers.length === 32 ? allCopper(e, ctx) : layers;  // all that KiCad has
}
// The copper layers of the board, or of the one a library footprint is placed on.
const allCopper = (e, ctx) => e.library ? ["every copper layer"] : ctx.entries.filter(x => x.kind === "layers/layer" && x.file === e.file && /\.Cu$/.test(x.fields.name)).map(x => copperName(x.fields.name));
const RULE_AREA = "A rule area (keep-out) has no copper fill or pad connection; KiCad writes its default fill settings on it anyway.";
const ruleArea = e => Object.keys(e.fields).some(k => k.startsWith("keepout")) && RULE_AREA;
const fillOf = (ts, ctx, e) => (ctx.doc(e.file).pcbDrawing?.pours || []).filter(p => ts.some(t => t.id === p.polygon));
const ZONE = {
  locate:zoneTargets,
  fields:{
    net:{held:every((v, t, e, ctx) => (t.net || "") === boardNet(netName(ctx, e, v)))},
    net_name:{held:every((v, t) => (t.net || "") === boardNet(unescape(v)))},
    layer:{held:(v, ts, e, ctx) => sameSet(ts, e, ctx)}, layers:{held:(v, ts, e, ctx) => sameSet(ts, e, ctx)},
    name:{held:every((v, t) => (t.name ?? "") === v), reason:/rule area's name is not kept/i},
    locked:{held:every((v, t) => !!t.locked === yes(v))},
    hatch:{outside:HATCH},
    priority:{held:every((v, t) => t.pourIndex === -+v)},
    connect_pads:{outside:ruleArea, held:every((v, t, e, ctx) => v === "yes" ? t.connectStyle === "direct" : v === "no" ? t.connectStyle === "none" : v === "thru_hole_only" && t.connectStyle === "relief" &&
      ctx.entries.filter(x => /\/pad$/.test(x.kind) && x.file === e.file && x.fields.zone_connect === undefined && footprintOf(x).fields.zone_connect === undefined)
        .every(x => joinsOf(x, ctx).every(j => j.pour !== t || j.style === joinStyle(x, 3))))},
    // KiCad fills at the larger of the zone's clearance and the rules'.
    "connect_pads.clearance":{outside:ruleArea, held:every((v, t) => t.kind === "graphic" ? +N(v) === 0 : near(t.clearance, N(v)) && t.clearanceMode === "minimum")},
    min_thickness:{outside:ruleArea, held:every((v, t) => t.kind === "graphic" || near(t.neckWidth, N(v)))},
    filled_areas_thickness:{outside:ruleArea, held:(v, ts) => v === "no"},
    fill:{held:(v, ts, e, ctx) => yes(v) === fillOf(ts, ctx, e).length > 0},
    "fill.mode":{held:every((v, t) => (v === "hatch" ? "hatched" : "solid") === (t.fillMode || "solid"))},
    "fill.thermal_gap":{outside:ruleArea, held:every((v, t) => t.kind === "graphic" ? false : near(t.reliefAirGap, N(v)))},
    "fill.thermal_bridge_width":{outside:ruleArea, held:every((v, t) => t.kind === "graphic" ? false : near(t.reliefConductorWidth, N(v)))},
    // Below an area limit (mode 2): the pour's island area threshold also removes connected copper, so the
    // limit is not held there; the zone's record reports it.
    "fill.island_removal_mode":{outside:ruleArea, held:every((v, t) => +v === 0 ? t.removeDeadCopper === true : +v === 1 ? t.removeDeadCopper === false : false), reason:/island area limit is not kept/i},
    "fill.island_area_min":{held:(v, ts, e) => +(e.fields["fill.island_removal_mode"] ?? 0) !== 2, reason:/island area limit is not kept \(island_area_min /i},
    // Corner smoothing and its radius: held when there is none, else reported.
    "fill.smoothing":{held:(v, ts) => v === "none", reason:/corner smoothing/i},
    "fill.radius":{held:(v, ts, e) => (e.fields["fill.smoothing"] ?? "none") === "none", reason:/corner smoothing/i},
    "fill.hatch_smoothing_level":{held:v => +v === 0, reason:/hatch fill settings are not kept\b.*hatch_smoothing_level/i},
    "fill.hatch_smoothing_value":{held:(v, ts, e) => +(e.fields["fill.hatch_smoothing_level"] ?? 0) === 0, reason:/hatch fill settings are not kept\b.*hatch_smoothing_value/i},
    "fill.hatch_border_algorithm":{reason:/hatch fill settings are not kept\b.*hatch_border_algorithm/i},
    "fill.hatch_min_hole_area":{held:v => +v === 0, reason:/hatch fill settings are not kept\b.*hatch_min_hole_area/i},
    "fill.hatch_thickness":{held:every((v, t) => near(t.hatchWidth, N(v)))},
    "fill.hatch_gap":{held:every((v, t) => near(t.hatchPitch - t.hatchWidth, N(v)))},
    "fill.hatch_orientation":{held:every((v, t) => angle(t.hatchAngle, N(v)) || angle(t.hatchAngle, -N(v))), reason:/hatch orientation/i},
    "keepout.*":{held:(v, ts, e, ctx, name) => ts.every(t => keepoutHeld(t, name.split(".")[1], v)), reason:/keepout restrictions/i},
    "keepout.footprints":{held:every((v, t) => keepoutHeld(t, "footprints", v)), reason:/rule area's footprint restriction is not kept/i},
    "attr.teardrop.type":{held:every((v, t) => t.teardrop === true), reason:/teardrop zone imports as an ordinary pour/i},
    "placement.*":{held:(v, ts, e) => !yes(e.fields["placement.enabled"]), reason:/placement link is not kept/i},
    uuid:{outside:ID}
  }
};
function sameSet(ts, e, ctx) {
  // A keep-out on the Keepout layer blocks every copper layer of the board.
  const want = zoneCopper(e, ctx).sort(), got = [...new Set(ts.flatMap(t => t.layer === "Keepout" ? allCopper(e, ctx) : [t.layer]))].sort();
  return JSON.stringify(want) === JSON.stringify(got);
}
// The zone's outline and its cutouts, joined into one outline.
const ZONE_POLYGON = {
  locate:(e, ctx) => ctx.target.get(e.parent),
  fields:{pts:{held:every((v, t) => pointsOf(v).every(p => t.points.some(q => same(q, p))) && middlesOf(v).every(m => nearLine(t.points, m)))}}
};
const ZONE_FILL = {
  locate(e, ctx) {
    const ts = ctx.target.get(e.parent);
    if (!ts) return null;
    const pts = pointsOf(e.fields.pts), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const layer = copperName(e.fields.layer ?? zoneLayers(e.parent)[0]);
    const bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    return claim(ctx, fillOf(ts, ctx, e.parent), r => r.layer === layer && r.bounds.every((b, k) => near(b, bounds[k])));
  },
  fields:{layer:{held:(v, t) => t.layer === copperName(v)}, pts:{held:(v, t) => !!t}, island:{outside:ISLAND}}
};

// A library footprint is read like one placed at the origin: the part stands in for the component that has it.
const fileEntry = e => e.file.replace(/\.kicad_mod$/i, "");
function libraryPart(e, ctx) {
  const from = d => { const s = ctx.libSource.get(d.id)?.source; return [s, s?.footprint].some(x => x?.kind === "kicad-footprint" && x.file === e.file); };
  const own = d => [d.footprint, ...(d.footprints || [])].find(f => f?.name === fileEntry(e)), def = ctx.model.library.find(d => from(d) && own(d)) || ctx.model.library.find(own);
  if (!def) return null;
  const id = e.file + "\0" + def.id;
  ctx.defs.set(id, {...def, footprint:own(def)});
  // A rule area is a keep-out of the footprint's own, drawn as its other shapes are.
  const areas = (own(def).shapes || []).filter(s => s.keepout || s.layer === "Keepout").map(s => ({...s, kind:"graphic"}));
  return {def:id, x:0, y:0, angle:0, layer:"Top", areas, ref:def.prefix, value:def.value, parameters:def.parameters, excludeFromBOM:def.excludeFromBOM};
}
// A margin of the footprint is for the pads without one of their own.
const fpMargin = (key, test) => ({held:(v, t, e, ctx) => inherited(e, ctx, key, p => test(p, v, ctx)),
  outside:(e, ctx) => !heirs(e, ctx, key).length && "Every pad has a value of its own in place of the footprint's."});
// Footprints: the placed part, by its KiCad UUID.
const FOOTPRINT = {
  locate:(e, ctx) => e.library ? libraryPart(e, ctx) : ctx.source.get(String(e.fields.uuid || e.fields.tstamp || "").toLowerCase()) || null,
  fields:{
    // The library identity "Library:Name": the definition's source entry, kept as the footprint library import keeps it.
    name:{outside:e => e.library && String(e.fields.name).split(":").pop() !== fileEntry(e) && "KiCad names a library footprint after its file; the name inside is what it was last saved as.",
      held:(v, t, e, ctx) => { const d = ctx.defs.get(t.def), src = d && (d.source || ctx.libSource.get(d.id)?.source);
      return !!d && (src?.kind === "kicad-footprint" && src.entry === v || !String(v).includes(":") && (d.name === v || d.footprint?.name === v)); }},
    layer:{held:(v, t) => t.layer === (v === "B.Cu" ? "Bottom" : "Top")},
    at:{held:(v, t) => same([t.x, t.y], xy(v)) && angle(t.angle, -(+v[2] || 0))},
    locked:{held:(v, t) => !!t.locked === yes(v)},
    placed:{held:(v, t) => !!t.placed === yes(v), reason:/placed mark is not kept/i},
    descr:{held:(v, t, e, ctx) => { const d = ctx.defs.get(t.def); return ([d?.footprint?.description, d?.description, t.description].find(Boolean) || "") === (e.library ? String(v).trim() : v); }},
    net_tie_pad_groups:{held:(v, t, e, ctx) => {
      const d = ctx.defs.get(t.def), groups = [].concat(v).map(g => g.split(",").map(n => n.trim()));
      return d?.footprint?.netTie === true && JSON.stringify(d.footprint.netTieGroups) === JSON.stringify(groups);
    }},
    tags:{held:(v, t, e, ctx) => { const d = ctx.defs.get(t.def); return (d?.parameters?.Keywords ?? "") === String(v).trim(); }},
    // The sheet path (provenance kicadPath); its last step is the symbol the part links to.
    path:{held:(v, t, e, ctx) => { const s = String(v).split("/").filter(Boolean);
      return s.length > 0 && t.link === "kicad-" + s.at(-1) && (s.length === 1 || ctx.itemSource.get(t.id)?.kicadPath === v); }},
    sheetname:{outside:SHEET_CACHE}, sheetfile:{outside:SHEET_CACHE},
    // The footprint type: Waffle takes it from the pads; a type the pads contradict is reported.
    "attr.smd":{held:(v, t, e, ctx) => { const d = ctx.defs.get(t.def); return !!d && d.footprint.pads.every(p => p.layer !== "Multi" || p.plated === false); }, reason:/footprint type \(\w+\) is not kept/i},
    "attr.through_hole":{held:(v, t, e, ctx) => { const d = ctx.defs.get(t.def); return !!d && d.footprint.pads.some(p => p.layer === "Multi" && p.plated !== false); }, reason:/footprint type \(\w+\) is not kept/i},
    "attr.dnp":{held:(v, t) => t.dnp === true, reason:/do-not-populate mark of a library footprint is not kept/i},
    "attr.exclude_from_bom":{held:(v, t) => t.excludeFromBOM === true},
    // Held when the part is also excluded from the BOM: parts the BOM leaves out are not placed.
    "attr.exclude_from_pos_files":{held:(v, t) => t.excludeFromBOM === true, reason:/exclusion from position files is not kept/i},
    // Not in the schematic: the part's "Board only" parameter, as the KiCad footprint library import keeps it.
    "attr.board_only":{held:(v, t) => t.parameters?.["Board only"] === "yes"},
    "attr.allow_missing_courtyard":{reason:/DRC exemptions are not kept \([^)]*allow_missing_courtyard/i},
    "attr.allow_soldermask_bridges":{reason:/DRC exemptions are not kept \([^)]*allow_soldermask_bridges/i},
    zone_connect:{held:(v, t, e, ctx) => e.library ? ctx.defs.get(t.def).footprint.zoneConnect === +v : joinedBy(v, ctx.entries.filter(x => /\/pad$/.test(x.kind) && footprintOf(x) === e && x.fields.zone_connect === undefined), ctx)},
    clearance:{held:(v, t, e, ctx) => e.library ? near(ctx.defs.get(t.def).footprint.clearance, N(v)) : clearanceHeld(v, ctx.entries.filter(x => /\/pad$/.test(x.kind) && footprintOf(x) === e && x.fields.clearance === undefined), ctx), note:/Clearances of single pads were not imported/i},
    solder_mask_margin:fpMargin("solder_mask_margin", (p, v) => near(p.t.maskExpansion, N(v), 1e-6)),
    solder_paste_margin:fpMargin("solder_paste_margin", (p, v, ctx) => pasteHeld(p.t, p.e, ctx)),
    solder_paste_ratio:fpMargin("solder_paste_ratio", (p, v, ctx) => pasteHeld(p.t, p.e, ctx)),
    solder_paste_margin_ratio:fpMargin("solder_paste_margin_ratio", (p, v, ctx) => pasteHeld(p.t, p.e, ctx)),
    version:{outside:FORMAT}, generator:{outside:FORMAT}, generator_version:{outside:FORMAT}, embedded_fonts:{outside:FORMAT},
    tedit:{outside:"When the footprint was last edited."}, uuid, tstamp:uuid
  }
};
// A footprint (or board) margin is held when every copper pad that inherits it carries it.
function inherited(owner, ctx, key, test, board) {
  const pads = heirs(owner, ctx, key, board).map(x => ({e:x, t:ctx.target.get(x)}));
  return pads.length > 0 && pads.every(p => p.t && test(p));
}
function heirs(owner, ctx, key, board) {
  const film = /mask/.test(key) ? "Mask" : "Paste";
  return ctx.entries.filter(x => /\/pad$/.test(x.kind) && x.file === owner.file && (board ? true : footprintOf(x) === owner))
    .filter(x => { const l = [].concat(x.fields.layers || []); return l.some(n => /\.Cu$/.test(n)) && l.some(n => n.endsWith("." + film)); })
    .filter(x => (board ? !footprintOf(x).fields[board] : true) && x.fields[key] === undefined);
}

function rule(ctx, type, test) { return (ctx.model.rules?.list || []).some(r => r.type === type && test(r)); }
const scopeAll = r => r.scope?.source === "object";

// 3D models: the n-th named one of a footprint is the n-th of its definition, with the same file name.
const MODEL = {
  locate(e, ctx) {
    const fp = ctx.defs.get(ctx.target.get(footprintOf(e))?.def)?.footprint, siblings = ctx.entries.filter(x => x.parent === e.parent && x.kind === e.kind && x.fields.path);
    const more = (fp?.model3d?.more || []).map(({modelId, ...pose}) => ({...fp.bodyModels?.find(m => m.id === modelId), ...pose}));
    const model = [fp?.model3d, ...more][siblings.indexOf(e)], base = p => String(p).split(/[\\/]/).pop().replace(/\.wrl$/i, ".step");
    return model && base(model.file) === base(e.fields.path) ? model : null;
  },
  fields:{
    // A path without a variable starts at the project folder.
    path:{held:(v, t) => { const p = variable(v); return [p, "${KIPRJMOD}/" + p, ...(/^[^/]+\.3dshapes\//i.test(p) ? ["${KISYS3DMOD}/" + p] : [])].includes(t.link || t.file); }, reason:/VRML reference points to a STEP file|Only the file name is kept|stored inside the KiCad file/i},
    "offset.xyz":{held:(v, t) => xyz(t.offset, v)}, "at.xyz":{held:(v, t) => xyz(t.offset, v.map(n => n * 25.4))},  // KiCad 5 wrote inches
    "rotate.xyz":{held:(v, t) => t.rotation.every((r, k) => angle(r, -v[k]))},
    "scale.xyz":{held:(v, t) => xyz(t.scale || [1, 1, 1], v), reason:/mirrors the model with its negative scale/i},
    hide:{held:(v, t) => !!t.hidden === yes(v)}, opacity:{held:v => +v === 1, reason:/opacity of the model is not kept/i}
  }
};
// KiCad's other ways to write a path variable: $(NAME) and :NAME:. A path of its own can start with "./".
const variable = path => path.replace(/^\$\((\w+)\)/, "${$1}").replace(/^:(\w+):\/?/, "${$1}/").replace(/^(\.\/)+/, "").replace(/(?!^)\/{2,}/g, "/");
const xyz = (p, v) => p?.length === 3 && p.every((n, k) => near(n, v[k]));

const KINDS = {
  kicad_pcb:{locate:(e, ctx) => ctx.doc(e.file), fields:{version:{outside:FORMAT}, generator:{outside:FORMAT}, generator_version:{outside:FORMAT}, host:{outside:FORMAT}}},
  general:{locate:(e, ctx) => ctx.doc(e.file), fields:{thickness:num(t => t.thickness), legacy_teardrops:{outside:LEGACY_TD}}},
  paper:{locate:() => null}, title_block:{locate:() => null},
  layers:{locate:(e, ctx) => ctx.doc(e.file)},
  "layers/layer":{
    locate:(e, ctx) => ctx.doc(e.file),
    fields:{
      ordinal:{outside:"KiCad's fixed number for this layer name; the name identifies the layer."},
      name:{held:(v, d) => !!copperName(v) && !!d.stackup?.layers.some(l => l.key === copperName(v)), reason:/native layer/i},
      // A board of two signal layers needs no stored layer stack.
      type:{held:(v, d, e, ctx) => { const k = copperName(e.fields.name), l = d.stackup?.layers.find(x => x.key === k); return l ? v === "signal" ? l.type === "Signal" : v === "power" && l.type === "Plane" :
        !d.stackup && v === "signal" && ctx.entries.filter(x => x.kind === "layers/layer" && x.file === e.file && copperName(x.fields.name)).length === 2; }, reason:/mixed layer imports as a signal layer/i,
        outside:e => !copperName(e.fields.name) && e.fields.type === "user" && "A technical layer's type is always user; the layer name sets its role."},
      user_name:{reason:/custom layer names/i}
    }
  },
  setup:{
    locate:(e, ctx) => ctx.doc(e.file),
    fields:{
      pad_to_mask_clearance:{held:(v, d, e, ctx) => rule(ctx, "solderMask", r => scopeAll(r) && near(r.expansion, N(v), 1e-6))},
      pad_to_paste_clearance:{held:(v, d, e, ctx) => rule(ctx, "pasteMask", r => scopeAll(r) && near(r.expansion, N(v), 1e-6))},
      pad_to_paste_clearance_ratio:{held:(v, d, e, ctx) => inherited(e, ctx, "solder_paste_margin_ratio", p => pasteHeld(p.t, p.e, ctx), "solder_paste_ratio")}
    }
  },
  "setup/stackup":{
    locate:(e, ctx) => ctx.doc(e.file).stackup || null,
    fields:{copper_finish:{held:(v, s) => { const own = s.layers.filter(l => l.type === "Surface Finish"); return v === "None" ? !own.length : own.length === 2 && own.every(l => l.material === v); }}}
  },
  "setup/pcbplotparams":{locate:() => null},
  "setup/stackup/layer":{
    locate(e, ctx) {
      const s = ctx.doc(e.file).stackup, f = e.fields, type = String(f.type || "").toLowerCase();
      if (!s) return null;
      const side = /^B\./.test(f.name) ? "Bottom" : "Top";
      if (type === "copper") return s.layers.find(l => l.key === copperName(f.name)) || null;
      if (/silk/.test(type)) return s.layers.find(l => l.type === "Overlay" && l.name.startsWith(side)) || null;
      if (/solder mask/.test(type)) return s.layers.find(l => l.type === "Solder Mask" && l.name.startsWith(side)) || null;
      return s.layers.find(l => l.type === "Dielectric" && l.name === f.name) || null;
    },
    fields:{
      name:{held:(v, l) => !!l}, type:{held:(v, l) => !!l},
      thickness:num(l => l.thickness), material:eq(l => l.material),
      epsilon_r:num(l => l.dk), loss_tangent:num(l => l.df), color:{held:(v, l) => l.type === "Dielectric" ? l.color === v : !!l.color && l.color === ({overlaywhite:"#f0f0f0", "solder maskgreen":"#1f7a3d", "solder maskblack":"#26292e"}[(l.type + v).toLowerCase()] || v.slice(0, 7).toLowerCase())}
    }
  },
  net:{
    locate(e, ctx) {
      const name = boardNet(unescape(e.fields.name ?? "")), d = ctx.doc(e.file);
      if (!name) return null;
      return d.items.some(i => i.net === name || Object.values(i.pinNets || {}).includes(name)) ? {name} : null;
    },
    outside:e => !e.fields.name && "KiCad's mandatory empty net 0 stands for no net.",
    fields:{number:{outside:"KiCad's per-file net code; objects in the file refer to the net by it, and the name carries the meaning."}, name:{held:(v, t) => !!t}}
  },
  footprint:FOOTPRINT,
  "footprint/property":FIELD_TEXT, "footprint/fp_text":FIELD_TEXT,
  "footprint/pad":PAD, "footprint/model":MODEL,
  segment:{
    locate:(e, ctx) => ctx.source.get(String(e.fields.uuid || e.fields.tstamp || "").toLowerCase()) || null,
    fields:{
      start:{held:(v, t) => same(t.points[0], xy(v))}, end:{held:(v, t) => same(t.points.at(-1), xy(v))},
      width:num(t => t.width), layer:{held:(v, t) => t.layer === copperName(v)},
      net:{held:(v, t, e, ctx) => (t.net || "") === boardNet(netName(ctx, e, v))}, locked, uuid, tstamp:uuid
    }
  },
  via:{
    locate:(e, ctx) => ctx.source.get(String(e.fields.uuid || e.fields.tstamp || "").toLowerCase()) || null,
    fields:{
      at:{held:(v, t) => same([t.x, t.y], xy(v))}, size:num(t => t.diameter), drill:num(t => t.drill),
      layers:{held:(v, t, e) => {
        const [a, b] = v.map(copperName), through = (a === "Top" && b === "Bottom") || (a === "Bottom" && b === "Top");
        return through ? !t.fromLayer : t.fromLayer === a && t.toLayer === b;
      }},
      type:{held:(v, t) => v === "micro" ? t.microvia === true : v === "through" || !!t.fromLayer},
      net:{held:(v, t, e, ctx) => (t.net || "") === boardNet(netName(ctx, e, v))}, locked, uuid, tstamp:uuid,
      free:{held:(v, t) => !!t.free === yes(v), reason:/free-via mark is not kept/i},
      remove_unused_layers:{held:unusedHeld},
      keep_end_layers:{held:keepEndsHeld},
      zone_layer_connections:{held:zoneLayersHeld},
      "teardrops.*":{reason:/teardrop settings are not kept/i}
    }
  },
  zone:ZONE, "footprint/zone":{...ZONE, fields:{...ZONE.fields}},
  "zone/polygon":ZONE_POLYGON, "footprint/zone/polygon":ZONE_POLYGON,
  "zone/filled_polygon":ZONE_FILL, "footprint/zone/filled_polygon":ZONE_FILL,
  gr_text:{
    locate(e, ctx) {
      const p = xy(e.fields.at);
      return claim(ctx, ctx.doc(e.file).items.filter(i => i.kind === "label"), t => t.text === e.fields.text && same([t.x, t.y], p));
    },
    fields:{...TEXT, text:{held:(v, t) => !!t}, at:{held:(v, t) => same([t.x, t.y], xy(v)) && angle(t.angle || 0, -(+v[2] || 0))},
      "effects.font.size":{held:(v, t) => near(t.size, +v[0]) && (+v[1] === +v[0] || near(t.fontWidth, +v[1]))},
      "layer.knockout":flagHeld(t => t.knockout || t.inverted), locked, uuid}
  }
};
for (const g of ["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "gr_bbox"]) KINDS[g] = GRAPHIC;
for (const g of ["fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly", "fp_curve"]) KINDS["footprint/" + g] = FP_GRAPHIC;
withModules(KINDS);
KINDS.arc = {...KINDS.segment, fields:{...KINDS.segment.fields,
  mid:{held:(v, t, e) => { const g = circle(xy(e.fields.start), xy(v), xy(e.fields.end)); return !!t.arc && same(t.arc.c, g.c) && near(t.arc.r, g.r); }}}};

// .kicad_pro: net classes become rules and tags; the rest is reported or outside.
const UI = "Editor state: remembered folders, view presets and library-browser favourites.";
const PROJECT = {
  kicad_pro:{locate:() => ({}), fields:{sheets:{outside:"The project's list of schematic sheets, a cache KiCad rebuilds from the sheet files."},
    boards:{outside:"KiCad's list of board files in the project; the selection of files carries it."}}},
  "kicad_pro/meta":{outside:FORMAT}, "kicad_pro/board/design_settings/meta":{outside:FORMAT}, "kicad_pro/net_settings/meta":{outside:FORMAT},
  "kicad_pro/pcbnew/last_paths":{outside:UI}, "kicad_pro/libraries":{outside:UI},
  "kicad_pro/board":{locate:() => ({}), fields:{layer_presets:{outside:UI}, viewports:{outside:UI}}},
  "kicad_pro/board/design_settings":{locate:() => ({})},
  "kicad_pro/text_variables":{locate:() => ({}), fields:{"*":{held:(v, t, e, ctx) => ctx.pcb.some(d => d.items.some(i => i.text?.includes(v)))}}},
  "kicad_pro/net_settings":{locate:() => ({}), fields:{
    netclass_assignments:{held:v => v == null || typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length},
    netclass_patterns:{held:v => Array.isArray(v) && !v.length}
  }},
  "kicad_pro/net_settings/classes":{
    locate:(e, ctx) => ({members:classMembers(e.fields.name, ctx), name:e.fields.name}),
    fields:{
      name:{held:(v, c, e, ctx) => v === "Default" ? rule(ctx, "clearance", r => scopeAll(r)) : (ctx.model.signals?.tags || []).some(t => t.name === v)},
      clearance:{held:(v, c, e, ctx) => classRule(ctx, c, "clearance", r => near(r.gap, v))},
      // KiCad's class track width is the width new tracks get, not a limit: only a preferred width holds it.
      track_width:{held:(v, c, e, ctx) => classRule(ctx, c, "width", r => near(r.preferred, v))},
      via_diameter:{held:(v, c, e, ctx) => classRule(ctx, c, "viaStyle", r => near(r.diameterPreferred, v))},
      via_drill:{held:(v, c, e, ctx) => classRule(ctx, c, "viaStyle", r => near(r.holePreferred, v))},
      diff_pair_width:{held:(v, c, e, ctx) => classRule(ctx, c, "diffPairsRouting", r => near(r.widthPreferred, v))},
      diff_pair_gap:{held:(v, c, e, ctx) => classRule(ctx, c, "diffPairsRouting", r => near(r.gapPreferred, v))}
    }
  },
  "kicad_pro/net_settings/netclass_assignments":{locate:() => ({}), fields:{"*":{held:(v, t, e, ctx, name) => (ctx.model.signals?.nets?.[name]?.tags || []).includes(v)}}},
  "kicad_pro/net_settings/netclass_patterns":{locate:() => null, fields:{"*":{reason:/expression is applied/i}}},
  "kicad_pro/board/design_settings/rules":{locate:() => ({}), fields:{
    min_track_width:{held:(v, t, e, ctx) => rule(ctx, "width", r => scopeAll(r) && near(r.min, v))},
    min_hole_clearance:{held:(v, t, e, ctx) => rule(ctx, "clearance", r => scopeAll(r) && near(r.objects?.["poly-hole"], v))},
    min_via_diameter:{held:(v, t, e, ctx) => rule(ctx, "viaStyle", r => scopeAll(r) && near(r.diameterMin, v))},
    min_clearance:{held:(v, t, e, ctx) => rule(ctx, "clearance", r => scopeAll(r) && r.gap >= v)},
    min_copper_edge_clearance:{held:(v, t, e, ctx) => boardLimit(ctx, "boardOutlineClearance", "gap", v) && ctx.pcb.every(d => d.items.filter(i => i.kind === "polygon").every(i => near(i.boardClearance, v)))},
    min_through_hole_diameter:{held:(v, t, e, ctx) => boardLimit(ctx, "holeSize", "min", v)},
    min_hole_to_hole:{held:(v, t, e, ctx) => boardLimit(ctx, "holeToHole", "gap", v)},
    min_via_annular_width:{held:(v, t, e, ctx) => boardLimit(ctx, "annularRing", "min", v)},
    // KiCad reports silkscreen that crosses silkscreen at a clearance of 0 too.
    min_silk_clearance:{held:(v, t, e, ctx) => rule(ctx, "silkToSilk", r => scopeAll(r) && near(r.gap, Math.max(v, .001)))}
  }}
};
// A limit of 0 is no limit: no rule.
const boardLimit = (ctx, type, field, v) => v ? rule(ctx, type, r => scopeAll(r) && near(r[field], v)) : !rule(ctx, type, r => scopeAll(r));
function classMembers(name, ctx) {
  const nets = ctx.model.signals?.nets || {};
  return Object.keys(nets).filter(n => (nets[n].tags || []).includes(name));
}
function classRule(ctx, c, type, test) {
  if (c.name === "Default") return rule(ctx, type, r => scopeAll(r) && test(r));
  const inClass = r => r.scope?.source === "object in class " + JSON.stringify(c.name);
  return rule(ctx, type, r => inClass(r) && test(r)) || c.members.length > 0 &&
    c.members.every(n => rule(ctx, type, r => r.scope?.source === "object where net.name = " + JSON.stringify(n) && test(r)));
}

// ------------------------------------------------------------------ accounting

function specOf(kind) { return KINDS[kind] || PROJECT[kind] || {}; }
function fieldSpec(spec, name) {
  const f = spec.fields || {};
  if (Object.hasOwn(f, name)) return f[name];
  const wild = Object.keys(f).filter(k => k.endsWith("*") && name.startsWith(k.slice(0, -1))).sort((a, b) => b.length - a.length)[0];
  if (wild) return f[wild];
  if (name === "uuid" || name === "tstamp") return {outside:ID};
  return {};
}
const reasonOf = (v, e, ctx) => typeof v === "function" ? v(e, ctx) : v;

function account(entries, imported) {
  const ctx = context(entries, imported);
  ctx.target = new Map();
  const status = new Map(), rows = new Map();
  const row = id => rows.get(id) || rows.set(id, {id, source:0, held:0, reported:0, outside:0, lost:0, unmapped:0, unplaced:0, detail:[]}).get(id);
  const refsAt = (e, a) => a ? ctx.refs.get(e.file + "\0" + a) || [] : [];
  const droppedAbove = e => [...e.ancestors, e.address].some(a => refsAt(e, a).some(r => r.status === "dropped"));
  // Objects, parents before their children.
  for (const e of entries) {
    const spec = specOf(e.kind), r = row(e.kind);
    r.source++;
    const outside = reasonOf(spec.outside, e) || (e.parent && status.get(e.parent) === "outside" ? "Part of an object outside the design." : null);
    let s;
    if (outside) s = "outside";
    else {
      const parentLost = e.parent && !ctx.target.get(e.parent) && status.get(e.parent) !== "held" && e.parent.kind !== "kicad_pro";
      const t = !parentLost && spec.locate ? spec.locate(e, ctx) : null;
      if (t) { ctx.target.set(e, t); s = "held"; }
      else if (droppedAbove(e) || refsAt(e, e.address).some(x => x.status !== "kept") ||
        spec.reason && e.parent && refsAt(e, e.parent.address).some(x => x.status === "approximated" && matches(reasonOf(spec.reason, e), x.reason))) s = "reported";
      else s = "lost";
    }
    status.set(e, s);
    r[s]++;
    if (s === "lost" && r.detail.length < 6) r.detail.push(e.id + ": not found in the imported model and not in the Import Report");
  }
  // Source layer -> model layer, for the one-to-one test of every layer field.
  for (const e of entries) {
    const t = ctx.target.get(e);
    if (!t || e.fields.layer === undefined || Array.isArray(t)) continue;
    const w = layerOf(e, t), key = e.fields.layer;
    if (w == null || copperName(key)) continue;
    (ctx.layers.get(key) || ctx.layers.set(key, new Set()).get(key)).add(w);
  }
  for (const e of entries) {
    const spec = specOf(e.kind), s = status.get(e), t = ctx.target.get(e);
    const own = refsAt(e, e.address);
    for (const [name, value] of Object.entries(e.fields)) {
      const f = fieldSpec(spec, name), r = row(e.kind + "." + name);
      r.source++;
      let how;
      const outside = s === "outside" ? "object" : reasonOf(f.outside, e, ctx);
      if (outside) how = "outside";
      else if (t && f.held && safe(() => f.held(value, t, e, ctx, name))) how = "held";
      else if (s === "reported" || droppedAbove(e) ||
        refsAt(e, e.addr[name]).some(x => x.status !== "kept") ||
        own.some(x => x.status === "approximated" && (matches(f.reason, x.reason) || named(name, x.reason))) ||
        (f.note && (ctx.notes.get(e.file) || []).some(n => !!reasonOf(f.note, e)?.test(n)))) how = "reported";
      else if (s === "lost") how = "unplaced";  // its object is the failure; the object row counts it once
      else if (!Object.keys(f).length) how = "unmapped";  // no check, no reason, no note: nothing has looked at it
      else how = "lost";
      r[how]++;
      if ((how === "lost" || how === "unmapped") && r.detail.length < 6) r.detail.push(e.id + " = " + show(value) +
        (how === "unmapped" ? " (unmapped: the census has no check for this field)" : t && f.held ? " (the model differs)" : t ? "" : " (object not imported)"));
    }
  }
  return [...rows.values()].map(r => ({id:r.id, pass:r.lost + r.unmapped === 0, gating:true,
    metric:{source:r.source, held:r.held, reported:r.reported, outside:r.outside, lost:r.lost, unmapped:r.unmapped, unplaced:r.unplaced}, detail:r.detail}));
}
const matches = (re, reason) => !!re && !!reason && re.test(reason);
const named = (name, reason) => !!reason && name.split(".").pop().length > 3 && new RegExp("\\b" + name.split(".").pop().replace(/[^\w]/g, "\\$&") + "\\b").test(reason);
function safe(fn) { try { return !!fn(); } catch { return false; } }
const show = v => { const s = JSON.stringify(v); return s.length > 60 ? s.slice(0, 57) + "..." : s; };

module.exports = {FIXTURES, census, account};
