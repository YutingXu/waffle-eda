"use strict";
if (!globalThis.WaffleOrcadRecords && typeof require === "function") require("./orcad-records.js");
if (!globalThis.WaffleSchObjects && typeof require === "function") require("../schematic-authoring/sch-objects.js");
if (!globalThis.WaffleSchCurves && typeof require === "function") require("../schematic-authoring/sch-curves.js");
// OrCAD Capture designs (.DSN): each page of the root schematic, and of every schematic its blocks reach, becomes a sheet.
//
// OrCAD draws in 1/100 inch with y down the page, as Waffle does, and turns counterclockwise after it mirrors.
// Page names stay on their page, off-page connectors join the pages of one schematic and power symbols join the
// whole design: Waffle's "hierarchical" net scope.
globalThis.WaffleOrcadImport = (() => {
  const A = Waffle, F = () => WaffleImportFormats, R = () => WaffleOrcadRecords;
  const UNIT = .254, r6 = v => Math.round(v * 1e6) / 1e6 + 0, mm = p => [r6(p[0] * UNIT), r6(p[1] * UNIT)];

  // ------------------------------------------------------------ placement
  function turn([x, y], placed) {
    if (placed.mirror) x = -x;
    for (let n = 0; n < placed.turns; n++) [x, y] = [y, -x];
    return [x, y];
  }
  // Where a symbol's origin lies on the page. A placed pin says it exactly. A symbol without pins is placed by its
  // box, which OrCAD counts in whole grid steps from the origin.
  function origin(placed, symbol) {
    const pin = placed.pins?.find(p => symbol.pins[p.index - 1]);
    if (pin) { const hot = turn(symbol.pins[pin.index - 1].hot, placed); return [pin.at[0] - hot[0], pin.at[1] - hot[1]]; }
    const [x1, y1, x2, y2] = symbol.box, up = v => Math.ceil(v / 10) * 10, span = (lo, hi) => lo >= 0 ? [0, up(lo + hi)] : [lo, lo + up(hi - lo)];
    const xs = span(x1, x2), ys = span(y1, y2), b = A.bounds([turn([xs[0], ys[0]], placed), turn([xs[1], ys[1]], placed)]);
    return [placed.at[0] - b[0], placed.at[1] - b[1]];
  }
  const onPage = (p, placed, at) => { const q = turn(p, placed); return [q[0] + at[0], q[1] + at[1]]; };
  // A page point in the local coordinates of a placed Waffle item.
  function local(p, item) {
    const q = A.rotate([p[0] - item.x, p[1] - item.y], -item.angle);
    return [r6(item.mirror ? -q[0] : q[0]), r6(q[1])];
  }

  // ------------------------------------------------------------ text and drawings
  // OrCAD keeps the top left corner of a text's box, whichever way the text is turned.
  const CORNER = [{align: "left", baseline: "top", angle: 0}, {align: "right", baseline: "top", angle: 270}, {align: "right", baseline: "bottom", angle: 180}, {align: "left", baseline: "bottom", angle: 90}];
  const WIDTHS = [.1524, .3048, .508];
  const lines = text => text.split(/\r?\n/);
  // One drawing as native shapes, in millimetres. `place` moves a drawing's point to where it is wanted.
  function shapes(p, font, place = q => q) {
    const at = q => mm(place(q)), width = WIDTHS[p.width] ?? WIDTHS[0], fill = p.fill === 0;
    const path = (points, closed) => [{kind: "path", points: points.map(at), closed, fill: closed && fill, width}];
    switch (p.kind) {
      case "line": return path([p.a, p.b], false);
      case "rect": return path([p.a, [p.b[0], p.a[1]], p.b, [p.a[0], p.b[1]], p.a], true);
      case "polyline": return p.points.length > 1 ? path(p.points, false) : [];
      case "polygon": return p.points.length > 2 ? path([...p.points, p.points[0]], true) : [];
      case "bezier": {
        if (p.points.length < 4 || (p.points.length - 1) % 3) return [];
        const c = p.points.map(at), points = WaffleSchCurves.bezierPoints(c, 16);
        return [{...path([], false)[0], points, bezier: {controlPoints: c.map(q => [q[0] - c[0][0], q[1] - c[0][1]])}}];
      }
      case "ellipse": case "arc": {
        const c = [(p.a[0] + p.b[0]) / 2, (p.a[1] + p.b[1]) / 2], rx = Math.abs(p.b[0] - p.a[0]) / 2, ry = Math.abs(p.b[1] - p.a[1]) / 2, whole = p.kind === "ellipse";
        if (!rx || !ry) return path([p.a, p.b], false);
        const phase = q => Math.atan2((q[1] - c[1]) / ry, (q[0] - c[0]) / rx), from = whole ? 0 : phase(p.start);
        // An arc runs counterclockwise on the page, which is a falling angle with y down.
        const sweep = whole ? 360 : -(((from - phase(p.stop)) * 180 / Math.PI % 360 + 360) % 360 || 360), centre = at(c);
        const axis = angle => { const q = at([c[0] + rx * Math.cos(angle), c[1] + ry * Math.sin(angle)]); return [q[0] - centre[0], q[1] - centre[1]]; };
        const e = {c: centre, a: axis(from), b: axis(from + Math.PI / 2), sweep}, n = Math.ceil(Math.abs(sweep) / 7.5);
        F().spend(n);
        return [{...path([], whole)[0], points: Array.from({length: n + 1}, (_, k) => WaffleSchCurves.ellipsePoint(e, sweep * k / n)), ellipse: {a: e.a, b: e.b, sweep}}];
      }
      case "text": {
        const paint = {...font(p.font), ...CORNER[p.turns || 0]}, q = at(p.at), step = A.rotate([0, paint.size], paint.angle);
        return lines(p.text).map((text, n) => ({kind: "text", x: q[0] + step[0] * n, y: q[1] + step[1] * n, text, size: paint.size, schPaint: paint})).filter(s => s.text.trim());
      }
    }
    return [];
  }
  // ------------------------------------------------------------ pictures
  function png(w, h, rows) {
    const tag = s => Uint8Array.from(s, c => c.charCodeAt(0)), word = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
    const join = parts => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
    const chunk = (name, data) => { const body = join([tag(name), data]); return join([word(data.length), body, word(WaffleZip.crc32(body))]); };
    return join([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk("IHDR", join([word(w), word(h), Uint8Array.of(8, 2, 0, 0, 0)])), chunk("IDAT", WaffleZip.storedZlib(rows)), chunk("IEND", new Uint8Array(0))]);
  }
  // A Windows bitmap without compression as a PNG. Each `step` x `step` pixels become one.
  function bitmap(data, inches) {
    const v = new DataView(data.buffer, data.byteOffset, data.byteLength), head = v.getUint32(0, true), w = v.getInt32(4, true), tall = v.getInt32(8, true), h = Math.abs(tall), bits = v.getUint16(14, true);
    const colours = bits > 8 ? 0 : v.getUint32(32, true) || 1 << bits, start = head + colours * 4, stride = (w * bits + 31 >> 5) * 4;
    if (head < 40 || w < 1 || h < 1 || v.getUint32(16, true) || ![1, 4, 8, 24, 32].includes(bits) || start + stride * h > data.length) return null;
    const step = Math.max(1, Math.floor(w / Math.max(1, inches * 300))), W = Math.ceil(w / step), H = Math.ceil(h / step), rows = new Uint8Array(H * (W * 3 + 1));
    const pixel = (x, y) => { const row = start + (tall < 0 ? y : h - 1 - y) * stride, bit = x * bits;
      return bits > 8 ? row + bit / 8 : head + 4 * (data[row + (bit >> 3)] >> 8 - bits - (bit & 7) & (1 << bits) - 1); };
    for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
      const sum = [0, 0, 0]; let n = 0;
      for (let y = Y * step; y < Math.min(h, (Y + 1) * step); y++) for (let x = X * step; x < Math.min(w, (X + 1) * step); x++, n++) { const at = pixel(x, y); for (let k = 0; k < 3; k++) sum[k] += data[at + 2 - k]; }
      for (let k = 0; k < 3; k++) rows[Y * (W * 3 + 1) + 1 + X * 3 + k] = sum[k] / n;
    }
    return png(W, H, rows);
  }
  // Newer files keep the picture's own file behind a mark, with its length in text.
  const MARK = "~~CI_IMAGE~~";
  function picture(p, place = q => q) {
    let data = p.data, type = "png";
    if (new TextDecoder("latin1").decode(data.subarray(0, MARK.length)) === MARK) {
      data = data.subarray(MARK.length + 2 + data[MARK.length + 1]);
      if (data[0] === 0xff && data[1] === 0xd8) type = "jpeg"; else if (data[0] !== 0x89) return null;
    } else data = data.length > 40 ? bitmap(data, Math.abs(p.b[0] - p.a[0]) / 100) : null;
    const b = A.bounds([mm(place(p.a)), mm(place(p.b))]), src = data && "data:image/" + type + ";base64," + WaffleBase64.encode(data);
    return src && src.length <= 8e6 && b[2] > b[0] && b[3] > b[1] ? {id: A.id(), kind: "image", x: b[0], y: b[1], w: r6(b[2] - b[0]), h: r6(b[3] - b[1]), src, name: "Picture"} : null;
  }
  const UNDRAWN = {bitmap: "Pictures", ole: "Embedded objects of other programs", unknown: "Unknown drawings"};
  const asItem = s => s.kind === "text" ? {...s, id: A.id(), kind: "label", angle: 0} : {...s, id: A.id(), kind: "graphic"};

  // ------------------------------------------------------------ symbols
  const PIN = {clock: 2, dot: 4, shown: 0x20, global: 0x80}, NAMES_SHOWN = 1, NUMBERS_HIDDEN = 4;
  const SIDES = {right: 0, down: 90, left: 180, up: 270};
  // The side on which `to` lies, seen from `from`.
  function side(from, to) {
    const x = to[0] - from[0], y = to[1] - from[1];
    return Math.abs(x) >= Math.abs(y) ? x < 0 ? "left" : "right" : y < 0 ? "up" : "down";
  }
  const middle = b => /** @type {[number, number]} */ ([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]);
  // One section of a package: its view's drawing, and its pins with the numbers of that section.
  // `shorts` are groups of pin names that the package joins inside. A section leaves a pin that it ignores out, but one
  // of a group is on the net of the group's drawn pin, and so at its place.
  function section(view, slots, tag, font, net, free, shorts) {
    const out = {shapes: view.primitives.flatMap(p => shapes(p, font)).map(s => ({...s, style: "body", ...tag})), pins: [], text: []};
    view.pins.forEach((pin, index) => {
      if (!pin) return;
      if (slots[index]?.ignored) {
        const group = shorts.find(g => g.includes(pin.name.toUpperCase())), drawn = group && view.pins.find((p, n) => p && !slots[n]?.ignored && group.includes(p.name.toUpperCase()));
        if (drawn) { const [x, y] = mm(drawn.hot); out.pins.push({x, y, number: slots[index].number || free(index + 1), name: pin.name, hidden: true, electrical: 4, orientation: side(drawn.start, drawn.hot), length: 0, ...tag}); }
        return;
      }
      // No wire can reach a hidden pin. It lies inside the symbol here, where none passes by chance.
      const shown = !!(pin.shape & PIN.shown), inside = middle([...pin.start, ...middle(view.box)]);
      inside[0] += index / 10; // two of them at one place would join
      const [x, y] = mm(shown ? pin.hot : inside), start = mm(pin.start), length = r6(Math.hypot(x - start[0], y - start[1])), orientation = side(length ? pin.start : middle(view.box), pin.hot);
      const direction = A.PIN_DIR[orientation], names = !!(view.flags & NAMES_SHOWN), numbers = !(view.flags & NUMBERS_HIDDEN);
      const made = {x, y, number: slots[index]?.number || free(index + 1), name: shown ? pin.name : net(pin.name), hidden: !shown, electrical: pin.type <= 7 ? pin.type : 4, orientation, length, ...tag,
        ...(pin.shape & PIN.dot && {inverted: true}), ...(pin.shape & PIN.clock && {clock: true}), ...(!names && {hideName: true}), ...(!numbers && {hideNumber: true})};
      // A hidden pin joins the net of its name only when OrCAD calls it global.
      if (!shown && pin.type === 7 && !(pin.shape & PIN.global)) made.electrical = 4;
      out.pins.push(made);
      if (!shown) return;
      if (length) out.shapes.push(...A.pinArt(made, direction, length, tag));
      if (names && pin.name || numbers) out.text.push({start, end: [x, y], direction, name: names ? pin.name : "", number: numbers ? made.number : "", ...tag});
    });
    return out;
  }

  // ------------------------------------------------------------ connectors
  const POWER = /** @type {[RegExp, string][]} */ ([[/ARROW/, "arrow"], [/CIRCLE/, "circle"], [/WAVE/, "wave"], [/BAR/, "bar"], [/EARTH|CHASSIS|FIELD/, "earth"], [/SIGNAL/, "signal"], [/GND|GROUND|VSS|^0$/, "gnd"]]);
  const powerStyle = (symbol, net) => POWER.find(([test]) => test.test(symbol.toUpperCase()))?.[1] || WaffleSchObjects.powerStyleFor(net) || "bar";
  const PORT_IO = ["input", "bidirectional", "output"];

  // What every step of one import needs: the design, its texts and fonts, and the notes.
  function context(name, bytes) {
    const notes = F().notebook(), lost = new Map(), losing = where => () => lost.set(where, (lost.get(where) || 0) + 1);
    const design = R().open(bytes, losing("")), text = design.text;
    const font = index => { const f = design.fonts[Math.max(0, index - 1)]; return f ? {...f, size: r6((f.size || 9) * UNIT)} : {family: "Arial", size: 9 * UNIT}; };
    // OrCAD compares names without case. The first spelling stands for all.
    // A bus such as D[7:0] is D[7..0] in Waffle.
    const spelling = new Map(), net = s => { const name = s.trim().replace(/\[(\d+)[:-](\d+)\]$/, "[$1..$2]"), k = name.toUpperCase(); if (!spelling.has(k)) spelling.set(k, name); return spelling.get(k); };
    const omit = what => notes.add(what + " omitted");
    // The properties of a record, by name.
    const propertiesOf = record => {
      const out = new Map(), put = (k, v) => { if (v.trim()) out.set(k, v.trim()); };
      for (const [k, v] of record?.pairs || []) put(text(k), text(v));
      for (const [k, v] of record?.values || []) put(k, v);
      return out;
    };
    // One drawing as items of a sheet.
    function drawn(p, page, place) {
      const made = p.kind === "bitmap" ? [picture(p, place)].filter(Boolean) : shapes(p, font, place).map(asItem);
      if (!made.length && UNDRAWN[p.kind]) notes.add(UNDRAWN[p.kind] + " omitted on sheet " + page.title);
      return made;
    }
    return {name, design, text, font, net, notes, lost, losing, omit, propertiesOf, drawn};
  }

  // ------------------------------------------------------------ parts and blocks
  // Makes the placed parts, and the library definitions they share.
  function partsOf({name, design, text, font, net, notes, omit, propertiesOf}, defs) {
    const made = new Map(), boxed = new Set(), BOXED = "Parts drawn as boxes, because the design has no symbol that fits their pins";
    const FOOTPRINT = "PCB Footprint", FIXED = new Set(["Part Reference", "Reference", "Value", FOOTPRINT]);
    const parametersOf = properties => { const out = {}; for (const [k, v] of properties) if (!FIXED.has(k)) F().put(out, k, v); return out; };
    // The symbol a part is drawn with, and where. When the design has none, or one whose pins are not where the page has
    // them, a box stands in for it, with its pins at their places on the page: the part keeps its nets.
    function drawnAs(q) {
      const own = design.symbol(q.library, q.symbol), at = own && origin(q, own), pinOf = p => own?.pins[p.index - 1];
      const fits = p => pinOf(p) && onPage(pinOf(p).hot, q, at) + "" === p.at + "" && (pinOf(p).shape & PIN.shown || !p.wire);
      if (own && q.pins.every(fits)) return {own, at, turns: q.turns, mirror: q.mirror};
      const inside = ([x, y]) => [x - q.at[0], y - q.at[1]], a = inside(q.box), b = inside(q.box.slice(2)), pins = [];
      for (const p of q.pins) pins[p.index - 1] = {name: "", type: 4, ...pinOf(p), start: inside(p.at), hot: inside(p.at), shape: pinOf(p) && !p.wire ? pinOf(p).shape : PIN.shown};
      notes.add(BOXED); boxed.add(q);
      return {at: q.at, turns: 0, mirror: false, standIn: q.id,
        own: {prefix: "", ...own, flags: 0, box: [...a, ...b], pins: Array.from(pins, p => p || null), primitives: [{kind: "rect", a, b, fill: 1}]}};
    }
    // A placed part repeats only the properties that differ from its library's.
    function definition(q, {own, standIn = 0}, placed) {
      const library = text(q.library), dot = q.symbol.lastIndexOf("."), view = q.symbol.slice(dot);
      const pack = design.package(q.library, q.package);
      const inherited = propertiesOf(own), footprint = placed.get(FOOTPRINT) || inherited.get(FOOTPRINT) || pack?.footprint || "";
      const key = JSON.stringify([library, q.package, pack ? view : q.symbol, footprint, standIn]);
      if (made.has(key)) return made.get(key);
      const devices = pack?.devices.length ? pack.devices : [{pins: []}], several = devices.length > 1;
      // A pin without a number gets its position, or the next number that no other pin of the package has.
      const taken = new Set(devices.flatMap(d => d.pins.map(p => p.number)));
      const free = n => { while (taken.has(String(n))) n++; taken.add(String(n)); notes.add("Pins without a number in the design, numbered by their position in " + (q.package || q.ref)); return String(n); };
      // Written as (A,B)(C,D), or as A,B.
      const shorts = (inherited.get("PACK_SHORT") || "").toUpperCase().split(/[()]+/).filter(Boolean).map(g => g.split(",").map(s => s.trim()));
      const symbol = {shapes: [], pins: []}, pins = [];
      devices.forEach((device, index) => {
        const drawn = index === q.device || !several ? own : design.symbol(q.library, device.cell + view);
        if (!drawn) return;
        const s = section(drawn, device.pins, several ? {part: index + 1} : {}, font, net, free, several ? [] : shorts);
        for (const p of drawn.primitives) if (UNDRAWN[p.kind]) omit(UNDRAWN[p.kind] + " in symbols");
        symbol.shapes.push(...s.shapes); symbol.pins.push(...s.pins); pins.push(...s.text);
      });
      if (several) symbol.parts = devices.length;
      const def = defs.add({id: A.id(), name: q.package || q.symbol.slice(0, Math.max(dot, 0)) || q.ref, category: "OrCAD symbols", prefix: pack?.prefix || own.prefix || A.designatorPrefix(q.ref), value: text(q.value),
        symbol, ...(pins.length && {schDrawing: {pins}}), footprintName: footprint, parameters: parametersOf(inherited), sourceName: name}, key);
      made.set(key, def);
      return def;
    }
    function part(q) {
      const drawing = drawnAs(q), {mirror, turns} = drawing, placed = propertiesOf(q), def = definition(q, drawing, placed), [x, y] = mm(drawing.at);
      const out = /** @type {any} */ ({id: A.id(), kind: "part", def: def.id, ref: q.ref, value: new Map(q.values).get("Value") || text(q.value), link: "", pinNets: {}, x, y, angle: turns * 270 % 360,
        ...(mirror && {mirror: true}), ...(def.symbol.parts && {unit: q.device + 1}), showRef: false, showValue: false}), parameters = parametersOf(placed);
      if (Object.keys(parameters).length) out.parameters = parameters;
      for (const d of q.displays) {
        const key = text(d.name), at = local(mm([q.at[0] + d.at[0], q.at[1] + d.at[1]]), out), corner = CORNER[d.turn], paint = {...font(d.font), ...corner, angle: (corner.angle - out.angle + 360) % 360};
        if (!d.mode) continue;
        if (key === "Part Reference" || key === "Reference") { out.refAt = at; out.showRef = true; (out.schPaint ||= {}).ref = paint; }
        else if (key === "Value") { out.valueAt = at; out.showValue = true; (out.schPaint ||= {}).value = paint; }
        else {
          const value = key === FOOTPRINT ? def.footprintName : placed.get(key) || def.parameters[key];
          if (!value || !F().put(out.paramShow ||= {}, key, true)) continue;
          F().put((out.schPaint ||= {}).parameters ||= {}, key, {...paint, at, text: value, ...(d.mode === 2 && {caption: key})});
        }
      }
      return out;
    }
    // A block of a hierarchical design. `link` gives it its sheet.
    function block(q) {
      const at = origin(q, q.block), [x1, y1, x2, y2] = q.block.box, b = A.bounds([[x1, y1], [x2, y2]].map(p => mm(onPage(p, q, at)))), entries = [];
      const out = {id: A.id(), kind: "sheetsymbol", x: b[0], y: b[1], w: Math.max(b[2] - b[0], 1), h: Math.max(b[3] - b[1], 1), name: q.ref, sheet: "", entries};
      for (const p of q.pins) {
        const pin = q.block.pins[p.index - 1], [x, y] = mm(p.at); if (!pin) continue;
        const {side} = WaffleSchObjects.edgeAt(out, [x, y]);
        entries.push({id: A.id(), name: net(pin.name), side, offset: r6(side === "top" || side === "bottom" ? x - b[0] : y - b[1]), io: PORT_IO[pin.type] || "unspecified"});
      }
      return out;
    }
    return {part, block, boxed};
  }

  // ------------------------------------------------------------ pages
  const blank = (sourceName, title, width, height) => Object.assign(A.sheet("schematic", title), {sourceName, grid: 2.54, sheetOrigin: "top-left", netScope: "hierarchical",
    schDrawing: {width: r6(width), height: r6(height), grid: 2.54, border: true, zones: false, frame: []}});
  // Makes a sheet from a page, and tells the import report what each record became.
  function sheetsOf({name, design, text, font, net, notes, omit, propertiesOf, drawn}, {part, block, boxed}, sink) {
    // A symbol on the page that names its net: where it connects, and the way it points from there. Its record names
    // its wire, and it is at the nearer end of that: some libraries count a box another way than `origin` does.
    function connector(q, wire, astray) {
      const symbol = design.symbol(q.library, q.symbol), pin = symbol?.pins.find(Boolean);
      if (!pin) return null;
      const at = onPage(pin.hot, q, origin(q, symbol)), away = p => Math.hypot(p[0] - at[0], p[1] - at[1]);
      const end = !wire ? at : away(wire.a) <= away(wire.b) ? wire.a : wire.b, [x, y] = mm(end);
      if (away(end) > 15 || q.wire && !wire) astray(); // more than a grid step and a half
      return {x, y, points: side(turn(pin.hot, q), turn(middle(symbol.box), q))};
    }
    // OrCAD names a net after its power symbol, then its off-page connector, then its labels, and makes a name for one
    // that has none. Waffle prefers a label to a connector, so the net's first wire carries OrCAD's name.
    function ownNames(page, wires) {
      const names = new Map(), several = q => { const k = wires.get(q.wire)?.net; return page.nets.get(k)?.length > 1 ? k : null; };
      for (const w of [...page.wires].sort((a, b) => a.id - b.id)) if (!w.bus && !page.nets.has(w.net) && !names.has(w.net)) names.set(w.net, "N" + String(w.id).padStart(5, "0"));
      for (const q of page.offPage) { const k = several(q); if (k !== null && !names.has(k)) names.set(k, net(text(q.name))); }
      for (const q of page.globals) names.delete(several(q));
      return names;
    }
    // OrCAD joins power pins of one name on a part without drawing it, or to a wire elsewhere. A label on each of them
    // says so here. Hidden pins need none: they join by their name.
    function joinedPins(page) {
      const wired = new Set(page.wires.map(w => w.net)), groups = new Map(), labels = new Map();
      const shown = (q, p) => (design.symbol(q.library, q.symbol)?.pins[p.index - 1]?.shape ?? PIN.shown) & PIN.shown;
      for (const q of page.parts) for (const p of q.pins) if (!p.wire && page.nets.has(p.net) && shown(q, p)) groups.set(p.net, [...groups.get(p.net) || [], p]);
      for (const [k, pins] of groups) if (wired.has(k) || new Set(pins.map(p => p.at + "")).size > 1) {
        const [name] = page.nets.get(k), taken = !wired.has(k) && [...page.nets].some(([other, names]) => other !== k && names.includes(name));
        for (const p of pins) labels.set(p, net(taken ? name + "_" + k : name));
      }
      return labels;
    }
    function sheet(page, number, folder) {
      const doc = blank(name, page.title, page.width, page.height);
      // Adds what one record became, and tells the import report.
      function put(kind, id, items, reason) {
        doc.items.push(...items);
        if (!sink) return;
        const source = {file: name, object: page.title + "/" + kind + " " + id};
        if (items.length && sink.track) sink.track(kind, reason ? "approximated" : "kept", source, items, reason);
        else sink.add(kind, items.length ? reason ? "approximated" : "kept" : "dropped", source, reason);
        for (const i of items) sink.produced?.("schematic", source, i);
      }
      const wires = new Map(page.wires.map(w => [w.id, w])), names = ownNames(page, wires), joined = joinedPins(page);
      const astray = () => notes.add("Pins or connectors are not on the wire the file names for them on sheet " + page.title + ". Check its nets");
      // A label where another net crosses would name both, so it moves along its own wire.
      const nearest = WaffleGeometry.projectPointOnSegment, crossing = (p, k) => page.wires.some(w => w.net !== k && A.nearSegment(p, mm(w.a), mm(w.b)) < .01);
      function clear(at, a, b, k) {
        const long = Math.hypot(b[0] - a[0], b[1] - a[1]), step = 5 * UNIT;
        for (let n = 0; n * step <= long; n++) for (const way of [1, -1]) {
          const p = nearest([at[0] + (b[0] - a[0]) / long * step * n * way, at[1] + (b[1] - a[1]) / long * step * n * way], a, b);
          if (!crossing(p, k)) return p;
        }
        return at;
      }
      const dots = new Set();
      for (const w of page.wires) {
        const a = mm(w.a), b = mm(w.b), named = !w.bus && names.get(w.net), items = /** @type {any[]} */ ([{id: A.id(), kind: w.bus ? "bus" : "wire", points: [a, b], ...(named && {net: named})}]);
        names.delete(w.net);
        for (const [bit, p] of [[1, a], [2, b]]) if (w.dots & +bit && !dots.has(p + "")) { dots.add(p + ""); items.push({id: A.id(), kind: "junction", x: p[0], y: p[1]}); }
        for (const n of w.aliases) {
          const at = clear(nearest(mm(n.at), a, b), a, b, w.net), f = font(n.font);
          items.push({id: A.id(), kind: "netlabel", x: r6(at[0]), y: r6(at[1]), text: net(n.text), angle: n.turn % 4 * 270 % 360, size: f.size});
        }
        put(w.bus ? "Bus" : "Wire", w.id, items);
      }
      for (const e of page.busEntries) {
        const [x, y] = mm(e.a), [dx, dy] = mm([e.b[0] - e.a[0], e.b[1] - e.a[1]]);
        // Waffle's entry runs up to the right at angle 0, and `size` along each axis.
        put("Bus entry", e.a.join(), [{id: A.id(), kind: "busentry", x, y, size: r6(Math.hypot(dx, dy) / Math.SQRT2), angle: r6((Math.atan2(dy, dx) * 180 / Math.PI + 405) % 360)}]);
      }
      for (const q of page.parts) {
        const items = [q.block ? block(q) : part(q)];
        q.item = items[0];
        for (const p of q.pins) if (joined.has(p)) { const [x, y] = mm(p.at); items.push({id: A.id(), kind: "netlabel", x, y, text: joined.get(p), size: 1.27}); }
        // Every pin with a wire is at an end of it. A file where one is not is damaged, or of a kind Waffle does not know.
        for (const p of q.pins) if (p.wire && p.wire !== R().TOUCHED) { const w = wires.get(p.wire); if (w?.a + "" !== p.at + "" && w?.b + "" !== p.at + "") astray(); }
        // OrCAD draws its no-connect mark on a pin. On a wired pin it says nothing.
        for (const p of q.pins) if (p.flagged && !p.wire && !p.net) { const [x, y] = mm(p.at); items.push({id: A.id(), kind: "noerc", x, y}); }
        put(q.block ? "Hierarchical block" : "Part", q.ref + " " + q.id, items, q.block ? q.unlinked : boxed.has(q) ? "It is drawn as a box, because the design has no symbol that fits its pins." : undefined);
      }
      const connect = (kind, list, make) => {
        for (const q of list) {
          const c = connector(q, wires.get(q.wire), astray), label = net(text(q.name) || q.symbol);
          if (!c) { omit(kind + "s without a symbol: " + label); put(kind, label + " " + q.id, [], "Its symbol is missing from the design."); continue; }
          put(kind, label + " " + q.id, [{id: A.id(), x: c.x, y: c.y, text: label, ...make(q, c)}]);
        }
      };
      connect("Power symbol", page.globals, (q, c) => ({kind: "power", style: powerStyle(q.symbol, text(q.name)), direction: (4 - SIDES[c.points] / 90) % 4, showName: q.displays.some(d => d.mode)}));
      connect("Off-page connector", page.offPage, (q, c) => ({kind: "offsheet", angle: SIDES[c.points]}));
      connect("Port", page.ports, (q, c) => ({kind: "port", angle: SIDES[c.points], io: PORT_IO[q.type] || "unspecified"}));
      for (const [n, p] of page.graphics.entries()) {
        const items = drawn(p, page); put("Drawing", p.kind + " " + (n + 1), items, items.length ? undefined : UNDRAWN[p.kind] ? UNDRAWN[p.kind] + " of this type are not imported." : "The drawing is empty.");
      }
      for (const q of page.titleBlocks) titleBlock(q, page, number, folder, put);
      return doc;
    }
    // As Capture prints it on the sheet.
    const day = seconds => new Date(seconds * 1000).toLocaleDateString("en-US", {weekday: "long", year: "numeric", month: "long", day: "2-digit", timeZone: "UTC"});
    function titleBlock(q, page, number, folder, put) {
      const symbol = design.symbol(q.library, q.symbol), items = [];
      if (symbol) { const at = origin(q, symbol), place = p => onPage(p, q, at); for (const p of symbol.primitives) items.push(...drawn(p, page, place)); }
      const values = new Map([["Page Size", page.sizeName], ["Page Number", String(q.number || number)], ["Page Count", String(q.count || folder.pages.length)], ["Schematic Name", folder.name], ["Page Name", page.name],
        ["Page Create Date", day(page.created)], ["Page Modify Date", day(page.modified)],
        ...propertiesOf(q)]);
      for (const d of q.displays) {
        const key = text(d.name), value = values.get(key);
        if (value && d.mode) items.push(...shapes({kind: "text", at: [q.at[0] + d.at[0], q.at[1] + d.at[1]], font: d.font, turns: d.turn, text: d.mode === 2 ? key + " = " + value : value}, font).map(asItem));
      }
      put("Title block", q.id, items, symbol ? undefined : "Its symbol is missing from the design.");
    }

    return sheet;
  }

  // ------------------------------------------------------------ the hierarchy
  const collator = new Intl.Collator("en", {numeric: true, sensitivity: "base"}), fileKey = path => path.split(/[\\/]/).pop().toUpperCase();
  // The schematics that the blocks of `folder` lead to, itself first. Each is there once, however often it is placed.
  function reach(folder, out = new Set()) {
    if (!out.has(folder)) { out.add(folder); for (const q of folder.parts.values()) if (q.child) reach(q.child, out); }
    return out;
  }
  // Reads the pages of the root and of what its blocks lead to. A block whose sheets are in a file of `others` is `away`.
  function schematics({name, design, text, notes, losing}, others) {
    const titles = new Set(), title = s => { let out = s, n = 2; while (titles.has(out.toUpperCase())) out = s + " (" + n++ + ")"; titles.add(out.toUpperCase()); return out; };
    (function open(folder, above) {
      // OrCAD Capture lists the pages of a schematic by name, and designers number them for that.
      folder.pages.sort(collator.compare);
      const root = folder === design.root, single = folder.pages.length === 1;
      folder.sheets = folder.pages.map(p => {
        const sheet = title(root ? p || F().stem(name) : single ? folder.name : folder.name + " - " + p);
        return Object.assign(design.page(folder, p, losing(sheet)), {title: sheet});
      });
      folder.parts = new Map(folder.sheets.flatMap(p => p.parts).map(q => [q.id, q]));
      for (const q of folder.parts.values()) if (q.block) {
        const file = text(q.file), target = text(q.schematic), child = design.folders.get(target.toUpperCase()), found = others.filter(f => fileKey(f) === fileKey(file)).length;
        if (file) { if (found === 1) q.away = {file: fileKey(file), target: target.toUpperCase()}; else q.unlinked = "Its sheets are in " + file.split(/[\\/]/).pop() + (found ? ", and several of the opened files have that name." : ". Open both files together."); }
        else if (!child) q.unlinked = "The design has no schematic " + target + ".";
        else if (above.includes(child)) q.unlinked = "Its schematic contains itself.";
        else { q.child = child; if (!child.sheets) open(child, [...above, child]); }
        if (q.unlinked) notes.add("Blocks without their sheets: " + q.ref + ". " + q.unlinked);
      }
    })(design.root, [design.root]);
  }
  // What Capture shows of a part is what its first placement says (`placed`): its properties and its designator.
  function settle(folder, tree) {
    for (const o of tree) {
      const q = folder.parts.get(o.of); if (!q) continue;
      q.placed ||= o; q.values ||= o.values; if (q.child) settle(q.child, o.children);
    }
  }
  // A schematic below a block is one sheet. When it has several pages, or connectors between them, that is a sheet with a
  // block for each page: Waffle joins the connectors of the sheets below one sheet, so those of two placements stay apart.
  function cover(folder, name, title) {
    if (folder.top) return [];
    const pages = folder.docs, GRID = 2.54, W = 20 * GRID, x = 20 * GRID;
    if (pages.length === 1 && !folder.sheets[0].offPage.length) { folder.top = pages[0]; return []; }
    const doc = folder.top = blank(name, title, x * 2 + W, 0), drawn = new Set(); let y = 4 * GRID;
    for (const page of pages) {
      const ports = [...new Map(page.items.filter(i => i.kind === "port").map(i => [i.text, i])).values()], h = Math.max(ports.length + 1, 4) * GRID, at = n => r6((n + 1) * GRID);
      doc.items.push({id: A.id(), kind: "sheetsymbol", x, y, w: W, h, name: page.name, sheet: page.id, entries: ports.map((p, n) => ({id: A.id(), name: p.text, side: "left", offset: at(n), io: p.io}))});
      // A port of several pages is drawn once. Labels of its name join it.
      ports.forEach((p, n) => {
        const place = {id: A.id(), x, y: r6(y + at(n)), text: p.text, angle: 180};
        doc.items.push(drawn.has(p.text) ? {...place, kind: "netlabel", size: 1.27} : {...place, kind: "port", io: p.io});
        drawn.add(p.text);
      });
      y = r6(y + h + 4 * GRID);
    }
    doc.schDrawing.height = y;
    return [doc];
  }
  // Gives every part and block of the designs `tops`, and of the sheets that they open, the designator that Capture shows:
  // that of its placement, or the page's when the placement has none. A part has the one of its first placement, and on a
  // sheet that is placed several times each other one that is not the same.
  function annotate(tops) {
    const uses = new Map(), places = [], linked = new Set();
    for (const {design, tree, notes} of tops) {
      const folders = [...reach(design.root)], pages = new Map(folders.flatMap(f => f.docs.map((d, n) => [d, f.sheets[n].parts]))), records = new Map([...pages.values()].flat().map(q => [q.item, q]));
      const documents = [...new Set(folders.flatMap(f => f.top ? [f.top, ...f.docs] : f.docs))], byId = list => new Map(list.map(o => [o.of, o])), inside = new Map();
      for (const i of WaffleHierarchy.instances({documents}).instances) {
        const above = i.parent ? inside.get(i.parent) : byId(tree), block = records.get(i.symbol), here = block ? byId(above.get(block.id)?.children || []) : above, parts = pages.get(i.doc) || [];
        inside.set(i, here); uses.set(i.doc, (uses.get(i.doc) || 0) + 1); places.push({i, here, parts});
        for (const q of parts) {
          const o = here.get(q.id); if (!o) continue;
          if (o.numbered) notes.add("Pin numbers that belong to one placement of a part are not kept: " + (o.ref || q.ref));
          if (!q.block && JSON.stringify(q.values || []) !== JSON.stringify(o.values)) notes.add("Parts whose placements have different properties, which have those of one placement: " + (o.ref || q.ref));
        }
      }
      link(folders);
    }
    for (const q of new Set(places.flatMap(p => p.parts))) { q.item[q.block ? "name" : "ref"] = q.placed?.ref || q.ref; delete q.item.instanceRefs; }
    for (const {i, here, parts} of places) if (uses.get(i.doc) > 1) for (const q of parts) if (!q.block) {
      const ref = here.get(q.id)?.ref || q.ref; if (ref !== q.item.ref || !ref.includes("?")) F().put(q.item.instanceRefs ||= {}, i.id, ref);
    }
    // The sections of one package share the link of the first, which makes them one part. A link is the record's id, not
    // the designator: it stays with the part when the design is annotated again. Ids of two designs can be equal, their
    // creation dates are not, and a design keeps its date when it is saved. Ids of two schematics can be equal too.
    function link(folders) {
      const packages = new Map();
      for (const f of folders) if (!linked.has(f)) for (const q of f.parts.values()) if (!q.block) {
        const ref = q.placed?.ref || q.ref, first = packages.get(ref);
        if (first?.name === q.package && !first.devices.has(q.device) && ref && !ref.includes("?")) { first.devices.add(q.device); q.item.link = first.link; continue; }
        q.item.link = "orcad-" + f.design.created.toString(36) + "-" + (f === f.design.root ? "" : encodeURIComponent(f.name) + "-") + q.id;
        packages.set(ref, {link: q.item.link, name: q.package, devices: new Set([q.device])});
      }
      for (const f of folders) linked.add(f);
    }
  }

  const designs = new WeakMap(); // what `link` needs of a result
  function read(name, bytes, {fidelity: sink = null, files = []} = {}) {
    const cx = context(name, bytes), {design, notes, lost} = cx, defs = F().definitions(), sheet = sheetsOf(cx, partsOf(cx, defs), sink);
    schematics(cx, files.map(f => f.name));
    let tree = [];
    try { tree = design.occurrences(); }
    catch (error) { /* silent: probe (the note names it) */ notes.add("The list of designators in the design cannot be read. They can differ from the ones Capture shows"); }
    settle(design.root, tree);
    const folders = [...reach(design.root)], documents = [];
    for (const f of folders) {
      f.design = design; f.docs = f.sheets.map((page, n) => sheet(page, n + 1, f));
      documents.push(...f === design.root ? [] : cover(f, name, f.name), ...f.docs);
    }
    for (const f of folders) for (const q of f.parts.values()) if (q.child) q.item.sheet = q.child.top.id;
    annotate([{design, tree, notes}]);
    for (const f of design.folders.values()) if (!folders.includes(f)) { notes.add("Schematics that the design does not use left out: " + f.name); sink?.add("Schematic", "dropped", {file: name, object: f.name}, "No block of the root schematic leads to it."); }
    for (const [title, n] of lost) {
      notes.add(title ? "Unreadable records left out on sheet " + title + ". Check its nets" : "Unreadable symbols left out", n);
      sink?.add("Record", "dropped", {file: name, object: title || "Symbols"}, "The record cannot be read.", n);
    }
    if (design.version[0] > R().NEWEST) notes.add("This design has a newer file format (" + design.version.join(".") + ") than Waffle knows. Check its nets");
    const result = {documents, library: defs.list, notes: notes.list()};
    designs.set(documents, {name, design, tree});
    return result;
  }
  // Blocks whose sheets are in another of the files that were opened.
  function link(results) {
    const known = results.map(r => designs.get(r.documents)).filter(Boolean), resultOf = d => results.find(r => designs.get(r.documents) === d), below = new Set();
    for (const d of known) for (const f of reach(d.design.root)) for (const q of f.parts.values()) if (q.away) {
      const other = known.find(o => fileKey(o.name) === q.away.file), child = other?.design.folders.get(q.away.target);
      if (!child?.docs) { resultOf(d).notes.push("Blocks without their sheets: " + q.item.name + ". " + (other?.name || q.away.file) + " has no schematic " + q.away.target + "."); continue; }
      const title = F().stem(other.name) + (child === other.design.root ? "" : " - " + child.name);
      if (!child.top) for (const page of child.docs) page.name = child.docs.length > 1 ? title + " - " + page.name : title;
      resultOf(other).documents.unshift(...cover(child, other.name, title));
      q.child = child; q.item.sheet = child.top.id; below.add(child);
    }
    if (!below.size) return;
    // The designators are those of the designs that no other one opens, and no longer a lower file's own.
    const tops = known.filter(d => !below.has(d.design.root)).map(d => ({...d, notes: F().notebook()}));
    for (const d of tops) for (const f of reach(d.design.root)) for (const q of f.parts.values()) q.placed = null;
    for (const d of tops) settle(d.design.root, d.tree);
    annotate(tops);
    for (const d of tops) { const {notes} = resultOf(known.find(k => k.design === d.design)); notes.push(...d.notes.list().filter(n => !notes.includes(n))); }
  }
  return {read, link};
})();
