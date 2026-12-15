"use strict";
// WaffleTrueType: the one TrueType glyph outline decoder (the glyf table), shared by the PDF and
// board fonts (pdf-fonts.js) and the math font (math-font.js). It validates what it reads: table
// bounds, flag repeats, composite depth and cycles, and a point budget.
// https://learn.microsoft.com/en-us/typography/opentype/spec/glyf
//
//   WaffleTrueType.outline(bytes, glyf, offsets, gid, emit) -> the glyph's shapes
//     bytes    Uint8Array of the font
//     glyf     byte offset of the glyf table
//     offsets  glyph start offsets within glyf (the loca table), numGlyphs + 1 entries
//     emit.simple(contours)                     shapes of a simple glyph, from contours of [x, y, on] points
//     emit.place(shapes, a, b, c, d, dx, dy)    a component's shapes placed at x' = a x + c y + dx,
//                                               y' = b x + d y + dy
globalThis.WaffleTrueType = (() => {
  const ARG_WORDS = 1, ARGS_ARE_XY = 2, ROUND_XY = 4, SCALE = 8, MORE = 32, XY_SCALE = 64, TWO_BY_TWO = 128, SCALED_OFFSET = 2048;
  const MAX_DEPTH = 12, MAX_COMPONENTS = 512, MAX_POINTS = 32000;

  function outline(bytes, glyf, offsets, gid, emit) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), seen = new Set();
    let pointsLeft = MAX_POINTS, componentsLeft = MAX_COMPONENTS;
    // Returns {shapes, points}: the caller's shapes and the glyph's points, as placed, for
    // components attached by point number.
    function decode(g, depth) {
      if (--componentsLeft < 0 || g < 0 || g + 1 >= offsets.length || depth > MAX_DEPTH || seen.has(g)) throw Error("Invalid composite glyph.");
      let p = glyf + offsets[g];
      const end = glyf + offsets[g + 1];
      if (p === end) return {shapes: [], points: []};
      if (end - p < 10 || end > bytes.length) throw Error("Invalid glyph bounds.");
      const need = n => { if (p + n > end) throw Error("Truncated glyph."); };
      const byte = () => { need(1); return bytes[p++]; };
      const word = () => { need(2); const n = view.getUint16(p); p += 2; return n; };
      const signed = () => { need(2); const n = view.getInt16(p); p += 2; return n; };
      const n = signed(); p += 8;
      if (n < 0) {
        seen.add(g);
        const shapes = [], points = [];
        let flags;
        do {
          flags = word();
          const child = word(), xy = !!(flags & ARGS_ARE_XY);
          const e = flags & ARG_WORDS ? (xy ? signed() : word()) : (xy ? byte() << 24 >> 24 : byte());
          const f = flags & ARG_WORDS ? (xy ? signed() : word()) : (xy ? byte() << 24 >> 24 : byte());
          let a = 1, b = 0, c = 0, d = 1;
          if (flags & SCALE) a = d = signed() / 16384;
          else if (flags & XY_SCALE) { a = signed() / 16384; d = signed() / 16384; }
          else if (flags & TWO_BY_TWO) { a = signed() / 16384; b = signed() / 16384; c = signed() / 16384; d = signed() / 16384; }
          const part = decode(child, depth + 1), placed = part.points.map(([x, y]) => [a * x + c * y, b * x + d * y]);
          let dx = e, dy = f;
          if (!xy) {
            // Point matching: the component's point f lands on the glyph's point e.
            const source = placed[f], target = points[e];
            dx = source && target ? target[0] - source[0] : 0;
            dy = source && target ? target[1] - source[1] : 0;
          } else if (flags & SCALED_OFFSET) {
            dx = a * e + c * f;
            dy = b * e + d * f;
          }
          if (flags & ROUND_XY) { dx = Math.round(dx); dy = Math.round(dy); }
          for (const q of placed) points.push([q[0] + dx, q[1] + dy]);
          shapes.push(...emit.place(part.shapes, a, b, c, d, dx, dy));
        } while (flags & MORE);
        seen.delete(g);
        return {shapes, points};
      }
      if (!n) return {shapes: [], points: []};
      need(n * 2 + 2);
      const ends = Array.from({length: n}, word), size = ends[n - 1] + 1;
      if (size > pointsLeft || ends.some((e, i) => i > 0 && e <= ends[i - 1])) throw Error("Invalid glyph contours.");
      pointsLeft -= size;
      const instructions = word(); need(instructions); p += instructions;
      const flags = [];
      while (flags.length < size) {
        const flag = byte(), repeat = flag & 8 ? byte() + 1 : 1;
        if (repeat > size - flags.length) throw Error("Invalid glyph flag repeat.");
        for (let k = 0; k < repeat; k++) flags.push(flag);
      }
      const axis = (short, same) => { let v = 0; return flags.map(f => (v += f & short ? (f & same ? 1 : -1) * byte() : f & same ? 0 : signed())); };
      const xs = axis(2, 16), ys = axis(4, 32), contours = [];
      let first = 0;
      for (const last of ends) {
        const pts = [];
        for (let i = first; i <= last; i++) pts.push([xs[i], ys[i], !!(flags[i] & 1)]);
        contours.push(pts);
        first = last + 1;
      }
      return {shapes: emit.simple(contours), points: contours.flat()};
    }
    return decode(gid, 0).shapes;
  }

  return Object.freeze({outline});
})();
