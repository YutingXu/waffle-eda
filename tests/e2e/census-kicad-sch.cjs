"use strict";
// Census of KiCad schematics (.kicad_sch): see tests/e2e/census.cjs.
//
// census() reads .kicad_sch S-expressions with kicad-oracle.cjs's independent parser (zero app code).
// account() checks every source object and field against the imported Waffle schematic model,
// the Import Report (via census-report.cjs), or declared OUTSIDE reasons.

const {parse, plain, unescape} = require("./kicad-oracle.cjs");
const {references} = require("./census-report.cjs");
const {placeWorld:world, kicadPlace} = require("./sch-shared.cjs");

const FIXTURES = [
  {id:"kicad-sch-multi", files:["tests/fixtures/import/root.kicad_sch", "tests/fixtures/import/child.kicad_sch"]},
  {id:"kicad-sch-legacy6", files:["tests/fixtures/import/legacy6.kicad_sch"]},
  {id:"kicad-sch-review-multi", files:[
    "tests/fixtures/import/review/kicad-multi/root.kicad_sch",
    "tests/fixtures/import/review/kicad-multi/child.kicad_sch",
  ]},
  {id:"kicad-sch-census", files:["tests/fixtures/census/kicad/census.kicad_sch"]},
  {id:"kicad-lib-symbols", files:["tests/fixtures/kicad/Lab_Amp.kicad_sym", "tests/fixtures/kicad/Lab_Logic.kicad_symdir/BUF_Test.kicad_sym", "tests/fixtures/kicad/Lab_Logic.kicad_symdir/BUF_Test_Alt.kicad_sym"]},
  {id:"kicad-lib-symbols-census", files:["tests/fixtures/census/kicad/Census_Lib.kicad_sym", ...["QFN-8_Custom", "NetTie_2"].map(n => "tests/fixtures/census/kicad/Census_Lib.pretty/" + n + ".kicad_mod")]},
];

// ------------------------------------------------------------------ census

const isL = Array.isArray;
const textOf = bytes => new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");

const POSITIONAL = {
  "lib_symbols/symbol":["lib_id"],
  "lib_symbols/symbol/symbol":["unit_style"],
  "lib_symbols/symbol/symbol/pin":["electrical", "shape"],
  "lib_symbols/symbol/property":["name", "value"],
  "lib_symbols/symbol/symbol/text":["text"], "lib_symbols/symbol/symbol/text_box":["text"],
  "symbol/property":["name", "value"],
  "symbol/pin":["number"],
  label:["text"], "label/property":["name", "value"],
  global_label:["text"], "global_label/property":["name", "value"],
  hierarchical_label:["text"], "hierarchical_label/property":["name", "value"],
  text:["text"],
  text_box:["text"],
  "sheet/property":["name", "value"],
  "sheet/pin":["name", "io"],
  paper:["size", "width", "height"],
  "symbol_instances/path":["path"],
  "sheet_instances/path":["path"],
};

const OBJECTS = {
  lib_symbols:new Set(["symbol"]),
  "lib_symbols/symbol":new Set(["symbol", "property"]),
  "lib_symbols/symbol/symbol":new Set(["pin", "polyline", "rectangle", "circle", "arc", "bezier", "text", "text_box"]),
  symbol:new Set(["property", "pin"]),
  sheet:new Set(["property", "pin"]),
  label:new Set(["property"]), global_label:new Set(["property"]), hierarchical_label:new Set(["property"]),
  symbol_instances:new Set(["path"]),
  sheet_instances:new Set(["path"]),
};

const HEADER = new Set(["version", "generator", "generator_version", "uuid", "embedded_fonts"]);
const LEAF = new Set(["pts", "data", "instances"]);
const raw = n => (isL(n) ? n.map(raw) : n);

function address(prefix, node, i) {
  const head = typeof node[0] === "string" ? node[0].slice(0, 48) : "record";
  const id = (node.find(c => isL(c) && (c[0] === "uuid" || c[0] === "tstamp")) || [])[1];
  const label = typeof id === "string" ? id : ["symbol", "property"].includes(head) && typeof node[1] === "string" ? node[1] : "";
  return (prefix ? prefix + "/" : "") + head + (label ? " " + String(label).slice(0, 72) : "") + " #" + i;
}

function flatten(fields, addr, name, node, at) {
  const atoms = node.slice(1).filter(c => !isL(c)), lists = node.slice(1).filter(isL);
  const put = (key, value) => { let k = key, n = 2; while (Object.hasOwn(fields, k)) k = key + "#" + n++; fields[k] = value; if (at) addr[k] = at; };
  if (LEAF.has(name.split(".").pop())) return put(name, raw(node.slice(1)));
  if (!lists.length) put(name, atoms.length === 0 ? true : atoms.length === 1 ? atoms[0] : atoms);
  else if (atoms.length) put(name, atoms.length === 1 ? atoms[0] : atoms);
  for (const l of lists) flatten(fields, addr, name + "." + l[0], l, at);
}

// The symbols of a .kicad_sym are those of a sheet's lib_symbols, with library set.
function sheetEntries(file, root) {
  const out = [], library = root[0] === "kicad_symbol_lib";
  const head = {kind:root[0], id:file + ":header", fields:{}};
  Object.defineProperties(head, {file:{value:file}, address:{value:null}, ancestors:{value:[]}, addr:{value:{}}, node:{value:root}});
  out.push(head);

  function walk(node, kind, i, prefix, parent) {
    const addr = {}, fields = {}, pos = POSITIONAL[kind] || [];
    const atoms = node.slice(1).filter(c => !isL(c));
    const own = prefix === null ? null : address(prefix, node, i);
    // A library symbol's text or field for the symbol editor alone: (text private "note" ...).
    if (kind.startsWith("lib_symbols/") && atoms[0] === "private" && atoms.length > pos.length) { fields.private = true; atoms.shift(); }
    atoms.forEach((a, k) => {
      if (k < pos.length) fields[pos[k]] = a;
      else fields[/^[a-z_]+$/.test(a) ? a : "atom" + k] = /^[a-z_]+$/.test(a) ? true : a;
    });
    const e = {kind, id:"", fields};
    const childPrefix = kind === "lib_symbols" || kind === "symbol_instances" || kind === "sheet_instances" ? kind : own;
    Object.defineProperties(e, {
      file:{value:file}, address:{value:own}, addr:{value:addr}, node:{value:node}, parent:{value:parent}, library:{value:library},
      ancestors:{value:parent ? [...parent.ancestors, parent.address].filter(Boolean) : []},
    });
    out.push(e);
    const subs = OBJECTS[kind];
    node.forEach((c, k) => {
      if (k === 0 || !isL(c)) return;
      if (subs && subs.has(c[0])) walk(c, kind + "/" + c[0], k, childPrefix, e);
      else flatten(fields, addr, String(c[0]), c, address(childPrefix, c, k));
    });
    e.id = entryId(file, e, i);
    return e;
  }

  root.forEach((c, i) => {
    if (i === 0 || !isL(c)) return;
    if (HEADER.has(c[0])) { head.fields[c[0]] = c[1]; head.addr[c[0]] = address("", c, i); return; }
    walk(c, (library ? "lib_symbols/" : "") + c[0], i, "", null);
  });
  return out;
}

