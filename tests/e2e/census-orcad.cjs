"use strict";
// Census of OrCAD Capture designs (.DSN) and symbol libraries (.OLB): every stream, record and field of the file
// (orcad-reader.cjs), and where the imported model has it. See census.cjs for the contract.
//
// A placed object is found by the number its record carries, which the Import Report names, and then compared where it is
// drawn. The census works out places, colours and fonts itself from what the format descriptions say (orcad-reader.cjs).
// The Cache holds the definitions that the pages draw. A definition is compared through the parts that use it. In a symbol
// library (.OLB), Packages/* and Symbols/* are the primary definitions and are compared directly against model.library.
// Bytes that nobody can explain are fields whose names begin with "unknown"; their reason says so, and the rows count them.
// Fixtures: BeeSafe (github.com/itsBelinda/ENG5220-2020-Team13, MIT), CutiePi (github.com/cutiepi-io/cutiepi-board,
// BSD-3-Clause), Clay R6 (github.com/ah-cog/Clay, MIT), and Power (github.com/17doee/Orcad-Allegro-Library, MIT);
// see tests/fixtures/orcad/*/LICENSE.txt and NOTICE.
const {readDesign} = require("./orcad-reader.cjs"), {references} = require("./census-report.cjs");
const {close, closeP, angleDiff, turn, placeWaffle, HELD, lost, outside, same, ringMatch, accountRows} = require("./census-shared.cjs");

