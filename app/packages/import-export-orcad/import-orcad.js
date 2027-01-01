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
  // The rows of the design's list of fonts for texts that name none, as far as the use of a row is known.
  const SLOT = {display: 10, label: 12, comment: 13, title: 14};
  const WIDTHS = [.1524, .3048, .508], STRUCK = "A text that is struck out is drawn without its line.";
  const lines = text => text.split(/\r?\n/);
  // What a drawing loses, for the import report.
  const LOOKS = /** @type {[(p: any, font: any) => any, string][]} */ ([
    [p => p.style > 0 && p.style < 5, "The dash style is drawn as a solid line."],
    [p => p.fill === 2, "The hatched fill is left out: only the outline is drawn."],
    [p => p.fill === 0 && !R().colour(p.colour), "The fill is drawn in the colour of the symbol's body, not in the line's."],
    [(p, font) => p.kind === "text" && Math.abs(p.turns % 2 ? p.b[0] - p.a[0] : p.b[1] - p.a[1]) * UNIT > (lines(p.text).length + .6) * font(p.font).size * 1.15, "Capture breaks a long text to fit its box. Here it is one line."],
    [(p, font) => p.kind === "text" && font.struck(p.font), STRUCK]]);
  const looks = (p, font) => LOOKS.filter(([test]) => test(p, font)).map(([, reason]) => reason);
  const reasonOf = reasons => [...new Set(reasons)].filter(Boolean).join(" ") || undefined;
  const SYMBOL_COLOUR = "The colour of its symbol is not kept.", PIN_DAMAGED = "The record of a pin is damaged. Which pin it is follows from its place among the others. Check its net.", OWN = "It is drawn with Waffle's own symbol. The shape, the font, the colour and the place of its name in Capture are not kept.";
  // One drawing as native shapes, in millimetres. `place` moves a drawing's point to where it is wanted.
  function shapes(p, font, place = q => q) {
    const at = q => mm(place(q)), width = WIDTHS[p.width] ?? WIDTHS[0], fill = p.fill === 0, ink = R().colour(p.colour);
    const path = (points, closed) => {
      if (points.length) F().spend(points.length);
      return [{kind: "path", points: points.map(at), closed, fill: closed && fill, width, ...(ink && {schPaint: {ink, width, ...(closed && fill && {fill: ink})}})}];
    };
    switch (p.kind) {
      case "line": return path([p.a, p.b], false);
      case "rect": return path([p.a, [p.b[0], p.a[1]], p.b, [p.a[0], p.b[1]], p.a], true);
      case "polyline": return p.points.length > 1 ? path(p.points, false) : [];
      case "polygon": {
        if (p.points.length < 3) return [];
        F().spend(p.points.length + 1);
        return [{...path([], true)[0], points: [...p.points, p.points[0]].map(at)}];
      }
      case "bezier": {
        if (p.points.length < 4 || (p.points.length - 1) % 3) return [];
        F().spend(Math.floor((p.points.length - 1) / 3) * 16 + 1);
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
        F().spend(n + 1);
        return [{...path([], whole)[0], points: Array.from({length: n + 1}, (_, k) => WaffleSchCurves.ellipsePoint(e, sweep * k / n)), ellipse: {a: e.a, b: e.b, sweep}}];
      }
      case "text": {
        const paint = {...font(p.font, p.slot ?? SLOT.comment, p.colour), ...CORNER[p.turns || 0]}, q = at(p.at), step = A.rotate([0, paint.size], paint.angle), parts = lines(p.text);
        F().spend(parts.length);
        return parts.map((text, n) => ({kind: "text", x: q[0] + step[0] * n, y: q[1] + step[1] * n, text, size: paint.size, schPaint: paint})).filter(s => s.text.trim());
      }
    }
    return [];
  }
  // ------------------------------------------------------------ pictures
  function png(w, h, rows) {
    const idat = WaffleZip.storedZlib(rows), out = new Uint8Array(57 + idat.length), v = new DataView(out.buffer);
    out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    let at = 8;
    const put = (name, len, fill) => {
      v.setUint32(at, len);
      for (let i = 0; i < 4; i++) out[at + 4 + i] = name.charCodeAt(i);
      fill(at + 8);
      v.setUint32(at + 8 + len, WaffleZip.crc32(out.subarray(at + 4, at + 8 + len)));
      at += 12 + len;
    };
    put("IHDR", 13, p => { v.setUint32(p, w); v.setUint32(p + 4, h); out.set([8, 2, 0, 0, 0], p + 8); });
    put("IDAT", idat.length, p => out.set(idat, p));
    put("IEND", 0, () => {});
    return out;
  }
  // A Windows bitmap without compression as a PNG. Each `step` x `step` pixels become one.
  function bitmap(data, inchesW, inchesH) {
    if (data.length < 40) return null;
    const v = new DataView(data.buffer, data.byteOffset, data.byteLength), head = v.getUint32(0, true), w = v.getInt32(4, true), tall = v.getInt32(8, true), h = Math.abs(tall), planes = v.getUint16(12, true), bits = v.getUint16(14, true);
    const colours = bits > 8 ? 0 : v.getUint32(32, true) || 1 << bits, start = head + colours * 4, stride = Math.ceil((w * bits) / 32) * 4;
    if (head < 40 || planes !== 1 || w < 1 || h < 1 || v.getUint32(16, true) || ![1, 4, 8, 24, 32].includes(bits) || stride < 1 || start < head || start + stride * h > data.length) return null;
    const step = Math.max(1, Math.floor(w / Math.max(1, inchesW * 300)), Math.floor(h / Math.max(1, inchesH * 300))), W = Math.ceil(w / step), H = Math.ceil(h / step);
    if (H * (W * 3 + 1) > 5.8e6) return null;
    F().spend(Math.ceil((w * h) / 64));
    const rows = new Uint8Array(H * (W * 3 + 1)), mask = (1 << bits) - 1, bpp = bits / 8;
    const pixel = (x, y) => {
      const row = start + (tall < 0 ? y : h - 1 - y) * stride;
      if (bits > 8) return row + x * bpp;
      const bit = x * bits, idx = data[row + Math.floor(bit / 8)] >> 8 - bits - (bit & 7) & mask;
      return head + 4 * (idx < colours ? idx : 0);
    };
    for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = Y * step, y1 = Math.min(h, (Y + 1) * step); y < y1; y++) for (let x = X * step, x1 = Math.min(w, (X + 1) * step); x < x1; x++, n++) {
        const at = pixel(x, y); r += data[at + 2]; g += data[at + 1]; b += data[at];
      }
      const o = Y * (W * 3 + 1) + 1 + X * 3;
      rows[o] = r / n; rows[o + 1] = g / n; rows[o + 2] = b / n;
    }
    return png(W, H, rows);
  }
  // Newer files keep the picture's own file behind a mark, with its length in text.
  const MARK = "~~CI_IMAGE~~";
  function picture(p, place = q => q) {
    const b = A.bounds([mm(place(p.a)), mm(place(p.b))]);
    if (!(b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1])) return null;
    let data = p.data, type = "png";
    if (!data?.length) return null;
    if (data.length >= MARK.length + 2 && new TextDecoder("latin1").decode(data.subarray(0, MARK.length)) === MARK) {
      const off = MARK.length + 2 + data[MARK.length + 1];
      if (off >= data.length) return null;
      data = data.subarray(off);
      if (data[0] === 0xff && data[1] === 0xd8) type = "jpeg"; else if (data[0] !== 0x89) return null;
    } else data = data.length >= 40 ? bitmap(data, Math.abs(p.b[0] - p.a[0]) / 100, Math.abs(p.b[1] - p.a[1]) / 100) : null;
    if (!data || data.length > 6e6) return null;
    const src = "data:image/" + type + ";base64," + WaffleBase64.encode(data);
    return src.length <= 8e6 ? {id: A.id(), kind: "image", x: b[0], y: b[1], w: r6(b[2] - b[0]), h: r6(b[3] - b[1]), src, name: "Picture"} : null;
  }
  const UNDRAWN = {bitmap: "Pictures", ole: "Embedded objects of other programs", unknown: "Unknown drawings"};
  const asItem = s => s.kind === "text" ? {...s, id: A.id(), kind: "label", angle: 0} : {...s, id: A.id(), kind: "graphic"};

  // ------------------------------------------------------------ symbols
  const PIN = {clock: 2, dot: 4, shown: 0x20, global: 0x80}, NAMES_SHOWN = 1, NAMES_TURNED = 2, NUMBERS_HIDDEN = 4;
  const SIDES = {right: 0, down: 90, left: 180, up: 270};
  // The side on which `to` lies, seen from `from`.
  function side(from, to) {
    const x = to[0] - from[0], y = to[1] - from[1];
    return Math.abs(x) >= Math.abs(y) ? x < 0 ? "left" : "right" : y < 0 ? "up" : "down";
  }
  const PIN_TEXT = "The names and numbers of its pins are at Waffle's own places, in Waffle's own font.", HELD = "A text that Capture holds by another point than its top left corner can be off by its own size.";
  const middle = b => /** @type {[number, number]} */ ([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]);
  // One section of a package: its view's drawing, and its pins with the numbers of that section. `own` is what one pin
  // says for itself: its number, and whether its name or its number is hidden.
  // `shorts` are groups of pin names that the package joins inside. A section leaves a pin that it ignores out, but one
  // of a group is on the net of the group's drawn pin, and so at its place.
  function section(view, slots, tag, font, net, free, shorts, own) {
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
      const mine = own(pin, index), direction = A.PIN_DIR[orientation], names = !!(view.flags & NAMES_SHOWN) && !mine.hides("Name"), numbers = !(view.flags & NUMBERS_HIDDEN) && !mine.hides("Number");
      const group = slots[index]?.group, made = {x, y, number: mine.number || slots[index]?.number || free(index + 1), name: shown ? pin.name : net(pin.name), hidden: !shown, electrical: pin.type <= 7 ? pin.type : 4, orientation, length, ...tag, ...(group > 0 && group < R().NO_GROUP && {swapGroup: String(group)}),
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
    const row = (index, slot = SLOT.comment) => design.fonts[(index || design.slots[slot] || 1) - 1] || {family: "Arial", size: 9};
    const font = (index, slot, colour) => { const {underline, struck, ...f} = row(index, slot), ink = R().colour(colour);
      return {...f, size: r6((f.size || 9) * UNIT), ...(underline && {underline}), ...(ink && {ink})}; };
    font.struck = (index, slot) => row(index, slot).struck;
    // OrCAD compares names without case. The first spelling stands for all.
    // A bus such as D[7:0] is D[7..0] in Waffle.
    const spelling = new Map(), net = s => { const name = s.trim().replace(/\[(\d+)[:-](\d+)\]$/, "[$1..$2]"), k = name.toUpperCase(); if (!spelling.has(k)) spelling.set(k, name); return spelling.get(k); };
    const omit = what => notes.add(what + " omitted");
    // The properties of a record by name, as Capture shows them: what its placement says stands in place of what the page
    // says. One without a value says something only where the library has a value (`empty`).
    const pageProperties = record => new Map((record?.pairs || []).map(([k, v]) => [text(k), text(v).trim()]));
    function propertiesOf(record, empty = false) {
      const out = pageProperties(record); for (const [k, v] of record?.placed?.values || []) out.set(k, v);
      if (!empty) for (const [k, v] of out) if (!v) out.delete(k);
      return out;
    }
    const unkept = record => { const names = [...propertiesOf(record).keys()]; return names.length ? "Its properties are not kept: " + names.join(", ") + "." : ""; };
    // What the page says and Capture does not show.
    function replaced(q) {
      const page = pageProperties(q); if (q.value !== undefined) page.set("Value", text(q.value));
      const names = (q.placed?.values || []).filter(([k, v]) => page.get(k) && page.get(k) !== v).map(([k]) => k);
      return [names.length && "Its page has other values that Capture does not show: " + names.join(", ") + ".", q.differs && "Its sheet is placed several times with different values or pin numbers. Here are those of one placement."];
    }
    // One drawing as items of a sheet.
    function drawn(p, page, place) {
      const made = p.kind === "bitmap" ? [picture(p, place)].filter(Boolean) : shapes(p, font, place).map(asItem);
      if (!made.length && UNDRAWN[p.kind]) notes.add(UNDRAWN[p.kind] + " omitted on sheet " + page.title);
      return made;
    }
    return {name, design, text, font, net, notes, lost, losing, omit, propertiesOf, unkept, replaced, drawn};
  }

  // ------------------------------------------------------------ parts and blocks
  // Makes the placed parts, and the library definitions they share.
  function partsOf({name, design, text, font, net, notes, omit, propertiesOf, unkept, replaced}, defs) {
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
      for (const p of q.pins) pins[p.index - 1] = {name: "", type: 4, displays: [], ...pinOf(p), start: inside(p.at), hot: inside(p.at), shape: pinOf(p) && !p.wire ? pinOf(p).shape : PIN.shown};
      notes.add(BOXED); boxed.add(q);
      return {at: q.at, turns: 0, mirror: false, standIn: q.id,
        own: {prefix: "", ...own, flags: 0, box: [...a, ...b], pins: Array.from(pins, p => p || null), primitives: [{kind: "rect", a, b, fill: 1}]}};
    }
    // What the pins of a placed part say for themselves, where it is not what their symbol says.
    const hiddenTexts = pin => pin.displays.filter(d => !d.mode).map(d => text(d.name)).sort().join();
    function ownPins(q, view) {
      const out = {};
      for (const p of q.pins) {
        const number = q.placed?.numbers.get(p.index - 1), of = p.displays.length ? hiddenTexts(p) : null, hidden = of === hiddenTexts(view.pins[p.index - 1]) ? null : of;
        if (number || hidden !== null) out[p.index - 1] = {number, hidden};
      }
      return out;
    }
    const pinsUnkept = (pins, more = []) => { const names = new Set([...pins.flatMap(p => [...propertiesOf(p).keys()]), ...more]); return names.size ? "The properties of its pins are not kept: " + [...names].sort().join(", ") + "." : ""; };
    const textMoved = pin => pin?.displays.some(d => d.mode), letter = n => String.fromCharCode(65 + n);
    // What a library symbol loses, for the import report.
    function symbolLosses(q, view, devices, drawn) {
      const upright = pin => pin && pin.shape & PIN.shown && pin.start[0] === pin.hot[0] && pin.start[1] !== pin.hot[1];
      return [...drawn.flatMap(d => d.primitives.flatMap(p => looks(p, font))),
        drawn.some(d => R().colour(d.colour)) && SYMBOL_COLOUR, drawn.some(d => d.pins.some(p => p?.bus)) && "Its bus pins are drawn as pins of one net.",
        pinsUnkept(drawn.flatMap(d => d.pins)), drawn.some(d => d.pins.some(textMoved)) && PIN_TEXT,
        drawn.some(d => (d.flags & (NAMES_SHOWN | NAMES_TURNED)) === NAMES_SHOWN && d.pins.some(upright)) && "The names of its upright pins are turned along the pins.",
        devices.length > 1 && devices.some((d, n) => d.unit !== letter(n)) && "Its units are called A, B, C and so on, not " + devices.map(d => d.unit).join(", ") + ".",
        design.symbol(q.library, q.symbol.slice(0, -view.length) + (view === ".Convert" ? ".Normal" : ".Convert")) && "Only the view that the sheet draws is kept: Normal or Convert."];
    }
    // A placed part repeats only the properties that differ from its library's. -> {def, losses, inherited}
    function definition(q, {own, standIn = 0}, placed) {
      const library = text(q.library), dot = q.symbol.lastIndexOf("."), view = q.symbol.slice(dot);
      const pack = design.package(q.library, q.package);
      const inherited = propertiesOf(own), footprint = placed.get(FOOTPRINT) ?? inherited.get(FOOTPRINT) ?? pack?.footprint ?? "";
      const devices = pack?.devices.length ? pack.devices : [{pins: []}], several = devices.length > 1, pinsSay = several ? {} : ownPins(q, own);
      const key = JSON.stringify([library, q.package, pack ? view : q.symbol, footprint, standIn, pinsSay]);
      if (made.has(key)) return made.get(key);
      // A pin without a number gets its position, or the next number that no other pin of the package has.
      const taken = new Set([...devices.flatMap(d => d.pins.map(p => p.number)), ...Object.values(pinsSay).map(p => p.number)]);
      const free = n => { while (taken.has(String(n))) n++; taken.add(String(n)); notes.add("Pins without a number in the design, numbered by their position in " + (q.package || q.ref)); return String(n); };
      // Written as (A,B)(C,D), or as A,B.
      const shorts = (inherited.get("PACK_SHORT") || "").toUpperCase().split(/[()]+/).filter(Boolean).map(g => g.split(",").map(s => s.trim()));
      const symbol = {shapes: [], pins: []}, pins = [], views = [];
      const says = (pin, index) => ({number: pinsSay[index]?.number, hides: what => (pinsSay[index]?.hidden ?? hiddenTexts(pin)).split(",").includes(what)});
      devices.forEach((device, index) => {
        const drawn = index === q.device || !several ? own : design.symbol(q.library, device.cell + view);
        if (!drawn) return;
        const s = section(drawn, device.pins, several ? {part: index + 1} : {}, font, net, free, several ? [] : shorts, says);
        views.push(drawn);
        for (const p of drawn.primitives) if (UNDRAWN[p.kind]) omit(UNDRAWN[p.kind] + " in symbols");
        symbol.shapes.push(...s.shapes); symbol.pins.push(...s.pins); pins.push(...s.text);
      });
      if (several) symbol.parts = devices.length;
      const def = defs.add({id: A.id(), name: q.package || q.symbol.slice(0, Math.max(dot, 0)) || q.ref, category: "OrCAD symbols", prefix: pack?.prefix || own.prefix || A.designatorPrefix(q.ref), value: own.value || text(q.value),
        symbol, ...(pins.length && {schDrawing: {pins}}), footprintName: footprint, parameters: parametersOf(inherited), sourceName: name}, key);
      const out = {def, inherited, losses: symbolLosses(q, view, devices, views)};
      made.set(key, out);
      return out;
    }
    // A package's section has the pin numbers that Capture shows. When the placement of a part says others than its page,
    // it is another section of the package: its first one with these numbers.
    const NO_SECTION = "Capture shows pin numbers that no section of its package has. Check its nets.";
    function sectionOf(q) {
      const {devices = []} = design.package(q.library, q.package) || {}, own = devices[q.device], numbers = q.placed?.numbers;
      if (devices.length < 2 || !own || !numbers?.size) return q.device;
      const fits = d => d.cell === own.cell && q.pins.every(({index}) => (numbers.get(index - 1) ?? own.pins[index - 1]?.number) === d.pins[index - 1]?.number);
      return fits(own) ? q.device : devices.findIndex(fits);
    }
    function part(q) {
      const section = sectionOf(q); if (section >= 0) q.device = section; else notes.add("Pin numbers that no section of the package has are not kept. Check the nets of " + (q.placed.ref || q.ref));
      const drawing = drawnAs(q), {mirror, turns} = drawing, placed = propertiesOf(q, true), {def, inherited, losses} = definition(q, drawing, placed), [x, y] = mm(drawing.at);
      for (const [k, v] of placed) if (!v && !inherited.has(k)) placed.delete(k);
      const out = /** @type {any} */ ({id: A.id(), kind: "part", def: def.id, ref: q.ref, value: new Map(q.placed?.values).get("Value") ?? text(q.value), link: "", pinNets: {}, x, y, angle: turns * 270 % 360,
        ...(mirror && {mirror: true}), ...(def.symbol.parts && {unit: q.device + 1}), showRef: false, showValue: false}), parameters = parametersOf(placed);
      if (Object.keys(parameters).length) out.parameters = parameters;
      const reasons = [boxed.has(q) && "It is drawn as a box, because the design has no symbol that fits its pins.", ...losses, ...replaced(q), section < 0 && NO_SECTION,
        pinsUnkept(q.pins, q.placed?.pinNames), q.pins.some(textMoved) && PIN_TEXT, def.symbol.parts && Object.values(ownPins(q, drawing.own)).some(p => p.hidden !== null) && "Names or numbers that only this part's pins hide are not kept.",
        R().colour(q.colour) && "Its colour is not kept.", q.marked && "Capture's mark on its designator is not kept.", q.showsPower && "Capture shows its power pins. Here they are hidden."];
      for (const d of q.displays) {
        const key = text(d.name), at = local(mm([q.at[0] + d.at[0], q.at[1] + d.at[1]]), out), corner = CORNER[d.turn], paint = {...font(d.font, SLOT.display, d.colour), ...corner, angle: (corner.angle - out.angle + 360) % 360, ...(d.mode > 1 && {caption: key})};
        if (!d.mode) continue;
        reasons.push(d.mode === 3 && "Capture shows only the name of " + key + ". Its value is shown too.", d.hold > 1 && HELD, font.struck(d.font, SLOT.display) && STRUCK);
        if (key === "Part Reference" || key === "Reference") { out.refAt = at; out.showRef = true; (out.schPaint ||= {}).ref = paint; }
        else if (key === "Value") { out.valueAt = at; out.showValue = true; (out.schPaint ||= {}).value = paint; }
        else {
          const badKey = key === "__proto__" || key === "constructor" || key === "prototype";
          const value = badKey ? undefined : key === FOOTPRINT ? def.footprintName : placed.get(key) ?? (def.parameters && Object.hasOwn(def.parameters, key) ? def.parameters[key] : undefined);
          if (typeof value !== "string" || !value) { reasons.push("Its text " + key + " has no value and is not shown."); continue; }
          F().put(out.paramShow ||= {}, key, true);
          F().put((out.schPaint ||= {}).parameters ||= {}, key, {...paint, at, text: value});
        }
      }
      return {item: out, reason: reasonOf(reasons)};
    }
    // A block of a hierarchical design. `link` gives it its sheet.
    function block(q) {
      const at = origin(q, q.block), [x1, y1, x2, y2] = q.block.box, b = A.bounds([[x1, y1], [x2, y2]].map(p => mm(onPage(p, q, at)))), entries = [];
      const out = {id: A.id(), kind: "sheetsymbol", x: b[0], y: b[1], w: r6(Math.max(b[2] - b[0], 1)), h: r6(Math.max(b[3] - b[1], 1)), name: q.ref, sheet: "", entries};
      for (const p of q.pins) {
        const pin = q.block.pins[p.index - 1], [x, y] = mm(p.at); if (!pin) continue;
        const {side} = WaffleSchObjects.edgeAt(out, [x, y]);
        entries.push({id: A.id(), name: net(pin.name), side, offset: r6(side === "top" || side === "bottom" ? x - b[0] : y - b[1]), io: PORT_IO[pin.type] || "unspecified"});
      }
      return {item: out, reason: reasonOf([q.unlinked, OWN, q.renamed && "Its sheet is placed several times, and it has another name in another placement.", unkept(q), q.block.pins.some(p => p && !PORT_IO[p.type]) && "Its pins that are not input, output or bidirectional have no type."])};
    }
    return {part, block};
  }

  // ------------------------------------------------------------ pages
  const sheetDim = (v, fallback) => { const n = r6(v); return Number.isFinite(n) && n > 0 && n < 1e6 ? n : fallback; };
  const blank = (sourceName, title, width, height) => Object.assign(A.sheet("schematic", title), {sourceName, grid: 2.54, sheetOrigin: "top-left", netScope: "hierarchical",
    schDrawing: {width: sheetDim(width, 279.4), height: sheetDim(height, 215.9), grid: 2.54, border: true, zones: false, frame: []}});
  // Makes a sheet from a page, and tells the import report what each record became.
  function sheetsOf({name, design, text, font, net, notes, omit, propertiesOf, unkept, replaced, drawn}, {part, block}, sink) {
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
      // The border line of a page is the edge of the sheet, and OrCAD's zones lie outside it.
      doc.schDrawing.border = false;
      const settings = reasonOf([page.zones && "The letters and numbers of the zones around its border are not drawn.", !page.plain && "Its own border lines, grid, or what it only prints or only shows, are not kept."]);
      if (settings) sink?.add("Page settings", "approximated", {file: name, object: page.title + "/Page settings"}, settings);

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
      // How a wire is drawn, when it is not as Waffle draws one.
      const pen = w => { const ink = R().colour(w.colour), width = WIDTHS[w.width]; return (ink || width) && {schPaint: {...(ink && {ink}), ...(width && {width})}}; };
      const dots = new Set();
      for (const w of page.wires) {
        const a = mm(w.a), b = mm(w.b), named = !w.bus && names.get(w.net), items = /** @type {any[]} */ ([{id: A.id(), kind: w.bus ? "bus" : "wire", points: [a, b], ...(named && {net: named}), ...pen(w)}]);
        names.delete(w.net);
        for (const [bit, p] of [[1, a], [2, b]]) if (w.dots & +bit && !dots.has(p + "")) { dots.add(p + ""); items.push({id: A.id(), kind: "junction", x: p[0], y: p[1]}); }
        for (const n of w.aliases) {
          const at = clear(nearest(mm(n.at), a, b), a, b, w.net), f = font(n.font, SLOT.label, n.colour);
          items.push({id: A.id(), kind: "netlabel", x: r6(at[0]), y: r6(at[1]), text: net(n.text), angle: n.turn % 4 * 270 % 360, size: f.size, schPaint: {...f, angle: 0, align: "left", baseline: "alphabetic"}});
        }
        put(w.bus ? "Bus" : "Wire", w.id, items, reasonOf([unkept(w), w.displays.some(d => d.mode) && "The texts of its properties are not shown.", ...looks(w, font), w.aliases.some(n => font.struck(n.font, SLOT.label)) && STRUCK]));
      }
      const seenBus = new Map();
      for (const e of page.busEntries) {
        const base = e.a.join(), count = (seenBus.get(base) || 0) + 1;
        seenBus.set(base, count);
        const id = count > 1 ? base + "-" + count : base;
        const [x, y] = mm(e.a), [dx, dy] = mm([e.b[0] - e.a[0], e.b[1] - e.a[1]]), size = r6(Math.hypot(dx, dy) / Math.SQRT2);
        if (e.a[0] === e.b[0] && e.a[1] === e.b[1] || !(size > 0)) { put("Bus entry", id, [], "The bus entry has zero length."); continue; }
        // Waffle's entry runs up to the right at angle 0, and `size` along each axis.
        put("Bus entry", id, [{id: A.id(), kind: "busentry", x, y, size, angle: r6((Math.atan2(dy, dx) * 180 / Math.PI + 405) % 360)}], reasonOf([R().colour(e.colour) && "Its colour is not kept."]));
      }
      for (const q of page.parts) {
        const {item, reason} = q.block ? block(q) : part(q), items = [item], damaged = q.pins.some(p => p.unnumbered);
        if (damaged) notes.add("Damaged pins on sheet " + page.title + ", known only by their place. Check the nets of " + (q.placed?.ref || q.ref));
        q.item = item;
        for (const p of q.pins) if (joined.has(p)) { const [x, y] = mm(p.at); items.push({id: A.id(), kind: "netlabel", x, y, text: joined.get(p), size: 1.27}); }
        // Every pin with a wire is at an end of it. A file where one is not is damaged, or of a kind Waffle does not know.
        for (const p of q.pins) if (p.wire && p.wire !== R().TOUCHED) { const w = wires.get(p.wire); if (w?.a + "" !== p.at + "" && w?.b + "" !== p.at + "") astray(); }
        // OrCAD draws its no-connect mark on a pin. On a wired pin it says nothing.
        for (const p of q.pins) if (p.flagged && !p.wire && !p.net) { const [x, y] = mm(p.at); items.push({id: A.id(), kind: "noerc", x, y}); }
        put(q.block ? "Hierarchical block" : "Part", (q.placed?.ref || q.ref) + " " + q.id, items, reasonOf([reason, damaged && PIN_DAMAGED]));
      }
      const connect = (kind, list, make) => {
        for (const q of list) {
          const c = connector(q, wires.get(q.wire), astray), label = net(text(q.name) || q.symbol);
          if (!c) { omit(kind + "s without a symbol: " + label); put(kind, label + " " + q.id, [], "Its symbol is missing from the design."); continue; }
          put(kind, label + " " + q.id, [{id: A.id(), x: c.x, y: c.y, text: label, ...make(q, c)}], reasonOf([OWN, unkept(q), kind === "Port" && !PORT_IO[q.type] && "Its pin type is not kept.", kind !== "Power symbol" && !q.displays.some(d => d.mode) && "Capture hides its name. Here it is shown."]));
        }
      };
      connect("Power symbol", page.globals, (q, c) => ({kind: "power", style: powerStyle(q.symbol, text(q.name)), direction: (4 - SIDES[c.points] / 90) % 4, showName: q.displays.some(d => d.mode)}));
      connect("Off-page connector", page.offPage, (q, c) => ({kind: "offsheet", angle: SIDES[c.points]}));
      connect("Port", page.ports, (q, c) => ({kind: "port", angle: SIDES[c.points], io: PORT_IO[q.type] || "unspecified"}));
      for (const [n, p] of page.graphics.entries()) {
        const items = drawn(p, page); put("Drawing", p.kind + " " + (n + 1), items, items.length ? reasonOf(looks(p, font)) : UNDRAWN[p.kind] ? UNDRAWN[p.kind] + " of this type are not imported." : "The drawing is empty.");
      }
      for (const [n, q] of page.checkMarks.entries()) put("Check mark", n + 1, [], "Capture's design rule check left it: " + q.message + ". Waffle has a check of its own.");
      for (const q of page.titleBlocks) titleBlock(q, page, number, folder, put, doc);
      return doc;
    }
    // As Capture prints it on the sheet.
    const day = seconds => new Date(seconds * 1000).toLocaleDateString("en-US", {weekday: "long", year: "numeric", month: "long", day: "2-digit", timeZone: "UTC"});
    function titleBlock(q, page, number, folder, put, doc) {
      if (!page.titled) { put("Title block", q.id, [], "The page hides it."); return; }
      const symbol = design.symbol(q.library, q.symbol), items = [], own = propertiesOf(q), reasons = [!symbol && "Its symbol is missing from the design.", symbol && R().colour(symbol.colour) && SYMBOL_COLOUR, ...replaced(q)];
      // What it does not show is on the sheet all the same, as the sheet's parameters.
      for (const [k, v] of own) F().put(doc.parameters ||= {}, k, v);
      if (symbol) { const at = origin(q, symbol), place = p => onPage(p, q, at); for (const p of symbol.primitives) { items.push(...drawn({...p, slot: SLOT.title}, page, place)); reasons.push(...looks(p, font)); } }
      const values = new Map([["Page Size", page.sizeName], ["Page Number", String(q.number || number)], ["Page Count", String(q.count || folder.pages.length)], ["Schematic Name", folder.name], ["Page Name", page.name],
        ["Page Create Date", day(page.created)], ["Page Modify Date", day(page.modified)],
        ...own]);
      for (const d of q.displays) {
        const key = text(d.name), value = values.get(key);
        if (!d.mode) continue;
        if (!Number.isInteger(d.mode) || d.mode < 1 || d.mode > 4) { reasons.push("Its text " + key + " uses an unknown display mode and is not shown."); continue; }
        if (!value && d.mode !== 2 && d.mode !== 3) continue;
        const textValue = [value, value, key + " = " + (value || ""), key, key + " = " + value][d.mode];
        if (typeof textValue !== "string") continue;
        items.push(...shapes({kind: "text", at: [q.at[0] + d.at[0], q.at[1] + d.at[1]], font: d.font, slot: SLOT.display, colour: d.colour, turns: d.turn, text: textValue}, font).map(asItem));
        reasons.push(d.hold > 1 && HELD, font.struck(d.font, SLOT.display) && STRUCK);
      }
      put("Title block", q.id, items, reasonOf(reasons));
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
  // A block that opens nothing, and why.
  function unlink(q, notes, why) { q.child = q.away = null; q.unlinked = why; notes.add("Blocks without their sheets: " + q.ref + ". " + why); }
  // Gives a design what reads the pages of a schematic and of those that its blocks lead to: `roots` are the schematics
  // that it has read that way. A block whose sheets are in another one of the files `others` is `away`.
  function schematics(cx, others) {
    const {name, design, text, notes, losing} = cx; cx.roots = new Set();
    const titles = new Set(), title = s => { let out = s, n = 2; while (titles.has(out.toUpperCase())) out = s + " (" + n++ + ")"; titles.add(out.toUpperCase()); return out; };
    function open(folder) {
      folder.design = design; folder.notes = notes;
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
        if (file && found !== 1) unlink(q, notes, "Its sheets are in " + file.split(/[\\/]/).pop() + (found ? ", and several of the opened files have that name." : ". Open both files together."));
        else if (file) q.away = {file, target, child: null};
        else if (!child) unlink(q, notes, "The design has no schematic " + target + ".");
        else { q.child = child; if (!child.sheets) open(child); }
      }
    }
    cx.open = folder => { if (!folder.sheets) { cx.roots.add(folder); open(folder); } };
    cx.open(design.root);
  }
  const allOf = cx => new Set([...cx.roots].flatMap(f => [...reach(f)]));
  // What Capture shows of a part, a block, a title block or a connector is what its first placement says (`placed`).
  // `notes` has the parts whose other placements say something else. Without it, only what has no placement yet gets one.
  function settle(folder, node, notes) {
    const same = (a, b) => JSON.stringify([...a || []]) === JSON.stringify([...b || []]);
    function place(q, o) {
      q.placed ||= o;
      if (q.block && o && (o.ref || q.ref) !== (q.placed.ref || q.ref)) q.renamed = true;
      if (!o || !notes || q.block) return;
      const values = same(q.placed.values, o.values), numbers = same(q.placed.numbers, o.numbers);
      q.differs ||= !values || !numbers;
      if (!values && q.pins) notes.add("Parts whose placements have different properties, which have those of one placement: " + (o.ref || q.ref));
      if (!numbers) notes.add("Parts whose placements have different pin numbers, which have those of one placement. Check the nets of " + (o.ref || q.ref));
    }
    folder.named ||= node.named;
    for (const p of folder.sheets) for (const q of [...p.titleBlocks, ...p.offPage]) place(q, node.objects.get(q.id));
    for (const o of node.children) {
      const q = folder.parts.get(o.of), child = q?.child || q?.away?.child;
      if (q) place(q, o);
      if (child) settle(child, o, notes);
    }
  }
  // The designs that are opened together, by file, each part with what Capture shows when the design at the top is open.
  // One that cannot be read is its `error`, so that reading the file names it. `joined` ones have blocks that open another file.
  const sets = new WeakMap();
  function prepare({name, bytes}, files) {
    const cx = /** @type {any} */ (context(F().baseName(name), bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))); schematics(cx, files.map(f => f.name));
    cx.tree = {named: [], objects: new Map(), children: []};
    try { cx.tree = cx.design.occurrences(); }
    catch (error) { /* silent: probe (the note names it) */ cx.notes.add("The list of designators in the design cannot be read. They can differ from the ones Capture shows"); }
    return cx;
  }
  function opened(files) {
    if (sets.has(files)) return sets.get(files);
    const set = new Map(), all = [], checked = new Set(); sets.set(files, set);
    for (const f of files) if (/\.dsn$/i.test(f.name)) try { const cx = prepare(f, files); set.set(f, cx); all.push(cx); } catch (error) { /* silent: probe (reading the file itself says why) */ set.set(f, {error}); }
    const blocks = () => all.flatMap(cx => [...allOf(cx)]).flatMap(f => [...f.parts.values()].filter(q => q.away).map(q => ({f, q}))), away = () => blocks().filter(({q}) => !q.away.child);
    // The designs that no block of another one opens.
    const tops = () => { const lower = new Set(blocks().map(({q}) => q.away.child)); return all.filter(cx => !lower.has(cx.design.root)); };
    // A schematic that is opened here can have blocks of its own.
    for (let list = away(); list.length; list = away()) for (const {f, q} of list) {
      const file = q.away.file.split(/[\\/]/).pop(), other = all.find(o => fileKey(o.name) === fileKey(file)), child = other?.design.folders.get(q.away.target.toUpperCase());
      if (child) try { other.open(child); q.away.child = child; continue; } catch (error) { /* silent: probe (reading the file itself says why) */ set.set(files.find(f => set.get(f) === other), {error}); all.splice(all.indexOf(other), 1); }
      unlink(q, f.notes, other && !child ? file + " has no schematic " + q.away.target + "." : "Its sheets are in " + file + ", which cannot be read.");
    }
    // A block that leads back to a sheet it is on opens nothing.
    function unloop(folder, above) {
      if (checked.has(folder)) return;
      checked.add(folder);
      for (const q of folder.parts.values()) { const child = q.child || q.away?.child; if (child === folder || above.includes(child)) unlink(q, folder.notes, "Its schematic contains itself."); else if (child) unloop(child, [...above, folder]); }
    }
    for (const cx of [...tops(), ...all]) for (const f of cx.roots) unloop(f, []);
    const joined = blocks().length > 0;
    for (const cx of tops()) settle(cx.design.root, cx.tree, cx.notes);
    for (const cx of all) { settle(cx.design.root, cx.tree, null); cx.joined = joined; }
    return set;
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
    for (const {design, tree} of tops) {
      const folders = [...reach(design.root)], pages = new Map(folders.flatMap(f => f.docs.map((d, n) => [d, f.sheets[n].parts]))), records = new Map([...pages.values()].flat().map(q => [q.item, q]));
      const documents = [...new Set(folders.flatMap(f => f.top ? [f.top, ...f.docs] : f.docs))], byId = list => new Map(list.map(o => [o.of, o])), inside = new Map();
      for (const i of WaffleHierarchy.instances({documents}).instances) {
        const above = i.parent ? inside.get(i.parent) : byId(tree.children), block = records.get(i.symbol), here = block ? byId(above.get(block.id)?.children || []) : above;
        inside.set(i, here); uses.set(i.doc, (uses.get(i.doc) || 0) + 1); places.push({i, here, parts: pages.get(i.doc) || []});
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
  function read(name, bytes, {fidelity: sink = null, file = {name, bytes}, files = [file]} = {}) {
    const cx = opened(files).get(file) || prepare(file, files); if (cx.error) throw cx.error;
    const {design, notes, lost, unkept} = cx, defs = F().definitions(), sheet = sheetsOf(cx, partsOf(cx, defs), sink);
    const folders = [...allOf(cx)], documents = [];
    for (const f of folders) {
      f.docs = f.sheets.map((page, n) => sheet(page, n + 1, f));
      documents.push(...f === design.root ? [] : cover(f, name, f.name), ...f.docs);
    }
    for (const f of folders) for (const q of f.parts.values()) if (q.child) q.item.sheet = q.child.top.id;
    if (!cx.joined) annotate([cx]);
    for (const f of folders) for (const n of f.named || []) if (unkept({placed: n})) sink?.add(n.kind, "dropped", {file: name, object: (f === design.root ? "" : f.name + "/") + n.kind + " " + n.name}, unkept({placed: n}));
    if (/[^\0-\x7f]/.test(JSON.stringify([documents, defs.list], (key, v) => key === "sourceName" ? undefined : v))) sink?.add("Text", "approximated", {file: name, object: "Texts"}, "Letters beyond ASCII are read as Western European ones. Texts in another alphabet, such as Chinese, come out wrong.");
    for (const f of design.folders.values()) if (!folders.includes(f)) { notes.add("Schematics that the design does not use left out: " + f.name); sink?.add("Schematic", "dropped", {file: name, object: f.name}, "No block of the root schematic leads to it."); }
    for (const [title, n] of lost) {
      notes.add(title ? "Unreadable records left out on sheet " + title + ". Check its nets" : "Unreadable symbols left out", n);
      sink?.add("Record", "dropped", {file: name, object: title || "Symbols"}, "The record cannot be read.", n);
    }
    if (design.version[0] > R().NEWEST) notes.add("This design has a newer file format (" + design.version.join(".") + ") than Waffle knows. Check its nets");
    const result = {documents, library: defs.list, notes: notes.list()};
    designs.set(documents, cx);
    return result;
  }
  // Blocks whose sheets are in another of the files that were opened. Only then is it known where each sheet is placed.
  function link(results) {
    const known = results.map(r => designs.get(r.documents)).filter(Boolean), resultOf = new Map(results.map(r => [designs.get(r.documents)?.design, r])), below = new Set();
    for (const d of known) for (const f of allOf(d)) for (const q of f.parts.values()) if (q.away) {
      const {child} = q.away, other = known.find(o => o.design === child.design), title = F().stem(other.name);
      if (!child.top) for (const page of child.docs) page.name = child.docs.length > 1 ? title + " - " + page.name : title;
      resultOf.get(child.design).documents.unshift(...cover(child, other.name, title));
      q.child = child; q.item.sheet = child.top.id; below.add(child);
    }
    if (below.size) annotate(known.filter(d => !below.has(d.design.root)));
  }
  return {read, link};
})();