function entryId(file, e, i) {
  const f = e.fields, uuid = f.uuid || f.tstamp;
  if (e.kind === "lib_symbols/symbol") return file + ":" + (f.lib_id || "#" + i);
  if (e.kind === "lib_symbols/symbol/symbol") return (e.parent?.id || file) + "/" + (f.unit_style || "#" + i);
  if (e.kind === "lib_symbols/symbol/symbol/pin") return (e.parent?.id || file) + "/pin " + (f.number ?? "#" + i);
  if (e.kind === "symbol") {
    const ref = e.node.find(c => isL(c) && c[0] === "property" && c[1] === "Reference");
    return file + ":" + (ref ? ref[2] : uuid || "#" + i);
  }
  const owner = e.parent && e.parent.id ? e.parent.id + "/" : file + ":";
  if (e.kind.endsWith("/property")) return owner + f.name;
  if (e.kind.endsWith("/pin")) return owner + "pin " + (f.number ?? f.name ?? "#" + i);
  return owner + (uuid || e.kind.split("/").pop() + " #" + i);
}

function census(files) {
  const out = [];
  for (const f of files) {
    const type = /\.(kicad_sch|kicad_sym)$/i.exec(f.name)?.[1].toLowerCase();
    if (!type) continue;
    const root = parse(textOf(f.bytes));
    if (root[0] !== {kicad_sch:"kicad_sch", kicad_sym:"kicad_symbol_lib"}[type]) throw Error(f.name + " is not a KiCad schematic or symbol library");
    out.push(...sheetEntries(f.name, root));
  }
  return out;
}

// ------------------------------------------------------------------ model & helpers

const near = (a, b, tol = 2e-3) => Number.isFinite(+a) && Number.isFinite(+b) && Math.abs(+a - +b) <= tol;
const same = (p, q, tol = 2e-3) => !!p && !!q && near(p[0], q[0], tol) && near(p[1], q[1], tol);
const xy = v => (Array.isArray(v) ? [+v[0], +v[1]] : null);
const ptsOf = pts => (pts || []).filter(p => isL(p) && p[0] === "xy").map(p => [+p[1], +p[2]]);
const yes = v => v === true || v === "yes";
const n360 = a => ((a % 360) + 360) % 360;
const sameAngle = (a, b, tol = 1e-2) => { const d = Math.abs(n360(a) - n360(b)); return d < tol || 360 - d < tol; };

const ELECTRICAL = {
  input:0, bidirectional:1, output:2, open_collector:3, passive:4, tri_state:5, open_emitter:6,
  power_in:7, power_out:7, unspecified:4, free:4, no_connect:4,
};
const LABEL_IO = {input:"input", output:"output", bidirectional:"bidirectional", tri_state:"bidirectional", passive:"unspecified"};

// A placed symbol's frame: where KiCad puts a library point (Y up) relative to the symbol's origin,
// for the two library axes. The model holds the same frame when its part.angle and part.mirror send
// the imported (Y-down) library axes to the same places; "mirror x" at 0° is the same frame as
// "mirror y" at 180°, so the comparison is between frames, not between their spellings.
function sameFrame(it, at, mirror) {
  const angle = +(at?.[2] ?? 0) || 0, m = mirror === "x" || mirror === "y" ? mirror : null;
  return [[1, 0], [0, 1]].every(([px, py]) => {
    const want = kicadPlace(px, py, angle, m), got = world([px, -py], {x:0, y:0, angle:it.angle, mirror:it.mirror});
    return near(want[0], got[0], 1e-6) && near(want[1], got[1], 1e-6);
  });
}

// The library pins of a placed symbol's unit and body style: [{number, at:[x, y]}] (Y up).
function placedLibPins(lib, unit, convert) {
  const out = [];
  if (!lib) return out;
  for (const sub of lib.node.filter(c => isL(c) && c[0] === "symbol")) {
    const m = /_(\d+)_(\d+)$/.exec(String(sub[1] || ""));
    const u = m ? +m[1] : 0, style = m ? +m[2] : 0;
    if (u && u !== unit) continue;
    if (style && style !== (convert === 2 ? 2 : 1)) continue;
    for (const pin of sub.filter(c => isL(c) && c[0] === "pin")) {
      const at = pin.find(c => isL(c) && c[0] === "at"), num = pin.find(c => isL(c) && c[0] === "number");
      if (at) out.push({number:String(num?.[1] ?? ""), at:[+at[1], +at[2]]});
    }
  }
  return out;
}

function buildContext(entries, imported) {
  const model = imported.model, report = imported.report || {}, prov = imported.provenance || {};
  const docs = (model.documents || []).filter(d => d.kind === "schematic");
  const defs = new Map((model.library || []).map(d => [d.id, d]));
  const libSource = new Map((prov.fields || []).filter(f => f.type === "library").map(f => [f.id, f.values?.source]));
  const docSource = new Map((prov.fields || []).filter(f => f.type === "document").map(f => [f.id, f.values || {}]));
  const itemSource = new Map((prov.fields || []).filter(f => f.type === "item").map(f => [f.id, f.values || {}]));
  const bySourceId = new Map();
  for (const d of docs) for (const it of d.items || []) {
    const ksid = it.kicadSourceId || itemSource.get(it.id)?.kicadSourceId;
    if (ksid) bySourceId.set(String(ksid).toLowerCase(), it);
  }
  const docForFile = file => docs.find(d => (d.sourceName || docSource.get(d.id)?.sourceName) === file)
    || docs.find(d => d.name === file.replace(/\.kicad_sch$/i, "")) || docs[0];

  const refs = new Map();
  for (const k of report.kinds || []) for (const r of references(k)) {
    const key = r.file + "\0" + r.object;
    if (!refs.has(key)) refs.set(key, []);
    refs.get(key).push({...r, kind:k.kind});
  }
  const notes = new Map();
  for (const n of model.importNotes || []) {
    const m = /^(.+?) — (.*)$/.exec(n);
    if (m) (notes.get(m[1]) || notes.set(m[1], []).get(m[1])).push(m[2]);
  }
  for (const d of docs) {
    const fn = d.sourceName || docSource.get(d.id)?.sourceName || (d.name + ".kicad_sch");
    (notes.get(fn) || notes.set(fn, []).get(fn)).push(...(d.notes || []));
  }

  // Index symbol_instances by UUID and placed symbols by lib_id per file.
  const symInstByUuid = new Map();
  for (const e of entries) if (e.kind === "symbol_instances/path") {
    const uuid = String(e.fields.path || "").split("/").filter(Boolean).pop();
    if (uuid) symInstByUuid.set(e.file + "\0" + uuid.toLowerCase(), {reference:e.fields.reference, unit:Number(e.fields.unit || 1)});
  }
  const libSymbols = new Map(), placedBy = new Map();
  for (const e of entries) if (e.kind === "lib_symbols/symbol") libSymbols.set(e.file + "\0" + e.fields.lib_id, e);
  else if (e.kind === "symbol") {
    const key = e.file + "\0" + (e.fields.lib_name || e.fields.lib_id);
    (placedBy.get(key) || placedBy.set(key, []).get(key)).push(e);
  }

  return {model, report, docs, defs, libSource, docSource, itemSource, bySourceId, docForFile, refs, notes, symInstByUuid, libSymbols, placedBy, entries, itemOf:new Map(), used:new Set()};
}