const CLAY = "tests/fixtures/orcad/clay/", clay = (id, ...names) => ({id, files: names.map(n => CLAY + n + ".DSN")});
const FIXTURES = [
  {id: "orcad-beesafe", files: ["tests/fixtures/orcad/beesafe/BEESAFE.DSN"]},
  {id: "orcad-cutiepi", files: ["tests/fixtures/orcad/cutiepi/CutiePi_V2.3-20210409.DSN"]},
  // A design whose blocks are designs of their own: all of them, the top one without the others, and one of the others alone.
  clay("orcad-clay", "CLAYR6", "12RGB_IS31FL3236", "ESP8266EX", "I2C_SUPPORT", "LM3658_BATTERY_CHARGER", "MK64FN1M0VLL12", "MPU9250", "NRF24L01P", "PIEZO", "TPS61201"),
  clay("orcad-clay-top", "CLAYR6"), clay("orcad-clay-block", "ESP8266EX"),
  // Symbol libraries (.OLB): Clay R6 SYMLIB.OLB (github.com/ah-cog/Clay, commit 31a84237, MIT),
  // BeeSafe GU-MICROPROCESSOR.OLB (github.com/itsBelinda/ENG5220-2020-Team13, commit 91da5e6f, MIT),
  // and Power POWER.OLB (github.com/17doee/Orcad-Allegro-Library, commit 3a4f336b, MIT).
  {id: "orcad-clay-olb", files: ["tests/fixtures/orcad/clay/SYMLIB.OLB"]},
  {id: "orcad-beesafe-olb", files: ["tests/fixtures/orcad/beesafe/GU-MICROPROCESSOR.OLB"]},
  {id: "orcad-power-olb", files: ["tests/fixtures/orcad/power/POWER.OLB"]}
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

const fileKey = name => name.split(/[\\/]/).pop().toUpperCase(), stem = name => name.replace(/\.[^.]*$/, "");

// What the designs lead to: the sheets that blocks place, and what Capture shows for each object. The design at the top
// says that for the designs below it, whose own word counts only when they are opened alone.
function hierarchy(by, libraryFiles) {
  const designs = by("Design").filter(d => !libraryFiles.has(d.extra.file));
  if (!designs.length) {
    return {pagesOf: new Map(), schematicOf: new Map(), targetOf: () => null, reached: new Set(), placements: new Map(), objectOf: new Map(), spoken: new Set(), places: new Map(), placeOf: new Map(), isRoot: () => false, isLower: () => false};
  }
  const files = new Map(designs.map(d => [fileKey(d.extra.file), {design: d, schematics: new Map()}])), pagesOf = new Map(), schematicOf = new Map();
  for (const s of by("Schematic")) { files.get(fileKey(s.extra.file)).schematics.set(s.fields.name.toUpperCase(), s); pagesOf.set(s, by("Page").filter(p => p.extra.file === s.extra.file && p.extra.folder === s.extra.folder)); }
  for (const [s, pages] of pagesOf) for (const p of pages) schematicOf.set(p, s);
  const rootOf = f => f.schematics.get(f.design.fields.root.toUpperCase()), treeOf = f => by("Occurrences").find(o => o.extra.file === f.design.extra.file && o.extra.folder === rootOf(f).extra.folder);
  const targetOf = b => files.get(fileKey(b.fields.contentsLibrary || b.extra.file))?.schematics.get(b.fields.contentsView.toUpperCase());
  const objects = s => pagesOf.get(s).flatMap(p => p.extra.kids), blocks = s => objects(s).filter(e => e.kind === "Page/block");
  const reached = new Set(), reach = s => { if (reached.has(s)) return; reached.add(s); for (const b of blocks(s)) if (targetOf(b)) reach(targetOf(b)); };
  for (const f of files.values()) reach(rootOf(f));
  const isBelow = f => [...reached].some(s => blocks(s).some(b => targetOf(b) === rootOf(f) && b.extra.file !== f.design.extra.file));
  // `places` are the placements of each schematic: the blocks above it, and what its occurrences say of its objects.
  const placements = new Map(), objectOf = new Map(), spoken = new Set(), places = new Map(), placeOf = new Map();
  function walk(s, node, own, path, stack) {
    const said = new Map(), place = {s, path, said, inside: new Map()};
    for (const k of node?.extra.kids || []) {
      if (!/^Occurrences\/(part|title block|off-page connector)$/.test(k.kind)) { if (own) spoken.add(k); continue; }
      const e = objects(s).find(e => e.fields.id === k.fields.object && (/^Page\/(part|block)$/.test(e.kind) && /part$/.test(k.kind) || e.kind === "Page/" + k.kind.split("/")[1]));
      if (!e) continue;
      objectOf.set(k, e); placeOf.set(k, place); said.set(e, k);
      if (own && placements.has(e)) spoken.add(k); else { if (!placements.has(e)) placements.set(e, []); placements.get(e).push(k); }
    }
    if (!own) places.set(s, [...places.get(s) || [], place]);
    for (const b of new Set([...said.keys(), ...blocks(s)])) {
      const target = b.kind === "Page/block" && targetOf(b);
      if (target && !stack.includes(target)) place.inside.set(b, walk(target, said.get(b), own, [...path, b], [...stack, target]));
    }
    return place;
  }
  for (const own of [false, true]) for (const f of files.values()) if (isBelow(f) === own) walk(rootOf(f), treeOf(f), own, [], [rootOf(f)]);
  const isRoot = s => rootOf(files.get(fileKey(s.extra.file))) === s;
  return {pagesOf, schematicOf, targetOf, reached, placements, objectOf, spoken, places, placeOf, isRoot, isLower: s => isRoot(s) && isBelow(files.get(fileKey(s.extra.file)))};
}

function buildContext(entries, imported) {
  const {model, report} = imported, prov = imported.provenance || {}, defs = new Map(model.library.map(d => [d.id, d])), kinds = new Map();
  for (const e of entries) { if (!kinds.has(e.kind)) kinds.set(e.kind, []); kinds.get(e.kind).push(e); }
  const by = kind => kinds.get(kind) || [], keyOf = (...names) => names.join("\0"), rows = new Map(), kindRows = new Map(), itemOf = new Map();
  const libraryFiles = new Set(by("Design").filter(d => d.extra.kind === "library" || d.fields.introduction?.startsWith("OrCAD Windows Library")).map(d => d.extra.file));
  const libSource = new Map((prov.fields || []).filter(f => f.type === "library").map(f => [f.id, f.values?.source]));
  const sourceOf = d => libSource.get(d.id) || d.source || null;
  const items = new Map(model.documents.flatMap(d => d.items.map(i => [i.id, i]))), docs = new Map(model.documents.flatMap(d => d.items.map(i => [i, d])));
  const putRow = (map, key, status, reason) => {
    const prev = map.get(key);
    if (!prev || status === "dropped" || status === "notApplicable") map.set(key, {status, reason});
    else if (status === "approximated") map.set(key, {status, reason: prev.status === "approximated" && prev.reason ? prev.reason + " " + reason : reason});
  };
  for (const k of report.kinds) for (const r of references(k)) {
    const status = r.status || k.status, reason = r.reason || k.reason || "";
    putRow(rows, keyOf(r.file, r.object), status, reason);
    putRow(kindRows, keyOf(r.file, k.kind, r.object), status, reason);
  }
  for (const k of report.modelObjects || []) for (const r of references(k)) if (items.has(r.id)) { const key = keyOf(r.file, r.object); if (!itemOf.has(key)) itemOf.set(key, []); itemOf.get(key).push(items.get(r.id)); }
  const perFile = (kind, pair) => { const out = new Map(); for (const e of by(kind)) { if (!out.has(e.extra.file)) out.set(e.extra.file, new Map()); out.get(e.extra.file).set(...pair(e)); } return out; };
  const fonts = perFile("Font", e => [e.extra.number, e.fields]), slots = perFile("Default font", e => [e.fields.slot, e.fields.font]);
  const ctx = {entries, by, model, defs, rows, kindRows, itemOf, claimed: new Set(), names: new Map(), notes: model.importNotes || model.notes || [], ...hierarchy(by, libraryFiles)};
  ctx.isLibraryFile = file => libraryFiles.has(file);
  const isPowerDef = d => d.category === "Power" && d.prefix === "PWR" && (!d.symbol?.pins?.length || d.symbol.pins.some(p => p.connectTo != null));
  ctx.libDef = (file, entryName, preferKind = null) => {
    const fk = fileKey(file), want = String(entryName || "").trim(), wantUp = want.toUpperCase();
    const kindOk = d => !preferKind ? true : preferKind === "power" ? isPowerDef(d) : !isPowerDef(d);
    const findDef = (exact, bySource) => model.library.find(d => {
      if (!kindOk(d)) return false;
      const s = sourceOf(d);
      if (bySource) {
        if (s?.kind !== "orcad-olb" || s.file && fileKey(s.file) !== fk) return false;
        const entry = String(s.entry || "").trim();
        return exact ? entry === want : entry.toUpperCase() === wantUp;
      }
      if (s || d.sourceName && fileKey(d.sourceName) !== fk) return false;
      const name = String(d.name || "").trim();
      return exact ? name === want : name.toUpperCase() === wantUp;
    });
    return findDef(true, true) || findDef(false, true) || findDef(true, false) || findDef(false, false) || null;
  };
  ctx.pkgOf = e => ancestors(e).find(p => p.kind === "Packages")?.extra.kids.find(k => k.kind === "Packages/package") || null;
  ctx.viewsOf = e => ancestors(e).find(p => p.kind === "Packages")?.extra.kids.filter(k => k.kind === "Packages/part view") || [];
  // The font that a text has: its own, or the design's for texts of its kind.
  ctx.fontOf = (e, index, slot) => fonts.get(e.extra.file).get(index || slots.get(e.extra.file).get(slot) || 1);
  ctx.row = (file, object) => rows.get(keyOf(file, object));
  ctx.rowKind = (file, kind, object) => kindRows.get(keyOf(file, kind, object));
  // What Capture shows for a part, a block or a title block: what its placement says stands in place of what its page says.
  const views = new Map();
  ctx.shows = e => {
    if (views.has(e)) return views.get(e);
    const [o, ...others] = ctx.placements.get(e) || [], f = o?.fields || {}, props = new Map([...e.extra.props, ...o?.extra.props || []].map(([k, v]) => [k, v.trim()]));
    const numbers = new Map((o?.extra.kids || []).filter(k => k.kind === "Occurrences/part/pin" && k.extra.props.get("Number")).map(k => [k.fields.position + 1, k.extra.props.get("Number")]));
    const out = {first: o, others, ref: f.designator || f.reference || e.fields.reference, value: (o?.extra.props.get("Value") ?? e.fields.value)?.trim(), props, numbers, section: e.fields.section};
    // The section of a package is the one that has the numbers Capture shows. -1 is none.
    const devices = ctx.packageOf(e)?.extra.devices || [], own = devices[out.section];
    const has = d => d.fields.cell === own.fields.cell && e.extra.pins.every(({fields: {ordinal: n}}) => (numbers.get(n) || own.extra.pins[n - 1]?.fields.number) === d.extra.pins[n - 1]?.fields.number);
    if (devices.length > 1 && own && numbers.size && !has(own)) out.section = devices.findIndex(has);
    views.set(e, out);
    return out;
  };
  const packages = new Map(by("Cache/package").map(e => [keyOf(e.extra.file, e.fields.library, e.fields.name), e]));
  ctx.packageOf = part => packages.get(keyOf(part.extra.file, part.fields.library, part.fields.package));
  // The name that the Import Report has for a source object.
  for (const schematic of ctx.reached) for (const page of ctx.pagesOf.get(schematic)) {
    const count = {}, several = ctx.pagesOf.get(schematic).length > 1, {name} = page.fields, {file} = page.extra;
    const title = ctx.isRoot(schematic) ? name || stem(file) : several ? schematic.fields.name + " - " + name : schematic.fields.name;
    for (const e of page.extra.kids) {
      const f = e.fields, n = count[e.kind] = (count[e.kind] || 0) + 1, kind = KIND[e.kind];
      const short = {rectangle: "rect", picture: "bitmap", "embedded object": "ole"}, drawn = e.extra.kids[0]?.extra.kids[0]?.extra.drawing;
      if (kind) ctx.names.set(e, keyOf(file, title + "/" + kind + " " + (kind === "Drawing" ? (short[drawn] || drawn) + " " + n : kind === "Check mark" ? n : kind === "Bus entry" ? [f.x1, f.y1].join()
        : ["Wire", "Bus", "Title block"].includes(kind) ? f.id : (/Part|block/.test(kind) ? ctx.shows(e).ref : spelled(rows, file, f.name || f.symbol)) + " " + f.id)));
    }
    ctx.names.set(page, keyOf(file, title + "/Page settings"));
  }
  const add = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  // The placed objects that draw a definition of the Cache, partitioned by definition kind.
  const CACHE_KIND = {"Page/power symbol": "Cache/power symbol", "Page/port": "Cache/port symbol", "Page/off-page connector": "Cache/off-page symbol", "Page/title block": "Cache/title block symbol", "Page/check mark": "Cache/check mark symbol"};
  ctx.users = new Map();
  for (const e of entries) if (e.fields.symbol && ctx.names.has(e)) {
    const {library, symbol} = e.fields, {file} = e.extra;
    if (e.kind === "Page/part") {
      const pack = ctx.packageOf(e), dot = symbol.lastIndexOf("."), view = dot >= 0 ? symbol.slice(dot) : "", cell = dot >= 0 ? symbol.slice(0, dot) : "";
      for (const name of new Set([symbol, ...(pack?.extra.devices.map(d => d.fields.cell + view) || [])])) if (name) add(ctx.users, keyOf("Cache/part view", file, library, name), e);
      for (const name of new Set([...(cell ? [cell] : []), ...(pack?.extra.devices.map(d => d.fields.cell) || [])])) if (name) add(ctx.users, keyOf("Cache/part cell", file, library, name), e);
      if (pack) add(ctx.users, pack, e);
    } else if (CACHE_KIND[e.kind]) {
      add(ctx.users, keyOf(CACHE_KIND[e.kind], file, library, symbol), e);
    }
  }
  ctx.usersOf = definition => ctx.users.get(definition) || ctx.users.get(keyOf(definition.kind, definition.extra.file, definition.fields.library, definition.fields.name)) || [];
  const symbols = new Map(entries.filter(e => /^Cache\/[^/]* (view|symbol)$/.test(e.kind)).map(e => [keyOf(e.extra.file, e.fields.library, e.fields.name), e]));
  ctx.symbolOf = (e, name = e.fields.symbol) => symbols.get(keyOf(e.extra.file, e.fields.library, name));
  ctx.owner = e => ancestors(e).map(p => ctx.objectOf.get(p) || p).find(p => ctx.names.has(p)) || null;
  ctx.definition = e => ancestors(e).find(p => ctx.isLibraryFile(p.extra.file) ? /^(?:Packages|Symbols)\/[^/]+$/.test(p.kind) : /^Cache\/[^/]+$/.test(p.kind)) || null;
  ctx.items = e => itemOf.get(ctx.names.get(e)) || [];
  // A sheet is the one that has what the page's records became.
  const sheets = new Map(), sheetOf = page => docs.get(page.extra.kids.flatMap(ctx.items)[0]) || model.documents.find(d => d.name === page.fields.name && d.sourceName === page.extra.file);
  ctx.docOf = e => { const page = ancestors(e).find(p => p.kind === "Page"); if (!sheets.has(page)) sheets.set(page, sheetOf(page)); return sheets.get(page); };
  ctx.item = e => ctx.items(e).find(i => i.kind === ITEM[e.kind]) || null;
  ctx.defOf = part => defs.get(ctx.item(part)?.def);
  // The library definitions that a definition of the Cache or a library (.OLB) stream became.
  ctx.defsOf = definition => {
    if (ctx.isLibraryFile(definition.extra.file)) {
      if (definition.kind.startsWith("Packages/")) { const pkg = ctx.pkgOf(definition), d = pkg && ctx.libDef(definition.extra.file, pkg.fields.name, "package"); return d ? [d] : []; }
      if (definition.kind === "Symbols/power symbol") { const d = ctx.libDef(definition.extra.file, definition.fields.name, "power"); return d ? [d] : []; }
      return [];
    }
    return [...new Set(ctx.usersOf(definition).map(ctx.defOf).filter(Boolean))];
  };
  // The sheet of a page in one placement of it, by the blocks above it, and the designator that a part has there.
  const blockOf = new Map(by("Page/block").map(b => [ctx.item(b)?.id, b])), opened = new Map(), keyOfPlace = (path, doc) => path.map(b => by("Page/block").indexOf(b)).join() + "\0" + doc?.id;
  for (const i of model.documents.length ? WaffleHierarchy.instances({documents: model.documents}).instances : []) { const path = []; for (let p = i; p.parent; p = p.parent) if (blockOf.has(p.symbol.id)) path.unshift(blockOf.get(p.symbol.id)); opened.set(keyOfPlace(path, i.doc), i); }
  ctx.instance = (place, e) => opened.get(keyOfPlace(place.path, ctx.docOf(e)));
  ctx.refAt = (place, e) => { const item = ctx.item(e), i = ctx.instance(place, e); return i ? item?.instanceRefs?.[i.id] ?? item?.ref : null; };
  // An occurrence without a designator has the one that its page says.
  ctx.saidRef = (place, e) => { const k = place.said.get(e)?.fields; return k?.designator || k?.reference || e.fields.reference; };
  ctx.nets = netsOf(model);
  return ctx;
}
// The nets that Waffle sees: "sheet placement \0 part id \0 number" -> net
function netsOf(model) {
  if (!model.documents.length) return new Map();
  const {nets} = WaffleHierarchy.compile(Object.assign(Waffle.project("census", []), {documents: model.documents, library: model.library}), {scope: model.documents[0].netScope, defs: new Map(model.library.map(d => [d.id, d]))});
  return new Map(nets.flatMap(net => net.pins.map(p => [[p.instance, p.part.id, p.pin.number].join("\0"), net])));
}
// The Import Report writes a net's name as it was first spelled, so the census looks it up that way.
const spelled = (rows, file, name) => { for (const key of rows.keys()) { const m = key.startsWith(file + "\0") && /^.*?\/(?:Power symbol|Off-page connector|Port) (.*) \d+$/.exec(key); if (m && plainName(m[1]) === plainName(name)) return m[1]; } return name; };

// ------------------------------------------------------------------ drawings and texts
const usual = (value, why = "the importer takes the usual value for granted") => v => v === value ? HELD : lost(why + ": " + v);
const held = () => HELD, reserved = v => v === 0 ? outside("A word that is zero in every known file.") : lost("a reserved word is not zero");
const paints = t => t.list.map(s => s.schPaint || {});
// A colour number against the ink of a drawing. 48 is the default, which Waffle's own colour stands for.
const inked = (index, paint) => index === DEFAULT ? paint.ink ? lost("it has the colour " + paint.ink + " and the source none") : HELD : same(PALETTE[index], paint.ink, "the colour");
function fontHeld(ctx, e, slot, paint) {
  const row = ctx.fontOf(e, e.fields.font, slot), size = Math.abs(row.height) * UNIT;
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

const textSlot = e => e.kind.startsWith("Cache/title block") ? SLOT.title : SLOT.comment;
// The shapes of `list` that are this drawing, at the place that `place` gives. Lines of one text are one shape each.
function shapesOf(e, list, place, ctx, rotation = 0) {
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
    const q = at(f.x, f.y), step = turn([0, Math.abs(ctx.fontOf(e, f.font, textSlot(e)).height) * UNIT], rotation * 270);
    const rows = f.text.split(/\r?\n/), base = e.kind.startsWith("Cache/title block") || ((rotation % 4) + 4) % 4 < 2 ? 0 : rows.length - 1;
    const used = new Set(), lines = [];
    for (const [n, t] of rows.entries()) {
      if (!t.trim()) continue;
      const want = [q[0] + step[0] * (n - base), q[1] + step[1] * (n - base)];
      const hit = list.find(s => !used.has(s) && s.text === t && closeP([s.x, s.y], want));
      if (!hit) return null;
      used.add(hit); lines.push(hit);
    }
    return lines;
  }
  if (drawing === "picture") {
    const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), w = Math.abs(b[0] - a[0]), h = Math.abs(b[1] - a[1]);
    return wrap(list.find(s => s.kind === "image" && closeP([s.x, s.y], [x, y]) && close(s.w, w) && close(s.h, h)));
  }
  return null;
}
// Where the drawings of an entry are: each list is the symbol of one definition, or the drawings of a sheet.
function surfaces(e, ctx) {
  const definition = ctx.definition(e), graphic = ancestors(e).find(p => p.kind === "Page/graphic");
  if (graphic) return [{list: ctx.items(graphic), place: p => p, color: graphic.fields.color, rotation: graphic.fields.rotation, mirror: graphic.fields.mirror, user: graphic}];
  if (definition.kind === "Cache/part view") return ctx.defsOf(definition).map(d => ({list: d.symbol.shapes, place: p => p, color: definition.fields.color, rotation: 0, mirror: 0}));
  if (definition.kind === "Packages/part view") {
    const pack = ctx.pkgOf(definition), devices = pack?.extra.devices || [];
    const dot = definition.fields.name.lastIndexOf("."), cell = (dot >= 0 ? definition.fields.name.slice(0, dot) : definition.fields.name).toUpperCase();
    const isConvert = dot >= 0 && definition.fields.name.slice(dot).toLowerCase() === ".convert";
    return ctx.defsOf(definition).flatMap(d => {
      const mode = s => !d.symbol.alternate || !!s.alt === isConvert;
      if (devices.length > 1) {
        return devices.map((dev, i) => dev.fields.cell.toUpperCase() === cell ? {list: d.symbol.shapes.filter(s => mode(s) && s.part === i + 1), place: p => p, color: definition.fields.color, rotation: 0, mirror: 0} : null).filter(Boolean);
      }
      return [{list: d.symbol.shapes.filter(mode), place: p => p, color: definition.fields.color, rotation: 0, mirror: 0}];
    });
  }
  if (definition.kind === "Symbols/power symbol") return ctx.defsOf(definition).map(d => ({list: d.symbol.shapes, place: p => p, color: definition.fields.color, rotation: 0, mirror: 0}));
  return ctx.usersOf(definition).map(u => { const f = definition.fields, b = boxOf([turned([f.x1, f.y1], u.fields), turned([f.x2, f.y2], u.fields)]);
    return {list: ctx.items(u), place: p => { const q = turned(p, u.fields); return [q[0] + u.fields.x - b[0], q[1] + u.fields.y - b[1]]; }, color: DEFAULT, rotation: u.fields.rotation, mirror: u.fields.mirror, user: u}; });
}
const offsetOf = e => ancestors(e).filter(p => p.extra.drawing === "group").reduce((at, p) => [at[0] + p.fields.x, at[1] + p.fields.y], [0, 0]);
function findDrawing(e, ctx) {
  const shift = offsetOf(e), all = surfaces(e, ctx), list = [], bySurface = [];
  for (const s of all) { const found = shapesOf(e, s.list.filter(i => !ctx.claimed.has(i)), ([x, y]) => s.place([x + shift[0], y + shift[1]]), ctx, s.rotation); if (!found) return {missing: "not drawn at its place"}; for (const i of found) ctx.claimed.add(i); list.push(...found); bySurface.push({surface: s, items: found}); }
  return all.length ? {...all[0], list, surfaces: all, bySurface} : null;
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
  told: (e, name) => name === "style" ? /dash style is drawn as a solid line/ : (name === "fill" || name === "hatch") && e.fields.fill === 2 ? /hatched fill is left out/ : name === "fill" ? /fill is drawn in the colour of the symbol's body/ : null
};
const TEXT = {
  find: findDrawing,
  fields: {
    x1: held, y1: held, x: held, y: held, text: held,
    // The box is as high as its lines, unless Capture breaks them to fit it.
    x2: (v, e, ctx, t) => textFits(e, ctx, t), y2: (v, e, ctx, t) => textFits(e, ctx, t),
    font: (v, e, ctx, t) => {
      const anchored = e.kind.startsWith("Cache/title block");
      for (const {surface, items} of t.bySurface) for (const s of items) {
        const paint = s.schPaint || {}, r = fontHeld(ctx, e, textSlot(e), paint);
        if (!r.held) return r;
        const a = paint.angle + (s.angle && s.kind === "label" ? s.angle : 0);
        const c = anchored
          ? (angleDiff(a, surface.rotation * 270) < .01 && paint.baseline === "top" && paint.align === (surface.mirror ? "right" : "left") ? HELD : lost("the text is turned by " + a + " and held by " + paint.align + " " + paint.baseline))
          : cornerHeld(paint, a, surface.rotation);
        if (!c.held) return c;
      }
      return HELD;
    }
  },
  told: {font: /struck out/, x2: /breaks a long text/, y2: /breaks a long text/}, outside: {unknownHighFont: UNKNOWN}
};
function textFits(e, ctx, t) {
  const f = e.fields, high = Math.abs(t.rotation % 2 ? f.x2 - f.x1 : f.y2 - f.y1), size = Math.abs(ctx.fontOf(e, f.font, textSlot(e)).height);
  return high < (f.text.split(/\r?\n/).length + .6) * size * 1.15 ? HELD : lost("the box is " + high + " high, and the text " + size);
}
const PICTURE_UNDRAWN = /Pictures (?:of this type|in its symbol) are not imported/;
const PICTURE_TURNED = /rotated or mirrored picture is drawn upright/;
const PICTURE = {
  find: findDrawing,
  fields: {
    x1: held, y1: held, x2: held, y2: held,
    data: (v, e, ctx, t) => {
      if (!t || t.missing) return {...lost(t?.missing || "not drawn"), told: PICTURE_UNDRAWN};
      if (!t.list.every(s => /^data:image\//.test(s.src))) return {...lost("no image data"), told: /(?!)/};
      const rotated = t.surfaces.filter(s => s.rotation || s.mirror);
      if (!rotated.length) return HELD;
      if (rotated.length === t.surfaces.length) return {...lost("drawn upright"), told: PICTURE_TURNED};
      return rotated.every(s => PICTURE_TURNED.test(ctx.rows.get(ctx.names.get(s.user))?.reason || "")) ? HELD : {...lost("drawn upright"), told: /(?!)/};
    }
  },
  outside: {
    rasterX: "Position of the bitmap inside its frame in Capture. Waffle fits the picture to its box.",
    rasterY: "Position of the bitmap inside its frame in Capture. Waffle fits the picture to its box.",
    pixelWidth: "Pixel dimensions of the source bitmap, carried inside the imported image.",
    pixelHeight: "Pixel dimensions of the source bitmap, carried inside the imported image."
  },
  toldKind: PICTURE_UNDRAWN,
  told: (e, name) => name === "data" ? new RegExp(PICTURE_UNDRAWN.source + "|" + PICTURE_TURNED.source) : PICTURE_UNDRAWN
};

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
    font: shown((v, e, ctx, t) => fontHeld(ctx, e, SLOT.display, t.paint)), color: shown((v, e, ctx, t) => inked(v, t.paint)),
    rotation: shown((v, e, ctx, t) => cornerHeld(t.paint, t.paint.angle + (t.item.angle || 0), v))},
  told: {font: /struck out/}, outside: {unknownByte: UNKNOWN}
};
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// What a title block shows that is no property of it.
function builtIn(e, ctx, name) {
  const block = e.extra.parent, page = block.extra.parent.fields, schematic = ctx.schematicOf.get(block.extra.parent);
  const day = seconds => { const d = new Date(seconds * 1000); return DAYS[d.getUTCDay()] + ", " + MONTHS[d.getUTCMonth()] + " " + String(d.getUTCDate()).padStart(2, "0") + ", " + d.getUTCFullYear(); };
  return {"Page Size": page.sizeName, "Page Name": page.name, "Schematic Name": schematic?.fields.name, "Page Count": block.fields.pageCount || schematic?.extra.pages.length, "Page Number": block.fields.pageNumber || undefined,
    "Page Create Date": day(page.created), "Page Modify Date": day(page.modified)}[name];
}
const TITLE_DISPLAY = {
  find: (e, ctx) => {
    if (!e.fields.mode) return {};
    const block = e.extra.parent.fields, at = mm([block.x + e.fields.x, block.y + e.fields.y]), item = ctx.items(e.extra.parent).find(i => i.kind === "label" && closeP([i.x, i.y], at));
    return item ? {item, paint: item.schPaint} : valueless(e, ctx) ? {empty: true} : {missing: "no text at " + at};
  },
  fields: {name: (v, e, ctx, t) => { const own = ctx.shows(e.extra.parent).props.get(v) ?? String(builtIn(e, ctx, v) ?? ""); return t.empty || !own || t.item.text.includes(own) ? HELD : lost("it says " + t.item.text); },
    x: held, y: held, mode: (v, e, ctx, t) => t.empty || (v > 1) === t.item.text.startsWith(e.fields.name) ? HELD : lost("it says " + t.item.text),
    font: shown((v, e, ctx, t) => t.empty ? HELD : fontHeld(ctx, e, SLOT.display, t.paint)), color: shown((v, e, ctx, t) => t.empty ? HELD : inked(v, t.paint)), rotation: shown((v, e, ctx, t) => t.empty ? HELD : cornerHeld(t.paint, t.paint.angle, v))},
  told: {font: /struck out/}, outside: {unknownByte: UNKNOWN}
};
const valueless = (e, ctx) => e.fields.mode !== 2 && !(ctx.shows(e.extra.parent).props.get(e.fields.name) ?? builtIn(e, ctx, e.fields.name) ?? ctx.symbolOf(e.extra.parent)?.extra.props.get(e.fields.name));

