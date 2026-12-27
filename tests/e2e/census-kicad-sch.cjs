"use strict";
// Census of KiCad schematics (.kicad_sch): see tests/e2e/census.cjs.
//
// census() reads .kicad_sch S-expressions with kicad-oracle.cjs's independent parser (zero app code).
// account() checks every source object and field against the imported Waffle schematic model,
// the Import Report (via census-report.cjs), or declared OUTSIDE reasons.

const {parse, plain} = require("./kicad-oracle.cjs");
const {references} = require("./census-report.cjs");
const {placeWorld:world, kicadPlace} = require("./sch-shared.cjs");

const FIXTURES = [
  {id:"kicad-sch-multi", files:["tests/fixtures/import/root.kicad_sch", "tests/fixtures/import/child.kicad_sch"]},
  {id:"kicad-sch-legacy6", files:["tests/fixtures/import/legacy6.kicad_sch"]},
  {id:"kicad-sch-review-multi", files:[
    "tests/fixtures/import/review/kicad-multi/root.kicad_sch",
    "tests/fixtures/import/review/kicad-multi/child.kicad_sch",
  ]},
];

// ------------------------------------------------------------------ census

const isL = Array.isArray;
const textOf = bytes => new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");

const POSITIONAL = {
  "lib_symbols/symbol":["lib_id"],
  "lib_symbols/symbol/symbol":["unit_style"],
  "lib_symbols/symbol/symbol/pin":["electrical", "shape"],
  "lib_symbols/symbol/property":["name", "value"],
  "lib_symbols/symbol/symbol/text":["text"],
  "symbol/property":["name", "value"],
  "symbol/pin":["number"],
  label:["text"],
  global_label:["text"],
  hierarchical_label:["text"],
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
  "lib_symbols/symbol/symbol":new Set(["pin", "polyline", "rectangle", "circle", "arc", "bezier", "text"]),
  symbol:new Set(["property", "pin"]),
  sheet:new Set(["property", "pin"]),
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

function sheetEntries(file, root) {
  const out = [];
  const head = {kind:"kicad_sch", id:file + ":header", fields:{}};
  Object.defineProperties(head, {file:{value:file}, address:{value:null}, ancestors:{value:[]}, addr:{value:{}}, node:{value:root}});
  out.push(head);

  function walk(node, kind, i, prefix, parent) {
    const addr = {}, fields = {}, pos = POSITIONAL[kind] || [];
    const atoms = node.slice(1).filter(c => !isL(c));
    const own = prefix === null ? null : address(prefix, node, i);
    atoms.forEach((a, k) => {
      if (k < pos.length) fields[pos[k]] = a;
      else fields[/^[a-z_]+$/.test(a) ? a : "atom" + k] = /^[a-z_]+$/.test(a) ? true : a;
    });
    const e = {kind, id:"", fields};
    const childPrefix = kind === "lib_symbols" || kind === "symbol_instances" || kind === "sheet_instances" ? kind : own;
    Object.defineProperties(e, {
      file:{value:file}, address:{value:own}, addr:{value:addr}, node:{value:node}, parent:{value:parent},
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
    walk(c, String(c[0]), i, "", null);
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
    if (!f.name.toLowerCase().endsWith(".kicad_sch")) continue;
    const root = parse(textOf(f.bytes));
    if (root[0] !== "kicad_sch") throw Error(f.name + " is not a KiCad schematic");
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
  const libSymbols = new Map();
  for (const e of entries) if (e.kind === "lib_symbols/symbol") libSymbols.set(e.file + "\0" + e.fields.lib_id, e);

  return {model, report, docs, defs, docSource, itemSource, bySourceId, docForFile, refs, notes, symInstByUuid, libSymbols, used:new Set()};
}

function claim(ctx, list, test) {
  const hit = list.find(x => !ctx.used.has(x) && test(x));
  if (hit) ctx.used.add(hit);
  return hit || null;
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

const FORMAT = "KiCad S-expression file-format bookkeeping (version, generator, UUID or instance cache).";
const STYLE = "Schematic rendering/annotation display metadata (stroke style, fill style, font effects, autoplace, simulation/BOM flags).";
const ID = "Identity UUID/timestamp linking records across edits.";

// ------------------------------------------------------------------ accounting rules per kind

const KINDS = {
  kicad_sch:{
    locate:(e, ctx) => ctx.docForFile(e.file),
    fields:{version:{outside:FORMAT}, generator:{outside:FORMAT}, generator_version:{outside:FORMAT}, uuid:{outside:ID}, embedded_fonts:{outside:FORMAT}},
  },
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
      const libId = e.fields.lib_id, name = String(libId).split(":").pop();
      return [...ctx.defs.values()].find(d => d.name === name) || null;
    },
    fields:{
      lib_id:{held:(v, d) => d.name === String(v).split(":").pop()},
      power:{outside:"KiCad power symbol marker; placed power symbols become native Waffle power ports."},
      "pin_names.offset":{outside:STYLE}, "pin_names.hide":{outside:STYLE}, pin_names:{outside:STYLE},
      pin_numbers:{outside:STYLE}, exclude_from_sim:{outside:STYLE}, in_bom:{outside:STYLE}, on_board:{outside:STYLE},
      embedded_fonts:{outside:STYLE},
    },
  },
  "lib_symbols/symbol/property":{
    locate:(e, ctx, targetOf) => targetOf.get(e.parent) || null,
    fields:{
      name:{held:(v, d, e) => {
        if (["Reference", "Value", "Footprint"].includes(v)) return true;
        if (v === "Datasheet") return !e.fields.value || e.fields.value === "~" || d.parameters?.DATASHEET === e.fields.value;
        if (v === "Description" || v === "ki_description") return (d.description || "") === (e.fields.value || "");
        return Object.hasOwn(d.parameters || {}, v);
      }},
      value:{held:(v, d, e) => {
        const k = e.fields.name;
        if (k === "Reference") return d.prefix === (String(v).replace(/[?\d]+$/, "") || "U");
        if (k === "Value") return !v || d.value === String(v);
        if (k === "Footprint") return !v || d.footprintName === String(v).split(":").pop();
        if (k === "Datasheet") return !v || v === "~" || d.parameters?.DATASHEET === v;
        if (k === "Description" || k === "ki_description") return (d.description || "") === String(v ?? "");
        return d.parameters?.[k] === String(v ?? "");
      }},
      at:{outside:STYLE}, "effects.*":{outside:STYLE},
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
      if (style === 2) return null; // alternate De Morgan pin shares normal body pin (reported)
      const p = xy(e.fields.at), numStr = String(e.fields.number ?? "");
      return def.symbol.pins.find(pin => String(pin.number ?? "") === numStr && near(pin.x, p[0]) && near(pin.y, -p[1]) && (!unit || !def.symbol.parts || pin.part === unit))
        || def.symbol.pins.find(pin => String(pin.number ?? "") === numStr && near(pin.x, p[0]) && near(pin.y, -p[1])) || null;
    },
    fields:{
      electrical:{held:(v, pin) => pin.electrical === (ELECTRICAL[v] ?? 7), reason:/pin type/i},
      shape:{held:v => v === "line", reason:/pin-end artwork/i},
      at:{held:(v, pin) => near(pin.x, +v[0]) && near(pin.y, -(+v[1]))},
      length:{held:(v, pin, e, ctx, targetOf) => {
        const len = Number(v);
        if (!(len > 0) || pin.hidden) return true;
        const def = targetOf.get(e.parent);
        return def?.symbol?.shapes?.some(s => s.kind === "path" && s.points?.length === 2 &&
          ((near(s.points[0][0], pin.x) && near(s.points[0][1], pin.y)) || (near(s.points[1][0], pin.x) && near(s.points[1][1], pin.y))) &&
          near(Math.hypot(s.points[1][0] - s.points[0][0], s.points[1][1] - s.points[0][1]), len)) || false;
      }},
      hide:{held:(v, pin) => !!pin.hidden === yes(v)},
      name:{held:(v, pin) => { const want = plain(v) === "~" ? "" : plain(v); return (pin.name || "") === want; }},
      number:{held:(v, pin) => String(pin.number ?? "") === String(v ?? "")},
      "name.effects.*":{outside:STYLE}, "number.effects.*":{outside:STYLE},
    },
  },
  "lib_symbols/symbol/symbol/polyline":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => {
      const pts = ptsOf(e.fields.pts);
      return sh.kind === "path" && sh.points?.length === pts.length && pts.every((p, i) => near(sh.points[i][0], p[0]) && near(sh.points[i][1], -p[1]));
    }),
    fields:{pts:{held:(v, sh) => { const pts = ptsOf(v); return sh.kind === "path" && sh.points?.length === pts.length && pts.every((p, i) => near(sh.points[i][0], p[0]) && near(sh.points[i][1], -p[1])); }}, "stroke.*":{outside:STYLE}, "fill.*":{outside:STYLE}},
  },
  "lib_symbols/symbol/symbol/rectangle":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => rectMatch(sh, xy(e.fields.start), xy(e.fields.end))),
    fields:{
      start:{held:(v, sh, e) => rectMatch(sh, xy(v), xy(e.fields.end))},
      end:{held:(v, sh, e) => rectMatch(sh, xy(e.fields.start), xy(v))},
      "stroke.*":{outside:STYLE}, "fill.*":{outside:STYLE},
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
      "stroke.*":{outside:STYLE}, "fill.*":{outside:STYLE},
    },
  },
  "lib_symbols/symbol/symbol/arc":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => sh.kind === "path" && sh.points?.length >= 2),
    fields:{
      start:{held:(v, sh) => { const p = xy(v); return p && sh.points?.some(q => near(q[0], p[0]) && near(q[1], -p[1])); }},
      mid:{held:(v, sh) => { const p = xy(v); return p && sh.points?.some(q => near(q[0], p[0]) && near(q[1], -p[1])); }},
      end:{held:(v, sh) => { const p = xy(v); return p && sh.points?.some(q => near(q[0], p[0]) && near(q[1], -p[1])); }},
      "radius.*":{held:(v, sh) => sh.kind === "path" && sh.points?.length >= 2},
      "stroke.*":{outside:STYLE}, "fill.*":{outside:STYLE},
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
      "stroke.*":{outside:STYLE}, "fill.*":{outside:STYLE},
    },
  },
  "lib_symbols/symbol/symbol/text":{
    locate:(e, ctx, targetOf) => locateLibShape(e, targetOf.get(e.parent), sh => {
      const p = xy(e.fields.at);
      return sh.kind === "text" && sh.text === plain(e.fields.text) && p && near(sh.x, p[0]) && near(sh.y, -p[1]);
    }),
    fields:{
      text:{held:(v, sh) => sh.kind === "text" && sh.text === plain(v)},
      at:{held:(v, sh) => { const p = xy(v); return sh.kind === "text" && p && near(sh.x, p[0]) && near(sh.y, -p[1]); }},
      "effects.*":{outside:STYLE},
    },
  },

  symbol:{
    locate:(e, ctx) => {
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
    },
    fields:{
      lib_id:{held:(v, it, e, ctx) => {
        if (it.kind === "power") return true;
        return ctx.defs.get(it.def)?.name === String(v).split(":").pop();
      }},
      lib_name:{held:(v, it, e, ctx) => it.kind === "power" || ctx.defs.get(it.def)?.name === String(v).split(":").pop()},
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
  const reasonOf = (v, e) => (typeof v === "function" ? v(e) : v);
  // A dropped or inapplicable object explains every field it had. An approximated one explains only
  // the fields its reason names: "hidden power pins use named wires" says nothing about a mirror.
  const excuses = (x, f) => x.status === "dropped" || x.status === "notApplicable" ||
    (x.status === "approximated" && !!f.reason && f.reason.test(x.reason || ""));

  for (const e of entries) {
    const spec = KINDS[e.kind] || {}, r = row(e.kind);
    r.source++;
    const outside = reasonOf(spec.outside, e) || (e.parent && statusOf.get(e.parent) === "outside" ? "Part of an object outside the design." : null);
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
      const outside = s === "outside" ? "object" : reasonOf(f.outside, e);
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