function claim(ctx, list, test) {
  const hit = list.find(x => !ctx.used.has(x) && test(x));
  if (hit) ctx.used.add(hit);
  return hit || null;
}

const FORMAT = "KiCad S-expression file-format bookkeeping (version, generator, UUID or instance cache).";
const STYLE = "Schematic rendering/annotation display metadata (stroke style, fill style, font effects, autoplace, simulation/BOM flags).";
const LIB_PLACE = "The placed symbol's own field says where and whether it shows; the library's is what a new placement starts from.";
// In a library file it has no other place, and the symbol's settings are its own.
const LIB_FIELD_PLACE = {outside:e => !e.library && LIB_PLACE, reason:/value, not its position, font or visibility/i};
const libSetting = held => ({outside:e => !e.library && STYLE, held});
const ID = "Identity UUID/timestamp linking records across edits.";

// The placed symbols that draw a symbol of lib_symbols (by lib_name, a copy changed in this sheet, else lib_id), and their parts.
const placedSymbols = (lib, ctx) => ctx.placedBy.get(lib.file + "\0" + lib.fields.lib_id) || [];
const placedItems = (lib, ctx) => placedSymbols(lib, ctx).map(p => placedItem(p, ctx)).filter(Boolean);
// The item a placed symbol became: a part, or the power port or label of a power symbol.
function placedItem(e, ctx) {
  if (!ctx.itemOf.has(e)) ctx.itemOf.set(e, findItem(e, ctx));
  return ctx.itemOf.get(e);
}
function findItem(e, ctx) {
  const f = e.fields, uuid = String(f.uuid || f.tstamp || "").toLowerCase();
  if (uuid && ctx.bySourceId.has(uuid)) return ctx.bySourceId.get(uuid);
  const doc = ctx.docForFile(e.file), p = xy(f.at);
  const lib = ctx.libSymbols.get(e.file + "\0" + (f.lib_name || f.lib_id));
  const isPower = !!lib?.fields?.power;
  if (isPower) {
    return claim(ctx, doc.items.filter(i => i.kind === "power"), i => same([i.x, i.y], p, 2e-3));
  }
  const refProp = e.node.find(c => isL(c) && c[0] === "property" && c[1] === "Reference");
  const inst = uuid && ctx.symInstByUuid.get(e.file + "\0" + uuid);
  const ref = inst?.reference || refProp?.[2] || "";
  return claim(ctx, doc.items.filter(i => i.kind === "part"), i => same([i.x, i.y], p) && (!ref || i.ref === ref));
}
const ownField = (symbol, name) => symbol.node.find(c => isL(c) && c[0] === "property" && c[1] === name)?.[2];
const entryName = id => String(id).split(":").pop();
const drawingOf = def => JSON.stringify([def?.symbol?.shapes, (def?.symbol?.pins || []).map(({nativeId, nativeIdOwner, ...pin}) => pin)]);

const sameSymbol = (a, b) => drawingOf(a) === drawingOf(b) && ["name", "description", "prefix", "value", "parameters"].every(k => JSON.stringify(a?.[k]) === JSON.stringify(b?.[k]));

// The definition of a symbol in a library file.
const libraryDef = (e, ctx) => ctx.model.library.find(d => { const s = ctx.libSource.get(d.id); return s?.kind === "kicad-symbol" && s.file === e.file && s.entry.slice(s.entry.indexOf(":") + 1) === e.fields.lib_id; }) || null;

// A field of a library symbol: the definition holds it, or the parts do that KiCad copied it to.
function libFieldHeld(v, d, e, ctx) {
  // A field of a library file is plain text in Waffle, without KiCad's overbar marks (a pin name has them).
  const k = e.fields.name, value = (e.library ? plain : String)(e.fields.value ?? ""), has = key => d.parameters?.[key] === value.trim();
  if (k === "Reference") return d.prefix === (value.replace(/[?\d]+$/, "") || "U");
  if (k === "Value") return !value || d.value === value;
  if (k === "Footprint") return !value || d.footprintName === entryName(value);
  if (k === "Datasheet") return value.trim() === "~" || has("DATASHEET");
  if (k === "Description" || k === "ki_description") return (d.description || "") === value;
  if (k === "ki_keywords") return has("Keywords");
  if (k === "ki_fp_filters") return has("Footprint filters");
  // Each placed symbol has the field: with this value, which its part holds, or with one of its own.
  const placed = placedSymbols(e.parent, ctx).map(p => [ownField(p, k), placedItem(p, ctx)]);
  return has(k) || placed.some(([own]) => own === value) && placed.every(([own, it]) => own !== undefined && (own !== value || it?.parameters?.[k] === value));
}
const REPLACED = "Every placed symbol has a field of its own in place of this one; the census checks that.";
const replaced = (e, ctx) => {
  if (e.fields.name === "ki_locked") {
    const symbols = (e.library ? [libraryDef(e.parent, ctx)] : placedItems(e.parent, ctx).map(it => ctx.defs.get(it.def))).map(d => d?.symbol);
    return symbols.length > 0 && !symbols.some(s => s?.parts > 1) && "A symbol with one unit has no units to exchange.";
  }
  if (!String(e.fields.value ?? "").trim()) return "An empty field of a library symbol holds nothing.";
  const placed = placedSymbols(e.parent, ctx), own = placed.map(p => ownField(p, e.fields.name));
  return !!e.fields.value && !/^(Reference|Value|Datasheet|Description|ki_.*)$/.test(e.fields.name) && placed.length > 0 && own.every(v => v !== undefined && v !== e.fields.value) && REPLACED;
};

// A symbol arc is held as the circle it lies on (degrees clockwise on screen from start to end).
const arcAngle = (arc, [x, y]) => n360(Math.atan2(-y - arc.y, x - arc.x) * 180 / Math.PI);
const onArc = (arc, p, tol = 2e-3) => !!arc && !!p && near(Math.hypot(p[0] - arc.x, -p[1] - arc.y), arc.r, tol) &&
  n360(arcAngle(arc, p) - arc.start + tol / arc.r * 60) <= arc.end - arc.start + tol / arc.r * 120;
const arcEnds = arc => [arc.start, arc.end].map(a => [arc.x + arc.r * Math.cos(a * Math.PI / 180), -arc.y - arc.r * Math.sin(a * Math.PI / 180)]);
const atArcEnd = (arc, p) => !!arc && arcEnds(arc).some(q => same(q, p));
// The ends of a source arc: its start and end, or (KiCad 5) its radius and angles counter-clockwise, Y up.
function sourceArcEnds(f) {
  if (!f["radius.at"]) return [xy(f.start), xy(f.end)];
  const c = xy(f["radius.at"]), r = +f["radius.length"];
  return f["radius.angles"].map(a => [c[0] + r * Math.cos(a * Math.PI / 180), c[1] + r * Math.sin(a * Math.PI / 180)]);
}