// ------------------------------------------------------------------ properties
const nonempty = e => !!e.fields.value.trim(), FOOTPRINT = "PCB Footprint";
const libraryValue = (e, ctx) => ctx.symbolOf(e.extra.parent)?.extra.props.get(e.fields.name)?.trim() || e.fields.name === FOOTPRINT && ctx.packageOf(e.extra.parent)?.fields.footprint;
// What the model has for a property of a part, and "" for none.
const modelValue = (ctx, part, name) => { const item = ctx.item(part), def = ctx.defOf(part); return (name === FOOTPRINT ? def.footprintName : name === "Value" ? item.value : item.parameters?.[name] ?? def.parameters?.[name]) ?? ""; };
const REPLACED = /page has other values that Capture does not show/, SEVERAL = /placed several times with different values/;
const PART_PROPERTY = {
  find: (e, ctx) => ctx.item(e.extra.parent) && {},
  fields: {name: held, value: (v, e, ctx) => {
    const part = e.extra.parent, {name} = e.fields, shown = name === "Value" ? ctx.shows(part).value : ctx.shows(part).props.get(name), has = modelValue(ctx, part, name);
    return has !== shown ? lost(name + " is " + JSON.stringify(has)) : shown === v.trim() ? HELD : {...lost("Capture shows " + shown), told: REPLACED};
  }}
};
// What a placement says of an object. Those after the first can only be told, but for the designator.
const placed = (e, ctx) => { const o = ancestors(e).find(p => /^Occurrences\/(part|title block|off-page connector)$/.test(p.kind)), object = o && ctx.objectOf.get(o); return {o, object, first: !!object && ctx.shows(object).first === o}; };
const PLACED_PROPERTY = {
  find: (e, ctx) => { const {object} = placed(e, ctx); return object && (ctx.item(object) || ctx.items(object).length) ? {} : {missing: "it places nothing on its page"}; },
  fields: {name: (v, e, ctx, t) => t && !t.missing ? HELD : lost("it places nothing on its page"), value: (v, e, ctx) => {
    const {object, first} = placed(e, ctx); if (!object) return lost("it places nothing on its page");
    const {name} = e.fields, has = object.kind === "Page/title block" ? ctx.docOf(object).parameters?.[name] ?? "" : object.kind === "Page/part" ? modelValue(ctx, object, name) : null;
    return has === v.trim() ? HELD : first ? {...lost(name + " is " + JSON.stringify(has)), told: /Its properties are not kept/} : {...lost("another placement says " + has), told: SEVERAL};
  }}
};
const VIEW_PROPERTY = {
  find: (e, ctx) => {
    const defs = ctx.defsOf(e.extra.parent), {name} = e.fields, value = e.fields.value.trim(), users = ctx.usersOf(e.extra.parent);
    // A part's own footprint stands in place of the library's.
    const has = d => name === FOOTPRINT ? d.footprintName === value || users.filter(u => ctx.defOf(u) === d).every(u => ctx.shows(u).props.has(name)) : d.parameters[name] === value;
    return defs.every(has) ? {defs} : {missing: "not a parameter of the library part"};
  }, fields: {name: held, value: held}
};

