"use strict";
// Census of OrCAD Capture designs (.DSN): every stream, record and field of the file (orcad-reader.cjs), and where the
// imported model has it. See census.cjs for the contract.
//
// A placed object is found by the number its record carries, which the Import Report names, and then compared where it is
// drawn. The census works out places, colours and fonts itself from what the format descriptions say (orcad-reader.cjs).
// The Cache holds the definitions that the pages draw. A definition is compared through the parts that use it. Bytes that
// nobody can explain are fields whose names begin with "unknown"; their reason says so, and the rows count them.
const {readDesign} = require("./orcad-reader.cjs"), {references} = require("./census-report.cjs");
const {close, closeP, angleDiff, placeWaffle, HELD, lost, outside, same, ringMatch, accountRows} = require("./census-shared.cjs");

const FIXTURES = [
  {id: "orcad-beesafe", files: ["tests/fixtures/orcad/beesafe/BEESAFE.DSN"]},
  {id: "orcad-cutiepi", files: ["tests/fixtures/orcad/cutiepi/CutiePi_V2.3-20210409.DSN"]}
];
const census = files => files.flatMap(f => readDesign(f.bytes, f.name));

// ------------------------------------------------------------------ what the numbers mean
const UNIT = .254, mm = p => [p[0] * UNIT, p[1] * UNIT], DEFAULT = 48;
const PALETTE = ["#ff8080", "#ffff80", "#80ff80", "#00ff80", "#80ffff", "#0080ff", "#ff80c0", "#ff80ff", "#ff0000", "#ffff00", "#80ff00", "#00ff40", "#00ffff", "#0080c0", "#8080c0", "#ff00ff",
  "#804040", "#ff8040", "#00ff00", "#008080", "#004080", "#8080ff", "#800040", "#ff0080", "#800000", "#ff8000", "#008000", "#008040", "#0000ff", "#0000a0", "#800080", "#8000ff",
  "#400000", "#804000", "#004000", "#004040", "#000080", "#000040", "#400040", "#400080", "#000000", "#808000", "#808040", "#808080", "#408080", "#c0c0c0", "#400040", "#ffffff"];
const PENS = [.1524, .3048, .508], SLOT = {display: 10, label: 12, comment: 13, title: 14};
const PIN = {clock: 2, dot: 4, shown: 0x20, global: 0x80};
// A quarter turn counterclockwise on the page, after the mirror.
const turned = ([x, y], {rotation, mirror}) => { if (mirror) x = -x; for (let n = 0; n < rotation; n++) [x, y] = [y, -x]; return [x, y]; };
const boxOf = points => [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])), Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))];
const plainName = s => s.trim().replace(/\[(\d+)[:-](\d+)\]$/, "[$1..$2]").toUpperCase();

// ------------------------------------------------------------------ reasons
const UNKNOWN = "Nobody knows what these bytes mean: neither open-source description of the format explains them.";
const IDENTITY = "A number that joins records inside the file. What it joins is checked at the record that has it.";
const FRAME = "Says again which kind of record this is.";
const EXTENT = "The box around the drawing and its texts, which Capture works out again.";
const SOURCE = "Where on the designer's disk the library was. The design has its own copy of what it uses.";
const CHECKED = "Found and compared with its object.";
const DATE = "When the file was written. The title block shows the dates of its page.";
const COPY = "The design's own library, for Capture's editor. The pages draw the definitions of the Cache, which the census compares.";
const EMPTY = "A property without a value says nothing.";
const UNUSED = "No page uses this definition. Capture keeps what the design once used.";
const LISTING = "A list of the file's streams, which the census reads one by one.";
const COUNTER = "The next number Capture would give. Waffle finds the next free one.";

// ------------------------------------------------------------------ the model beside the source
const KIND = {"Page/wire": "Wire", "Page/bus": "Bus", "Page/part": "Part", "Page/block": "Hierarchical block", "Page/power symbol": "Power symbol", "Page/off-page connector": "Off-page connector", "Page/port": "Port",
  "Page/title block": "Title block", "Page/graphic": "Drawing", "Page/check mark": "Check mark", "Page/bus entry": "Bus entry", "Page": "Page settings"};
const ITEM = {"Page/wire": "wire", "Page/bus": "bus", "Page/part": "part", "Page/block": "sheetsymbol", "Page/power symbol": "power", "Page/off-page connector": "offsheet", "Page/port": "port"};
const ancestors = e => { const out = []; for (let p = e; p; p = p.extra.parent) out.push(p); return out; };

function buildContext(entries, imported) {
  const {model, report} = imported, docs = new Map(model.documents.map(d => [d.name, d])), defs = new Map(model.library.map(d => [d.id, d]));
  const by = kind => entries.filter(e => e.kind === kind), rows = new Map(), itemOf = new Map();
  const items = new Map(model.documents.flatMap(d => d.items).map(i => [i.id, i]));
  for (const k of report.kinds) for (const r of references(k)) rows.set(r.object, {status: r.status || k.status, reason: r.reason || k.reason || ""});
  for (const k of report.modelObjects || []) for (const r of references(k)) if (items.has(r.id)) { if (!itemOf.has(r.object)) itemOf.set(r.object, []); itemOf.get(r.object).push(items.get(r.id)); }
  const fonts = by("Font").map(e => e.fields), slots = new Map(by("Default font").map(e => [e.fields.slot, e.fields.font]));
  const ctx = {entries, by, model, docs, defs, rows, itemOf, fonts, slots, claimed: new Set(), names: new Map(), notes: model.importNotes || model.notes || []};
  // The name that the Import Report has for a source object.
  const occurrence = new Map(by("Occurrences/part").map(e => [e.fields.object, e.fields]));
  ctx.refOf = e => { const o = occurrence.get(e.fields.id); return o?.designator || o?.reference || e.fields.reference; };
  for (const page of by("Page")) {
    const count = {};
    for (const e of page.extra.kids) {
      const f = e.fields, n = count[e.kind] = (count[e.kind] || 0) + 1, kind = KIND[e.kind];
      const short = {rectangle: "rect", picture: "bitmap", "embedded object": "ole"}, drawn = e.extra.kids[0]?.extra.kids[0]?.extra.drawing;
      if (kind) ctx.names.set(e, page.fields.name + "/" + kind + " " + (kind === "Drawing" ? (short[drawn] || drawn) + " " + n : kind === "Check mark" ? n : kind === "Bus entry" ? [f.x1, f.y1].join()
        : ["Wire", "Bus", "Title block"].includes(kind) ? f.id : (/Part|block/.test(kind) ? ctx.refOf(e) : spelled(ctx, f.name || f.symbol)) + " " + f.id));
    }
    ctx.names.set(page, page.fields.name + "/Page settings");
  }
  const keyOf = (library, name) => library + "\0" + name, add = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  // The placed objects that draw a definition of the Cache.
  ctx.users = new Map();
  const packages = new Map(by("Cache/package").map(e => [keyOf(e.fields.library, e.fields.name), e]));
  for (const e of entries) if (e.fields.symbol && e.extra.parent?.kind === "Page") {
    const {library, symbol} = e.fields, pack = packages.get(keyOf(library, e.fields.package)), view = symbol.slice(symbol.lastIndexOf("."));
    for (const name of new Set([symbol, ...(pack?.extra.devices.map(d => d.fields.cell + view) || [])])) add(ctx.users, keyOf(library, name), e);
    if (pack) add(ctx.users, pack, e);
  }
  ctx.packageOf = part => packages.get(keyOf(part.fields.library, part.fields.package));
  ctx.usersOf = definition => ctx.users.get(definition) || ctx.users.get(keyOf(definition.fields.library, definition.fields.name)) || [];
  ctx.symbols = new Map(entries.filter(e => /^Cache\/[^/]* (view|symbol)$/.test(e.kind)).map(e => [keyOf(e.fields.library, e.fields.name), e]));
  ctx.symbolOf = e => ctx.symbols.get(keyOf(e.fields.library, e.fields.symbol));
  ctx.owner = e => ancestors(e).find(p => ctx.names.has(p)) || null;
  ctx.definition = e => ancestors(e).find(p => /^Cache\/[^/]+$/.test(p.kind)) || null;
  ctx.docOf = e => docs.get(ancestors(e).find(p => p.kind === "Page")?.fields.name);
  ctx.items = e => itemOf.get(ctx.names.get(e)) || [];
  ctx.item = e => ctx.items(e).find(i => i.kind === ITEM[e.kind]) || null;
  ctx.defOf = part => defs.get(ctx.item(part)?.def);
  // The library definitions that a definition of the Cache became.
  ctx.defsOf = definition => [...new Set(ctx.usersOf(definition).map(ctx.defOf).filter(Boolean))];
  return ctx;
}
// The Import Report writes a net's name as it was first spelled, so the census looks it up that way.
const spelled = (ctx, name) => { for (const object of ctx.rows.keys()) { const m = /^.*?\/(?:Power symbol|Off-page connector|Port) (.*) \d+$/.exec(object); if (m && plainName(m[1]) === plainName(name)) return m[1]; } return name; };

