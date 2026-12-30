"use strict";
// Pure-JS software CanvasRenderingContext2D rasterizer writing an RGBA framebuffer,
// mirroring mcp/svg-canvas.js so WaffleCanvas renders schematics and PCBs headlessly
// to PNG without any browser or external image binaries.
//
//   const r = WaffleRasterCanvas.create(width, height, background);
//   WaffleCanvas.create(r.canvas).render(doc, defs, options);
//   r.rgba() -> Uint8Array (width * height * 4)
//   r.rgbaBase64() -> base64 string of RGBA pixels
//   r.pngBase64()  -> base64 string of a PNG file; this one needs WaffleZip and WaffleZipDeflate
globalThis.WaffleRasterCanvas = (() => {
  const TAU = Math.PI * 2;
  const NAMED_COLORS = {
    transparent: [0, 0, 0, 0],
    black: [0, 0, 0, 255], white: [255, 255, 255, 255],
    red: [255, 0, 0, 255], green: [0, 128, 0, 255], blue: [0, 0, 255, 255],
    yellow: [255, 255, 0, 255], cyan: [0, 255, 255, 255], aqua: [0, 255, 255, 255],
    magenta: [255, 0, 255, 255], fuchsia: [255, 0, 255, 255],
    gray: [128, 128, 128, 255], grey: [128, 128, 128, 255],
    silver: [192, 192, 192, 255], maroon: [128, 0, 0, 255],
    olive: [128, 128, 0, 255], lime: [0, 255, 0, 255],
    teal: [0, 128, 128, 255], navy: [0, 0, 128, 255],
    purple: [128, 0, 128, 255], orange: [255, 165, 0, 255]
  };
  const MAX_DIM = 4096;
  const colorCache = new Map();

  function parseColor(raw, globalAlpha = 1) {
    const key = typeof raw === "string" ? raw.trim().toLowerCase() : "#808080";
    let base = colorCache.get(key);
    if (!base) {
      if (NAMED_COLORS[key]) base = NAMED_COLORS[key];
      else if (key[0] === "#") {
        const h = key.slice(1);
        if (/^[0-9a-f]+$/.test(h)) {
          if (h.length === 3 || h.length === 4) {
            base = [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), h.length === 4 ? parseInt(h[3] + h[3], 16) : 255];
          } else if (h.length === 6 || h.length === 8) {
            base = [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length === 8 ? parseInt(h.slice(6, 8), 16) : 255];
          }
        }
      } else {
        const m = /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(key);
        if (m) {
          const ch = v => Math.max(0, Math.min(255, Math.round(v.endsWith("%") ? parseFloat(v) * 2.55 : parseFloat(v))));
          const a = m[4] == null ? 255 : Math.max(0, Math.min(255, Math.round((m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])) * 255)));
          base = [ch(m[1]), ch(m[2]), ch(m[3]), a];
        }
      }
      base ||= [128, 128, 128, 255];
      if (colorCache.size < 2048) colorCache.set(key, base);
    }
    const ga = Math.max(0, Math.min(1, Number.isFinite(globalAlpha) ? globalAlpha : 1));
    return [base[0], base[1], base[2], Math.round(base[3] * ga)];
  }

  // Liang-Barsky segment clipping against axis-aligned box [xMin, yMin, xMax, yMax].
  // Returns {p0, p1, t0, t1} or null if completely outside or non-finite.
  function clipSegmentToBox(p0, p1, xMin, yMin, xMax, yMax) {
    const x0 = p0[0], y0 = p0[1], x1 = p1[0], y1 = p1[1];
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return null;
    const dx = x1 - x0, dy = y1 - y0;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
    let t0 = 0, t1 = 1;
    const edges = [[-dx, x0 - xMin], [dx, xMax - x0], [-dy, y0 - yMin], [dy, yMax - y0]];
    for (let i = 0; i < 4; i++) {
      const p = edges[i][0], q = edges[i][1];
      if (p === 0) {
        if (q < 0) return null;
      } else {
        const r = q / p;
        if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
        else { if (r < t0) return null; if (r < t1) t1 = r; }
      }
    }
    return {p0: [x0 + t0 * dx, y0 + t0 * dy], p1: [x0 + t1 * dx, y0 + t1 * dy], t0, t1};
  }

  class RecordedPath {
    constructor(other) { this.ops = other instanceof RecordedPath ? other.ops.slice() : []; }
  }
  for (const name of ["moveTo", "lineTo", "closePath", "rect", "arc", "ellipse", "arcTo", "quadraticCurveTo", "bezierCurveTo", "roundRect"])
    RecordedPath.prototype[name] = function(...args) { this.ops.push([name, args]); };
  if (typeof globalThis.Path2D !== "function") globalThis.Path2D = RecordedPath;

  function create(width, height, background) {
    if (!Number.isFinite(width) || !Number.isFinite(height)) throw new RangeError("Raster canvas dimensions must be finite.");
    const W = Math.round(width), H = Math.round(height);
    if (W < 1 || H < 1 || W > MAX_DIM || H > MAX_DIM) throw new RangeError(`Raster canvas dimensions out of range: ${W}x${H}.`);
    const buf = new Uint8Array(W * H * 4);
    let elements = 0;

    function fillBackground(col) {
      const [r, g, b, a] = parseColor(col, 1);
      for (let i = 0; i < buf.length; i += 4) {
        buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
      }
    }
    if (background) fillBackground(background);

    const fresh = () => ({
      m: [1, 0, 0, 1, 0, 0],
      fillStyle: "#000", strokeStyle: "#000", lineWidth: 1, lineCap: "butt", lineJoin: "miter",
      globalAlpha: 1, dash: [], lineDashOffset: 0, font: "10px sans-serif",
      textAlign: "start", textBaseline: "alphabetic",
      clip: [0, 0, W, H],
      clipMask: null
    });
    let s = fresh();
    const stack = [];
    let subpaths = [], cur = null, cx = 0, cy = 0;

    const T = (x, y) => [s.m[0] * x + s.m[2] * y + s.m[4], s.m[1] * x + s.m[3] * y + s.m[5]];
    const scaleOf = () => Math.sqrt(Math.abs(s.m[0] * s.m[3] - s.m[1] * s.m[2])) || 1;
    const finitePt = p => Number.isFinite(p[0]) && Number.isFinite(p[1]);

    function blendSpan(y, x0, x1, r, g, b, a) {
      if (a <= 0 || y < s.clip[1] || y >= s.clip[3]) return;
      const lx = Math.max(s.clip[0], x0), rx = Math.min(s.clip[2], x1);
      if (lx >= rx) return;
      const mask = s.clipMask;
      const rowOff = y * W;
      if (a >= 255 && !mask) {
        let i = (rowOff + lx) << 2;
        const end = (rowOff + rx) << 2;
        for (; i < end; i += 4) { buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255; }
        return;
      }
      const sa = a / 255, oma = 1 - sa;
      for (let x = lx; x < rx; x++) {
        const px = rowOff + x;
        if (mask && !mask[px]) continue;
        const i = px << 2;
        if (a >= 255) { buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255; continue; }
        const da = buf[i + 3] / 255, outA = sa + da * oma;
        if (outA <= 0) continue;
        const inv = 1 / outA;
        buf[i] = Math.round((r * sa + buf[i] * da * oma) * inv);
        buf[i + 1] = Math.round((g * sa + buf[i + 1] * da * oma) * inv);
        buf[i + 2] = Math.round((b * sa + buf[i + 2] * da * oma) * inv);
        buf[i + 3] = Math.round(outA * 255);
      }
    }

    function rasterizePolygons(polys, rule, emitSpan) {
      if (!polys.length || s.clip[0] >= s.clip[2] || s.clip[1] >= s.clip[3]) return false;
      const edges = [];
      let minY = H, maxY = 0;
      for (const poly of polys) {
        const pts = poly.pts;
        if (!pts || pts.length < 2) continue;
        const n = pts.length;
        for (let i = 0; i < n; i++) {
          const p0 = pts[i], p1 = pts[(i + 1) % n];
          if (!finitePt(p0) || !finitePt(p1) || p0[1] === p1[1]) continue;
          const dir = p1[1] > p0[1] ? 1 : -1;
          const y0 = dir > 0 ? p0[1] : p1[1], y1 = dir > 0 ? p1[1] : p0[1];
          const x0 = dir > 0 ? p0[0] : p1[0], x1 = dir > 0 ? p1[0] : p0[0];
          const dx = (x1 - x0) / (y1 - y0);
          if (!Number.isFinite(dx) || y1 <= s.clip[1] || y0 >= s.clip[3]) continue;
          if (y0 < minY) minY = y0;
          if (y1 > maxY) maxY = y1;
          edges.push({y0, y1, x0, dx, dir});
        }
      }
      if (!edges.length) return false;
      const yStart = Math.max(s.clip[1], Math.floor(minY));
      const yEnd = Math.min(s.clip[3] - 1, Math.ceil(maxY));
      const evenOdd = rule === "evenodd";
      const hits = [];
      for (let y = yStart; y <= yEnd; y++) {
        const sy = y + 0.5;
        hits.length = 0;
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i];
          if (sy >= e.y0 && sy < e.y1) {
            const hx = e.x0 + (sy - e.y0) * e.dx;
            if (Number.isFinite(hx)) hits.push([hx, e.dir]);
          }
        }
        if (hits.length < 2) continue;
        hits.sort((u, v) => u[0] - v[0]);
        if (evenOdd) {
          for (let i = 0; i + 1 < hits.length; i += 2) {
            const x0 = Math.ceil(hits[i][0] - 0.5), x1 = Math.ceil(hits[i + 1][0] - 0.5);
            if (x1 > x0) emitSpan(y, x0, x1);
          }
        } else {
          let w = 0, xStart = 0;
          for (let i = 0; i < hits.length; i++) {
            const prev = w;
            w += hits[i][1];
            if (prev === 0 && w !== 0) xStart = hits[i][0];
            else if (prev !== 0 && w === 0) {
              const x0 = Math.ceil(xStart - 0.5), x1 = Math.ceil(hits[i][0] - 0.5);
              if (x1 > x0) emitSpan(y, x0, x1);
            }
          }
        }
      }
      return true;
    }

    function fillPolygons(polys, col, rule = "nonzero") {
      const [r, g, b, a] = parseColor(col, s.globalAlpha);
      if (a <= 0) return;
      if (rasterizePolygons(polys, rule, (y, x0, x1) => blendSpan(y, x0, x1, r, g, b, a))) elements++;
    }

    function fillDisk(cx0, cy0, radius, r, g, b, a) {
      if (!Number.isFinite(cx0) || !Number.isFinite(cy0) || !Number.isFinite(radius) || radius <= 0) return;
      if (cx0 + radius < s.clip[0] || cx0 - radius >= s.clip[2] || cy0 + radius < s.clip[1] || cy0 - radius >= s.clip[3]) return;
      const y0 = Math.max(s.clip[1], Math.floor(cy0 - radius));
      const y1 = Math.min(s.clip[3] - 1, Math.ceil(cy0 + radius));
      const r2 = radius * radius;
      for (let y = y0; y <= y1; y++) {
        const dy = (y + 0.5) - cy0, rem = r2 - dy * dy;
        if (rem <= 0) continue;
        const dx = Math.sqrt(rem);
        const x0 = Math.ceil(cx0 - dx - 0.5), x1 = Math.ceil(cx0 + dx - 0.5);
        if (x1 > x0) blendSpan(y, x0, x1, r, g, b, a);
      }
    }

    function strokeThinSegment(p0, p1, r, g, b, a) {
      const clipped = clipSegmentToBox(p0, p1, s.clip[0] - 1, s.clip[1] - 1, s.clip[2] + 1, s.clip[3] + 1);
      if (!clipped) return;
      const x0 = clipped.p0[0], y0 = clipped.p0[1], x1 = clipped.p1[0], y1 = clipped.p1[1];
      const dx = x1 - x0, dy = y1 - y0;
      const steps = Math.max(1, Math.min(W + H + 4, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)))));
      const ix = dx / steps, iy = dy / steps;
      for (let i = 0; i <= steps; i++) {
        const px = Math.round(x0 + ix * i), py = Math.round(y0 + iy * i);
        blendSpan(py, px, px + 1, r, g, b, a);
      }
    }

    function strokeSegment(p0, p1, halfW, cap, r, g, b, a) {
      if (!finitePt(p0) || !finitePt(p1) || !Number.isFinite(halfW)) return;
      if (s.clip[0] >= s.clip[2] || s.clip[1] >= s.clip[3]) return;
      const pad = Math.min(Math.max(W, H), halfW + 2);
      const clipped = clipSegmentToBox(p0, p1, s.clip[0] - pad, s.clip[1] - pad, s.clip[2] + pad, s.clip[3] + pad);
      if (!clipped) return;
      const q0 = clipped.p0, q1 = clipped.p1;
      const dx = q1[0] - q0[0], dy = q1[1] - q0[1], len = Math.hypot(dx, dy);
      if (len < 1e-4) {
        if (cap === "round" || cap === "square") fillDisk(q0[0], q0[1], Math.max(0.6, halfW), r, g, b, a);
        return;
      }
      if (halfW <= 0.75) {
        strokeThinSegment(q0, q1, r, g, b, a);
        return;
      }
      const ux = dx / len, uy = dy / len, nx = -uy * halfW, ny = ux * halfW;
      const ext0 = cap === "square" && clipped.t0 === 0 ? halfW : 0;
      const ext1 = cap === "square" && clipped.t1 === 1 ? halfW : 0;
      const ax = q0[0] - ux * ext0, ay = q0[1] - uy * ext0;
      const bx = q1[0] + ux * ext1, by = q1[1] + uy * ext1;
      const pts = [[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]];
      const edges = [];
      let minY = H, maxY = 0;
      for (let i = 0; i < 4; i++) {
        const e0 = pts[i], e1 = pts[(i + 1) & 3];
        if (!finitePt(e0) || !finitePt(e1) || e0[1] === e1[1]) continue;
        const dir = e1[1] > e0[1] ? 1 : -1;
        const y0 = dir > 0 ? e0[1] : e1[1], y1 = dir > 0 ? e1[1] : e0[1];
        const x0 = dir > 0 ? e0[0] : e1[0], x1 = dir > 0 ? e1[0] : e0[0];
        const edx = (x1 - x0) / (y1 - y0);
        if (!Number.isFinite(edx) || y1 <= s.clip[1] || y0 >= s.clip[3]) continue;
        if (y0 < minY) minY = y0;
        if (y1 > maxY) maxY = y1;
        edges.push({y0, y1, x0, dx: edx});
      }
      if (edges.length) {
        const yStart = Math.max(s.clip[1], Math.floor(minY));
        const yEnd = Math.min(s.clip[3] - 1, Math.ceil(maxY));
        for (let y = yStart; y <= yEnd; y++) {
          const sy = y + 0.5;
          let lo = Infinity, hi = -Infinity;
          for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            if (sy >= e.y0 && sy < e.y1) {
              const x = e.x0 + (sy - e.y0) * e.dx;
              if (x < lo) lo = x;
              if (x > hi) hi = x;
            }
          }
          if (hi > lo) {
            const x0 = Math.ceil(lo - 0.5), x1 = Math.ceil(hi - 0.5);
            if (x1 > x0) blendSpan(y, x0, x1, r, g, b, a);
          }
        }
      }
      if (cap === "round" && halfW >= 1) {
        if (clipped.t0 === 0) fillDisk(q0[0], q0[1], halfW, r, g, b, a);
        if (clipped.t1 === 1) fillDisk(q1[0], q1[1], halfW, r, g, b, a);
      }
    }

    function strokeSubpaths(polys, col) {
      const [r, g, b, a] = parseColor(col, s.globalAlpha);
      if (a <= 0 || !polys.length || s.clip[0] >= s.clip[2] || s.clip[1] >= s.clip[3]) return;
      const k = scaleOf();
      const halfW = Math.max(0.5, Math.min(Math.max(W, H), (s.lineWidth * k) / 2));
      const rawDash = s.dash.length ? (s.dash.length % 2 ? [...s.dash, ...s.dash] : s.dash) : null;
      const scaledDash = rawDash && rawDash.some(v => v > 0) ? rawDash.map(v => Math.max(0, v * k)) : null;
      const dashPeriod = scaledDash ? scaledDash.reduce((acc, v) => acc + v, 0) : 0;
      const dash = dashPeriod >= 1 ? scaledDash : null;
      const cap = s.lineCap || "butt";
      const pad = Math.min(Math.max(W, H), halfW + 2);
      for (const poly of polys) {
        const pts = poly.pts;
        if (!pts || pts.length < 2) continue;
        const count = poly.closed ? pts.length : pts.length - 1;
        let phase = dash ? ((s.lineDashOffset * k) % dashPeriod + dashPeriod) % dashPeriod : 0;
        for (let i = 0; i < count; i++) {
          const p0 = pts[i], p1 = pts[(i + 1) % pts.length];
          if (!finitePt(p0) || !finitePt(p1)) continue;
          if (!dash) {
            strokeSegment(p0, p1, halfW, cap, r, g, b, a);
            continue;
          }
          const fullLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
          if (!(fullLen > 1e-4) || !Number.isFinite(fullLen)) continue;
          const clipped = clipSegmentToBox(p0, p1, s.clip[0] - pad, s.clip[1] - pad, s.clip[2] + pad, s.clip[3] + pad);
          if (clipped) {
            const c0 = clipped.p0, c1 = clipped.p1;
            const dx = c1[0] - c0[0], dy = c1[1] - c0[1], cLen = Math.hypot(dx, dy);
            let localPhase = (phase + clipped.t0 * fullLen) % dashPeriod;
            let dashIdx = 0;
            while (dashIdx < dash.length - 1 && localPhase > dash[dashIdx]) {
              localPhase -= dash[dashIdx];
              dashIdx++;
            }
            let dashRem = dash[dashIdx] - localPhase;
            let drawOn = (dashIdx & 1) === 0;
            let pos = 0, guard = 0;
            const maxGuard = Math.max(8192, Math.ceil(cLen * 2) + dash.length);
            while (pos < cLen - 1e-4 && guard++ < maxGuard) {
              const step = Math.min(Math.max(0, dashRem), cLen - pos);
              if (drawOn) {
                if (step > 1e-4) {
                  const t0 = pos / cLen, t1 = (pos + step) / cLen;
                  strokeSegment([c0[0] + dx * t0, c0[1] + dy * t0], [c0[0] + dx * t1, c0[1] + dy * t1], halfW, cap, r, g, b, a);
                } else if (cap === "round" || cap === "square") {
                  const t0 = pos / cLen;
                  fillDisk(c0[0] + dx * t0, c0[1] + dy * t0, Math.max(0.6, halfW), r, g, b, a);
                }
              }
              pos += step;
              dashRem -= step;
              if (dashRem <= 1e-4) {
                let advanced = 0;
                do {
                  dashIdx = (dashIdx + 1) % dash.length;
                  dashRem = dash[dashIdx];
                  drawOn = (dashIdx & 1) === 0;
                  if (drawOn && dashRem <= 1e-4 && (cap === "round" || cap === "square")) {
                    const t0 = pos / cLen;
                    fillDisk(c0[0] + dx * t0, c0[1] + dy * t0, Math.max(0.6, halfW), r, g, b, a);
                  }
                } while (dashRem <= 1e-4 && ++advanced < dash.length);
              }
            }
          }
          phase = (phase + fullLen) % dashPeriod;
        }
      }
      elements++;
    }

    function move(x, y) {
      const p = T(x, y);
      cur = {pts: [p], closed: false};
      subpaths.push(cur);
      cx = x; cy = y;
    }
    function line(x, y) {
      if (!cur) return move(x, y);
      cur.pts.push(T(x, y));
      cx = x; cy = y;
    }
    function ellipse(x, y, rx, ry, rot, a0, a1, ccw) {
      const d = ccw ? a0 - a1 : a1 - a0, turn = d >= TAU ? TAU : (d % TAU + TAU) % TAU, sweep = ccw ? -turn : turn;
      const r = Math.max(rx, ry) * scaleOf(), steps = Math.max(8, Math.min(96, Math.ceil(Math.abs(sweep) * Math.sqrt(Math.max(r, 1)) * 1.4)));
      const c = Math.cos(rot), sn = Math.sin(rot);
      for (let i = 0; i <= steps; i++) {
        const t = a0 + sweep * i / steps, ex = rx * Math.cos(t), ey = ry * Math.sin(t);
        const px = x + ex * c - ey * sn, py = y + ex * sn + ey * c;
        if (i === 0) (cur ? line : move)(px, py); else line(px, py);
      }
    }

    const ops = {
      moveTo: move,
      lineTo: line,
      closePath() { if (cur) cur.closed = true; },
      rect(x, y, w, h) {
        move(x, y); line(x + w, y); line(x + w, y + h); line(x, y + h);
        cur.closed = true; cur = null;
      },
      roundRect(x, y, w, h, radii = 0) {
        const rx0 = w < 0 ? x + w : x, ry0 = h < 0 ? y + h : y, aw = Math.abs(w), ah = Math.abs(h);
        const r = Math.max(0, Math.min(Array.isArray(radii) ? Number(radii[0]) || 0 : typeof radii === "number" ? radii : radii?.x || 0, aw / 2, ah / 2));
        if (!r) return ops.rect(rx0, ry0, aw, ah);
        cur = null;
        ellipse(rx0 + aw - r, ry0 + r, r, r, 0, -Math.PI / 2, 0, false);
        ellipse(rx0 + aw - r, ry0 + ah - r, r, r, 0, 0, Math.PI / 2, false);
        ellipse(rx0 + r, ry0 + ah - r, r, r, 0, Math.PI / 2, Math.PI, false);
        ellipse(rx0 + r, ry0 + r, r, r, 0, Math.PI, Math.PI * 1.5, false);
        if (cur) cur.closed = true;
        cur = null;
      },
      arc(x, y, r, a0, a1, ccw) { ellipse(x, y, r, r, 0, a0, a1, ccw); },
      ellipse,
      arcTo(x1, y1, x2, y2, radius) {
        if (!cur) move(x1, y1);
        const r = Number(radius);
        if (!(r > 0) || !Number.isFinite(x2) || !Number.isFinite(y2)) { line(x1, y1); return; }
        const v1x = cx - x1, v1y = cy - y1, v2x = x2 - x1, v2y = y2 - y1;
        const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
        if (l1 < 1e-6 || l2 < 1e-6) { line(x1, y1); return; }
        const u1x = v1x / l1, u1y = v1y / l1, u2x = v2x / l2, u2y = v2y / l2;
        const cross = u1x * u2y - u1y * u2x;
        if (Math.abs(cross) < 1e-6) { line(x1, y1); return; }
        const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
        const half = Math.acos(dot) / 2;
        const dist = r / Math.tan(half);
        const t1x = x1 + u1x * dist, t1y = y1 + u1y * dist;
        const t2x = x1 + u2x * dist, t2y = y1 + u2y * dist;
        const sign = cross > 0 ? 1 : -1;
        const ccx = t1x - u1y * r * sign, ccy = t1y + u1x * r * sign;
        line(t1x, t1y);
        ellipse(ccx, ccy, r, r, 0, Math.atan2(t1y - ccy, t1x - ccx), Math.atan2(t2y - ccy, t2x - ccx), sign > 0);
      },
      bezierCurveTo(ax, ay, bx, by, x, y) {
        if (!cur) move(cx, cy);
        const x0 = cx, y0 = cy, steps = 14;
        for (let i = 1; i <= steps; i++) {
          const t = i / steps, mt = 1 - t;
          const m2 = mt * mt, t2 = t * t;
          line(m2 * mt * x0 + 3 * m2 * t * ax + 3 * mt * t2 * bx + t2 * t * x,
               m2 * mt * y0 + 3 * m2 * t * ay + 3 * mt * t2 * by + t2 * t * y);
        }
      }
    };

    function replay(p) {
      const saved = [subpaths, cur, cx, cy];
      subpaths = []; cur = null;
      for (const [name, args] of p.ops || globalThis.WafflePathRecord?.ops(p) || []) ops[name](...args); // path-record.js may own Path2D
      const out = subpaths;
      [subpaths, cur, cx, cy] = saved;
      return out;
    }

    // Match drawText horizontal pitch (0.68 * size) with measureText so overlines,
    // underlines, word wrap, and pill boxes align with drawn text.
    const PITCH_RATIO = 0.68;
    const fontSize = () => Number(/([\d.]+)px/.exec(s.font)?.[1]) || 10;
    function drawText(text, x, y, kind, maxWidth) {
      const str = String(text ?? "");
      if (!str) return;
      const SF = globalThis.WaffleStrokeFont;
      if (!SF?.glyphs) return;
      const chars = [...str];
      const size = fontSize(), scaleY = size / (SF.CAP || 6);
      const baseAdv = size * PITCH_RATIO;
      const naturalW = chars.length * baseAdv;
      const squeeze = (typeof maxWidth === "number" && Number.isFinite(maxWidth) && maxWidth > 0 && naturalW > maxWidth)
        ? maxWidth / naturalW : 1;
      const adv = baseAdv * squeeze;
      const scaleX = (adv / (SF.ADVANCE || 6));
      const totalW = chars.length * adv;
      let ox = x;
      if (s.textAlign === "center") ox -= totalW / 2;
      else if (s.textAlign === "right" || s.textAlign === "end") ox -= totalW;
      let oy = y;
      if (s.textBaseline === "top" || s.textBaseline === "hanging") oy += size;
      else if (s.textBaseline === "middle") oy += size * 0.45;
      else if (s.textBaseline === "bottom") oy -= size * 0.15;
      const col = kind === "stroke" ? s.strokeStyle : s.fillStyle;
      const [r, g, b, a] = parseColor(col, s.globalAlpha);
      if (a <= 0) return;
      const k = scaleOf();
      const halfW = kind === "stroke"
        ? Math.max(0.5, Math.min(4, (s.lineWidth * k) / 2))
        : Math.max(0.5, Math.min(2.5, size * k * 0.065));
      const pcbGlyph = globalThis.WafflePCBText?.glyph;
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const gl = SF.glyphs.get(ch) || pcbGlyph?.(ch) || SF.glyphs.get(ch.toUpperCase());
        if (gl) {
          for (const poly of gl) {
            for (let j = 1; j < poly.length; j++) {
              const p0 = T(ox + i * adv + poly[j - 1][0] * scaleX, oy - poly[j - 1][1] * scaleY);
              const p1 = T(ox + i * adv + poly[j][0] * scaleX, oy - poly[j][1] * scaleY);
              strokeSegment(p0, p1, halfW, "round", r, g, b, a);
            }
          }
        }
      }
      elements++;
    }

    function isAxisAlignedRect(polys) {
      if (polys.length !== 1) return false;
      const raw = polys[0].pts;
      if (!raw || (raw.length !== 4 && raw.length !== 5)) return false;
      const n = raw.length === 5 && Math.abs(raw[0][0] - raw[4][0]) < 1e-4 && Math.abs(raw[0][1] - raw[4][1]) < 1e-4 ? 4 : raw.length;
      if (n !== 4) return false;
      for (let i = 0; i < 4; i++) {
        const a = raw[i], b = raw[(i + 1) & 3];
        if (!finitePt(a) || !finitePt(b)) return false;
        const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]);
        if (dx > 1e-4 && dy > 1e-4) return false;
        if (dx <= 1e-4 && dy <= 1e-4) return false;
      }
      const xs = new Set([0, 1, 2, 3].map(i => Math.round(raw[i][0] * 100)));
      const ys = new Set([0, 1, 2, 3].map(i => Math.round(raw[i][1] * 100)));
      return xs.size === 2 && ys.size === 2;
    }

    const ctx = {
      get canvas() { return canvas; },
      save() { stack.push({...s, m: s.m.slice(), dash: s.dash.slice(), clip: s.clip.slice()}); },
      restore() { if (stack.length) s = stack.pop(); },
      setTransform(a, b, c, d, e, f) { s.m = typeof a === "object" ? [a.a, a.b, a.c, a.d, a.e, a.f] : [a, b, c, d, e, f]; },
      resetTransform() { s.m = [1, 0, 0, 1, 0, 0]; },
      getTransform() { const [a, b, c, d, e, f] = s.m; return {a, b, c, d, e, f}; },
      transform(a, b, c, d, e, f) {
        const m = s.m;
        s.m = [m[0] * a + m[2] * b, m[1] * a + m[3] * b, m[0] * c + m[2] * d, m[1] * c + m[3] * d, m[0] * e + m[2] * f + m[4], m[1] * e + m[3] * f + m[5]];
      },
      translate(x, y) { ctx.transform(1, 0, 0, 1, x, y); },
      scale(x, y) { ctx.transform(x, 0, 0, y, 0, 0); },
      rotate(a) { const c = Math.cos(a), sn = Math.sin(a); ctx.transform(c, sn, -sn, c, 0, 0); },
      beginPath() { subpaths = []; cur = null; },
      ...ops,
      fill(a, b) {
        if (a instanceof RecordedPath || a instanceof globalThis.Path2D) fillPolygons(replay(a), s.fillStyle, b || "nonzero");
        else fillPolygons(subpaths, s.fillStyle, typeof a === "string" ? a : "nonzero");
      },
      stroke(p) {
        strokeSubpaths(p && (p instanceof RecordedPath || p instanceof globalThis.Path2D) ? replay(p) : subpaths, s.strokeStyle);
      },
      clip(a, b) {
        const isPath = a && typeof a === "object";
        const polys = isPath ? replay(a) : subpaths;
        const rule = typeof a === "string" ? a : (typeof b === "string" ? b : "nonzero");
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const poly of polys) for (const pt of poly.pts || []) {
          if (!finitePt(pt)) continue;
          if (pt[0] < x0) x0 = pt[0];
          if (pt[1] < y0) y0 = pt[1];
          if (pt[0] > x1) x1 = pt[0];
          if (pt[1] > y1) y1 = pt[1];
        }
        const nx0 = Math.max(s.clip[0], Math.floor(x0));
        const ny0 = Math.max(s.clip[1], Math.floor(y0));
        const nx1 = Math.min(s.clip[2], Math.ceil(x1));
        const ny1 = Math.min(s.clip[3], Math.ceil(y1));
        if (!(nx1 > nx0 && ny1 > ny0)) {
          s.clip = [0, 0, 0, 0];
          s.clipMask = null;
          return;
        }
        if (!isAxisAlignedRect(polys)) {
          const nextMask = new Uint8Array(W * H);
          const prevMask = s.clipMask;
          rasterizePolygons(polys, rule, (y, sx0, sx1) => {
            const lx = Math.max(nx0, sx0), rx = Math.min(nx1, sx1), off = y * W;
            for (let x = lx; x < rx; x++) {
              const px = off + x;
              if (!prevMask || prevMask[px]) nextMask[px] = 1;
            }
          });
          s.clipMask = nextMask;
        }
        s.clip = [nx0, ny0, nx1, ny1];
      },
      fillRect(x, y, w, h) {
        const p0 = T(x, y), p1 = T(x + w, y), p2 = T(x + w, y + h), p3 = T(x, y + h);
        fillPolygons([{pts: [p0, p1, p2, p3], closed: true}], s.fillStyle, "nonzero");
      },
      strokeRect(x, y, w, h) {
        const p0 = T(x, y), p1 = T(x + w, y), p2 = T(x + w, y + h), p3 = T(x, y + h);
        strokeSubpaths([{pts: [p0, p1, p2, p3], closed: true}], s.strokeStyle);
      },
      clearRect(x, y, w, h) {
        const pts = [T(x, y), T(x + w, y), T(x + w, y + h), T(x, y + h)];
        if (!pts.every(finitePt)) return;
        const x0 = Math.max(s.clip[0], Math.floor(Math.min(pts[0][0], pts[1][0], pts[2][0], pts[3][0])));
        const x1 = Math.min(s.clip[2], Math.ceil(Math.max(pts[0][0], pts[1][0], pts[2][0], pts[3][0])));
        const y0 = Math.max(s.clip[1], Math.floor(Math.min(pts[0][1], pts[1][1], pts[2][1], pts[3][1])));
        const y1 = Math.min(s.clip[3], Math.ceil(Math.max(pts[0][1], pts[1][1], pts[2][1], pts[3][1])));
        for (let yy = y0; yy < y1; yy++) {
          const rowOff = yy * W;
          for (let xx = x0; xx < x1; xx++) {
            const px = rowOff + xx;
            if (s.clipMask && !s.clipMask[px]) continue;
            const i = px << 2;
            buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 0; buf[i + 3] = 0;
          }
        }
      },
      fillText(t, x, y, maxWidth) { drawText(t, x, y, "fill", maxWidth); },
      strokeText(t, x, y, maxWidth) { drawText(t, x, y, "stroke", maxWidth); },
      measureText(t) {
        const size = fontSize(), w = String(t).length * size * PITCH_RATIO;
        return {width: w, actualBoundingBoxAscent: size * 0.72, actualBoundingBoxDescent: size * 0.2, actualBoundingBoxLeft: 0, actualBoundingBoxRight: w};
      },
      setLineDash(d) {
        if (!Array.isArray(d)) return;
        if (!d.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) return;
        s.dash = d.slice();
      },
      getLineDash() { return s.dash.slice(); }
    };

    for (const k of ["fillStyle", "strokeStyle", "lineWidth", "lineCap", "lineJoin", "globalAlpha", "lineDashOffset", "font", "textAlign", "textBaseline"])
      Object.defineProperty(ctx, k, {get: () => s[k], set: v => { if (k === "fillStyle" || k === "strokeStyle") s[k] = typeof v === "string" ? v : "#808080"; else s[k] = v; }});

    const canvas = {width: W, height: H, style: {}, getContext: () => ctx, getBoundingClientRect: () => ({left: 0, top: 0, width: W, height: H, right: W, bottom: H, x: 0, y: 0})};
    return {
      canvas, ctx, width: W, height: H,
      get elements() { return elements; },
      rgba() { return buf; },
      rgbaBase64() { return globalThis.WaffleBase64.encode(buf); },
      pngBase64() { return globalThis.WaffleBase64.encode(png(W, H, buf)); }
    };
  }

  // The pixels as a PNG file: one zlib stream of rows without a filter.
  function png(width, height, rgba) {
    const Z = globalThis.WaffleZip, row = width * 4, raw = new Uint8Array((row + 1) * height);
    for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
    let a = 1, b = 0;
    for (let i = 0; i < raw.length;) { for (const end = Math.min(i + 3800, raw.length); i < end; i++) { a += raw[i]; b += a; } a %= 65521; b %= 65521; }
    const deflate = new globalThis.WaffleZipDeflate({level: 6}), head = deflate.append(raw), tail = deflate.flush();
    const word = n => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255], parts = [[137, 80, 78, 71, 13, 10, 26, 10]];
    const chunk = (type, ...data) => {
      const body = Uint8Array.from([...type].map(c => c.charCodeAt(0))), length = data.reduce((n, d) => n + d.length, 0);
      parts.push(word(length), body, ...data, word(data.reduce((crc, d) => Z.crc32(d, crc), Z.crc32(body))));
    };
    chunk("IHDR", [...word(width), ...word(height), 8, 6, 0, 0, 0]);
    chunk("IDAT", [0x78, 0x9c], head || [], tail, word((b << 16 | a) >>> 0));
    chunk("IEND");
    const file = new Uint8Array(parts.reduce((n, d) => n + d.length, 0));
    let at = 0;
    for (const part of parts) { file.set(part, at); at += part.length; }
    return file;
  }

  return Object.freeze({create, parseColor, clipSegmentToBox, Path2D: RecordedPath});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleRasterCanvas;