// ------------------------------------------------------------------ pins
// A section leaves a pin out that it ignores. But where the symbol's PACK_SHORT joins it to a drawn pin inside the package, it is on
// that one's net: a hidden pin at its place. -> the drawn pin
function joined(view, device, at, devices) {
  const named = n => view.extra.pins[n - 1]?.fields.name?.toUpperCase(), ignored = n => device.extra.pins[n - 1]?.fields.ignored;
  const group = devices.length < 2 && ignored(at) && (view.extra.props.get("PACK_SHORT") || "").toUpperCase().split(/[()]+/).map(g => g.split(",").map(s => s.trim())).find(g => named(at) && g.includes(named(at)));
  return group && view.extra.pins.find((p, n) => p?.kind.endsWith("/pin") && !ignored(n + 1) && group.includes(named(n + 1))) || null;
}
const isSharedNumber = (devices, number) => !!number && devices.filter(dev => dev.extra.pins.some(sp => sp.fields.number === number && !sp.fields.ignored)).length > 1;
function renamedPinNumbers(pack, view, d, at, number, ctx) {
  if (!number || !d) return null;
  const earlier = d.extra.pins.slice(0, at - 1).filter((sp, j) => sp.fields.number === number && !sp.fields.ignored && (!view || view.extra.pins[j]?.kind.endsWith("/pin"))).length;
  if (!earlier) return null;
  const reason = ctx.rowKind(view ? view.extra.file : pack.extra.file, "Package", pack.fields.name)?.reason || "";
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return {earlier, names: [...reason.matchAll(new RegExp("Duplicate pin number " + escaped + " was renamed to ([^.\\s]+)\\.", "g"))].map(m => m[1])};
}
// The sections of the packages that draw a view, and the definitions they became: {def, number, part}.
function pinsOf(e, ctx) {
  const view = ctx.definition(e), dot = view.fields.name.lastIndexOf("."), cell = dot >= 0 ? view.fields.name.slice(0, dot) : view.fields.name, at = e.extra.position, out = [];
  if (view.kind === "Packages/part view") {
    const pack = ctx.pkgOf(view), def = ctx.defsOf(view)[0];
    if (!def) return out;
    const isConvert = dot >= 0 && view.fields.name.slice(dot).toLowerCase() === ".convert", devices = pack?.extra.devices || [];
    (devices.length ? devices : [null]).forEach((d, n) => {
      if (d && d.fields.cell.toUpperCase() !== cell.toUpperCase()) return;
      const slot = d?.extra.pins[at - 1]?.fields; if (slot?.ignored && !joined(view, d, at, devices)) return;
      const number = slot?.number, shared = isSharedNumber(devices, number), renamed = renamedPinNumbers(pack, view, d, at, number, ctx);
      const modeOk = p => !def.symbol.alternate || !!p.alt === isConvert;
      const partOk = p => devices.length < 2 ? true : shared ? p.part === n + 1 || p.part == null : p.part === n + 1;
      const pin = renamed
        ? def.symbol.pins.find(p => modeOk(p) && partOk(p) && renamed.names.includes(p.number) && (isShown(e) ? closeP([p.x, p.y], mm([e.fields.hotX, e.fields.hotY])) : plainName(p.name || "") === plainName(e.fields.name)))
          || (renamed.names[renamed.earlier - 1] ? def.symbol.pins.find(p => modeOk(p) && partOk(p) && p.number === renamed.names[renamed.earlier - 1]) : null)
        : def.symbol.pins.find(p => modeOk(p) && (!number || p.number === number) && partOk(p) && (number || plainName(p.name || "") === plainName(e.fields.name)));
      out.push({def, pin, slot, user: null, joined: slot?.ignored && joined(view, d, at, devices)});
    });
    return out;
  }
  for (const user of ctx.usersOf(view)) {
    const pack = ctx.packageOf(user), def = ctx.defOf(user); if (!def) continue;
    const devices = pack?.extra.devices || [];
    (devices.length ? devices : [null]).forEach((d, n) => {
      if (d && d.fields.cell !== cell) return;
      const slot = d?.extra.pins[at - 1]?.fields; if (slot?.ignored && !joined(view, d, at, devices)) return;
      const number = devices.length < 2 && ctx.shows(user).numbers.get(at) || slot?.number, pin = def.symbol.pins.find(p => (!number || p.number === number) && (devices.length < 2 || p.part === n + 1) && (number || plainName(p.name || "") === plainName(e.fields.name)));
      out.push({def, pin, slot, user, joined: slot?.ignored && joined(view, d, at, devices)});
    });
  }
  return out;
}
const eachPin = test => (v, e, ctx, t) => { if (t.pins.some(p => p.joined)) return outside("The package leaves this pin out of the drawing. It is compared as a pin of the net it is on."); for (const p of t.pins) { const r = test(v, p.pin, e, p); if (r !== true) return lost(typeof r === "string" ? r : "the pin has " + JSON.stringify(p.pin).slice(0, 120)); } return HELD; };
const isShown = e => !!(e.fields.shape & PIN.shown);
const tip = axis => eachPin((v, pin, e) => !isShown(e) || close([pin.x, pin.y][axis], v * UNIT) || "the pin ends at " + [pin.x, pin.y]);
const inner = eachPin((v, pin, e) => !isShown(e) || close(pin.length, Math.hypot(e.fields.startX - e.fields.hotX, e.fields.startY - e.fields.hotY) * UNIT) || "the pin is " + pin.length + " long");
const BUS_PIN = /bus pins are drawn as pins of one net/;
const VIEW_PIN = {
  find: (e, ctx) => { const pins = pinsOf(e, ctx); const astray = p => !p.pin || p.joined && !(p.pin.hidden && p.pin.name === e.fields.name && closeP([p.pin.x, p.pin.y], mm([p.joined.fields.hotX, p.joined.fields.hotY])));
    return !pins.length ? (ctx.isLibraryFile(e.extra.file) ? {missing: "no library part"} : null) : pins.some(astray) ? {missing: "no pin with its number"} : {pins}; },
  fields: {
    name: (v, e, ctx, t) => eachPin((v, pin, e, p) => ["Name", "Number"].find(text => hidden(e, p, ctx, text) !== hides(pin, text)) ? "its name or number is hidden where Capture shows it, or the other way round" : plainName(pin.name || "") === plainName(v))(v, e, ctx, t),
    bus: v => v ? lost("it is one net") : HELD, hotX: tip(0), hotY: tip(1), startX: inner, startY: inner,
    // Bit 0 says that the pin is long, which its two points say too.
    shape: eachPin((v, pin) => (v & ~(1 | PIN.clock | PIN.dot | PIN.shown | PIN.global)) ? "a pin shape that is not known: " + v : !!pin.clock === !!(v & PIN.clock) && !!pin.inverted === !!(v & PIN.dot) && !!pin.hidden === !(v & PIN.shown)),
    // A hidden power pin that is not global joins nothing, so it is not a power pin here.
    type: eachPin((v, pin, e) => pin.electrical === (v === 7 && !isShown(e) && !(e.fields.shape & PIN.global) ? 4 : v))
  },
  outside: {unknownWord: UNKNOWN, unknownA: UNKNOWN, unknownB: UNKNOWN, unknownC: UNKNOWN, typeEcho: FRAME}, told: {bus: BUS_PIN}
};
const OWN_PLACES = /names and numbers of its pins are at Waffle's own places/;
const hides = (pin, name) => name === "Name" ? !!pin.hideName : name === "Number" ? !!pin.hideNumber : true;
// Whether Capture shows the name or the number of a pin: its symbol says it for all, and the pin for itself. The pin on the page
// goes first, but not where several units share one definition.
function hidden(e, {user}, ctx, name) {
  const own = !user || ctx.packageOf(user)?.extra.devices.length > 1 ? [] : user.extra.pins.find(q => q?.fields.ordinal === e.extra.position)?.extra.kids.filter(k => k.kind === "Page/part/pin/display") || [];
  const said = (own.length ? own : e.extra.kids.filter(k => k.kind.endsWith("/pin/display"))).some(k => k.fields.name === name && !k.fields.mode), {flags} = e.extra.parent.fields;
  return said || (name === "Name" ? !(flags & 1) : !!(flags & 4));
}
const PIN_DISPLAY = {
  // A placed pin that says something else than its symbol stands in place of it.
  find: (e, ctx) => {
    const owner = e.extra.parent, {name, mode} = e.fields;
    const pins = owner.kind === "Page/part/pin" ? [placedPin(owner, ctx)]
      : owner.kind === "Symbols/power symbol/pin" ? [POWER_SYMBOL_PIN.find(owner, ctx)?.pin]
      : pinsOf(owner, ctx).filter(p => !p.user || !p.user.extra.pins.find(q => q?.fields.ordinal === owner.extra.position)?.extra.kids.some(k => k.kind === "Page/part/pin/display")).map(p => p.pin);
    if (mode && !/^(Name|Number)$/.test(name)) return {missing: "a pin has no texts but its name and number"};
    return mode || pins.every(p => p && hides(p, name)) ? {pins} : {missing: "the pin's " + name.toLowerCase() + " is shown"};
  },
  fields: {name: held, mode: held, ...Object.fromEntries("x y font color rotation".split(" ").map(k => [k, shown(() => lost("Waffle places it"))]))},
  toldKind: /only this part's pins hide|properties of its pins are not kept/, told: () => OWN_PLACES, outside: {unknownByte: UNKNOWN}
};
// The report names the properties that are not kept.
const PIN_TOLD = /properties of its pins are not kept/, NO_SECTION = /pin numbers that no section of its package has/, NAMED_PROPERTY = {toldKind: /Its properties are not kept/, told: () => /Its properties are not kept/, fields: {name: () => lost("a net has no properties"), value: () => lost("a net has no properties")}};
const PIN_PROPERTY = {find: e => ({missing: "a pin has no properties"}), toldKind: /properties of its pins are not kept/, told: () => /properties of its pins are not kept/, fields: {name: () => lost("a pin has no properties"), value: () => lost("a pin has no properties")}};
// The model's pin for a pin on the page.
function placedPin(e, ctx) {
  const part = e.extra.parent, def = ctx.defOf(part), pack = ctx.packageOf(part), at = ctx.shows(part).section, section = pack?.extra.devices[at], number = pack?.extra.devices.length < 2 && ctx.shows(part).numbers.get(e.fields.ordinal) || section?.extra.pins[e.fields.ordinal - 1]?.fields.number;
  return def?.symbol.pins.find(p => p.number === number && (!p.part || p.part === at + 1)) || null;
}
const itemsAt = (ctx, e, at, kinds) => ctx.docOf(e).items.filter(i => kinds.includes(i.kind) && (i.points ? i.points.some(p => closeP(p, at)) : closeP([i.x, i.y], at)));
const PLACED_PIN = {
  find: (e, ctx) => {
    const pin = placedPin(e, ctx), item = ctx.item(e.extra.parent), at = mm([e.fields.x, e.fields.y]);
    if (!pin) return {missing: "no pin with its number"};
    return pin.hidden || closeP(placeWaffle(item, [pin.x, pin.y]), at) ? {pin, item, at} : {missing: "the pin is at " + placeWaffle(item, [pin.x, pin.y])};
  },
  told: {bus: BUS_PIN},
  fields: {
    ordinal: held, x: held, y: held, bus: v => v ? lost("it is one net") : HELD,
    wire: (v, e, ctx, t) => v === 0 || v === 0xffffffff || itemsAt(ctx, e, t.at, ["wire", "bus"]).length ? HELD : lost("no wire ends at it"),
    // A wired pin takes its net from the wire. Another one is named by what is on it: a label, a symbol, or a pin.
    net: (v, e, ctx, t) => {
      if (onlyPin(v, e, ctx)) return outside(ALONE);
      const wrong = (ctx.faults ||= netFaults(ctx)).get(e); if (wrong) return lost(wrong);
      const names = ancestors(e).at(-1).extra.kids.filter(k => k.kind === "Page/net name" && k.fields.net === v).map(k => plainName(k.fields.name));
      if (!v || e.fields.wire && e.fields.wire !== 0xffffffff || !names.length) return netOf(e) ? HELD : outside("The pin is on no net.");
      return t.pin.hidden ? names.includes(plainName(t.pin.name)) ? HELD : lost("a hidden pin of another name") : itemsAt(ctx, e, t.at, ["netlabel", "power", "port", "offsheet"]).some(i => names.includes(plainName(i.text))) || touching(e, ctx, t) ? HELD : lost("nothing on the pin names " + names);
    },
    // A mark on a pin with a wire says nothing.
    flagged: (v, e, ctx, t) => !v || e.fields.wire || e.fields.net ? HELD : itemsAt(ctx, e, t.at, ["noerc"]).length ? HELD : lost("no mark on the pin")
  }
};
// Nothing is on the pin, so Capture names its net after it. Nothing else in the design has the name.
const ALONE = "The net of a pin that nothing is joined to. Capture names it after the pin.";
const onlyPin = (net, e, ctx) => { const page = ancestors(e).at(-1), names = page.extra.kids.filter(k => k.kind === "Page/net name" && k.fields.net === net); return names.length > 0 && !e.fields.wire && names.every(n => aloneName(n, ctx)); };
function aloneName(n, ctx) {
  const same = k => k.fields.name !== undefined && plainName(k.fields.name) === plainName(n.fields.name), kids = n.extra.parent.extra.kids, pins = kids.filter(k => k.kind === "Page/part").flatMap(k => k.extra.pins.map(p => ({p, k}))).filter(({p}) => p.fields.net === n.fields.net);
  if (pins.length !== 1 || kids.some(k => k.kind !== "Page/net name" && (k.fields.net === n.fields.net || /connector|symbol$|port$/.test(k.kind) && same(k)))) return false;
  const [{p, k}] = pins, drawn = ctx.symbolOf(k)?.extra.pins[p.fields.ordinal - 1];
  return !!drawn && isShown(drawn) && same(drawn) && ctx.by("Page/net name").filter(same).length === 1;
}
// The number of the net that a pin is on: its own, or its wire's.
const netOf = p => p.fields.net || p.fields.wire && ancestors(p).at(-1).extra.kids.find(k => k.kind === "Page/wire" && k.fields.id === p.fields.wire)?.fields.net || 0;
// The nets that the file joins. A page gives each net a number. In one placement of a schematic, off-page connectors and ports
// of one name join its pages, and a port is the block's pin of that name. Power symbols and power pins join the whole design.
const members = name => { const m = /^(.*)\[(\d+)(?:[:-]|\.\.)(\d+)\]$/.exec(plainName(name)); if (!m) return [plainName(name)]; const [from, to] = [+m[2], +m[3]], step = from < to ? 1 : -1; return Array.from({length: Math.abs(to - from) + 1}, (_, i) => m[1] + (from + i * step)); };
function expectedNets(ctx) {
  const up = new Map(), root = k => { while (up.has(k)) k = up.get(k); return k; }, join = (a, b) => { a = root(a); b = root(b); if (a !== b) up.set(a, b); }, pins = [];
  const all = [...ctx.places.values()].flat(), number = new Map(all.map((p, n) => [p, n]));
  for (const place of all) for (const [n, page] of ctx.pagesOf.get(place.s).entries()) {
    const here = number.get(place), idOf = net => [here, n, net].join(" "), names = new Map(), kids = page.extra.kids;
    for (const k of kids) if (k.kind === "Page/net name") { const name = plainName(k.fields.name); names.set(name, [...names.get(name) || [], k.fields.net]); }
    for (const nets of names.values()) for (const net of nets) join(idOf(nets[0]), idOf(net));
    const connect = (key, name, net) => { for (const m of members(name)) for (const id of names.get(m) || []) join(idOf(id), key + "\0" + m); if (net) join(idOf(net), key + "\0" + plainName(name)); };
    for (const k of kids) {
      const scope = {"Page/off-page connector": "pages " + here, "Page/port": "ports " + here, "Page/power symbol": "power"}[k.kind];
      if (scope) connect(scope, k.fields.name || k.fields.symbol, netOf(k));
      if (k.kind === "Page/block" && place.inside.has(k)) for (const p of k.extra.pins) { const drawn = blockPin(k, p.fields.ordinal); if (drawn) for (const m of members(drawn.fields.name)) { const nets = drawn.fields.name === m || plainName(drawn.fields.name) === m ? [netOf(p)] : names.get(m) || []; for (const net of nets) if (net) join(idOf(net), "ports " + number.get(place.inside.get(k)) + "\0" + m); } }
      const item = k.kind === "Page/part" && ctx.item(k), sheet = item && ctx.instance(place, k);
      if (sheet) for (const p of k.extra.pins) {
        const pin = placedPin(p, ctx), net = netOf(p), drawn = ctx.symbolOf(k)?.extra.pins[p.fields.ordinal - 1]; if (!pin || !net) continue;
        // A power pin without a wire is on the net of its name, wherever that is.
        if (!p.fields.wire && drawn?.fields.type === 7) for (const [name, nets] of names) if (nets.includes(net)) join(idOf(net), "power\0" + name);
        pins.push({p, id: idOf(net), key: [sheet.id, item.id, pin.number].join("\0"), name: item.ref + "." + pin.number});
      }
    }
  }
  return pins.map(q => ({...q, group: root(q.id), net: ctx.nets.get(q.key)}));
}
// Waffle joins what the file joins, in every placement of a sheet, and no more. -> what is wrong, by pin
function netFaults(ctx) {
  const out = new Map(), pins = expectedNets(ctx), by = key => { const m = new Map(); for (const q of pins) { if (!m.has(q[key])) m.set(q[key], []); m.get(q[key]).push(q); } return m; };
  for (const list of by("group").values()) {
    const other = list.find(q => q.net !== list[0].net);
    if (other || list.length > 1 && !list[0].net) for (const q of list) out.set(q.p, "it is not joined with " + (other ? (q.net === other.net ? list[0] : other) : q === list[0] ? list[1] : list[0]).name + ", which is on its net");
  }
  for (const [net, list] of by("net")) { const other = net && list.find(q => q.group !== list[0].group); if (other) for (const q of list) out.set(q.p, "it is joined with " + (q.group === other.group ? list[0] : other).name); }
  return out;
}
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
    color: (v, e, ctx, t) => inked(v, t.paint), rotation: (v, e, ctx, t) => angleDiff(t.item.angle + t.paint.angle, v * 270) < .01 ? HELD : lost("it is turned by " + t.item.angle), font: (v, e, ctx, t) => fontHeld(ctx, e, SLOT.label, t.paint)},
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
    x: connectorCoord(0), y: connectorCoord(1),
    symbol: () => lost("Waffle draws its own"), type: (v, e, ctx, t) => same(["input", "bidirectional", "output"][v], t.item.io, "the pin type"), onBus: v => outside("Whether its wire is a bus, which the wire says.")
  },
  outside: {library: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}, told: {symbol: OWN, color: OWN, type: /pin type is not kept/}
};
// Its own place is a corner of its box, which has the size of its symbol.
const near = (e, t) => Math.hypot(t.item.x - e.fields.x * UNIT, t.item.y - e.fields.y * UNIT) < 50 * UNIT;
function connectorAt(e, ctx) {
  const s = ctx.symbolOf(e), pin = s?.extra.pins.find(Boolean)?.fields;
  if (!pin) return null;
  const up = v => Math.ceil(v / 10) * 10;
  const span = (a, b) => { const lo = Math.min(a, b), hi = Math.max(a, b); return lo >= 0 ? [0, up(hi)] : [lo, lo + up(hi - lo)]; };
  const xs = span(s.fields.x1, s.fields.x2), ys = span(s.fields.y1, s.fields.y2);
  const b = boxOf([turned([xs[0], ys[0]], e.fields), turned([xs[1], ys[1]], e.fields)]), hot = turned([pin.hotX, pin.hotY], e.fields);
  return mm([e.fields.x - b[0] + hot[0], e.fields.y - b[1] + hot[1]]);
}
function connectorCoord(axis) {
  return (v, e, ctx, t) => { const exact = !e.fields.wire && connectorAt(e, ctx); return (exact ? close([t.item.x, t.item.y][axis], exact[axis]) : near(e, t)) ? HELD : lost("it is at " + [t.item.x, t.item.y]); };
}
const CONNECTOR_DISPLAY = {
  find: (e, ctx) => { const item = ctx.item(e.extra.parent); return item && {item}; },
  fields: {name: v => same("Name", v, "the text"), mode: v => v < 2 ? HELD : lost("the name of the property"), ...Object.fromEntries("x y font color rotation".split(" ").map(k => [k, shown(() => lost("Waffle places it"))]))},
  told: () => OWN, outside: {unknownByte: UNKNOWN}
};
// The sections of one package, which have its designator, are one part on the board: they share a link, and no others do.
function linkLost(e, ctx) {
  const {link} = ctx.item(e), ref = ctx.shows(e).ref; if (!link) return "it has no link";
  for (const o of ctx.by("Page/part")) if (o !== e && ctx.item(o)) {
    const sections = o.extra.file === e.extra.file && o.fields.package === e.fields.package && ctx.shows(o).ref === ref && !ref.includes("?") && ctx.shows(o).section !== ctx.shows(e).section;
    if (sections !== (ctx.item(o).link === link)) return sections ? "it is another part than " + ref + " in another place" : "it is one part with " + ctx.shows(o).ref;
  }
  return null;
}
const PART = {
  find: (e, ctx) => {
    const item = ctx.item(e), places = ctx.places.get(ctx.schematicOf.get(e.extra.parent)) || [], wrong = item && places.find(p => ctx.refAt(p, e) !== ctx.saidRef(p, e));
    return !item || item.ref !== ctx.shows(e).ref ? {missing: "no part with its designator"} : wrong ? {missing: "one placement has the designator " + ctx.refAt(wrong, e) + ", and not " + ctx.saidRef(wrong, e)} : {item, def: ctx.defOf(e)};
  },
  fields: {
    reference: (v, e, ctx) => ctx.shows(e).ref === v ? HELD : outside("Capture shows the designator of the part's placement, which is compared."),
    value: (v, e, ctx, t) => { const {value} = ctx.shows(e); return t.item.value !== value ? lost("the value is " + t.item.value) : value === v.trim() ? HELD : {...lost("Capture shows " + value), told: REPLACED}; }, symbol: (v, e, ctx, t) => t.def.symbol.pins.length || t.def.symbol.shapes.length ? HELD : lost("nothing is drawn"),
    package: (v, e, ctx, t) => same(v, t.def.name, "the library part"), section: (v, e, ctx, t) => { const {section} = ctx.shows(e); return section < 0 ? {...lost("no section has its pin numbers"), told: /pin numbers that no section of its package has/} : linkLost(e, ctx) ? lost(linkLost(e, ctx)) : same(t.def.symbol.parts ? section + 1 : undefined, t.item.unit, "the unit"); },
    rotation: (v, e, ctx, t) => angleDiff(t.item.angle, v * 270) < .01 ? HELD : lost("turned by " + t.item.angle), mirror: (v, e, ctx, t) => !!t.item.mirror === !!v ? HELD : lost("mirrored: " + t.item.mirror),
    x: (v, e, ctx, t) => corner(0, e, ctx, t), y: (v, e, ctx, t) => corner(1, e, ctx, t), color: v => v === DEFAULT ? HELD : lost("no colour"), unusedTransform: reserved,
    contentsView: inside,
    primitiveWord: v => v & 0x8000 ? lost("its power pins are hidden") : outside("Whether Capture looks inside the part for more parts. There is nothing inside it.")
  },
  outside: {name: IDENTITY, library: SOURCE, contentsLibrary: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN},
  told: {color: /colour is not kept/, primitiveWord: /shows its power pins/}
};
// A block is drawn by a symbol of its own, and its pins are the entries of the sheet inside.
const UNLINKED = /Its sheets are in |has no schematic |Its schematic contains itself/;
const sizeOf = block => { const s = block.extra.kids.find(k => k.kind === "Page/block/symbol").fields; return boxOf([turned([s.x1, s.y1], block.fields), turned([s.x2, s.y2], block.fields)]); };
const edge = (axis, size) => (v, e, ctx, t) => { const block = size ? e.extra.parent : e, b = sizeOf(block), item = ctx.item(block), has = size ? [item.w, item.h][axis] / UNIT : [item.x, item.y][axis] / UNIT; return close(has, size ? b[axis + 2] - b[axis] : block.fields[axis ? "y" : "x"], size ? .1 : 10) ? HELD : lost("it is " + has); };
const entryOf = (pin, ctx) => { const block = pin.extra.parent, item = ctx.item(block), {ordinal} = pin.fields, kept = block.extra.pins.filter(p => blockPin(block, p.fields.ordinal)); return blockPin(block, ordinal) ? item?.entries[kept.indexOf(pin)] : null; };
const blockPin = (block, ordinal) => block.extra.kids.find(k => k.kind === "Page/block/symbol").extra.pins[ordinal - 1];
const entryAt = (item, entry) => ({left: [item.x, item.y + entry.offset], right: [item.x + item.w, item.y + entry.offset], top: [item.x + entry.offset, item.y], bottom: [item.x + entry.offset, item.y + item.h]})[entry.side];
const BLOCK = {
  find: (e, ctx) => { const item = ctx.item(e); return item && item.name === ctx.shows(e).ref ? {item} : {missing: "no block with its name"}; },
  fields: {
    name: (v, e) => same(e.fields.reference, v, "its name"), reference: held, library: usual(""), symbol: usual(""), value: (v, e) => v === e.fields.contentsView ? HELD : outside("The schematic the block had first. It opens the one that contentsView names."),
    x: edge(0), y: edge(1), color: v => v === DEFAULT ? HELD : lost("no colour"), rotation: held, mirror: held, unusedTransform: reserved,
    contentsLibrary: held, contentsView: (v, e, ctx, t) => { const target = ctx.targetOf(e), sheet = ctx.model.documents.find(d => d.id === t.item.sheet); return sheet && target && below(sheet, ctx).some(d => ctx.pagesOf.get(target).some(p => ctx.docOf(p) === d)) ? HELD : lost("it opens " + (sheet?.name || "nothing")); },
    primitiveWord: v => outside("Whether Capture looks inside the block for parts. Waffle always does.")
  },
  outside: {id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}, told: {color: OWN, contentsView: UNLINKED, contentsLibrary: UNLINKED}
};
// A sheet and the sheets that its own symbols open: several pages are under one cover sheet.
const below = (sheet, ctx) => [sheet, ...sheet.items.filter(i => i.kind === "sheetsymbol").map(i => ctx.model.documents.find(d => d.id === i.sheet)).filter(Boolean)];
const BLOCK_SYMBOL = {
  find: (e, ctx) => ctx.item(e.extra.parent) && {},
  fields: {...Object.fromEntries("name library contentsLibrary contentsView prefix value".split(" ").map(k => [k, usual("")])), color: usual(DEFAULT), x1: usual(0), y1: usual(0), x2: edge(0, true), y2: edge(1, true), flags: () => lost("Waffle places the names")},
  outside: {unknownFlags: UNKNOWN}, told: {flags: OWN, color: OWN}
};
const BLOCK_SYMBOL_PIN = {
  find: (e, ctx) => { const block = e.extra.parent.extra.parent, pin = block.extra.pins.find(p => p.fields.ordinal === e.extra.position), entry = pin && entryOf(pin, ctx); return entry && plainName(entry.name) === plainName(e.fields.name) ? {entry} : {missing: "no entry with its name"}; },
  fields: {name: held, type: (v, e, ctx, t) => t.entry.io === (["input", "bidirectional", "output"][v] || "unspecified") && v < 3 ? HELD : lost("the entry is " + t.entry.io), bus: (v, e) => !v === !/\[.*\]$/.test(e.fields.name) ? HELD : lost("its name is no bus"),
    shape: () => lost("Waffle draws its own"), ...Object.fromEntries("startX startY hotX hotY".split(" ").map(k => [k, () => outside("Where its pin is on the page, which is compared there.")]))},
  outside: {unknownWord: UNKNOWN, unknownA: UNKNOWN, unknownB: UNKNOWN, unknownC: UNKNOWN, typeEcho: FRAME}, told: (e, name) => name === "shape" ? OWN : name === "type" && e.fields.type > 2 && /pins that are not input, output or bidirectional have no type/
};
const BLOCK_PIN = {
  find: (e, ctx) => { const entry = entryOf(e, ctx), item = ctx.item(e.extra.parent), at = mm([e.fields.x, e.fields.y]); return entry && closeP(entryAt(item, entry), at) ? {item, at} : {missing: "no entry at its place"}; },
  fields: {ordinal: held, x: held, y: held, bus: held, wire: PLACED_PIN.fields.wire, flagged: PLACED_PIN.fields.flagged, net: v => outside(IDENTITY)}
};
// A placed object's own place is the top left corner of its symbol's box, which counts in whole grid steps.
function corner(axis, e, ctx, t) {
  const s = ctx.symbolOf(e).fields, up = v => Math.ceil(v / 10) * 10, b = boxOf([turned([s.x1, s.y1], e.fields), turned([s.x1 + up(s.x2 - s.x1), s.y1 + up(s.y2 - s.y1)], e.fields)]), model = [t.item.x / UNIT + b[0], t.item.y / UNIT + b[1]][axis], own = [e.fields.x, e.fields.y][axis];
  return close(model, own, 10) ? HELD : lost("its box is at " + model + ", source " + own);
}

