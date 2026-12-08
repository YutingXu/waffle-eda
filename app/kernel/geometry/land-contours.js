"use strict";

if (!globalThis.WaffleResolvedLand && typeof require === "function") require("../../packages/pcb-editing/pcb-appearance.js");

// Exact physical aperture and process offsets, loaded for measurement and output.
globalThis.WaffleLandContours=(()=>{
  const line=(a,b)=>({kind:"line",a,b});
  const arc=(center,radius,start,sweep)=>({kind:"arc",center,radius,start,sweep});
  function aperture(g){
    if(!g || !(g.w>0&&g.h>0))return [];
    const x=g.w/2,y=g.h/2,r=g.r;
    let outer;
    if(g.shape==="circle")outer=[arc([0,0],x,90,-360)];
    else if(g.shape==="ellipse")outer=[WaffleResolvedLand.ellipse(g)];
    else if(r>0){
      const a=x-r,b=y-r,corners=[[a,-b], [a,b], [-a,b], [-a,-b]];
      outer=[];
      for(let i=0;i<4;i++){
        const center=corners[i],start=90-90*i,next=corners[(i+1)%4];
        outer.push(arc(center,r,start,-90));
        if(center[0]!==next[0]||center[1]!==next[1]){
          const d=i<2?r:-r, delta=i%2?[0,d]:[d,0];
          outer.push(line([center[0]+delta[0],center[1]+delta[1]],[next[0]+delta[0],next[1]+delta[1]]));
        }
      }
    }else{
      const poly=WafflePCBAppearance.padPolygon(g);
      outer=poly.map((pt,i)=>line(pt,poly[(i+1)%poly.length]));
    }
    return [{outer,holes:[]}];
  }
  function outline(g,tolerance=.002){
    const area=aperture(g);
    if(!area.length)return [];
    const edges=area[0].outer;
    if(edges.every(edge=>edge.kind==="line"))return edges.map(edge=>edge.a);
    const curves=globalThis.WaffleGeometryCurves;
    return curves.flatten(edges,tolerance).slice(0,-1);
  }
  // Outward (e > 0) or inward offset of a simple polygon with mitred corners; null when a
  // shrink inverts it. Used for mask and paste expansion of custom polygon pads.
  function offsetPoly(pts, e) {
    const n = pts.length;
    if (n < 3) return null;
    const area = q => { let s = 0; for (let i = 0; i < n; i++) { const a = q[i], b = q[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; } return s; };
    const a0 = area(pts), sign = a0 > 0 ? 1 : -1, normals = [];
    for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; normals.push([sign * dy / l, -sign * dx / l]); }
    const out = pts.map((p, i) => { const n1 = normals[(i + n - 1) % n], n2 = normals[i], k = Math.max(.2, 1 + n1[0] * n2[0] + n1[1] * n2[1]); return [p[0] + (n1[0] + n2[0]) * e / k, p[1] + (n1[1] + n2[1]) * e / k]; });
    const a1 = area(out);
    return Math.sign(a1) === Math.sign(a0) && Math.abs(a1) > 1e-9 ? out : null;
  }
  function expandPad(g, e) {
    if (!e) return g.w > 0 && g.h > 0 ? g : null;
    const w = g.w + 2 * e, h = g.h + 2 * e, min = Math.min(w, h);
    if (!(min > 1e-6)) return null;
    if (g.shape === "custom") {
      const poly = offsetPoly(g.poly, e);
      return poly ? {...g, poly, w, h, min} : null;
    }
    const clamp = v => Math.max(0, Math.min(min / 2, v));
    const shape = g.shape === "circle" || g.shape === "obround" ? WaffleResolvedLand.shape("round",w,h) : g.shape;
    const r = shape === "circle" || shape === "obround" ? min/2 : shape === "roundrect" ? clamp(g.r + e) : 0;
    return {...g, shape, w, h, min, r, t: shape === "octagon" ? clamp(g.t + e * (2 - Math.SQRT2)) : 0};
  }
  // Contact records keep the copper layer, placed contour, and a conservative search radius.
  function placedCopper(p, part, copper) {
    const L = WaffleResolvedLand, PCB = WafflePCBAppearance, layer = PCB.padLayer(part, p);
    const via = p.kind === "via", all = layer === "Multi";
    if (!all && PCB.index(layer) < 0) return [];
    if (via && !PCB.copperSpan(p)) return [];
    // An unplated hole's land is copper of its pad's net too (connectivity.js, the DRC), so tracks reach
    // it and silk meets it like any land; none where the drill takes the whole land.
    const unplated = !via && p.drill > 0 && p.plated === false;
    const keys = via ? (all && (p.fromLayer != null || p.toLayer != null || p.backdrill || p.stackMode && p.stackMode !== "simple")
      ? copper() : [layer]) : PCB.padPlanes(p, layer, copper), out = [];
    for (const key of keys) {
      const land = L.geometry(p, key === "Multi" ? undefined : key, all ? keys : undefined);
      if (land && !land.holeOnly && !(unplated && p.drill >= Math.min(land.w, land.h) - 1e-9)) out.push({...L.place(land, part), land, layer: key ?? layer, radius: L.radius(land)});
    }
    return out;
  }
  function ellipseSegment({land,at,angle,mirror}, a, b) {
    const A = Waffle, L = WaffleResolvedLand, G = WaffleGeometry;
    const rx = land.w / 2, ry = land.h / 2;
    const local = ([x,y]) => {
      const [u,v] = A.rotate([x-at[0], y-at[1]], -angle);
      return [mirror ? -u : u, v];
    };
    const first = local(a), last = local(b);
    /** @type {(point: Point) => [number, number]} */
    const scaled = ([x,y]) => [x/rx,y/ry];
    // In unit-circle coordinates this point decides intersection with the finite segment.
    const closest = G.projectPointOnSegment([0,0], scaled(first), scaled(last));
    const frame = {x:at[0], y:at[1], angle, mirror};
    if (Math.hypot(...closest) <= 1) return {d:0, at:A.world([closest[0]*rx,closest[1]*ry],frame)};
    const dx = last[0]-first[0], dy = last[1]-first[1], length = Math.hypot(dx,dy);
    if (length) {
      const nx = -dy/length, ny = dx/length, side = nx*first[0]+ny*first[1];
      const support = Math.hypot(nx*rx,ny*ry);
      // An exterior stationary pair is the ellipse's support point and its projection on the line.
      if (Math.abs(side) > support) {
        const k = Math.sign(side)/support, x = k*nx*rx*rx, y = k*ny*ry*ry;
        const t = ((x-first[0])*dx+(y-first[1])*dy)/(length*length);
        if (t >= 0 && t <= 1) return {d:Math.abs(side)-support, at:[a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])]};
      }
    }
    const da = L.distance(land,a,at,angle,mirror), db = L.distance(land,b,at,angle,mirror);
    return da <= db ? {d:da,at:a} : {d:db,at:b};
  }
  // Distance to filled copper and a witness on the queried segment.
  function segmentDistance(placed, a, b) {
    const {land,at,angle,mirror} = placed, G = WaffleGeometry;
    if (land.shape === "ellipse") return ellipseSegment(placed,a,b);
    const {core,r} = WaffleResolvedLand.core(land,at,angle,mirror);
    if (core.length <= 2) {
      const c = G.closestSegments(a,b,core[0],core.at(-1));
      return {d:Math.max(0,c.d-r),at:c.pa};
    }
    if (G.inRing(a,core)) return {d:0,at:a};
    if (G.inRing(b,core)) return {d:0,at:b};
    let best = {d:Infinity,at:null};
    for (let i=0, j=core.length-1; i<core.length; j=i++) {
      const {d,pa} = G.closestSegments(a,b,core[j],core[i]);
      if (d <= r) return {d:0,at:pa};
      if (d-r < best.d) best = {d:d-r,at:pa};
    }
    return best;
  }
  function strokeContact(placed, a, b, radius) {
    const {d,at} = segmentDistance(placed,a,b);
    if (d <= radius) return at;
    // Bound the roundoff from board-space subtraction and rotation at the input scale.
    let scale = Math.max(placed.land.w,placed.land.h,radius);
    for (const [x,y] of [placed.at,a,b]) scale = Math.max(scale,Math.abs(x),Math.abs(y));
    return d-radius <= 8*Number.EPSILON*scale ? at : null;
  }
  function copperLookup(doc, defs) {
    let keys;
    return () => keys ??= globalThis.WaffleStackup?.copperLayers?.(doc, defs) ||
      doc.stackup?.layers?.map(l => l.key).filter(k => WafflePCBAppearance.index(k) >= 0) || ["Top", "Bottom"];
  }
  const contactBox = ({at:[x,y],radius:r}) => [x-r,y-r,x+r,y+r];
  const FILLED_VIA_TYPES = Object.freeze(new Set(["V", "VI", "VII"]));
  const isFilledVia = v => FILLED_VIA_TYPES.has(v?.ipc4761);
  const padContains = (p, q, grow = 0) => WaffleResolvedLand.distance(p.land, q, p.at, p.angle, p.mirror) <= grow;
  const angleAt = (p, a, b) => {
    const ux = a[0] - p[0], uy = a[1] - p[1], vx = b[0] - p[0], vy = b[1] - p[1];
    const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
    if (!(lu > 1e-6 && lv > 1e-6)) return 180;
    return Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)))) * 180 / Math.PI;
  };
  const pointOnArc = (p, arc, sweep, eps, interiorOnly) => {
    if (Math.abs(Math.hypot(p[0] - arc.c[0], p[1] - arc.c[1]) - arc.r) > eps) return false;
    if (Math.abs(Math.abs(sweep) - 360) < 1e-4) return true;
    const a = Math.atan2(arc.c[1] - p[1], p[0] - arc.c[0]) * 180 / Math.PI;
    const prog = ((a - arc.start) * Math.sign(sweep) % 360 + 360) % 360;
    const tolAng = (eps / Math.max(arc.r, 1e-6)) * 180 / Math.PI, span = Math.abs(sweep);
    return interiorOnly ? (prog > tolAng && prog < span - tolAng) : (prog <= span + tolAng || prog >= 360 - tolAng);
  };
  const segCross = (a0, a1, b0, b1, eps) => {
    const dx1 = a1[0] - a0[0], dy1 = a1[1] - a0[1], dx2 = b1[0] - b0[0], dy2 = b1[1] - b0[1];
    const den = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(den) <= 1e-12) return null;
    const rx = b0[0] - a0[0], ry = b0[1] - a0[1];
    const t = (rx * dy2 - ry * dx2) / den, u = (rx * dy1 - ry * dx1) / den;
    if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
    const p = [a0[0] + t * dx1, a0[1] + t * dy1];
    if (Math.hypot(p[0] - a0[0], p[1] - a0[1]) <= eps || Math.hypot(p[0] - a1[0], p[1] - a1[1]) <= eps ||
        Math.hypot(p[0] - b0[0], p[1] - b0[1]) <= eps || Math.hypot(p[0] - b1[0], p[1] - b1[1]) <= eps) return null;
    return p;
  };
  const lineCircleCross = (a, b, arc, sweep, eps) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], A2 = dx * dx + dy * dy;
    if (!(A2 > 1e-12)) return null;
    const x0 = a[0] - arc.c[0], y0 = a[1] - arc.c[1];
    const B = x0 * dx + y0 * dy, C2 = x0 * x0 + y0 * y0 - arc.r * arc.r, disc = B * B - A2 * C2;
    if (!(disc > 0)) return null;
    const sd = Math.sqrt(disc), hits = [];
    for (const t of [(-B - sd) / A2, (-B + sd) / A2]) {
      if (t <= 0 || t >= 1) continue;
      const p = [a[0] + t * dx, a[1] + t * dy];
      if (Math.hypot(p[0] - a[0], p[1] - a[1]) <= eps || Math.hypot(p[0] - b[0], p[1] - b[1]) <= eps) continue;
      if (pointOnArc(p, arc, sweep, eps, true)) hits.push(p);
    }
    return hits.length ? hits : null;
  };
  const circleCircleCross = (arcA, sweepA, arcB, sweepB, eps) => {
    const dx = arcB.c[0] - arcA.c[0], dy = arcB.c[1] - arcA.c[1], d = Math.hypot(dx, dy);
    if (!(d > 1e-9 && d < arcA.r + arcB.r && d > Math.abs(arcA.r - arcB.r))) return null;
    const a = (arcA.r * arcA.r - arcB.r * arcB.r + d * d) / (2 * d), h2 = arcA.r * arcA.r - a * a;
    if (!(h2 > 0)) return null;
    const h = Math.sqrt(h2), xm = arcA.c[0] + a * dx / d, ym = arcA.c[1] + a * dy / d;
    const rx = -dy * (h / d), ry = dx * (h / d), hits = [];
    for (const p of [[xm + rx, ym + ry], [xm - rx, ym - ry]]) {
      if (pointOnArc(p, arcA, sweepA, eps, true) && pointOnArc(p, arcB, sweepB, eps, true)) hits.push(p);
    }
    return hits.length ? hits : null;
  };
  // Track self-corners, closed loops, same-net/layer junctions (T/X/multi-way/self), and curved pathArc tangents.
  function* acuteAnglesGen(tracks, opts = {}) {
    const A = globalThis.Waffle, G = globalThis.WaffleGeometry, PCB = WafflePCBAppearance;
    const itemOf = tr => tr?.item || tr;
    const valid = t => Array.isArray(t?.points) && t.points.length > 1 && PCB.index(t.layer || "Top") >= 0 && !PCB.isKeepout(itemOf(t));
    const list = (tracks || []).filter(valid), near = opts.near ? opts.near.filter(valid) : list;
    const limit = opts.limit ?? 90, limitOf = opts.limitOf || null, due = opts.due || null;
    const boxOverlaps = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
    const metaOf = new Map();
    let nextIdx = 0;
    const infoOf = tr => {
      let m = metaOf.get(tr);
      if (m) return m;
      const item = itemOf(tr), arc = !item.fill && A?.pathArc?.(item) || null;
      const layer = tr.layer || "Top", net = tr.net || "", raw = tr.points;
      if (arc) {
        const sweep = A.arcSweep(arc), proj = raw.length > 4 ? raw : A.arcProjection(arc, 4);
        const pad = arc.r * (1 - Math.cos(2 * Math.PI / 180)) + 1e-3;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of proj) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
        const binSegs = [];
        for (let k = 1; k < proj.length; k++) {
          const a = proj[k - 1], b = proj[k];
          binSegs.push([Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad, Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad]);
        }
        m = {idx: nextIdx++, tr, item, arc, sweep, layer, net, closed: false, pts: [raw[0], raw[raw.length - 1]], segs: null, binSegs, segCount: 1, box: [x0 - pad, y0 - pad, x1 + pad, y1 + pad]};
      } else {
        const closed = !!item.closed;
        const sameEnd = closed && raw.length > 2 && Math.hypot(raw[0][0] - raw[raw.length - 1][0], raw[0][1] - raw[raw.length - 1][1]) <= 1e-9;
        const pts = sameEnd ? raw.slice(0, -1) : raw, n = pts.length, isClosed = closed && n >= 3;
        const segCount = isClosed ? n : n - 1, segs = [];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
        for (let k = 1; k <= segCount; k++) {
          const a = pts[k - 1], b = pts[k % n];
          segs.push({k, a, b, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]});
        }
        m = {idx: nextIdx++, tr, item, arc: null, sweep: 0, layer, net, closed: isClosed, pts, segs, segCount, box: [x0, y0, x1, y1]};
      }
      metaOf.set(tr, m);
      return m;
    };
    const listInfos = list.map(infoOf), nearInfos = opts.near ? near.map(infoOf) : listInfos;
    const out = [];
    for (const m of listInfos) {
      if (due?.()) yield;
      if (m.arc) continue;
      const lim = limitOf ? limitOf(m.tr, null) : limit;
      if (!(lim > 1)) continue;
      const P = m.pts, n = P.length, from = m.closed ? 0 : 1, to = m.closed ? n : n - 1;
      for (let k = from; k < to; k++) {
        const ang = angleAt(P[k], P[(k - 1 + n) % n], P[(k + 1) % n]);
        if (!(ang + 1e-6 < lim) || ang < 1) continue;
        out.push({kind: "corner", track: m.tr, objects: [m.tr.id], index: k, at: P[k].slice(), net: m.net, layer: m.layer, angle: ang, limit: lim});
      }
    }
    const cell = 2;
    let bins = null;
    if (!opts.near) {
      bins = new Map();
      const put = (q, entry) => {
        const x0 = Math.floor(q[0] / cell), x1 = Math.floor(q[2] / cell);
        const y0 = Math.floor(q[1] / cell), y1 = Math.floor(q[3] / cell);
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const key = x + "," + y; let bucket = bins.get(key);
          if (!bucket) bins.set(key, bucket = []);
          bucket.push(entry);
        }
      };
      for (const m of listInfos) {
        if (due?.()) yield;
        if (m.arc) { const entry = {m, seg: null}; for (const q of m.binSegs) put(q, entry); }
        else for (const seg of m.segs) put(seg.box, {m, seg});
      }
    }
    const {boxes, dirty, boxOf, overlaps, inBox} = opts;
    const segsAt = (q, refM, fn) => {
      const layer = refM.layer, net = refM.net;
      if (bins) {
        const x0 = Math.floor(q[0] / cell), x1 = Math.floor(q[2] / cell);
        const y0 = Math.floor(q[1] / cell), y1 = Math.floor(q[3] / cell);
        const multi = x0 !== x1 || y0 !== y1, seen = multi ? new Set() : null;
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const bucket = bins.get(x + "," + y);
          if (!bucket) continue;
          for (const h of bucket) {
            if (h.m.layer !== layer || h.m.net !== net) continue;
            if (seen) { if (seen.has(h)) continue; seen.add(h); }
            fn(h.m, h.seg);
          }
        }
        return;
      }
      for (const o of nearInfos) {
        if (o.layer !== layer || o.net !== net) continue;
        const b = boxOf?.(o.tr);
        if (b && overlaps && !overlaps(b, q)) continue;
        if (o.arc) { if (boxOverlaps(o.box, q)) fn(o, null); }
        else for (const seg of o.segs) if (boxOverlaps(seg.box, q)) fn(o, seg);
      }
    };
    const done = new Set(), eps = 1e-3;
    const checkJunction = (p, layer, net, refM, otherM) => {
      const key = Math.round(p[0] * 1000) + "," + Math.round(p[1] * 1000) + "|" + layer + "|" + net;
      if (done.has(key)) return;
      done.add(key);
      if (boxes && !boxes.some(b => inBox(p, b)) && !dirty?.has(refM.tr.id) && !(otherM && dirty?.has(otherM.tr.id))) return;
      const arms = [], seenSeg = new Set();
      segsAt([p[0] - eps, p[1] - eps, p[0] + eps, p[1] + eps], refM, (m, seg) => {
        const tag = seg ? m.idx + ":" + seg.k : m.idx + ":arc";
        if (seenSeg.has(tag)) return;
        seenSeg.add(tag);
        if (m.arc) {
          const full = Math.abs(Math.abs(m.sweep) - 360) < 1e-4, dir = m.arc.ccw ? -1 : 1;
          const tang = (q, d) => Math.atan2(q[1] - m.arc.c[1], q[0] - m.arc.c[0]) + d * Math.PI / 2;
          const sPt = m.pts[0], ePt = m.pts[1];
          const atStart = Math.hypot(p[0] - sPt[0], p[1] - sPt[1]) <= eps, atEnd = Math.hypot(p[0] - ePt[0], p[1] - ePt[1]) <= eps;
          if (full) {
            if (pointOnArc(p, m.arc, m.sweep, eps, false)) arms.push({d: tang(p, 1), m, seg: 0}, {d: tang(p, -1), m, seg: 0});
          } else if (atStart || atEnd) {
            if (atStart) arms.push({d: tang(sPt, dir), m, seg: 0});
            if (atEnd) arms.push({d: tang(ePt, -dir), m, seg: 0});
          } else if (pointOnArc(p, m.arc, m.sweep, eps, true)) {
            arms.push({d: tang(p, 1), m, seg: 0}, {d: tang(p, -1), m, seg: 0});
          }
          return;
        }
        const {a, b, k} = seg;
        if (G.pointSegmentDistance(p, a, b) > eps) return;
        if (Math.hypot(a[0] - p[0], a[1] - p[1]) > eps) arms.push({d: Math.atan2(a[1] - p[1], a[0] - p[0]), m, seg: k});
        if (Math.hypot(b[0] - p[0], b[1] - p[1]) > eps) arms.push({d: Math.atan2(b[1] - p[1], b[0] - p[0]), m, seg: k});
      });
      if (arms.length < 2) return;
      arms.sort((a, b) => a.d - b.d);
      const byPair = new Map();
      for (let i = 0; i < arms.length; i++) {
        const a = arms[i], b = arms[(i + 1) % arms.length];
        let gap = (b.d - a.d) * 180 / Math.PI;
        if (i === arms.length - 1) gap += 360;
        if (a.m === b.m) {
          if (a.m.arc || a.seg === b.seg) continue;
          const diff = Math.abs(a.seg - b.seg), n = a.m.segCount;
          if (diff === 1 || (a.m.closed && diff === n - 1)) {
            const shared = a.m.pts[diff === 1 ? Math.min(a.seg, b.seg) : 0];
            if (Math.hypot(p[0] - shared[0], p[1] - shared[1]) <= eps) continue;
          }
        }
        const lim = limitOf ? limitOf(a.m.tr, b.m.tr) : limit;
        if (!(lim > 1) || gap < 1 || !(gap + 1e-6 < lim)) continue;
        const pk = a.m === b.m
          ? a.m.idx + ":" + Math.min(a.seg, b.seg) + "," + Math.max(a.seg, b.seg)
          : (a.m.idx < b.m.idx ? a.m.idx + "," + b.m.idx : b.m.idx + "," + a.m.idx);
        const prev = byPair.get(pk);
        if (!prev || gap < prev.angle) byPair.set(pk, {tracks: [a.m.tr, b.m.tr], angle: gap, limit: lim});
      }
      for (const h of byPair.values()) {
        const objIds = [...new Set([h.tracks[0].id, h.tracks[1].id])].sort();
        out.push({kind: "junction", tracks: h.tracks, objects: objIds, at: p.slice(), net, layer, angle: h.angle, limit: h.limit});
      }
    };
    for (const m of listInfos) {
      if (due?.()) yield;
      for (const p of m.pts) checkJunction(p, m.layer, m.net, m, null);
    }
    const testCross = (m, s1, o, s2) => {
      if (s1 && s2) {
        if (m === o && (Math.abs(s1.k - s2.k) <= 1 || (m.closed && Math.abs(s1.k - s2.k) === m.segCount - 1))) return;
        if (!boxOverlaps(s1.box, s2.box)) return;
        const p = segCross(s1.a, s1.b, s2.a, s2.b, eps);
        if (p) checkJunction(p, m.layer, m.net, m, o);
      } else if ((m.arc && s2) || (s1 && o.arc)) {
        const arcM = m.arc ? m : o, seg = s1 || s2;
        if (!boxOverlaps(arcM.box, seg.box)) return;
        const hits = lineCircleCross(seg.a, seg.b, arcM.arc, arcM.sweep, eps);
        if (hits) for (const p of hits) checkJunction(p, m.layer, m.net, m, o);
      } else if (m.arc && o.arc && m !== o) {
        if (!boxOverlaps(m.box, o.box)) return;
        const hits = circleCircleCross(m.arc, m.sweep, o.arc, o.sweep, eps);
        if (hits) for (const p of hits) checkJunction(p, m.layer, m.net, m, o);
      }
    };
    for (const m of listInfos) {
      if (due?.()) yield;
      if (m.arc) segsAt(m.box, m, (o, s2) => testCross(m, null, o, s2));
      else for (const s1 of m.segs) segsAt(s1.box, m, (o, s2) => testCross(m, s1, o, s2));
    }
    return out;
  }
  const acuteAngles = (tracks, opts = {}) => acuteAnglesGen(tracks, opts).next().value;
  function viasUnderSmd(vias, queryPads, opts = {}, onHit) {
    const PCB = WafflePCBAppearance, hits = onHit ? null : [];
    const inBounds = opts.inBounds || null, skipVia = opts.skipVia || null;
    const requirePart = !!opts.requirePart, contains = opts.contains || padContains;
    for (const v of vias || []) {
      if (v.kind !== "via" || !Number.isFinite(v.x) || !Number.isFinite(v.y)) continue;
      const at = [v.x, v.y];
      if (inBounds && !inBounds(at)) continue;
      const filled = isFilledVia(v);
      if (skipVia?.(v, filled)) continue;
      const span = PCB.copperSpan(v) || [0, 127];
      let stop = false;
      queryPads(v, p => {
        const drill = p.drill ?? p.land?.drill ?? p.pad?.drill ?? 0;
        if (stop || drill > 0 || (requirePart && !p.part)) return;
        const pIdx = p.span ? (p.span[0] === p.span[1] ? p.span[0] : -1) : PCB.index(p.layer);
        if (pIdx < 0 || pIdx < span[0] || pIdx > span[1]) return;
        if (!contains(p, at)) return;
        const entry = {via: v, pad: p, filled};
        if (onHit) { if (onHit(entry) === false) stop = true; }
        else hits.push(entry);
      });
    }
    return hits;
  }
  return Object.freeze({aperture,outline,film:WaffleResolvedLand.film,expand:expandPad,placedCopper,contactBox,copperLookup,segmentDistance,strokeContact,FILLED_VIA_TYPES,isFilledVia,padContains,angleAt,acuteAnglesGen,acuteAngles,viasUnderSmd});
})();