// ------------------------------------------------------------------ drawings and texts
const usual = (value, why = "the importer takes the usual value for granted") => v => v === value ? HELD : lost(why + ": " + v);
const held = () => HELD, reserved = v => v === 0 ? outside("A word that is zero in every known file.") : lost("a reserved word is not zero");
const paints = t => t.list.map(s => s.schPaint || {});
// A colour number against the ink of a drawing. 48 is the default, which Waffle's own colour stands for.
const inked = (index, paint) => index === DEFAULT ? paint.ink ? lost("it has the colour " + paint.ink + " and the source none") : HELD : same(PALETTE[index], paint.ink, "the colour");
function fontHeld(ctx, index, slot, paint) {
  const row = ctx.fonts[(index || ctx.slots.get(slot) || 1) - 1], size = Math.abs(row.height) * UNIT;
  if (row.strikeOut) return lost("it is struck out");
  return paint.family === row.face && close(paint.size, size) && !!paint.bold === row.weight >= 600 && !!paint.italic === !!row.italic && !!paint.underline === !!row.underline ? HELD
    : lost("the font is " + JSON.stringify([paint.family, paint.size, paint.bold, paint.italic, paint.underline]) + ", source " + JSON.stringify(row));
}
// Where a text of 10 by 4 stands that has this paint. OrCAD holds a text by the top left corner of its box.
function textBox(paint, angle) {
  const x = {left: 0, center: -5, right: -10}[paint.align || "left"], y = {top: 0, middle: -2, bottom: -4, alphabetic: -4}[paint.baseline || "alphabetic"];
  return boxOf([[x, y], [x + 10, y], [x + 10, y + 4], [x, y + 4]].map(p => placeWaffle({x: 0, y: 0, angle}, p)));
}
const cornerHeld = (paint, angle, rotation) => angleDiff(angle, rotation * 270) < .01 && closeP(textBox(paint, angle), [0, 0], 1e-6) ? HELD : lost("the text is turned by " + angle + " and held by " + paint.align + " " + paint.baseline);