// Where the model holds a symbol text: KiCad stands its letters this many text heights below the anchor (top, middle and
// bottom), turned with the text (tenths of a degree, counter-clockwise).
function symbolTextAt(e) {
  const f = e.kind.endsWith("/text_box") ? {...e.fields, at:textBoxAnchor(e.fields)} : e.fields, justify = [].concat(f["effects.justify"] ?? []), size = +(f["effects.font.size"]?.[0] ?? 1.27), a = (+f.at[2] || 0) / 10 * Math.PI / 180;
  const below = size * (justify.includes("bottom") ? -.127 : justify.includes("top") ? 1.043 : .458);
  return [+f.at[0] + below * Math.sin(a), -f.at[1] + below * Math.cos(a)];
}

// The text of a box starts at its side or middle, inside the margins (left, top, right, bottom). Y is up, so the height is negative.
function textBoxAnchor(f) {
  const [x, y, turn] = f.at.map(Number), [w, h] = f.size.map(Number), [l, t, r, b] = (f.margins || [0, 0, 0, 0]).map(Number), justify = [].concat(f["effects.justify"] ?? []);
  const from = (low, high, atLow, atHigh) => justify.includes(atLow) ? low : justify.includes(atHigh) ? high : (low + high) / 2;
  // Upright text has its left end at the bottom and its top at the left.
  return turn % 180 ? [from(x + l, x + w - r, "top", "bottom"), from(y + h + b, y - t, "left", "right"), turn * 10] : [from(x + l, x + w - r, "left", "right"), from(y + h + b, y - t, "bottom", "top"), turn * 10];
}
// The numbers of a pin that stands for several: [1,3-5].
const pinNumbers = v => !/^\[.*\]$/.test(v) ? [String(v)] : v.slice(1, -1).split(",").flatMap(part => {
  const range = /^(\D*)(\d+)-\1(\d+)$/.exec(part);
  return range ? Array.from({length:range[3] - range[2] + 1}, (_, i) => range[1] + (+range[2] + i)) : [part];
});
// The end of a pin KiCad draws: a bubble and a clock wedge have fields of their own, any other style its name.
const pinShape = pin => pin.kicadPinStyle || (pin.inverted ? pin.clock ? "inverted_clock" : "inverted" : pin.clock ? "clock" : "line");

// A label's fields: its net class, and the list of pages KiCad keeps on a global label.
const LABEL_FIELD = {
  locate:(e, ctx, targetOf) => targetOf.get(e.parent) || null,
  outside:e => e.fields.name === "Intersheetrefs" && e.fields.value === "${INTERSHEET_REFS}" && "The pages a global label is on, which KiCad works out itself.",
  fields:{
    name:{held:labelField}, value:{held:labelField},
    at:{outside:"A label's net class shows with the label."}, "effects*":{outside:STYLE}, show_name:{outside:STYLE}, do_not_autoplace:{outside:STYLE},
  },
};
function labelField(v, l, e) {
  const value = String(e.fields.value ?? "").trim();
  return !value || /^net ?class$/i.test(e.fields.name) && value.split(",").every(c => String(l.netClass || "").split(",").includes(c.trim()));
}

function locateLibShape(e, def, test) {
  if (!def?.symbol?.shapes) return null;
  const m = /_(\d+)_(\d+)$/.exec(e.parent?.fields?.unit_style || "");
  const unit = m ? +m[1] : 0, style = m ? +m[2] : 0;
  return def.symbol.shapes.find(sh =>
    (!unit || !def.symbol.parts || !sh.part || sh.part === unit) &&
    (!style || !def.symbol.alternate || sh.alt == null || sh.alt === (style === 2)) &&
    test(sh)) || null;
}

function rectMatch(sh, a, b) {
  if (!a || !b || sh.kind !== "path" || !sh.points || sh.points.length < 4) return false;
  const corners = [[a[0], -a[1]], [b[0], -a[1]], [b[0], -b[1]], [a[0], -b[1]]];
  return corners.every((c, i) => near(sh.points[i][0], c[0]) && near(sh.points[i][1], c[1]));
}

