"use strict";
// AtriumSchClusters: pure section clustering for infinite schematic sheets.
// Respects explicit organizational frames first, then groups remaining unframed
// items by physical wire/pin contact (never across global power/ground nets) and
// 18 mm spatial proximity, excluding long inter-block trunk wires and oversized
// graphics. Auto-names sections by heading > sheet symbol > signal > designator.
globalThis.AtriumSchClusters = (() => {
  const A = () => globalThis.Atrium;
  const SCH = () => globalThis.AtriumSchAppearance;
  const OBJ = () => globalThis.AtriumSchObjects;

  const SPATIAL_MARGIN = 18;
  const TRUNK_LIMIT = 120;
  const GRAPHIC_LIMIT_RATIO = 0.6;
  const HEADING_GAP = 25;
  const CONTACT_TOL = 0.00011;

  const POWER_NET_RE = /^(?:[A-Z]?GND|EARTH|VSS|VCC|VDD[A-Z0-9_]*|[+-]\d+(?:[._V]\d+)?V?|\d+(?:[._]\d+)?V\d*|V(?:CC|DD|SS)[_-]?[0-9A-Z]*)$/i;
  const PREFIX_RANK = new Map([["U", 0], ["IC", 0], ["J", 1], ["P", 1], ["CN", 1], ["Q", 2], ["M", 2], ["K", 2], ["T", 2], ["L", 2], ["D", 2], ["X", 2], ["Y", 2], ["R", 3], ["C", 3], ["FB", 3]]);

  function unionBox(a, b) {
    if (!a) return b ? b.slice() : null;
    if (!b) return a;
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  }

  function normBox(b) {
    return b ? [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])] : null;
  }

  function itemBox(item, defs) {
    const a = A(), s = OBJ();
    if (!item) return null;
    if (s?.isFrame?.(item)) return normBox(s.frameBounds(item));
    if (item.kind === "textframe" || item.kind === "image" || item.kind === "sheetsymbol") {
      if (Number.isFinite(item.x) && Number.isFinite(item.y) && Number.isFinite(item.w) && Number.isFinite(item.h)) {
        return normBox([item.x, item.y, item.x + item.w, item.y + item.h]);
      }
    }
    if (item.points?.length && a?.bounds) return normBox(a.bounds(item.points));
    if (a?.itemPoints && a?.bounds) {
      try {
        const pts = a.itemPoints(item, defs?.get?.(item.def), "schematic");
        const b = a.bounds(pts);
        if (b) return normBox(b);
      } catch { /* fall through */ }
    }
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) return [item.x, item.y, item.x, item.y];
    return null;
  }

  function contactPoints(item, defs) {
    const a = A(), s = OBJ();
    switch (item.kind) {
      case "part": {
        if (!a?.pins) return [];
        const def = defs?.get?.(item.def);
        return def ? a.pins(item, def, "schematic").map(p => p.at).filter(Boolean) : [];
      }
      case "wire":
      case "bus":
        return Array.isArray(item.points) ? item.points : [];
      case "junction":
      case "netlabel":
      case "power":
      case "port":
      case "offsheet":
      case "noerc":
        return Number.isFinite(item.x) && Number.isFinite(item.y) ? [[item.x, item.y]] : [];
      case "busentry":
        return s?.hotspots ? s.hotspots(item) : [[item.x, item.y]];
      case "sheetsymbol":
        return s?.entryPoint ? (item.entries || []).map(e => s.entryPoint(item, e)) : [];
      default:
        return [];
    }
  }

  function blockText(block) {
    const parts = [];
    for (const r of block?.runs || []) {
      if (r.type === "text") parts.push(r.text || "");
      else if (r.type === "math") parts.push(r.tex || "");
      else if (r.type === "field") parts.push(r.expression || "");
    }
    return parts.join("").trim();
  }

  function headingInfo(item) {
    if (!item || item.kind !== "textframe" || item.role === "frame") return null;
    if (item.note === true || item.math === true || item.widget != null || item.calculation != null) return null;
    if (item.richText?.blocks) {
      let best = null;
      for (const b of item.richText.blocks) {
        const rank = b?.style === "h1" ? 1 : b?.style === "h2" ? 2 : b?.style === "h3" ? 3 : 0;
        if (!rank) continue;
        const text = blockText(b);
        if (text && (!best || rank < best.rank)) best = {rank, text};
      }
      return best;
    }
    const raw = String(item.text || "").split(/\r?\n/).map(l => l.trim()).find(Boolean) || "";
    if (!raw || raw.length > 80) return null;
    return {rank: 4, text: raw};
  }

  function compareRef(a, b) {
    const pa = /^([A-Za-z]+)(\d*)/.exec(a || ""), pb = /^([A-Za-z]+)(\d*)/.exec(b || "");
    const ra = PREFIX_RANK.get(pa?.[1]?.toUpperCase()) ?? 9;
    const rb = PREFIX_RANK.get(pb?.[1]?.toUpperCase()) ?? 9;
    if (ra !== rb) return ra - rb;
    const na = pa?.[2] ? +pa[2] : Infinity, nb = pb?.[2] ? +pb[2] : Infinity;
    if (na !== nb) return na - nb;
    return String(a || "").localeCompare(String(b || ""), "en", {numeric: true});
  }

  function isPowerNetName(name) {
    return !name || POWER_NET_RE.test(String(name).trim());
  }

  function trimLabel(text, max = 48) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  }

  function nameCluster(members, bounds, headings, memberSet) {
    const [cx0, cy0, cx1, cy1] = bounds;
    let bestHeading = null;
    for (const h of headings) {
      const [hx0, hy0, hx1, hy1] = h.box;
      const inside = memberSet.has(h.item) || (hx0 >= cx0 - 2 && hx1 <= cx1 + 2 && hy0 >= cy0 - 2 && hy1 <= cy1 + 2);
      const above = !inside && hx1 >= cx0 - 12 && hx0 <= cx1 + 12 && hy1 >= cy0 - HEADING_GAP && hy1 <= cy0 + 4 && hy0 <= cy0 + 2;
      if (!inside && !above) continue;
      const gap = inside ? 0 : Math.max(0, cy0 - hy1);
      const overlap = Math.max(0, Math.min(cx1, hx1) - Math.max(cx0, hx0));
      const score = h.rank * 1000 + (inside ? 0 : 100 + gap) - overlap * 0.01;
      if (!bestHeading || score < bestHeading.score) bestHeading = {text: h.text, score};
    }
    if (bestHeading) return trimLabel(bestHeading.text);

    for (const i of members) {
      if (i.kind === "sheetsymbol" && i.name?.trim()) return trimLabel(i.name);
    }

    const signals = new Map();
    const a = A();
    for (const i of members) {
      const w = i.kind === "port" ? 3 : i.kind === "offsheet" ? 2 : i.kind === "netlabel" ? 1 : 0;
      if (!w) continue;
      const name = String(i.text || "").trim();
      if (!name || isPowerNetName(name) || a?.isAutoNetName?.(name)) continue;
      const cur = signals.get(name) || {name, weight: w, count: 0};
      cur.weight = Math.max(cur.weight, w);
      cur.count++;
      signals.set(name, cur);
    }
    if (signals.size) {
      const top = [...signals.values()].sort((x, y) => (y.weight * 100 + y.count) - (x.weight * 100 + x.count) || x.name.localeCompare(y.name))[0];
      return trimLabel(top.name);
    }

    const parts = members.filter(i => i.kind === "part");
    if (parts.length) {
      const refs = parts.map(p => String(p.ref || "").trim()).filter(Boolean).sort(compareRef);
      const primary = refs[0] || parts[0].value || "Part";
      return parts.length === 1 ? trimLabel(primary) : trimLabel(primary + " · " + parts.length + " parts");
    }

    return members.length + " items";
  }

  function cluster(doc, defs = new Map(), opts = {}) {
    if (!doc || !SCH()?.isInfinite?.(doc) || !Array.isArray(doc.items) || !doc.items.length) return [];
    const a = A(), s = OBJ();
    const sections = [];
    const framed = new Set();

    for (const item of doc.items) {
      if (!s?.isFrame?.(item)) continue;
      framed.add(item);
      const contents = s.frameContents ? s.frameContents(doc, item, defs) : [];
      for (const m of contents) framed.add(m);
      const fb = normBox(s.frameBounds(item));
      if (!fb) continue;
      sections.push({
        id: item.id || ("frame:" + sections.length),
        kind: "frame",
        name: trimLabel(item.text || "Frame") || "Frame",
        bounds: fb,
        count: contents.length,
        itemIds: contents.map(m => m.id).filter(Boolean)
      });
    }

    const unframed = doc.items.filter(i => !framed.has(i));
    if (!unframed.length) return sortSections(sections);

    const db = normBox(opts.drawingBounds || SCH()?.drawingBounds?.(doc, defs) || a?.docBounds?.(doc, defs)) || [0, 0, 100, 80];
    const dw = Math.max(1, db[2] - db[0]), dh = Math.max(1, db[3] - db[1]);

    const boxes = new Map();
    const electrical = [];
    const localDecor = [];
    const headings = [];

    for (const item of unframed) {
      const b = itemBox(item, defs);
      if (!b) continue;
      boxes.set(item, b);
      const w = b[2] - b[0], h = b[3] - b[1];
      if ((item.kind === "wire" || item.kind === "bus") && Math.max(w, h) > TRUNK_LIMIT) continue;
      if ((item.kind === "graphic" || item.kind === "image") && (w > GRAPHIC_LIMIT_RATIO * dw || h > GRAPHIC_LIMIT_RATIO * dh)) continue;

      const hi = headingInfo(item);
      if (hi) headings.push({item, box: b, rank: hi.rank, text: hi.text});

      if (item.kind === "textframe" || item.kind === "graphic" || item.kind === "image" || item.kind === "label") {
        localDecor.push(item);
      } else {
        electrical.push(item);
      }
    }

    const n = electrical.length;
    if (!n) return sortSections(sections);

    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = x => {
      while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
      return x;
    };
    const unite = (x, y) => {
      const rx = find(x), ry = find(y);
      if (rx !== ry) parent[ry] = rx;
    };

    // Pass 1: physical wire/pin geometric contact (never across global net names).
    const pointMap = new Map();
    const coords = [];
    const rows = new Map(), cols = new Map();
    const addAxis = (map, key, val) => {
      let arr = map.get(key);
      if (!arr) map.set(key, arr = []);
      arr.push(val);
    };
    const wireSegs = [];

    for (let idx = 0; idx < n; idx++) {
      const item = electrical[idx];
      const pts = contactPoints(item, defs);
      for (const p of pts) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        const pk = a?.pointKey ? a.pointKey(p) : Math.round(p[0] * 10000) + "," + Math.round(p[1] * 10000);
        if (pointMap.has(pk)) unite(idx, pointMap.get(pk));
        else {
          pointMap.set(pk, idx);
          const rec = [idx, p];
          coords.push(rec);
          addAxis(rows, Math.round(p[1] * 10000), rec);
          addAxis(cols, Math.round(p[0] * 10000), rec);
        }
      }
      if ((item.kind === "wire" || item.kind === "bus") && item.points?.length > 1) {
        wireSegs.push([idx, item.points]);
      }
    }

    if (a?.nearSegment) {
      for (const [idx, pts] of wireSegs) {
        for (let k = 1; k < pts.length; k++) {
          const p0 = pts[k - 1], p1 = pts[k];
          const candidates = p0[1] === p1[1] ? rows.get(Math.round(p0[1] * 10000))
            : p0[0] === p1[0] ? cols.get(Math.round(p0[0] * 10000))
            : coords;
          for (const [j, pt] of candidates || []) {
            if (j !== idx && a.nearSegment(pt, p0, p1) < CONTACT_TOL) unite(idx, j);
          }
        }
      }
    }

    // Pass 2: spatial proximity merge (~18 mm margin) via AtriumSpatial.
    if (n > 1) {
      if (globalThis.AtriumSpatial?.create) {
        const indices = Array.from({length: n}, (_, i) => i);
        const spatial = AtriumSpatial.create(indices, idx => boxes.get(electrical[idx]), SPATIAL_MARGIN);
        for (let idx = 0; idx < n; idx++) {
          const b = boxes.get(electrical[idx]);
          for (const hit of spatial.query([b[0] - SPATIAL_MARGIN, b[1] - SPATIAL_MARGIN, b[2] + SPATIAL_MARGIN, b[3] + SPATIAL_MARGIN])) {
            unite(idx, hit);
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          const bi = boxes.get(electrical[i]);
          for (let j = i + 1; j < n; j++) {
            const bj = boxes.get(electrical[j]);
            if (bi[0] - SPATIAL_MARGIN <= bj[2] && bi[2] + SPATIAL_MARGIN >= bj[0] &&
                bi[1] - SPATIAL_MARGIN <= bj[3] && bi[3] + SPATIAL_MARGIN >= bj[1]) {
              unite(i, j);
            }
          }
        }
      }
    }

    // Pass 3: group & filter single-wire / stray-junction noise.
    const groups = new Map();
    for (let idx = 0; idx < n; idx++) {
      const r = find(idx);
      let g = groups.get(r);
      if (!g) groups.set(r, g = []);
      g.push(electrical[idx]);
    }

    const kept = [];
    for (const members of groups.values()) {
      let parts = 0, sheetsymbols = 0, wires = 0, significant = 0;
      let bounds = null;
      for (const m of members) {
        if (m.kind === "part") parts++;
        else if (m.kind === "sheetsymbol") sheetsymbols++;
        else if (m.kind === "wire" || m.kind === "bus") wires++;
        if (m.kind !== "junction" && m.kind !== "noerc" && m.kind !== "power") significant++;
        bounds = unionBox(bounds, boxes.get(m));
      }
      if (!bounds) continue;
      if (!(parts >= 1 || sheetsymbols >= 1 || (wires >= 2 && significant >= 3))) continue;
      kept.push({members, memberSet: new Set(members), bounds});
    }

    // Pass 4: attach local non-bridging annotations (headings, labels, small graphics) when adjacent to a single cluster.
    for (const decor of localDecor) {
      const dbBox = boxes.get(decor);
      let match = null, count = 0;
      for (const c of kept) {
        const cb = c.bounds;
        if (dbBox[0] <= cb[2] + SPATIAL_MARGIN && dbBox[2] >= cb[0] - SPATIAL_MARGIN &&
            dbBox[1] <= cb[3] + SPATIAL_MARGIN && dbBox[3] >= cb[1] - SPATIAL_MARGIN) {
          match = c;
          if (++count > 1) break;
        }
      }
      if (count === 1 && match) {
        match.members.push(decor);
        match.memberSet.add(decor);
        match.bounds = unionBox(match.bounds, dbBox);
      }
    }

    let autoSeq = 0;
    for (const c of kept) {
      const firstId = c.members.find(m => m.id)?.id || String(autoSeq++);
      sections.push({
        id: "auto:" + firstId,
        kind: "auto",
        name: nameCluster(c.members, c.bounds, headings, c.memberSet),
        bounds: c.bounds,
        count: c.members.length,
        itemIds: c.members.map(m => m.id).filter(Boolean)
      });
    }

    return sortSections(sections);
  }

  function sortSections(sections) {
    return sections.sort((a, b) => (a.bounds[1] - b.bounds[1]) || (a.bounds[0] - b.bounds[0]) || a.id.localeCompare(b.id));
  }

  return Object.freeze({cluster, itemBox, headingInfo, isPowerNetName});
})();