// A part can have a schematic inside. A name that no schematic of the design has is left over from the library.
function inside(v, e, ctx) { return ctx.by("Schematic").some(s => v && s.extra.file === e.extra.file && s.fields.name.toUpperCase() === v.toUpperCase()) ? lost("the schematic inside the part") : outside("The name of a schematic inside the part, which the design does not have."); }

// ------------------------------------------------------------------ definitions
const SYMBOL_COLOUR = /colour of its symbol is not kept/;
const VIEW = {
  find: (e, ctx) => { const defs = ctx.defsOf(e); return defs.length ? {defs} : null; },
  fields: {
    name: held, color: usual(DEFAULT), prefix: (v, e, ctx, t) => t.defs.every(d => !v || d.prefix === v || ctx.by("Cache/package").some(p => p.extra.file === e.extra.file && p.fields.prefix === d.prefix)) ? HELD : lost("the prefix is " + t.defs[0].prefix),
    value: (v, e, ctx, t) => !v || t.defs.every(d => d.value === v) ? HELD : lost("the value is " + t.defs[0].value), contentsView: inside,
    flags: (v, e, ctx, t) => t.defs.every(d => d.symbol.pins.every(p => p.hidden || (v & 1 || p.hideName) && (!(v & 4) || p.hideNumber))) ? v & 2 || !(v & 1) || !upright(e) ? HELD : lost("names along upright pins") : lost("pin names or numbers are shown")
  },
  outside: {library: SOURCE, contentsLibrary: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, unknownFlags: UNKNOWN}, told: {flags: /names of its upright pins are turned/, color: SYMBOL_COLOUR}
};
const upright = e => e.extra.pins.some(p => p && isShown(p) && p.fields.startX === p.fields.hotX && p.fields.startY !== p.fields.hotY);
const PACKAGE = {
  find: VIEW.find,
  fields: {name: (v, e, ctx, t) => t.defs.every(d => d.name === v) ? HELD : lost("called " + t.defs[0].name), prefix: (v, e, ctx, t) => t.defs.every(d => d.prefix === v) ? HELD : lost("the prefix is " + t.defs[0].prefix), pcbLibrary: usual(""),
    // A part's own footprint, or that of its symbol, stands in place of the package's.
    footprint: (v, e, ctx, t) => !v || t.defs.every(d => d.footprintName === v || ctx.usersOf(e).filter(u => ctx.defOf(u) === d).every(u => ctx.shows(u).props.has(FOOTPRINT) || ctx.symbolOf(u)?.extra.props.get(FOOTPRINT)?.trim())) ? HELD : lost("the footprint is " + t.defs[0].footprintName)},
  outside: {library: SOURCE, id: IDENTITY}
};
const SECTION = {
  find: (e, ctx) => { const defs = ctx.defsOf(e.extra.parent), sections = e.extra.parent.extra.devices.length; return !defs.length ? null : defs.every(d => sections < 2 || d.symbol.parts === sections) ? {defs} : {missing: "another number of units"}; },
  fields: {cell: held, unit: (v, e) => v === "" || v === String.fromCharCode(65 + e.extra.index) ? HELD : lost("Waffle calls it by a letter")}, told: {unit: /units are called A, B, C/}
};
const SECTION_PIN = {
  find: (e, ctx) => {
    const section = e.extra.parent, pack = section.extra.parent, defs = ctx.defsOf(pack), part = pack.extra.devices.length > 1 ? section.extra.index + 1 : undefined, f = e.fields;
    const view = ctx.symbolOf(pack, section.fields.cell + ".Normal"), pins = defs.map(d => d.symbol.pins.find(p => p.number === f.number && p.part === part));
    if (!defs.length) return null;
    if (view && !view.extra.pins[e.extra.position - 1]) return {pins: [], empty: true};
    return f.ignored && !(view && joined(view, section, e.extra.position, pack.extra.devices)) ? pins.some(Boolean) ? {missing: "an ignored pin is there"} : {pins: []} : pins.every(Boolean) || !f.number ? {pins} : {missing: "no pin " + f.number};
  },
  fields: {number: held, ignored: held, group: (v, e, ctx, t) => t.pins.every(p => (p?.swapGroup || "") === (v && v !== 127 ? String(v) : "")) ? HELD : lost("another swap group")}
};
// Symbol library (.OLB) definitions: Packages/* and Symbols/power symbol compare directly against model.library.
const LIB_VIEW = {
  find: (e, ctx) => { const defs = ctx.defsOf(e); return defs.length ? {defs} : {missing: "no library part for view " + e.fields.name}; },
  fields: {
    name: held, color: usual(DEFAULT),
    prefix: (v, e, ctx, t) => {
      const clean = v.trim().replace(/\?+$/, ""), pkgPrefix = (ctx.pkgOf(e)?.fields.prefix || "").trim().replace(/\?+$/, "");
      return t.defs.every(d => !v.trim() || d.prefix === clean || pkgPrefix && d.prefix === pkgPrefix) ? HELD : lost("the prefix is " + t.defs[0].prefix);
    },
    value: (v, e, ctx, t) => !v?.trim() || t.defs.every(d => d.value === v.trim()) ? HELD : lost("the value is " + t.defs[0].value),
    contentsView: inside,
    flags: (v, e, ctx, t) => {
      const dot = e.fields.name.lastIndexOf("."), cellUp = (dot >= 0 ? e.fields.name.slice(0, dot) : e.fields.name).toUpperCase();
      const isConvert = dot >= 0 && e.fields.name.slice(dot).toLowerCase() === ".convert", devices = ctx.pkgOf(e)?.extra.devices || [];
      const parts = devices.length > 1 ? new Set(devices.map((dev, i) => dev.fields.cell.toUpperCase() === cellUp ? i + 1 : 0).filter(Boolean)) : null;
      const partOk = p => !parts || parts.has(p.part) || p.part == null && devices.some((dev, i) => parts.has(i + 1) && dev.extra.pins.some(sp => sp.fields.number === p.number && !sp.fields.ignored));
      const pins = t.defs.flatMap(d => d.symbol.pins.filter(p => (!d.symbol.alternate || !!p.alt === isConvert) && partOk(p)));
      return pins.every(p => p.hidden || (v & 1 || p.hideName) && (!(v & 4) || p.hideNumber)) ? (v & 2 || !(v & 1) || !upright(e) ? HELD : lost("names along upright pins")) : lost("pin names or numbers are shown");
    }
  },
  outside: {library: SOURCE, contentsLibrary: SOURCE, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, unknownFlags: UNKNOWN},
  told: {flags: /names of its upright pins are turned/, color: SYMBOL_COLOUR}
};
const LIB_VIEW_PROPERTY = {
  find: (e, ctx) => {
    const defs = ctx.defsOf(e.extra.parent), {name} = e.fields, value = e.fields.value.trim();
    if (!defs.length) return {missing: "no library part"};
    const has = d => name.toUpperCase() === FOOTPRINT.toUpperCase() ? d.footprintName === value : name.toUpperCase() === "VALUE" ? d.value === value : d.parameters?.[name] === value;
    return defs.every(has) ? {defs} : {missing: "not a parameter of the library part"};
  },
  fields: {name: held, value: held}
};
const LIB_PACKAGE = {
  find: (e, ctx) => { const defs = ctx.defsOf(e); return defs.length ? {defs} : {missing: "no library part for " + e.fields.name}; },
  fields: {
    name: (v, e, ctx, t) => t.defs.every(d => d.name === v) ? HELD : lost("called " + t.defs[0].name),
    prefix: (v, e, ctx, t) => { const clean = v.trim().replace(/\?+$/, ""); return t.defs.every(d => !v.trim() || d.prefix === clean) ? HELD : lost("the prefix is " + t.defs[0].prefix); },
    pcbLibrary: usual(""),
    footprint: (v, e, ctx, t) => !v || t.defs.every(d => d.footprintName === v || ctx.viewsOf(e).some(vw => vw.extra.props.get(FOOTPRINT)?.trim() === d.footprintName)) ? HELD : lost("the footprint is " + t.defs[0].footprintName)
  },
  outside: {library: SOURCE}
};
const LIB_SECTION = {
  find: (e, ctx) => { const defs = ctx.defsOf(e.extra.parent), sections = e.extra.parent.extra.devices.length; return !defs.length ? {missing: "no library part"} : defs.every(d => sections < 2 || d.symbol.parts === sections) ? {defs} : {missing: "another number of units"}; },
  fields: SECTION.fields, told: SECTION.told
};
const LIB_SECTION_PIN = {
  find: (e, ctx) => {
    const section = e.extra.parent, pack = section.extra.parent, defs = ctx.defsOf(pack), part = pack.extra.devices.length > 1 ? section.extra.index + 1 : undefined, f = e.fields;
    if (!defs.length) return {missing: "no library part"};
    const views = ctx.viewsOf(pack), cellUp = section.fields.cell.toUpperCase();
    const view = views.find(v => v.fields.name.toUpperCase() === cellUp + ".NORMAL") || views.find(v => v.fields.name.toUpperCase().startsWith(cellUp + "."));
    if (view && !view.extra.pins[e.extra.position - 1]) return {pins: [], empty: true};
    const shared = isSharedNumber(pack.extra.devices, f.number), renamed = renamedPinNumbers(pack, view, section, e.extra.position, f.number, ctx);
    const partOk = p => part == null ? true : shared ? p.part === part || p.part == null : p.part === part;
    const pins = defs.map(d => renamed
      ? (renamed.names[renamed.earlier - 1] && d.symbol.pins.find(p => p.number === renamed.names[renamed.earlier - 1] && partOk(p))) || d.symbol.pins.find(p => renamed.names.includes(p.number) && partOk(p))
      : d.symbol.pins.find(p => p.number === f.number && partOk(p)));
    return f.ignored && !(view && joined(view, section, e.extra.position, pack.extra.devices)) ? pins.some(Boolean) ? {missing: "an ignored pin is there"} : {pins: []} : pins.every(Boolean) || !f.number ? {pins} : {missing: "no pin " + f.number};
  },
  fields: SECTION_PIN.fields
};
const POWER_SYMBOL = {
  find: (e, ctx) => { const def = ctx.libDef(e.extra.file, e.fields.name, "power"); return def ? {def} : {missing: "no library power symbol for " + e.fields.name}; },
  fields: {name: (v, e, ctx, t) => same(v, t.def.name, "the power symbol name"), color: usual(DEFAULT)},
  outside: {library: SOURCE, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT}, told: {color: SYMBOL_COLOUR}
};
const POWER_SYMBOL_PIN = {
  find: (e, ctx) => {
    const sym = e.extra.parent, def = ctx.libDef(sym.extra.file, sym.fields.name, "power");
    if (!def) return {missing: "no library power symbol"};
    const pin = def.symbol?.pins?.find(p => p.number === String(e.extra.position));
    return pin ? {def, pin} : {missing: "no pin on power symbol " + sym.fields.name};
  },
  fields: {
    name: (v, e, ctx, t) => plainName(t.pin.connectTo || "") === plainName(e.extra.parent.fields.name) && plainName(t.pin.name || "") === plainName(v || e.extra.parent.fields.name)
      ? HELD : lost("pin connectTo=" + JSON.stringify(t.pin.connectTo) + " name=" + JSON.stringify(t.pin.name)),
    bus: v => v ? lost("it is one net") : HELD,
    hotX: (v, e, ctx, t) => close(t.pin.x, v * UNIT) ? HELD : lost("the pin ends at " + [t.pin.x, t.pin.y]),
    hotY: (v, e, ctx, t) => close(t.pin.y, v * UNIT) ? HELD : lost("the pin ends at " + [t.pin.x, t.pin.y]),
    startX: (v, e, ctx, t) => close(t.pin.length || 0, Math.hypot(e.fields.startX - e.fields.hotX, e.fields.startY - e.fields.hotY) * UNIT) ? HELD : lost("the pin is " + t.pin.length + " long"),
    startY: (v, e, ctx, t) => close(t.pin.length || 0, Math.hypot(e.fields.startX - e.fields.hotX, e.fields.startY - e.fields.hotY) * UNIT) ? HELD : lost("the pin is " + t.pin.length + " long"),
    shape: (v, e, ctx, t) => (v & ~(1 | PIN.clock | PIN.dot | PIN.shown | PIN.global)) ? lost("a pin shape that is not known: " + v) : !!t.pin.clock === !!(v & PIN.clock) && !!t.pin.inverted === !!(v & PIN.dot) ? HELD : lost("pin clock/inverted differs"),
    type: (v, e, ctx, t) => t.pin.electrical === 7 ? HELD : lost("electrical is " + t.pin.electrical)
  },
  outside: {unknownWord: UNKNOWN, unknownA: UNKNOWN, unknownB: UNKNOWN, unknownC: UNKNOWN, typeEcho: FRAME}, told: {bus: BUS_PIN}
};