// The line and the fill of a symbol's graphic. A width below 0 is no line, which only a box without a frame has, and a colour without opacity is none of its own.
const INK = {
  "stroke.width":{held:(v, sh) => +v < 0 ? sh.width === undefined : near(sh.width ?? 0, v), reason:/fill without a line/i},
  "stroke.type":{held:v => v === "default" || v === "solid", reason:/dash style is drawn as a solid line/i},
  "stroke.color":{held:v => +v[3] === 0, reason:/line's own colour is not kept/i},
  "fill.type":{held:(v, sh) => v === "none" ? !sh.fill : v === "background" && !!sh.fill, reason:/fill is drawn in the colour of the symbol's body/i},
  "fill.color":{held:v => +v[3] === 0, reason:/fill is drawn in the colour of the symbol's body/i},
};

// A box without a line and a fill is its text alone.
function textBoxFrame(e, targetOf) {
  const [x, y] = xy(e.fields.at), [w, h] = xy(e.fields.size);
  return +e.fields["stroke.width"] < 0 && e.fields["fill.type"] === "none" || locateLibShape(e, targetOf.get(e.parent), sh => rectMatch(sh, [x, y], [x + w, y + h]));
}

// ------------------------------------------------------------------ accounting rules per kind

const KINDS = {
  kicad_sch:{
    locate:(e, ctx) => ctx.docForFile(e.file),
    fields:{version:{outside:FORMAT}, generator:{outside:FORMAT}, generator_version:{outside:FORMAT}, uuid:{outside:ID}, embedded_fonts:{outside:FORMAT}},
  },
  kicad_symbol_lib:{locate:() => ({}), fields:{version:{outside:FORMAT}, generator:{outside:FORMAT}, generator_version:{outside:FORMAT}, embedded_fonts:{outside:FORMAT}}},
  paper:{
    locate:(e, ctx) => ctx.docForFile(e.file),
    fields:{
      size:{held:(v, d) => {
        const map = {USLetter:"Letter", USLegal:"Legal", USLedger:"Tabloid"};
        const want = /^[ABCDE]$/.test(v) ? "ANSI " + v : /^A[0-4]$/.test(v) ? v : map[v];
        if (want) return d.sheet?.size === want;
        return !!d.schDrawing;
      }},
      width:{held:(v, d) => near(d.schDrawing?.width, v)},
      height:{held:(v, d) => near(d.schDrawing?.height, v)},
      portrait:{held:(v, d) => !yes(v) || d.sheet?.orientation === "portrait"},
    },
  },
  lib_symbols:{locate:(e, ctx) => ctx.docForFile(e.file), fields:{}},
  "lib_symbols/symbol":{
    locate:(e, ctx) => {
      if (e.fields.power) return null; // power libs become native power ports on placement
      if (e.library) return libraryDef(e, ctx);
      return ctx.defs.get(placedItems(e, ctx).find(it => it.kind === "part")?.def) || null;
    },
    fields:{
      // A copy changed in this sheet has a name of its own here; its definition keeps the library symbol's.
      // Each footprint the placed symbols name makes a definition of its own: all must say the same as this one.
      lib_id:{held:(v, d, e, ctx) => e.library ? d.name === plain(v) : placedSymbols(e, ctx).every(p => d.name === entryName(p.fields.lib_id)) &&
        placedItems(e, ctx).every(it => it.kind !== "part" || sameSymbol(ctx.defs.get(it.def), d))},
      power:{outside:"KiCad power symbol marker; placed power symbols become native Waffle power ports."},
      "pin_names.offset":{outside:STYLE}, "pin_names.hide":{outside:STYLE}, pin_names:{outside:STYLE},
      pin_numbers:{outside:STYLE}, "pin_numbers.hide":{outside:STYLE}, exclude_from_sim:libSetting(v => !yes(v)), in_bom:libSetting((v, d) => !!d.excludeFromBOM !== yes(v)), on_board:libSetting(yes),
      // A name for each body style; "demorgan" is KiCad's own pair.
      body_styles:{held:(v, d) => v === "demorgan" ? d.symbol.alternate === true && !d.symbol.displayModes : JSON.stringify(d.symbol.displayModes) === JSON.stringify([].concat(v))},
      // A derived symbol draws the body and pins of the one it extends.
      extends:{held:(v, d, e, ctx, targetOf) => { const parent = ctx.entries.find(x => x.kind === e.kind && x.file === e.file && x.fields.lib_id === v); return drawingOf(d) === drawingOf(targetOf.get(parent)); }},
      embedded_fonts:{outside:STYLE},
    },
  },
  "lib_symbols/symbol/property":{
    locate:(e, ctx, targetOf) => targetOf.get(e.parent) || null,
    fields:{
      id:{outside:BOOKKEEPING_ID()}, name:{held:libFieldHeld, outside:replaced}, value:{held:libFieldHeld, outside:replaced},
      at:LIB_FIELD_PLACE, "effects*":LIB_FIELD_PLACE, hide:LIB_FIELD_PLACE, private:LIB_FIELD_PLACE, show_name:LIB_FIELD_PLACE, do_not_autoplace:LIB_FIELD_PLACE,
    },
  },
  "lib_symbols/symbol/symbol":{
    locate:(e, ctx, targetOf) => targetOf.get(e.parent) || null,
    fields:{unit_style:{held:(v, d) => {
      const m = /_(\d+)_(\d+)$/.exec(v || "");
      const u = m ? +m[1] : 0;
      return !d.symbol?.parts || u <= d.symbol.parts;
    }}},
  },
  "lib_symbols/symbol/symbol/pin":{
    locate:(e, ctx, targetOf) => {
      const def = targetOf.get(e.parent);
      if (!def?.symbol?.pins) return null;
      const m = /_(\d+)_(\d+)$/.exec(e.parent.fields.unit_style || "");
      const unit = m ? +m[1] : 0, style = m ? +m[2] : 0;
      // A pin that two body styles draw alike is one pin, without a style.
      const drawn = def.symbol.pins.filter(pin => !style || (pin.displayMode == null ? pin.alt == null || pin.alt === (style === 2) : pin.displayMode === style - 1));
      const p = xy(e.fields.at), here = drawn.filter(pin => near(pin.x, p[0]) && near(pin.y, -p[1]));
      const found = list => { const pins = pinNumbers(e.fields.number ?? "").map(n => list.find(pin => String(pin.number ?? "") === n)); return pins.every(Boolean) ? pins[0] : null; };
      return found(here.filter(pin => !unit || !def.symbol.parts || pin.part === unit)) || found(here);
    },
    fields:{
      electrical:{held:(v, pin) => pin.electrical === (ELECTRICAL[v] ?? 7), reason:/pin type/i},
      shape:{held:(v, pin) => pinShape(pin) === v, reason:/pin-end artwork/i},
      at:{held:(v, pin) => near(pin.x, +v[0]) && near(pin.y, -(+v[1]))},
      length:{held:(v, pin, e, ctx, targetOf) => {
        const len = Number(v);
        if (!(len > 0) || pin.hidden) return true;
        // A pin with a bubble or a clock wedge has its length as a field; the bubble takes a part of its line.
        const def = targetOf.get(e.parent), marked = pin.length !== undefined;
        if (marked && !near(pin.length, len)) return false;
        // Its line is drawn in its own unit and body style.
        return def?.symbol?.shapes?.some(s => s.kind === "path" && s.points?.length === 2 && ["part", "alt", "displayMode"].every(k => s[k] == pin[k]) &&
          ((near(s.points[0][0], pin.x) && near(s.points[0][1], pin.y)) || (near(s.points[1][0], pin.x) && near(s.points[1][1], pin.y))) &&
          (marked || near(Math.hypot(s.points[1][0] - s.points[0][0], s.points[1][1] - s.points[0][1]), len))) || false;
      }},
      hide:{held:(v, pin) => !!pin.hidden === yes(v)},
      // An overbar stays as KiCad writes it: ~{RESET}.
      name:{held:(v, pin) => (pin.name || "") === (v === "~" ? "" : unescape(v))},
      number:{held:(v, pin) => String(pin.number ?? "") === pinNumbers(v ?? "")[0]},
      "alternate*":{held:([name, type, style], pin) => pin.kicadAlternates?.some(a => a.name === unescape(name) && a.electrical === type && a.style === style)},
      "name.effects.*":{outside:STYLE}, "number.effects.*":{outside:STYLE},
    },
  },
  "lib_symbols/symbol/symbol/polyline":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => {
      const pts = ptsOf(e.fields.pts);
      return sh.kind === "path" && sh.points?.length === pts.length && pts.every((p, i) => near(sh.points[i][0], p[0]) && near(sh.points[i][1], -p[1]));
    }),
    fields:{pts:{held:(v, sh) => { const pts = ptsOf(v); return sh.kind === "path" && sh.points?.length === pts.length && pts.every((p, i) => near(sh.points[i][0], p[0]) && near(sh.points[i][1], -p[1])); }}, ...INK},
  },
  "lib_symbols/symbol/symbol/rectangle":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => rectMatch(sh, xy(e.fields.start), xy(e.fields.end))),
    fields:{
      start:{held:(v, sh, e) => rectMatch(sh, xy(v), xy(e.fields.end))},
      end:{held:(v, sh, e) => rectMatch(sh, xy(e.fields.start), xy(v))}, radius:{held:v => +v === 0, reason:/rounded corners/i},
      ...INK,
    },
  },
  "lib_symbols/symbol/symbol/circle":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => {
      const c = xy(e.fields.center);
      return sh.kind === "circle" && c && near(sh.x, c[0]) && near(sh.y, -c[1]) && near(sh.r, +e.fields.radius);
    }),
    fields:{
      center:{held:(v, sh) => { const c = xy(v); return sh.kind === "circle" && c && near(sh.x, c[0]) && near(sh.y, -c[1]); }},
      radius:{held:(v, sh) => sh.kind === "circle" && near(sh.r, +v)},
      ...INK,
    },
  },
  "lib_symbols/symbol/symbol/arc":{
    // By its ends; of two halves of one circle, the one its middle is on.
    locate:(e, ctx, targetOf) => {
      const def = targetOf.get(e.parent), ends = sourceArcEnds(e.fields), between = sh => sh.kind === "path" && !!sh.arc && ends.every(p => atArcEnd(sh.arc, p));
      return locateLibShape(e, def, sh => between(sh) && (!e.fields.mid || onArc(sh.arc, xy(e.fields.mid)))) || locateLibShape(e, def, between);
    },
    fields:{
      start:{held:(v, sh) => atArcEnd(sh.arc, xy(v))},
      mid:{held:(v, sh) => onArc(sh.arc, xy(v))},
      end:{held:(v, sh) => atArcEnd(sh.arc, xy(v))},
      "radius.at":{held:(v, sh) => same([sh.arc.x, -sh.arc.y], xy(v))},
      "radius.length":{held:(v, sh) => near(sh.arc.r, +v)},
      "radius.angles":{held:(v, sh, e) => sourceArcEnds(e.fields).every(p => atArcEnd(sh.arc, p))},
      ...INK,
    },
  },
  "lib_symbols/symbol/symbol/bezier":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => {
      const pts = ptsOf(e.fields.pts);
      return sh.kind === "path" && pts.length >= 2 && sh.points?.length >= 2 &&
        near(sh.points[0][0], pts[0][0]) && near(sh.points[0][1], -pts[0][1]) &&
        near(sh.points.at(-1)[0], pts.at(-1)[0]) && near(sh.points.at(-1)[1], -pts.at(-1)[1]);
    }),
    fields:{
      pts:{held:(v, sh) => {
        const pts = ptsOf(v);
        return sh.kind === "path" && pts.length >= 2 && sh.points?.length >= 2 &&
          near(sh.points[0][0], pts[0][0]) && near(sh.points[0][1], -pts[0][1]) &&
          near(sh.points.at(-1)[0], pts.at(-1)[0]) && near(sh.points.at(-1)[1], -pts.at(-1)[1]);
      }},
      ...INK,
    },
  },
  "lib_symbols/symbol/symbol/text":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => sh.kind === "text" && sh.text === plain(e.fields.text) && same([sh.x, sh.y], symbolTextAt(e))),
    fields:{
      text:{held:(v, sh) => sh.text === plain(v)},
      at:{held:(v, sh, e) => same([sh.x, sh.y], symbolTextAt(e)) && sameAngle(sh.angle || 0, -(+v[2] || 0) / 10)},
      "effects.*":{outside:STYLE},
    },
  },
  "lib_symbols/symbol/symbol/text_box":{
    locate:(e, ctx, targetOf) => !e.fields.text ? textBoxFrame(e, targetOf) : locateLibShape(e, targetOf.get(e.parent), sh => sh.kind === "text" && sh.text === plain(e.fields.text) && same([sh.x, sh.y], symbolTextAt(e))),
    fields:{
      text:{held:(v, sh) => (sh.text ?? "") === plain(v)},
      at:{held:(v, sh, e, ctx, targetOf) => !!textBoxFrame(e, targetOf)}, size:{held:(v, sh, e, ctx, targetOf) => !!textBoxFrame(e, targetOf)},
      margins:{held:(v, sh, e) => !e.fields.text || same([sh.x, sh.y], symbolTextAt(e))},
      ...Object.fromEntries(Object.entries(INK).map(([k, rule]) => [k, {...rule, held:(v, sh, e, ctx, targetOf) => { const frame = textBoxFrame(e, targetOf); return rule.held(v, frame === true ? {} : frame); }}])), "effects.*":{outside:STYLE},
    },
  },

  symbol:{
    locate:placedItem,
    fields:{
      lib_id:{held:(v, it, e, ctx) => {
        if (it.kind === "power") return true;
        return ctx.defs.get(it.def)?.name === String(v).split(":").pop();
      }},
      // The part draws the changed copy, which the lib_symbols rows compare with the file.
      lib_name:{held:(v, it, e, ctx, targetOf) => it.kind === "power" || drawingOf(ctx.defs.get(it.def)) === drawingOf(targetOf.get(ctx.libSymbols.get(e.file + "\0" + v)))},
      at:{held:(v, it, e) => {
        if (it.kind === "power") return same([it.x, it.y], xy(v), 2e-3);
        return same([it.x, it.y], xy(v)) && sameFrame(it, v, e.fields.mirror);
      }},
      mirror:{held:(v, it, e) => {
        if (it.kind === "power") return true;
        return sameFrame(it, e.fields.at, v);
      }},
      unit:{held:(v, it, e, ctx) => {
        if (it.kind === "power") return true;
        const def = ctx.defs.get(it.def);
        if (!def?.symbol?.parts || def.symbol.parts <= 1) return true;
        return (it.unit || 1) === Math.min(+v, def.symbol.parts);
      }},
      convert:{held:(v, it) => (v === 2 || v === "2") === !!it.alt},
      dnp:{held:(v, it) => !!it.dnp === yes(v)},
      uuid:{outside:ID}, tstamp:{outside:ID},
      in_bom:{held:(v, it) => it.kind === "power" || !!it.excludeFromBOM !== yes(v)}, on_board:{outside:STYLE}, exclude_from_sim:{outside:STYLE}, fields_autoplaced:{outside:STYLE},
      instances:{outside:FORMAT},
    },
  },
  "symbol/property":{
    locate:(e, ctx, targetOf) => targetOf.get(e.parent) || null,
    fields:{
      name:{held:() => true},
      value:{held:(v, it, e, ctx) => {
        if (it.kind === "power") return e.fields.name === "Value" ? it.text === plain(v) : true;
        const k = e.fields.name, uuid = String(e.parent.fields.uuid || "").toLowerCase();
        const inst = uuid && ctx.symInstByUuid.get(e.file + "\0" + uuid);
        if (k === "Reference") return it.ref === (inst?.reference || String(v));
        if (k === "Value") return it.value === String(v);
        if (k === "Footprint") return !v || ctx.defs.get(it.def)?.footprintName === String(v).split(":").pop();
        if (k === "Datasheet") {
          const ds = it.parameters?.DATASHEET ?? ctx.defs.get(it.def)?.parameters?.DATASHEET;
          return !v || v === "~" || ds === String(v);
        }
        return !v || it.parameters?.[k] === String(v);
      }},
      at:{held:(v, it, e) => {
        if (it.kind === "power") return true;
        const k = e.fields.name;
        if (k === "Reference" && it.refAt) return same(world(it.refAt, it), xy(v), 5e-3);
        if (k === "Value" && it.valueAt) return same(world(it.valueAt, it), xy(v), 5e-3);
        return true;
      }},
      "effects.hide":{held:(v, it, e) => {
        const k = e.fields.name;
        if (it.kind === "power") return k !== "Value" || !it.showName === yes(v);
        if (k === "Reference") return (it.showRef === false) === yes(v);
        if (k === "Value") return (it.showValue === false) === yes(v);
        return true;
      }},
      hide:{held:(v, it, e) => {
        const k = e.fields.name;
        if (it.kind === "power") return k !== "Value" || !it.showName === yes(v);
        if (k === "Reference") return (it.showRef === false) === yes(v);
        if (k === "Value") return (it.showValue === false) === yes(v);
        return true;
      }},
      effects:{held:(v, it, e) => {
        if (v !== "hide") return true;
        const k = e.fields.name;
        if (it.kind === "power") return k !== "Value" || !it.showName;
        if (k === "Reference") return it.showRef === false;
        if (k === "Value") return it.showValue === false;
        return true;
      }},
      id:{outside:BOOKKEEPING_ID()}, "effects.*":{outside:STYLE},
    },
  },
  "symbol/pin":{
    locate:(e, ctx, targetOf) => {
      const it = targetOf.get(e.parent);
      if (!it) return null;
      if (it.kind === "power") return it;
      const def = ctx.defs.get(it.def);
      return def?.symbol?.pins?.find(p => String(p.number ?? "") === String(e.fields.number ?? "")) || null;
    },
    fields:{
      // The placed pin lands where KiCad puts it: the library pin through the symbol's frame.
      number:{held:(v, pin, e, ctx, targetOf) => {
        const it = targetOf.get(e.parent);
        if (!it || it.kind === "power") return true;
        const f = e.parent.fields, def = ctx.defs.get(it.def), unit = Math.max(1, Math.round(Number(f.unit || 1)));
        const lib = ctx.libSymbols.get(e.file + "\0" + (f.lib_name || f.lib_id)) || ctx.libSymbols.get(e.file + "\0" + f.lib_id);
        const sources = placedLibPins(lib, unit, Number(f.convert ?? f.body_style ?? 1)).filter(p => p.number === String(v ?? ""));
        if (!sources.length) return true;  // not a pin of this unit (KiCad lists every unit's pins)
        const origin = xy(f.at), angle = +(f.at?.[2] ?? 0) || 0;
        const placed = (def?.symbol?.pins || []).filter(p => String(p.number ?? "") === String(v ?? "") &&
          (!def.symbol.parts || !p.part || p.part === (it.unit || 1))).map(p => world([p.x, p.y], it));
        return sources.every(src => {
          const d = kicadPlace(src.at[0], src.at[1], angle, f.mirror), want = [origin[0] + d[0], origin[1] + d[1]];
          return placed.some(q => same(q, want, 5e-3));
        });
      }},
      uuid:{outside:ID}, alternate:{outside:"KiCad pin alternate function assignment."},
    },
  },
  wire:{
    locate:(e, ctx) => {
      const uuid = String(e.fields.uuid || "").toLowerCase();
      if (uuid && ctx.bySourceId.has(uuid)) return ctx.bySourceId.get(uuid);
      const pts = ptsOf(e.fields.pts);
      return claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "wire"), i => i.points?.length === pts.length && pts.every((p, k) => same(p, i.points[k])));
    },
    fields:{pts:{held:(v, w) => { const pts = ptsOf(v); return w.points?.length === pts.length && pts.every((p, k) => same(p, w.points[k])); }}, "stroke.*":{outside:STYLE}, uuid:{outside:ID}},
  },
  bus:{
    locate:(e, ctx) => {
      const uuid = String(e.fields.uuid || "").toLowerCase();
      if (uuid && ctx.bySourceId.has(uuid)) return ctx.bySourceId.get(uuid);
      const pts = ptsOf(e.fields.pts);
      return claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "bus"), i => i.points?.length === pts.length && pts.every((p, k) => same(p, i.points[k])));
    },
    fields:{pts:{held:(v, b) => { const pts = ptsOf(v); return b.points?.length === pts.length && pts.every((p, k) => same(p, b.points[k])); }}, "stroke.*":{outside:STYLE}, uuid:{outside:ID}},
  },
  bus_entry:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "busentry"), i => same([i.x, i.y], xy(e.fields.at))),
    fields:{
      at:{held:(v, be) => same([be.x, be.y], xy(v))},
      size:{held:(v, be) => near(be.size, Math.hypot(+v[0], +v[1]) / Math.SQRT2)},
      "stroke.*":{outside:STYLE}, uuid:{outside:ID},
    },
  },
  junction:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "junction"), i => same([i.x, i.y], xy(e.fields.at))),
    fields:{at:{held:(v, j) => same([j.x, j.y], xy(v))}, diameter:{outside:STYLE}, color:{outside:STYLE}, uuid:{outside:ID}},
  },
  no_connect:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "noerc"), i => same([i.x, i.y], xy(e.fields.at))),
    fields:{at:{held:(v, n) => same([n.x, n.y], xy(v))}, uuid:{outside:ID}},
  },
  label:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "netlabel"), i => same([i.x, i.y], xy(e.fields.at)) && i.text === plain(e.fields.text)),
    fields:{text:{held:(v, l) => l.text === plain(v)}, at:{held:(v, l) => same([l.x, l.y], xy(v)) && sameAngle(l.angle || 0, -(+v[2] || 0))}, fields_autoplaced:{outside:STYLE}, "effects.*":{outside:STYLE}, uuid:{outside:ID}},
  },
  global_label:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "offsheet"), i => same([i.x, i.y], xy(e.fields.at)) && i.text === plain(e.fields.text)),
    fields:{
      text:{held:(v, l) => l.text === plain(v)},
      at:{held:(v, l) => same([l.x, l.y], xy(v)) && sameAngle(l.angle || 0, -(+v[2] || 0))},
      shape:{held:(v, l) => (l.io || "unspecified") === (LABEL_IO[v] || "unspecified"), reason:/global-label|off-sheet/i},
      fields_autoplaced:{outside:STYLE}, "effects.*":{outside:STYLE}, uuid:{outside:ID},
    },
  },
  hierarchical_label:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "port"), i => same([i.x, i.y], xy(e.fields.at)) && i.text === plain(e.fields.text)),
    fields:{
      text:{held:(v, l) => l.text === plain(v)},
      at:{held:(v, l) => same([l.x, l.y], xy(v)) && sameAngle(l.angle || 0, -(+v[2] || 0))},
      shape:{held:(v, l) => (l.io || "unspecified") === (LABEL_IO[v] || "unspecified"), reason:/electrical shape is simplified/i},
      fields_autoplaced:{outside:STYLE}, "effects.*":{outside:STYLE}, uuid:{outside:ID},
    },
  },
  "label/property":LABEL_FIELD, "global_label/property":LABEL_FIELD, "hierarchical_label/property":LABEL_FIELD,
  text:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "label"), i => same([i.x, i.y], xy(e.fields.at)) && i.text === plain(e.fields.text)),
    fields:{text:{held:(v, l) => l.text === plain(v)}, at:{held:(v, l) => same([l.x, l.y], xy(v))}, exclude_from_sim:{outside:STYLE}, "effects.*":{outside:STYLE}, uuid:{outside:ID}},
  },
  sheet:{
    locate:(e, ctx) => claim(ctx, ctx.docForFile(e.file).items.filter(i => i.kind === "sheetsymbol"), i => same([i.x, i.y], xy(e.fields.at))),
    fields:{
      at:{held:(v, s) => same([s.x, s.y], xy(v))},
      size:{held:(v, s) => near(s.w, +v[0]) && near(s.h, +v[1])},
      fields_autoplaced:{outside:STYLE}, "stroke.*":{outside:STYLE}, "fill.*":{outside:STYLE}, instances:{outside:FORMAT}, uuid:{outside:ID},
    },
  },
  "sheet/property":{
    locate:(e, ctx, targetOf) => targetOf.get(e.parent) || null,
    fields:{
      name:{held:() => true},
      value:{held:(v, s, e) => {
        const k = e.fields.name;
        if (k === "Sheetname" || k === "Sheet name") return s.name === String(v);
        if (k === "Sheetfile" || k === "Sheet file") return s.file === String(v);
        return true;
      }},
      at:{outside:STYLE}, "effects.*":{outside:STYLE},
    },
  },
  "sheet/pin":{
    locate:(e, ctx, targetOf) => {
      const s = targetOf.get(e.parent);
      return s?.entries?.find(en => en.name === plain(e.fields.name)) || null;
    },
    fields:{
      name:{held:(v, p) => p.name === plain(v)},
      io:{held:(v, p) => p.io === (LABEL_IO[v] || "unspecified")},
      at:{held:(v, p, e, ctx, targetOf) => {
        const s = targetOf.get(e.parent), q = xy(v);
        if (!s || !q) return false;
        const off = p.side === "left" || p.side === "right" ? q[1] - s.y : q[0] - s.x;
        return near(p.offset, off, 2e-2);
      }},
      "effects.*":{outside:STYLE}, uuid:{outside:ID},
    },
  },
  symbol_instances:{locate:(e, ctx) => ctx.docForFile(e.file), fields:{}},
  "symbol_instances/path":{
    locate:(e, ctx) => {
      const uuid = String(e.fields.path || "").split("/").filter(Boolean).pop();
      if (!uuid) return null;
      return ctx.docs.flatMap(d => d.items).find(i => i.kind === "part" && (i.kicadSourceId === uuid.toLowerCase() || i.link === "kicad-" + uuid)) || null;
    },
    fields:{
      path:{held:() => true},
      reference:{held:(v, it) => it.ref === String(v)},
      unit:{held:(v, it, e, ctx) => { const def = ctx.defs.get(it.def); return !def?.symbol?.parts || (it.unit || 1) === +v; }},
      value:{held:(v, it) => it.value === String(v)},
      footprint:{held:(v, it, e, ctx) => !v || ctx.defs.get(it.def)?.footprintName === String(v).split(":").pop()},
    },
  },
  sheet_instances:{outside:FORMAT},
  "sheet_instances/path":{outside:FORMAT},
};

