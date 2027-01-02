"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// WaffleSchClusters: pure section clustering for infinite schematic sheets.
// Respects explicit frames first, then groups unframed items by physical contact
// (never across global power/ground nets) and 18 mm spatial proximity.
globalThis.WaffleSchClusters = (() => {
  const A = () => globalThis.Waffle;
  const SCH = () => globalThis.WaffleSchAppearance;
  const OBJ = () => globalThis.WaffleSchObjects;
  const SPATIAL_MARGIN = 18, TRUNK_LIMIT = 120, GRAPHIC_LIMIT_RATIO = 0.6, HEADING_GAP = 25, CONTACT_TOL = 0.00011;
  const POWER_NET_RE = /^(?:[ADPSCE]?GND(?:[_A-Z0-9]*)|GND(?:[_A-Z0-9]*)|ISO_GND|EARTH|CHASSIS|SHIELD|GROUND|VSS(?:[_A-Z0-9]*)|VEE(?:[_A-Z0-9]*)|[ADPI]?V(?:CC|DD)(?:[_A-Z0-9]*)|IOVDD(?:[_A-Z0-9]*)|V(?:BAT|BATT|BUS|SYS|MAIN|CORE|REF|PP|TT)(?:[_A-Z0-9]*)|PWR(?:[_A-Z0-9]*)|[+-]\d+(?:[._V]\d+)?V?|\d+(?:[._]\d+)?V\d*|P\d+V\d+)$/i;
  const PREFIX_RANK = new Map([["U", 0], ["IC", 0], ["J", 1], ["P", 1], ["CN", 1], ["Q", 2], ["M", 2], ["K", 2], ["T", 2], ["L", 2], ["D", 2], ["X", 2], ["Y", 2], ["R", 3], ["C", 3], ["FB", 3]]);
  const PT_KINDS = new Set(["junction", "netlabel", "power", "port", "offsheet", "noerc"]);

  const unionBox = (a, b) => !a ? (b ? b.slice() : null) : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  const normBox = b => b ? [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])] : null;
  const nearBox = (a, b, m) => a[0] <= b[2] + m && a[2] >= b[0] - m && a[1] <= b[3] + m && a[3] >= b[1] - m;
  const slack = (x, y) => Math.max(1e-9, (Math.abs(x) + Math.abs(y)) * 1e-12);
  const trimLabel = (text, max = 48) => { const s = String(text || "").replace(/\s+/g, " ").trim(); return s.length > max ? s.slice(0, max - 1) + "…" : s; };

  function itemPointsBox(item, defs) {
    const a = A();
    if (a?.itemPoints && a?.bounds) {
      try { const b = a.bounds(a.itemPoints(item, defs?.get?.(item.def), "schematic")); if (b) return normBox(b); } catch {}
    }
    return Number.isFinite(item.x) && Number.isFinite(item.y) ? [item.x, item.y, item.x, item.y] : null;
  }

  function itemBox(item, defs) {
    if (!item || item.kind === "imageMarkup") return null;
    const a = A(), s = OBJ();
    if (s?.isFrame?.(item)) return normBox(s.frameBounds(item));
    if (item.kind === "image" && item.asset && globalThis.WaffleNotebookImages?.bounds) return normBox(WaffleNotebookImages.bounds(item));
    if ((item.kind === "textframe" || item.kind === "image" || item.kind === "sheetsymbol") &&
        [item.x, item.y, item.w, item.h].every(Number.isFinite)) return normBox([item.x, item.y, item.x + item.w, item.y + item.h]);
    if (item.points?.length && a?.bounds) return normBox(a.bounds(item.points));
    return itemPointsBox(item, defs);
  }

  function contactPoints(item, defs) {
    const a = A(), s = OBJ();
    if (item.kind === "part") { const def = defs?.get?.(item.def); return def && a?.pins ? a.pins(item, def, "schematic").map(p => p.at).filter(Boolean) : []; }
    if (item.kind === "wire" || item.kind === "bus") return Array.isArray(item.points) ? item.points : [];
    if (item.kind === "sheetsymbol") return s?.entryPoint ? (item.entries || []).map(e => s.entryPoint(item, e)) : [];
    if (item.kind === "busentry") return s?.hotspots ? s.hotspots(item) : [[item.x, item.y]];
    if (PT_KINDS.has(item.kind) && Number.isFinite(item.x) && Number.isFinite(item.y)) return [[item.x, item.y]];
    return [];
  }

  function headingInfo(item) {
    if (!item || item.kind !== "textframe" || item.role === "frame" || item.note === true || item.math === true ||
        item.widget != null || item.calculation != null || item.sticky != null || item.callout != null || item.ink != null) return null;
    if (item.richText?.blocks) {
      let best = null;
      for (const b of item.richText.blocks) {
        const rank = b?.style === "h1" ? 1 : b?.style === "h2" ? 2 : b?.style === "h3" ? 3 : 0;
        if (!rank) continue;
        const text = (b.runs || []).map(r => r.type === "text" ? r.text || "" : r.type === "math" ? r.tex || "" : r.type === "field" ? r.expression || "" : "").join("").trim();
        if (text && (!best || rank < best.rank)) best = {rank, text};
      }
      return best;
    }
    const raw = String(item.text || "").split(/\r?\n/).map(l => l.trim()).find(Boolean) || "";
    return raw && raw.length <= 80 ? {rank: 4, text: raw} : null;
  }

  function compareRef(a, b) {
    const pa = /^([A-Za-z]+)(\d*)/.exec(a || ""), pb = /^([A-Za-z]+)(\d*)/.exec(b || "");
    const ra = PREFIX_RANK.get(pa?.[1]?.toUpperCase()) ?? 9, rb = PREFIX_RANK.get(pb?.[1]?.toUpperCase()) ?? 9;
    if (ra !== rb) return ra - rb;
    const na = pa?.[2] ? +pa[2] : Infinity, nb = pb?.[2] ? +pb[2] : Infinity;
    return na !== nb ? na - nb : String(a || "").localeCompare(String(b || ""), "en", {numeric: true});
  }

  function isPowerNetName(name) {
    const clean = String(name || "").trim();
    if (!clean || POWER_NET_RE.test(clean)) return true;
    return globalThis.WaffleNetIntent.isSupply(clean);
  }

  function assignHeadings(kept, headings, spatialCreate = null) {
    if (!kept.length || !headings.length) return new Map();
    const owned = new Map(), ownedByCluster = new Map(), headingByItem = new Map();
    for (let hi = 0; hi < headings.length; hi++) headingByItem.set(headings[hi].item, hi);
    for (let ci = 0; ci < kept.length; ci++) {
      for (const m of kept[ci].members) {
        const hi = headingByItem.get(m);
        if (hi === undefined) continue;
        owned.set(headings[hi], ci);
        let list = ownedByCluster.get(ci);
        if (!list) ownedByCluster.set(ci, list = []);
        list.push(hi);
      }
    }
    const hIndex = spatialCreate && headings.length > 8
      ? spatialCreate(headings.map((h, idx) => ({h, idx})), e => e.h.box, 32)
      : null;
    const candidates = [];
    const evalHeading = (ci, b, h) => {
      const owner = owned.get(h);
      if (owner !== undefined && owner !== ci) return;
      const [cx0, cy0, cx1, cy1] = b, [hx0, hy0, hx1, hy1] = h.box;
      const inside = owner === ci || (hx0 >= cx0 - 2 && hx1 <= cx1 + 2 && hy0 >= cy0 - 2 && hy1 <= cy1 + 2);
      const above = !inside && hx1 >= cx0 - 12 && hx0 <= cx1 + 12 && hy1 >= cy0 - HEADING_GAP && hy1 <= cy0 + 4 && hy0 <= cy0 + 2;
      if (!inside && !above) return;
      const gap = inside ? 0 : Math.max(0, cy0 - hy1), overlap = Math.max(0, Math.min(cx1, hx1) - Math.max(cx0, hx0));
      candidates.push({ci, h, score: (inside ? 0 : 10000) + h.rank * 1000 + gap - overlap * 0.01});
    };
    for (let ci = 0; ci < kept.length; ci++) {
      const b = kept[ci].bounds;
      if (!hIndex) {
        for (const h of headings) evalHeading(ci, b, h);
      } else {
        const s = slack(Math.max(Math.abs(b[0]), Math.abs(b[2])), Math.max(Math.abs(b[1]), Math.abs(b[3])));
        const hits = hIndex.query([b[0] - 12 - s, b[1] - HEADING_GAP - 2 - s, b[2] + 12 + s, Math.max(b[3] + 2, b[1] + 4) + s]);
        const ownList = ownedByCluster.get(ci);
        if (!ownList) {
          for (const {h} of hits) evalHeading(ci, b, h);
        } else {
          const seen = new Set(hits.map(e => e.idx)), merged = hits.map(e => e.idx);
          for (const hi of ownList) if (!seen.has(hi)) merged.push(hi);
          merged.sort((x, y) => x - y);
          for (const hi of merged) evalHeading(ci, b, headings[hi]);
        }
      }
    }
    candidates.sort((a, b) => a.score - b.score || a.ci - b.ci);
    const assigned = new Map(), claimed = new Set();
    for (const {ci, h} of candidates) if (!assigned.has(ci) && !claimed.has(h)) { assigned.set(ci, h.text); claimed.add(h); }
    return assigned;
  }

  function nameCluster(members, headingName) {
    if (headingName) return trimLabel(headingName);
    for (const i of members) if (i.kind === "sheetsymbol" && i.name?.trim()) return trimLabel(i.name);
    const signals = new Map(), a = A(), W = {port: 3, offsheet: 2, netlabel: 1};
    for (const i of members) {
      const w = W[i.kind];
      if (!w) continue;
      const name = String(i.text || "").trim();
      if (!name || isPowerNetName(name) || a?.isAutoNetName?.(name)) continue;
      const cur = signals.get(name) || {name, weight: w, count: 0};
      cur.weight = Math.max(cur.weight, w); cur.count++; signals.set(name, cur);
    }
    if (signals.size) {
      return trimLabel([...signals.values()].sort((x, y) => (y.weight * 100 + y.count) - (x.weight * 100 + x.count) || x.name.localeCompare(y.name))[0].name);
    }
    const parts = members.filter(i => i.kind === "part");
    if (parts.length) {
      const primary = parts.map(p => String(p.ref || "").trim()).filter(Boolean).sort(compareRef)[0] || parts[0].value || "Part";
      return trimLabel(parts.length === 1 ? primary : primary + " · " + parts.length + " parts");
    }
    return WaffleI18n.plural(members.length, "item");
  }

  const sortSections = sections => sections.sort((a, b) => (a.bounds[1] - b.bounds[1]) || (a.bounds[0] - b.bounds[0]) || a.id.localeCompare(b.id));

  function cluster(doc, defs = new Map(), opts = {}) {
    if (!doc || !SCH()?.isInfinite?.(doc) || !Array.isArray(doc.items) || !doc.items.length) return [];
    const a = A(), s = OBJ(), sections = [], framed = new Set(), spatialCreate = globalThis.WaffleSpatial?.create;
    const frames = [];
    for (const item of doc.items) if (s?.isFrame?.(item)) frames.push(item);
    const frameItemBox = item => {
      if (!item || a?.isImplicitWire?.(item)) return null;
      if (s?.hasEntries?.(item)) return normBox(s.frameBounds(item));
      if (item.kind === "textframe" || item.kind === "image" || item.kind === "compilemask" || item.kind === "blanket") return normBox(s.box(item));
      if (item.kind === "busentry" && s?.hotspots && a?.bounds) return normBox(a.bounds(s.hotspots(item)));
      if (item.kind === "part" || item.points) return itemPointsBox(item, defs);
      return Number.isFinite(item.x) && Number.isFinite(item.y) ? [item.x, item.y, item.x, item.y] : null;
    };
    const frameItemIndex = frames.length > 8 && s?.frameContents && spatialCreate
      ? spatialCreate(doc.items, frameItemBox, 32)
      : null;
    for (const item of frames) {
      framed.add(item);
      const fb = normBox(s.frameBounds(item));
      let cands = doc.items;
      if (frameItemIndex && fb) {
        const m = 1e-4 + slack(Math.max(Math.abs(fb[0]), Math.abs(fb[2])), Math.max(Math.abs(fb[1]), Math.abs(fb[3])));
        cands = frameItemIndex.query([fb[0] - m, fb[1] - m, fb[2] + m, fb[3] + m]);
      }
      const contents = s.frameContents ? s.frameContents(doc, item, defs, cands) : [];
      for (const m of contents) framed.add(m);
      if (fb) sections.push({id: item.id || ("frame:" + sections.length), kind: "frame", name: trimLabel(item.text || "Frame") || "Frame", bounds: fb, count: contents.length, itemIds: contents.map(m => m.id).filter(Boolean)});
    }
    const unframed = doc.items.filter(i => !framed.has(i));
    if (!unframed.length) return sortSections(sections);

    const db = normBox(opts.drawingBounds || SCH()?.drawingBounds?.(doc, defs) || a?.docBounds?.(doc, defs)) || [0, 0, 100, 80];
    const dw = Math.max(1, db[2] - db[0]), dh = Math.max(1, db[3] - db[1]);
    const boxes = new Map(), electrical = [], localDecor = [], headings = [];
    for (const item of unframed) {
      if (item?.kind === "imageMarkup") continue;
      const b = itemBox(item, defs);
      if (!b) continue;
      boxes.set(item, b);
      const w = b[2] - b[0], h = b[3] - b[1];
      if ((item.kind === "wire" || item.kind === "bus") && Math.max(w, h) > TRUNK_LIMIT) continue;
      if ((item.kind === "graphic" || item.kind === "image") && (w > GRAPHIC_LIMIT_RATIO * dw || h > GRAPHIC_LIMIT_RATIO * dh)) continue;
      const hi = headingInfo(item);
      if (hi) headings.push({item, box: b, rank: hi.rank, text: hi.text});
      (item.kind === "textframe" || item.kind === "graphic" || item.kind === "image" || item.kind === "label" ? localDecor : electrical).push(item);
    }
    const n = electrical.length;
    if (!n) return sortSections(sections);

    const parent = Int32Array.from({length: n}, (_, i) => i);
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const unite = (x, y) => { const rx = find(x), ry = find(y); if (rx !== ry) parent[ry] = rx; };

    // Pass 1: physical wire/pin geometric contact (never across global net names).
    const pointMap = new Map(), coords = [], wireSegs = [];
    for (let idx = 0; idx < n; idx++) {
      const item = electrical[idx];
      for (const p of contactPoints(item, defs)) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        const pk = a?.pointKey ? a.pointKey(p) : Math.round(p[0] * 1e4) + "," + Math.round(p[1] * 1e4);
        if (pointMap.has(pk)) unite(idx, pointMap.get(pk));
        else { pointMap.set(pk, idx); coords.push([idx, p]); }
      }
      if ((item.kind === "wire" || item.kind === "bus") && item.points?.length > 1) {
        for (let k = 1; k < item.points.length; k++) {
          const p0 = item.points[k - 1], p1 = item.points[k];
          if (p0 && p1 && [p0[0], p0[1], p1[0], p1[1]].every(Number.isFinite)) {
            wireSegs.push({idx, p0, p1, box: [Math.min(p0[0], p1[0]) - CONTACT_TOL, Math.min(p0[1], p1[1]) - CONTACT_TOL, Math.max(p0[0], p1[0]) + CONTACT_TOL, Math.max(p0[1], p1[1]) + CONTACT_TOL]});
          }
        }
      }
    }
    if (a?.nearSegment && wireSegs.length && coords.length) {
      const segIndex = spatialCreate ? spatialCreate(wireSegs, seg => seg.box, 8) : null;
      for (const [j, pt] of coords) {
        const cands = segIndex ? segIndex.query([pt[0] - CONTACT_TOL, pt[1] - CONTACT_TOL, pt[0] + CONTACT_TOL, pt[1] + CONTACT_TOL]) : wireSegs;
        for (const seg of cands) if (seg.idx !== j && a.nearSegment(pt, seg.p0, seg.p1) < CONTACT_TOL) unite(seg.idx, j);
      }
    }

    // Pass 2: spatial proximity merge (~18 mm margin).
    if (n > 1) {
      if (spatialCreate) {
        const spatial = spatialCreate(Array.from({length: n}, (_, i) => i), idx => boxes.get(electrical[idx]), SPATIAL_MARGIN);
        for (let idx = 0; idx < n; idx++) {
          const b = boxes.get(electrical[idx]);
          for (const hit of spatial.query([b[0] - SPATIAL_MARGIN, b[1] - SPATIAL_MARGIN, b[2] + SPATIAL_MARGIN, b[3] + SPATIAL_MARGIN])) unite(idx, hit);
        }
      } else {
        for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (nearBox(boxes.get(electrical[i]), boxes.get(electrical[j]), SPATIAL_MARGIN)) unite(i, j);
      }
    }

    // Pass 3: group & filter single-wire / stray-junction noise.
    const groups = new Map(), kept = [];
    for (let idx = 0; idx < n; idx++) { const r = find(idx); let g = groups.get(r); if (!g) groups.set(r, g = []); g.push(electrical[idx]); }
    for (const members of groups.values()) {
      let parts = 0, sheetsymbols = 0, wires = 0, significant = 0, bounds = null;
      for (const m of members) {
        if (m.kind === "part") parts++;
        else if (m.kind === "sheetsymbol") sheetsymbols++;
        else if (m.kind === "wire" || m.kind === "bus") wires++;
        if (m.kind !== "junction" && m.kind !== "noerc" && m.kind !== "power") significant++;
        bounds = unionBox(bounds, boxes.get(m));
      }
      if (bounds && (parts >= 1 || sheetsymbols >= 1 || (wires >= 2 && significant >= 3))) kept.push({members, memberSet: new Set(members), bounds});
    }

    // Pass 4: attach local non-bridging annotations against initial cluster bounds.
    const baseBounds = kept.map(c => c.bounds.slice());
    const clusterIndex = spatialCreate && kept.length > 8
      ? spatialCreate(kept.map((c, ci) => ({c, box: baseBounds[ci]})), e => e.box, SPATIAL_MARGIN * 2)
      : null;
    for (const decor of localDecor) {
      const dbBox = boxes.get(decor);
      let match = null, count = 0;
      if (clusterIndex) {
        const m = SPATIAL_MARGIN + slack(Math.max(Math.abs(dbBox[0]), Math.abs(dbBox[2])), Math.max(Math.abs(dbBox[1]), Math.abs(dbBox[3])));
        for (const {c, box: cb} of clusterIndex.query([dbBox[0] - m, dbBox[1] - m, dbBox[2] + m, dbBox[3] + m])) {
          if (nearBox(dbBox, cb, SPATIAL_MARGIN)) { match = c; if (++count > 1) break; }
        }
      } else {
        for (let ci = 0; ci < kept.length; ci++) if (nearBox(dbBox, baseBounds[ci], SPATIAL_MARGIN)) { match = kept[ci]; if (++count > 1) break; }
      }
      if (count === 1 && match) { match.members.push(decor); match.memberSet.add(decor); match.bounds = unionBox(match.bounds, dbBox); }
    }

    const assignedHeadings = assignHeadings(kept, headings, spatialCreate);
    let autoSeq = 0;
    kept.forEach((c, ci) => {
      const itemIds = c.members.map(m => m.id).filter(Boolean).sort();
      sections.push({id: "auto:" + (itemIds[0] || String(autoSeq++)), kind: "auto", name: nameCluster(c.members, assignedHeadings.get(ci)), bounds: c.bounds, count: c.members.length, itemIds});
    });
    return sortSections(sections);
  }

  const exported = Object.freeze({cluster, itemBox, headingInfo, isPowerNetName});
  SCH()?.registerExt?.("clusters", exported);
  return exported;
})();
