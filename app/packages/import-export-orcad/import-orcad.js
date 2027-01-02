"use strict";
if (!globalThis.WaffleOrcadRecords && typeof require === "function") require("./orcad-records.js");
if (!globalThis.WaffleSchObjects && typeof require === "function") require("../schematic-authoring/sch-objects.js");
if (!globalThis.WaffleSchCurves && typeof require === "function") require("../schematic-authoring/sch-curves.js");
// OrCAD Capture designs (.DSN) and symbol libraries (.OLB): each page of the root schematic, and of every schematic its blocks reach, becomes a sheet; .OLB packages and power symbols become draft library definitions.
// OrCAD draws in 1/100 inch with y down the page, as Waffle does, and turns counterclockwise after it mirrors.
// Page names stay on their page, off-page connectors join one schematic's pages and power symbols join the whole design.
// Derived from OpenOrCadParser (MIT, Copyright (c) 2021 Dominik Wernberger; ./OpenOrCadParser-LICENSE) and
// universal-netlist (Apache-2.0, Copyright 2024-2026 Valentino Zegna; ./universal-netlist-LICENSE):
// the .DSN and .OLB record layouts and net rules were rewritten and adapted in JavaScript for Waffle EDA. See THIRD_PARTY_NOTICES.md.
globalThis.WaffleOrcadImport = (() => {
  const A = Waffle, F = () => WaffleImportFormats, R = () => WaffleOrcadRecords, C = () => globalThis.WaffleOrcadCis;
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
    const [x1, y1, x2, y2] = symbol.box, up = v => Math.ceil(v / 10) * 10;
    const span = (a, b) => { const lo = Math.min(a, b), hi = Math.max(a, b); return lo >= 0 ? [0, up(hi)] : [lo, lo + up(hi - lo)]; };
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
    [(p, font) => p.kind === "text" && Math.abs(p.turns % 2 ? p.b[0] - p.a[0] : p.b[1] - p.a[1]) * UNIT > (lines(p.text).length + .6) * font(p.font, p.slot ?? SLOT.comment).size * 1.15, "Capture breaks a long text to fit its box. Here it is one line."],
    [(p, font) => p.kind === "text" && font.struck(p.font, p.slot ?? SLOT.comment), STRUCK]]);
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
        const t = ((p.turns || 0) % 4 + 4) % 4;
        const corner = p.originAnchored ? {align: p.mirror ? "right" : "left", baseline: "top", angle: (t * 270) % 360} : CORNER[t];
        const paint = {...font(p.font, p.slot ?? SLOT.comment, p.colour), ...corner}, q = at(p.at), step = A.rotate([0, paint.size], paint.angle), rows = lines(p.text);
        const base = paint.baseline === "bottom" ? rows.length - 1 : 0;
        F().spend(rows.length);
        return rows.map((text, n) => ({kind: "text", x: r6(q[0] + step[0] * (n - base)), y: r6(q[1] + step[1] * (n - base)), text, size: paint.size, schPaint: paint})).filter(s => s.text.trim());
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
  const latin1 = new TextDecoder("latin1"), MAX_IMAGE_BYTES = 32e6;
  function bitmapSpec(data, inchesW, inchesH) {
    if (data.length < 40) return null;
    const v = new DataView(data.buffer, data.byteOffset, data.byteLength), head = v.getUint32(0, true), w = v.getInt32(4, true), tall = v.getInt32(8, true), h = Math.abs(tall), planes = v.getUint16(12, true), bits = v.getUint16(14, true);
    const used = v.getUint32(32, true), colours = bits <= 8 ? (used || 1 << bits) : used, start = head + colours * 4, stride = Math.ceil((w * bits) / 32) * 4;
    if (head < 40 || planes !== 1 || w < 1 || h < 1 || v.getUint32(16, true) || ![1, 4, 8, 24, 32].includes(bits) || (bits <= 8 && used > (1 << bits)) || stride < 1 || start < head || start + stride * h > data.length) return null;
    const step = Math.max(1, Math.floor(w / Math.max(1, inchesW * 300)), Math.floor(h / Math.max(1, inchesH * 300))), W = Math.ceil(w / step), H = Math.ceil(h / step);
    if (H * (W * 3 + 1) > 5.8e6) return null;
    return {head, w, tall, h, bits, colours, start, stride, step, W, H};
  }
  // A Windows bitmap without compression as a PNG. Each `step` x `step` pixels become one.
  function bitmap(data, {head, w, tall, h, bits, colours, start, stride, step, W, H}) {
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
  function picture(p, place = q => q, imageState = null) {
    const b = A.bounds([mm(place(p.a)), mm(place(p.b))]);
    if (!(b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1])) return null;
    const raw = p.data;
    if (!raw?.length) return null;
    const isCi = raw.length >= MARK.length + 2 && latin1.decode(raw.subarray(0, MARK.length)) === MARK;
    const spec = isCi ? null : bitmapSpec(raw, Math.abs(p.b[0] - p.a[0]) / 100, Math.abs(p.b[1] - p.a[1]) / 100);
    if (!isCi && !spec) return null;
    const cacheKey = isCi ? "ci" : spec.step;
    let byKey = imageState?.cache.get(raw), src = byKey?.has(cacheKey) ? byKey.get(cacheKey) : undefined;
    if (src === undefined) {
      let data = null, type = "png";
      if (isCi) {
        const off = MARK.length + 2 + raw[MARK.length + 1];
        if (off < raw.length) {
          const payload = raw.subarray(off);
          if (payload[0] === 0xff && payload[1] === 0xd8) { type = "jpeg"; data = payload; }
          else if (payload[0] === 0x89) data = payload;
        }
        if (data && data.length <= 6e6) F().spend(Math.ceil(data.length / 64));
      } else data = bitmap(raw, spec);
      if (!data || data.length > 6e6) src = null;
      else {
        const estLen = 22 + type.length + Math.ceil(data.length / 3) * 4;
        if (imageState && imageState.bytes + estLen > MAX_IMAGE_BYTES) throw F().fatal("This design has more image data than Waffle imports at once.");
        src = "data:image/" + type + ";base64," + WaffleBase64.encode(data);
        if (src.length > 8e6) src = null;
      }
      if (imageState) {
        if (!byKey) imageState.cache.set(raw, byKey = new Map());
        byKey.set(cacheKey, src);
      }
    }
    if (!src) return null;
    if (imageState && (imageState.bytes += src.length) > MAX_IMAGE_BYTES) throw F().fatal("This design has more image data than Waffle imports at once.");
    return {id: A.id(), kind: "image", x: b[0], y: b[1], w: r6(b[2] - b[0]), h: r6(b[3] - b[1]), src, name: "Picture"};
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
  const append = (dst, src) => { for (let i = 0; i < src.length; i++) dst.push(src[i]); };
  const BUS_RANGE = /^(.*?)\[\s*(\d+)\s*(?::|-|\.\.)\s*(\d+)\s*\]$/, PREFIXED_GROUP = /^([^{}]+?)\s*\{([^{}]+)\}$/;
  const prefixedGroup = s => {
    const m = PREFIXED_GROUP.exec(s);
    if (!m) return null;
    const at = s.indexOf("{");
    if (at > 0 && "~^_$".includes(s[at - 1])) return null;
    return {prefix: m[1].trim(), members: m[2].split(",").map(p => p.trim()).filter(Boolean)};
  };
  // Pure syntax canonicalization (without mutating spelling) for bus member expansion.
  function busSyntax(s) {
    const trimmed = String(s || "").trim(), grp = prefixedGroup(trimmed);
    const fix = p => p.replace(BUS_RANGE, "$1[$2..$3]");
    if (grp && grp.members.length) return grp.prefix + "{" + grp.members.map(fix).join(",") + "}";
    const braced = trimmed.startsWith("{") && trimmed.endsWith("}");
    const inner = braced ? trimmed.slice(1, -1).trim() : trimmed;
    const parts = inner.includes(",") ? inner.split(",").map(p => p.trim()).filter(Boolean) : [inner];
    if (parts.length > 1) return "{" + parts.map(fix).join(",") + "}";
    const one = parts[0] ?? "";
    if (braced && one && !BUS_RANGE.test(one)) return "{" + one + "}";
    return fix(one);
  }
  // Normalizes OrCAD net/bus names into Waffle syntax and folds spelling case consistently across buses and scalar taps.
  function netNormalizer(spelling) {
    const fold = raw => {
      const k = raw.toUpperCase();
      if (spelling.has(k)) return spelling.get(k);
      let cut = raw.length;
      while (cut > 0 && raw.charCodeAt(cut - 1) >= 48 && raw.charCodeAt(cut - 1) <= 57) cut--;
      let out = raw;
      if (cut < raw.length) {
        for (let i = raw.length - 1; i >= Math.max(1, cut); i--) {
          const pfx = spelling.get("\0bus:" + raw.slice(0, i).toUpperCase());
          if (pfx) { out = pfx + raw.slice(i); break; }
        }
      }
      spelling.set(k, out);
      return out;
    };
    const foldBus = raw => {
      const m = BUS_RANGE.exec(raw);
      if (!m) return fold(raw);
      const a = +m[2], b = +m[3], lo = Math.min(a, b), hi = Math.max(a, b);
      let pfx = m[1];
      if (pfx) {
        const pfxKey = pfx.toUpperCase(), busKey = "\0bus:" + pfxKey;
        let known = spelling.get(busKey);
        if (known === undefined && hi - lo <= 1023) {
          for (let n = lo; n <= hi; n++) { const hit = spelling.get(pfxKey + n); if (hit) { known = hit.slice(0, pfx.length); break; } }
        }
        pfx = known ?? pfx;
        spelling.set(busKey, pfx);
        if (hi - lo <= 1023) for (let n = lo; n <= hi; n++) { const mk = pfxKey + n; if (!spelling.has(mk)) spelling.set(mk, pfx + n); }
      }
      return pfx + "[" + m[2] + ".." + m[3] + "]";
    };
    return s => {
      const trimmed = s.trim(), grp = prefixedGroup(trimmed);
      if (grp && grp.members.length) {
        const gk = "\0grp:" + grp.prefix.toUpperCase(), pfx = spelling.get(gk) ?? grp.prefix, lead = pfx + ".";
        spelling.set(gk, pfx);
        return pfx + "{" + grp.members.map(m => foldBus(lead + m).slice(lead.length)).join(",") + "}";
      }
      const braced = trimmed.startsWith("{") && trimmed.endsWith("}");
      const inner = braced ? trimmed.slice(1, -1).trim() : trimmed;
      const parts = inner.includes(",") ? inner.split(",").map(p => p.trim()).filter(Boolean) : [inner];
      if (parts.length > 1) return "{" + parts.map(foldBus).join(",") + "}";
      const one = parts[0] ?? "";
      return braced && one && !BUS_RANGE.test(one) ? "{" + foldBus(one) + "}" : foldBus(one);
    };
  }
  function hiddenGrid(box, count) {
    const [bx1, by1, bx2, by2] = box, loX = Math.min(bx1, bx2), hiX = Math.max(bx1, bx2), loY = Math.min(by1, by2), hiY = Math.max(by1, by2);
    const bw = hiX - loX, bh = hiY - loY, STEP = 0.01, cols = Math.max(1, Math.ceil(Math.sqrt(count))), rows = Math.max(1, Math.ceil(count / cols));
    const spanX = (cols - 1) * STEP, spanY = (rows - 1) * STEP;
    const axis = (lo, hi, w, n, span) => w > span + 2 * STEP ? {origin: (lo + hi) / 2 + Math.min(0.17, (w - span) / 4) - span / 2, step: STEP}
      : w > 0 ? {origin: lo + w * 0.05, step: n > 1 ? Math.max(0.002, (w * 0.9) / (n - 1)) : 0} : {origin: lo + 0.17, step: STEP};
    const gx = axis(loX, hiX, bw, cols, spanX), gy = axis(loY, hiY, bh, rows, spanY);
    const clamp = (v, lo, hi, w, span) => w > 0 && span < w ? Math.min(hi - 1e-4, Math.max(lo + 1e-4, v)) : v;
    let at = 0;
    return () => { const i = at++, col = i % cols, row = Math.floor(i / cols); return [clamp(gx.origin + col * gx.step, loX, hiX, bw, spanX), clamp(gy.origin + row * gy.step, loY, hiY, bh, spanY)]; };
  }
  const isHiddenGlobal = p => !(p.shape & PIN.shown) && p.type === 7 && !!(p.shape & PIN.global);
  function standInBox(q, own) {
    const inside = ([x, y]) => [x - q.at[0], y - q.at[1]], box = q.box?.length === 4 ? q.box : [q.at[0], q.at[1], q.at[0] + 40, q.at[1] + 20];
    const a = inside(box), b = inside(box.slice(2)), pins = [], origIndices = [], seen = new Set();
    for (const p of q.pins) {
      const orig = p.index - 1, op = orig >= 0 ? own?.pins[orig] : null;
      pins.push({name: "", type: 4, displays: [], ...op, start: inside(p.at), hot: inside(p.at), shape: op && !p.wire ? op.shape : PIN.shown});
      origIndices.push(orig); seen.add(orig);
    }
    if (own?.pins) for (let i = 0; i < own.pins.length; i++) {
      const op = own.pins[i];
      if (op && !seen.has(i) && isHiddenGlobal(op)) {
        const c = middle([...a, ...b]);
        pins.push({...op, start: c, hot: c}); origIndices.push(i);
      }
    }
    return {a, b, pins, origIndices};
  }
  function sharedPinSet(devices, viewList, net, hiddenTexts) {
    const emitted = [];
    for (let i = 0; i < devices.length; i++) if (viewList[i]) emitted.push({device: devices[i], view: viewList[i]});
    if (emitted.length < 2) return null;
    const byNum = new Map();
    emitted.forEach(({device, view}, sIdx) => {
      view.pins.forEach((pin, idx) => {
        if (!pin) return;
        const slot = device.pins[idx];
        if (slot?.ignored || !slot?.number) return;
        const num = slot.number, shown = !!(pin.shape & PIN.shown), hg = isHiddenGlobal(pin);
        let entry = byNum.get(num);
        if (!entry) byNum.set(num, entry = {sections: new Set(), allHiddenGlobal: true, allVisible: true, netName: null, visKey: null, conflict: false});
        if (entry.sections.has(sIdx)) entry.conflict = true;
        entry.sections.add(sIdx);
        if (hg) {
          entry.allVisible = false;
          const nn = net(pin.name);
          if (entry.netName === null) entry.netName = nn; else if (entry.netName !== nn) entry.conflict = true;
        } else if (shown) {
          entry.allHiddenGlobal = false;
          const [x, y] = mm(pin.hot), start = mm(pin.start), length = r6(Math.hypot(x - start[0], y - start[1]));
          const orientation = side(length ? pin.start : middle(view.box), pin.hot), ht = hiddenTexts(pin).split(",");
          const vk = JSON.stringify([x, y, start, length, orientation, pin.shape, pin.type <= 7 ? pin.type : 4, pin.name,
            !!(view.flags & NAMES_SHOWN) && !ht.includes("Name"), !(view.flags & NUMBERS_HIDDEN) && !ht.includes("Number"),
            slot.group > 0 && slot.group < R().NO_GROUP ? slot.group : 0]);
          if (entry.visKey === null) entry.visKey = vk; else if (entry.visKey !== vk) entry.conflict = true;
        } else {
          entry.allHiddenGlobal = false; entry.allVisible = false; entry.conflict = true;
        }
      });
    });
    const shared = new Set();
    for (const [num, entry] of byNum) {
      if (entry.conflict) continue;
      if (entry.allHiddenGlobal && entry.sections.size >= 2 || entry.allVisible && entry.sections.size === emitted.length) shared.add(num);
    }
    return shared.size ? shared : null;
  }
  function portBridger(folder, design, text) {
    const normKey = raw => {
      const canon = busSyntax(raw).toUpperCase();
      return [canon, ...WaffleSchSemantics.busMembers(canon).map(m => m.toUpperCase())];
    };
    const offPages = new Set(), portPages = new Map();
    for (const s of folder?.sheets || []) {
      for (const o of s.offPage) for (const k of normKey(text(o.name) || o.symbol)) offPages.add(k);
      if (folder === design.root && folder.sheets.length > 1) for (const p of s.ports) for (const k of normKey(text(p.name) || p.symbol)) {
        let pages = portPages.get(k); if (!pages) portPages.set(k, pages = new Set());
        pages.add(s);
      }
    }
    return label => normKey(label).some(k => offPages.has(k) || (portPages.get(k)?.size || 0) > 1);
  }
  function wireClearer(page) {
    const nearest = WaffleGeometry.projectPointOnSegment;
    const segs = page.wires.map(w => { const a = mm(w.a), b = mm(w.b); return {w, a, b, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]}; });
    const wireIndex = segs.length ? WaffleSpatial.create(segs, s => s.box, 4) : null;
    const crossing = (p, k, isBus) => !!wireIndex && wireIndex.query([p[0] - .01, p[1] - .01, p[0] + .01, p[1] + .01]).some(s => !!s.w.bus === isBus && s.w.net !== k && A.nearSegment(p, s.a, s.b) < .01);
    function clear(at, a, b, k, isBus = false) {
      const long = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!long || !crossing(at, k, isBus)) return at;
      const ux = (b[0] - a[0]) / long, uy = (b[1] - a[1]) / long, step = 5 * UNIT, limit = Math.min(256, Math.floor((long + 1e-6) / step));
      for (let n = 1; n <= limit; n++) for (const way of [1, -1]) { const p = nearest([at[0] + ux * step * n * way, at[1] + uy * step * n * way], a, b); if (!crossing(p, k, isBus)) return p; }
      const sub = Math.min(long, step);
      for (const d of [sub / 2, sub / 4, sub / 8]) for (const way of [1, -1]) { const p = nearest([at[0] + ux * d * way, at[1] + uy * d * way], a, b); if (!crossing(p, k, isBus)) return p; }
      for (const p of [a, b]) if (!crossing(p, k, isBus)) return p;
      return at;
    }
    return {segs, nearest, clear};
  }
  // One section of a package: its view's drawing, and its pins with the numbers of that section. `own` is what one pin
  // says for itself: its number, and whether its name or its number is hidden.
  // `shorts` are groups of pin names that the package joins inside. A section leaves a pin that it ignores out, but one
  // of a group is on the net of the group's drawn pin, and so at its place.
  function section(view, slots, tag, font, net, free, shorts, own, shared = null, emittedShared = null, modeTag = {}, pinText = null) {
    if (view.pins.length) F().spend(view.pins.length);
    const out = {shapes: view.primitives.flatMap(p => shapes(p, font)).map(s => ({...s, style: "body", ...tag})), pins: [], text: []};
    const shortTarget = pin => {
      const group = shorts.find(g => g.includes(pin.name.toUpperCase()));
      return group && view.pins.find((p, n) => p && !slots[n]?.ignored && group.includes(p.name.toUpperCase()));
    };
    let hiddenCount = 0;
    view.pins.forEach((pin, index) => {
      if (!pin) return;
      if (slots[index]?.ignored) { const drawn = shortTarget(pin); if (drawn && !(drawn.shape & PIN.shown)) hiddenCount++; return; }
      const num = own(pin, index).number || slots[index]?.number;
      if (!(pin.shape & PIN.shown) && !(num && shared?.has(num) && emittedShared?.has(num))) hiddenCount++;
    });
    const nextHidden = hiddenGrid(view.box, hiddenCount), hiddenPts = new Map();
    const hiddenAt = p => { let pt = hiddenPts.get(p); if (!pt) hiddenPts.set(p, pt = nextHidden()); return pt; };
    view.pins.forEach((pin, index) => {
      if (!pin) return;
      if (slots[index]?.ignored) {
        const drawn = shortTarget(pin);
        if (drawn) {
          const hiddenGlobal = isHiddenGlobal(drawn), drawnHidden = !(drawn.shape & PIN.shown), num = own(pin, index).number || slots[index].number || free(index + 1);
          const isShared = !!(shared && shared.has(num));
          if (isShared) { if (emittedShared?.has(num)) return; emittedShared?.add(num); }
          const [x, y] = mm(hiddenGlobal ? nextHidden() : drawnHidden ? hiddenAt(drawn) : drawn.hot), pinTag = isShared ? modeTag : tag;
          out.pins.push({x, y, number: num, name: hiddenGlobal ? net(drawn.name) : pin.name, hidden: true, electrical: hiddenGlobal ? 7 : 4, orientation: side(drawn.start, drawn.hot), length: 0, ...pinTag});
        }
        return;
      }
      const shown = !!(pin.shape & PIN.shown), mine = own(pin, index), num = mine.number || slots[index]?.number || free(index + 1);
      const isShared = !!(shared && shared.has(num));
      if (isShared) { if (emittedShared?.has(num)) return; emittedShared?.add(num); }
      const pinTag = isShared ? modeTag : tag;
      const [x, y] = mm(shown ? pin.hot : hiddenAt(pin)), start = mm(pin.start), length = shown ? r6(Math.hypot(x - start[0], y - start[1])) : 0, orientation = side(length ? pin.start : middle(view.box), pin.hot);
      const direction = A.PIN_DIR[orientation], names = !!(view.flags & NAMES_SHOWN) && !mine.hides("Name"), numbers = !(view.flags & NUMBERS_HIDDEN) && !mine.hides("Number");
      const group = slots[index]?.group, made = {x, y, number: num, name: shown ? pin.name : net(pin.name), hidden: !shown, electrical: pin.type <= 7 ? pin.type : 4, orientation, length, ...pinTag, ...(group > 0 && group < R().NO_GROUP && {swapGroup: String(group)}),
        ...(pin.shape & PIN.dot && {inverted: true}), ...(pin.shape & PIN.clock && {clock: true}), ...(!names && {hideName: true}), ...(!numbers && {hideNumber: true})};
      // A hidden pin joins the net of its name only when OrCAD calls it global.
      if (!shown && pin.type === 7 && !(pin.shape & PIN.global)) made.electrical = 4;
      out.pins.push(made);
      if (!shown) return;
      if (length) append(out.shapes, A.pinArt(made, direction, length, pinTag));
      if (names && pin.name || numbers) {
        const t = {start, end: [x, y], direction, name: names ? pin.name : "", number: numbers ? made.number : "", ...pinTag};
        out.text.push(t);
        if (pinText && numbers) pinText.set(made, t);
      }
    });
    return out;
  }

  // ------------------------------------------------------------ connectors
  const POWER = /** @type {[RegExp, string][]} */ ([[/ARROW/, "arrow"], [/CIRCLE/, "circle"], [/WAVE/, "wave"], [/BAR/, "bar"], [/EARTH|CHASSIS|FIELD/, "earth"], [/SIGNAL/, "signal"], [/GND|GROUND|VSS|^0$/, "gnd"]]);
  const powerStyle = (symbol, net) => POWER.find(([test]) => test.test(symbol.toUpperCase()))?.[1] || WaffleSchObjects.powerStyleFor(net) || "bar";
  const PORT_IO = ["input", "bidirectional", "output"];

  const FOOTPRINT = "PCB Footprint", FOOTPRINT_KEY = FOOTPRINT.toUpperCase();
  const FIXED = new Set(["PART REFERENCE", "REFERENCE", "VALUE", FOOTPRINT_KEY]);
  const badKey = k => F().forbiddenKey(k);
  const validMode = m => Number.isInteger(m) && m >= 1 && m <= 4;
  const propPut = (map, key, val) => { const u = key.toUpperCase(), prev = map.get(u); map.set(u, [prev ? prev[0] : key, val]); };
  const propVal = (pairs, keyUp) => { let found; for (const [k, v] of pairs || []) if (k.toUpperCase() === keyUp) found = String(v ?? "").trim(); return found; };
  const parametersOf = (properties, canonical = null) => {
    const out = {};
    for (const [u, [k, v]] of properties) {
      const key = canonical?.get(u)?.[0] || k;
      if (!FIXED.has(u) && key && key.trim()) F().put(out, key, v);
    }
    return out;
  };
  function applyPartDisplays(q, out, def, placed, inherited, reasons, text, font) {
    for (const d of q.displays) {
      if (d.mode === 0) continue;
      const key = text(d.name);
      if (!validMode(d.mode)) { reasons.push("Its text " + key + " uses an unknown display mode and is not shown."); continue; }
      const keyUp = key.toUpperCase(), at = local(mm([q.at[0] + d.at[0], q.at[1] + d.at[1]]), out), corner = CORNER[d.turn];
      const paint = {...font(d.font, SLOT.display, d.colour), ...corner, angle: (corner.angle - out.angle + 360) % 360, ...(d.mode > 1 && {caption: key})};
      const isRef = keyUp === "PART REFERENCE" || keyUp === "REFERENCE", isVal = keyUp === "VALUE";
      if (isRef || isVal) {
        const val = isRef ? (q.placed?.ref || out.ref) : out.value;
        if (!val) {
          if (d.mode === 2 || d.mode === 3) reasons.push("Its text " + key + " has no value and is not shown.");
          continue;
        }
        reasons.push(d.mode === 3 && "Capture shows only the name of " + key + ". Its value is shown too.", d.hold > 1 && HELD, font.struck(d.font, SLOT.display) && STRUCK);
        if (isRef) { out.refAt = at; out.showRef = true; (out.schPaint ||= {}).ref = paint; }
        else { out.valueAt = at; out.showValue = true; (out.schPaint ||= {}).value = paint; }
      } else {
        const entry = placed.has(keyUp) ? placed.get(keyUp) : inherited.get(keyUp);
        const paramKey = keyUp === FOOTPRINT_KEY ? (placed.get(FOOTPRINT_KEY)?.[0] || inherited.get(FOOTPRINT_KEY)?.[0] || FOOTPRINT) : (inherited.get(keyUp)?.[0] || entry?.[0] || key);
        if (badKey(paramKey)) { reasons.push("Its text " + key + " cannot be kept as a parameter."); continue; }
        const value = keyUp === FOOTPRINT_KEY ? def.footprintName : entry?.[1];
        if (typeof value !== "string" || !value) {
          if (d.mode !== 4) reasons.push("Its text " + key + " has no value and is not shown.");
          continue;
        }
        reasons.push(d.mode === 3 && "Capture shows only the name of " + key + ". Its value is shown too.", d.hold > 1 && HELD, font.struck(d.font, SLOT.display) && STRUCK);
        F().put(out.paramShow ||= {}, paramKey, true);
        F().put((out.schPaint ||= {}).parameters ||= {}, paramKey, {...paint, at, text: value});
      }
    }
  }

  const MAX_SECTIONS = 256, textMoved = pin => pin?.displays.some(d => d.mode), letter = n => String.fromCharCode(65 + n);
  function clampDevices(pack, fallback, label, notes) {
    const list = pack?.devices.length ? pack.devices : [fallback];
    if (list.length <= MAX_SECTIONS) return list;
    notes.add("Package " + label + " has more than " + MAX_SECTIONS + " sections; extra sections were omitted");
    return list.slice(0, MAX_SECTIONS);
  }
  function inheritedOf(primaryViews, altViews, extra, propertiesOf) {
    const out = new Map(), add = v => { if (v) for (const [u, entry] of propertiesOf(v)) if (!out.has(u)) out.set(u, entry); };
    for (const v of primaryViews) add(v);
    if (altViews) for (const v of altViews) add(v);
    add(extra); return out;
  }
  const hiddenTextsOf = (pin, text) => pin ? pin.displays.filter(d => !d.mode).map(d => text(d.name)).sort().join() : "";
  const sanitizePrefix = raw => { const s = String(raw || "").trim().replace(/\?+$/, "").replace(/[^A-Za-z0-9_-]/g, ""); return /^[A-Za-z][A-Za-z0-9_-]*$/.test(s) ? s : "U"; };
  function makeFont(fonts, slots) {
    const row = (index, slot = SLOT.comment) => fonts[(index || slots[slot] || 1) - 1] || {family: "Arial", size: 9};
    const font = (index, slot, colour) => { const {underline, struck, ...f} = row(index, slot), ink = R().colour(colour), size = f.size > 0 && f.size < 1e4 ? f.size : 9;
      return {...f, size: r6(size * UNIT), ...(underline && {underline}), ...(ink && {ink})}; };
    font.struck = (index, slot) => row(index, slot).struck;
    return font;
  }
  function makeProperties(text) {
    const pageProperties = record => { const out = new Map(); for (const [k, v] of record?.pairs || []) propPut(out, text(k), text(v).trim()); return out; };
    function propertiesOf(record, empty = false) {
      const out = pageProperties(record);
      for (const [k, v] of record?.placed?.values || []) propPut(out, k, String(v ?? "").trim());
      if (!empty) for (const [u, [, v]] of out) if (!v) out.delete(u);
      return out;
    }
    return {pageProperties, propertiesOf};
  }
  const pinsUnkeptOf = (pins, propertiesOf, more = []) => { const names = new Set([...pins.flatMap(p => [...propertiesOf(p).values()].map(([k]) => k)), ...more]); return names.size ? "The properties of its pins are not kept: " + [...names].sort().join(", ") + "." : ""; };
  function symbolLossesOf(drawn, devices, font, propertiesOf, extra = []) {
    const upright = pin => pin && pin.shape & PIN.shown && pin.start[0] === pin.hot[0] && pin.start[1] !== pin.hot[1];
    return [...drawn.flatMap(d => d.primitives.flatMap(p => looks(p, font))),
      ...drawn.flatMap(d => d.primitives.filter(p => UNDRAWN[p.kind]).map(p => UNDRAWN[p.kind] + " in its symbol are not imported.")),
      drawn.some(d => R().colour(d.colour)) && SYMBOL_COLOUR, drawn.some(d => d.pins.some(p => p?.bus)) && "Its bus pins are drawn as pins of one net.",
      pinsUnkeptOf(drawn.flatMap(d => d.pins), propertiesOf), drawn.some(d => d.pins.some(textMoved)) && PIN_TEXT,
      drawn.some(d => (d.flags & (NAMES_SHOWN | NAMES_TURNED)) === NAMES_SHOWN && d.pins.some(upright)) && "The names of its upright pins are turned along the pins.",
      devices.length > 1 && devices.some((d, n) => d.unit !== letter(n)) && "Its units are called A, B, C and so on, not " + devices.map(d => d.unit).join(", ") + ".", ...extra];
  }
  // Shared symbol-definition builder used by both .DSN part definitions and .OLB library packages.
  function buildPackageDef({devices, primaryViews, altViews, hasAlt, packShort, font, net, text, notes, omit, label, pinsSay = {}, standIn = 0, origIndices = null, qDevice = 0, dedupPins = false}) {
    const several = devices.length > 1, hiddenTexts = pin => hiddenTextsOf(pin, text);
    const taken = new Set([...devices.flatMap(d => d.pins.map(p => p.number)), ...Object.values(pinsSay).map(p => p.number)]);
    const free = n => { while (taken.has(String(n))) n++; taken.add(String(n)); notes.add("Pins without a number in the design, numbered by their position in " + label); return String(n); };
    const freeAssigned = new Map(), freeFor = devIdx => n => { const k = devIdx + ":" + n; if (!freeAssigned.has(k)) freeAssigned.set(k, free(n)); return freeAssigned.get(k); };
    const shorts = packShort.toUpperCase().split(/[()]+/).filter(Boolean).map(g => g.split(",").map(s => s.trim()));
    const symbol = {shapes: [], pins: []}, pins = [], seenViews = new Set(), pinText = dedupPins ? new Map() : null;
    const says = (pin, index) => ({number: pinsSay[index]?.number, hides: what => (pinsSay[index]?.hidden ?? hiddenTexts(pin)).split(",").includes(what)});
    const emitMode = (viewList, modeTag) => {
      const shared = standIn ? null : sharedPinSet(devices, viewList, net, hiddenTexts), emittedShared = new Set();
      devices.forEach((device, index) => {
        const drawn = viewList[index]; if (!drawn) return;
        const slots = standIn && origIndices && (index === qDevice || !several) ? origIndices.map(orig => device.pins[orig] || {}) : device.pins;
        const s = section(drawn, slots, {...modeTag, ...(several && {part: index + 1})}, font, net, freeFor(index), several ? [] : shorts, says, shared, emittedShared, modeTag, pinText);
        if (!seenViews.has(drawn)) { seenViews.add(drawn); for (const p of drawn.primitives) if (UNDRAWN[p.kind]) omit(UNDRAWN[p.kind] + " in symbols"); }
        append(symbol.shapes, s.shapes); append(symbol.pins, s.pins); append(pins, s.text);
      });
    };
    emitMode(primaryViews, hasAlt ? {alt: false} : {});
    if (hasAlt) { emitMode(altViews, {alt: true}); symbol.alternate = true; }
    if (several) symbol.parts = devices.length;
    const dedupReasons = [];
    if (dedupPins) {
      const seenPins = new Set(), modeOf = p => p.alt === true ? 1 : 0, bucketOf = p => (p.part || 0) + "|" + modeOf(p);
      let sharedByMode = null, allExisting = null, usedByMode = null, nextSuffix = null;
      if (several) {
        sharedByMode = new Map();
        for (const p of symbol.pins) if (!p.part) { const m = modeOf(p); (sharedByMode.get(m) || sharedByMode.set(m, new Set()).get(m)).add(String(p.number)); }
      }
      for (const p of symbol.pins) {
        const m = modeOf(p), b = bucketOf(p), num = String(p.number), k = b + "|" + num;
        if (!seenPins.has(k) && !(p.part && sharedByMode?.get(m)?.has(num))) { seenPins.add(k); continue; }
        if (!allExisting) { allExisting = new Set(symbol.pins.map(q => String(q.number))); usedByMode = new Map(); nextSuffix = new Map(); }
        const used = usedByMode.get(m) || usedByMode.set(m, new Set(allExisting)).get(m), sk = m + "|" + num;
        let n = nextSuffix.get(sk) || 2, next = num + "_" + n;
        while (used.has(next)) next = num + "_" + (++n);
        nextSuffix.set(sk, n + 1); used.add(next); p.number = next; seenPins.add(b + "|" + next);
        const t = pinText.get(p); if (t) t.number = next;
        dedupReasons.push("Duplicate pin number " + num + " was renamed to " + next + ".");
      }
    }
    return {symbol, pins, seenViews: [...seenViews], dedupReasons};
  }

  // What every step of one import needs: the design, its texts and fonts, and the notes.
  function context(name, bytes, spelling = new Map(), imageState = {cache: new WeakMap(), bytes: 0}) {
    const notes = F().notebook(), lost = new Map(), losing = where => w => { const k = w || where; lost.set(k, (lost.get(k) || 0) + 1); };
    const design = R().open(bytes, losing("")), text = design.text;
    const font = makeFont(design.fonts, design.slots);
    // OrCAD compares names without case. The first spelling stands for all.
    const net = netNormalizer(spelling);
    const omit = what => notes.add(what + " omitted");
    // The properties of a record by case-folded name, keeping canonical display spelling: what its placement says stands
    // in place of what the page says. One without a value says something only where the library has a value (`empty`).
    const {pageProperties, propertiesOf} = makeProperties(text);
    const unkept = (...records) => {
      const names = new Map();
      for (const r of records) for (const [u, [k]] of propertiesOf(r)) if (!names.has(u)) names.set(u, k);
      return names.size ? "Its properties are not kept: " + [...names].map(([, k]) => k).join(", ") + "." : "";
    };
    // What the page says and Capture does not show.
    function replaced(q) {
      const page = pageProperties(q), occ = new Map();
      const qv = q.value !== undefined ? text(q.value).trim() : "";
      if (qv) propPut(page, "Value", qv);
      for (const [k, v] of q.placed?.values || []) propPut(occ, k, String(v ?? "").trim());
      const names = [];
      for (const [u, [k, v]] of occ) { const prev = page.get(u)?.[1]; if (prev && prev !== v) names.push(k); }
      return [names.length && "Its page has other values that Capture does not show: " + names.join(", ") + ".", q.differs && "Its sheet is placed several times with different values or pin numbers. Here are those of one placement."];
    }
    // One drawing as items of a sheet.
    function drawn(p, page, place) {
      const made = p.kind === "bitmap" ? [picture(p, place, imageState)].filter(Boolean) : shapes(p, font, place).map(asItem);
      if (!made.length && UNDRAWN[p.kind]) notes.add(UNDRAWN[p.kind] + " omitted on sheet " + page.title);
      return made;
    }
    return {name, design, text, font, net, notes, lost, losing, omit, propertiesOf, unkept, replaced, drawn};
  }

  // ------------------------------------------------------------ parts and blocks
  // Makes the placed parts, and the library definitions they share.
  function partsOf({name, design, text, font, net, notes, omit, propertiesOf, unkept, replaced}, defs) {
    const made = new Map(), boxed = new Set(), BOXED = "Parts drawn as boxes, because the design has no symbol that fits their pins";
    let nextStandIn = 0;
    // The symbol a part is drawn with, and where. When the design has none, or one whose pins are not where the page has
    // them, a box stands in for it, with its pins at their places on the page: the part keeps its nets.
    function drawnAs(q, forceBox = false) {
      const own = design.symbol(q.library, q.symbol), at = own && origin(q, own), pinOf = p => p.index > 0 ? own?.pins[p.index - 1] : null;
      const fits = p => pinOf(p) && onPage(pinOf(p).hot, q, at) + "" === p.at + "" && (pinOf(p).shape & PIN.shown || !p.wire);
      if (!forceBox && own && q.pins.every(fits)) return {own, at, turns: q.turns, mirror: q.mirror};
      const {a, b, pins, origIndices} = standInBox(q, own);
      if (!forceBox) { notes.add(BOXED); boxed.add(q); }
      return {at: q.at, turns: 0, mirror: false, standIn: ++nextStandIn, origIndices,
        own: {prefix: "", ...own, flags: 0, box: [...a, ...b], pins, primitives: [{kind: "rect", a, b, fill: 1}]}};
    }
    // What the pins of a placed part say for themselves, where it is not what their symbol says.
    const hiddenTexts = pin => hiddenTextsOf(pin, text);
    function ownPins(q, view, origIndices = null) {
      const out = {};
      if (origIndices) {
        origIndices.forEach((orig, dense) => {
          const p = dense < q.pins.length ? q.pins[dense] : null, number = q.placed?.numbers.get(orig);
          const of = p?.displays.length ? hiddenTexts(p) : null, hidden = of === hiddenTexts(view.pins[dense]) ? null : of;
          if (number || hidden !== null) out[dense] = {number, hidden};
        });
        return out;
      }
      for (const p of q.pins) {
        const idx = p.index - 1, number = q.placed?.numbers.get(idx), of = p.displays.length ? hiddenTexts(p) : null, hidden = of === hiddenTexts(view.pins[idx]) ? null : of;
        if (number || hidden !== null) out[idx] = {number, hidden};
      }
      for (const [idx, number] of q.placed?.numbers || []) if (number && !out[idx] && view.pins[idx]) out[idx] = {number, hidden: null};
      return out;
    }
    const pinsUnkept = (pins, more = []) => pinsUnkeptOf(pins, propertiesOf, more);
    // A placed part repeats only the properties that differ from its library's. -> {def, losses, inherited}
    function definition(q, {own, standIn = 0, origIndices = null}, placed, badDevice = false) {
      const library = text(q.library), dot = q.symbol.lastIndexOf("."), view = dot >= 0 ? q.symbol.slice(dot) : "", viewLow = view.toLowerCase(), base = dot >= 0 ? q.symbol.slice(0, dot) : q.symbol;
      const pack = design.package(q.library, q.package);
      const rawDevices = clampDevices(pack, {pins: []}, q.package || q.ref, notes);
      const devices = badDevice ? [{cell: "", pins: []}] : rawDevices, several = devices.length > 1, pinsSay = several ? {} : ownPins(q, own, origIndices);
      const canAlt = !standIn && (viewLow === ".normal" || viewLow === ".convert");
      const normOf = (d, i) => standIn ? (i === q.device || !several ? own : design.symbol(q.library, (d.cell || base) + view))
        : canAlt ? (i === q.device && viewLow === ".normal" ? own : null) || design.symbol(q.library, (d.cell || base) + ".Normal")
        : (i === q.device || !several ? own : design.symbol(q.library, (d.cell || base) + view));
      const convOf = (d, i) => !canAlt ? null : (i === q.device && viewLow === ".convert" ? own : null) || design.symbol(q.library, (d.cell || base) + ".Convert");
      const hasAlt = canAlt && devices.some((d, i) => !!normOf(d, i)) && devices.some((d, i) => !!convOf(d, i));
      const primaryViews = devices.map((d, i) => normOf(d, i) || convOf(d, i)), altViews = hasAlt ? devices.map((d, i) => convOf(d, i) || normOf(d, i)) : null;
      const inherited = inheritedOf(primaryViews, altViews, own, propertiesOf);
      const footprint = placed.get(FOOTPRINT_KEY)?.[1] ?? inherited.get(FOOTPRINT_KEY)?.[1] ?? (pack?.footprint || "").trim();
      const packShort = (placed.get("PACK_SHORT")?.[1] ?? inherited.get("PACK_SHORT")?.[1] ?? "").trim();
      const ownCell = devices[q.device]?.cell || "", ownBase = ownCell.toUpperCase() !== base.toUpperCase() ? (several ? q.device + ":" + base : base) : "";
      const key = JSON.stringify([library, q.package, pack ? ownBase : (hasAlt ? base : q.symbol), canAlt ? "" : viewLow, footprint, standIn, pinsSay, packShort]);
      if (made.has(key)) return made.get(key);
      const {symbol, pins, seenViews} = buildPackageDef({devices, primaryViews, altViews, hasAlt, packShort, font, net, text, notes, omit, label: q.package || q.ref, pinsSay, standIn, origIndices, qDevice: q.device});
      const libPrefix = primaryViews.find(v => v?.prefix)?.prefix, libValue = primaryViews.find(v => v?.value?.trim())?.value?.trim();
      const def = defs.add({id: A.id(), name: q.package || base || q.ref, category: "OrCAD symbols", prefix: pack?.prefix || libPrefix || own.prefix || A.designatorPrefix(q.ref), value: libValue || (own.value || "").trim() || text(q.value).trim(),
        symbol, ...(pins.length && {schDrawing: {pins}}), footprintName: footprint, parameters: parametersOf(inherited), sourceName: name}, key);
      const extraLoss = [!hasAlt && view && design.symbol(q.library, base + (viewLow === ".convert" ? ".Normal" : ".Convert")) && "Only the view that the sheet draws is kept: Normal or Convert."];
      const out = {def, inherited, losses: symbolLossesOf(seenViews, devices, font, propertiesOf, extraLoss)};
      made.set(key, out);
      return out;
    }
    // A package's section has the pin numbers that Capture shows. When the placement of a part says others than its page,
    // it is another section of the package: its first one with these numbers.
    const NO_SECTION = "Capture shows pin numbers that no section of its package has. Check its nets.";
    function sectionOf(q) {
      const devices = (design.package(q.library, q.package)?.devices || []).slice(0, MAX_SECTIONS), own = devices[q.device], numbers = q.placed?.numbers;
      if (devices.length < 2 || !own || !numbers?.size) return q.device;
      const fits = d => d.cell === own.cell && q.pins.every(({index}) => (numbers.get(index - 1) ?? own.pins[index - 1]?.number) === d.pins[index - 1]?.number);
      return fits(own) ? q.device : devices.findIndex(fits);
    }
    function part(q) {
      const section = sectionOf(q); if (section >= 0) q.device = section; else notes.add("Pin numbers that no section of the package has are not kept. Check the nets of " + (q.placed?.ref || q.ref));
      const pack = design.package(q.library, q.package), maxDevices = Math.min(pack?.devices.length || 0, MAX_SECTIONS);
      const badDevice = !!(maxDevices && (q.device < 0 || q.device >= maxDevices));
      if (badDevice) notes.add("Part section out of range in " + (q.placed?.ref || q.ref) + ". Drawn as a box");
      const drawing = drawnAs(q, badDevice), {mirror, turns} = drawing, placed = propertiesOf(q, true), {def, inherited, losses} = definition(q, drawing, placed, badDevice), [x, y] = mm(drawing.at);
      for (const [u, [, v]] of placed) if (!v && !inherited.has(u)) placed.delete(u);
      const dot = q.symbol.lastIndexOf("."), viewLow = (dot >= 0 ? q.symbol.slice(dot) : "").toLowerCase();
      const placedVal = propVal(q.placed?.values, "VALUE"), partVal = placedVal ?? (text(q.value).trim() || placed.get("VALUE")?.[1] || "");
      const out = /** @type {any} */ ({id: A.id(), kind: "part", def: def.id, ref: q.ref, value: partVal, link: "", pinNets: {}, x, y, angle: turns * 270 % 360,
        ...(mirror && {mirror: true}), ...(def.symbol.parts && {unit: q.device + 1}), ...(def.symbol.alternate && viewLow === ".convert" && {alt: true}), showRef: false, showValue: false}), parameters = parametersOf(placed, inherited);
      if (Object.keys(parameters).length) out.parameters = parameters;
      const reasons = [boxed.has(q) && "It is drawn as a box, because the design has no symbol that fits its pins.", badDevice && "Its section number is outside its package. It is drawn as a box.", ...losses, ...replaced(q), section < 0 && NO_SECTION,
        pinsUnkept(q.pins, q.placed?.pinNames), q.pins.some(textMoved) && PIN_TEXT, def.symbol.parts && Object.values(ownPins(q, drawing.own, drawing.origIndices)).some(p => p.hidden !== null) && "Names or numbers that only this part's pins hide are not kept.",
        R().colour(q.colour) && "Its colour is not kept.", q.marked && "Capture's mark on its designator is not kept.", q.showsPower && "Capture shows its power pins. Here they are hidden."];
      applyPartDisplays(q, out, def, placed, inherited, reasons, text, font);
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
      return {item: out, reason: reasonOf([q.unlinked, OWN, q.renamed && "Its sheet is placed several times, and it has another name in another placement.", unkept(q, q.block), pinsUnkept([...q.pins, ...(q.block?.pins || [])], q.placed?.pinNames), q.block.pins.some(p => p && !PORT_IO[p.type]) && "Its pins that are not input, output or bidirectional have no type."])};
    }
    return {part, block};
  }

  // ------------------------------------------------------------ pages
  const sheetDim = (v, fallback) => { const n = r6(v); return Number.isFinite(n) && n > 0 && n < 1e6 ? n : fallback; };
  const blank = (sourceName, title, width, height) => Object.assign(A.sheet("schematic", title), {sourceName, grid: 2.54, sheetOrigin: "top-left", netScope: "hierarchical", netNaming: "orcad",
    schDrawing: {width: sheetDim(width, 279.4), height: sheetDim(height, 215.9), grid: 2.54, border: true, zones: false, frame: []}});
  // OrCAD names a net after its power symbol, then its off-page connector, then its labels, and makes a name for one
  // that has none. Waffle prefers a label to a connector, so the net's first wire carries OrCAD's name.
  function ownNames(page, wires, {text, net}) {
    const names = new Map(), used = new Set(), several = q => { const k = wires.get(q.wire)?.net; return page.nets.get(k)?.length > 1 ? k : null; };
    const reserve = raw => {
      const t = String(raw || "").trim(); if (!t) return;
      used.add(t.toUpperCase());
      if (/[\[{,]/.test(t)) for (const m of WaffleSchSemantics.busMembers(busSyntax(t))) used.add(m.trim().toUpperCase());
    };
    for (const list of page.nets.values()) for (const n of list) reserve(n);
    for (const w of page.wires) for (const a of w.aliases) reserve(a.text);
    for (const q of [...page.offPage, ...page.ports, ...page.globals]) reserve(text(q.name) || q.symbol);
    for (const q of page.parts) if (q.block) for (const pin of q.block.pins) if (pin) reserve(pin.name);
    for (const w of [...page.wires].sort((a, b) => a.id - b.id)) if (!w.bus && !page.nets.has(w.net) && !names.has(w.net)) {
      const base = "N" + String(w.id).padStart(5, "0"); let candidate = base, suffix = 1;
      while (used.has(candidate.toUpperCase())) candidate = base + "_" + suffix++;
      used.add(candidate.toUpperCase()); names.set(w.net, candidate);
    }
    for (const q of page.offPage) { const k = several(q); if (k !== null && !names.has(k)) names.set(k, net(text(q.name) || q.symbol)); }
    for (const q of page.globals) names.delete(several(q));
    return names;
  }
  // OrCAD joins power pins of one name on a part without drawing it, or to a wire elsewhere. A label on each of them
  // says so here. Hidden pins need none: they join by their name.
  function joinedPins(page, wires, {design, text, net}) {
    const wired = new Set(page.wires.map(w => w.net)), groups = new Map(), labels = new Map(), globalPower = new Set(), used = new Set(), nameFreq = new Map();
    for (const list of page.nets.values()) {
      const seen = new Set();
      for (const n of list) {
        const u = n.trim().toUpperCase();
        used.add(u);
        if (!seen.has(u)) { seen.add(u); nameFreq.set(u, (nameFreq.get(u) || 0) + 1); }
      }
    }
    for (const q of page.parts) for (const p of q.pins) if (p.wire === R().TOUCHED && p.net) wired.add(p.net);
    const sheetGlobals = new Set(page.globals.map(g => (text(g.name) || g.symbol).trim().toUpperCase()));
    const globalNetIds = new Set(page.globals.map(g => wires.get(g.wire)?.net).filter(n => n !== undefined));
    const netHasGlobal = k => globalNetIds.has(k) || (page.nets.get(k) || []).some(n => sheetGlobals.has(n.trim().toUpperCase()));
    const addGroup = (k, p) => { let g = groups.get(k); if (!g) groups.set(k, g = []); g.push(p); };
    for (const q of page.parts) {
      const sym = design.symbol(q.library, q.symbol);
      for (const p of q.pins) if (page.nets.has(p.net)) {
        const def = sym?.pins[p.index - 1], visGlobal = !!(def && (def.shape & PIN.shown) && def.type === 7 && (def.shape & PIN.global));
        if (!p.wire) {
          if (!((def?.shape ?? PIN.shown) & PIN.shown)) continue;
          if (visGlobal) globalPower.add(p);
          addGroup(p.net, p);
        } else if (p.wire === R().TOUCHED && visGlobal && !netHasGlobal(p.net)) {
          globalPower.add(p);
          addGroup(p.net, p);
        }
      }
    }
    for (const [k, pins] of groups) {
      const isGlobal = pins.some(p => globalPower.has(p));
      if (wired.has(k) || isGlobal || new Set(pins.map(p => p.at + "")).size > 1) {
        const [name] = page.nets.get(k), upper = name.trim().toUpperCase();
        const taken = !wired.has(k) && !isGlobal && (nameFreq.get(upper) || 0) > 1;
        let chosen = name;
        if (taken) {
          let n = k;
          do { chosen = name + "_" + n++; } while (used.has(chosen.trim().toUpperCase()));
          used.add(chosen.trim().toUpperCase());
        }
        for (const p of pins) labels.set(p, {text: net(chosen), power: globalPower.has(p)});
      }
    }
    return labels;
  }
  // Makes a sheet from a page, and tells the import report what each record became.
  function sheetsOf(cx, {part, block}, sink) {
    const {name, design, text, font, net, notes, omit, propertiesOf, unkept, replaced, drawn} = cx;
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
    function sheet(page, number, folder) {
      const doc = blank(name, page.title, page.width, page.height);
      // The border line of a page is the edge of the sheet, and OrCAD's zones lie outside it.
      doc.schDrawing.border = false;
      const settings = reasonOf([page.zones && "The letters and numbers of the zones around its border are not drawn.", !page.plain && "Its own border lines, grid, or what it only prints or only shows, are not kept."]);
      if (settings) sink?.add("Page settings", "approximated", {file: name, object: page.title + "/Page settings"}, settings);

      // Adds what one record became, and tells the import report.
      function put(kind, id, items, reason) {
        append(doc.items, items);
        if (!sink) return;
        const source = {file: name, object: page.title + "/" + kind + " " + id};
        if (items.length && sink.track) sink.track(kind, reason ? "approximated" : "kept", source, items, reason);
        else sink.add(kind, items.length ? reason ? "approximated" : "kept" : "dropped", source, reason);
        for (const i of items) sink.produced?.("schematic", source, i);
      }
      const wires = new Map(page.wires.map(w => [w.id, w])), names = ownNames(page, wires, cx), joined = joinedPins(page, wires, cx);
      const astray = () => notes.add("Pins or connectors are not on the wire the file names for them on sheet " + page.title + ". Check its nets");
      const needsOffBridge = portBridger(folder, design, text), {segs, nearest, clear} = wireClearer(page);
      // How a wire is drawn, when it is not as Waffle draws one.
      const pen = w => { const ink = R().colour(w.colour), width = WIDTHS[w.width]; return (ink || width) && {schPaint: {...(ink && {ink}), ...(width && {width})}}; };
      const dots = new Set();
      for (const {w, a, b} of segs) {
        const named = !w.bus && names.get(w.net), items = /** @type {any[]} */ ([{id: A.id(), kind: w.bus ? "bus" : "wire", points: [a, b], ...(named && {net: named}), ...pen(w)}]);
        names.delete(w.net);
        for (const [bit, p] of [[1, a], [2, b]]) if (w.dots & +bit && !dots.has(p + "")) { dots.add(p + ""); items.push({id: A.id(), kind: "junction", x: p[0], y: p[1]}); }
        for (const n of w.aliases) {
          const at = clear(nearest(mm(n.at), a, b), a, b, w.net, !!w.bus), f = font(n.font, SLOT.label, n.colour);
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
        for (const p of q.pins) if (joined.has(p)) { const [x, y] = mm(p.at), {text: label, power} = joined.get(p); items.push({id: A.id(), kind: "netlabel", x, y, text: label, size: 1.27, ...(power && {schPaint: {type: "power", style: 2, direction: 0, showName: false}})}); }
        // Every pin with a wire is at an end of it. A file where one is not is damaged, or of a kind Waffle does not know.
        for (const p of q.pins) if (p.wire && p.wire !== R().TOUCHED) { const w = wires.get(p.wire); if (w?.a + "" !== p.at + "" && w?.b + "" !== p.at + "") astray(); }
        // OrCAD draws its no-connect mark on a pin. On a wired pin it says nothing.
        for (const p of q.pins) if (p.flagged && !p.wire && !p.net) { const [x, y] = mm(p.at); items.push({id: A.id(), kind: "noerc", x, y}); }
        put(q.block ? "Hierarchical block" : "Part", (q.placed?.ref || q.ref) + " " + q.id, items, reasonOf([reason, damaged && PIN_DAMAGED]));
      }
      const showsName = q => q.displays.some(d => validMode(d.mode) && text(d.name).toUpperCase() === "NAME");
      const connect = (kind, list, make, extra) => {
        for (const q of list) {
          const c = connector(q, wires.get(q.wire), astray), label = net(text(q.name) || q.symbol);
          if (!c) { omit(kind + "s without a symbol: " + label); put(kind, label + " " + q.id, [], "Its symbol is missing from the design."); continue; }
          put(kind, label + " " + q.id, [{id: A.id(), x: c.x, y: c.y, text: label, ...make(q, c)}, ...(extra?.(q, c, label) || [])], reasonOf([OWN, unkept(q), kind === "Port" && !PORT_IO[q.type] && "Its pin type is not kept.", kind !== "Power symbol" && !showsName(q) && "Capture hides its name. Here it is shown."]));
        }
      };
      connect("Power symbol", page.globals, (q, c) => ({kind: "power", style: powerStyle(q.symbol, text(q.name)), direction: (4 - SIDES[c.points] / 90) % 4, showName: showsName(q)}));
      connect("Off-page connector", page.offPage, (q, c) => ({kind: "offsheet", angle: SIDES[c.points]}));
      connect("Port", page.ports, (q, c) => ({kind: "port", angle: SIDES[c.points], io: PORT_IO[q.type] || "unspecified"}),
        (q, c, label) => needsOffBridge(label) ? [{id: A.id(), kind: "netlabel", x: c.x, y: c.y, text: label, size: 1.27, schPaint: {offSheet: true}}] : []);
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
      const symbol = design.symbol(q.library, q.symbol), items = [], own = propertiesOf(q, true);
      const reasons = [!symbol && "Its symbol is missing from the design.", symbol && R().colour(symbol.colour) && SYMBOL_COLOUR, R().colour(q.colour) && "Its colour is not kept.", ...replaced(q)];
      // What it does not show is on the sheet all the same, as the sheet's parameters.
      for (const [, [k, v]] of own) if (v && !badKey(k)) F().put(doc.parameters ||= {}, k, v);
      let hadUndrawn = false;
      if (symbol) {
        const at = origin(q, symbol), place = p => onPage(p, q, at);
        for (const p of symbol.primitives) {
          const placedP = p.kind === "text" ? {...p, slot: SLOT.title, turns: ((p.turns || 0) + (q.turns || 0)) % 4, mirror: !!(!!p.mirror !== !!q.mirror), originAnchored: true} : {...p, slot: SLOT.title};
          const made = drawn(placedP, page, place);
          append(items, made);
          if (made.length) {
            append(reasons, looks({...p, slot: SLOT.title}, font));
            if (p.kind === "bitmap" && (q.turns || q.mirror)) reasons.push("A rotated or mirrored picture is drawn upright.");
          } else if (UNDRAWN[p.kind]) {
            hadUndrawn = true;
            reasons.push(UNDRAWN[p.kind] + " of this type are not imported.");
          }
        }
      }
      const values = new Map();
      for (const [k, v] of [["Page Size", page.sizeName], ["Page Number", String(q.number || number)], ["Page Count", String(q.count || folder.pages.length)], ["Schematic Name", folder.name], ["Page Name", page.name],
        ["Page Create Date", day(page.created)], ["Page Modify Date", day(page.modified)]]) propPut(values, k, v);
      for (const [, [k, v]] of own) propPut(values, k, v);
      for (const d of q.displays) {
        const key = text(d.name), value = values.get(key.toUpperCase())?.[1];
        if (d.mode === 0) continue;
        if (!validMode(d.mode)) { reasons.push("Its text " + key + " uses an unknown display mode and is not shown."); continue; }
        if (!value && d.mode !== 2 && d.mode !== 3) continue;
        const textValue = [value, value, key + " = " + (value || ""), key, key + " = " + value][d.mode];
        if (typeof textValue !== "string") continue;
        append(items, shapes({kind: "text", at: [q.at[0] + d.at[0], q.at[1] + d.at[1]], font: d.font, slot: SLOT.display, colour: d.colour, turns: d.turn, text: textValue}, font).map(asItem));
        reasons.push(d.hold > 1 && HELD, font.struck(d.font, SLOT.display) && STRUCK);
      }
      if (!items.length && symbol && !hadUndrawn) reasons.push("The title block has nothing to draw.");
      put("Title block", q.id, items, reasonOf(reasons));
    }

    return sheet;
  }

  // ------------------------------------------------------------ the hierarchy
  const collator = new Intl.Collator("en", {numeric: true, sensitivity: "base"}), MAX_SHEETS = 2048;
  const fileName = path => F().baseName(String(path || "").replace(/[\x00-\x1f\x7f]/g, "").trim().replace(/[\\/]+$/, "").replace(/^[A-Za-z]:/, "")).trim();
  const fileKey = path => fileName(path).toUpperCase();
  const EMPTY = Object.freeze({ref: "", values: Object.freeze([]), numbers: new Map(), pinNames: Object.freeze([]), objects: new Map(), children: Object.freeze([])});
  // The schematics that the blocks of `folder` lead to, itself first. Each is there once, however often it is placed.
  function reach(folder, out = new Set(), cross = false) {
    const stack = [folder];
    while (stack.length) {
      const f = stack.pop();
      if (!f || out.has(f)) continue;
      out.add(f);
      const kids = [];
      for (const q of f.parts?.values() || []) {
        const c = q.child || (cross ? q.away?.child : null);
        if (c && !out.has(c)) kids.push(c);
      }
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }
  // A block that opens nothing, and why.
  function unlink(q, notes, why) { q.child = q.away = null; q.unlinked = why; notes.add("Blocks without their sheets: " + q.ref + ". " + why); }
  // Gives a design what reads the pages of a schematic and of those that its blocks lead to: `roots` are the schematics
  // that it has read that way. A block whose sheets are in another one of the files `others` is `away`.
  function schematics(cx, others, budget) {
    const {name, design, text, notes, losing} = cx; cx.roots = new Set();
    const titles = new Set(), nextTitle = new Map();
    function title(s) {
      const k = s.toUpperCase();
      if (!titles.has(k)) { titles.add(k); return s; }
      let n = nextTitle.get(k) || 2, out = s + " (" + n + ")";
      while (titles.has(out.toUpperCase())) out = s + " (" + ++n + ")";
      nextTitle.set(k, n + 1); titles.add(out.toUpperCase()); return out;
    }
    function open(start) {
      const stack = [start];
      while (stack.length) {
        const folder = stack.pop();
        if (!folder || folder.sheets) continue;
        folder.design = design; folder.notes = notes; folder.file = cx.linkId || name;
        const seenPages = new Set(), pages = [];
        for (const p of folder.pages) {
          const k = String(p).toUpperCase();
          if (seenPages.has(k)) { notes.add("Duplicate page entries left out in schematic " + folder.name + ": " + p); continue; }
          seenPages.add(k); pages.push(p);
        }
        // OrCAD Capture lists the pages of a schematic by name, and designers number them for that.
        pages.sort(collator.compare); folder.pages = pages;
        if (budget.sheets + pages.length > MAX_SHEETS || budget.folders + 1 > MAX_SHEETS)
          throw F().fatal("This design has more sheets than Waffle imports at once (over " + MAX_SHEETS + ").");
        budget.sheets += pages.length; budget.folders++;
        const root = folder === design.root, single = pages.length === 1;
        folder.sheets = pages.map(p => {
          const sheet = title(root ? p || F().stem(name) : single ? folder.name : folder.name + " - " + p);
          return Object.assign(design.page(folder, p, losing(sheet)), {title: sheet});
        });
        folder.parts = new Map(folder.sheets.flatMap(p => p.parts).map(q => [q.id, q]));
        const kids = [];
        for (const q of folder.parts.values()) if (q.block) {
          const rawFile = text(q.file), file = fileName(rawFile), target = text(q.schematic), child = design.folders.get(target.toUpperCase());
          const found = file ? others.filter(f => fileKey(f) === fileKey(file)).length : 0;
          if (rawFile && !file) unlink(q, notes, "Its sheets are in another file, which was not named.");
          else if (file && found !== 1) unlink(q, notes, "Its sheets are in " + file + (found ? ", and several of the opened files have that name." : ". Open both files together."));
          else if (file) q.away = {file, target, child: null};
          else if (!child) unlink(q, notes, "The design has no schematic " + target + ".");
          else { q.child = child; if (!child.sheets) kids.push(child); }
        }
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    cx.open = folder => {
      if (!folder.sheets) open(folder);
      else if (!cx.roots.has(folder)) {
        const existing = allOf(cx);
        let addFolders = 0, addSheets = 0;
        for (const rf of reach(folder)) if (!existing.has(rf)) { addFolders++; addSheets += rf.sheets?.length || 0; }
        if (budget.sheets + addSheets > MAX_SHEETS || budget.folders + addFolders > MAX_SHEETS)
          throw F().fatal("This design has more sheets than Waffle imports at once (over " + MAX_SHEETS + ").");
        budget.sheets += addSheets; budget.folders += addFolders;
      }
      cx.roots.add(folder);
    };
    cx.open(design.root);
  }
  const allOf = cx => { const out = new Set(); for (const f of cx.roots) reach(f, out); return out; };
  function seedBuses(cx) {
    const isBusDecl = s => /[\[{,]/.test(s);
    for (const f of allOf(cx)) for (const page of f.sheets || []) {
      for (const w of page.wires) if (w.bus) for (const a of w.aliases) cx.net(a.text);
      for (const q of [...page.offPage, ...page.ports]) { const s = cx.text(q.name) || q.symbol; if (s && isBusDecl(s)) cx.net(s); }
      for (const q of page.parts) if (q.block) for (const pin of q.block.pins) if (pin && isBusDecl(pin.name)) cx.net(pin.name);
    }
  }
  // What Capture shows of a part, a block, a title block or a connector is what its first placement says (`placed`).
  // `notes` has the parts whose other placements say something else. Without it, only what has no placement yet gets one.
  function settle(rootFolder, rootNode, notes, visited = null, skip = null, owner = null) {
    function same(a, b) {
      const norm = k => typeof k === "string" ? k.toUpperCase() : k;
      const val = v => typeof v === "string" ? v.trim() : v;
      const ma = new Map(), mb = new Map();
      for (const [k, v] of a || []) ma.set(norm(k), val(v));
      for (const [k, v] of b || []) mb.set(norm(k), val(v));
      if (ma.size !== mb.size) return false;
      for (const [k, v] of ma) if (!mb.has(k) || mb.get(k) !== v) return false;
      return true;
    }
    function place(q, o, isPart) {
      if (!o) { if (!isPart) return; o = EMPTY; }
      if (!q.placed) { q.placed = o; return; }
      if (q.placed === o) return;
      if (q.block) { if (notes && (o.ref || q.ref) !== (q.placed.ref || q.ref)) q.renamed = true; return; }
      if (!notes) return;
      const values = same(q.placed.values, o.values), numbers = same(q.placed.numbers, o.numbers);
      q.differs ||= !values || !numbers;
      if (!values && q.pins) notes.add("Parts whose placements have different properties, which have those of one placement: " + (o.ref || q.ref));
      if (!numbers) notes.add("Parts whose placements have different pin numbers, which have those of one placement. Check the nets of " + (o.ref || q.ref));
    }
    const MAX_VISITS = 65536, emptySeen = new Set(), stack = [[rootFolder, rootNode, 0]];
    let visits = 0;
    while (stack.length) {
      const [folder, node, depth] = stack.pop();
      if (!folder || skip?.has(folder) || depth > MAX_SHEETS) continue;
      if (node === EMPTY) { if (emptySeen.has(folder)) continue; emptySeen.add(folder); }
      if (++visits > MAX_VISITS) throw F().fatal("This design's hierarchy is too complex to settle (over " + MAX_VISITS + " block visits).");
      visited?.add(folder);
      if (node.named?.length) { const target = owner || folder; append(target.named ||= [], node.named); }
      for (const p of folder.sheets) for (const q of [...p.titleBlocks, ...p.offPage]) place(q, node.objects?.get(q.id), false);
      const seen = new Set(), next = [];
      for (const o of node.children || []) {
        const q = folder.parts.get(o.of), child = q?.child || q?.away?.child;
        if (q) { seen.add(q); place(q, o, true); }
        if (child) next.push([child, o, depth + 1]);
      }
      for (const q of folder.parts.values()) if (!seen.has(q)) {
        place(q, EMPTY, true);
        const child = q.child || q.away?.child;
        if (child) next.push([child, EMPTY, depth + 1]);
      }
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
    }
  }
  // The designs that are opened together, by file, each part with what Capture shows when the design at the top is open.
  // One that cannot be read is its `error`, so that reading the file names it. `joined` ones have blocks that open another file.
  const sets = new WeakMap();
  function prepare({name, bytes}, files, budget = {sheets: 0, folders: 0}, spelling, imageState) {
    const dsns = files.map(f => f.name).filter(n => /\.dsn$/i.test(n));
    const cx = /** @type {any} */ (context(F().baseName(name), bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), spelling, imageState));
    cx.linkId = dsns.filter(n => fileKey(n) === fileKey(name)).length > 1 ? name : F().baseName(name);
    schematics(cx, dsns, budget);
    cx.tree = {named: [], objects: new Map(), children: []};
    try { cx.tree = cx.design.occurrences(); }
    catch (error) {
      if (error?.fatal || error instanceof RangeError) throw error;
      /* silent: probe (the note names it) */ cx.notes.add("The list of designators in the design cannot be read. They can differ from the ones Capture shows");
    }
    return cx;
  }
  function opened(files) {
    if (sets.has(files)) return sets.get(files);
    const set = new Map(), all = [], byFileKey = new Map(), liveDesigns = new Set(), fileOf = new Map(), budget = {sheets: 0, folders: 0}, spelling = new Map(), imageState = {cache: new WeakMap(), bytes: 0}; sets.set(files, set);
    for (const f of files) if (/\.dsn$/i.test(f.name)) {
      const snap = {sheets: budget.sheets, folders: budget.folders};
      try {
        const cx = prepare(f, files, budget, spelling, imageState);
        set.set(f, cx); all.push(cx); fileOf.set(cx, f); liveDesigns.add(cx.design);
        const fk = fileKey(cx.name); if (!byFileKey.has(fk)) byFileKey.set(fk, cx);
      } catch (error) { /* silent: probe (reading the file itself says why) */ budget.sheets = snap.sheets; budget.folders = snap.folders; set.set(f, {error}); }
    }
    const blocks = () => all.flatMap(cx => [...allOf(cx)]).flatMap(f => [...f.parts.values()].filter(q => q.away).map(q => ({f, q}))), away = () => blocks().filter(({q}) => !q.away.child);
    // The designs that no block of another one opens (transitively through internal and cross-file blocks).
    const tops = () => {
      const lower = new Set();
      for (const {q} of blocks()) if (q.away.child) reach(q.away.child, lower, true);
      return all.filter(cx => !lower.has(cx.design.root));
    };
    function prune(clearAway = false) {
      const live = new Set();
      for (const cx of all) reach(cx.design.root, live, true);
      for (const cx of all) for (const f of [...cx.roots]) if (f !== cx.design.root && !live.has(f)) {
        cx.roots.delete(f);
        for (const dead of reach(f)) if (!live.has(dead)) for (const q of dead.parts?.values() || []) if (q.away) {
          if (clearAway) q.away = null; else q.away.child = null;
        }
      }
    }
    // A schematic that is opened here can have blocks of its own.
    for (let list = away(); list.length; list = away()) for (const {f, q} of list) {
      if (!liveDesigns.has(f.design)) break;
      const file = q.away.file, fk = fileKey(file), other = byFileKey.get(fk), child = other?.design.folders.get(q.away.target.toUpperCase());
      if (child) try { other.open(child); q.away.child = child; continue; } catch (error) { /* silent: probe (reading the file itself says why) */
        set.set(fileOf.get(other), {error}); all.splice(all.indexOf(other), 1); liveDesigns.delete(other.design);
        if (byFileKey.get(fk) === other) byFileKey.delete(fk);
        const hit = [];
        for (const cx of all) for (const folder of cx.design.folders.values()) if (folder.parts)
          for (const bq of folder.parts.values()) if (bq.away?.child?.design === other.design) { bq.away.child = null; hit.push({folder, bq, file: bq.away.file}); }
        if (liveDesigns.has(f.design)) hit.push({folder: f, bq: q, file});
        prune();
        const live = new Set(all.flatMap(cx => [...allOf(cx)]));
        budget.folders = live.size; budget.sheets = 0;
        for (const lf of live) budget.sheets += lf.sheets?.length || 0;
        for (const {folder, bq, file: fn} of hit) if (live.has(folder)) unlink(bq, folder.notes, "Its sheets are in " + fn + ", which cannot be read.");
        break;
      }
      unlink(q, f.notes, other && !child ? file + " has no schematic " + q.away.target + "." : "Its sheets are in " + file + ", which cannot be read.");
    }
    // A block that leads back to a sheet it is on opens nothing.
    const checked = new Set(), active = new Set();
    function unloop(start) {
      if (checked.has(start) || active.has(start)) return;
      const stack = [{folder: start, parts: [...start.parts.values()], at: 0}];
      active.add(start);
      while (stack.length) {
        const top = stack[stack.length - 1];
        if (top.at >= top.parts.length) { stack.pop(); active.delete(top.folder); checked.add(top.folder); continue; }
        const q = top.parts[top.at++], child = q.child || q.away?.child;
        if (!child) continue;
        if (child === top.folder || active.has(child)) unlink(q, top.folder.notes, "Its schematic contains itself.");
        else if (!checked.has(child)) { active.add(child); stack.push({folder: child, parts: [...child.parts.values()], at: 0}); }
      }
    }
    for (const cx of [...tops(), ...all]) unloop(cx.design.root);
    prune(true);
    const joined = blocks().length > 0, visited = new Set(), seeded = new Set();
    for (const cx of tops()) settle(cx.design.root, cx.tree, cx.notes, visited, null, cx);
    for (const cx of all) { settle(cx.design.root, cx.tree, null, null, visited, cx); cx.joined = joined; }
    for (const cx of [...tops(), ...all]) if (!seeded.has(cx)) { seeded.add(cx); seedBuses(cx); }
    return set;
  }
  const mergeIo = (a, b) => !a || a === "unspecified" ? b || "unspecified"
    : !b || b === "unspecified" || a === b ? a
    : "bidirectional";
  // Merges reversed, sub-range, or adjacent vector bus ports (e.g. D[1..0] + D[0..1] or D[3..0] + D[7..0]) onto one
  // cover-sheet port, and identifies scalar ports already covered by a bus port.
  function mergeCoverPorts(coverIo) {
    const byBase = new Map(), busGroupOf = new Map(), memberGroup = new Map(), coveredScalars = new Set();
    let order = 0;
    for (const [text, io] of coverIo) {
      const r = WaffleSchSemantics.busRange(text);
      if (!r) continue;
      const key = r.base.toUpperCase();
      let list = byBase.get(key); if (!list) byBase.set(key, list = []);
      list.push({text, io, order: order++, ...r});
    }
    for (const list of byBase.values()) {
      list.sort((x, y) => x.lo - y.lo || y.hi - x.hi || x.order - y.order);
      let cur = null;
      const finish = g => {
        const name = g.base + "[" + (g.desc ? g.hi + ".." + g.lo : g.lo + ".." + g.hi) + "]";
        const entry = {name, io: g.io};
        for (const t of g.texts) busGroupOf.set(t, entry);
        for (const m of WaffleSchSemantics.busMembers(name)) memberGroup.set(m.toUpperCase(), entry);
      };
      for (const r of list) {
        if (cur && r.lo <= cur.hi + 1 && Math.max(cur.hi, r.hi) - cur.lo <= 1023) {
          cur.hi = Math.max(cur.hi, r.hi);
          cur.io = mergeIo(cur.io, r.io);
          cur.texts.push(r.text);
          if (r.order < cur.firstOrder) { cur.firstOrder = r.order; cur.base = r.base; cur.desc = r.a >= r.b; }
        } else {
          if (cur) finish(cur);
          cur = {base: r.base, lo: r.lo, hi: r.hi, desc: r.a >= r.b, firstOrder: r.order, io: r.io, texts: [r.text]};
        }
      }
      if (cur) finish(cur);
    }
    for (const [text, io] of coverIo) {
      if (busGroupOf.has(text)) continue;
      const hit = memberGroup.get(text.toUpperCase());
      if (hit) { hit.io = mergeIo(hit.io, io); coveredScalars.add(text); }
    }
    return {busGroupOf, coveredScalars};
  }
  // A schematic below a block is one sheet. When it has several pages, or connectors between them, that is a sheet with a
  // block for each page: Waffle joins the connectors of the sheets below one sheet, so those of two placements stay apart.
  function cover(folder, name, title, sink = null) {
    if (folder.top) return [];
    const pages = folder.docs, GRID = 2.54, W = 20 * GRID, x = 20 * GRID;
    if (pages.length === 1 && !folder.sheets[0].offPage.length) { folder.top = pages[0]; return []; }
    const doc = folder.top = blank(name, title, x * 2 + W, 0), drawn = new Set(), coverIo = new Map(); let y = 4 * GRID;
    const push = item => { doc.items.push(item); sink?.produced?.("schematic", {file: name, object: title}, item); };
    const perPage = pages.map(page => {
      const map = new Map();
      for (const i of page.items) if (i.kind === "port") map.set(i.text, mergeIo(map.get(i.text), i.io));
      for (const [text, io] of map) coverIo.set(text, mergeIo(coverIo.get(text), io));
      return map;
    });
    const {busGroupOf, coveredScalars} = mergeCoverPorts(coverIo);
    pages.forEach((page, k) => {
      const ports = [...perPage[k]], h = Math.max(ports.length + 1, 4) * GRID, at = n => r6((n + 1) * GRID);
      push({id: A.id(), kind: "sheetsymbol", x, y, w: W, h, name: page.name, sheet: page.id, entries: ports.map(([text, io], n) => ({id: A.id(), name: text, side: "left", offset: at(n), io}))});
      // A port of several pages (or reversed/sub-range bus variants) is drawn once. Labels of its name join it.
      ports.forEach(([text], n) => {
        const place = {id: A.id(), x, y: r6(y + at(n)), text, angle: 180};
        if (coveredScalars.has(text)) { push({...place, kind: "netlabel", size: 1.27}); return; }
        const group = busGroupOf.get(text), key = group || text;
        if (drawn.has(key)) push({...place, kind: "netlabel", size: 1.27});
        else { push({...place, kind: "port", text: group ? group.name : text, io: group ? group.io : coverIo.get(text)}); drawn.add(key); }
      });
      y = r6(y + h + 4 * GRID);
    });
    doc.schDrawing.height = y;
    return [doc];
  }
  // Gives every part and block of the designs `tops`, and of the sheets that they open, the designator that Capture shows:
  // that of its placement, or the page's when the placement has none. A part has the one of its first placement, and on a
  // sheet that is placed several times each other one that is not the same.
  function annotate(tops) {
    const uses = new Map(), places = [], topFolders = [], docParts = new Map(), docOf = new Map(), folderOf = new Map(), linked = new Set();
    for (const cx of tops) {
      const {design, tree} = cx, folders = [...reach(design.root)], records = new Map(), defsById = new Map();
      for (const d of cx.defs || []) defsById.set(d.id, d);
      for (const f of folders) for (const d of f.defs || []) defsById.set(d.id, d);
      cx.defsById = defsById; cx.occIdToRef = new Map();
      for (const f of folders) f.docs.forEach((d, n) => {
        const list = f.sheets[n].parts; docParts.set(d, list); folderOf.set(d, f);
        for (const q of list) { docOf.set(q, d); records.set(q.item, q); }
      });
      const documents = [...new Set(folders.flatMap(f => f.top ? [f.top, ...f.docs] : f.docs))], byId = list => new Map(list.map(o => [o.of, o])), rootById = byId(tree.children), inside = new Map();
      for (const i of WaffleHierarchy.instances({documents}).instances) {
        const above = i.parent ? inside.get(i.parent) : rootById, block = records.get(i.symbol), here = block ? byId(above.get(block.id)?.children || []) : above;
        inside.set(i, here); uses.set(i.doc, (uses.get(i.doc) || 0) + 1); places.push({cx, i, here});
      }
      topFolders.push(folders);
    }
    const partPlaces = new Map();
    for (const doc of uses.keys()) for (const q of docParts.get(doc) || []) { q.item[q.block ? "name" : "ref"] = q.placed?.ref || q.ref; delete q.item.instanceRefs; }
    for (const {i, here} of places) if (uses.get(i.doc) > 1) for (const q of docParts.get(i.doc) || []) if (!q.block) {
      let list = partPlaces.get(q); if (!list) partPlaces.set(q, list = []);
      list.push({i, ref: here.get(q.id)?.ref || q.ref});
    }
    for (const [q, list] of partPlaces) {
      if (!q.item.ref || q.item.ref.includes("?")) {
        const first = list.find(p => p.ref && !p.ref.includes("?"));
        if (first) q.item.ref = first.ref;
      }
      if (list.some(p => p.ref !== q.item.ref || (p.ref && !p.ref.includes("?"))))
        for (const {i, ref} of list) F().put(q.item.instanceRefs ||= {}, i.id, ref);
    }
    for (const {cx, i, here} of places) for (const q of docParts.get(i.doc) || []) if (!q.block) {
      const o = here.get(q.id);
      if (o?.id != null) cx.occIdToRef.set(o.id, {ref: q.item.instanceRefs?.[i.id] || q.item.ref, partId: o.of, baseProps: C()?.buildBaseProps?.(q.item, cx.defsById?.get(q.item.def)) || null});
    }
    const folderIds = new Map(), folderId = f => { if (!folderIds.has(f)) folderIds.set(f, folderIds.size); return folderIds.get(f); };
    function keyOf(f, q) {
      const doc = docOf.get(q), pack = (q.package || "").toUpperCase();
      if ((uses.get(doc) || 0) > 1) {
        const list = partPlaces.get(q);
        if (!list?.length || list.some(p => !p.ref || p.ref.includes("?"))) return null;
        const fDoc = folderOf.get(doc), sig = list.map(({i, ref}) => [fDoc.top && fDoc.top !== i.doc && i.parent ? i.parent.id : i.id, ref.toUpperCase()])
          .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
        return JSON.stringify([folderId(f), pack, sig]);
      }
      const ref = q.item.ref;
      return ref && !ref.includes("?") ? "0\0" + ref.toUpperCase() + "\0" + pack : null;
    }
    // The sections of one package share the link of the first, which makes them one part. A link is the record's id, not
    // the designator: it stays with the part when the design is annotated again. Ids of two designs can be equal, their
    // creation dates are not, and a design keeps its date when it is saved. Ids of two schematics can be equal too.
    function linkFolders(folders) {
      const packages = new Map();
      const register = (key, linkId, device) => {
        let list = packages.get(key); if (!list) packages.set(key, list = []);
        const hit = list.find(e => e.link === linkId);
        if (hit) hit.devices.add(device); else list.push({link: linkId, devices: new Set([device])});
      };
      for (const f of folders) if (linked.has(f)) for (const q of f.parts.values()) if (!q.block && q.item.link) {
        const key = keyOf(f, q); if (key) register(key, q.item.link, q.device);
      }
      for (const f of folders) if (!linked.has(f)) for (const q of f.parts.values()) if (!q.block) {
        const key = keyOf(f, q), match = key && packages.get(key)?.find(e => !e.devices.has(q.device));
        if (match) { match.devices.add(q.device); q.item.link = match.link; continue; }
        q.item.link = "orcad-" + f.design.created.toString(36) + "-" + encodeURIComponent(f.file) + "-" + (f === f.design.root ? "" : encodeURIComponent(f.name) + "-") + q.id;
        if (key) register(key, q.item.link, q.device);
      }
      for (const f of folders) linked.add(f);
    }
    for (const folders of topFolders) linkFolders(folders);
  }

  const NON_ASCII = /[^\0-\x7f]/, NON_ASCII_NOTE = "Letters beyond ASCII are read as Western European ones. Texts in another alphabet, such as Chinese, come out wrong.";
  function hasNonAscii(root) {
    const stack = [root];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === "string") { if (NON_ASCII.test(v)) return true; }
      else if (Array.isArray(v)) {
        if (v.length && typeof v[0] === "number") continue;
        for (let i = 0; i < v.length; i++) { const x = v[i]; if (typeof x === "string") { if (NON_ASCII.test(x)) return true; } else if (x && typeof x === "object") stack.push(x); }
      } else if (v && typeof v === "object") {
        for (const k in v) {
          if (k === "sourceName" || k === "src" || k === "source") continue;
          const val = v[k];
          if (NON_ASCII.test(k) || typeof val === "string" && NON_ASCII.test(val)) return true;
          if (val && typeof val === "object" && k !== "points" && k !== "start" && k !== "end" && k !== "direction" && k !== "bezier" && k !== "ellipse") stack.push(val);
        }
      }
    }
    return false;
  }
  const hasNonAsciiDef = def => { for (const k in def) if (k !== "category" && k !== "sourceName" && k !== "source" && (NON_ASCII.test(k) || hasNonAscii(def[k]))) return true; return false; };
  function clonePlain(v) {
    if (!v || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      if (v.length && typeof v[0] === "number") return v.slice();
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = clonePlain(v[i]);
      return out;
    }
    const out = {};
    for (const k in v) { const val = v[k]; if (val !== undefined && Object.hasOwn(v, k) && !badKey(k)) out[k] = clonePlain(val); }
    return out;
  }
  let nonPowerMap = null;
  const nonPowerOf = type => (nonPowerMap ||= {
    [R().PORT]: ["Port symbol", "Waffle draws hierarchical ports with its own port symbol."],
    [R().OFFPAGE]: ["Off-page connector", "Waffle draws off-page connectors with its own symbol."],
    [R().TITLEBLOCK]: ["Title block", "Title blocks are sheet frames, not component library symbols."],
    [R().ERC]: ["ERC marker", "Waffle runs its own design rule checks and does not import Capture ERC marker symbols."],
    [R().BOOKMARK]: ["Bookmark symbol", "Bookmark symbols are schematic annotations, not component library symbols."],
    [R().PINSHAPE]: ["Pin shape", "Custom pin shape symbols are not imported into the component library."]
  })[type];

  const designs = new WeakMap(), variantFiles = new WeakMap(); // what `link` needs of a result
  const STANDALONE_LST = "Open Variants.lst together with its OrCAD .DSN schematic to import assembly variants.";
  function drainLost(lost, name, notes, sink) {
    for (const [title, n] of lost) {
      notes.add(title === "CIS" ? "Unreadable CIS variant records left out" : title ? "Unreadable records left out on sheet " + title + ". Check its nets" : "Unreadable symbols left out", n);
      sink?.add?.("Record", "dropped", {file: name, object: title || "Symbols"}, "The record cannot be read.", n);
    }
    lost.clear();
  }
  // Reads an OrCAD Capture symbol library (.OLB) into draft Waffle library definitions.
  function readLibrary(name, bytes, io = {}) {
    const {fidelity: sink = null} = io;
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), notes = F().notebook(), lost = new Map();
    const lib = R().openLibrary(raw, where => { const k = where || ""; lost.set(k, (lost.get(k) || 0) + 1); }, {lazy: true}), text = lib.text;
    const font = makeFont(lib.fonts, lib.slots), net = netNormalizer(new Map()), omit = what => notes.add(what + " omitted"), {propertiesOf} = makeProperties(text);
    const fileLabel = F().baseName(name), category = F().stem(name) || "Imported symbols", library = [], pkgByName = new Map(), taken = new Set(), nextNum = new Map();
    const origDefs = sink ? [] : null, aliasNames = sink ? [] : null;
    const sha256 = io.sha256 || globalThis.WaffleSourceFile?.sha256?.(raw) || null;
    const sourceOf = entry => ({kind: "orcad-olb", file: fileLabel, ...(sha256 ? {sha256} : {}), entry: String(entry || "")});
    function uniqueName(base, tag = "") {
      let out = base, u = out.toUpperCase();
      if (taken.has(u)) {
        const tagged = tag && base + " (" + tag + ")";
        if (tagged && !taken.has(tagged.toUpperCase())) { out = tagged; u = tagged.toUpperCase(); }
        else {
          const pfx = tag ? base + " (" + tag + " " : base + " (", pk = pfx.toUpperCase();
          let n = nextNum.get(pk) || 2;
          while (taken.has((out = pfx + n + ")").toUpperCase())) n++;
          nextNum.set(pk, n + 1); u = out.toUpperCase();
        }
      }
      taken.add(u); return out;
    }
    const trackDef = (kind, status, objName, def, reason) => {
      const ref = {file: name, object: objName};
      if (def && sink?.track) sink.track(kind, status, ref, def, reason); else sink?.add?.(kind, status, ref, reason);
    };
    lib.eachPackage(pkgEntry => {
      F().spend(1);
      const pack = pkgEntry.package, rawName = String(pack.name || "").trim() || String(pkgEntry.streamName || "").trim() || "Package";
      const rawDevices = clampDevices(pack, {unit: "", cell: rawName, pins: []}, rawName, notes);
      const primaryViews = [], altViews = [], missingViews = [];
      let hasPrimary = false, hasAlt = false, libPrefix = "", libValue = "";
      for (const d of rawDevices) {
        const base = (d.cell || rawName || "").trim(), up = base.toUpperCase();
        const norm = pkgEntry.symbols.get(up + ".NORMAL") || pkgEntry.symbols.get(up) || null, conv = pkgEntry.symbols.get(up + ".CONVERT") || null, pri = norm || conv;
        primaryViews.push(pri); altViews.push(conv || norm);
        if (pri) { hasPrimary = true; libPrefix ||= pri.prefix || ""; libValue ||= (pri.value || "").trim(); }
        else missingViews.push(base || "(unnamed)");
        if (norm && conv) hasAlt = true;
      }
      if (!hasPrimary) { notes.add("Packages without symbol views omitted: " + rawName); sink?.add?.("Package", "dropped", {file: name, object: rawName}, "Its symbol views are missing from the library."); return; }
      const defName = uniqueName(rawName);
      if (defName !== rawName) notes.add("Duplicate package name " + rawName + " was renamed to " + defName);
      const altList = hasAlt ? altViews : null, inherited = inheritedOf(primaryViews, altList, pack, propertiesOf);
      const footprint = inherited.get(FOOTPRINT_KEY)?.[1] || (pack.footprint || "").trim(), packShort = (inherited.get("PACK_SHORT")?.[1] || "").trim(), description = inherited.get("DESCRIPTION")?.[1] || "";
      const {symbol, pins, seenViews, dedupReasons} = buildPackageDef({devices: rawDevices, primaryViews, altViews: altList, hasAlt, packShort, font, net, text, notes, omit, label: defName, dedupPins: true});
      const def = {id: A.id(), name: defName, ...(description && {description}), category, prefix: sanitizePrefix(pack.prefix || libPrefix), value: libValue || inherited.get("VALUE")?.[1] || defName,
        symbol, schDrawing: {pins}, footprintName: footprint, parameters: parametersOf(inherited), state: "draft", source: sourceOf(defName), sourceName: name};
      library.push(def); origDefs?.push(def);
      const reason = reasonOf(symbolLossesOf(seenViews, rawDevices, font, propertiesOf, [...missingViews.map(c => "Its view for cell " + c + " is missing from the library."), ...dedupReasons]));
      const origKey = rawName.toUpperCase(); if (!pkgByName.has(origKey)) pkgByName.set(origKey, {def, reason});
      trackDef("Package", reason ? "approximated" : "kept", defName, def, reason);
    });
    for (const [rawAlias, rawTarget] of lib.aliases || []) {
      const aliasName = String(rawAlias || "").trim(), targetName = String(rawTarget || "").trim();
      if (!aliasName) continue;
      F().spend(1);
      const target = pkgByName.get(targetName.toUpperCase());
      if (!target) { notes.add("Part aliases whose target package is missing: " + aliasName + " (" + targetName + ")"); sink?.add?.("Part alias", "dropped", {file: name, object: aliasName}, "Its target package " + targetName + " is missing from the library."); continue; }
      const aliasKey = aliasName.toUpperCase();
      if (taken.has(aliasKey)) {
        notes.add("Part aliases skipped because a definition with the same name already exists: " + aliasName);
        sink?.add?.("Part alias", "dropped", {file: name, object: aliasName}, "A definition named " + aliasName + " already exists in the library."); continue;
      }
      target.cost ??= 1 + target.def.symbol.pins.length + target.def.symbol.shapes.reduce((n, s) => n + (s.points?.length || 1), 0);
      F().spend(target.cost);
      taken.add(aliasKey);
      const {source: _s, ...body} = target.def;
      const cloned = Object.assign(clonePlain(body), {id: A.id(), name: aliasName, value: target.def.value === target.def.name ? aliasName : target.def.value, source: sourceOf(aliasName)});
      library.push(cloned); aliasNames?.push(aliasName);
      trackDef("Part alias", target.reason ? "approximated" : "kept", aliasName, cloned, target.reason);
    }
    lib.eachSymbol(sym => {
      F().spend(1);
      const rawSymName = String(sym.name || "").trim() || String(sym.streamName || "").trim() || "Symbol";
      if (sym.type !== R().GLOBAL) {
        const [kindLabel, why] = nonPowerOf(sym.type) || ["Library symbol", "This OrCAD symbol type (" + sym.type + ") is not imported into the component library."];
        sink?.add?.(kindLabel, "notApplicable", {file: name, object: rawSymName}, why); return;
      }
      if (sym.pins.length) F().spend(sym.pins.length);
      const symName = uniqueName(rawSymName, "Power");
      if (symName !== rawSymName) notes.add("Power symbol " + rawSymName + " was renamed to " + symName + " because a definition with the same name already exists");
      const symShapes = sym.primitives.flatMap(p => shapes(p, font)).map(s => ({...s, style: "body"})), symPins = [];
      for (const p of sym.primitives) if (UNDRAWN[p.kind]) omit(UNDRAWN[p.kind] + " in symbols");
      sym.pins.forEach((pin, idx) => {
        if (!pin) return;
        const num = String(idx + 1), [x, y] = mm(pin.hot), start = mm(pin.start), length = r6(Math.hypot(x - start[0], y - start[1]));
        const orientation = side(length ? pin.start : middle(sym.box), pin.hot), made = {x, y, number: num, name: pin.name || rawSymName, electrical: 7, connectTo: rawSymName, orientation, length, hideName: true, hideNumber: true};
        symPins.push(made); if (length) append(symShapes, A.pinArt(made, A.PIN_DIR[orientation], length, {}));
      });
      const inherited = propertiesOf(sym), description = inherited.get("DESCRIPTION")?.[1] || "";
      const def = {id: A.id(), name: symName, ...(description && {description}), category: "Power", prefix: "PWR", value: rawSymName, symbol: {shapes: symShapes, pins: symPins}, schDrawing: {pins: []},
        footprintName: "", parameters: parametersOf(inherited), state: "draft", source: sourceOf(symName), sourceName: name};
      library.push(def); origDefs?.push(def);
      const reason = reasonOf(symbolLossesOf([sym], [], font, propertiesOf));
      trackDef("Power symbol", reason ? "approximated" : "kept", symName, def, reason);
    });
    if (sink && (origDefs.some(hasNonAsciiDef) || aliasNames.some(s => NON_ASCII.test(s)))) sink.add("Text", "approximated", {file: name, object: "Texts"}, NON_ASCII_NOTE);
    for (const [where, n] of lost) { notes.add(where ? "Unreadable records left out in " + where : "Unreadable records left out", n); sink?.add?.("Record", "dropped", {file: name, object: where || "Library"}, "The record cannot be read.", n); }
    if (lib.version[0] > R().NEWEST) notes.add("This library has a newer file format (" + lib.version.join(".") + ") than Waffle knows. Check its symbols");
    const out = {documents: [], library, notes: notes.list()};
    return io.scrub === false ? out : F().scrub(out, sink?.reject ? sink : null);
  }

  function read(name, bytes, io = {}) {
    const {fidelity: sink = null, file = {name, bytes}, files = [file]} = io;
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (/\.lst$/i.test(name)) {
      if (!C()?.isVariantsLst(raw)) throw Error("This is not an OrCAD Capture variant list (.lst).");
      const notes = F().notebook(), parsed = C().parseVariantsLst(name, raw, {fidelity: sink, notes}), alone = !files.some(f => /\.dsn$/i.test(f.name));
      if (alone) { notes.add(STANDALONE_LST); sink?.add("Assembly variant", "dropped", {file: name}, STANDALONE_LST); }
      const result = {documents: [], library: [], notes: notes.list()};
      if (!alone) variantFiles.set(result, {parsed, name, sink});
      return result;
    }
    if (/\.olb$/i.test(name) || (!/\.dsn$/i.test(name) && R().peekKind?.(raw) === "library")) return readLibrary(name, raw, io);
    let cx = opened(files).get(file);
    if (!cx) { cx = prepare(file, files); settle(cx.design.root, cx.tree, cx.notes, null, null, cx); seedBuses(cx); }
    if (cx.error) throw cx.error;
    const {design, notes, lost, propertiesOf} = cx, defs = F().definitions(), sheet = sheetsOf(cx, partsOf(cx, defs), sink);
    const folders = allOf(cx), documents = [], usedAsChild = new Set();
    for (const f of folders) for (const q of f.parts.values()) if (q.child) usedAsChild.add(q.child);
    for (const f of folders) {
      f.docs = f.sheets.map((page, n) => sheet(page, n + 1, f));
      documents.push(...f !== design.root || usedAsChild.has(f) ? cover(f, name, f === design.root ? F().stem(name) : f.name, sink) : [], ...f.docs);
    }
    for (const f of folders) for (const q of f.parts.values()) if (q.child) q.item.sheet = q.child.top.id;
    cx.defs = defs.list; for (const f of folders) f.defs = defs.list;
    let variants;
    if (!cx.joined) {
      annotate([cx]);
      const {allRefs, baseDnpRefs} = C()?.collectRefsAndDnp?.(documents, cx.defsById) || {};
      variants = C()?.fromDesign(design, cx.occIdToRef, allRefs, {fidelity: sink, file: name, notes, baseDnpRefs});
    }
    const namedByKey = new Map();
    for (const n of cx.named || []) {
      const props = propertiesOf({placed: n});
      if (!props.size) continue;
      const key = n.kind + "\0" + n.name;
      let entry = namedByKey.get(key);
      if (!entry) namedByKey.set(key, entry = {kind: n.kind, name: n.name, names: new Map()});
      for (const [u, [k]] of props) if (!entry.names.has(u)) entry.names.set(u, k);
    }
    for (const {kind, name: objName, names} of namedByKey.values())
      sink?.add(kind, "approximated", {file: name, object: kind + " " + objName}, "Its properties are not kept: " + [...names.values()].join(", ") + ".");
    if (sink && hasNonAscii([documents, defs.list])) sink.add("Text", "approximated", {file: name, object: "Texts"}, NON_ASCII_NOTE);
    for (const f of design.folders.values()) if (!folders.has(f)) { notes.add("Schematics that the design does not use left out: " + f.name); sink?.add("Schematic", "dropped", {file: name, object: f.name}, "No block of the root schematic leads to it."); }
    drainLost(lost, name, notes, sink);
    if (design.version[0] > R().NEWEST) notes.add("This design has a newer file format (" + design.version.join(".") + ") than Waffle knows. Check its nets");
    const result = {documents, library: defs.list, notes: notes.list(), ...(variants?.length && {variants})};
    cx.sink = sink;
    if (cx.joined || files.some(f => /\.lst$/i.test(f.name))) designs.set(documents, cx);
    return result;
  }
  // Blocks whose sheets are in another of the files that were opened. Only then is it known where each sheet is placed.
  function link(results) {
    try {
      const known = results.map(r => designs.get(r.documents)).filter(Boolean), knownByDesign = new Map(known.map(d => [d.design, d]));
      const resultOf = new Map(results.map(r => [designs.get(r.documents)?.design, r])), below = new Set(), linked = [];
      const awayBlocks = known.flatMap(d => [...allOf(d)].flatMap(f => [...f.parts.values()].filter(q => q.away)));
      for (const q of awayBlocks) {
        const {child} = q.away, other = knownByDesign.get(child.design);
        if (!other) continue;
        const title = F().stem(other.name);
        if (!child.top) for (const page of child.docs) page.name = child.docs.length > 1 ? title + " - " + page.name : title;
        resultOf.get(child.design).documents.unshift(...cover(child, other.name, title, other.sink));
        q.child = child; q.item.sheet = child.top.id; linked.push(child);
      }
      for (const child of linked) reach(child, below);
      const tops = known.filter(d => !below.has(d.design.root)), recompute = !!(below.size || known.some(d => d.joined));
      if (recompute) annotate(tops);
      const lsts = results.map(r => [r, variantFiles.get(r)]).filter(([, v]) => v);
      C()?.linkVariants?.({tops, known, resultOf, lsts, recompute, reach, drainLost, standaloneMsg: STANDALONE_LST});
    } finally {
      for (const r of results) { if (r?.documents) designs.delete(r.documents); if (r) variantFiles.delete(r); }
    }
  }
  return {read, readLibrary, link};
})();