// The shapes of `list` that are this drawing, at the place that `place` gives. Lines of one text are one shape each.
function shapesOf(e, list, place) {
  const f = e.fields, at = (x, y) => mm(place([x, y])), paths = list.filter(s => s.points), drawing = e.extra.drawing;
  const ring = pts => paths.find(s => s.closed && !s.ellipse && s.points.length === pts.length + 1 && pts.every((p, n) => closeP(s.points[n], p)));
  const line = pts => paths.find(s => !s.closed && !s.ellipse && s.points.length === pts.length && pts.every((p, n) => closeP(s.points[n], p)));
  const wrap = s => s ? [s] : null, a = at(f.x1, f.y1), b = at(f.x2, f.y2);
  if (drawing === "line") return wrap(line([a, b]));
  if (drawing === "rectangle") return wrap(ring([a, at(f.x2, f.y1), b, at(f.x1, f.y2)]));
  if (drawing === "polygon") return wrap(ring(f.points.map(p => at(...p))));
  if (drawing === "polyline") return wrap(line(f.points.map(p => at(...p))));
  if (drawing === "bezier") return wrap(paths.find(s => s.bezier && closeP(s.points[0], at(...f.points[0])) && s.bezier.controlPoints.length === f.points.length &&
    s.bezier.controlPoints.every((p, n) => closeP([p[0] + s.points[0][0], p[1] + s.points[0][1]], at(...f.points[n])))));
  if (drawing === "ellipse" || drawing === "arc") {
    const c = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], r = [Math.abs(b[0] - a[0]) / 2, Math.abs(b[1] - a[1]) / 2], on = p => close(Math.hypot((p[0] - c[0]) / r[0], (p[1] - c[1]) / r[1]), 1, 2e-3);
    if (drawing === "ellipse") return wrap(paths.find(s => s.closed && s.ellipse && s.points.every(on) && ringMatch(s.points.map(p => p), [[c[0] + r[0], c[1]]])));
    // Its ends lie on the rays to the two points the file gives; it runs counterclockwise from the first.
    const ray = (x, y) => { const p = at(x, y); return Math.atan2((p[1] - c[1]) / r[1], (p[0] - c[0]) / r[0]) * 180 / Math.PI; }, angle = p => Math.atan2((p[1] - c[1]) / r[1], (p[0] - c[0]) / r[0]) * 180 / Math.PI;
    return wrap(paths.find(s => !s.closed && s.ellipse && s.points.every(on) && angleDiff(angle(s.points[0]), ray(f.startX, f.startY)) < .1 && angleDiff(angle(s.points.at(-1)), ray(f.stopX, f.stopY)) < .1 && s.ellipse.sweep < 0));
  }
  if (drawing === "text") {
    const wanted = f.text.split(/\r?\n/).filter(t => t.trim()), lines = wanted.map((t, n) => list.find(s => s.text === t && (n || closeP([s.x, s.y], at(f.x, f.y)))));
    return lines.every(Boolean) ? lines : null;
  }
  if (drawing === "picture") return wrap(list.find(s => s.kind === "image" && closeP([s.x, s.y], [Math.min(a[0], b[0]), Math.min(a[1], b[1])])));
  return null;
}
// Where the drawings of an entry are: each list is the symbol of one definition, or the drawings of a sheet.
function surfaces(e, ctx) {
  const definition = ctx.definition(e), graphic = ancestors(e).find(p => p.kind === "Page/graphic");
  if (graphic) return [{list: ctx.items(graphic), place: p => p, color: graphic.fields.color, rotation: graphic.fields.rotation}];
  if (definition.kind === "Cache/part view") return ctx.defsOf(definition).map(d => ({list: d.symbol.shapes, place: p => p, color: definition.fields.color, rotation: 0}));
  return ctx.usersOf(definition).map(u => { const f = definition.fields, b = boxOf([turned([f.x1, f.y1], u.fields), turned([f.x2, f.y2], u.fields)]);
    return {list: ctx.items(u), place: p => { const q = turned(p, u.fields); return [q[0] + u.fields.x - b[0], q[1] + u.fields.y - b[1]]; }, color: DEFAULT, rotation: u.fields.rotation}; });
}
const offsetOf = e => ancestors(e).filter(p => p.extra.drawing === "group").reduce((at, p) => [at[0] + p.fields.x, at[1] + p.fields.y], [0, 0]);
function findDrawing(e, ctx) {
  const shift = offsetOf(e), all = surfaces(e, ctx), list = [];
  for (const s of all) { const found = shapesOf(e, s.list.filter(i => !ctx.claimed.has(i)), ([x, y]) => s.place([x + shift[0], y + shift[1]])); if (!found) return {missing: "not drawn at its place"}; for (const i of found) ctx.claimed.add(i); list.push(...found); }
  return all.length ? {...all[0], list} : null;
}
const every = (t, test) => { for (const s of t.list) { const r = test(s, s.schPaint || {}); if (!r.held) return r; } return HELD; };
const GEOMETRY = Object.fromEntries("x1 y1 x2 y2 startX startY stopX stopY points".split(" ").map(k => [k, held]));
const DRAWING = {
  find: findDrawing,
  fields: {
    ...GEOMETRY,
    style: v => v === 0 || v === 5 ? HELD : lost("dashes"),
    width: (v, e, ctx, t) => every(t, s => close(s.width, PENS[v === 3 ? 0 : v]) ? HELD : lost("the line is " + s.width + " wide")),
    fill: (v, e, ctx, t) => v === 2 ? {...lost("hatched"), told: /hatched fill is left out/} : every(t, (s, paint) => !!s.fill !== (v === 0) ? lost("filled: " + s.fill) : v === 0 && (t.color === DEFAULT || paint.fill !== PALETTE[t.color]) ? lost("the fill is not in the line's colour") : HELD),
    hatch: (v, e) => e.fields.fill === 2 ? {...lost("hatched"), told: /hatched fill is left out/} : outside("The pattern of a hatched fill. This drawing has none.")
  },
  told: {style: /dash style is drawn as a solid line/, fill: /fill is drawn in the colour of the symbol's body/}
};
const TEXT = {
  find: findDrawing,
  fields: {
    x1: held, y1: held, x: held, y: held, text: held,
    // The box is as high as its lines, unless Capture breaks them to fit it.
    x2: (v, e, ctx, t) => textFits(e, ctx, t), y2: (v, e, ctx, t) => textFits(e, ctx, t),
    font: (v, e, ctx, t) => every(t, (s, paint) => { const r = fontHeld(ctx, v, SLOT.comment, paint); return r.held ? cornerHeld(paint, paint.angle + (s.angle && s.kind === "label" ? s.angle : 0), t.rotation) : r; })
  },
  told: {font: /struck out/, x2: /breaks a long text/, y2: /breaks a long text/}, outside: {unknownHighFont: UNKNOWN}
};
function textFits(e, ctx, t) {
  const f = e.fields, high = Math.abs(t.rotation % 2 ? f.x2 - f.x1 : f.y2 - f.y1), size = Math.abs(ctx.fonts[f.font - 1].height);
  return high < (f.text.split(/\r?\n/).length + .6) * size * 1.15 ? HELD : lost("the box is " + high + " high, and the text " + size);
}

// ------------------------------------------------------------------ shown texts of placed objects
// A text that is not shown has no place, font or colour.
const shown = fn => (v, e, ctx, t) => e.fields.mode === 0 ? outside("The text is not shown.") : fn(v, e, ctx, t);
function displayOf(e, ctx) {
  const part = e.extra.parent, item = ctx.item(part), name = e.fields.name, role = {"Part Reference": "ref", Reference: "ref", Value: "value"}[name];
  if (!item) return null;
  const visible = role ? item[{ref: "showRef", value: "showValue"}[role]] : item.paramShow?.[name] === true, paint = role ? item.schPaint?.[role] : item.schPaint?.parameters?.[name];
  if (e.fields.mode === 0) return visible ? {missing: "it is shown"} : {item};
  return visible && paint ? {item, paint, at: role ? item[role + "At"] : paint.at} : {missing: "the text is not shown"};
}
const along = axis => (v, e, ctx, t) => { const p = e.extra.parent.fields, at = placeWaffle(t.item, t.at); return close(at[axis], [p.x + e.fields.x, p.y + e.fields.y][axis] * UNIT) ? HELD : lost("the text is at " + at); };
const modeHeld = (v, e, ctx, t) => v === 3 ? {...lost("the value is shown"), told: /shows only the name of/} : same(v === 1 || !v ? undefined : e.fields.name, t.paint?.caption, "the name before it");
const PART_DISPLAY = {
  find: displayOf,
  fields: {name: held, x: shown(along(0)), y: shown(along(1)), mode: modeHeld,
    font: shown((v, e, ctx, t) => fontHeld(ctx, v, SLOT.display, t.paint)), color: shown((v, e, ctx, t) => inked(v, t.paint)),
    rotation: shown((v, e, ctx, t) => cornerHeld(t.paint, t.paint.angle + (t.item.angle || 0), v))},
  told: {font: /struck out/}, outside: {unknownByte: UNKNOWN}
};
// What a title block shows that is no property of it: [text, or the time of a date].
function builtIn(e, ctx, name) {
  const block = e.extra.parent, page = block.extra.parent.fields, schematic = ctx.by("Schematic").find(s => s.extra.pages.includes(page.name));
  return {"Page Size": page.sizeName, "Page Name": page.name, "Schematic Name": schematic?.fields.name, "Page Count": block.fields.pageCount || schematic?.extra.pages.length, "Page Number": block.fields.pageNumber || undefined,
    "Page Create Date": new Date(page.created * 1000).getUTCFullYear(), "Page Modify Date": new Date(page.modified * 1000).getUTCFullYear()}[name];
}
const TITLE_DISPLAY = {
  find: (e, ctx) => {
    if (!e.fields.mode) return {};
    const block = e.extra.parent.fields, at = mm([block.x + e.fields.x, block.y + e.fields.y]), item = ctx.items(e.extra.parent).find(i => i.kind === "label" && closeP([i.x, i.y], at));
    return item ? {item, paint: item.schPaint} : valueless(e) ? {empty: true} : {missing: "no text at " + at};
  },
  fields: {name: (v, e, ctx, t) => { const own = e.extra.parent.extra.props.get(v)?.trim() || String(builtIn(e, ctx, v) ?? ""); return t.empty || !own || t.item.text.includes(own) ? HELD : lost("it says " + t.item.text); },
    x: held, y: held, mode: (v, e, ctx, t) => t.empty || (v > 1) === t.item.text.startsWith(e.fields.name) ? HELD : lost("it says " + t.item.text),
    font: shown((v, e, ctx, t) => t.empty ? HELD : fontHeld(ctx, v, SLOT.display, t.paint)), color: shown((v, e, ctx, t) => t.empty ? HELD : inked(v, t.paint)), rotation: shown((v, e, ctx, t) => t.empty ? HELD : cornerHeld(t.paint, t.paint.angle, v))},
  told: {font: /struck out/}, outside: {unknownByte: UNKNOWN}
};
const valueless = e => e.fields.mode !== 2 && e.extra.parent.extra.props.has(e.fields.name) && !e.extra.parent.extra.props.get(e.fields.name).trim();

// ------------------------------------------------------------------ properties
const nonempty = e => !!e.fields.value.trim();
const libraryValue = (e, ctx) => ctx.symbolOf(e.extra.parent)?.extra.props.get(e.fields.name)?.trim();
const PART_PROPERTY = {
  find: (e, ctx) => {
    const item = ctx.item(e.extra.parent), def = ctx.defOf(e.extra.parent), name = e.fields.name, value = e.fields.value.trim();
    if (!item) return null;
    if (name === "Value" && value === item.value) return {item};
    return (name === "PCB Footprint" ? def.footprintName === value : (item.parameters?.[name] ?? def.parameters?.[name]) === value) ? {item} : {missing: name + " is " + JSON.stringify(item.parameters?.[name])};
  }, fields: {name: held, value: held}
};
const VIEW_PROPERTY = {
  find: (e, ctx) => {
    const defs = ctx.defsOf(e.extra.parent), {name} = e.fields, value = e.fields.value.trim(), users = ctx.usersOf(e.extra.parent);
    // A part's own footprint stands in place of the library's.
    const has = d => name === "PCB Footprint" ? d.footprintName === value || users.filter(u => ctx.defOf(u) === d).every(u => u.extra.props.get(name)?.trim()) : d.parameters[name] === value;
    return defs.every(has) ? {defs} : {missing: "not a parameter of the library part"};
  }, fields: {name: held, value: held}
};

// ------------------------------------------------------------------ pins
// The sections of the packages that draw a view, and the definitions they became: {def, number, part}.
function pinsOf(e, ctx) {
  const view = ctx.definition(e), cell = view.fields.name.slice(0, view.fields.name.lastIndexOf(".")), at = e.extra.position, out = [];
  for (const user of ctx.usersOf(view)) {
    const pack = ctx.packageOf(user), def = ctx.defOf(user); if (!def) continue;
    const devices = pack?.extra.devices || [];
    (devices.length ? devices : [null]).forEach((d, n) => {
      if (d && d.fields.cell !== cell) return;
      const slot = d?.extra.pins[at - 1]?.fields; if (slot?.ignored) return;
      const number = ownNumber(user, at, ctx) || slot?.number, pin = def.symbol.pins.find(p => (!number || p.number === number) && (devices.length < 2 || p.part === n + 1) && (number || plainName(p.name || "") === plainName(e.fields.name)));
      out.push({def, pin, slot, user});
    });
  }
  return out;
}
const ownNumber = (part, at, ctx) => { const o = ctx.by("Occurrences/part").find(o => o.fields.object === part.fields.id); return o?.extra.kids.find(p => p.kind === "Occurrences/part/pin" && p.fields.position === at - 1)?.extra.props.get("Number"); };
const eachPin = test => (v, e, ctx, t) => { for (const p of t.pins) { const r = test(v, p.pin, e, p); if (r !== true) return lost(typeof r === "string" ? r : "the pin has " + JSON.stringify(p.pin).slice(0, 120)); } return HELD; };
const isShown = e => !!(e.fields.shape & PIN.shown);
const tip = axis => eachPin((v, pin, e) => !isShown(e) || close([pin.x, pin.y][axis], v * UNIT) || "the pin ends at " + [pin.x, pin.y]);
const inner = eachPin((v, pin, e) => !isShown(e) || close(pin.length, Math.hypot(e.fields.startX - e.fields.hotX, e.fields.startY - e.fields.hotY) * UNIT) || "the pin is " + pin.length + " long");
const VIEW_PIN = {
  find: (e, ctx) => { const pins = pinsOf(e, ctx); return !pins.length ? null : pins.every(p => p.pin) ? {pins} : {missing: "no pin with its number"}; },
  fields: {
    name: eachPin((v, pin) => plainName(pin.name || "") === plainName(v)), hotX: tip(0), hotY: tip(1), startX: inner, startY: inner,
    // Bit 0 says that the pin is long, which its two points say too.
    shape: eachPin((v, pin) => (v & ~(1 | PIN.clock | PIN.dot | PIN.shown | PIN.global)) ? "a pin shape that is not known: " + v : !!pin.clock === !!(v & PIN.clock) && !!pin.inverted === !!(v & PIN.dot) && !!pin.hidden === !(v & PIN.shown)),
    // A hidden power pin that is not global joins nothing, so it is not a power pin here.
    type: eachPin((v, pin, e) => pin.electrical === (v === 7 && !isShown(e) && !(e.fields.shape & PIN.global) ? 4 : v))
  },
  outside: {unknownWord: UNKNOWN, unknownA: UNKNOWN, unknownB: UNKNOWN, unknownC: UNKNOWN, typeEcho: FRAME}
};
const OWN_PLACES = /names and numbers of its pins are at Waffle's own places/;
const hides = (pin, name) => name === "Name" ? !!pin.hideName : !!pin.hideNumber;
const PIN_DISPLAY = {
  // A placed pin that says something else than its symbol stands in place of it.
  find: (e, ctx) => {
    const owner = e.extra.parent, {name, mode} = e.fields;
    const pins = owner.kind === "Page/part/pin" ? [placedPin(owner, ctx)] : pinsOf(owner, ctx).filter(p => !p.user.extra.pins.find(q => q?.fields.ordinal === owner.extra.position)?.extra.kids.some(k => k.kind === "Page/part/pin/display")).map(p => p.pin);
    return mode || pins.every(p => p && hides(p, name)) ? {pins} : {missing: "the pin's " + name.toLowerCase() + " is shown"};
  },
  fields: {name: held, mode: held, ...Object.fromEntries("x y font color rotation".split(" ").map(k => [k, shown(() => lost("Waffle places it"))]))},
  told: () => OWN_PLACES, outside: {unknownByte: UNKNOWN}
};
// The report names the properties that are not kept.
const PIN_PROPERTY = {find: e => ({missing: "a pin has no properties"}), toldKind: /properties of its pins are not kept/, told: () => /properties of its pins are not kept/, fields: {name: () => lost("a pin has no properties"), value: () => lost("a pin has no properties")}};
// The model's pin for a pin on the page.
function placedPin(e, ctx) {
  const part = e.extra.parent, def = ctx.defOf(part), pack = ctx.packageOf(part), section = pack?.extra.devices[part.fields.section], number = ownNumber(part, e.fields.ordinal, ctx) || section?.extra.pins[e.fields.ordinal - 1]?.fields.number;
  return def?.symbol.pins.find(p => p.number === number && (!p.part || p.part === part.fields.section + 1)) || null;
}
const itemsAt = (ctx, e, at, kinds) => ctx.docOf(e).items.filter(i => kinds.includes(i.kind) && (i.points ? i.points.some(p => closeP(p, at)) : closeP([i.x, i.y], at)));
const PLACED_PIN = {
  find: (e, ctx) => {
    const pin = placedPin(e, ctx), item = ctx.item(e.extra.parent), at = mm([e.fields.x, e.fields.y]);
    if (!pin) return {missing: "no pin with its number"};
    return pin.hidden || closeP(placeWaffle(item, [pin.x, pin.y]), at) ? {pin, item, at} : {missing: "the pin is at " + placeWaffle(item, [pin.x, pin.y])};
  },
  fields: {
    ordinal: held, x: held, y: held,
    wire: (v, e, ctx, t) => v === 0 || v === 0xffffffff || itemsAt(ctx, e, t.at, ["wire", "bus"]).length ? HELD : lost("no wire ends at it"),
    // A wired pin takes its net from the wire. Another one is named by what is on it: a label, a symbol, or a pin.
    net: (v, e, ctx, t) => {
      const names = ancestors(e).at(-1).extra.kids.filter(k => k.kind === "Page/net name" && k.fields.net === v).map(k => plainName(k.fields.name));
      if (!v || e.fields.wire && e.fields.wire !== 0xffffffff || !names.length) return outside(IDENTITY);
      return t.pin.hidden ? names.includes(plainName(t.pin.name)) ? HELD : lost("a hidden pin of another name") : itemsAt(ctx, e, t.at, ["netlabel", "power", "port", "offsheet"]).some(i => names.includes(plainName(i.text))) || touching(e, ctx, t) ? HELD : lost("nothing on the pin names " + names);
    },
    // A mark on a pin with a wire says nothing.
    flagged: (v, e, ctx, t) => !v || e.fields.wire || e.fields.net ? HELD : itemsAt(ctx, e, t.at, ["noerc"]).length ? HELD : lost("no mark on the pin")
  }
};
const touching = (e, ctx, t) => ctx.entries.some(k => k.kind === "Page/part/pin" && k !== e && k.extra.parent.extra.parent === e.extra.parent.extra.parent && k.fields.x === e.fields.x && k.fields.y === e.fields.y);

// ------------------------------------------------------------------ wires, connectors, parts
const WIRE = {
  find: (e, ctx) => { const item = ctx.item(e), f = e.fields; return item && closeP(item.points[0], mm([f.x1, f.y1])) && closeP(item.points.at(-1), mm([f.x2, f.y2])) ? {item, paint: item.schPaint || {}} : {missing: "no wire between its ends"}; },
  fields: {
    x1: held, y1: held, x2: held, y2: held, color: (v, e, ctx, t) => inked(v, t.paint), width: (v, e, ctx, t) => same(v === 3 ? undefined : PENS[v], t.paint.width, "the width"), style: v => v === 0 || v === 5 ? HELD : lost("dashes"),
    dots: (v, e, ctx, t) => t.item.points.every((p, n) => !(v >> n & 1) || itemsAt(ctx, e, p, ["junction"]).length) ? HELD : lost("no junction at its end")
  },
  outside: {id: IDENTITY, net: IDENTITY}, told: {style: /dash style is drawn as a solid line/}
};
const LABEL = {
  find: (e, ctx) => {
    const wire = e.extra.parent, items = ctx.items(wire).filter(i => i.kind === "netlabel"), item = items[wire.extra.kids.filter(k => k.kind === e.kind).indexOf(e)];
    return item && plainName(item.text) === plainName(e.fields.text) ? {item, paint: item.schPaint} : {missing: "no label with its name"};
  },
  fields: {x: (v, e, ctx, t) => close(t.item.x, v * UNIT) ? HELD : lost("it is at " + t.item.x), y: (v, e, ctx, t) => close(t.item.y, v * UNIT) ? HELD : lost("it is at " + t.item.y), text: held,
    color: (v, e, ctx, t) => inked(v, t.paint), rotation: (v, e, ctx, t) => angleDiff(t.item.angle + t.paint.angle, v * 270) < .01 ? HELD : lost("it is turned by " + t.item.angle), font: (v, e, ctx, t) => fontHeld(ctx, v, SLOT.label, t.paint)},
  outside: {unknownHighFont: UNKNOWN}, told: {font: /struck out/}
};
const OWN = /drawn with Waffle's own symbol/;
// The way a connector points: from its pin to the middle of its symbol.
function direction(e, ctx) {
  const s = ctx.symbolOf(e), pin = s.extra.pins.find(Boolean).fields, a = turned([pin.hotX, pin.hotY], e.fields), b = turned([(s.fields.x1 + s.fields.x2) / 2, (s.fields.y1 + s.fields.y2) / 2], e.fields), d = [b[0] - a[0], b[1] - a[1]];
  return Math.abs(d[0]) >= Math.abs(d[1]) ? d[0] < 0 ? 180 : 0 : d[1] < 0 ? 270 : 90;
}
const points = (v, e, ctx, t) => angleDiff(t.item.kind === "power" ? -90 * t.item.direction : t.item.angle, direction(e, ctx)) < .01 ? HELD : lost("it points another way");
const CONNECTOR = {
  find: (e, ctx) => { const item = ctx.item(e); return item && plainName(item.text) === plainName(e.fields.name || e.fields.symbol) ? {item} : {missing: "no symbol with its name"}; },
  fields: {
    // A power symbol without a display of its name does not show it.
    name: (v, e, ctx, t) => t.item.kind !== "power" || !!t.item.showName === e.extra.kids.some(k => k.kind.endsWith("/display") && k.fields.mode) ? HELD : lost("its name is " + (t.item.showName ? "" : "not ") + "shown"),
    rotation: points, mirror: points, color: v => v === DEFAULT ? HELD : lost("no colour"), unusedTransform: reserved,
    // Its record names its wire, and it is at an end of that. Without one it is where its pin is.
    wire: (v, e, ctx, t) => !v || ctx.items(e.extra.parent.extra.kids.find(k => /wire|bus$/.test(k.kind) && k.fields.id === v)).some(w => w.points?.some(p => closeP(p, [t.item.x, t.item.y]))) ? HELD : lost("it is not at its wire"),
    x: (v, e, ctx, t) => near(e, t) ? HELD : lost("it is at " + [t.item.x, t.item.y]), y: (v, e, ctx, t) => near(e, t) ? HELD : lost("it is at " + [t.item.x, t.item.y]),
    symbol: () => lost("Waffle draws its own"), type: (v, e, ctx, t) => same(["input", "bidirectional", "output"][v], t.item.io, "the pin type"), onBus: v => outside("Whether its wire is a bus, which the wire says.")
  },
  outside: {library: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}, told: {symbol: OWN, color: OWN, type: /pin type is not kept/}
};
// Its own place is a corner of its box, which has the size of its symbol.
const near = (e, t) => Math.hypot(t.item.x - e.fields.x * UNIT, t.item.y - e.fields.y * UNIT) < 50 * UNIT;
const CONNECTOR_DISPLAY = {
  find: (e, ctx) => { const item = ctx.item(e.extra.parent); return item && {item}; },
  fields: {name: v => same("Name", v, "the text"), mode: v => v < 2 ? HELD : lost("the name of the property"), ...Object.fromEntries("x y font color rotation".split(" ").map(k => [k, shown(() => lost("Waffle places it"))]))},
  told: () => OWN, outside: {unknownByte: UNKNOWN}
};
const PART = {
  find: (e, ctx) => { const item = ctx.item(e); return item && item.ref === ctx.refOf(e) ? {item, def: ctx.defOf(e)} : {missing: "no part with its designator"}; },
  fields: {
    reference: held, value: (v, e, ctx, t) => same(v, t.item.value, "the value"), symbol: (v, e, ctx, t) => t.def.symbol.pins.length || t.def.symbol.shapes.length ? HELD : lost("nothing is drawn"),
    package: (v, e, ctx, t) => same(v, t.def.name, "the library part"), section: (v, e, ctx, t) => same(t.def.symbol.parts ? v + 1 : undefined, t.item.unit, "the unit"),
    rotation: (v, e, ctx, t) => angleDiff(t.item.angle, v * 270) < .01 ? HELD : lost("turned by " + t.item.angle), mirror: (v, e, ctx, t) => !!t.item.mirror === !!v ? HELD : lost("mirrored: " + t.item.mirror),
    x: (v, e, ctx, t) => corner(0, e, ctx, t), y: (v, e, ctx, t) => corner(1, e, ctx, t), color: v => v === DEFAULT ? HELD : lost("no colour"), unusedTransform: reserved,
    contentsView: inside,
    primitiveWord: v => v & 0x8000 ? lost("its power pins are hidden") : outside("Whether Capture looks inside the part for more parts. There is nothing inside it.")
  },
  outside: {name: IDENTITY, library: SOURCE, contentsLibrary: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN},
  told: {color: /colour is not kept/, primitiveWord: /shows its power pins/}
};
// A placed object's own place is the top left corner of its symbol's box, which counts in whole grid steps.
function corner(axis, e, ctx, t) {
  const s = ctx.symbolOf(e).fields, up = v => Math.ceil(v / 10) * 10, b = boxOf([turned([s.x1, s.y1], e.fields), turned([s.x1 + up(s.x2 - s.x1), s.y1 + up(s.y2 - s.y1)], e.fields)]), model = [t.item.x / UNIT + b[0], t.item.y / UNIT + b[1]][axis], own = [e.fields.x, e.fields.y][axis];
  return close(model, own, 10) ? HELD : lost("its box is at " + model + ", source " + own);
}

// A part can have a schematic inside. A name that no schematic of the design has is left over from the library.
function inside(v, e, ctx) { return ctx.by("Schematic").some(s => v && s.fields.name.toUpperCase() === v.toUpperCase()) ? lost("the schematic inside the part") : outside("The name of a schematic inside the part, which the design does not have."); }

// ------------------------------------------------------------------ definitions
const VIEW = {
  find: (e, ctx) => { const defs = ctx.defsOf(e); return defs.length ? {defs} : null; },
  fields: {
    name: held, color: usual(DEFAULT), prefix: (v, e, ctx, t) => t.defs.every(d => !v || d.prefix === v || ctx.by("Cache/package").some(p => p.fields.prefix === d.prefix)) ? HELD : lost("the prefix is " + t.defs[0].prefix),
    value: (v, e, ctx, t) => !v || t.defs.every(d => d.value === v) ? HELD : lost("the value is " + t.defs[0].value), contentsView: inside,
    flags: (v, e, ctx, t) => t.defs.every(d => d.symbol.pins.every(p => (v & 1 || p.hideName) && (!(v & 4) || p.hideNumber))) ? v & ~0x3f ? lost("unknown flags " + v) : v & 2 || !(v & 1) || !upright(e) ? HELD : lost("names along upright pins") : lost("pin names or numbers are shown")
  },
  outside: {library: SOURCE, contentsLibrary: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT}, told: {flags: /names of its upright pins are turned/}
};
const upright = e => e.extra.pins.some(p => p && isShown(p) && p.fields.startX === p.fields.hotX && p.fields.startY !== p.fields.hotY);
const PACKAGE = {
  find: VIEW.find,
  fields: {name: (v, e, ctx, t) => t.defs.every(d => d.name === v) ? HELD : lost("called " + t.defs[0].name), prefix: (v, e, ctx, t) => t.defs.every(d => d.prefix === v) ? HELD : lost("the prefix is " + t.defs[0].prefix), pcbLibrary: usual(""),
    // A part's own footprint, or that of its symbol, stands in place of the package's.
    footprint: (v, e, ctx, t) => !v || t.defs.every(d => d.footprintName === v || ctx.usersOf(e).filter(u => ctx.defOf(u) === d).every(u => u.extra.props.get("PCB Footprint")?.trim() || ctx.symbolOf(u)?.extra.props.get("PCB Footprint")?.trim())) ? HELD : lost("the footprint is " + t.defs[0].footprintName)},
  outside: {library: SOURCE, id: IDENTITY}
};
const SECTION = {
  find: (e, ctx) => { const defs = ctx.defsOf(e.extra.parent), sections = e.extra.parent.extra.devices.length; return !defs.length ? null : defs.every(d => sections < 2 || d.symbol.parts === sections) ? {defs} : {missing: "another number of units"}; },
  fields: {cell: held, unit: (v, e) => v === "" || v === String.fromCharCode(65 + e.extra.index) ? HELD : lost("Waffle calls it by a letter")}, told: {unit: /units are called A, B, C/}
};
const SECTION_PIN = {
  find: (e, ctx) => {
    const section = e.extra.parent, pack = section.extra.parent, defs = ctx.defsOf(pack), part = pack.extra.devices.length > 1 ? section.extra.index + 1 : undefined, f = e.fields;
    const view = ctx.symbols.get(pack.fields.library + "\0" + section.fields.cell + ".Normal"), pins = defs.map(d => d.symbol.pins.find(p => p.number === f.number && p.part === part));
    if (!defs.length) return null;
    if (view && !view.extra.pins[e.extra.position - 1]) return {pins: [], empty: true};
    return f.ignored ? pins.some(Boolean) ? {missing: "an ignored pin is there"} : {pins: []} : pins.every(Boolean) || !f.number ? {pins} : {missing: "no pin " + f.number};
  },
  fields: {number: held, ignored: held, group: (v, e, ctx, t) => t.pins.every(p => (p?.swapGroup || "") === (v && v !== 127 ? String(v) : "")) ? HELD : lost("another swap group")}
};

// ------------------------------------------------------------------ pages
const ZONES = /zones around its border/, BORDER = /own border lines, grid/;
const PAGE = {
  find: (e, ctx) => { const doc = ctx.docOf(e); return doc ? {doc} : {missing: "no sheet with its name"}; },
  fields: {
    name: held, width: (v, e, ctx, t) => close(t.doc.schDrawing.width, v / (e.fields.metric ? 1000 : 1000 / 25.4)) ? HELD : lost("the sheet is " + t.doc.schDrawing.width + " wide"), height: (v, e, ctx, t) => close(t.doc.schDrawing.height, v / (e.fields.metric ? 1000 : 1000 / 25.4)) ? HELD : lost("the sheet is " + t.doc.schDrawing.height + " high"),
    metric: held, pinToPin: (v, e, ctx, t) => close(t.doc.grid, v / (e.fields.metric ? 1000 : 1000 / 25.4)) ? HELD : lost("the grid is " + t.doc.grid),
    reserved, ...Object.fromEntries("outerMarginX outerMarginY innerMarginX innerMarginY".split(" ").map(k => [k, reserved])),
    ...Object.fromEntries("outerLineStyle outerLineWidth innerLineStyle innerLineWidth innerBorderVisible".split(" ").map(k => [k, usual(0)])), color: usual(DEFAULT),
    ...Object.fromEntries("outerBorderVisible borderDisplayed borderPrinted titleBlockPrinted".split(" ").map(k => [k, usual(1)])), titleBlockDisplayed: (v, e, ctx) => v || !e.extra.kids.some(k => k.kind === "Page/title block" && ctx.items(k).length) ? HELD : lost("it is shown"),
    ...Object.fromEntries("zonesX zonesY bandWidthX bandWidthY labelColor styleX separatorWidthX styleY separatorWidthY lettersX visibleX ascendingX lettersY visibleY ascendingY gridDisplayed gridPrinted ansiGrid".split(" ").map(k => [k, () => lost("the zones are not drawn")]))
  },
  outside: {sizeName: "What Capture calls the size. The sheet has its width and height, and the title block shows the name.", created: DATE, modified: DATE, unknownWord: UNKNOWN},
  told: (e, name) => /^(zones|band|label|style|separator|letters|visible|ascending|grid|ansi)/.test(name) ? ZONES : BORDER
};
const modelNames = ctx => ctx.allNames ||= new Set(ctx.model.documents.flatMap(d => d.items.flatMap(i => [i.net, ["netlabel", "power", "port", "offsheet"].includes(i.kind) ? i.text : null])).concat(ctx.model.library.flatMap(d => (d.symbol?.pins || []).filter(p => p.hidden).map(p => p.name))).filter(Boolean).map(plainName));
const named = (e, ctx) => modelNames(ctx).has(plainName(e.fields.name)) ? {} : {missing: "nothing in the model has this name"};
const TITLE_BLOCK = {
  find: (e, ctx) => ctx.items(e).length ? {} : {missing: "nothing is drawn"},
  fields: {name: held, symbol: held, x: held, y: held, rotation: held, mirror: held, color: v => usual(DEFAULT)(v), unusedTransform: reserved, keepInCorner: v => outside("Whether Capture moves it when the page changes its size."),
    ...Object.fromEntries(["pageCount", "pageNumber"].map(k => [k, (v, e, ctx) => !v || ctx.items(e).some(i => i.text === String(v)) ? HELD : lost("the block does not show " + v)]))},
  outside: {library: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}
};
const TITLE_PROPERTY = {find: (e, ctx) => ctx.docOf(e).parameters?.[e.fields.name] === e.fields.value.trim() ? {} : {missing: "not a parameter of the sheet"}, fields: {name: held, value: held}};
const GRAPHIC = {
  find: (e, ctx) => ctx.items(e).length ? {list: ctx.items(e)} : {missing: "nothing is drawn"},
  fields: {name: usual(""), library: usual(""), symbol: usual(""), color: (v, e, ctx, t) => every(t, (s, paint) => inked(v, paint)), rotation: held, mirror: usual(0), unusedTransform: reserved},
  outside: {id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, x: EXTENT, y: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}
};

// ------------------------------------------------------------------ the design
// A row of the font list is compared at each text that uses it.
const FONT = {find: (e, ctx) => ctx.texts.some(t => t.font === e.extra.number) ? {} : null, fields: Object.fromEntries("height weight italic underline strikeOut face".split(" ").map(k => [k, held])),
  outside: {width: "How wide Windows makes the letters of this height.", ...Object.fromEntries("charSet outPrecision clipPrecision quality pitchAndFamily".split(" ").map(k => [k, "How Windows finds and draws the font."])),
    escapement: "The turn of the letters. Each text that uses the font has its own turn.", orientation: "The turn of the letters. Each text that uses the font has its own turn.", unknownAfterFace: UNKNOWN}};
const USED_SLOTS = new Set(Object.values(SLOT));
const DEFAULT_FONT = {outside: {slot: CHECKED}, fields: {font: (v, e) => USED_SLOTS.has(e.fields.slot) ? HELD : outside("The font for one kind of text, when a text names none. Nobody knows which kind this row serves.")},
  find: () => ({})};
const DESIGN = {find: () => ({}), fields: {root: (v, e, ctx) => ctx.by("Schematic").some(s => s.fields.name.toUpperCase() === v.toUpperCase() && s.extra.pages.every(p => ctx.docs.has(p))) ? HELD : lost("its pages are not there"), reserved, reservedSuffix: reserved},
  outside: {introduction: "Says that the file is a design.", major: "The version of the file's format.", minor: "The version of the file's format.", created: DATE, modified: DATE, highestOccurrence: COUNTER,
    defaultDrawnPrimitive: "What a new symbol starts with.", defaultPlacedPrimitive: "What a new symbol starts with."}};
const SCHEMATIC = {find: (e, ctx) => e.extra.pages.every(p => ctx.docs.has(p)) ? {} : null, fields: {name: held, reserved}, outside: {highestId: COUNTER, objectIds: "The numbers of the objects on its pages, which the census reads one by one."}};

const ALPHABET = /does not say which alphabet/;
const RULES = {
  Text: {find: () => ({missing: "its letters beyond ASCII can be of another alphabet"}), toldKind: ALPHABET, told: () => ALPHABET, fields: {text: () => lost("its letters beyond ASCII can be of another alphabet")}},
  Design: DESIGN, Font: FONT, "Default font": DEFAULT_FONT, Schematic: SCHEMATIC, Page: PAGE, "Schematic/page": {find: (e, ctx) => ctx.docs.has(e.fields.name) ? {} : null, fields: {name: held, position: held}},
  "Design properties/property": {find: e => e.fields.name === "Library guid" ? {} : {missing: "a property of the design"}, outside: {name: IDENTITY, value: IDENTITY}},
  "Net bundles": {outside: {version: "The version of this list."}, find: () => ({}), fields: {count: usual(0)}},
  Occurrences: {find: () => ({}), fields: {name: held, reservedA: reserved, reservedB: reserved, reservedC: reserved}},
  "Occurrences/net": {find: (e, ctx) => /^N\d+$/.test(e.fields.name) ? {} : named(e, ctx), outside: {id: IDENTITY}, fields: {name: (v, e, ctx) => named(e, ctx).missing ? outside("Capture made this name up, for pins that touch without a wire. import-orcad.cjs compares the pins of every net with Capture's netlist.") : HELD}}, "Occurrences/port": {find: named, fields: {name: held}, outside: {id: IDENTITY}},
  "Occurrences/part": {find: (e, ctx) => ctx.by("Page/part").concat(ctx.by("Page/block")).some(p => p.fields.id === e.fields.object && ctx.item(p)?.[p.kind === "Page/block" ? "name" : "ref"] === ctx.refOf(p)) ? {} : {missing: "no part has its designator"},
    fields: {contents: held, reference: held, designator: held}, outside: {id: IDENTITY, object: IDENTITY}},
  "Occurrences/part/property": {find: (e, ctx) => { const part = ctx.by("Page/part").find(p => p.fields.id === e.extra.parent.fields.object); return ctx.item(part)?.parameters?.[e.fields.name] === e.fields.value.trim() ? {} : {missing: "not a parameter of the part"}; }, fields: {name: held, value: held}},
  "Page/net": {find: () => ({}), fields: {name: usual(""), reserved, color: usual(DEFAULT), style: usual(5), width: usual(3)}, outside: {id: IDENTITY}},
  "Page/net name": {find: named, fields: {name: held}, outside: {net: IDENTITY}},
  "Page/wire": WIRE, "Page/bus": WIRE, "Page/wire/label": LABEL, "Page/bus/label": LABEL,
  "Page/part": PART, "Page/part/property": PART_PROPERTY, "Page/part/display": PART_DISPLAY, "Page/part/pin": PLACED_PIN, "Page/part/pin/display": PIN_DISPLAY,
  "Page/part/extension 2": {outside: {unknownWord: UNKNOWN}, find: e => /Reference 0 /.test(e.fields.text) ? {} : {missing: "a mark on a property"}, toldKind: /mark on its designator is not kept/, told: {text: /mark on its designator is not kept/}, fields: {text: v => / Reference 0 /.test(v) ? HELD : lost("a mark on a property")}},
  "Page/port": CONNECTOR, "Page/power symbol": CONNECTOR, "Page/off-page connector": CONNECTOR,
  "Page/port/display": CONNECTOR_DISPLAY, "Page/power symbol/display": CONNECTOR_DISPLAY, "Page/off-page connector/display": CONNECTOR_DISPLAY,
  "Page/title block": TITLE_BLOCK, "Page/title block/property": TITLE_PROPERTY, "Page/title block/display": TITLE_DISPLAY,
  "Page/graphic": GRAPHIC, "Page/graphic/object": {find: () => ({}), fields: {name: usual(""), library: usual(""), color: usual(DEFAULT), ...Object.fromEntries("x1 y1 x2 y2".split(" ").map(k => [k, reserved]))}},
  "Cache/part view": VIEW, "Cache/part view/property": VIEW_PROPERTY, "Cache/part view/pin": VIEW_PIN, "Cache/part view/pin/display": PIN_DISPLAY,
  "Cache/part view/pin/property": PIN_PROPERTY, "Page/part/pin/property": PIN_PROPERTY,
  "Cache/part view/empty pin": {outsideKind: "A place without a pin."},
  "Cache/part view/display": {outsideKind: "Where a new part starts with its texts. Each placed part has its own."},
  "Cache/part cell": {find: VIEW.find, fields: {name: held, views: (v, e, ctx) => v.every(n => n.endsWith(".Normal")) ? HELD : lost("another view of the part")}, outside: {library: SOURCE, id: IDENTITY}, told: {views: /Only the view that the sheet draws/}},
  "Cache/package": PACKAGE, "Cache/package/section": SECTION, "Cache/package/section/pin": SECTION_PIN,
  "Cache/title block symbol": {find: (e, ctx) => ctx.usersOf(e).some(u => ctx.items(u).length) ? {} : {missing: "nothing is drawn"}, fields: {name: held, color: usual(DEFAULT)}, outside: VIEW.outside},
  "Cache/title block symbol/property": {outsideKind: "What a new title block starts with. Each title block has its own."},
  "Cache/title block symbol/display": {outsideKind: "Where a new title block starts with its texts. Each title block has its own."}
};
// The Cache lists a name with nothing behind it; the other streams of libraries, lists and counters.
const OUTSIDE = {
  "Cache/name without a definition": "A name with nothing behind it.", "Default page": "What a new page starts with. Each page has its own settings.", "Part field": "What Capture's list of parts calls its columns.", "Part alias": "Another name to find a library part by.",
  "Schematic/next number": COUNTER, "Occurrences/part/pin": "The number of a pin. What stands in place of the page's is one of its properties.", "Occurrences/title block": IDENTITY, "Occurrences/off-page connector": IDENTITY,
  "Design properties": "The list of the design's properties, each read by itself."
};
const SYMBOL_OF_WAFFLE = /^Cache\/(power|port|off-page) symbol/, CONNECTOR_PROPERTY = /^Page\/(port|power symbol|off-page connector|wire|bus|block)\/property$/;
function ruleOf(kind) {
  if (RULES[kind]) return RULES[kind];
  const last = kind.split("/").at(-1);
  if (SYMBOL_OF_WAFFLE.test(kind)) return {toldKind: OWN, told: () => OWN};
  if (CONNECTOR_PROPERTY.test(kind)) return {toldKind: /Its properties are not kept/, told: () => /Its properties are not kept/};
  if (/^(Page\/graphic\/object|Cache\/(part view|title block symbol))\//.test(kind)) return last === "text" ? TEXT : last === "group" ? {find: () => ({}), fields: {x: held, y: held}, outside: {name: IDENTITY}} : last in {rectangle: 1, line: 1, arc: 1, ellipse: 1, polygon: 1, polyline: 1, bezier: 1} ? DRAWING : {};
  return {};
}
function outsideOf(e, ctx) {
  if (e.kind === "Text") return e.extra.used && /[^\0-\x7f]/.test(e.fields.text) ? null : e.extra.used ? "A text that a record names by its number. It is compared there." : "No record of the file names this text.";
  if (/^(Packages|Symbols)(\/[^$]|$)/.test(e.kind)) return COPY;
  if (/ Directory(\/|$)|\$Types\$$/.test(e.kind)) return LISTING;
  if (e.kind === "AdminData" || e.kind === "HSObjects") return Object.values(e.fields).every(v => v === 0) || e.kind === "AdminData" ? UNKNOWN : null;
  if (e.kind === "Font" && !ctx.texts.some(t => t.font === e.extra.number)) return "No text uses this row.";
  const definition = ctx.definition(e);
  if (definition && !ctx.usersOf(definition).length && !(definition.kind === "Cache/part cell" && ctx.defsOf(definition).length)) return UNUSED;
  if (e.kind.endsWith("/property") && e.fields.value !== undefined && !nonempty(e)) return e.kind === "Page/part/property" && libraryValue(e, ctx) ? null : EMPTY;
  return null;
}
// What the Import Report says of an entry: the row of its object, or for a definition those of the objects that draw it. An
// approximation answers for a whole entry only where its reason names it.
function reportOf(ctx, e, field) {
  if (outsideOf(e, ctx)) return null;
  const owner = ctx.owner(e), definition = ctx.definition(e), list = e.kind === "Text" ? [ctx.rows.get("Texts")].filter(Boolean) : (owner ? [owner] : definition ? ctx.usersOf(definition) : []).map(o => ctx.rows.get(ctx.names.get(o))).filter(Boolean);
  if (!list.length) return null;
  const status = list.every(r => r.status === "dropped") ? "dropped" : list.some(r => r.reason) ? "approximated" : "kept", reason = list.map(r => r.reason).join(" ");
  return field !== null || status === "dropped" || status === "approximated" && ruleOf(e.kind).toldKind?.test(reason) ? {status, reason} : null;
}
function account(entries, imported) {
  const ctx = buildContext(entries, imported);
  // The row of the font list that each text on a page or in a used symbol has.
  ctx.texts = entries.filter(e => e.fields.font !== undefined && e.kind !== "Default font" && e.fields.mode !== 0 && !/^(Packages|Symbols)/.test(e.kind) && (!ctx.definition(e) || ctx.usersOf(ctx.definition(e)).length))
    .map(e => ({font: e.fields.font || ctx.slots.get(/label$/.test(e.kind) ? SLOT.label : SLOT.display)}));
  return accountRows(entries, ctx, {ruleOf, outside: OUTSIDE, outsideOf: e => outsideOf(e, ctx), reportOf: (e, field) => reportOf(ctx, e, field), parentReportOf: () => null, notesOf: () => ctx.notes});
}
module.exports = {FIXTURES, census, account};