function BOOKKEEPING_ID() { return "Legacy KiCad 6 field ID; carries no design value."; }

function fieldSpec(spec, name) {
  const f = spec.fields || {};
  if (Object.hasOwn(f, name)) return f[name];
  const wild = Object.keys(f).filter(k => k.endsWith("*") && name.startsWith(k.slice(0, -1))).sort((a, b) => b.length - a.length)[0];
  if (wild) return f[wild];
  if (name === "uuid" || name === "tstamp") return {outside:ID};
  return {};
}

function account(entries, imported) {
  const ctx = buildContext(entries, imported);
  const targetOf = new Map(), statusOf = new Map(), rows = new Map();
  const row = id => rows.get(id) || rows.set(id, {id, source:0, held:0, reported:0, outside:0, lost:0, unmapped:0, unplaced:0, detail:[]}).get(id);
  const refsAt = (e, a) => (a ? ctx.refs.get(e.file + "\0" + a) || [] : []);
  const droppedAbove = e => [...e.ancestors, e.address].some(a => refsAt(e, a).some(r => r.status === "dropped" ||
    (r.status === "approximated" && /replaced by native power ports/i.test(r.reason || ""))));
  const reasonOf = (v, e, ctx) => (typeof v === "function" ? v(e, ctx) : v);
  // A dropped or inapplicable object explains every field it had. An approximated one explains only
  // the fields its reason names: "hidden power pins use named wires" says nothing about a mirror.
  const excuses = (x, f) => x.status === "dropped" || x.status === "notApplicable" ||
    (x.status === "approximated" && !!f.reason && f.reason.test(x.reason || ""));

  for (const e of entries) {
    const spec = KINDS[e.kind] || {}, r = row(e.kind);
    r.source++;
    const outside = reasonOf(spec.outside, e, ctx) || (e.parent && statusOf.get(e.parent) === "outside" ? "Part of an object outside the design." : null);
    let s;
    if (outside) s = "outside";
    else {
      const parentLost = e.parent && !targetOf.get(e.parent) && statusOf.get(e.parent) !== "held";
      const t = !parentLost && spec.locate ? spec.locate(e, ctx, targetOf) : null;
      if (t) { targetOf.set(e, t); s = "held"; }
      else if (droppedAbove(e) || refsAt(e, e.address).some(x => excuses(x, spec))) s = "reported";
      else s = "lost";
    }
    statusOf.set(e, s);
    r[s]++;
    if (s === "lost" && r.detail.length < 6) r.detail.push(e.id + ": not found in imported model and not reported");
  }

  for (const e of entries) {
    const spec = KINDS[e.kind] || {}, s = statusOf.get(e), t = targetOf.get(e), own = refsAt(e, e.address);
    for (const [name, value] of Object.entries(e.fields)) {
      const f = fieldSpec(spec, name), r = row(e.kind + "." + name);
      r.source++;
      let how;
      const outside = s === "outside" ? "object" : reasonOf(f.outside, e, ctx);
      if (outside) how = "outside";
      else if (t && f.held && (() => { try { return !!f.held(value, t, e, ctx, targetOf); } catch { return false; } })()) how = "held";
      else if (s === "reported" || droppedAbove(e) || [...refsAt(e, e.addr[name]), ...own].some(x => excuses(x, f))) how = "reported";
      else if (s === "lost") how = "unplaced";
      else if (!Object.keys(f).length) how = "unmapped";
      else how = "lost";
      r[how]++;
      if ((how === "lost" || how === "unmapped") && r.detail.length < 6) {
        r.detail.push(e.id + " = " + JSON.stringify(value) + (how === "unmapped" ? " (unmapped)" : " (differs)"));
      }
    }
  }

  return [...rows.values()].map(r => ({
    id:r.id,
    pass:r.lost + r.unmapped === 0,
    gating:true,
    metric:{source:r.source, held:r.held, reported:r.reported, outside:r.outside, lost:r.lost, unmapped:r.unmapped, unplaced:r.unplaced},
    detail:r.detail,
  }));
}

module.exports = {FIXTURES, census, account};