// ------------------------------------------------------------------ pages
const ZONES = /zones around its border/, BORDER = /own border lines, grid/;
// A page at the top has its own name. Below a block the sheet has the name of its schematic, or of its file when that is the
// root of another design, and that of the page when there are several.
function sheetName(page, ctx) {
  const s = ctx.schematicOf.get(page), {name} = page.fields; if (ctx.isRoot(s) && !ctx.isLower(s)) return name || stem(page.extra.file);
  return (ctx.isRoot(s) ? stem(page.extra.file) : s.fields.name) + (ctx.pagesOf.get(s).length > 1 ? " - " + name : "");
}
const PAGE = {
  find: (e, ctx) => { const doc = ctx.docOf(e); return doc ? {doc} : {missing: "no sheet with its name"}; },
  fields: {
    name: (v, e, ctx, t) => t.doc.name.replace(/ \(\d+\)$/, "") === sheetName(e, ctx) ? HELD : lost("the sheet is called " + t.doc.name), width: (v, e, ctx, t) => close(t.doc.schDrawing.width, v / (e.fields.metric ? 1000 : 1000 / 25.4)) ? HELD : lost("the sheet is " + t.doc.schDrawing.width + " wide"), height: (v, e, ctx, t) => close(t.doc.schDrawing.height, v / (e.fields.metric ? 1000 : 1000 / 25.4)) ? HELD : lost("the sheet is " + t.doc.schDrawing.height + " high"),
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
const named = (e, ctx) => modelNames(ctx).has(plainName(e.fields.name)) || alone(e, ctx) ? {} : {missing: "nothing in the model has this name"};
const alone = (e, ctx) => ctx.by("Page/net name").some(n => n.fields.name === e.fields.name && aloneName(n, ctx));
const TITLE_BLOCK = {
  find: (e, ctx) => ctx.items(e).length ? {} : {missing: "nothing is drawn"},
  fields: {name: held, symbol: held, x: held, y: held, rotation: held, mirror: held, color: v => usual(DEFAULT)(v), unusedTransform: reserved, keepInCorner: v => outside("Whether Capture moves it when the page changes its size."),
    ...Object.fromEntries(["pageCount", "pageNumber"].map(k => [k, (v, e, ctx) => !v || ctx.items(e).some(i => i.text === String(v)) ? HELD : lost("the block does not show " + v)]))},
  outside: {library: SOURCE, id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}
};
const TITLE_PROPERTY = {find: (e, ctx) => (ctx.docOf(e).parameters?.[e.fields.name] ?? "") === ctx.shows(e.extra.parent).props.get(e.fields.name) ? {} : {missing: "not a parameter of the sheet"},
  fields: {name: held, value: (v, e, ctx) => ctx.shows(e.extra.parent).props.get(e.fields.name) === v.trim() ? HELD : {...lost("Capture shows another value"), told: REPLACED}}};
const GRAPHIC = {
  find: (e, ctx) => ctx.items(e).length ? {list: ctx.items(e)} : {missing: "nothing is drawn"},
  fields: {name: usual(""), library: usual(""), symbol: usual(""), color: (v, e, ctx, t) => every(t, (s, paint) => inked(v, paint)), rotation: held, mirror: usual(0), unusedTransform: reserved},
  outside: {id: IDENTITY, x1: EXTENT, y1: EXTENT, x2: EXTENT, y2: EXTENT, x: EXTENT, y: EXTENT, typeEcho: FRAME, symbolKind: FRAME, unknownByte: UNKNOWN}
};

// ------------------------------------------------------------------ the design
// A row of the font list is compared at each text that uses it.
const FONT = {find: (e, ctx) => ctx.texts.includes(e.fields) ? {} : null, fields: Object.fromEntries("height weight italic underline strikeOut face".split(" ").map(k => [k, held])),
  outside: {width: "How wide Windows makes the letters of this height.", charSet: "The alphabet of its letters. Waffle does not use it, and the Import Report says so when a design has letters beyond ASCII.",
    ...Object.fromEntries("outPrecision clipPrecision quality pitchAndFamily".split(" ").map(k => [k, "How Windows finds and draws the font."])),
    escapement: "The turn of the letters. Each text that uses the font has its own turn.", orientation: "The turn of the letters. Each text that uses the font has its own turn.", unknownAfterFace: UNKNOWN}};
const USED_SLOTS = new Set(Object.values(SLOT));
const DEFAULT_FONT = {outside: {slot: CHECKED}, fields: {font: (v, e) => USED_SLOTS.has(e.fields.slot) ? HELD : outside("The font for one kind of text, when a text names none. Nobody knows which kind this row serves.")},
  find: () => ({})};
const allDrawn = (s, ctx) => ctx.pagesOf.get(s).length === s.extra.pages.length && ctx.pagesOf.get(s).every(p => ctx.docOf(p));
const DESIGN = {find: () => ({}), fields: {root: (v, e, ctx) => ctx.by("Schematic").some(s => s.extra.file === e.extra.file && s.fields.name.toUpperCase() === v.toUpperCase() && allDrawn(s, ctx)) ? HELD : lost("its pages are not there"), reserved, reservedSuffix: reserved},
  outside: {introduction: "Says whether the file is a design or a library.", major: "The version of the file's format.", minor: "The version of the file's format.", created: DATE, modified: DATE, highestOccurrence: COUNTER,
    defaultDrawnPrimitive: "What a new symbol starts with.", defaultPlacedPrimitive: "What a new symbol starts with."}};
// Capture lists the pages by their names, whatever their place in the file.
const inOrder = (s, ctx) => { const at = [...ctx.pagesOf.get(s)].sort((a, b) => a.fields.name.localeCompare(b.fields.name, "en", {numeric: true, sensitivity: "base"})).map(p => ctx.model.documents.indexOf(ctx.docOf(p))); return at.every((n, i) => !i || n > at[i - 1]); };
const SCHEMATIC = {find: (e, ctx) => ctx.reached.has(e) && allDrawn(e, ctx) ? {} : null, fields: {reserved,
  name: (v, e, ctx) => ctx.pagesOf.get(e).every(p => ctx.docOf(p).netScope === "hierarchical") ? HELD : lost("its labels would reach other sheets, or its ports not their block")}, outside: {highestId: COUNTER, objectIds: "The numbers of the objects on its pages, which the census reads one by one."}};

const CIS_FOOTPRINT_KEYS = new Set(["PCB FOOTPRINT", "JEDEC_TYPE", "ALT_SYMBOLS", "FOOTPRINT"]);
const CIS_REF_KEYS = new Set(["PART REFERENCE", "REFERENCE"]);
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cisVariantEntry = (parts, hit) => hit.instKey && Object.hasOwn(parts, hit.instKey) ? parts[hit.instKey]
  : Object.hasOwn(parts, hit.baseKey) ? parts[hit.baseKey] : null;
function cisBaseProps(partEntry, o, ctx) {
  const props = new Map();
  const put = (k, v) => {
    const ku = String(k || "").trim().toUpperCase(), s = String(v ?? "").trim();
    if (ku && s) props.set(ku, s);
  };
  const pack = ctx.packageOf(partEntry);
  if (pack?.fields.footprint) put("PCB Footprint", pack.fields.footprint);
  const sym = ctx.symbolOf(partEntry);
  if (sym?.extra.props) for (const [k, v] of sym.extra.props) put(k, v);
  if (partEntry.fields.value) put("Value", partEntry.fields.value);
  for (const [k, v] of partEntry.extra.props || []) put(k, v);
  for (const [k, v] of o.extra.props || []) put(k, v);
  return props;
}
function cisVariantKey(o, ctx) {
  const partEntry = ctx.objectOf.get(o);
  if (partEntry?.kind !== "Page/part") return null;
  const item = ctx.item(partEntry);
  if (!item) return null;
  const baseKey = item.link || item.id, place = ctx.placeOf.get(o), inst = place ? ctx.instance(place, partEntry) : null;
  const instKey = inst && (item.instanceRefs || inst.suffix) ? baseKey + "@" + inst.id : null;
  return {baseKey, instKey, ref: (place && ctx.refAt(place, partEntry)) || item.ref, partId: partEntry.fields.id, baseProps: cisBaseProps(partEntry, o, ctx)};
}
function cisFileData(file, ctx) {
  if (!ctx.cisData) ctx.cisData = new Map();
  if (ctx.cisData.has(file)) return ctx.cisData.get(file);
  const occs = new Map(), partIdCounts = new Map();
  for (const o of ctx.by("Occurrences/part")) {
    if (ancestors(o).at(-1).extra.file !== file || ctx.spoken.has(o)) continue;
    const target = cisVariantKey(o, ctx);
    if (!target) continue;
    occs.set(o.fields.id, target);
    partIdCounts.set(target.partId, (partIdCounts.get(target.partId) || 0) + 1);
  }
  const groupsByUp = new Map();
  for (const g of ctx.by("CIS/group")) if (g.extra.file === file) groupsByUp.set(g.fields.name.toUpperCase(), g);
  const groupListByUp = new Map();
  for (const gl of ctx.by("CIS/group list")) if (gl.extra.file === file) {
    for (const item of gl.fields.groups || []) groupListByUp.set(String(item.name || "").trim().toUpperCase(), item);
  }
  const updatesByGroupOcc = new Map();
  for (const u of ctx.by("CIS/group update")) {
    if (u.extra.file !== file) continue;
    const gUp = String(u.fields.group || "").trim().toUpperCase();
    let byOcc = updatesByGroupOcc.get(gUp);
    if (!byOcc) updatesByGroupOcc.set(gUp, byOcc = new Map());
    for (const rec of u.fields.updates || []) {
      const props = new Map();
      const keys = rec.keys || [], vals = rec.values || [];
      for (let i = 0; i < keys.length; i++) {
        const k = String(keys[i] || "").trim();
        if (!k) continue;
        const v = String(vals[i] ?? "");
        if (v.trim().toUpperCase() === "UNDEFINED") continue;
        props.set(k, v);
      }
      if (props.size) byOcc.set(rec.occId, props);
    }
  }
  const schInfoByPartId = new Map();
  for (const si of ctx.by("CIS/schematic info")) {
    if (si.extra.file !== file) continue;
    for (const rec of si.fields.entries || []) {
      let list = schInfoByPartId.get(rec.partId);
      if (!list) schInfoByPartId.set(rec.partId, list = []);
      const groups = rec.groups || [], states = rec.states || [], propSets = rec.properties || [];
      for (let i = 0; i < groups.length; i++) {
        const ps = propSets[i], props = new Map();
        if (ps) {
          const keys = ps.keys || [], vals = ps.values || [];
          for (let j = 0; j < keys.length; j++) {
            const k = String(keys[j] || "").trim();
            if (!k) continue;
            const v = String(vals[j] ?? "");
            if (v.trim().toUpperCase() === "UNDEFINED") continue;
            props.set(k, v);
          }
        }
        list.push({group: String(groups[i] || ""), state: String(states[i] ?? "").trim(), props});
      }
    }
  }
  const data = {occs, partIdCounts, groupsByUp, groupListByUp, updatesByGroupOcc, schInfoByPartId};
  ctx.cisData.set(file, data);
  return data;
}
const CIS_BOM_VARIANT = {
  find: (e, ctx) => {
    const list = ctx.model.variants || [], want = e.fields.name, wantUp = want.toUpperCase();
    const variant = list.find(v => v.name === want) || list.find(v => v.name?.toUpperCase() === wantUp);
    return variant ? {variant} : {missing: "no assembly variant named " + want};
  },
  fields: {
    name: held,
    groups: (groupNames, e, ctx, t) => {
      const file = e.extra.file, parts = t.variant.parts || {};
      const {occs, partIdCounts, groupsByUp, groupListByUp, updatesByGroupOcc, schInfoByPartId} = cisFileData(file, ctx);
      const excluded = [], excludedKeys = new Set(), decided = new Set(), alternates = [], approx = [];
      for (const rawName of groupNames) {
        const gName = String(rawName || "").trim(), gUp = gName.toUpperCase();
        if (!gUp || gUp === "COMMON") continue;
        const g = groupsByUp.get(gUp);
        if (!g) {
          approx.push({why: "CIS group " + gName + " is missing", told: new RegExp("CIS group .*" + escapeRe(gName) + ".* is missing", "i")});
          continue;
        }
        const gl = groupListByUp.get(gUp);
        if (gl?.subgroups?.length > 0) {
          approx.push({why: "subgroups in CIS group " + gName + " are not decoded", told: new RegExp("subgroups in group .*" + escapeRe(gName) + ".* are not decoded", "i")});
        }
        for (const {occId} of g.fields.section0 || []) {
          const hit = occs.get(occId);
          if (!hit) continue;
          const occKey = hit.instKey || hit.baseKey;
          if (decided.has(occKey)) continue;
          decided.add(occKey);
          excludedKeys.add(occKey);
          excluded.push({occId, hit, gName});
        }
        const byOcc = updatesByGroupOcc.get(gUp);
        for (const {occId} of g.fields.section1 || []) {
          const hit = occs.get(occId);
          if (!hit) continue;
          const occKey = hit.instKey || hit.baseKey;
          if (decided.has(occKey)) continue;
          const updProps = byOcc?.get(occId);
          let altProps = updProps?.size ? updProps : null;
          if (!altProps && partIdCounts.get(hit.partId) === 1) {
            const info = (schInfoByPartId.get(hit.partId) || []).find(p =>
              p.group.toUpperCase() === gUp && p.state !== "1" && p.state !== "0" && !/^dnp$/i.test(p.state) && p.props.size > 0);
            if (info) altProps = info.props;
          }
          if (!altProps) continue;
          let altValue, hasFootprint = false;
          const altParams = new Map();
          for (const [rawKey, rawVal] of altProps) {
            const k = String(rawKey || "").trim();
            if (!k) continue;
            const ku = k.toUpperCase();
            if (CIS_REF_KEYS.has(ku)) continue;
            const val = String(rawVal ?? ""), trimmed = val.trim();
            const baseVal = hit.baseProps.get(ku);
            if (baseVal !== undefined && trimmed === baseVal) continue;
            if (ku === "VALUE") {
              if (trimmed) altValue = trimmed;
              continue;
            }
            if (CIS_FOOTPRINT_KEYS.has(ku)) {
              if (trimmed) hasFootprint = true;
              continue;
            }
            if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
            altParams.set(k, val);
          }
          if (hasFootprint) approx.push({why: "footprint change on " + hit.ref + " not applied", told: new RegExp("Footprint change on .*" + escapeRe(hit.ref) + ".* is not applied", "i")});
          if (altValue !== undefined || altParams.size > 0) {
            decided.add(occKey);
            alternates.push({occId, hit, gName, altValue, altParams});
          }
        }
      }
      // Hard checks first so no approximation report row can mask missing DNP, over-DNP, or missing alternates.
      for (const {occId, hit, gName} of excluded) {
        const entry = cisVariantEntry(parts, hit);
        if (entry?.fitted !== false) return lost("occurrence " + occId + " (" + hit.ref + ") in group " + gName + " is not marked fitted=false in variant " + t.variant.name);
      }
      for (const [occId, hit] of occs) {
        const occKey = hit.instKey || hit.baseKey;
        if (excludedKeys.has(occKey)) continue;
        const entry = cisVariantEntry(parts, hit);
        if (entry?.fitted === false) return lost("occurrence " + occId + " (" + hit.ref + ") is unexpectedly marked fitted=false in variant " + t.variant.name);
      }
      for (const {occId, hit, gName, altValue, altParams} of alternates) {
        const entry = cisVariantEntry(parts, hit);
        if (entry?.fitted === false) return lost("occurrence " + occId + " (" + hit.ref + ") in section 1 of group " + gName + " is marked fitted=false in variant " + t.variant.name);
        if (altValue !== undefined && (entry?.alternate?.value ?? "") !== altValue) {
          return lost("occurrence " + occId + " (" + hit.ref + ") in group " + gName + " alternate value is " + JSON.stringify(entry?.alternate?.value) + ", source " + JSON.stringify(altValue));
        }
        const actualParams = entry?.alternate?.params || null;
        for (const [pk, pv] of altParams) {
          if (!actualParams || !Object.hasOwn(actualParams, pk) || String(actualParams[pk]).trim() !== pv.trim()) {
            return lost("occurrence " + occId + " (" + hit.ref + ") in group " + gName + " alternate parameter " + pk + " is " + JSON.stringify(actualParams?.[pk]) + ", source " + JSON.stringify(pv));
          }
        }
      }
      if (approx.length) {
        const rep = ctx.rowKind(file, "Assembly variant", e.fields.name);
        const unreported = approx.find(a => !(rep && (rep.status === "dropped" || rep.status === "approximated" && a.told.test(rep.reason))));
        const item = unreported || approx[0];
        return {...lost(item.why), told: item.told};
      }
      return HELD;
    }
  }
};
const CIS_GROUP = {
  find: e => ({missing: "CIS group " + e.fields.name + " has no BOM variant and was not reported as dropped"}),
  fields: {name: held, hasUpdate: held, section0: () => lost("not imported without a BOM variant"), section1: () => lost("not imported without a BOM variant")}
};
const openedAbove = (e, ctx) => ancestors(e).slice(1).every(p => p.kind !== "Occurrences/part" || ctx.placeOf.get(p)?.inside.has(ctx.objectOf.get(p)) && !!ctx.item(ctx.objectOf.get(p))?.sheet);
const ALPHABET = /Letters beyond ASCII are read as Western European/;
const RULES = {
  "CIS/BOM variant": CIS_BOM_VARIANT,
  "CIS/group": CIS_GROUP,
  Text: {find: () => ({missing: "its letters beyond ASCII can be of another alphabet"}), toldKind: ALPHABET, told: () => ALPHABET, fields: {text: () => lost("its letters beyond ASCII can be of another alphabet")}},
  Design: DESIGN, Font: FONT, "Default font": DEFAULT_FONT, Schematic: SCHEMATIC, Page: PAGE, "Schematic/page": {find: (e, ctx) => ctx.pagesOf.get(e.extra.parent).some(p => p.fields.name === e.fields.name && ctx.docOf(p)) ? {} : null, fields: {name: held, position: (v, e, ctx) => inOrder(e.extra.parent, ctx) ? HELD : lost("its sheets are in another order")}},
  "Design properties/property": {find: e => e.fields.name === "Library guid" ? {} : {missing: "a property of the design"}, outside: {name: IDENTITY, value: IDENTITY}},
  "Net bundles": {outside: {version: "The version of this list."}, find: () => ({}), fields: {count: usual(0)}},
  Occurrences: {find: () => ({}), fields: {name: held, reservedA: reserved, reservedB: reserved, reservedC: reserved}},
  "Occurrences/net": {find: (e, ctx) => !openedAbove(e, ctx) ? {missing: "its block's sheets are not opened"} : /^N\d+$/.test(e.fields.name) ? {} : named(e, ctx), outside: {id: IDENTITY}, fields: {name: (v, e, ctx, t) => !t || t.missing ? lost(t?.missing || "not opened") : named(e, ctx).missing ? outside("Capture made this name up, for pins that touch without a wire. import-orcad.cjs compares the pins of every net with Capture's netlist.") : HELD}}, "Occurrences/port": {find: named, fields: {name: held}, outside: {id: IDENTITY}},
  "Occurrences/part": {
    find: (e, ctx) => {
      const {object, first} = ctx.objectOf.has(e) ? placed(e, ctx) : {}, item = object && ctx.item(object), ref = e.fields.designator || e.fields.reference;
      return !item ? {missing: "it places nothing on its page"} : first ? (object.kind === "Page/block" ? item.name : item.ref) === ctx.shows(object).ref ? {object} : {missing: "another designator: " + (item.ref || item.name)}
        : (object.kind === "Page/block" ? item.name : ctx.refAt(ctx.placeOf.get(e), object)) === (ref || object.fields.reference) ? {object} : {missing: "another designator than " + (ref || object.fields.reference)};
    }, toldKind: /another name in another placement/,
    fields: {contents: (v, e, ctx, t) => v ? same(t.object.fields.contentsView, v, "the schematic inside") : HELD, reference: held, designator: held}, outside: {id: IDENTITY, object: IDENTITY}},
  "Occurrences/part/property": PLACED_PROPERTY, "Occurrences/title block/property": PLACED_PROPERTY, "Occurrences/off-page connector/property": PLACED_PROPERTY,
  "Occurrences/part/pin/property": {
    find: (e, ctx) => { const {object, first} = placed(e, ctx), {position} = e.extra.parent.fields; return object ? {first, object, pin: object.extra.pins.find(p => p.fields.ordinal === position + 1)} : {missing: "it places nothing on its page"}; },
    fields: {
      name: (v, e, ctx, t) => { if (!t || t.missing) return lost("it places nothing on its page"); return v === "Number" ? HELD : {...lost("a pin has no properties"), told: PIN_TOLD}; },
      value: (v, e, ctx, t) => {
        if (!t || t.missing) return lost("it places nothing on its page");
        return e.fields.name !== "Number" ? {...lost("a pin has no properties"), told: PIN_TOLD} : t.first ? ctx.shows(t.object).section < 0 ? {...lost("no section has it"), told: NO_SECTION} : t.pin && PLACED_PIN.find(t.pin, ctx).pin?.number === v ? HELD : lost("no pin has the number")
          : ctx.shows(t.object).numbers.get(e.extra.parent.fields.position + 1) === v ? HELD : {...lost("another placement has its own number"), told: SEVERAL};
      }
    }},
  "Occurrences/net/property": NAMED_PROPERTY, "Occurrences/port/property": NAMED_PROPERTY,
  "Page/net": {find: () => ({}), fields: {name: usual(""), reserved, color: usual(DEFAULT), style: usual(5), width: usual(3)}, outside: {id: IDENTITY}},
  "Page/net name": {find: named, fields: {name: held}, outside: {net: IDENTITY}},
  "Page/wire": WIRE, "Page/bus": WIRE, "Page/wire/label": LABEL, "Page/bus/label": LABEL,
  "Page/part": PART, "Page/part/property": PART_PROPERTY, "Page/part/display": PART_DISPLAY, "Page/part/pin": PLACED_PIN, "Page/part/pin/display": PIN_DISPLAY,
  "Page/part/extension 2": {outside: {unknownWord: UNKNOWN}, find: e => /Reference 0 /.test(e.fields.text) ? {} : {missing: "a mark on a property"}, toldKind: /mark on its designator is not kept/, told: {text: /mark on its designator is not kept/}, fields: {text: v => / Reference 0 /.test(v) ? HELD : lost("a mark on a property")}},
  "Page/block": BLOCK, "Page/block/display": {...CONNECTOR_DISPLAY, fields: {...CONNECTOR_DISPLAY.fields, name: v => v === "Reference" ? HELD : lost("another text")}}, "Page/block/symbol": BLOCK_SYMBOL, "Page/block/symbol/pin": BLOCK_SYMBOL_PIN, "Page/block/pin": BLOCK_PIN,
  "Page/port": CONNECTOR, "Page/power symbol": CONNECTOR, "Page/off-page connector": CONNECTOR,
  "Page/port/display": CONNECTOR_DISPLAY, "Page/power symbol/display": CONNECTOR_DISPLAY, "Page/off-page connector/display": CONNECTOR_DISPLAY,
  "Page/title block": TITLE_BLOCK, "Page/title block/property": TITLE_PROPERTY, "Page/title block/display": TITLE_DISPLAY,
  "Page/graphic": GRAPHIC, "Page/graphic/object": {find: () => ({}), fields: {name: usual(""), library: usual(""), color: usual(DEFAULT), ...Object.fromEntries("x1 y1 x2 y2".split(" ").map(k => [k, reserved]))}},
  "Cache/part view": VIEW, "Cache/part view/property": VIEW_PROPERTY, "Cache/part view/pin": VIEW_PIN, "Cache/part view/pin/display": PIN_DISPLAY,
  "Cache/part view/pin/property": PIN_PROPERTY, "Page/part/pin/property": PIN_PROPERTY,
  "Cache/part view/empty pin": {outsideKind: "A place without a pin."},
  "Cache/part view/display": {outsideKind: "Where a new part starts with its texts. Each placed part has its own."},
  "Cache/part cell": {find: VIEW.find, fields: {name: held, views: (v, e, ctx) => v.every(n => n.endsWith(".Normal") || n.endsWith(".Convert") && ctx.defsOf(e).length > 0 && ctx.defsOf(e).every(d => d.symbol?.alternate)) ? HELD : lost("another view of the part")}, outside: {library: SOURCE, id: IDENTITY}, told: {views: /Only the view that the sheet draws/}},
  "Cache/package": PACKAGE, "Cache/package/section": SECTION, "Cache/package/section/pin": SECTION_PIN,
  "Cache/title block symbol": {find: (e, ctx) => ctx.usersOf(e).some(u => ctx.items(u).length) ? {} : {missing: "nothing is drawn"}, fields: {name: held, color: usual(DEFAULT)}, told: {color: SYMBOL_COLOUR}, outside: VIEW.outside},
  "Cache/title block symbol/property": {outsideKind: "What a new title block starts with. Each title block has its own."},
  "Cache/title block symbol/display": {outsideKind: "Where a new title block starts with its texts. Each title block has its own."},
  "Part alias": {
    find: (e, ctx) => { const def = ctx.libDef(e.extra.file, e.fields.alias, "package"); return def ? {def, target: ctx.libDef(e.extra.file, e.fields.package, "package")} : {missing: "no library part for alias " + e.fields.alias}; },
    fields: {
      alias: (v, e, ctx, t) => same(v, t.def.name, "the alias name"),
      package: (v, e, ctx, t) => !t.target ? lost("target package " + v + " is not in the library")
        : t.def.prefix === t.target.prefix && t.def.footprintName === t.target.footprintName && t.def.symbol?.pins.length === t.target.symbol?.pins.length && t.def.symbol?.shapes.length === t.target.symbol?.shapes.length ? HELD : lost("alias " + e.fields.alias + " differs from target " + v)
    }
  },
  "Packages/part view": LIB_VIEW, "Packages/part view/property": LIB_VIEW_PROPERTY, "Packages/part view/pin": VIEW_PIN, "Packages/part view/pin/display": PIN_DISPLAY,
  "Packages/part view/pin/property": PIN_PROPERTY, "Packages/part view/empty pin": {outsideKind: "A place without a pin."},
  "Packages/part view/display": {outsideKind: "Where a new part starts with its texts. Each placed part has its own."},
  "Packages/part cell": {find: (e, ctx) => { const defs = ctx.defsOf(e); return defs.length ? {defs} : {missing: "no library part for cell " + e.fields.name}; }, fields: {name: held, views: (v, e, ctx, t) => v.every(n => /\.normal$/i.test(n) || /\.convert$/i.test(n) && (v.length === 1 || t.defs.every(d => d.symbol?.alternate))) ? HELD : lost("another view of the part")}, outside: {library: SOURCE}, told: {views: /Only the view that the sheet draws/}},
  "Packages/package": LIB_PACKAGE, "Packages/package/property": LIB_VIEW_PROPERTY, "Packages/package/section": LIB_SECTION, "Packages/package/section/pin": LIB_SECTION_PIN,
  "Symbols/power symbol": POWER_SYMBOL, "Symbols/power symbol/pin": POWER_SYMBOL_PIN, "Symbols/power symbol/pin/display": PIN_DISPLAY,
  "Symbols/power symbol/pin/property": PIN_PROPERTY, "Symbols/power symbol/property": LIB_VIEW_PROPERTY,
  "Symbols/power symbol/empty pin": {outsideKind: "A place without a pin."},
  "Symbols/power symbol/display": {outsideKind: "Where a new power symbol starts with its name. Each placed power symbol has its own."}
};
// The Cache lists a name with nothing behind it; the other streams of libraries, lists and counters.
const OUTSIDE = {
  "Cache/name without a definition": "A name with nothing behind it.", "Default page": "What a new page starts with. Each page has its own settings.", "Part field": "What Capture's list of parts calls its columns.",
  "Schematic/next number": COUNTER, "Occurrences/part/pin": "The number of a pin. What stands in place of the page's is one of its properties.", "Occurrences/title block": IDENTITY, "Occurrences/off-page connector": IDENTITY,
  "Design properties": "The list of the design's properties, each read by itself.",
  "Packages/copy": "A Capture editor backup copy stream, skipped by the importer.",
  "CIS/variant names": "CIS Variant Manager's name registry and last-active view selection; each BOM variant is verified from its BOM definition stream.",
  "CIS/BOM list": "Index of CIS BOM variant streams; each BOM variant stream is checked directly against model.variants.",
  "CIS/BOM ambiguity": "Cached CIS BOM ambiguity diagnostic payload written by Capture.",
  "CIS/BOM part data": "Cached CIS BOM occurrence list; live part exclusions are verified at CIS/BOM variant.",
  "CIS/group list": "Index of CIS variant group streams; group exclusions are checked through each CIS BOM variant.",
  "CIS/group update": "Cached CIS part-database property-update snapshot for a variant group.",
  "CIS/schematic store": "Index of schematics with cached CIS variant state.",
  "CIS/variant occ": "Cached per-schematic CIS variant occurrence counts.",
  "CIS/schematic info list": "Index of per-page CIS schematic info caches.",
  "CIS/schematic info": "Cached per-page CIS variant display metadata written by Capture; authoritative BOM variant membership is verified at CIS/BOM variant."
};
const SYMBOL_OF_WAFFLE = /^Cache\/(power|port|off-page) symbol/, CONNECTOR_PROPERTY = /^Page\/(port|power symbol|off-page connector|wire|bus|block)\/property$/;
function ruleOf(kind) {
  if (RULES[kind]) return RULES[kind];
  const last = kind.split("/").at(-1);
  if (SYMBOL_OF_WAFFLE.test(kind)) return {toldKind: OWN, told: () => OWN};
  if (CONNECTOR_PROPERTY.test(kind)) return {toldKind: /Its properties are not kept/, told: () => /Its properties are not kept/};
  if (/^(Page\/graphic\/object|(?:Cache|Packages)\/part view|Cache\/title block symbol|Symbols\/power symbol)\//.test(kind)) {
    if (last === "extension 6" && kind.endsWith("/text/extension 6")) return {outsideKind: "The anchor handle Capture keeps for editing the text; the text's box and top-left corner are already compared."};
    return last === "text" ? TEXT : last === "picture" ? PICTURE : last === "group" ? {find: () => ({}), fields: {x: held, y: held}, outside: {name: IDENTITY}} : last in {rectangle: 1, line: 1, arc: 1, ellipse: 1, polygon: 1, polyline: 1, bezier: 1} ? DRAWING : {};
  }
  return {};
}
function outsideOf(e, ctx) {
  if (ancestors(e).some(p => ctx.spoken.has(p))) return "Another of the opened designs places this sheet, and Capture shows what that one says.";
  if (/^Occurrences/.test(e.kind) && !ctx.isRoot(ctx.by("Schematic").find(s => s.extra.file === e.extra.file && s.extra.folder === ancestors(e).at(-1).extra.folder))) return "What Capture would show if this schematic were the root of the design.";
  if (/^Occurrences\/(part|title block|off-page connector)\/property$/.test(e.kind) && e.fields.name.startsWith("BiasValue ")) return "A result of a simulation, which PSpice writes again.";
  if (e.kind === "Text") return e.extra.used && /[^\0-\x7f]/.test(e.fields.text) && (ctx.written ||= JSON.stringify([ctx.model.documents, ctx.model.library])).includes(JSON.stringify(e.fields.text.trim()).slice(1, -1)) ? null : e.extra.used ? "A text that a record names by its number. It is compared there." : "No record of the file names this text.";
  if (e.kind === "Part alias" && !ctx.isLibraryFile(e.extra.file)) return "Another name to find a library part by.";
  if (!ctx.isLibraryFile(e.extra.file) && /^(Packages|Symbols)(\/[^$]|$)/.test(e.kind)) return COPY;
  if (ctx.isLibraryFile(e.extra.file) && e.kind === "Packages") return "The stream of one library package, whose cell, views and package records are each checked.";
  if (/ Directory(\/|$)|\$Types\$$/.test(e.kind)) return LISTING;
  if (e.kind === "CIS/group") {
    const hasBom = ctx.by("CIS/BOM variant").some(b => b.extra.file === e.extra.file);
    const hasItems = (e.fields.section0?.length || 0) > 0 || (e.fields.section1?.length || 0) > 0;
    if (hasBom || e.fields.name.toUpperCase() === "COMMON" || !hasItems) {
      return "CIS variant group membership table; live exclusions and alternates are verified at each CIS BOM variant that references the group.";
    }
    return null;
  }
  if (e.kind === "AdminData" || e.kind === "HSObjects") return Object.values(e.fields).every(v => v === 0) || e.kind === "AdminData" ? UNKNOWN : null;
  if (e.kind === "Font" && !ctx.texts.includes(e.fields)) return "No text uses this row.";
  if (e.kind === "Cache/part view/pin" || e.kind === "Packages/part view/pin" || e.kind === "Page/part/pin") { const why = leftOut(e, ctx); if (why) return why; }
  if (e.kind === "Packages/part view/pin/display") { const why = leftOut(e.extra.parent, ctx); if (why) return why; }
  const definition = ctx.definition(e);
  if (definition && !ctx.isLibraryFile(e.extra.file) && !ctx.usersOf(definition).length) return UNUSED;
  if (e.kind.endsWith("/property") && !/^Occurrences/.test(e.kind) && e.fields.value !== undefined && !nonempty(e)) return e.kind === "Page/part/property" && libraryValue(e, ctx) ? null : EMPTY;
  return null;
}
// A pin that the package ignores and joins to no other is not there.
function leftOut(e, ctx) {
  if (e.kind === "Packages/part view/pin") {
    const view = e.extra.parent, pack = ctx.pkgOf(view), devices = pack?.extra.devices || [];
    const dot = view.fields.name.lastIndexOf("."), cellUp = (dot >= 0 ? view.fields.name.slice(0, dot) : view.fields.name).toUpperCase();
    const matching = devices.filter(d => d.fields.cell.toUpperCase() === cellUp);
    return matching.length && matching.every(d => !!d.extra.pins[e.extra.position - 1]?.fields.ignored && !joined(view, d, e.extra.position, devices))
      ? "The package has no such pin: it is marked as ignored." : null;
  }
  const uses = e.kind === "Page/part/pin" ? [[e.extra.parent, e.fields.ordinal]] : ctx.usersOf(ctx.definition(e)).map(u => [u, e.extra.position]);
  const gone = ([part, at]) => { const devices = ctx.packageOf(part)?.extra.devices || [], d = devices[ctx.shows(part).section], view = d && ctx.symbolOf(part, d.fields.cell + ".Normal"); return !!d?.extra.pins[at - 1]?.fields.ignored && !(view && joined(view, d, at, devices)); };
  return uses.length && uses.every(gone) ? "The package has no such pin: it is marked as ignored." : null;
}
const toldOf = (spec, e, field) => field === null ? spec.toldKind : typeof spec.told === "function" ? spec.told(e, field) : spec.told?.[field];
const NON_POWER_REPORT_KIND = {"Symbols/port symbol": "Port symbol", "Symbols/off-page symbol": "Off-page connector", "Symbols/title block symbol": "Title block", "Symbols/check mark symbol": "ERC marker", "Symbols/bookmark symbol": "Bookmark symbol", "Symbols/pin shape symbol": "Pin shape"};
// What the Import Report says of an entry: the row of its object, or for a definition those of the objects that draw it. An
// approximation answers for a whole entry only where its reason names it.
function reportOf(ctx, e, field) {
  if (outsideOf(e, ctx)) return null;
  if (ctx.isLibraryFile(e.extra.file)) {
    const {file} = e.extra, pkg = ctx.pkgOf(e), def = ctx.definition(e);
    const raw = e.kind === "Text" ? ctx.rowKind(file, "Text", "Texts")
      : e.kind === "Part alias" ? ctx.rowKind(file, "Part alias", e.fields.alias)
      : pkg ? ctx.rowKind(file, "Package", pkg.fields.name)
      : def?.kind === "Symbols/power symbol" ? ctx.rowKind(file, "Power symbol", def.fields.name)
      : def ? ctx.rowKind(file, NON_POWER_REPORT_KIND[def.kind] || "Library symbol", def.fields.name) || ctx.rowKind(file, "Library symbol", def.fields.name)
      : null;
    if (!raw) return null;
    if (raw.status === "dropped" || raw.status === "notApplicable") return {status: "dropped", reason: raw.reason};
    const told = toldOf(ruleOf(e.kind), e, field);
    if (raw.status !== "approximated" || !raw.reason) return field !== null ? {status: "kept", reason: ""} : null;
    return field !== null || told?.test(raw.reason) ? {status: "approximated", reason: raw.reason} : null;
  }
  // What is inside a block whose sheets are not there is lost with them.
  const block = ancestors(e).slice(1).find(p => ctx.objectOf.get(p)?.kind === "Page/block"), why = block && ctx.rows.get(ctx.names.get(ctx.objectOf.get(block)))?.reason;
  if (why && UNLINKED.test(why) && !ctx.objectOf.has(e) && !ancestors(e).some(p => p.kind.startsWith("Occurrences/part/") && p.extra.parent === block)) return {status: "dropped", reason: why};
  const owner = ctx.owner(e), definition = ctx.definition(e), {file} = e.extra, page = ancestors(e).at(-1), unused = ctx.schematicOf.get(page) || page, net = ancestors(e).find(p => /^Occurrences\/(net|port)$/.test(p.kind));
  const word = e.kind === "Text" ? "Texts" : net ? (net.kind.endsWith("net") ? "Net " : "Port ") + net.fields.name : unused.kind === "Schematic" && !ctx.reached.has(unused) ? unused.fields.name : null;
  const raw = e.kind === "CIS/BOM variant" || e.kind === "CIS/group" ? [ctx.rowKind(file, "Assembly variant", e.fields.name)]
    : word ? [ctx.row(file, word)] : (owner ? [owner] : definition ? ctx.usersOf(definition) : []).map(o => ctx.rows.get(ctx.names.get(o)));
  if (!raw.length || raw.some(r => !r)) return null;
  if (raw.every(r => r.status === "dropped")) return {status: "dropped", reason: raw[0].reason};
  const active = raw.filter(r => r.status !== "dropped"), told = toldOf(ruleOf(e.kind), e, field);
  if (active.some(r => r.status !== "approximated" || !r.reason)) return field !== null ? {status: "kept", reason: ""} : null;
  if (active.length === 1) return field !== null || told?.test(active[0].reason) ? {status: "approximated", reason: active[0].reason} : null;
  return told && active.every(r => told.test(r.reason)) ? {status: "approximated", reason: active[0].reason} : field !== null ? {status: "kept", reason: ""} : null;
}
const slotOf = e => /\/label$/.test(e.kind) ? SLOT.label : e.extra.drawing === "text" ? textSlot(e) : SLOT.display;
function account(entries, imported) {
  const ctx = buildContext(entries, imported);
  // The row of the font list that each text on a page or in a used symbol has.
  ctx.texts = entries.filter(e => e.fields.font !== undefined && e.kind !== "Default font" && e.fields.mode !== 0
    && (ctx.isLibraryFile(e.extra.file) ? e.extra.drawing === "text" && /^(?:Packages\/part view|Symbols\/power symbol)\//.test(e.kind) : !/^(Packages|Symbols)/.test(e.kind) && (!ctx.definition(e) || ctx.usersOf(ctx.definition(e)).length)))
    .map(e => ctx.fontOf(e, e.fields.font, slotOf(e)));
  return accountRows(entries, ctx, {ruleOf, outside: OUTSIDE, outsideOf: e => outsideOf(e, ctx), reportOf: (e, field) => reportOf(ctx, e, field), parentReportOf: () => null, notesOf: e => /^CIS\//.test(e.kind) ? [] : ctx.notes});
}
module.exports = {FIXTURES, census, account};
